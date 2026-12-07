import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { createGateway } from '../server.mjs';
import { digest, secret } from '../config.mjs';

async function freePort() {
  const s = createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const port = s.address().port;
  await new Promise(ok => s.close(ok));
  return port;
}
const pause = ms => new Promise(ok => setTimeout(ok, ms));
async function until(fn) {
  for (let n = 0; n < 100; n++) { const value = await fn(); if (value) return value; await pause(50); }
  assert.fail('condition timed out');
}
async function connect(url, opts) {
  const ws = new WebSocket(url, opts), messages = [];
  ws.on('message', (buf, binary) => messages.push(binary ? buf : JSON.parse(buf)));
  await once(ws, 'open');
  return { ws, next: () => until(() => messages.shift()) };
}
async function request(base, path, method, body, cookie, source = base) {
  return fetch(base + path, { method, headers: { Origin: source, 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined, redirect: 'manual' });
}
const cookieOf = res => res.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');

// Set MCC_TEST_REDIS and MCC_TEST_PEM (ca.pem, cert.pem, key.pem) to run the same contract across mTLS gateways.
for (const cluster of [false, true]) test(cluster ? 'Redis 跨节点路由及重复扫码' : '内存网关注册、扫码、隔离和终端流', {
  skip: cluster && !(process.env.MCC_TEST_REDIS && process.env.MCC_TEST_PEM), timeout: 30000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mcc-gw-'));
  const keys = [secret(), secret()], alternateKey = secret(), namespace = 'test-' + secret(8);
  const ports = [await freePort(), await freePort()], tlsPorts = [await freePort(), await freePort()];
  const origins = ports.map(p => 'http://127.0.0.1:' + p);
  const apps = [], clients = [];
  t.after(async () => {
    clients.forEach(s => s.terminate());
    await Promise.all(apps.map(app => app.close()));
    await rm(dir, { recursive: true, force: true });
  });
  const keyBlock = (key, i) => `[[credentials]]\nuser_id="u${i}"\nkey_id="k${i}"\nsha256="${digest(key)}"\n`;
  for (let i = 0; i < (cluster ? 2 : 1); i++) {
    const file = join(dir, 'node' + i + '.toml');
    let doc = `revision=1\npublic_origin="${origins[i]}"\nhost="127.0.0.1"\nport=${ports[i]}\nnamespace="${namespace}"\n` + keys.map(keyBlock).join('');
    doc += `[[credentials]]\nuser_id="u0"\nkey_id="alternate"\nsha256="${digest(alternateKey)}"\n`;
    if (cluster) {
      const pem = name => JSON.stringify(join(process.env.MCC_TEST_PEM, name + '.pem'));
      doc += `[cluster]\nnode_id="n${i}"\nhost="127.0.0.1"\nport=${tlsPorts[i]}\nca=${pem('ca')}\ncert=${pem('cert')}\nkey=${pem('key')}\n[cluster.peers]\nn${1-i}="wss://127.0.0.1:${tlsPorts[1-i]}"\n`;
    }
    await writeFile(file, doc);
    const app = createGateway(file, cluster ? process.env.MCC_TEST_REDIS : '');
    apps.push(app); await app.listen();
  }
  const a = origins[0], b = origins[cluster ? 1 : 0];
  await until(async () => (await request(a, '/api/processes', 'GET')).status === 401);
  const login = async (key, gateway) => cookieOf(await request(gateway, '/api/session', 'POST', { key }));
  assert.equal((await request(b, '/api/session', 'POST', { key: keys[0] }, '', 'https://unrelated.example')).status, 403);
  const owner = await login(keys[0], a), other = await login(keys[1], b);
  const launch = async (instance, scan, gateway = a, key = keys[0]) => {
    const agent = await connect(gateway.replace('http:', 'ws:') + '/agent', { headers: { Authorization: 'Bearer ' + key } });
    clients.push(agent.ws);
    agent.ws.send(JSON.stringify({ type: 'register', instance, device: 'desktop', program: 'test', started: 100, scan }));
    return { ...agent, data: await agent.next() };
  };
  const first = await launch('a'.repeat(32), true), second = await launch('b'.repeat(32), true);
  const { id, ticket } = first.data;
  assert.equal(first.data.type, 'registered');
  assert.notEqual(second.data.ticket, ticket);
  const recoverLink = (key, target, cookie, source) => request(b, '/api/scan/link', 'POST', { key, target }, cookie, source);
  assert.deepEqual(await (await recoverLink(keys[0], id)).json(), { ticket });
  assert.deepEqual(new Set((await (await recoverLink(keys[0])).json()).processes.map(p => p.id)), new Set([id, second.data.id]));
  assert.deepEqual(await (await recoverLink(keys[1])).json(), { processes: [] });
  assert.equal((await recoverLink(keys[1], id)).status, 404);
  assert.equal((await recoverLink(alternateKey, id)).status, 404);
  assert.equal((await recoverLink(null, id, owner)).status, 401);
  assert.equal((await recoverLink(keys[0], id, null, 'https://unrelated.example')).status, 403);
  const redeem = (token = ticket) => request(b, '/api/scan/redeem', 'POST', { ticket: token });
  const scans = await Promise.all([redeem(), redeem()]);
  for (const res of scans) {
    assert.equal(res.status, 200);
    assert.equal((await res.json()).id, id);
  }
  const scoped = cookieOf(scans[0]);
  assert.notEqual(cookieOf(scans[1]), scoped);
  const primary = scans[0].headers.getSetCookie().find(c => c.startsWith('mcc-scan='));
  assert.ok(Number(/Max-Age=(\d+)/.exec(primary)[1]) > 9 * 3600);
  const rescanned = await request(b, '/api/scan/redeem', 'POST', { ticket }, primary.split(';')[0]);
  assert.equal(rescanned.headers.getSetCookie()[0], primary);
  const { resume } = await rescanned.json();
  const resumeTab = (target = id, token = resume, source = b) =>
    request(b, '/api/scan/restore', 'POST', { target, resume: token }, '', source);
  const tab = await resumeTab();
  assert.deepEqual(await tab.json(), { id, resume });
  assert.deepEqual(tab.headers.getSetCookie(), [primary]);
  assert.equal((await (await resumeTab(second.data.id)).json()).id, null);
  assert.equal((await (await resumeTab(id, resume.slice(0, -1) + (resume.endsWith('A') ? 'B' : 'A'))).json()).id, null);
  assert.equal((await resumeTab(id, resume, 'https://unrelated.example')).status, 403);
  const disposable = await (await redeem()).json();
  assert.equal((await request(b, '/api/session', 'DELETE', disposable)).status, 200);
  assert.equal((await (await resumeTab(id, disposable.resume)).json()).id, null);
  assert.equal((await (await resumeTab()).json()).id, id);
  const remember = scans[0].headers.getSetCookie().find(c => c.startsWith('mcc-scan-restore='));
  assert.ok(remember.includes('Path=/api/scan/restore; HttpOnly; SameSite=Strict'));
  assert.ok(!remember.includes(ticket) && !remember.includes(keys[0]));
  const saved = remember.split(';')[0];
  const restore = (target = id, proof = saved) => request(b, '/api/scan/restore', 'POST', { target }, proof);
  assert.equal((await request(b, '/api/scan/restore', 'POST', { target: id }, saved, 'https://unrelated.example')).status, 403);
  assert.equal((await (await restore(second.data.id)).json()).id, null);
  assert.equal((await (await restore(id, 'mcc-scan-restore=' + id + '.' + secret())).json()).id, null);
  assert.equal((await request(b, '/api/processes', 'GET', null, saved)).status, 401);
  const restored = await restore();
  assert.equal((await restored.json()).id, id);
  const list = async ck => (await (await request(b, '/api/processes', 'GET', null, ck)).json()).processes;
  assert.equal((await list(scoped)).length, 1);
  assert.equal((await list(owner)).length, 2);
  assert.equal((await list(other)).length, 0);
  assert.equal((await request(b, '/p/' + second.data.id + '/', 'GET', null, scoped)).status, 404);
  assert.equal((await request(b, '/p/' + second.data.id + '/terminal', 'GET', null, scoped)).status, 404);
  for (const [url, file] of [['/p/' + id + '/terminal', 'index.html'], ['/ui/terminal-viewport.js', 'terminal-viewport.js']]) {
    const res = await request(b, url, 'GET', null, scoped);
    assert.equal(res.status, 200);
    const original = await readFile(new URL('../../../static/' + file, import.meta.url));
    assert.ok(original.equals(Buffer.from(await res.arrayBuffer())), 'Gateway must serve the shared ' + file);
  }
  const browserUrl = b.replace('http:', 'ws:') + '/p/' + id + '/ws?lastSeq=12';
  await assert.rejects(connect(browserUrl, { origin: b, headers: { Cookie: other } }), /404/);
  await assert.rejects(connect(browserUrl, { origin: 'https://unrelated.example', headers: { Cookie: owner } }), /403/);
  const browser = await connect(browserUrl, { origin: b, headers: { Cookie: scoped } });
  clients.push(browser.ws);
  const open = await first.next();
  assert.equal(open.type, 'open'); assert.equal(open.lastSeq, '12');
  const header = Buffer.alloc(4); header.writeUInt32BE(open.stream);
  const replay = Buffer.from([10,0]);
  first.ws.send(Buffer.concat([header, replay]));
  assert.deepEqual(await browser.next(), replay);
  browser.ws.send(Buffer.from([2,48]));
  assert.deepEqual(await first.next(), Buffer.concat([header, Buffer.from([2,48])]));
  browser.ws.send(Buffer.from([7]));
  assert.deepEqual(await browser.next(), Buffer.from([8]));
  first.ws.send(JSON.stringify({ type:'title', version:1, title:'项目一' }));
  await until(async () => (await list(owner)).some(p => p.title === '项目一'));
  const closed = once(browser.ws,'close');
  const loggedOut = await request(b, '/api/session', 'DELETE', null, scoped);
  assert.equal(loggedOut.status, 200);
  assert.ok(loggedOut.headers.getSetCookie().some(c => c.startsWith('mcc-scan-restore=; Path=/api/scan/restore;') && c.includes('Max-Age=0')));
  await closed;
  assert.equal((await request(b, '/api/processes', 'GET', null, scoped)).status, 401);
  assert.equal((await (await resumeTab()).json()).id, null);
  const replacement = await launch('a'.repeat(32), true, b);
  assert.equal(replacement.data.id, id);
  assert.equal(replacement.data.ticket, ticket);
  first.ws.terminate();
  await until(async () => (await list(owner)).some(p => p.id === id && p.online));
  const beforeExit = await (await redeem()).json();
  replacement.ws.send(JSON.stringify({type:'exit'}));
  await until(async () => !(await list(owner)).some(p => p.id === id));
  assert.equal((await redeem()).status, 410);
  assert.equal((await recoverLink(keys[0], id)).status, 404);
  assert.deepEqual(await (await recoverLink(keys[0])).json(), { ticket: second.data.ticket });
  assert.equal((await (await resumeTab(id, beforeExit.resume)).json()).id, null);
  assert.equal((await restore()).status, 409);
  assert.equal((await request(b, '/api/processes', 'GET', null, cookieOf(scans[1]))).status, 401);
  second.ws.terminate();
  await until(async () => (await list(owner)).some(p => !p.online));
  assert.equal((await redeem(second.data.ticket)).status, 410);
  await launch('b'.repeat(32), false);
  assert.equal((await redeem(second.data.ticket)).status, 200);
  if (!cluster) {
    const third = await launch('c'.repeat(32), true);
    const oldScan = cookieOf(await redeem(third.data.ticket));
    const revoked = once(third.ws, 'close');
    const rotatedKey = secret();
    await writeFile(join(dir, 'node0.toml'), `revision=2\npublic_origin="${a}"\nhost="127.0.0.1"\nport=${ports[0]}\n` + keyBlock(rotatedKey, 0) + keyBlock(keys[1], 1));
    await revoked;
    assert.equal((await request(b, '/api/processes', 'GET', null, owner)).status, 401);
    const rotated = await launch('c'.repeat(32), true, a, rotatedKey);
    assert.equal(rotated.data.id, third.data.id);
    assert.notEqual(rotated.data.ticket, third.data.ticket);
    assert.equal((await redeem(third.data.ticket)).status, 410);
    assert.equal((await (await restore(rotated.data.id, oldScan)).json()).id, null);
    assert.equal((await redeem(rotated.data.ticket)).status, 200);
  }
});
