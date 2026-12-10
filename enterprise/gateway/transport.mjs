import { randomBytes } from 'node:crypto';
import { WebSocket } from 'ws';
import { digest, display, keyIdentity, processId, scanRestoreToken, scanTicket, secret } from './config.mjs';
import { LEASE } from './store.mjs';

const MAX_BUFFER = 2 * 1024 * 1024;
const ATTENTION = 0x0c;
function write(ws, data, binary = false) {
  if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > MAX_BUFFER) return false;
  ws.send(data, { binary }, err => { if (err) ws.terminate(); });
  return true;
}
const control = (ws, value) => write(ws, JSON.stringify(value));
const stop = (ws, code = 1013) => {
  if (ws.readyState === WebSocket.OPEN) ws.close(code);
  else if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
};

export function acceptAgent(ctx, ws, grant, personalKey, ip) {
  const streams = new Map();
  let p, active = false, registering = false, ended = false, lastPing = Date.now(), lastTitle = 0;
  let task = Promise.resolve();
  function serial(work) {
    task = task.then(work).catch(() => ws.terminate());
  }
  function owned(update) {
    return ctx.store.process(update, { expect: p.generation, maxPerIp: ctx.maxPerIp }).then(ok => { if (!ok) ws.terminate(); });
  }
  const timer = setInterval(() => {
    if (!active && Date.now() - lastPing > 8000 || Date.now() - lastPing > LEASE * 1000) ws.terminate();
  }, 1000).unref();
  const watchers = new Set();
  const channel = { ws, streams, watchers, next: 0, generation: null, grant };
  let lastAttention;
  ws.on('error', () => ws.terminate());
  ws.on('ping', bytes => {
    if (!active || bytes.length !== 8) return;
    lastPing = Date.now();
    p.lease = lastPing + LEASE * 1000;
    const snapshot = { ...p };
    serial(() => owned(snapshot));
  });
  ws.on('message', (bytes, binary) => {
    if (binary) {
      if (!active || bytes.length < 5) return stop(ws, 1002);
      const browser = streams.get(bytes.readUInt32BE(0));
      if (browser && !write(browser, bytes.subarray(4), true)) stop(browser);
      return;
    }
    if (bytes.length > 4096) return stop(ws, 1009);
    let m;
    try { m = JSON.parse(bytes); } catch { return stop(ws, 1002); }
    if (!m || typeof m !== 'object') return stop(ws, 1002);
    if (m.type === 'register' && !registering && typeof m.instance === 'string' && /^[a-f0-9]{32}$/.test(m.instance) &&
        typeof m.device === 'string' && typeof m.program === 'string' && Number.isSafeInteger(m.started)) {
      registering = true;
      serial(async () => {
        if (!ctx.valid(grant) || !ctx.allowsIp(ip)) return stop(ws, 1008);
        const id = processId(keyIdentity(grant.key), m.instance);
        const previous = await ctx.store.previousProcessIds(grant.key, m.instance, id, ctx.legacyName(grant.key));
        const aliases = previous.map(id => ({ id, restoreHash: digest(scanRestoreToken(scanTicket(personalKey, id))) }));
        const ticket = scanTicket(personalKey, id);
        p = { id, key: grant.key, ...(aliases.length && { aliases }), scanHash: digest(ticket), restoreHash: digest(scanRestoreToken(ticket)),
          node: ctx.node, nodeInstance: ctx.nodeInstance, generation: secret(16), registrationIp: ip, device: display(m.device),
          program: display(m.program), title: display(m.title), startFolder: display(m.startFolder, 255),
          started: m.started, lease: Date.now() + LEASE * 1000 };
        if (Number.isSafeInteger(m.attention) && m.attention >= 0) {
          lastAttention = m.attention;
          p.supportsAttention = true;
        }
        channel.generation = p.generation;
        if (ws.readyState !== WebSocket.OPEN || !ctx.valid(grant) || !ctx.allowsIp(ip)) return ws.terminate();
        if (!await ctx.store.process(p, { maxPerIp: ctx.maxPerIp })) return stop(ws, 1013);
        if (ws.readyState !== WebSocket.OPEN) return;
        if ((await ctx.store.get('process:' + p.id))?.generation !== p.generation) return ws.terminate();
        if (ws.readyState !== WebSocket.OPEN) return;
        const old = ctx.agents.get(p.id);
        if (old) old.ws.terminate();
        ctx.agents.set(p.id, channel);
        active = true;
        if (!control(ws, { type: 'registered', id, ticket: m.scan === true ? ticket : undefined })) return ws.terminate();
        ctx.audit('registered', grant.key, p.id);
      });
    } else if (active && m.type === 'title' && Number.isSafeInteger(m.version)) {
      if (m.version <= lastTitle) return;
      lastTitle = m.version;
      if (p.supportsAttention && Number.isSafeInteger(m.attention) && m.attention > lastAttention) {
        lastAttention = m.attention;
        const frame = Buffer.alloc(9);
        frame[0] = ATTENTION;
        frame.writeBigUInt64BE(BigInt(lastAttention), 1);
        for (const client of [...streams.values(), ...watchers]) {
          if (!write(client, frame, true)) stop(client);
        }
      }
      const title = display(m.title);
      if (p.title === title) return;
      p.title = title;
      const snapshot = { ...p };
      serial(() => owned(snapshot));
    } else if (active && m.type === 'close') {
      const browser = streams.get(m.stream);
      if (browser) stop(browser);
    } else if (active && m.type === 'exit') {
      ended = true;
      stop(ws, 1000);
    } else stop(ws, 1002);
  });
  ws.on('close', () => {
    clearInterval(timer);
    active = false;
    for (const browser of streams.values()) stop(browser);
    for (const browser of watchers) stop(browser);
    if (!p) return;
    if (ctx.agents.get(p.id) === channel) ctx.agents.delete(p.id);
    serial(() => ctx.store.process({ ...p, lease: 0 }, { expect: p.generation, remove: ended }));
  });
}

export function localTerminal(browser, agent, lastSeq, attentionOnly = false) {
  if (!agent || agent.ws.readyState !== WebSocket.OPEN) {
    stop(browser);
    return;
  }
  if (attentionOnly) {
    if (agent.watchers.size >= 128) return stop(browser);
    agent.watchers.add(browser);
    browser.once('close', () => agent.watchers.delete(browser));
    browser.on('message', (data, binary) => {
      if (binary && data.length === 1 && data[0] === 7) write(browser, Buffer.from([8]), true);
      else stop(browser, 1002);
    });
    return;
  }
  if (agent.streams.size >= 128 || agent.next >= 0xffffffff) return stop(browser);
  const stream = ++agent.next;
  agent.streams.set(stream, browser);
  const opened = control(agent.ws, { type: 'open', stream, lastSeq });
  browser.once('close', () => {
    agent.streams.delete(stream);
    if (opened && agent.ws.readyState === WebSocket.OPEN) {
      agent.ws.send(JSON.stringify({ type: 'close', stream }), err => { if (err) agent.ws.terminate(); });
    }
  });
  if (!opened) return stop(browser);
  browser.on('message', (data, binary) => {
    if (!binary || !data.length) return stop(browser, 1002);
    if (data[0] === 7) { write(browser, Buffer.from([8]), true); return; }
    const focus = data[0] === 0x0b && data.length === 2 && data[1] <= 1;
    if (data[0] !== 2 && !focus && !(data[0] === 3 && data.length === 5 && data.readUInt16BE(1) && data.readUInt16BE(3))) return;
    const header = Buffer.alloc(4);
    header.writeUInt32BE(stream);
    if (!write(agent.ws, Buffer.concat([header, data]), true)) stop(browser);
  });
}

export function remoteTerminal(browser, peer) {
  function relay(from, to) {
    from.on('message', (data, binary) => {
      if (from === browser && binary && data[0] === 7) { write(browser, Buffer.from([8]), true); return; }
      if (!binary || !write(to, data, true)) stop(from);
    });
    from.on('close', () => stop(to));
    from.on('error', () => stop(to));
  }
  relay(peer, browser);
  relay(browser, peer);
}

export function heartbeat(ws) {
  let lastPong = Date.now();
  const probes = new Set();
  ws.on('pong', bytes => {
    if (probes.delete(bytes.toString('hex'))) lastPong = Date.now();
  });
  const timer = setInterval(() => {
    if (Date.now() - lastPong >= 75000) return ws.terminate();
    const payload = randomBytes(8);
    probes.add(payload.toString('hex'));
    if (probes.size > 3) probes.delete(probes.values().next().value);
    if (ws.readyState === WebSocket.OPEN) ws.ping(payload);
  }, 25000).unref();
  ws.on('close', () => clearInterval(timer));
}
