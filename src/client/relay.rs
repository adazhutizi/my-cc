use std::collections::HashMap;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use super::config::Gateway;
use crate::{
    bus::EventBus,
    protocol::{Message as Frame, MessageType},
    session::terminal_frames,
    terminal::signals::SessionInfo,
};
use anyhow::{bail, ensure, Context, Result};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinSet;
use tokio::time::{interval, timeout};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Message},
};
use url::Url;

pub struct Metadata {
    pub instance: String,
    pub device: String,
    pub program: String,
    pub start_folder: String,
    pub started: u64,
}

fn session_update(state: &SessionInfo) -> Message {
    Message::text(json!({"type":"title","version":state.version,"title":state.title,"attention":state.attention}).to_string())
}

async fn connected(
    gateway: &Gateway,
    bus: &EventBus,
    meta: &Metadata,
    info: &mut watch::Receiver<SessionInfo>,
    stop: &mut watch::Receiver<bool>,
    scan_link: Option<&watch::Sender<Option<Url>>>,
) -> Result<()> {
    let base = &gateway.origin;
    let mut agent = base.join("/agent")?;
    agent
        .set_scheme(if base.scheme() == "https" {
            "wss"
        } else {
            "ws"
        })
        .unwrap();
    let mut req = agent.as_str().into_client_request()?;
    req.headers_mut()
        .insert("Authorization", gateway.authorization.clone());
    let (mut ws, _) = timeout(Duration::from_secs(8), connect_async(req)).await??;
    let initial = info.borrow_and_update().clone();
    let register = json!({"type":"register","instance":meta.instance,"device":meta.device,"program":meta.program,
        "startFolder":meta.start_folder,"started":meta.started,"title":initial.title,"attention":initial.attention,"scan":scan_link.is_some()});
    ws.send(Message::text(register.to_string())).await?;
    let ack = timeout(Duration::from_secs(8), ws.next())
        .await?
        .context("注册未确认")??;
    let ack: Value = serde_json::from_str(ack.to_text()?)?;
    ensure!(ack["type"] == "registered", "注册未确认");
    if let Some(scan_link) = scan_link {
        let link = ack["ticket"]
            .as_str()
            .filter(|s| {
                s.len() == 32
                    && s.bytes()
                        .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
            })
            .map(|ticket| {
                let mut link = base.clone();
                link.set_fragment(Some(&format!("scan/{ticket}")));
                link
            });
        scan_link.send_replace(link);
    }
    let mut streams = HashMap::<u32, tokio::task::AbortHandle>::new();
    let mut tasks = JoinSet::new();
    let (out, mut frames) = mpsc::channel::<(u32, Vec<u8>)>(128);
    let mut heartbeat = interval(Duration::from_secs(15));
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut probe = 0u64;
    let mut confirmed = 0u64;
    let mut pong = Instant::now();
    let input = bus.input_sender();
    loop {
        let message = tokio::select! {
            _ = stop.changed() => {
                // A child can ring the bell and exit in its final write.
                if info.has_changed().unwrap_or(false) {
                    let update = session_update(&info.borrow_and_update());
                    let _ = timeout(Duration::from_secs(1), ws.send(update)).await;
                }
                let _ = timeout(Duration::from_secs(1), ws.send(Message::text(r#"{"type":"exit"}"#))).await;
                return Ok(());
            }
            _ = heartbeat.tick() => {
                ensure!(pong.elapsed() < Duration::from_secs(45), "心跳超时");
                probe += 1;
                Message::Ping(probe.to_be_bytes().to_vec().into())
            }
            Ok(()) = info.changed() => {
                session_update(&info.borrow_and_update())
            }
            Some(result) = tasks.join_next(), if !tasks.is_empty() => {
                let Ok(stream) = result else { continue };
                streams.remove(&stream);
                Message::text(json!({"type":"close","stream":stream}).to_string())
            }
            Some((stream, data)) = frames.recv() => {
                if !streams.contains_key(&stream) { continue; }
                let mut buf = Vec::with_capacity(4 + data.len());
                buf.extend_from_slice(&stream.to_be_bytes());
                buf.extend(data);
                Message::binary(buf)
            }
            incoming = ws.next() => match incoming.context("网关已断开")?? {
                Message::Ping(p) => Message::Pong(p),
                Message::Pong(p) => {
                    if let Ok(bytes) = <[u8;8]>::try_from(p.as_ref()) {
                        let n = u64::from_be_bytes(bytes);
                        if n > confirmed && n <= probe { confirmed = n; pong = Instant::now(); }
                    }
                    continue;
                }
                Message::Close(_) => bail!("网关已断开"),
                Message::Text(t) => {
                    ensure!(t.len() <= 2048, "控制消息过大");
                    let m: Value = serde_json::from_str(&t)?;
                    let stream = u32::try_from(m["stream"].as_u64().context("无效流 ID")?)?;
                    match m["type"].as_str() {
                        Some("open") => {
                            ensure!(streams.len() < 128 && !streams.contains_key(&stream), "无效终端流");
                            let last = m["lastSeq"].as_str().context("缺少回放序号")?.parse()?;
                            let bus = bus.clone();
                            let out = out.clone();
                            let handle = tasks.spawn(async move {
                                let frames = terminal_frames(&bus, last);
                                tokio::pin!(frames);
                                while let Some(Ok(frame)) = frames.next().await {
                                    if out.send((stream, frame.encode())).await.is_err() { break; }
                                }
                                stream
                            });
                            streams.insert(stream, handle);
                        }
                        Some("close") => { if let Some(handle) = streams.remove(&stream) { handle.abort(); } }
                        _ => bail!("无效网关消息"),
                    }
                    continue;
                }
                Message::Binary(b) => {
                    ensure!((5..=131076).contains(&b.len()), "无效终端帧");
                    let stream = u32::from_be_bytes(b[..4].try_into()?);
                    if !streams.contains_key(&stream) { continue; }
                    let Some(frame) = Frame::decode(&b[4..]) else { continue };
                    if frame.is_web_focus_input() { continue; }
                    match frame.msg_type {
                        MessageType::Input => {
                            if input.try_send(frame.payload).is_ok() { continue; }
                        }
                        MessageType::Focus if matches!(frame.payload.as_slice(), [0] | [1]) => {
                            if bus.try_web_focus(frame.payload[0] == 1).is_ok() { continue; }
                        }
                        MessageType::Resize => {
                            if let Some((r,c)) = frame.parse_resize() { if r != 0 && c != 0 { bus.send_resize(r,c); } }
                            continue;
                        }
                        _ => continue,
                    }
                    if let Some(task) = streams.remove(&stream) { task.abort(); }
                    Message::text(json!({"type":"close","stream":stream}).to_string())
                }
                _ => continue,
            }
        };
        timeout(Duration::from_secs(6), ws.send(message)).await??;
    }
}

pub async fn run(
    path: PathBuf,
    gateway: Gateway,
    bus: EventBus,
    meta: Metadata,
    mut info: watch::Receiver<SessionInfo>,
    mut stop: watch::Receiver<bool>,
    scan_link: Option<watch::Sender<Option<Url>>>,
) {
    let mut config = Some(gateway);
    let mut delay = 1;
    while !*stop.borrow() {
        let start = Instant::now();
        if let Some(gateway) = config {
            let _ = connected(
                &gateway,
                &bus,
                &meta,
                &mut info,
                &mut stop,
                scan_link.as_ref(),
            )
            .await;
            if let Some(scan_link) = &scan_link {
                scan_link.send_replace(None);
            }
        }
        if *stop.borrow() {
            return;
        }
        if start.elapsed().as_secs() > 30 {
            delay = 1;
        }
        let wait = Duration::from_millis(delay * 1000 + rand::random_range(0..400));
        tokio::select! { _ = stop.changed() => return, _ = tokio::time::sleep(wait) => {} }
        delay = (delay * 2).min(30);
        config = Gateway::reload(&path).ok();
    }
}
