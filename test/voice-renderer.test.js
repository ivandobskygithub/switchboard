// public/voice.js against a fake microphone, page and main process.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function load(chunk) {
  const calls = { chunks: [], stopped: 0, transcribed: 0, logs: [], text: [] };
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
      transcribeFile: async () => { calls.transcribed++; return { ok: true, transcript: '' }; },
    },
    whisper: { status: async () => ({ status: 'ready' }), onState() {} },
    getSetting: async () => ({ voice: { enabled: true } }),
  }, { get: (t, k) => t[k] || (async () => null) });
  const window = { api, addEventListener() {}, removeEventListener() {} };
  const document = Object.assign(element(), {});
  document.readyState = 'complete';
  document.addEventListener = () => {};
  const context = vm.createContext({
    window, document, MediaRecorder, console, setTimeout, clearTimeout, setInterval, clearInterval, Promise, Uint8Array, Date,
    requestAnimationFrame: () => 0, cancelAnimationFrame() {}, fetch: async () => ({ ok: true, json: async () => ({}) }), AbortController,
    navigator: { platform: 'Win32', userAgent: '', mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'voice.js'), 'utf8'), context);
  return { voice: window.voice, calls, recorder: () => recorder };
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
