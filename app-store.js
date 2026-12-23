// app-store.js — the one SessionStore the app's modules share.
//
// Losing this record must never stop a session from starting, so every caller
// goes through attempt(): it logs and carries on.

const path = require('path');
const { SessionStore } = require('./session-store');

let store = null;
let log = null;

function init({ logger, userData, file } = {}) {
  log = logger || null;
  try {
    store = file ? new SessionStore(file) : new SessionStore();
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

function close() {
  try { store?.close(); } catch {}
  store = null;
}

module.exports = { init, attempt, close };
