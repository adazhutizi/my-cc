import http from 'node:http';
import https from 'node:https';
import { isIP, SocketAddress } from 'node:net';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { LEASE, Store } from './store.mjs';
import { allowsKey, allowsRegistrationIp, digest, secret, now, online, loadConfig, keyIdentity, matchesProcess, matchesRestore, validId, publicProcess, scanRestoreToken, scanTicket, tabResumeProof, tabSessionValue } from './config.mjs';
import { acceptAgent, localTerminal, remoteTerminal, heartbeat } from './transport.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ACCOUNT_SESSION_TTL = 24 * 3600;
const PERSISTENT_COOKIE_MAX_AGE = 2 ** 31 - 1;
const restorePath = '/api/scan/restore';
const processPath = /^\/p\/([a-f0-9]{64})\/(terminal|ws)?$/;
const fail = (code, message) => Object.assign(new Error(message), { status: code });
const httpCookies = { account: 'mcc', scan: 'mcc-scan', restore: 'mcc-scan-restore' };
const httpsCookies = { account: '__Host-mcc', scan: '__Host-mcc-scan', restore: '__Secure-mcc-scan-restore' };
function ipAddress(value) {
  if (typeof value !== 'string') return;
  let ip = value.trim();
  // Some load balancers include the client's port in X-Forwarded-For.
  const endpoint = /^(?:\[([a-f\d:.]+)\](?::(\d+))?|([\d.]+):(\d+))$/i.exec(ip);
  if (endpoint) {
    const [, ipv6, v6port, ipv4, v4port] = endpoint;
    if (Number(v6port || v4port) > 65535) return;
    ip = ipv6 || ipv4;
  }
  const family = isIP(ip);
  if (family === 4) return ip;
  if (family === 6 && !ip.includes('%')) {
    return new SocketAddress({ address: ip, family: 'ipv6' }).address.replace(/^::ffff:(?=\d+\.)/i, '');
  }
}
function clientIp(req) {
  const first = req.headers['x-forwarded-for']?.split(',', 1)[0];
  return ipAddress(first) || ipAddress(req.headers['x-real-ip']) || ipAddress(req.socket.remoteAddress) || req.socket.remoteAddress;
}
function peerOrigin(address) {
  const url = typeof address === 'string' && URL.parse(address);
  if (!url || url.protocol !== 'wss:' || url.href !== url.origin + '/' || url.port === '0' || ['0.0.0.0', '[::]'].includes(url.hostname)) {
    throw Error('节点地址必须是可连接的 WSS 源');
  }
  return url.origin;
}
function listenerOrigin(listener, redis) {
  const { address, port } = listener.address();
  const wildcard = address === '0.0.0.0' || address === '::';
  const ip = ipAddress(wildcard ? redis.stream?.localAddress : address);
  if (!ip || (address === '0.0.0.0' && isIP(ip) !== 4)) throw Error('无法确定节点内网地址，请设置 GATEWAY_ADVERTISE_URL');
  return peerOrigin('wss://' + (isIP(ip) === 6 ? '[' + ip + ']' : ip) + ':' + port);
}
function publicOrigin(req, cfg) {
  if (cfg.public_origin) return cfg.public_origin;
  const forwardedHost = req.headers['x-forwarded-host'];
  const host = forwardedHost || req.headers.host;
  const proto = req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http');
  if (!['http', 'https'].includes(proto) || typeof host !== 'string'
      || !/^(?:[\w.-]+|\[[0-9a-f:.]+\])(?::\d+)?$/i.test(host)) throw fail(400, '入口地址无效');
  const url = URL.parse(proto + '://' + host);
  if (!url) throw fail(400, '入口地址无效');
  const port = req.headers['x-forwarded-port'];
  if (port) {
    const number = Number(port);
    if (!/^\d{1,5}$/.test(port) || number < 1 || number > 65535) throw fail(400, '入口端口无效');
    const hostPort = forwardedHost && /:(\d+)$/.exec(forwardedHost);
    if (hostPort && Number(hostPort[1]) !== number) throw fail(400, '入口端口不一致');
    url.port = port;
  }
  return url.origin;
}
function cookie(name, value, maxAge, path = '/') {
  return name + '=' + value + '; Path=' + path + '; HttpOnly; SameSite=Strict; Max-Age=' + maxAge + (name.startsWith('__') ? '; Secure' : '');
}
const assets = new Map([
  ['/ui/terminal-notifications.js', ['terminal-notifications.js', 'text/javascript']],
  ['/notification-worker.js', ['notification-worker.js', 'text/javascript']],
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

export function createGateway(file, redisUrl, env = process.env) {
  redisUrl ??= env.GATEWAY_REDIS_URL;
  let cfg = loadConfig(file, env), authOK = !redisUrl;
  const initial = cfg;
  // Each running instance owns a distinct Redis lease, even during a rolling restart.
  const nodeInstance = redisUrl ? secret(16) : undefined;
  const node = cfg.cluster?.node_id ?? nodeInstance ?? 'local';
  const agents = new Map(), browsers = new Map(), sockets = new Set();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024, perMessageDeflate: false });
  const staticFile = name => readFileSync(resolve(here, 'dist', name));
  const shell = staticFile('index.html'), terminal = staticFile('terminal.html');
  const files = new Map([...assets].map(([path, [name, type]]) => [path, [staticFile(name), type]]));
  const audit = (event, key, id) => console.info(JSON.stringify({ time: new Date().toISOString(), event, identity: keyIdentity(key), id }));
  const expiry = hash => cfg.keys.get(hash) || Infinity;
  const valid = g => authOK && g && allowsKey(cfg, g.key) && expiry(g.key) > now();
  const canAccess = (g, p) => valid(g) && p && g.key === p.key;
  async function ready() {
    if (!authOK) throw fail(503, '网关尚未就绪');
    if (!await store.revision(cfg.revision, cfg.fingerprint, cfg.legacyFingerprints)) throw fail(503, '凭据配置尚未同步');
  }
  function credential(key) {
    if (typeof key !== 'string' || key.length < 32 || key.length > 512) return null;
    const hash = digest(key);
    if (!cfg.keys.has(hash) && (key.trim() !== key || /[^\x20-\x7e]/.test(key))) return null;
    const g = { key: hash };
    return valid(g) ? g : null;
  }
  function cookiesOf(req) {
    return new Map((req.headers.cookie ?? '').split(';').map(v => v.trim().split('=')));
  }
  function sessionRefs(req) {
    const cookies = cookiesOf(req);
    return [req.cookieNames.account, req.cookieNames.scan].map((name, index) => {
      const value = cookies.get(name) || '';
      const match = /^(?:([a-f0-9]{64})\.(?:[\w-]{22}\.)?)?[\w-]{43}$/.exec(value);
      // Legacy scan cookies and full-account cookies are opaque 43-character tokens.
      return match && (index === 1 || !match[1]) ? { name, scan: index === 1, scope: match[1], hash: digest(value) } : null;
    });
  }
  async function browserGrant(ref) {
    if (!ref) return null;
    const g = await store.session(ref);
    if (!valid(g) || Boolean(g.scope) !== ref.scan) return null;
    // The QR source controls the lifetime of the grant. Its key controls terminal access.
    if (g.scope && !await store.findProcess(g, g.scope) && !await store.clearedScanSource(g)) return null;
    return { ...g, ref };
  }
  async function principal(req, target) {
    const grants = await Promise.all(sessionRefs(req).map(browserGrant));
    const [full, scoped] = grants;
    if (scoped && full && scoped.key !== full.key && /^[a-f0-9]{64}$/.test(target) &&
      (target === scoped.scope || canAccess(scoped, await store.findProcess(scoped, target)))) return scoped;
    return full || scoped;
  }
  async function session(req, res, grant, restoreToken) {
    const remaining = expiry(grant.key) - now();
    const ttl = Math.min(grant.scope ? PERSISTENT_COOKIE_MAX_AGE : ACCOUNT_SESSION_TTL, remaining);
    if (ttl < 1) throw fail(401, '密钥已过期');
    const name = grant.scope ? req.cookieNames.scan : req.cookieNames.account;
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
      await store.set('session:' + digest(value), store.redis ? { ...grant, owner: keyIdentity(grant.key) } : grant, ttl);
    }
    const cookies = [cookie(name, value, ttl)];
    if (restoreToken) cookies.push(cookie(req.cookieNames.restore, grant.scope + '.' + restoreToken, Math.min(PERSISTENT_COOKIE_MAX_AGE, remaining), restorePath));
    res.setHeader('Set-Cookie', cookies);
    return resume;
  }
  async function processFor(g, id) {
    if (!g) throw fail(401, '请登录网关');
    const p = await store.findProcess(g, id);
    if (!canAccess(g, p)) throw fail(404, '找不到进程');
    return p;
  }
  async function directoryEdit(req, url) {
    const grant = await principal(req, url.searchParams.get('target'));
    if (!grant) throw fail(401, '请登录网关');
    const body = await jsonBody(req);
    if (body.identity !== keyIdentity(grant.key)) throw fail(409, '登录账户已变化，请刷新列表后重试。');
    return { grant, body };
  }
  async function canRestoreTo(source, target) {
    return target == null || matchesProcess(source, target) ||
      (typeof target === 'string' && /^[a-f0-9]{64}$/.test(target) && !!await store.findProcess(source, target));
  }
  function browserRequest(req, checkOrigin) {
    const origin = publicOrigin(req, cfg);
    if (checkOrigin && req.headers.origin !== origin) throw fail(403, '来源不符');
    req.cookieNames = origin.startsWith('https://') ? httpsCookies : httpCookies;
  }
  async function limit(key, limit) {
    if (await store.hits('limit:' + key, 60) > limit) throw fail(429, '请稍后再试');
  }
  const json = (res, value) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value)); };
  const html = (res, page) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(page); };
  async function request(req, res) {
    const url = new URL(req.url, 'http://localhost'), path = url.pathname;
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
    browserRequest(req, req.method !== 'GET');
    await ready();
    if ((path === '/api/session' || path === '/api/scan/link') && req.method === 'POST') {
      await limit('ip:' + clientIp(req), 60);
      const { key, target } = await jsonBody(req);
      const g = credential(key);
      if (!g) throw fail(401, '密钥无效或已过期');
      await limit('key:' + g.key, 60);
      if (!cfg.keys.has(g.key) && !(await store.list(g)).length) throw fail(401, '这把密钥尚未注册终端');
      if (path === '/api/scan/link') {
        if (target == null) {
          const rows = (await store.list(g)).filter(online);
          if (rows.length !== 1) return json(res, { processes: rows.map(publicProcess) });
          return json(res, { ticket: scanTicket(key, rows[0].id) });
        }
        if (typeof target !== 'string' || !/^[a-f0-9]{64}$/.test(target)) throw fail(400, '终端地址无效');
        const p = await processFor(g, target);
        if (!online(p)) throw fail(409, '设备已离线，请在终端重新上线后再试。');
        return json(res, { ticket: scanTicket(key, target) });
      }
      await session(req, res, g);
      audit('login', g.key);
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
      const { account, scan, restore } = req.cookieNames;
      res.setHeader('Set-Cookie', [cookie(account, '', 0), cookie(scan, '', 0), cookie(restore, '', 0, restorePath)]);
      return json(res, { ok: true });
    }
    if (path === '/api/scan/redeem' && req.method === 'POST') {
      await limit('scan:' + clientIp(req), 90);
      const { ticket } = await jsonBody(req);
      if (typeof ticket !== 'string' || !/^[\w-]{32}$/.test(ticket)) throw fail(410, '终端已离线或扫码凭据无效');
      const token = scanRestoreToken(ticket);
      const ticketHash = digest(ticket), tokenHash = digest(token);
      const g = await store.get('scan:' + ticketHash) ?? await store.get('legacy-scan:' + tokenHash);
      const p = valid(g) && await store.findProcess(g, g.scope);
      if (!canAccess(g, p) || !online(p) || (p.scanHash !== ticketHash && !matchesRestore(p, tokenHash))) throw fail(410, '终端已离线或扫码凭据无效');
      const resume = await session(req, res, { key: p.key, scope: p.id }, token);
      audit('scan', g.key, p.id);
      return json(res, { id: p.id, resume });
    }
    if (path === restorePath && req.method === 'POST') {
      const saved = /^([a-f0-9]{64})\.([\w-]{43})$/.exec(cookiesOf(req).get(req.cookieNames.restore) || '');
      const { target, source = target, resume } = await jsonBody(req);
      const value = tabSessionValue(source, resume);
      if (!value && !saved) return json(res, { id: null });
      await limit('restore:' + clientIp(req), 90);
      // The tab can restore its existing revocable session, never mint a new one.
      if (value) {
        const g = await store.session({ scope: source, hash: digest(value) });
        if (valid(g) && g.scope === source) {
          const p = await store.findProcess(g, source);
          if (canAccess(g, p) && await canRestoreTo(p, target)) {
            if (!online(p)) throw fail(409, '设备已离线，正在等待重新连接。');
            const ttl = Math.min(PERSISTENT_COOKIE_MAX_AGE, expiry(g.key) - now());
            res.setHeader('Set-Cookie', cookie(req.cookieNames.scan, value, ttl));
            audit('scan-tab-restored', g.key, source);
            return json(res, { id: source, resume });
          }
        }
      }
      if (!saved) return json(res, { id: null });
      const [, id, token] = saved;
      const hash = digest(token);
      let p = await store.get('process:' + id);
      if (!matchesRestore(p, hash)) {
        const legacy = await store.get('legacy-scan:' + hash);
        p = valid(legacy) && await store.findProcess(legacy, legacy.scope);
        if (!canAccess(legacy, p) || !matchesRestore(p, hash) || !matchesProcess(p, id)) {
          if (target != null && target !== id) return json(res, { id: null });
          // An unverified cookie cannot distinguish another key's PTY from one still reconnecting.
          throw fail(409, '扫码终端暂不可用，重新连接后会自动恢复。');
        }
      }
      if (!valid(p) || !await canRestoreTo(p, target)) return json(res, { id: null });
      if (!online(p)) throw fail(409, '设备已离线，正在等待重新连接。');
      const refreshed = await session(req, res, { key: p.key, scope: p.id }, token);
      audit('scan-restored', p.key, id);
      return json(res, { id: p.id, resume: refreshed });
    }
    if (path === '/api/processes' && req.method === 'GET') {
      const target = url.searchParams.get('target');
      const g = await principal(req, target);
      if (!g) throw fail(401, '请登录网关');
      const rows = await store.list(g);
      const requested = target && rows.find(p => matchesProcess(p, target));
      const processes = rows.map(p => publicProcess(p === requested ? { ...p, id: target } : p));
      const scope = matchesProcess(requested, g.scope) ? target : (g.scope ?? null);
      return json(res, { identity: keyIdentity(g.key), scope, processes });
    }
    const rename = /^\/api\/processes\/([a-f0-9]{64})\/name$/.exec(path);
    if (req.method === 'PUT' && rename) {
      const { grant, body } = await directoryEdit(req, url);
      if (typeof body.name !== 'string' || body.name.length > 128 || /[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(body.name)) {
        throw fail(400, '名称最多 128 个字符，请使用单行文本。');
      }
      const name = body.name.trim();
      const p = await processFor(grant, rename[1]);
      if (!await store.renameProcess(p, name)) throw fail(404, '找不到进程');
      return json(res, { customName: name });
    }
    const offline = /^\/api\/processes\/offline(?:\/([a-f0-9]{64}))?$/.exec(path);
    if (req.method === 'DELETE' && offline) {
      const { grant: g } = await directoryEdit(req, url);
      const id = offline[1];
      const rows = id ? [await processFor(g, id)] : await store.list(g);
      let removed = 0;
      for (const p of rows) {
        if (!online(p) && await store.process(p, { removeOffline: true })) removed++;
      }
      if (id && !removed) throw fail(409, '会话状态已变化，请查看最新列表。');
      return json(res, { removed });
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
  let peerTLS, internal, advertiseUrl;
  if (redisUrl) {
    const c = cfg.cluster;
    if (!c?.ca || !c.cert || !c.key) throw Error('Redis 模式需要集群 CA、节点证书和私钥');
    if (!validId(node)) throw Error('节点 ID 无效');
    if (c.advertise_url !== undefined) advertiseUrl = peerOrigin(c.advertise_url);
    if (c.peers !== undefined) {
      if (!c.peers || typeof c.peers !== 'object' || Array.isArray(c.peers)) throw Error('peers 必须是节点地址映射');
      for (const address of Object.values(c.peers)) peerOrigin(address);
    }
    const pem = value => file ? readFileSync(resolve(dirname(file), value)) : value;
    peerTLS = { ca: pem(c.ca), cert: pem(c.cert), key: pem(c.key), rejectUnauthorized: true };
    internal = https.createServer({ ...peerTLS, requestCert: true }, (_req, res) => {
      res.writeHead(404); res.end();
    });
  }
  const store = new Store(redisUrl, cfg.namespace || 'my-cc');
  const ctx = { store, node, nodeInstance, agents, valid, audit, legacyName: key => cfg.legacyNames.get(key),
    allowsIp: ip => allowsRegistrationIp(cfg, ip), get maxPerIp() { return cfg.maxSessionsPerIp; } };
  async function upgrade(req, socket, head, peerRequest) {
    const url = new URL(req.url, 'http://localhost');
    await ready();
    if (!peerRequest && url.pathname === '/agent') {
      if (req.headers.origin) throw fail(403, '启动器连接无效');
      const ip = clientIp(req);
      if (!ctx.allowsIp(ip)) throw fail(403, '该 IP 不允许注册终端');
      const personalKey = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];
      const g = credential(personalKey);
      if (!g) { await limit('agent:' + ip, 60); throw fail(401, '凭据无效'); }
      return wss.handleUpgrade(req, socket, head, ws => acceptAgent(ctx, ws, g, personalKey, ip));
    }
    if (peerRequest) {
      // Only the mTLS listener accepts the public cookie scheme selected by another node.
      const scheme = req.headers['x-mcc-cookie-scheme'] ?? (cfg.public_origin?.startsWith('https://') ? 'https' : 'http');
      if (scheme !== 'http' && scheme !== 'https') throw fail(400);
      req.cookieNames = scheme === 'https' ? httpsCookies : httpCookies;
    } else browserRequest(req, true);
    const match = processPath.exec(url.pathname);
    if (!match || match[2] !== 'ws') throw fail(404);
    const g = await principal(req, match[1]), p = await processFor(g, match[1]);
    if (!online(p)) throw fail(409);
    const lastSeq = url.searchParams.get('lastSeq') || '0';
    const attentionOnly = url.searchParams.get('attention') === '1';
    if (attentionOnly && !p.supportsAttention) throw fail(409);
    if (!/^\d{1,20}$/.test(lastSeq) || BigInt(lastSeq) > 0xffffffffffffffffn) throw fail(400);
    const agent = agents.get(p.id);
    let peer, capture;
    const early = [];
    const local = p.nodeInstance ? p.nodeInstance === nodeInstance : p.node === node;
    if (local) {
      if (!canAccess(agent?.grant, p) || agent.generation !== p.generation || (peerRequest && url.searchParams.get('generation') !== p.generation)) throw fail(409);
    } else {
      if (peerRequest || !internal) throw fail(503);
      let address;
      if (p.nodeInstance) {
        const entry = await store.get('node:' + p.nodeInstance);
        if (entry?.id === p.node) address = entry.address;
      } else {
        // Only old gateways produce process records without an instance lease.
        const peers = initial.cluster.peers;
        if (peers && Object.hasOwn(peers, p.node)) address = peers[p.node];
      }
      if (!address) throw fail(503, '终端所在网关暂不可用');
      const target = new URL('/p/' + p.id + '/ws', peerOrigin(address));
      target.search = new URLSearchParams({ lastSeq, generation: p.generation });
      if (attentionOnly) target.searchParams.set('attention', '1');
      const name = g.ref.name;
      const headers = { Cookie: name + '=' + cookiesOf(req).get(name), 'X-Mcc-Cookie-Scheme': req.cookieNames === httpsCookies ? 'https' : 'http' };
      peer = new WebSocket(target, { ...peerTLS, headers, maxPayload: 128 * 1024, handshakeTimeout: 4000, perMessageDeflate: false });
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
      else localTerminal(ws, agent, lastSeq, attentionOnly);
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
  let active = false, checking;
  async function reconcile() {
    try {
      if (file) {
        const fresh = loadConfig(file);
        if (fresh.revision < cfg.revision || (fresh.revision === cfg.revision && fresh.fingerprint !== cfg.fingerprint)) throw Error();
        cfg = { ...initial, registration: fresh.registration, registrationNetworks: fresh.registrationNetworks,
          maxSessionsPerIp: fresh.maxSessionsPerIp, keys: fresh.keys, revision: fresh.revision,
          fingerprint: fresh.fingerprint, legacyNames: fresh.legacyNames, legacyFingerprints: fresh.legacyFingerprints };
      }
      if (!await store.revision(cfg.revision, cfg.fingerprint, cfg.legacyFingerprints)) throw Error('凭据配置尚未同步');
      await store.importDirectories();
      if (internal) {
        const address = advertiseUrl ?? listenerOrigin(internal, store.redis);
        await store.set('node:' + nodeInstance, { id: node, address }, LEASE);
      }
      authOK = true;
      await Promise.all([...agents].map(async ([id, agent]) => {
        const record = await store.get('process:' + id);
        if (!canAccess(agent.grant, record) || record.generation !== agent.generation || !ctx.allowsIp(record.registrationIp)) agent.ws.terminate();
      }));
      await Promise.all([...browsers].map(async ([ws, b]) => {
        const [grant, p] = await Promise.all([browserGrant(b.ref), store.get('process:' + b.id)]);
        if (!canAccess(grant, p) || grant.key !== b.key || !online(p) || p.generation !== b.generation) ws.terminate();
      }));
    } catch {
      authOK = false;
      for (const a of agents.values()) a.ws.terminate();
      for (const ws of browsers.keys()) ws.terminate();
    }
  }
  function maintain() {
    if (active) checking ??= reconcile().finally(() => { checking = undefined; });
    return checking;
  }
  const maintenance = setInterval(maintain, 5000).unref();
  store.redis?.on('ready', maintain);
  store.redis?.on('close', () => { authOK = false; });
  const listen = (listener, host, port) => new Promise((ok, no) => {
    listener.once('error', no);
    listener.listen(port, host, () => { listener.removeListener('error', no); ok(); });
  });
  async function close() {
    active = false;
    clearInterval(maintenance);
    store.redis?.off('ready', maintain);
    for (const s of sockets) s.destroy();
    await Promise.all([server, internal].filter(Boolean).map(s => new Promise(ok => s.close(ok))));
    await checking;
    // A lost Redis connection during shutdown leaves a bounded lease for Redis to expire.
    if (store.redis?.status === 'ready') await store.take('node:' + nodeInstance).catch(() => {});
    store.close();
  }
  return {
    async listen(port = cfg.port ?? 8080, clusterPort = cfg.cluster?.port || 8443) {
      try {
        if (internal) await listen(internal, cfg.cluster.host, clusterPort);
        await listen(server, cfg.host || '0.0.0.0', port);
        active = true;
        if (store.redis?.status === 'ready') await maintain();
        return server.address();
      } catch (err) {
        await close();
        throw err;
      }
    },
    close,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const [flag, value] = args;
  if (flag === '--issue-key' && (args.length === 1 || (args.length === 2 && value === '--env'))) {
    const key = secret();
    if (value === '--env') {
      console.log('personal_key = "' + key + '"\nGATEWAY_CREDENTIALS=\'' + JSON.stringify([{ sha256: digest(key) }]) + '\'');
    } else {
      console.log('personal_key = "' + key + '"\n\n[[credentials]]\nsha256 = "' + digest(key) + '"');
    }
  } else if (!flag || flag === '--config' && value) {
    try {
      const env = process.env;
      const legacy = '/etc/my-cc-gateway/server.toml';
      let file = value;
      if (!file && env.GATEWAY_PUBLIC_ORIGIN === undefined && env.GATEWAY_CREDENTIALS === undefined && env.GATEWAY_REGISTRATION === undefined) {
        file = env.GATEWAY_CONFIG || (existsSync(legacy) ? legacy : undefined);
      }
      const app = createGateway(file && resolve(file));
      const addr = await app.listen();
      console.info('my-cc gateway listening on ' + addr.address + ':' + addr.port);
      for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => app.close().then(() => process.exit(0)));
    } catch (err) {
      console.error('网关启动失败：' + err.message);
      process.exit(1);
    }
  } else { console.error('node server.mjs [--config FILE | --issue-key [--env]]'); process.exitCode = 2; }
}
