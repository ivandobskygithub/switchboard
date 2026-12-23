// Which CLI sessions are open, so the next start can reopen them. Written on
// every change rather than on exit: that way it also survives a crash.

const KEY = 'openSessions';

function createOpenSessions({ getSetting, setSetting }) {
  let previous = [];
  let known = false;
  try {
    const saved = getSetting(KEY);
    known = Array.isArray(saved);
    if (known) previous = saved.filter(s => s && typeof s.sessionId === 'string');
  } catch {}
  const open = new Map();
  let frozen = false;
  const save = () => {
    if (frozen) return;
    // Until they were reopened, the earlier ones still count: the app may be
    // closed again before it gets to them.
    const all = new Map(previous.map(s => [s.sessionId, s]));
    for (const [id, s] of open) all.set(id, s);
    try { setSetting(KEY, [...all.values()]); } catch {}
  };
  return {
    /** Sessions of the last run that are not open yet; null if none was recorded. */
    previous: () => (known ? previous.filter(s => !open.has(s.sessionId)) : null),
    /** The page is done with them; what did not reopen is let go. */
    restored() { previous = []; save(); },
    add(sessionId, projectPath) { frozen = false; open.set(sessionId, { sessionId, projectPath }); save(); },
    remove(...ids) {
      if (frozen) return;
      for (const id of ids) open.delete(id);
      previous = previous.filter(s => !ids.includes(s.sessionId));
      save();
    },
    rekey(from, to) { const s = open.get(from); if (s) { open.delete(from); open.set(to, { ...s, sessionId: to }); save(); } },
    /** The app is closing and ends the sessions itself. */
    freeze() { frozen = true; },
  };
}

module.exports = { createOpenSessions };
