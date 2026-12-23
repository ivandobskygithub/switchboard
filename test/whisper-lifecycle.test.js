// whisper-manager with a stand-in server process.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const wm = require('../whisper-manager');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-whisper-'));
const binaryPath = path.join(dir, 'server.exe'), modelPath = path.join(dir, 'model.bin');
fs.writeFileSync(binaryPath, ''); fs.writeFileSync(modelPath, '');
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
const until = async (fn, label) => { for (let i = 0; i < 150; i++) { if (await fn()) return; await new Promise(r => setTimeout(r, 20)); } throw new Error('timeout: ' + label); };

/** Children that listen after `delay` ms and take 60 ms to die. */
function fakeSpawn(delay = 0) {
  const made = [];
  const spawn = (_file, args) => {
    const child = Object.assign(new EventEmitter(), { pid: made.length + 1, stdout: new EventEmitter(), stderr: new EventEmitter(), alive: true });
    const server = http.createServer((_q, res) => res.end('<title>Whisper.cpp Server</title>'));
    child.server = server;
    server.on('error', () => child.exit(1));
    const timer = setTimeout(() => server.listen(+args[args.indexOf('--port') + 1], '127.0.0.1'), delay);
    child.exit = (code) => { if (!child.alive) return; child.alive = false; clearTimeout(timer); server.closeAllConnections(); server.close(); child.emit('exit', code, null); };
    child.kill = () => setTimeout(() => child.exit(0), 60);
    made.push(child);
    return child;
  };
  return { spawn, made, alive: () => made.filter(c => c.alive).length };
}
const setup = async (fake, extra) => { const port = await freePort(); wm._internal.configure({ settings: { port, binaryPath, modelPath }, spawn: fake.spawn, ...extra }); return port; };
const status = () => wm.getStatus().status;

test('a restart leaves exactly one server, and callers share a start', async () => {
  const fake = fakeSpawn();
  await setup(fake);
  await Promise.all([wm.start(), wm.start()]);
  assert.deepEqual([fake.made.length, status()], [1, 'ready']);
  await wm.restart();
  await new Promise(r => setTimeout(r, 1200)); // longer than the first retry delay
  assert.deepEqual([fake.made.length, fake.alive(), status()], [2, 1, 'ready']);
  await wm.killChild();
  assert.equal(fake.alive(), 0);
});

test('a server that loads slowly becomes ready after all', async () => {
  const fake = fakeSpawn(700);
  await setup(fake, { healthTimeoutMs: 100 });
  await wm.start();
  assert.equal(status(), 'error');
  await until(() => status() === 'ready', 'ready');
  await wm.killChild();
});

test('a crashed server is brought back for a request, and a new port moves it', async () => {
  const fake = fakeSpawn();
  const port = await setup(fake);
  await wm.start();
  fake.made[0].exit(1);
  await wm.ensureReady();
  assert.deepEqual([status(), fake.alive()], ['ready', 1]);
  // Dead, but its exit is reported only later.
  const dying = fake.made.at(-1);
  dying.server.closeAllConnections(); dying.server.close();
  setTimeout(() => dying.exit(1), 150);
  await wm.ensureReady();
  assert.deepEqual([status(), fake.alive()], ['ready', 1]);
  const next = await freePort();
  await wm._internal.applySettings({ port: next, language: 'de' });
  await until(() => status() === 'ready' && wm.getStatus().port === next, 'moved');
  assert.equal(fake.alive(), 1);
  assert.equal(await wm._internal.probe('127.0.0.1', port, 300), false);
  const count = fake.made.length;
  await wm._internal.applySettings({ language: 'en' }); // nothing to restart for
  assert.equal(fake.made.length, count);
  await wm.killChild();
});

test('only a whisper server on the port is adopted, also when it comes late', async () => {
  const fake = fakeSpawn();
  const port = await setup(fake);
  wm._internal.configure({ settings: { port, autoStart: false, binaryPath, modelPath }, spawn: fake.spawn });
  const other = http.createServer((_q, res) => res.end('hello')).listen(port, '127.0.0.1');
  await wm.start();
  assert.equal(status(), 'stopped');
  other.closeAllConnections(); await new Promise(r => other.close(r));
  const real = http.createServer((_q, res) => res.end('Whisper.cpp Server')).listen(port, '127.0.0.1');
  await until(() => real.listening, 'listening');
  assert.equal((await wm._internal.refresh()).managedBy, 'external');
  await wm.killChild();
  assert.match(wm.getStatus().error, /keeps running/);
  assert.equal((await wm._internal.refresh()).status, 'stopped'); // stopped by hand stays so
  real.closeAllConnections(); real.close();
});
