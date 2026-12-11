import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { runInNewContext } from 'node:vm';
import { WebSocket } from 'ws';
import { createGateway } from '../server.mjs';
import { secret } from '../config.mjs';

function loadTerminal(page) {
  // Use the shipped xterm parser and buffer. Cursor checks do not need a canvas.
  const scope = { setTimeout, clearTimeout, queueMicrotask, navigator, performance, console,
    document: { createElement: () => ({ getContext: () => null }) } };
  scope.window = scope;
  runInNewContext(page.match(/<script>([\s\S]*?)<\/script>/)[1], scope);
  return scope.Terminal;
}

async function outputPosition(Terminal, trace, cols, rows, marker) {
  const offset = trace.indexOf(marker);
  assert.ok(offset >= 0, 'child output missing');
  const term = new Terminal({ cols, rows });
  try {
    await new Promise(done => term.write(trace.slice(0, offset + marker.length), done));
    const screen = term.buffer.active;
    assert.ok(screen.getLine(screen.baseY + screen.cursorY).translateToString(true).includes(marker));
    return [screen.cursorX, screen.cursorY];
  } finally {
    term.dispose();
  }
}

if (process.argv[2] === '--shell') {
  // A shared console already contains the invoking shell's output and command line.
  process.stdout.write('shell history\r\n'.repeat(Number(process.argv[3])));
  const child = spawnSync(process.argv[4], process.argv.slice(5), { stdio: 'inherit' });
  process.exitCode = child.status ?? 1;
} else if (process.argv[2] === '--child') {
  process.chdir(tmpdir());
  process.stdout.write('\x1b]2;MCC title\x07\r\nMCC-READY\r\n');
  createInterface({ input: process.stdin }).on('line', text => {
    if (text === 'auto') {
      const nested = spawnSync(process.argv[3], ['--autostart', 'first', '--mode', 'enterprise', '--config', 'missing.toml'],
        { encoding: 'utf8', timeout: 3000 });
      assert.equal(nested.status, 0, 'shell startup inside my-cc must return immediately');
      assert.equal(nested.stdout + nested.stderr, '');
      const child = spawnSync(process.argv[3], ['--qr', 'auto'], { stdio: ['ignore', 'inherit', 'inherit'], timeout: 5000 });
      assert.equal(child.status, 0, 'automatic QR command failed');
    }
    console.log('confirmed:' + text.toUpperCase());
  });
} else {
  const deadline = setTimeout(() => { console.error('real PTY verification timed out'); process.exit(1); }, 50000);
  console.info = () => {}; // stdout is the handshake with the PTY test driver.
  const dir = await mkdtemp(join(tmpdir(), 'mcc-linked-'));
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port, origin = 'http://127.0.0.1:' + port;
  await new Promise(ok => listener.close(ok));
  const key = secret(), agent = join(dir, 'gateway.toml');
  const env = { GATEWAY_HOST: '127.0.0.1' };
  await writeFile(agent, `mode="enterprise"\ngateway_url="${origin}"\npersonal_key="${key}"`);
  let gateway = createGateway(undefined, '', env);
  let socket;
  const sleep = ms => new Promise(ok => setTimeout(ok, ms));
  const post = (path, data) => fetch(origin + path, { method:'POST', headers:{ Origin:origin, 'Content-Type':'application/json', Connection:'close' }, body:JSON.stringify(data) });
  const processes = async cookie => (await (await fetch(origin + '/api/processes', { headers:{ Cookie:cookie, Connection:'close' } })).json()).processes;
  const lateGateway = process.argv.includes('--late-gateway');
  const manualQr = process.argv.includes('--manual-qr');
  const control = createInterface({ input: process.stdin });
  const commands = control[Symbol.asyncIterator]();
  try {
    if (lateGateway) {
      console.log(agent);
      assert.equal((await commands.next()).value, 'local-ready');
    }
    await gateway.listen(port);
    if (!lateGateway) console.log(agent);
    let login = await post('/api/session', { key });
    while (login.status === 401) { await sleep(250); login = await post('/api/session', { key }); }
    assert.equal(login.status, 200);
    const ownerCookie = login.headers.getSetCookie()[0].split(';')[0];
    let registered;
    while (!(registered = (await processes(ownerCookie)).find(p => p.online))) await sleep(25);
    assert.equal(registered.startFolder, basename(import.meta.dirname));
    const ticket = createHmac('sha256', key).update('my-cc/scan/v1\0' + registered.id).digest().subarray(0, 24).toString('base64url');
    // Send the expected QR payload over the private test pipe. The driver checks the actual terminal glyphs.
    console.log(origin + '/#scan/' + ticket);
    const res = await post('/api/scan/redeem', { ticket });
    assert.equal(res.status, 200);
    const saved = res.headers.getSetCookie().find(c => c.startsWith('mcc-scan-restore=')).split(';')[0];
    let cookie = res.headers.getSetCookie()[0].split(';')[0];
    const { id } = await res.json();
    assert.equal(id, registered.id);
    let seq = 0, cols, rows;
    async function exchange(input, from) {
      let output = '', ended = false, full;
      socket = new WebSocket(origin.replace('http:', 'ws:') + '/p/' + id + '/ws?lastSeq=' + from, { origin, headers:{ Cookie:cookie } });
      socket.on('message', b => {
        if (b[0] === 1) { seq = Number(b.readBigUInt64BE(1)); output += b.subarray(9).toString(); }
        if (b[0] === 3) { rows = b.readUInt16BE(1); cols = b.readUInt16BE(3); }
        if (b[0] === 10) full = b[1] === 1;
        if (b[0] === 9) ended = true;
      });
      await once(socket, 'open');
      while (!ended) await sleep(25);
      assert.equal(full, from === 0);
      if (!from) while (!output.includes('MCC-READY')) await sleep(25);
      socket.send(Buffer.concat([Buffer.from([2]), Buffer.from(input + '\r')]));
      while (!output.includes('confirmed:' + input.toUpperCase())) await sleep(25);
      assert(!output.includes(ticket) && !output.includes('/#scan/') && !/[█▀▄]/u.test(output));
      assert(!output.includes('shell history'));
      assert(!output.includes('扫码打开当前终端'));
      socket.close();
      await once(socket, 'close');
      return output;
    }
    const first = await exchange('one', 0);
    const page = await fetch(origin + '/p/' + id + '/terminal', { headers:{ Cookie:cookie } });
    assert.equal(page.status, 200);
    const Terminal = loadTerminal(await page.text());
    const host = JSON.parse((await commands.next()).value);
    assert.deepEqual([cols, rows], [host.cols, host.rows], 'browser and host grid differ');
    const positionIn = (trace, marker) => outputPosition(Terminal, trace, cols, rows, marker);
    const firstLine = await positionIn(host.trace, 'MCC-READY');
    const firstReply = await positionIn(host.trace, 'confirmed:ONE');
    if (!manualQr) assert.ok(firstLine[1] > 1, 'host output starts below the QR');
    assert.deepEqual(await positionIn(first, 'MCC-READY'), firstLine, 'browser and host cursor differ');
    assert.deepEqual(await positionIn(first, 'confirmed:ONE'), firstReply, 'live input echo is offset');
    while (!(await processes(cookie)).some(p => p.title === 'MCC title')) await sleep(50);
    await gateway.close();
    gateway = createGateway(undefined, '', env);
    await gateway.listen(port);
    const restore = () => fetch(origin + '/api/scan/restore', { method: 'POST', headers: {
      Origin: origin, 'Content-Type': 'application/json', Cookie: saved,
    }, body: JSON.stringify({ target: id }) });
    let resumed = await restore();
    while (resumed.status === 409) { await sleep(100); resumed = await restore(); }
    assert.equal(resumed.status, 200);
    assert.equal((await resumed.json()).id, id);
    cookie = resumed.headers.getSetCookie()[0].split(';')[0];
    while (!(await processes(cookie)).some(p => p.id === id && p.online && p.title === 'MCC title')) await sleep(100);
    assert.equal((await processes(cookie)).find(p => p.id === id).startFolder, registered.startFolder);
    await exchange('two', seq);
    if (manualQr) {
      const sibling = new WebSocket(origin.replace('http:', 'ws:') + '/agent', { headers: { Authorization: 'Bearer ' + key } });
      try {
        await once(sibling, 'open');
        sibling.send(JSON.stringify({ type: 'register', instance: '0'.repeat(32), device: 'another device', program: 'shell', started: 1 }));
        assert.equal(JSON.parse((await once(sibling, 'message'))[0]).type, 'registered');
        await exchange('auto', seq);
      } finally {
        sibling.terminate();
      }
    }
    const refreshed = await exchange('three', 0);
    assert.deepEqual(await positionIn(refreshed, 'MCC-READY'), firstLine, 'refreshed screen differs');
    clearTimeout(deadline);
  } finally {
    control.close();
    socket?.terminate();
    await gateway.close();
    await rm(dir, {force:true,recursive:true});
  }
  console.log('verified');
}
