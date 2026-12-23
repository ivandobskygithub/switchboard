const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Writable } = require('stream');
const { createVoiceRecordings } = require('../voice-recordings');

const quiet = { warn() {} };
const make = (extra) => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-voice-')), 'voice-tmp');
  return { dir, v: createVoiceRecordings({ dir: () => dir, log: quiet, ...extra }) };
};
const bytes = (s) => new Uint8Array(Buffer.from(s));
const within = (p, ms = 2000) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error('hung')), ms).unref())]);

test('chunks land on disk in order and are counted', async () => {
  const { v } = make();
  const { recordingId: id } = v.start();
  assert.equal((await v.chunk(id, 0, bytes('ab'))).ok, true);
  assert.equal((await v.chunk(id, 1, bytes('cd'))).chunksReceived, 2);
  const done = await v.stop(id);
  assert.equal(fs.readFileSync(done.path, 'utf8'), 'abcd');
  assert.deepEqual([done.sizeBytes, done.orderError, done.writeError], [4, null, null]);
});

test('a skipped or repeated chunk is refused and reported', async () => {
  const { v } = make();
  const { recordingId: id } = v.start();
  await v.chunk(id, 0, bytes('a'));
  assert.equal((await v.chunk(id, 2, bytes('c'))).expectedSeq, 1);
  assert.equal((await v.chunk(id, undefined, bytes('c'))).ok, false);
  assert.match((await v.stop(id)).orderError, /out-of-order/);
});

test('a disk failure during a slow write ends the recording instead of hanging it', async () => {
  // The buffer is full after any write, and the write itself fails.
  const createWriteStream = () => new Writable({ highWaterMark: 1, write(_c, _e, cb) { setTimeout(() => cb(new Error('ENOSPC')), 20); } });
  const { v } = make({ createWriteStream });
  const { recordingId: id } = v.start();
  assert.match((await within(v.chunk(id, 0, bytes('abc')))).error, /ENOSPC/);
  assert.match((await within(v.stop(id))).writeError, /ENOSPC/);
});

test('cancel removes the file', async () => {
  const { v } = make();
  const { recordingId: id, path: file } = v.start();
  await v.chunk(id, 0, bytes('a'));
  await v.cancel(id);
  assert.equal(fs.existsSync(file), false);
});

test('only the newest 20 recordings are kept', async () => {
  const { dir, v } = make();
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 25; i++) { const f = path.join(dir, `old-${i}.webm`); fs.writeFileSync(f, 'x'); fs.utimesSync(f, 1000 + i, 1000 + i); }
  await v.stop(v.start().recordingId);
  const left = fs.readdirSync(dir);
  assert.equal(left.length, 20);
  assert.ok(!left.includes('old-0.webm') && left.includes('old-24.webm'));
});

test('a recording is posted to whisper on this machine', async () => {
  const { v } = make();
  let seen = '';
  const server = http.createServer((req, res) => { req.on('data', d => { seen += d; }).on('end', () => res.end('{"text":"hello"}')); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const { recordingId: id } = v.start();
    await v.chunk(id, 0, bytes('AUDIO'));
    const { path: file } = await v.stop(id);
    assert.deepEqual(await v.transcribe(file, { port: server.address().port, language: 'en' }), { ok: true, transcript: 'hello' });
    assert.match(seen, /AUDIO[\s\S]*name="language"\r\n\r\nen\r\n/);
  } finally { server.close(); }
});

test('no other file, and no other machine', async () => {
  const { dir, v } = make();
  const { path: file } = await v.stop(v.start().recordingId);
  const secret = path.join(path.dirname(dir), 'secret.webm');
  fs.writeFileSync(secret, 'x');
  assert.match((await v.transcribe(secret)).error, /not a voice recording/);
  assert.match((await v.transcribe(path.join(dir, '..', 'secret.webm'))).error, /not a voice recording/);
  assert.match((await v.transcribe(file, { host: 'example.com' })).error, /this machine/);
  assert.match((await v.transcribe(file, { language: 'en\r\nX: y' })).error, /language/);
});

test('a server that never answers is given up on; one that restarts is retried', async () => {
  const start = async (server) => { await new Promise(r => server.listen(0, '127.0.0.1', r)); return server.address().port; };
  const mute = http.createServer(() => {});
  const { v, dir } = make({ timeoutMs: 100 });
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'a.webm'); fs.writeFileSync(file, 'x');
  const r = await within(v.transcribe(file, { port: await start(mute) }));
  assert.match(r.error, /no answer/);
  mute.closeAllConnections(); mute.close();

  const good = http.createServer((req, res) => { req.resume(); req.on('end', () => res.end('{"text":"back"}')); });
  const port = await start(good);
  await new Promise(r2 => { good.closeAllConnections(); good.close(r2); });
  let asked = 0;
  const second = createVoiceRecordings({ dir: () => dir, log: quiet, ensureServer: async () => { asked++; await new Promise(r2 => good.listen(port, '127.0.0.1', r2)); } });
  assert.deepEqual([(await within(second.transcribe(file, { port }))).transcript, asked], ['back', 1]);
  good.closeAllConnections(); good.close();
});
