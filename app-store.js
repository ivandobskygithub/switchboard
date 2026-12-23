// app-store.js — the one SessionStore the app's modules share.
//
// Losing this record must never stop a session from starting, so every caller
// goes through attempt(): it logs and carries on.

const fs = require('fs');
const path = require('path');
const { SessionStore } = require('./session-store');
const { inDataDir } = require('./data-dir');

let store = null;
let log = null;

function open(file) {
  const create = () => (file ? new SessionStore(file) : new SessionStore());
  try { return create(); } catch (err) {
    // A damaged file would switch recording off for good. Set it aside and
    // start a new one; any other failure (locked, no permission) is reported.
    if (!/malformed|not a database/i.test(err.message)) throw err;
    const damaged = file || inDataDir('sessions.db');
    const kept = `${damaged}.damaged-${Date.now()}`;
    fs.renameSync(damaged, kept);
    for (const ext of ['-wal', '-shm']) { try { fs.renameSync(damaged + ext, kept + ext); } catch {} }
    log?.error('[store] the session store was damaged; kept as', kept);
    return create();
  }
}

function init({ logger, userData, file } = {}) {
  log = logger || null;
  try {
    store = open(file);
    if (userData) store.importSessionProfiles(path.join(userData, 'session-profiles.json'));
    store.recoverStale();
  } catch (err) {
    log?.error('[store] could not open the session store:', err.message);
    store = null;
  }
  return store;
}

function attempt(fn, fallback = null) {
  if (!store) return fallback;
  try { return fn(store) ?? fallback; } catch (err) {
    log?.error('[store]', err.message);
    return fallback;
  }
}

// Reading a huge transcript would freeze the window for a second.
const USAGE_MAX_BYTES = 32 * 1024 * 1024;

/**
 * A record's tokens are those of every transcript behind it: a session handed
 * over has one per CLI. If one cannot be read, a lower sum would be wrong.
 */
function refreshUsage(s, record, getHarness) {
  const sum = { inputTokens: 0, outputTokens: 0, cacheTokens: 0 };
  let any = false, complete = true;
  for (const link of record.links) {
    const harness = getHarness(link.harness);
    const file = harness?.findTranscript(link.nativeId, [record.cwd, record.projectPath].filter(Boolean));
    if (!file || fs.statSync(file).size >= USAGE_MAX_BYTES) { complete = false; continue; }
    const usage = harness.readUsage(file);
    if (!usage.found) continue;
    any = true;
    for (const key of Object.keys(sum)) sum[key] += usage[key] || 0;
  }
  if (!any) return;
  const patch = complete ? sum : Object.fromEntries(Object.keys(sum).map(k => [k, Math.max(sum[k], record[k] || 0)]));
  s.update(record.id, patch);
}

function close() {
  try { store?.close(); } catch {}
  store = null;
}

module.exports = { init, attempt, refreshUsage, close };
