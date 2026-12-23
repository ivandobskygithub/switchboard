// Voice recordings on disk. The renderer streams MediaRecorder chunks here and
// then asks for the finished file to be transcribed by the local whisper-server.
//
// WebM/Opus is order-sensitive: a missing or misplaced packet corrupts the
// container and ffmpeg silently skips audio. Every chunk therefore carries a
// sequence number and is acknowledged before the next one is sent.

const fs = require('fs');
const http = require('http');
const path = require('path');

const KEEP = 20;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** Resolves once a full write buffer drained, or the stream failed or closed. */
function drained(stream) {
  return new Promise((resolve) => {
    const events = ['drain', 'error', 'close'];
    const done = () => { for (const e of events) stream.off(e, done); resolve(); };
    for (const e of events) stream.on(e, done);
    if (stream.destroyed) done();
  });
}

/** Ends the stream; also settles when it already failed, which end() may not. */
function closed(stream) {
  return new Promise((resolve) => {
    if (stream.closed || stream.destroyed) { resolve(); return; }
    stream.once('close', resolve);
    stream.once('error', () => resolve());
    stream.end();
  });
}

function createVoiceRecordings({ dir, log = console, createWriteStream = fs.createWriteStream, ensureServer = async () => {}, timeoutMs = 120_000 }) {
  const recordings = new Map();
  let count = 0;

  function start() {
    try {
      fs.mkdirSync(dir(), { recursive: true });
      const id = `rec-${++count}-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      const file = path.join(dir(), `${id}.webm`);
      const stream = createWriteStream(file, { flags: 'w' });
      const rec = { stream, path: file, sizeBytes: 0, chunksReceived: 0, nextSeq: 0, orderError: null, writeError: null };
      stream.on('error', (err) => {
        rec.writeError = err?.message || String(err);
        log.warn('[voice] write-stream error:', rec.writeError);
      });
      recordings.set(id, rec);
      return { ok: true, recordingId: id, path: file };
    } catch (err) {
      log.warn('[voice] record-start failed:', err?.message);
      return { ok: false, error: err?.message };
    }
  }

  async function chunk(id, seq, bytes) {
    const rec = recordings.get(id);
    if (!rec) return { ok: false, error: 'unknown recordingId' };
    if (rec.writeError) return { ok: false, error: 'write-stream-error: ' + rec.writeError };
    if (!ArrayBuffer.isView(bytes)) return { ok: false, error: 'chunk has no audio data' };
    if (seq !== rec.nextSeq) {
      const error = `out-of-order chunk: got seq=${seq} expected=${rec.nextSeq}`;
      rec.orderError = rec.orderError || error;
      log.warn('[voice]', error, 'recordingId=' + id);
      return { ok: false, error, expectedSeq: rec.nextSeq };
    }
    // Taken before waiting, so a chunk arriving meanwhile is judged correctly.
    rec.nextSeq += 1;
    try {
      const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (!rec.stream.write(buf)) await drained(rec.stream);
      if (rec.writeError) return { ok: false, error: 'write-stream-error: ' + rec.writeError };
      rec.sizeBytes += buf.length;
      rec.chunksReceived += 1;
      return { ok: true, sizeBytes: rec.sizeBytes, chunksReceived: rec.chunksReceived };
    } catch (err) {
      rec.writeError = rec.writeError || err?.message || String(err);
      log.warn('[voice] record-chunk failed:', rec.writeError);
      return { ok: false, error: rec.writeError };
    }
  }

  /** Keep the newest recordings, so a failed transcription can be retried by hand. */
  function prune() {
    try {
      fs.readdirSync(dir()).filter(n => /\.(webm|wav)$/i.test(n))
        .map(n => ({ file: path.join(dir(), n), at: fs.statSync(path.join(dir(), n)).mtimeMs }))
        .sort((a, b) => b.at - a.at).slice(KEEP)
        .forEach(({ file }) => { try { fs.unlinkSync(file); } catch {} });
    } catch {}
  }

  async function stop(id) {
    const rec = recordings.get(id);
    if (!rec) return { ok: false, error: 'unknown recordingId' };
    await closed(rec.stream);
    recordings.delete(id);
    prune();
    const { path: file, sizeBytes, chunksReceived, orderError, writeError } = rec;
    return { ok: true, path: file, sizeBytes, chunksReceived, orderError, writeError };
  }

  async function cancel(id) {
    const rec = recordings.get(id);
    if (!rec) return { ok: true };
    await closed(rec.stream);
    recordings.delete(id);
    try { fs.unlinkSync(rec.path); } catch {}
    return { ok: true };
  }

  /**
   * Send a recording to whisper-server. The file has to be one of ours and the
   * server on this machine: otherwise a compromised page could send any file
   * anywhere.
   */
  async function transcribe(filePath, { host = '127.0.0.1', port = 52391, language = 'en' } = {}) {
    try {
      const file = path.resolve(String(filePath || ''));
      if (path.dirname(file) !== path.resolve(dir()) || !/\.(webm|wav)$/i.test(file) || !fs.lstatSync(file).isFile()) {
        return { ok: false, error: 'not a voice recording' };
      }
      if (!LOOPBACK.has(String(host).toLowerCase())) return { ok: false, error: 'the whisper server must run on this machine' };
      if (!/^[A-Za-z-]{2,16}$/.test(String(language))) return { ok: false, error: 'invalid language' };

      const boundary = '----switchboardVoice' + require('crypto').randomBytes(12).toString('hex');
      const field = (name, value) => `\r\n--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}`;
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${path.basename(file)}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
        await fs.promises.readFile(file),
        Buffer.from(`${field('language', language)}${field('response_format', 'json')}${field('temperature', '0')}\r\n--${boundary}--\r\n`),
      ]);
      // Opus is about 16 bytes per millisecond: allow the length of the audio on top.
      const limit = timeoutMs + body.length / 16;
      const send = () => new Promise((resolve, reject) => {
        const req = http.request({
          host: String(host).replace(/^\[|\]$/g, ''), port, path: '/inference', method: 'POST',
          headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary, 'Content-Length': body.length },
        }, (res) => {
          const parts = [];
          res.on('data', c => parts.push(c));
          res.on('error', reject);
          res.on('end', () => {
            const text = Buffer.concat(parts).toString('utf8');
            if (res.statusCode < 200 || res.statusCode >= 300) { reject(new Error(`HTTP ${res.statusCode} — ${text.slice(0, 240)}`)); return; }
            try { resolve(JSON.parse(text)); } catch { resolve({ text }); }
          });
        });
        const timer = setTimeout(() => req.destroy(new Error(`no answer from the whisper server after ${Math.round(limit / 1000)}s`)), limit);
        req.on('close', () => clearTimeout(timer));
        req.on('error', reject);
        req.end(body);
      });
      let result;
      try { result = await send(); } catch (err) {
        // The server is gone or restarting: bring it back and try once more.
        if (!/^(ECONNREFUSED|ECONNRESET|EPIPE)$/.test(err?.code || '')) throw err;
        log.warn('[voice] whisper server unreachable, retrying:', err.message);
        await ensureServer();
        result = await send();
      }
      return { ok: true, transcript: result?.text || result?.transcription || result?.transcript || '' };
    } catch (err) {
      log.warn('[voice] transcribe-file failed:', err?.message);
      return { ok: false, error: err?.message };
    }
  }

  return { start, chunk, stop, cancel, transcribe };
}

module.exports = { createVoiceRecordings };
