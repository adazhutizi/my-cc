import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function listening(port) {
  const socket = createConnection({ host: '127.0.0.1', port });
  try { await once(socket, 'connect'); return true; }
  catch (err) { if (err.code === 'ECONNREFUSED') return false; throw err; }
  finally { socket.destroy(); }
}

const cases = [
  { name: 'no config', expect: 'personal' },
  { name: 'credentials only', saved: '', expect: 'personal' },
  { name: 'configured personal', saved: 'personal', expect: 'personal' },
  { name: 'configured enterprise', saved: 'enterprise', expect: 'enterprise' },
  { name: 'initialized enterprise', init: true, expect: 'enterprise' },
  { name: 'personal override', saved: 'enterprise', cli: 'personal', expect: 'personal' },
  { name: 'enterprise override', saved: 'personal', cli: 'enterprise', expect: 'enterprise' },
  { name: 'enterprise without credentials', cli: 'enterprise', expect: 'error' },
];

async function check(binary, scenario) {
  const dir = await mkdtemp(join(tmpdir(), 'my-cc-mode-'));
  const gateway = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(gateway, 'listening');
  let connections = 0, registrations = 0;
  gateway.on('connection', socket => {
    connections++;
    socket.on('message', bytes => {
      if (JSON.parse(bytes).type === 'register') {
        registrations++;
        socket.send(JSON.stringify({ type: 'registered', id: 'a'.repeat(64) }));
      }
    });
  });
  try {
    const env = { ...process.env, APPDATA: dir, XDG_CONFIG_HOME: dir, RUST_LOG: 'trace' };
    delete env.MCC_CONFIG;
    const args = [];
    const config = join(dir, 'my-cc', 'gateway.toml');
    const credentials = `gateway_url = "http://127.0.0.1:${gateway.address().port}"\npersonal_key = "${randomBytes(32).toString('hex')}"\n`;
    if (scenario.saved !== undefined) {
      await mkdir(join(dir, 'my-cc'));
      const mode = scenario.saved ? `mode = "${scenario.saved}"\n` : '';
      await writeFile(config, mode + credentials);
    }
    if (scenario.init) {
      const init = spawn(binary, ['--init', 'http://127.0.0.1:' + gateway.address().port],
        { env, stdio: 'ignore', windowsHide: true, timeout: 5000 });
      assert.deepEqual(await once(init, 'exit'), [0, null]);
      assert.equal(connections, 0);
    }
    if (scenario.cli) args.push('--mode', scenario.cli);
    const port = await freePort();
    args.push('--port', String(port), '--token', randomBytes(24).toString('hex'), '--',
      'node', fileURLToPath(import.meta.url), '--child');
    const child = spawn(binary, args, { env, windowsHide: true });
    const exit = once(child, 'exit');
    let output = '', errors = '';
    child.stdout.on('data', data => {
      output += data;
      if (output.includes('\x1b[6n')) {
        output = output.replaceAll('\x1b[6n', '');
        child.stdin.write('\x1b[1;1R');
      }
    });
    child.stderr.on('data', data => { errors += data; });
    const deadline = Date.now() + 5000;
    try {
      while (child.exitCode === null && Date.now() < deadline) {
        const transportReady = scenario.expect === 'enterprise' ? registrations > 0 : await listening(port);
        if (output.includes('MODE-PTY-READY') && transportReady) break;
        await sleep(30);
      }
      if (scenario.expect === 'error') {
        assert.ok(child.exitCode > 0);
        assert.ok(!output.includes('MODE-PTY-READY'));
      } else {
        assert.equal(child.exitCode, null, errors);
        assert.ok(output.includes('MODE-PTY-READY'), 'child PTY did not start');
        assert.ok(output.includes('MODE-CHILD-STDERR'), 'child stderr was lost');
      }
      assert.equal(await listening(port), scenario.expect === 'personal', 'personal listener');
      assert.equal(connections, scenario.expect === 'enterprise' ? 1 : 0, 'gateway connections');
      assert.equal(registrations, connections, 'agent registration');
      if (scenario.saved === 'enterprise' && !scenario.cli) {
        await writeFile(config, 'mode = "personal"\n' + credentials);
        for (const socket of gateway.clients) socket.terminate();
        const reconnectDeadline = Date.now() + 5000;
        while (registrations < 2 && Date.now() < reconnectDeadline) await sleep(30);
        assert.equal(registrations, 2, 'running enterprise session reconnects in its original mode');
        assert.equal(await listening(port), false);
      }
      console.log(basename(binary), scenario.name, 'passed');
    } finally {
      if (child.exitCode === null) {
        child.stdin.write('done\r');
        await Promise.race([exit, sleep(1000, undefined, { ref: false })]);
        if (child.exitCode === null) child.kill();
      }
      await exit;
      assert.equal(errors, '', 'launcher wrote diagnostics to stderr');
    }
  } finally {
    for (const ws of gateway.clients) ws.terminate();
    await new Promise(resolve => gateway.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[2] === '--child') {
  process.stderr.write('MODE-CHILD-STDERR\n');
  console.log('MODE-PTY-READY');
  createInterface({ input: process.stdin }).on('line', line => {
    if (line === 'done') process.exit(0);
    if (line === 'notice') process.stdout.write('\x1b[?1004h\x1b]777;notify;test;done\x07');
  });
} else {
  assert.equal(process.argv.length, 3, 'Pass the path to the built my-cc binary');
  const binary = resolve(process.argv[2]);
  await access(binary);
  for (const scenario of cases) await check(binary, scenario);
}
