import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { Store } from './store.mjs';
import { digest, secret, now, online, loadConfig, validId, publicProcess, scanRestoreToken, scanTicket, tabResumeProof, tabSessionValue } from './config.mjs';
import { acceptAgent, localTerminal, remoteTerminal, heartbeat } from './transport.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ACCOUNT_SESSION_TTL = 8 * 3600;
const PERSISTENT_COOKIE_MAX_AGE = 2 ** 31 - 1;
const restorePath = '/api/scan/restore';
const processPath = /^\/p\/([a-f0-9]{64})\/(terminal|ws)?$/;
const fail = (code, message) => Object.assign(new Error(message), { status: code });
const assets = new Map([
  ['/ui/app.js', ['app.js', 'text/javascript']], ['/ui/terminal-viewport.js', ['terminal-viewport.js', 'text/javascript']],
  ['/ui/portal.css', ['portal.css', 'text/css']],
]);
async function jsonBody(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw fail(415, '需要 JSON 请求体');
  let size = 0;
  const chunks = [];
  for await (const part of req) {
    if ((size += part.length) > 4096) throw fail(413, '请求过大');
    chunks.push(part);
  }
  try {
    const obj = JSON.parse(Buffer.concat(chunks));
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw Error();
    return obj;
  } catch { throw fail(400, '无效 JSON'); }
}

export function createGateway(file, redisUrl = process.env.GATEWAY_REDIS_URL) {
  let cfg = loadConfig(file), authOK = true;
  const initial = cfg;
  const store = new Store(redisUrl, cfg.namespace || 'my-cc');
  const node = cfg.cluster?.node_id || 'local';
  const agents = new Map(), browsers = new Map(), sockets = new Set();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024, perMessageDeflate: false });
  const staticFile = name => readFileSync(resolve(here, 'dist', name));
  const shell = staticFile('index.html'), terminal = staticFile('terminal.html');
  const files = new Map([...assets].map(([path, [name, type]]) => [path, [staticFile(name), type]]));
  const audit = (event, owner, id) => console.info(JSON.stringify({ time: new Date().toISOString(), event, owner, id }));
  const valid = g => {
    const key = g && cfg.keys.get(g.key);
    return authOK && key && key.owner === g.owner && (!key.expires || key.expires > now());
  };
  const ctx = { store, node, agents, valid, audit };
  async function ready() {
    if (!authOK || !await store.revision(cfg.revision, cfg.fingerprint)) throw fail(503, '凭据配置尚未同步');
  }
  function credential(key) {
    if (typeof key !== 'string' || key.length < 32 || key.length > 512) return null;
    const hash = digest(key), g = { owner: cfg.keys.get(hash)?.owner, key: hash };
    return valid(g) ? g : null;
  }
  const cookieNames = cfg.secure ? ['__Host-mcc', '__Host-mcc-scan'] : ['mcc', 'mcc-scan'];
  const restoreName = cfg.secure ? '__Secure-mcc-scan-restore' : 'mcc-scan-restore';
  function cookie(name, value, maxAge, path = '/') {
    return name + '=' + value + '; Path=' + path + '; HttpOnly; SameSite=Strict; Max-Age=' + maxAge + (cfg.secure ? '; Secure' : '');
  }
  function cookiesOf(req) {
    return new Map((req.headers.cookie ?? '').split(';').map(v => v.trim().split('=')));
  }
  function sessionRefs(req) {
    const cookies = cookiesOf(req);
    return cookieNames.map((name, index) => {
      const value = cookies.get(name) || '';
      const match = /^(?:([a-f0-9]{64})\.(?:[\w-]{22}\.)?)?[\w-]{43}$/.exec(value);
      // Legacy scan cookies and full-account cookies are opaque 43-character tokens.
      return match && (index === 1 || !match[1]) ? { scope: match[1], hash: digest(value) } : null;
    });
  }
  async function principal(req, target) {
    const grants = await Promise.all(sessionRefs(req).map(async ref => {
      if (!ref) return null;
      const g = await store.session(ref);
      return valid(g) ? { ...g, ref } : null;
    }));
    const [full, scoped] = grants;
    if (scoped && target === scoped.scope && scoped.owner !== full?.owner) return scoped;
    return full || scoped;
  }
  async function session(req, res, grant, restoreToken) {
    const remaining = (cfg.keys.get(grant.key).expires || Infinity) - now();
    const ttl = Math.min(grant.scope ? PERSISTENT_COOKIE_MAX_AGE : ACCOUNT_SESSION_TTL, remaining);
    if (ttl < 1) throw fail(401, '密钥已过期');
    const name = cookieNames[grant.scope ? 1 : 0];
    let value, resume;
    if (grant.scope) {
      const previous = cookiesOf(req).get(name);
      const ref = sessionRefs(req)[1];
      const nonce = ref?.scope === grant.scope && (await store.session(ref))?.key === grant.key
        && /^[a-f0-9]{64}\.([\w-]{22})\./.exec(previous)?.[1];
      resume = tabResumeProof(restoreToken, nonce || secret(16));
      value = tabSessionValue(grant.scope, resume);
      if (value !== previous) {
        if (!await store.addScanSession(grant, digest(value))) throw fail(409, '扫码终端暂不可用，重新连接后会自动恢复。');
      }
    } else {
      value = secret();
      await store.set('session:' + digest(value), grant, ttl);
    }
    const cookies = [cookie(name, value, ttl)];
    if (restoreToken) cookies.push(cookie(restoreName, grant.scope + '.' + restoreToken, Math.min(PERSISTENT_COOKIE_MAX_AGE, remaining), restorePath));
    res.setHeader('Set-Cookie', cookies);
    return resume;
  }
  async function processFor(g, id) {
    if (!g) throw fail(401, '请登录网关');
    const p = await store.get('process:' + id);
    if (!p || p.owner !== g.owner || (g.scope && (g.scope !== id || g.key !== p.key)) || !valid(p)) throw fail(404, '找不到进程');
    return p;
  }
  function origin(req) {
    if (req.headers.origin !== cfg.public_origin) throw fail(403, '来源不符');
  }
  function source(req) {
    const direct = req.socket.remoteAddress || '';
    const forwarded = req.headers['x-real-ip'];
    return cfg.trusted_proxies?.includes(direct) && typeof forwarded === 'string' && isIP(forwarded) ? forwarded : direct;
  }
  async function limit(key, limit) {
    if (await store.hits('limit:' + key, 60) > limit) throw fail(429, '请稍后再试');
  }
  const json = (res, value) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value)); };
  const html = (res, page) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(page); };
  async function request(req, res) {
    const url = new URL(req.url, initial.public_origin), path = url.pathname;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    if (req.method === 'GET' && path === '/') return html(res, shell);
    if (req.method === 'GET' && files.has(path)) {
      const [bytes, type] = files.get(path);
      res.setHeader('Content-Type', type);
      return res.end(bytes);
    }
    if (req.method !== 'GET') origin(req);
    await ready();
    if ((path === '/api/session' || path === '/api/scan/link') && req.method === 'POST') {
      await limit('ip:' + source(req), 60);
      const { key, target } = await jsonBody(req);
      const g = credential(key);
      if (!g) throw fail(401, '密钥无效或已过期');
      await limit('key:' + g.key, 60);
      if (path === '/api/scan/link') {
        if (target == null) {
          const rows = (await store.list(g.owner)).filter(p => p.key === g.key && online(p));
          if (rows.length !== 1) return json(res, { processes: rows.map(publicProcess) });
          return json(res, { ticket: scanTicket(key, rows[0].id) });
        }
        if (typeof target !== 'string' || !/^[a-f0-9]{64}$/.test(target)) throw fail(400, '终端地址无效');
        const p = await processFor({ ...g, scope: target }, target);
        if (!online(p)) throw fail(409, '设备已离线，请在终端重新上线后再试。');
        return json(res, { ticket: scanTicket(key, target) });
      }
      await session(req, res, g);
      audit('login', g.owner);
      return json(res, { ok: true });
    }
    if (path === '/api/session' && req.method === 'DELETE') {
      const refs = sessionRefs(req).filter(Boolean);
      if (req.headers['content-type']?.split(';')[0] === 'application/json' && (Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding'])) {
        const { id, resume } = await jsonBody(req);
        const value = tabSessionValue(id, resume);
        if (value) refs.push({ scope: id, hash: digest(value) });
      }
      await Promise.all(refs.map(ref => store.endSession(ref)));
      for (const [ws, b] of browsers) if (refs.some(ref => ref.hash === b.ref.hash)) ws.terminate();
      res.setHeader('Set-Cookie', [...cookieNames.map(n => cookie(n, '', 0)), cookie(restoreName, '', 0, restorePath)]);
      return json(res, { ok: true });
    }
    if (path === '/api/scan/redeem' && req.method === 'POST') {
      await limit('scan:' + source(req), 90);
      const { ticket } = await jsonBody(req);
      const g = typeof ticket === 'string' && /^[\w-]{32}$/.test(ticket) && await store.get('scan:' + digest(ticket));
      const p = valid(g) && await store.get('process:' + g.scope);
      if (!online(p) || p.owner !== g.owner || p.key !== g.key) throw fail(410, '终端已离线或扫码凭据无效');
      const resume = await session(req, res, g, scanRestoreToken(ticket));
      audit('scan', g.owner, p.id);
      return json(res, { id: p.id, resume });
    }
    if (path === restorePath && req.method === 'POST') {
      const saved = /^([a-f0-9]{64})\.([\w-]{43})$/.exec(cookiesOf(req).get(restoreName) || '');
      const { target, resume } = await jsonBody(req);
      const value = tabSessionValue(target, resume);
      const remembered = saved && (target == null || target === saved[1]);
      if (!value && !remembered) return json(res, { id: null });
      await limit('restore:' + source(req), 90);
      // The tab can restore its existing revocable session, never mint a new one.
      if (value) {
        const g = await store.session({ scope: target, hash: digest(value) });
        if (valid(g) && g.scope === target) {
          const p = await store.get('process:' + target);
          if (valid(p) && p.owner === g.owner && p.key === g.key) {
            if (!online(p)) throw fail(409, '设备已离线，正在等待重新连接。');
            const ttl = Math.min(PERSISTENT_COOKIE_MAX_AGE, (cfg.keys.get(g.key).expires || Infinity) - now());
            res.setHeader('Set-Cookie', cookie(cookieNames[1], value, ttl));
            audit('scan-tab-restored', g.owner, target);
            return json(res, { id: target, resume });
          }
        }
      }
      if (!remembered) return json(res, { id: null });
      const [, id, token] = saved;
      const p = await store.get('process:' + id);
      // A memory-only gateway may still be waiting for the original PTY to re-register.
      if (!p) throw fail(409, '扫码终端暂不可用，重新连接后会自动恢复。');
      if (!valid(p) || p.restoreHash !== digest(token)) return json(res, { id: null });
      if (!online(p)) throw fail(409, '设备已离线，正在等待重新连接。');
      const refreshed = await session(req, res, { owner: p.owner, key: p.key, scope: id }, token);
      audit('scan-restored', p.owner, id);
      return json(res, { id, resume: refreshed });
    }
    if (path === '/api/processes' && req.method === 'GET') {
      const g = await principal(req, url.searchParams.get('target'));
      if (!g) throw fail(401, '请登录网关');
      const list = g.scope ? [await store.get('process:' + g.scope)] : await store.list(g.owner);
      return json(res, { owner: g.owner, scope: g.scope || null, processes: list.filter(p => p && p.owner === g.owner && (!g.scope || g.key === p.key) && valid(p)).map(publicProcess) });
    }
    const match = processPath.exec(path);
    if (req.method === 'GET' && match && match[2] !== 'ws') {
      const g = await principal(req, match[1]);
      if (!g && !match[2]) return html(res, shell);
      try { await processFor(g, match[1]); }
      catch (err) {
        // The public shell can restore a scan even if another account is signed in.
        if (match[2] || !g || err.status !== 404) throw err;
        res.statusCode = 404;
        return html(res, shell);
      }
      return html(res, match[2] ? terminal : shell);
    }
    throw fail(404, '找不到页面');
  }
  let peerTLS, internal;
  if (redisUrl) {
    const c = cfg.cluster;
    if (!c || !validId(c.node_id) || !c.peers) throw Error('Redis 模式需要 cluster 节点、证书和 peers 配置');
    for (const address of Object.values(c.peers)) {
      const u = new URL(address);
      if (u.protocol !== 'wss:' || u.origin !== address) throw Error('节点地址必须是 WSS 源');
    }
    const pem = path => readFileSync(resolve(dirname(file), path));
    peerTLS = { ca: pem(c.ca), cert: pem(c.cert), key: pem(c.key) };
    internal = https.createServer({ ...peerTLS, requestCert: true, rejectUnauthorized: true }, (_req, res) => {
      res.writeHead(404); res.end();
    });
  }
  async function upgrade(req, socket, head, peerRequest) {
    const url = new URL(req.url, initial.public_origin);
    await ready();
    if (!peerRequest && url.pathname === '/agent') {
      if (req.headers.origin) throw fail(403, '启动器连接无效');
      const personalKey = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];
      const g = credential(personalKey);
      if (!g) { await limit('agent:' + source(req), 60); throw fail(401, '凭据无效'); }
      return wss.handleUpgrade(req, socket, head, ws => acceptAgent(ctx, ws, g, personalKey));
    }
    if (!peerRequest) origin(req);
    const match = processPath.exec(url.pathname);
    if (!match || match[2] !== 'ws') throw fail(404);
    const g = await principal(req, match[1]), p = await processFor(g, match[1]);
    if (!online(p)) throw fail(409);
    const lastSeq = url.searchParams.get('lastSeq') || '0';
    if (!/^\d{1,20}$/.test(lastSeq) || BigInt(lastSeq) > 0xffffffffffffffffn) throw fail(400);
    const agent = agents.get(p.id);
    let peer, capture;
    const early = [];
    if (p.node === node) {
      if (agent?.generation !== p.generation || (peerRequest && url.searchParams.get('generation') !== p.generation)) throw fail(409);
    } else {
      const address = initial.cluster?.peers?.[p.node];
      if (peerRequest || !address) throw fail(503);
      const target = new URL(url.pathname, address);
      target.search = new URLSearchParams({ lastSeq, generation: p.generation });
      peer = new WebSocket(target, { ...peerTLS, headers: { Cookie: req.headers.cookie }, maxPayload: 128 * 1024, handshakeTimeout: 4000, perMessageDeflate: false });
      peer.on('error', () => {});
      let earlyBytes = 0;
      capture = (data, binary) => {
        earlyBytes += data.length;
        if (!binary || earlyBytes > 2 * 1024 * 1024) peer.terminate();
        else early.push(data);
      };
      peer.on('message', capture);
      await new Promise((ok, no) => {
        peer.once('open', () => { peer.pause(); ok(); });
        peer.once('error', no);
      });
      if (socket.destroyed) { peer.terminate(); return; }
      if (peer.readyState !== WebSocket.OPEN) throw fail(409);
      socket.once('close', () => peer.terminate());
    }
    wss.handleUpgrade(req, socket, head, ws => {
      ws.on('error', () => ws.terminate());
      browsers.set(ws, { ...g, id: p.id, generation: p.generation });
      ws.once('close', () => browsers.delete(ws));
      heartbeat(ws);
      if (peer) {
        peer.off('message', capture);
        remoteTerminal(ws, peer);
        for (const data of early) ws.send(data, { binary: true });
        peer.resume();
      }
      else localTerminal(ws, agent, lastSeq);
    });
  }
  const server = http.createServer((req, res) => request(req, res).catch(err => {
    res.statusCode = err.status || 503;
    json(res, { error: err.status ? err.message : '网关暂时不可用' });
  }));
  for (const listener of [server, internal].filter(Boolean)) {
    listener.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
    listener.on('upgrade', (req, socket, head) => {
      socket.on('error', () => socket.destroy());
      upgrade(req, socket, head, listener === internal).catch(err => {
        const code = err.status || 503;
        socket.end('HTTP/1.1 ' + code + ' ' + http.STATUS_CODES[code] + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      });
    });
  }
  let checking = false;
  const maintenance = setInterval(async () => {
    if (checking) return;
    checking = true;
    try {
      const fresh = loadConfig(file);
      if (fresh.revision < cfg.revision || (fresh.revision === cfg.revision && fresh.fingerprint !== cfg.fingerprint)) throw Error();
      cfg = { ...initial, keys: fresh.keys, revision: fresh.revision, fingerprint: fresh.fingerprint };
      authOK = true;
      await ready();
      await Promise.all([...agents].map(async ([id, agent]) => {
        const record = await store.get('process:' + id);
        if (!valid(agent.grant) || record?.generation !== agent.generation) agent.ws.terminate();
      }));
      await Promise.all([...browsers].map(async ([ws, b]) => {
        const [grant, p] = await Promise.all([store.session(b.ref), store.get('process:' + b.id)]);
        if (!valid(grant) || !valid(p) || !online(p) || p.generation !== b.generation ||
          (grant.scope && (grant.scope !== p.id || grant.key !== p.key))) ws.terminate();
      }));
    } catch {
      authOK = false;
      for (const a of agents.values()) a.ws.terminate();
      for (const ws of browsers.keys()) ws.terminate();
    } finally { checking = false; }
  }, 5000).unref();
  const listen = (listener, host, port) => new Promise((ok, no) => {
    listener.once('error', no);
    listener.listen(port, host, () => { listener.removeListener('error', no); ok(); });
  });
  return {
    async listen() {
      if (internal) await listen(internal, cfg.cluster.host || '0.0.0.0', cfg.cluster.port || 8443);
      await listen(server, cfg.host || '0.0.0.0', cfg.port ?? 8080);
      return server.address();
    },
    async close() {
      clearInterval(maintenance);
      for (const s of sockets) s.destroy();
      await Promise.all([server, internal].filter(Boolean).map(s => new Promise(ok => s.close(ok))));
      store.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [flag, value] = process.argv.slice(2);
  if (flag === '--issue-key' && validId(value)) {
    const key = secret();
    console.log('personal_key = "' + key + '"\n\n[[credentials]]\nuser_id = "' + value + '"\nkey_id = "' + secret(8) + '"\nsha256 = "' + digest(key) + '"');
  } else if (!flag || flag === '--config' && value) {
    const app = createGateway(resolve(value || process.env.GATEWAY_CONFIG || '/etc/my-cc-gateway/server.toml'));
    const addr = await app.listen();
    console.info('my-cc gateway listening on ' + addr.address + ':' + addr.port);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => app.close().then(() => process.exit(0)));
  } else { console.error('node server.mjs [--config FILE | --issue-key USER]'); process.exitCode = 2; }
}
