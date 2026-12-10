import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { heartbeat } from '../transport.mjs';
import { HISTORY, LEASE, Store } from '../store.mjs';

test('空闲浏览器只接受已发探测的 Pong，失联后释放连接', t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 0 });
  const ws = new EventEmitter();
  ws.readyState = WebSocket.OPEN;
  const probes = [];
  ws.ping = p => probes.push(p);
  ws.terminate = () => { ws.readyState = WebSocket.CLOSED; ws.emit('close'); };
  heartbeat(ws);
  for (let i = 0; i < 6; i++) {
    t.mock.timers.tick(25000);
    assert.equal(ws.readyState, WebSocket.OPEN);
    ws.emit('pong', probes.at(-1));
  }
  for (let i = 0; i < 3; i++) {
    ws.emit('pong', probes[0]);
    t.mock.timers.tick(25000);
  }
  assert.equal(ws.readyState, WebSocket.CLOSED);
});

test('固定扫码链接随终端续租，旧连接清理不影响新连接', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const store = new Store();
  t.after(() => store.close());
  const old = {id:'one', key:'key', scanHash:'x', generation:'old', lease:Date.now() + LEASE * 1000};
  const replacement = {...old,generation:'new'};
  await store.process(old);
  const foreign = { ...old, key: 'other-key' };
  assert.equal(await store.process(foreign), false);
  assert.equal(await store.process(foreign, { expect: old.generation, remove: true }), false);
  assert.equal(await store.findProcess(foreign, old.id), null);
  assert.deepEqual(await store.list(foreign), []);
  await store.process(replacement);
  const grant = {key:'key', scope:'one'};
  for (let i = 0; i < 12; i++) {
    t.mock.timers.tick(15000);
    replacement.lease = Date.now() + LEASE * 1000;
    assert.ok(await store.process(replacement, {expect:'new'}));
    assert.deepEqual(await store.get('scan:x'), grant);
  }
  assert.equal(await store.process(old, {expect:'old',remove:true}), false);
  assert.deepEqual(await store.get('scan:x'), grant);
  assert.deepEqual(await store.list(grant), [replacement]);
  t.mock.timers.tick(LEASE * 1000);
  assert.equal(await store.get('scan:x'), null);
});

test('手机在后台数天仍可用原扫码会话，退出和 PTY 清理各自生效', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const store = new Store();
  t.after(() => store.close());
  const p = { id: 'one', key: 'key', generation: 'first', lease: 46000 };
  const grant = { key: p.key, scope: p.id };
  const phone = { scope: p.id, hash: 'phone' }, other = { scope: p.id, hash: 'other' };
  await store.process(p);
  assert.ok(await store.addScanSession(grant, phone.hash));
  assert.ok(await store.addScanSession(grant, other.hash));
  // Only the host renews its lease. Neither phone makes requests while asleep.
  for (let n = 0; n < 5; n++) {
    t.mock.timers.tick(12 * 3600 * 1000);
    p.lease = Date.now() + LEASE * 1000;
    assert.ok(await store.process(p, { expect: 'first' }));
  }
  assert.deepEqual(await store.session(phone), grant);
  await store.endSession(phone);
  assert.ok(!await store.session(phone));
  assert.deepEqual(await store.session(other), grant);
  await store.process({ ...p, generation: 'second' });
  assert.equal(await store.process(p, { expect: 'first', remove: true }), false);
  assert.deepEqual(await store.session(other), grant);
  await store.process(p, { expect: 'second', remove: true });
  assert.ok(!await store.session(other));
  assert.equal(await store.addScanSession(grant, phone.hash), false);
  await store.process(p);
  await store.addScanSession(grant, phone.hash);
  t.mock.timers.tick(HISTORY * 1000 + 1);
  assert.ok(!await store.session(phone));
});

test('清除离线快照时保留已续租或已重新注册的终端', async t => {
  const store = new Store();
  t.after(() => store.close());
  const stale = { id: 'one', key: 'key', generation: 'old', lease: 0 };
  const clear = () => store.process(stale, { removeOffline: true });
  await store.process(stale);
  await store.process({ ...stale, lease: Date.now() + 45000 }, { expect: 'old' });
  assert.equal(await clear(), false);
  await store.process({ ...stale, generation: 'new' });
  assert.equal(await clear(), false);
  assert.equal((await store.get('process:one')).generation, 'new');
});

test('自定义名称随进程续期，重命名不会延长离线记录的寿命', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const store = new Store();
  t.after(() => store.close());
  const p = { id: 'one', key: 'key', generation: 'first', lease: 0 };
  const day = HISTORY * 1000;
  await store.process(p);
  await store.renameProcess(p, '编译');
  t.mock.timers.tick(day - 1000);
  await store.process({ ...p, title: '新标题' }, { expect: 'first' });
  t.mock.timers.tick(day - 1000);
  assert.equal((await store.list(p))[0].customName, '编译');
  await store.renameProcess(p, '发布');
  t.mock.timers.tick(1001);
  assert.equal(await store.renameProcess(p, '过期'), false);
  await store.process(p);
  assert.deepEqual(await store.list(p), [p]);
});
