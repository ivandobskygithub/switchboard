// public/voice.js against a fake microphone, page and main process.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function load(chunk, { openMic = async () => {}, window: extra = {} } = {}) {
  const listeners = {};
  const calls = { sent: [], chunks: [], stopped: 0, transcribed: 0, logs: [], text: [] };
  let recorder;
  const element = () => new Proxy(function () {}, {
    get: (t, k) => (k === Symbol.toPrimitive ? () => '' : k in t ? t[k] : (t[k] = element())),
    set: (t, k, v) => { if (typeof v === 'string' && /textContent|innerHTML|innerText/.test(String(k))) calls.text.push(v); t[k] = v; return true; },
    apply: () => element(),
  });
  class MediaRecorder {
    constructor() { this.state = 'inactive'; this.mimeType = 'audio/webm'; recorder = this; }
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; setImmediate(() => this.onstop?.()); }
    static isTypeSupported() { return true; }
  }
  const api = new Proxy({
    voiceLog: (level, event) => calls.logs.push(event),
    voiceRecord: {
      start: async () => ({ ok: true, recordingId: 'r1', path: 'r1.webm' }),
      chunk: async (id, seq) => { calls.chunks.push(seq); return chunk(seq); },
      stop: async () => { calls.stopped++; return { ok: true, path: 'r1.webm', sizeBytes: 5000, chunksReceived: calls.chunks.length, orderError: null, writeError: null }; },
      transcribeFile: async () => { calls.transcribed++; return { ok: true, transcript: await calls.transcript?.() || '' }; },
      cancel: async () => { calls.cancelled = true; },
    },
    sendInput: (id, text) => calls.sent.push([id, text]),
    whisper: { status: async () => ({ status: 'ready' }), onState() {} },
    getSetting: async () => ({ voice: { enabled: true } }),
  }, { get: (t, k) => t[k] || (async () => null) });
  const window = { api, addEventListener(name, fn) { listeners[name] = fn; }, removeEventListener() {}, ...extra };
  const document = Object.assign(element(), {});
  document.readyState = 'complete';
  document.addEventListener = () => {};
  document.createElement = () => (calls.indicator = element());
  const context = vm.createContext({
    window, document, MediaRecorder, console, setTimeout, clearTimeout, setInterval, clearInterval, Promise, Uint8Array, Date,
    requestAnimationFrame: () => 0, cancelAnimationFrame() {}, fetch: async () => ({ ok: true, json: async () => ({}) }), AbortController,
    sessionStorage: { getItem: () => null },
    navigator: { platform: 'Win32', userAgent: '', mediaDevices: { getUserMedia: async () => (await openMic(), { getTracks: () => [{ stop() {} }] }) } },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'voice.js'), 'utf8'), context);
  return { voice: window.voice, window, calls, fire: (name, ev) => listeners[name]({ preventDefault() {}, ...ev }), recorder: () => recorder };
}

const until = async (fn, label) => {
  for (let i = 0; i < 100; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 20)); }
  throw new Error(`timeout: ${label}`);
};
const ready = () => new Promise(r => setTimeout(r, 30)); // settings and server state load
const emit = (rec, n) => { for (let i = 0; i < n; i++) rec.ondataavailable({ data: { size: 4, arrayBuffer: async () => new ArrayBuffer(4) } }); };

test('a dictation ends as soon as a chunk cannot be saved', async () => {
  const { voice, calls, recorder } = load(seq => (seq < 1 ? { ok: true, chunksReceived: seq + 1 } : { ok: false, error: 'ENOSPC' }));
  await ready();
  await voice.onToggle();
  await until(() => recorder()?.state === 'recording', 'recording');
  emit(recorder(), 3);
  // Nobody presses stop.
  await until(() => calls.stopped === 1, 'recording closed');
  assert.equal(recorder().state, 'inactive');
  assert.deepEqual(calls.chunks, [0, 1]); // nothing is sent after the failure
  await until(() => calls.logs.includes('transcription-failed'), 'failure shown');
  assert.equal(calls.transcribed, 0);
});

test('chunks are sent one at a time and in order, and a good recording is transcribed', async () => {
  let open = 0, most = 0;
  const { voice, calls, recorder } = load(async (seq) => { most = Math.max(most, ++open); await new Promise(r => setTimeout(r, 5)); open--; return { ok: true, chunksReceived: seq + 1 }; });
  await ready();
  await voice.onToggle();
  await until(() => recorder()?.state === 'recording', 'recording');
  emit(recorder(), 4);
  await new Promise(r => setTimeout(r, 400));
  await voice.onToggle();
  await until(() => calls.transcribed === 1, 'transcribed');
  assert.deepEqual([calls.chunks, most], [[0, 1, 2, 3], 1]);
});

const good = seq => ({ ok: true, chunksReceived: seq + 1 });
const ALT = { code: 'AltRight', key: 'AltGraph', altKey: true, ctrlKey: false, shiftKey: false, metaKey: false };
const wait = (ms) => new Promise(r => setTimeout(r, ms));

test('letting go of the key while the microphone opens does not leave it open', async () => {
  let opened;
  const { calls, recorder, fire } = load(good, { openMic: () => new Promise(r => { opened = r; }) });
  await ready();
  fire('keydown', ALT);
  await until(() => opened, 'microphone asked for');
  fire('keyup', { code: 'AltRight', key: 'AltGraph' });
  opened();
  await until(() => calls.cancelled, 'recording dropped');
  assert.equal(recorder().state, 'inactive');
  // And the next one works.
  await wait(20); opened = null;
  fire('keydown', ALT);
  await until(() => opened, 'asked again'); opened();
  await until(() => recorder().state === 'recording', 'recording again');
});

test('losing the focus ends push-to-talk, not a toggled dictation', async () => {
  const a = load(good);
  await ready();
  a.fire('keydown', ALT);
  await until(() => a.recorder()?.state === 'recording', 'recording');
  await wait(300); a.fire('blur');
  await until(() => a.calls.stopped === 1, 'stopped');
  const b = load(good);
  await ready();
  await b.voice.onToggle(); b.fire('blur'); await wait(60);
  assert.equal(b.recorder().state, 'recording');
});

test('stopping twice at once closes the recording once, with its last chunk', async () => {
  const { voice, calls, recorder } = load(async (seq) => { await wait(60); return good(seq); });
  await ready();
  await voice.onToggle();
  await wait(300); emit(recorder(), 2);
  await Promise.all([voice.onToggle(), voice.onToggle()]);
  assert.deepEqual([calls.stopped, calls.transcribed, calls.chunks], [1, 1, [0, 1]]);
});

test('an unplugged microphone ends the dictation and keeps what was said', async () => {
  const { voice, calls, recorder } = load(good);
  await ready();
  await voice.onToggle();
  await wait(300); emit(recorder(), 1);
  recorder().stop(); // by the browser
  await until(() => calls.transcribed === 1, 'transcribed');
  assert.ok(calls.logs.includes('recorder-stopped-early'));
});

test('the text goes to the session in view when the dictation ended', async () => {
  const [one, two] = [{ closed: false }, { closed: false }];
  const sessions = new Map([['s1', one], ['s2', two]]);
  const { voice, calls, window } = load(good, { window: { activeSessionId: 's1', _openSessions: sessions } });
  const dictate = async (meanwhile) => {
    calls.sent.length = 0; calls.transcript = async () => { meanwhile(); return 'hello\n there\x9b'; };
    await voice.onToggle(); await wait(300); emit(calls.rec(), 1); await voice.onToggle();
    return calls.sent;
  };
  await ready();
  calls.rec = () => ({ ondataavailable() {} });
  // Chunk counts are not under test here.
  assert.deepEqual(await dictate(() => { window.activeSessionId = 's2'; }), [['s1', '\x1b[200~hello there\x1b[201~']]);
  // It got its final id meanwhile.
  window.activeSessionId = 's1';
  assert.equal((await dictate(() => { sessions.delete('s1'); sessions.set('real', one); }))[0][0], 'real');
  // It ended meanwhile: nowhere rather than somewhere else.
  window.activeSessionId = 'real';
  assert.deepEqual(await dictate(() => { one.closed = true; }), []);
});

test('the message of the last dictation does not hide the next one', async () => {
  const { voice, calls } = load(good);
  await ready();
  await voice.onToggle(); await voice.onToggle(); // too short, hides after 1.2 s
  await voice.onToggle();
  await wait(1300);
  assert.equal(calls.indicator.style.display, 'flex');
});
