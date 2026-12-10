import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createConnection, createServer, isIP } from 'node:net';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import Redis from 'ioredis';
import { createGateway } from '../server.mjs';
import { allowsKey, allowsRegistrationIp, digest, keyIdentity, loadConfig, processId, scanRestoreToken, scanTicket, secret } from '../config.mjs';
import { LEASE, Store } from '../store.mjs';

async function freePort() {
  const s = createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const port = s.address().port;
  await new Promise(ok => s.close(ok));
  return port;
}
const pause = ms => new Promise(ok => setTimeout(ok, ms));
async function until(fn, timeout = 5000) {
  const deadline = Date.now() + timeout;
  do { const value = await fn(); if (value) return value; await pause(50); } while (Date.now() < deadline);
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

test('注册网段和每 IP 并发配置支持环境变量与 TOML', async t => {
  const base = loadConfig(undefined, {});
  assert.equal(base.maxSessionsPerIp, 20);
  assert.ok(allowsRegistrationIp(base, '192.0.2.1'));
  const networks = ['192.0.2.24/30', '2001:db8::/64', '198.51.100.1', '::ffff:203.0.113.0/120'];
  const cfg = loadConfig(undefined, { GATEWAY_REGISTRATION_IP_ALLOWLIST: networks.join(', '), GATEWAY_MAX_SESSIONS_PER_IP: '3' });
  const dir = await mkdtemp(join(tmpdir(), 'mcc-ip-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.toml');
  await writeFile(path, 'registration="open"\nrevision=1\nmax_sessions_per_ip=3\nregistration_ip_allowlist=' + JSON.stringify(networks.toReversed()));
  const file = loadConfig(path, {});
  assert.equal(file.fingerprint, cfg.fingerprint);
  assert.notEqual(file.fingerprint, base.fingerprint);
  for (const c of [cfg, file]) {
    for (const ip of ['192.0.2.24', '192.0.2.27', '2001:db8::1', '198.51.100.1', '203.0.113.255']) assert.ok(allowsRegistrationIp(c, ip), ip);
    for (const ip of ['192.0.2.23', '192.0.2.28', '2001:db8:0:1::', '198.51.100.2']) assert.ok(!allowsRegistrationIp(c, ip), ip);
  }
  for (const list of ['', '::/0']) assert.ok(!allowsRegistrationIp(loadConfig(undefined, { GATEWAY_REGISTRATION_IP_ALLOWLIST: list }), '192.0.2.1'));
  for (const list of ['host.example', '192.0.2.1/33', '::1/129', '10.0.0.0/8,', '::1/-1']) {
    assert.throws(() => loadConfig(undefined, { GATEWAY_REGISTRATION_IP_ALLOWLIST: list }), /allowlist/);
  }
  for (const limit of ['0', '-1', '1.5', '', 'text']) {
    assert.throws(() => loadConfig(undefined, { GATEWAY_MAX_SESSIONS_PER_IP: limit }), /max_sessions_per_ip/);
  }
});

for (const cluster of [false, true]) test((cluster ? 'Redis 多节点' : '内存网关') + '按注册来源限制在线终端数', {
  skip: cluster && !(process.env.MCC_TEST_REDIS && process.env.MCC_TEST_PEM), timeout: 15000,
}, async t => {
  t.mock.method(console, 'info', () => {});
  const env = { GATEWAY_HOST: '127.0.0.1', GATEWAY_REGISTRATION_IP_ALLOWLIST: '192.0.2.0/24,2001:db8::/64' };
  const cap = cluster ? 2 : 20;
  if (cluster) {
    const pem = name => readFile(join(process.env.MCC_TEST_PEM, name + '.pem'), 'utf8');
    Object.assign(env, { GATEWAY_MAX_SESSIONS_PER_IP: String(cap), GATEWAY_NAMESPACE: 'cap-' + secret(8),
      GATEWAY_REDIS_URL: process.env.MCC_TEST_REDIS, GATEWAY_CLUSTER_CA: await pem('ca'),
      GATEWAY_CLUSTER_CERT: await pem('cert'), GATEWAY_CLUSTER_KEY: await pem('key') });
  }
  const apps = [], clients = [], origins = [], keys = [secret(), secret()];
  t.after(async () => {
    for (const ws of clients) ws.terminate();
    await Promise.all(apps.map(a => a.close()));
  });
  for (let i = 0; i < (cluster ? 2 : 1); i++) {
    const app = createGateway(undefined, cluster ? env.GATEWAY_REDIS_URL : '', env);
    apps.push(app);
    const origin = 'http://127.0.0.1:' + (await app.listen(0, 0)).port;
    await until(async () => (await request(origin, '/api/processes', 'GET')).status === 401);
    origins.push(origin);
  }
  const agent = async (node, ip, index, keyIndex = 0) => {
    const headers = { Authorization: 'Bearer ' + keys[keyIndex], ...ip };
    const { ws } = await connect(origins[node].replace('http:', 'ws:') + '/agent', { headers });
    clients.push(ws);
    const result = new Promise(resolve => {
      ws.once('message', buf => resolve(JSON.parse(buf)));
      ws.once('close', code => resolve({ code }));
    });
    ws.send(JSON.stringify({ type: 'register', instance: index.toString(16).padStart(32, '0'), device: 'pc', program: 'shell', started: 1 }));
    return { ...await result, index, keyIndex, ws };
  };
  const source = { 'X-Forwarded-For': '192.0.2.7, 127.0.0.1' };
  const sameIp = { 'X-Real-IP': '::ffff:192.0.2.7' }, otherIp = { 'X-Real-IP': '[2001:db8::1]:8080' };
  await assert.rejects(agent(0, {}, 1), /403/);
  await assert.rejects(agent(0, { 'X-Forwarded-For': '203.0.113.1', ...sameIp }, 1), /403/);
  const all = await Promise.all(Array.from({ length: cap + 1 }, (_, i) => agent(i % apps.length, i % 2 ? sameIp : source, i, i % 2)));
  const accepted = all.filter(a => a.type === 'registered');
  assert.equal(accepted.length, cap);
  assert.equal(all.filter(a => a.code === 1013).length, 1);
  const first = accepted[0], last = apps.length - 1;
  // The same logical process can reconnect at capacity; its previous socket cannot free the new slot.
  assert.equal((await agent(last, sameIp, first.index, first.keyIndex)).id, first.id);
  first.ws.terminate();
  assert.equal((await agent(0, source, 100)).code, 1013);
  assert.equal((await agent(last, otherIp, 100)).type, 'registered');
  // Moving the process to another address releases its old IP's slot.
  const moved = await agent(0, otherIp, first.index, first.keyIndex);
  assert.equal(moved.id, first.id);
  const replacement = await agent(last, source, 101);
  assert.equal(replacement.type, 'registered');
  const login = await request(origins[0], '/api/session', 'POST', { key: keys[first.keyIndex] });
  assert.equal(login.status, 200); // Browser at 127.0.0.1 is outside the registration allowlist.
  const list = () => request(origins[0], '/api/processes', 'GET', null, cookieOf(login)).then(r => r.json());
  const rows = (await list()).processes;
  assert.ok(rows.some(p => p.id === moved.id));
  assert.ok(rows.every(p => !('registrationIp' in p)));
  moved.ws.terminate();
  await until(async () => (await list()).processes.find(p => p.id === moved.id)?.online === false);
  assert.equal((await agent(last, otherIp, 102)).type, 'registered');
  assert.equal((await agent(last, source, 103)).code, 1013);
});

test('生成密钥无需用户名，名单只需要摘要', () => {
  const server = fileURLToPath(new URL('../server.mjs', import.meta.url));
  const output = execFileSync(process.execPath, [server, '--issue-key', '--env'], { encoding: 'utf8' });
  const key = /^personal_key = "([\w-]{43})"$/m.exec(output)?.[1];
  assert.ok(key);
  const value = /^GATEWAY_CREDENTIALS='(.+)'$/m.exec(output)?.[1];
  const cfg = loadConfig(undefined, { GATEWAY_PUBLIC_ORIGIN: 'https://example.test', GATEWAY_CREDENTIALS: value });
  assert.deepEqual(JSON.parse(value), [{ sha256: digest(key) }]);
  assert.ok(allowsKey(cfg, digest(key)));
  assert.ok(!value.includes(key));
  const toml = execFileSync(process.execPath, [server, '--issue-key'], { encoding: 'utf8' });
  assert.match(toml.trim(), /^personal_key = "[\w-]{43}"\s+\[\[credentials\]\]\s+sha256 = "[a-f0-9]{64}"$/);
});

test('密钥准入与旧名单的名称无关', () => {
  const sha256 = digest(secret());
  const env = { GATEWAY_PUBLIC_ORIGIN: 'https://example.test', GATEWAY_CREDENTIALS: JSON.stringify([{ user_id: 'alice', sha256 }]) };
  const cfg = loadConfig(undefined, env);
  assert.equal(cfg.keys.get(sha256), 0);
  for (const entry of [{ sha256 }, { sha256, user_id: 'renamed', key_id: 'changed' }]) {
    const renamed = loadConfig(undefined, { ...env, GATEWAY_CREDENTIALS: JSON.stringify([entry]) });
    assert.equal(renamed.fingerprint, cfg.fingerprint);
    assert.deepEqual(renamed.keys, cfg.keys);
  }
  assert.equal(cfg.revision, 1);
  const empty = loadConfig(undefined, {});
  const mixed = loadConfig(undefined, { ...env, GATEWAY_REGISTRATION: 'open' });
  const other = digest(secret());
  assert.equal(allowsKey(cfg, other), false);
  assert.ok(allowsKey(mixed, sha256) && allowsKey(mixed, other) && allowsKey(empty, other));
  assert.notEqual(keyIdentity(other), keyIdentity(sha256));
  assert.notEqual(mixed.fingerprint, cfg.fingerprint);
  assert.notEqual(keyIdentity(sha256), sha256);
  assert.throws(() => loadConfig(undefined, { GATEWAY_REGISTRATION: 'typo' }), /registration/);
  assert.throws(() => loadConfig(undefined, { ...env, GATEWAY_CREDENTIALS: sha256 }), { message: 'GATEWAY_CREDENTIALS 必须是有效的 JSON' });
  assert.throws(() => loadConfig(undefined, { ...env, GATEWAY_CREDENTIALS: '{}' }), /数组/);
  const clusterEnv = { ...env, GATEWAY_REDIS_URL: 'redis://localhost' };
  assert.deepEqual(loadConfig(undefined, { ...clusterEnv, GATEWAY_PORT: '9000', GATEWAY_CLUSTER_PORT: '9443' }),
    loadConfig(undefined, clusterEnv));
});

test('只配置密钥摘要时，登录校验有效期，目录只返回公开指纹', async t => {
  const active = secret(), expired = secret();
  const app = createGateway(undefined, '', { GATEWAY_HOST: '127.0.0.1', GATEWAY_CREDENTIALS:
    JSON.stringify([{ sha256: digest(active) }, { sha256: digest(expired), expires_at: 1 }]) });
  t.after(() => app.close());
  const base = 'http://127.0.0.1:' + (await app.listen(0)).port;
  assert.equal((await request(base, '/api/session', 'POST', { key: expired })).status, 401);
  const login = await request(base, '/api/session', 'POST', { key: active });
  assert.equal(login.status, 200);
  assert.deepEqual(await (await request(base, '/api/processes', 'GET', null, cookieOf(login))).json(),
    { identity: keyIdentity(digest(active)), scope: null, processes: [] });
});

test('个人密钥登录的 Cookie 和服务端会话均从登录起有效 24 小时，且不超过密钥本身的有效期', async t => {
  const start = Math.floor(Date.now() / 1000);
  let elapsed = 0;
  t.mock.method(Date, 'now', () => (start + elapsed) * 1000);
  const key = secret(), limited = secret();
  const app = createGateway(undefined, '', { GATEWAY_HOST: '127.0.0.1', GATEWAY_CREDENTIALS:
    JSON.stringify([{ sha256: digest(key) }, { sha256: digest(limited), expires_at: start + 90 }]) });
  t.after(() => app.close());
  const base = 'http://127.0.0.1:' + (await app.listen(0)).port;
  const login = async (key, maxAge) => {
    const res = await request(base, '/api/session', 'POST', { key });
    assert.equal(res.status, 200);
    assert.match(res.headers.getSetCookie()[0], new RegExp('; Max-Age=' + maxAge + '(?:;|$)'));
    return cookieOf(res);
  };
  const account = await login(key, 86400), short = await login(limited, 90);
  const status = async cookie => (await request(base, '/api/processes', 'GET', null, cookie)).status;
  elapsed = 89;
  assert.equal(await status(short), 200);
  elapsed = 90;
  assert.equal(await status(short), 401);
  elapsed = 8 * 3600 + 1;
  assert.equal(await status(account), 200);
  elapsed = 86400 - 1;
  assert.equal(await status(account), 200);
  elapsed = 86400;
  assert.equal(await status(account), 401);
});

test('代理入口自动识别，显式配置的固定入口优先', async t => {
  const key = secret(), external = 'https://external.example', pinned = 'https://fixed.example';
  for (const fixed of [false, true]) {
    const app = createGateway(undefined, '', { GATEWAY_HOST: '127.0.0.1',
      GATEWAY_CREDENTIALS: JSON.stringify([{ sha256: digest(key) }]),
      ...(fixed && { GATEWAY_PUBLIC_ORIGIN: pinned }) });
    t.after(() => app.close());
    const { port } = await app.listen(0);
    const base = 'http://127.0.0.1:' + port;
    const login = origin => fetch(base + '/api/session', { method: 'POST', headers: { Origin: origin,
      'X-Forwarded-Host': 'external.example', 'X-Forwarded-Proto': 'https', 'Content-Type': 'application/json' }, body: JSON.stringify({ key }) });
    const ok = await login(fixed ? pinned : external);
    assert.equal(ok.status, 200);
    assert.ok(ok.headers.getSetCookie()[0].includes('; Secure'));
    assert.equal((await login(fixed ? external : pinned)).status, 403);
    assert.equal((await login(base)).status, 403);
    assert.equal((await login('https://127.0.0.1:' + port)).status, 403);
    await assert.rejects(connect(base.replace('http:', 'ws:') + '/agent', { headers: { Authorization: 'Bearer ' + secret() } }), /401/);
  }
});

test('默认按 XFF、X-Real-IP、TCP 对端识别客户端，同一代理后的合法登录分别限流', async t => {
  t.mock.method(console, 'info', () => {});
  const keys = [secret(), secret()];
  const app = createGateway(undefined, '', { GATEWAY_HOST: '127.0.0.1',
    GATEWAY_CREDENTIALS: JSON.stringify(keys.map(key => ({ sha256: digest(key) }))) });
  t.after(() => app.close());
  const { port } = await app.listen(0);
  const origin = 'http://127.0.0.1:' + port;
  const login = async (key, forwarded) => {
    const res = await fetch(origin + '/api/session', { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', ...forwarded }, body: JSON.stringify({ key }) });
    await res.text();
    return res.status;
  };
  for (let i = 0; i < 60; i++) {
    assert.equal(await login(keys[i % 2], { 'X-Forwarded-For': '[2001:db8::1]:443, 192.0.2.' + (i + 1),
      'X-Real-IP': '192.0.2.10' }), 200);
  }
  assert.equal(await login(keys[0], { 'X-Forwarded-For': '2001:0db8::01' }), 429);
  assert.equal(await login(keys[0], { 'X-Forwarded-For': 'unknown', 'X-Real-IP': '2001:db8::1' }), 429);
  assert.equal(await login(keys[0], { 'X-Forwarded-For': '192.0.2.3:6789', 'X-Real-IP': '2001:db8::1' }), 200);
  assert.equal(await login(keys[0], {}), 200);
});

for (const redis of [false, true]) test((redis ? 'Redis' : '内存') + '注册名额随失联租约到期，旧心跳不能挤占新会话', {
  skip: redis && !process.env.MCC_TEST_REDIS,
}, async t => {
  const store = new Store(redis ? process.env.MCC_TEST_REDIS : '', 'quota-lease-' + secret(8));
  t.after(() => store.close());
  if (store.redis) await once(store.redis, 'ready');
  const options = { maxPerIp: 1 };
  const make = (id, ip, ttl) => ({ id, key: digest('test'), generation: id, registrationIp: ip, lease: Date.now() + ttl });
  const a = make('a', '192.0.2.1', 500), b = make('b', '192.0.2.2', 5000);
  assert.ok(await store.process(a, options));
  assert.ok(await store.process(b, options));
  // A move rejected by the destination must leave the original reservation intact.
  assert.equal(await store.process({ ...a, registrationIp: b.registrationIp, generation: 'moved' }, options), false);
  const next = make('c', a.registrationIp, 5000);
  assert.equal(await store.process(next, options), false);
  await until(() => store.process(next, options));
  assert.equal(await store.process({ ...a, lease: Date.now() + 5000 }, { ...options, expect: 'a' }), false);
  assert.ok(await store.process(b, { expect: 'b', remove: true }));
  assert.ok(await store.process({ ...next, registrationIp: b.registrationIp, generation: 'new' }, options));
  assert.equal(await store.process(next, { expect: 'c', remove: true }), false);
  assert.equal(await store.process(make('d', b.registrationIp, 5000), options), false);
});

// Set MCC_TEST_REDIS and MCC_TEST_PEM (ca.pem, cert.pem, key.pem) to run the same contract across mTLS gateways.
for (const [cluster, injected] of [[false, false], [false, true], [true, false], [true, true]]) test(
  (injected ? '环境变量' : 'TOML') + (cluster ? '：Redis 跨节点路由及重复扫码' : '：内存网关注册、扫码、隔离和终端流'), {
  skip: cluster && !(process.env.MCC_TEST_REDIS && process.env.MCC_TEST_PEM), timeout: 30000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mcc-gw-'));
  const keys = [secret(), secret()], alternateKey = secret(), namespace = 'test-' + secret(8);
  const ports = [await freePort(), await freePort()], tlsPorts = [await freePort(), await freePort()];
  const origins = ports.map(p => 'http://127.0.0.1:' + p);
  const apps = [], clients = [];
  let oldStore;
  const oldId = processId('archived-name', 'd'.repeat(32)), oldSession = secret();
  const oldScanValue = oldId + '.' + secret(16) + '.' + secret();
  t.after(async () => {
    clients.forEach(s => s.terminate());
    await Promise.all(apps.map(app => app.close()));
    await rm(dir, { recursive: true, force: true });
  });
  const keyBlock = (key, i) => `[[credentials]]\nuser_id="u${i}"\nkey_id="k${i}"\nsha256="${digest(key)}"\n`;
  for (let i = 0; i < (cluster ? 2 : 1); i++) {
    if (injected) {
      const env = { GATEWAY_HOST: '127.0.0.1', GATEWAY_NAMESPACE: namespace };
      if (cluster) {
        const pem = name => readFile(join(process.env.MCC_TEST_PEM, name + '.pem'), 'utf8');
        Object.assign(env, { GATEWAY_REDIS_URL: process.env.MCC_TEST_REDIS,
          GATEWAY_CLUSTER_CA: await pem('ca'), GATEWAY_CLUSTER_CERT: await pem('cert'), GATEWAY_CLUSTER_KEY: await pem('key') });
      }
      const app = createGateway(undefined, undefined, env);
      apps.push(app); await app.listen(ports[i], tlsPorts[i]);
      continue;
    }
    const file = join(dir, 'node' + i + '.toml');
    let doc = `revision=1\npublic_origin="${origins[i]}"\nhost="127.0.0.1"\nport=${ports[i]}\nnamespace="${namespace}"\n` + keys.map(keyBlock).join('');
    doc += `[[credentials]]\nuser_id="u0"\nkey_id="alternate"\nsha256="${digest(alternateKey)}"\n`;
    if (cluster) {
      const pem = name => JSON.stringify(join(process.env.MCC_TEST_PEM, name + '.pem'));
      doc += `[cluster]\nnode_id="n${i}"\nadvertise_url="wss://127.0.0.1:${tlsPorts[i]}"\nhost="127.0.0.1"\nport=${tlsPorts[i]}\nca=${pem('ca')}\ncert=${pem('cert')}\nkey=${pem('key')}\n[cluster.peers]\nn${1-i}="wss://127.0.0.1:${tlsPorts[1-i]}"\n`;
    }
    await writeFile(file, doc);
    if (cluster && i === 0) {
      const cfg = loadConfig(file);
      oldStore = new Store(process.env.MCC_TEST_REDIS, namespace);
      t.after(() => oldStore.close());
      await once(oldStore.redis, 'ready');
      assert.ok(await oldStore.revision(cfg.revision, cfg.legacyFingerprints[1]));
      const row = { id: oldId, owner: 'archived-name', key: digest(keys[0]), generation: 'old', lease: 0 };
      await oldStore.set('process:' + oldId, row, 300);
      await oldStore.redis.zadd(namespace + ':owner:archived-name', Date.now() + 300000, oldId);
      await oldStore.set('session:' + digest(oldSession), { owner: 'archived-name', key: row.key }, 300);
      await oldStore.redis.hset(namespace + ':scan-sessions:' + oldId, digest(oldScanValue),
        JSON.stringify({ owner: 'archived-name', key: row.key, scope: oldId }));
    }
    const app = createGateway(file, cluster ? process.env.MCC_TEST_REDIS : '');
    apps.push(app); await app.listen();
  }
  const a = origins[0], b = origins[cluster ? 1 : 0];
  await until(async () => (await request(a, '/api/processes', 'GET')).status === 401);
  const login = async (key, gateway) => cookieOf(await request(gateway, '/api/session', 'POST', { key }));
  assert.equal((await request(b, '/api/session', 'POST', { key: keys[0] }, '', 'https://unrelated.example')).status, 403);
  if (injected) assert.equal((await request(b, '/api/session', 'POST', { key: keys[0] })).status, 401);
  const launch = async (instance, scan, gateway = a, key = keys[0]) => {
    const agent = await connect(gateway.replace('http:', 'ws:') + '/agent', { headers: { Authorization: 'Bearer ' + key } });
    clients.push(agent.ws);
    agent.ws.send(JSON.stringify({ type: 'register', instance, device: 'desktop', program: 'test', started: 100, scan, attention: 0 }));
    return { ...agent, data: await agent.next() };
  };
  if (oldStore) {
    const savedDirectory = () => request(b, '/api/processes', 'GET', null, 'mcc=' + oldSession).then(r => r.json());
    assert.deepEqual((await savedDirectory()).processes.map(p => p.id), [oldId]);
    const renamed = await request(b, '/api/processes/' + oldId + '/name', 'PUT',
      { identity: keyIdentity(digest(keys[0])), name: '旧会话' }, 'mcc=' + oldSession);
    assert.equal(renamed.status, 200);
    const existing = await launch('d'.repeat(32), true);
    const currentId = processId(keyIdentity(digest(keys[0])), 'd'.repeat(32));
    assert.equal(existing.data.id, currentId);
    assert.deepEqual((await savedDirectory()).processes.map(p => p.id), [currentId]);
    assert.equal((await savedDirectory()).processes[0].customName, '旧会话');
    const redirect = await request(b, '/api/scan/redeem', 'POST', { ticket: scanTicket(keys[0], oldId) });
    assert.equal((await redirect.json()).id, currentId);
    const oldTab = () => request(b, '/api/processes?target=' + oldId, 'GET', null, 'mcc-scan=' + oldScanValue);
    assert.deepEqual((await (await oldTab()).json()).processes.map(p => p.id), [oldId]);
    const recordBefore = await oldStore.get('process:' + currentId);
    assert.equal(await oldStore.process({ ...recordBefore, aliases: [] }), false);
    assert.equal(await oldStore.process({ ...recordBefore, key: digest(alternateKey) }), false);
    assert.equal(await oldStore.process({ ...recordBefore, key: digest(alternateKey) }, { expect: recordBefore.generation, remove: true }), false);
    existing.ws.send(JSON.stringify({ type: 'exit' }));
    await until(async () => !(await savedDirectory()).processes.length);
    assert.equal((await oldTab()).status, 401);
  }
  const first = await launch('a'.repeat(32), true);
  const { id, ticket } = first.data;
  const list = async ck => (await (await request(b, '/api/processes', 'GET', null, ck)).json()).processes;
  const earlyScan = cookieOf(await request(b, '/api/scan/redeem', 'POST', { ticket }));
  assert.deepEqual((await list(earlyScan)).map(p => p.id), [id]);
  const second = await launch('b'.repeat(32), true);
  const ownIds = new Set([id, second.data.id]);
  assert.deepEqual(new Set((await list(earlyScan)).map(p => p.id)), ownIds);
  assert.equal(id, processId(keyIdentity(digest(keys[0])), 'a'.repeat(32)));
  const otherProcess = injected ? await launch('a'.repeat(32), true, b, keys[1]) : null;
  const owner = await login(keys[0], a), other = await login(keys[1], b);
  if (otherProcess) assert.notEqual(otherProcess.data.id, id);
  assert.equal(first.data.type, 'registered');
  assert.notEqual(second.data.ticket, ticket);
  const recoverLink = (key, target, cookie, source) => request(b, '/api/scan/link', 'POST', { key, target }, cookie, source);
  assert.deepEqual(await (await recoverLink(keys[0], id)).json(), { ticket });
  assert.deepEqual(new Set((await (await recoverLink(keys[0])).json()).processes.map(p => p.id)), new Set([id, second.data.id]));
  assert.deepEqual(await (await recoverLink(keys[1])).json(), otherProcess ? { ticket: otherProcess.data.ticket } : { processes: [] });
  assert.equal((await recoverLink(keys[1], id)).status, 404);
  assert.equal((await recoverLink(alternateKey, id)).status, injected ? 401 : 404);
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
  const resumeSibling = target => request(b, '/api/scan/restore', 'POST', { source: id, target, resume });
  assert.deepEqual(await (await resumeSibling(second.data.id)).json(), { id, resume });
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
  assert.equal((await (await restore(second.data.id)).json()).id, id);
  const unknownId = digest(secret()), invalidProof = secret();
  const unknown = await restore(unknownId, 'mcc-scan-restore=' + unknownId + '.' + invalidProof);
  const unverified = await restore(id, 'mcc-scan-restore=' + id + '.' + invalidProof);
  assert.equal(unverified.status, 409);
  assert.equal(unknown.status, unverified.status);
  assert.deepEqual(await unknown.json(), await unverified.json());
  assert.equal((await request(b, '/api/processes', 'GET', null, saved)).status, 401);
  const restored = await restore();
  assert.equal((await restored.json()).id, id);
  assert.deepEqual(new Set((await list(scoped)).map(p => p.id)), ownIds);
  assert.equal((await list(owner)).length, 2);
  assert.deepEqual((await list(other)).map(p => p.id), otherProcess ? [otherProcess.data.id] : []);
  assert.equal((await request(b, '/p/' + second.data.id + '/', 'GET', null, scoped)).status, 200);
  assert.equal((await request(b, '/p/' + second.data.id + '/terminal', 'GET', null, scoped)).status, 200);
  for (const [url, file] of [['/p/' + id + '/terminal', 'index.html'], ['/ui/terminal-viewport.js', 'terminal-viewport.js']]) {
    const res = await request(b, url, 'GET', null, scoped);
    assert.equal(res.status, 200);
    const original = await readFile(new URL('../../../static/' + file, import.meta.url));
    assert.ok(original.equals(Buffer.from(await res.arrayBuffer())), 'Gateway must serve the shared ' + file);
  }
  const browserUrl = b.replace('http:', 'ws:') + '/p/' + id + '/ws?lastSeq=12';
  const separate = otherProcess || await launch('a'.repeat(32), true, b, alternateKey);
  const separateSession = otherProcess ? other : await login(alternateKey, b);
  const separateId = separate.data.id;
  assert.notEqual(separateId, id);
  assert.equal((await (await restore(separateId)).json()).id, null);
  assert.equal((await (await resumeSibling(separateId)).json()).id, null);
  assert.deepEqual(new Set((await list(scoped)).map(p => p.id)), ownIds);
  assert.deepEqual((await list(separateSession)).map(p => p.id), [separateId]);
  assert.deepEqual(new Set((await list(owner)).map(p => p.id)), new Set([id, second.data.id]));
  for (const gateway of new Set([a, b])) {
    for (const [session, foreignId] of [[owner, separateId], [separateSession, id], [scoped, separateId]]) {
      const path = '/p/' + foreignId + '/';
      assert.equal((await request(gateway, path, 'GET', null, session)).status, 404);
      assert.equal((await request(gateway, path + 'terminal', 'GET', null, session)).status, 404);
      await assert.rejects(connect(gateway.replace('http:', 'ws:') + path + 'ws', { origin: gateway, headers: { Cookie: session } }), /404/);
    }
  }
  const mixedCookies = separateSession + '; ' + primary.split(';')[0];
  const mixed = await (await request(b, '/api/processes?target=' + id, 'GET', null, mixedCookies)).json();
  assert.equal(mixed.scope, id);
  assert.deepEqual(new Set(mixed.processes.map(p => p.id)), ownIds);
  const sibling = await (await request(b, '/api/processes?target=' + second.data.id, 'GET', null, mixedCookies)).json();
  assert.equal(sibling.scope, id);
  assert.deepEqual(new Set(sibling.processes.map(p => p.id)), ownIds);
  assert.deepEqual((await list(mixedCookies)).map(p => p.id), [separateId]);
  const mixedStream = await connect(browserUrl, { origin: b, headers: { Cookie: mixedCookies } });
  const siblingStream = await connect(b.replace('http:', 'ws:') + '/p/' + second.data.id + '/ws', { origin: b, headers: { Cookie: mixedCookies } });
  const separateStream = await connect(a.replace('http:', 'ws:') + '/p/' + separateId + '/ws', { origin: a, headers: { Cookie: separateSession } });
  const pairs = [[first, mixedStream, 65], [separate, separateStream, 66], [second, siblingStream, 67]];
  for (const [agent, client, marker] of pairs) {
    const opened = await agent.next();
    assert.equal(opened.type, 'open');
    const header = Buffer.alloc(4);
    header.writeUInt32BE(opened.stream);
    const output = Buffer.from([1, marker]), input = Buffer.from([2, marker]);
    agent.ws.send(Buffer.concat([header, output]));
    client.ws.send(input);
    assert.deepEqual(await client.next(), output);
    assert.deepEqual(await agent.next(), Buffer.concat([header, input]));
  }
  for (const [agent, client] of pairs) {
    client.ws.close();
    assert.equal((await agent.next()).type, 'close');
  }
  if (!injected) {
    // Both pre-upgrade URLs used the same public ID. Each original QR and cookie still selects its own PTY.
    const originalId = processId('u0', 'a'.repeat(32));
    for (const [key, current, loginCookie] of [[keys[0], id, owner], [alternateKey, separateId, separateSession]]) {
      const originalTicket = scanTicket(key, originalId);
      const legacyScan = await redeem(originalTicket);
      assert.equal((await legacyScan.json()).id, current);
      const secondFormat = processId(digest(key), originalId);
      assert.equal((await (await redeem(scanTicket(key, secondFormat))).json()).id, current);
      const tab = await (await request(b, '/api/processes?target=' + originalId, 'GET', null, cookieOf(legacyScan))).json();
      assert.equal(tab.scope, originalId);
      assert.deepEqual(new Set(tab.processes.map(p => p.id)), new Set(key === keys[0] ? [originalId, second.data.id] : [originalId]));
      assert.deepEqual(await (await recoverLink(key, originalId)).json(), { ticket: originalTicket });
      const token = scanRestoreToken(originalTicket);
      assert.equal((await (await restore(originalId, 'mcc-scan-restore=' + originalId + '.' + token)).json()).id, current);
      assert.equal((await (await restore(originalId, 'mcc-scan-restore=' + current + '.' + token)).json()).id, current);
      const foreignId = current === id ? separateId : id;
      assert.equal((await restore(foreignId, 'mcc-scan-restore=' + foreignId + '.' + token)).status, 409);
      assert.equal((await request(b, '/p/' + originalId + '/terminal', 'GET', null, loginCookie)).status, 200);
    }
  }
  if (cluster && !injected) {
    const config = loadConfig(join(dir, 'node0.toml'));
    for (const previous of config.legacyFingerprints) assert.equal(await oldStore.revision(config.revision, previous), false);
    const db = new Redis(process.env.MCC_TEST_REDIS);
    t.after(() => db.disconnect());
    const key = namespace + ':process:' + id;
    const original = await db.get(key), record = JSON.parse(original);
    // A missing new lease must not route through the legacy map.
    await db.set(key, JSON.stringify({ ...record, nodeInstance: secret(16) }), 'KEEPTTL');
    await assert.rejects(connect(browserUrl, { origin: b, headers: { Cookie: scoped } }), /503/);
    // A process registered by an older node still uses its configured address.
    delete record.nodeInstance;
    await db.set(key, JSON.stringify(record), 'KEEPTTL');
    const legacy = await connect(browserUrl, { origin: b, headers: { Cookie: scoped } });
    assert.equal((await first.next()).type, 'open');
    legacy.ws.close();
    assert.equal((await first.next()).type, 'close');
    await db.set(key, original, 'KEEPTTL');
  }
  if (injected) {
    const origin = 'https://terminal.example:8445';
    const forwarded = { 'X-Forwarded-Host': 'terminal.example:8445', 'X-Forwarded-Proto': 'https' };
    const redeemViaProxy = (source, headers = forwarded) => fetch(b + '/api/scan/redeem', { method: 'POST',
      headers: { Origin: source, ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket }) });
    for (const source of [b, 'http://terminal.example:8445', 'https://terminal.example', 'https://other.example:8445']) {
      assert.equal((await redeemViaProxy(source)).status, 403);
    }
    assert.equal((await redeemViaProxy(origin, { ...forwarded, 'X-Forwarded-Host': 'terminal.example, other.example' })).status, 400);
    assert.equal((await redeemViaProxy(origin, { ...forwarded, 'X-Forwarded-Proto': 'https, http' })).status, 400);
    assert.equal((await redeemViaProxy(origin, { ...forwarded, 'X-Forwarded-Port': '8446' })).status, 400);
    assert.equal((await redeemViaProxy(origin, { ...forwarded, 'X-Forwarded-Host': 'terminal.example', 'X-Forwarded-Port': '8445' })).status, 200);
    const proxyScan = await redeemViaProxy(origin);
    assert.equal(proxyScan.status, 200);
    assert.ok(proxyScan.headers.getSetCookie().every(c => c.includes('; Secure')));
    assert.match(cookieOf(proxyScan), /^__Host-mcc-scan=.*; __Secure-mcc-scan-restore=/);
    const headers = { ...forwarded, Cookie: cookieOf(proxyScan) };
    const directory = await fetch(b + '/api/processes', { headers });
    assert.deepEqual(new Set((await directory.json()).processes.map(p => p.id)), ownIds);
    await assert.rejects(connect(browserUrl, { origin: b, headers }), /403/);
    const proxied = await connect(browserUrl, { origin, headers });
    assert.equal((await first.next()).type, 'open');
    proxied.ws.close();
    assert.equal((await first.next()).type, 'close');
  }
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
  const watcher = await connect(browserUrl + '&attention=1', { origin: b, headers: { Cookie: scoped } });
  clients.push(watcher.ws);
  const focus = Buffer.from([0x0b, 0]);
  browser.ws.send(focus);
  assert.deepEqual(await first.next(), Buffer.concat([header, focus]));
  const rename = (processId, name, cookie = owner, target = '') => request(b, '/api/processes/' + processId + '/name'
    + (target && '?target=' + target), 'PUT', { identity: keyIdentity(digest(keys[0])), name }, cookie);
  assert.equal((await rename(id, '新名字', '')).status, 401);
  assert.equal((await rename(separateId, '新名字')).status, 404);
  assert.equal((await rename(id, '新名字', mixedCookies)).status, 409);
  for (const invalid of [null, 'x'.repeat(129), 'a\nb']) assert.equal((await rename(id, invalid)).status, 400);
  assert.deepEqual(await (await rename(id, '  发布终端  ', mixedCookies, id)).json(), { customName: '发布终端' });
  first.ws.send(JSON.stringify({ type:'title', version:1, title:'项目一', attention:1 }));
  const notice = Buffer.from([0x0c, 0, 0, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual(await watcher.next(), notice);
  assert.deepEqual(await browser.next(), notice);
  await until(async () => (await list(owner)).some(p => p.title === '项目一'));
  const named = await list(scoped);
  assert.equal(named.find(p => p.id === id).customName, '发布终端');
  assert.equal(named.find(p => p.id === second.data.id).customName, undefined);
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
  assert.equal((await list(owner)).find(p => p.id === id).customName, '发布终端');
  replacement.ws.send(JSON.stringify({ type: 'title', version: 1, title: '重连后的标题' }));
  await until(async () => (await list(owner)).some(p => p.id === id && p.title === '重连后的标题'));
  assert.deepEqual(await (await rename(id, '  ')).json(), { customName: '' });
  const restoredName = (await list(owner)).find(p => p.id === id);
  assert.equal(restoredName.customName, undefined);
  assert.equal(restoredName.title, '重连后的标题');
  const scanBeforeExit = await redeem();
  const beforeExit = await scanBeforeExit.json();
  const siblingUrl = b.replace('http:', 'ws:') + '/p/' + second.data.id + '/ws';
  const connectedSibling = await connect(siblingUrl, { origin: b, headers: { Cookie: cookieOf(scanBeforeExit) } });
  assert.equal((await second.next()).type, 'open');
  const siblingClosed = once(connectedSibling.ws, 'close');
  replacement.ws.send(JSON.stringify({type:'exit'}));
  await until(async () => !(await list(owner)).some(p => p.id === id));
  assert.equal((await redeem()).status, 410);
  assert.equal((await recoverLink(keys[0], id)).status, 404);
  assert.deepEqual(await (await recoverLink(keys[0])).json(), { ticket: second.data.ticket });
  assert.equal((await (await resumeTab(id, beforeExit.resume)).json()).id, null);
  assert.equal((await restore()).status, 409);
  assert.equal((await request(b, '/api/processes', 'GET', null, cookieOf(scans[1]))).status, 401);
  await assert.rejects(connect(siblingUrl, { origin: b, headers: { Cookie: cookieOf(scanBeforeExit) } }), /401/);
  await siblingClosed;
  assert.equal((await second.next()).type, 'close');
  second.ws.terminate();
  await until(async () => (await list(owner)).some(p => !p.online));
  assert.equal((await redeem(second.data.ticket)).status, 410);
  assert.equal((await rename(second.data.id, '离线时改名')).status, 200);
  await launch('b'.repeat(32), false);
  assert.ok((await list(owner)).some(p => p.id === second.data.id && p.online && p.customName === '离线时改名'));
  assert.equal((await redeem(second.data.ticket)).status, 200);
  const source = await launch('1'.repeat(32), true), idle = await launch('2'.repeat(32), false);
  const anotherIdle = await launch('4'.repeat(32), false);
  const foreign = await launch('3'.repeat(32), false, b, keys[1]);
  const scanCookie = cookieOf(await redeem(source.data.ticket));
  const mixedCookie = other + '; ' + scanCookie;
  const clear = (id = '', cookie = owner, target = '') => request(b, '/api/processes/offline'
    + (id && '/' + id) + (target && '?target=' + target), 'DELETE', { identity: keyIdentity(digest(keys[0])) }, cookie);
  assert.equal((await clear('', '')).status, 401);
  assert.equal((await clear(second.data.id)).status, 409);
  for (const agent of [source, idle, anotherIdle, foreign]) agent.ws.terminate();
  await until(async () => (await list(owner)).filter(p => !p.online).length === 3);
  await until(async () => (await list(other)).some(p => p.id === foreign.data.id && !p.online));
  assert.equal((await clear(foreign.data.id)).status, 404);
  assert.equal((await rename(source.data.id, '离线终端')).status, 200);
  assert.equal((await list(owner)).find(p => p.id === source.data.id).customName, '离线终端');
  assert.deepEqual(await (await clear(idle.data.id)).json(), { removed: 1 });
  assert.deepEqual(new Set((await list(owner)).map(p => p.id)), new Set([source.data.id, anotherIdle.data.id, second.data.id]));
  // With two keys in the cookie jar, the mutation must act on the directory the tab displayed.
  assert.equal((await clear('', mixedCookie)).status, 409);
  assert.deepEqual(await (await clear('', mixedCookie, source.data.id)).json(), { removed: 2 });
  assert.equal((await rename(source.data.id, '已删除')).status, 404);
  assert.deepEqual((await list(scanCookie)).map(p => p.id), [second.data.id]);
  assert.ok((await list(other)).some(p => p.id === foreign.data.id));
  assert.deepEqual(await (await clear()).json(), { removed: 0 });
  const reconnected = await launch('1'.repeat(32), true);
  assert.equal(reconnected.data.id, source.data.id);
  assert.equal(reconnected.data.ticket, source.data.ticket);
  assert.equal((await redeem(source.data.ticket)).status, 200);
  assert.ok((await list(scanCookie)).some(p => p.id === source.data.id && p.online && !p.customName));
  reconnected.ws.send(JSON.stringify({ type: 'exit' }));
  await until(async () => (await request(b, '/api/processes', 'GET', null, scanCookie)).status === 401);
  if (!cluster && !injected) {
    const third = await launch('c'.repeat(32), true);
    const oldScan = cookieOf(await redeem(third.data.ticket));
    const revoked = once(third.ws, 'close');
    const rotatedKey = secret();
    await writeFile(join(dir, 'node0.toml'), `revision=2\npublic_origin="${a}"\nhost="127.0.0.1"\nport=${ports[0]}\n` + keyBlock(rotatedKey, 0) + keyBlock(keys[1], 1));
    await revoked;
    assert.equal((await request(b, '/api/processes', 'GET', null, owner)).status, 401);
    const rotated = await launch('c'.repeat(32), true, a, rotatedKey);
    assert.notEqual(rotated.data.id, third.data.id);
    assert.notEqual(rotated.data.ticket, third.data.ticket);
    assert.equal((await redeem(third.data.ticket)).status, 410);
    assert.equal((await (await restore(rotated.data.id, oldScan)).json()).id, null);
    assert.equal((await redeem(rotated.data.ticket)).status, 200);
  }
});

test('Redis 节点在终端接入前登记，自动续租，同名实例独立下线和过期', {
  skip: !(process.env.MCC_TEST_REDIS && process.env.MCC_TEST_PEM), timeout: (LEASE + 30) * 1000,
}, async t => {
  const namespace = 'discovery-' + secret(8);
  const db = new Redis(process.env.MCC_TEST_REDIS);
  t.after(() => db.disconnect());
  const pem = name => readFile(join(process.env.MCC_TEST_PEM, name + '.pem'), 'utf8');
  const env = { GATEWAY_REGISTRATION: 'listed', GATEWAY_REDIS_URL: process.env.MCC_TEST_REDIS,
    GATEWAY_NODE_ID: 'gateway', GATEWAY_NAMESPACE: namespace,
    GATEWAY_CLUSTER_CA: await pem('ca'), GATEWAY_CLUSTER_CERT: await pem('cert'), GATEWAY_CLUSTER_KEY: await pem('key') };
  async function findInstance(previous) {
    for await (const keys of db.scanStream({ match: namespace + ':node:*' })) {
      const key = keys.find(key => key !== previous);
      if (key) return key;
    }
  }
  const advertised = 'wss://127.0.0.1:9443';
  let old = createGateway(undefined, undefined, { ...env, GATEWAY_HOST: '127.0.0.1', GATEWAY_ADVERTISE_URL: advertised });
  t.after(() => old?.close());
  await old.listen(0, 0);
  const oldKey = await until(() => findInstance());
  assert.deepEqual(JSON.parse(await db.get(oldKey)), { id: 'gateway', address: advertised });
  const ttl = await db.pttl(oldKey);
  assert.ok(ttl > 0 && ttl <= LEASE * 1000);
  await db.pexpire(oldKey, 1000);
  await until(async () => (await db.pttl(oldKey)) > (LEASE - 5) * 1000, 12000);

  const worker = `import {createGateway} from ${JSON.stringify(new URL('../server.mjs', import.meta.url).href)};
    await createGateway().listen(0, 0);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', worker], { env, stdio: 'ignore', windowsHide: true });
  const exit = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exit; });
  const newKey = await until(() => findInstance(oldKey));
  const entry = JSON.parse(await db.get(newKey));
  assert.equal(entry.id, 'gateway');
  const address = new URL(entry.address);
  const ip = db.stream.localAddress;
  assert.equal(address.protocol, 'wss:');
  assert.equal(address.hostname, isIP(ip) === 6 ? '[' + ip + ']' : ip);
  const socket = createConnection({ host: ip, port: Number(address.port || 443) });
  try { await once(socket, 'connect'); } finally { socket.destroy(); }
  await old.close();
  old = undefined;
  assert.equal(await db.get(oldKey), null);
  assert.equal(await db.exists(newKey), 1);
  child.kill('SIGKILL');
  await exit;
  // Observe Redis's actual production TTL after an ungraceful stop.
  const remaining = await db.pttl(newKey);
  assert.ok(remaining > 0 && remaining <= LEASE * 1000);
  await pause(remaining + 50);
  assert.equal(await db.get(newKey), null);
});
