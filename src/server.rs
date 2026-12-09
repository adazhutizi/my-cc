use anyhow::Result;
use futures_util::{SinkExt, StreamExt, TryStreamExt};
use http_body_util::Full;
use hyper::body::Bytes;
use hyper::service::service_fn;
use hyper::{Request, Response};
use hyper_tungstenite::tungstenite::Message;
use hyper_util::rt::TokioIo;
use std::convert::Infallible;
use tokio::net::TcpListener;

use crate::bus::EventBus;
use crate::protocol;
use crate::session::terminal_frames;

static INDEX_HTML: &str = include_str!("../static/index.html");
static TERMINAL_VIEWPORT_JS: &str = include_str!("../static/terminal-viewport.js");

type BoxError = Box<dyn std::error::Error + Send + Sync>;

pub async fn run_server(mut port: u16, bus: EventBus, token: Option<String>) -> Result<()> {
    let listener = loop {
        let addr = format!("0.0.0.0:{port}");
        match TcpListener::bind(&addr).await {
            Ok(l) => {
                log::info!("HTTP/WS server listening on {addr}");
                break l;
            }
            Err(_) if port < u16::MAX => {
                log::info!("端口 {port} 已被占用，尝试 {port} + 1");
                port += 1;
            }
            Err(e) => return Err(e.into()),
        }
    };

    let mut http = hyper::server::conn::http1::Builder::new();
    http.keep_alive(true);

    loop {
        let (stream, _) = listener.accept().await?;
        let io = TokioIo::new(stream);
        let bus = bus.clone();
        let token = token.clone();
        let http = http.clone();

        tokio::spawn(async move {
            let service = service_fn(move |req| {
                let bus = bus.clone();
                let token = token.clone();
                async move {
                    match handle_request(req, bus, token).await {
                        Ok(resp) => Ok::<_, Infallible>(resp),
                        Err(e) => {
                            log::debug!("request error: {e}");
                            Ok::<_, Infallible>(
                                Response::builder()
                                    .status(500)
                                    .body(Full::new(Bytes::from("internal error")))
                                    .unwrap(),
                            )
                        }
                    }
                }
            });

            let conn = http.serve_connection(io, service).with_upgrades();
            if let Err(e) = conn.await {
                log::debug!("connection error: {e}");
            }
        });
    }
}

async fn handle_request(
    mut req: Request<hyper::body::Incoming>,
    bus: EventBus,
    token: Option<String>,
) -> Result<Response<Full<Bytes>>, BoxError> {
    if hyper_tungstenite::is_upgrade_request(&req) {
        if let Some(ref expected) = token {
            let provided = req.uri().query().and_then(|q| {
                q.split('&')
                    .find(|p| p.starts_with("token="))
                    .map(|p| &p[6..])
            });
            match provided {
                Some(t) if t == expected => {}
                _ => {
                    return Ok(Response::builder()
                        .status(403)
                        .body(Full::new(Bytes::from("forbidden")))
                        .unwrap());
                }
            }
        }

        let last_seq = req.uri().query().and_then(|q| {
            q.split('&')
                .find(|p| p.starts_with("lastSeq="))
                .and_then(|p| p[8..].parse::<u64>().ok())
        });

        let (response, websocket) = hyper_tungstenite::upgrade(&mut req, None)?;

        tokio::spawn(async move {
            if let Err(e) = handle_websocket(websocket, bus, last_seq).await {
                log::debug!("websocket error: {e}");
            }
        });

        Ok(response)
    } else {
        let (content_type, body) = match req.uri().path() {
            "/ui/terminal-viewport.js" => ("text/javascript; charset=utf-8", TERMINAL_VIEWPORT_JS),
            "/ui/terminal-notifications.js" => (
                "text/javascript; charset=utf-8",
                include_str!("../static/terminal-notifications.js"),
            ),
            "/notification-worker.js" => (
                "text/javascript; charset=utf-8",
                include_str!("../static/notification-worker.js"),
            ),
            _ => ("text/html; charset=utf-8", INDEX_HTML),
        };
        Ok(Response::builder()
            .header(hyper::header::CONTENT_TYPE, content_type)
            .body(Full::new(Bytes::from(body)))?)
    }
}

async fn handle_websocket(
    websocket: hyper_tungstenite::HyperWebsocket,
    bus: EventBus,
    last_seq: Option<u64>,
) -> Result<()> {
    let (mut sink, mut incoming) = websocket.await?.split();
    let frames = terminal_frames(&bus, last_seq.unwrap_or(0));
    let pong = tokio::sync::Notify::new();
    let output = async {
        tokio::pin!(frames);
        loop {
            let bytes = tokio::select! {
                frame = frames.try_next() => match frame? {
                    Some(frame) => frame.encode(),
                    None => break,
                },
                _ = pong.notified() => vec![protocol::MessageType::Pong as u8],
            };
            sink.send(Message::binary(bytes)).await?;
        }
        Ok(())
    };
    let input = async {
        let sender = bus.input_sender();
        while let Some(msg) = incoming.next().await {
            match msg? {
                Message::Binary(data) => {
                    if let Some(frame) = protocol::Message::decode(&data) {
                        if frame.is_web_focus_input() {
                            continue;
                        }
                        match frame.msg_type {
                            protocol::MessageType::Input => sender.send(frame.payload).await?,
                            protocol::MessageType::Ping => pong.notify_one(),
                            protocol::MessageType::Resize => {
                                if let Some((rows, cols)) = frame.parse_resize() {
                                    bus.send_resize(rows, cols);
                                }
                            }
                            _ => {}
                        }
                    }
                }
                Message::Close(_) => break,
                _ => {}
            }
        }
        Ok(())
    };
    tokio::select! {
        result = output => result,
        result = input => result,
    }
}
