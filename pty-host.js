// Starts pseudo-terminals.
//
// Windows' own console layer (all of Windows 10) repaints the screen instead of
// scrolling it when output comes fast, and swallows the sequences with which a
// program asks for the alternate screen and the mouse. So lines never reached
// the terminal's history and the wheel did nothing in a full-screen CLI.
// node-pty ships the current layer, which passes everything on.

const WINDOWS = process.platform === 'win32';
// The layer's first question ("what terminal are you?"). It waits 3 s for the
// answer, and an answer to a replay of it would be typed into the program.
const QUERY = '\x1b[c';
const ANSWER = '\x1b[?1;2c';

function spawnPty(pty, file, args, options, windows = WINDOWS) {
  if (!windows) return pty.spawn(file, args, options);
  const proc = pty.spawn(file, args, { ...options, useConptyDll: true });

  const listeners = new Set();
  let asked = false;
  proc.onData((data) => {
    if (!asked && data.includes(QUERY)) {
      asked = true;
      data = data.replace(QUERY, '');
      try { proc.write(ANSWER); } catch {}
    }
    if (data) for (const listener of [...listeners]) listener(data);
  });
  // With this layer node-pty leaves its reader thread running after the end.
  proc.onExit(() => {
    setTimeout(() => { try { proc._agent._conoutSocketWorker.dispose(); } catch {} }, 1000).unref?.();
  });

  // Closing frees the console at once, but node-pty goes on using it until the
  // exit is reported: a resize in between froze the whole app.
  let ended = false;
  proc.onExit(() => { ended = true; });

  return {
    get pid() { return proc.pid; },
    get process() { return proc.process; },
    write: (data) => { if (!ended) proc.write(data); },
    resize: (cols, rows) => { if (!ended) proc.resize(cols, rows); },
    kill(signal) {
      if (ended) return;
      ended = true;
      proc.kill(signal);
    },
    onExit: (listener) => proc.onExit(listener),
    onData(listener) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
  };
}

/** Private modes a page that attaches later has to be told about again. */
const MOUSE_MODE = /\x1b\[\?([0-9;]+)([hl])/g;
const MOUSE_MODES = new Set(['1000', '1002', '1003', '1006']);
function trackMouseModes(modes, data) {
  for (const [, list, on] of data.matchAll(MOUSE_MODE)) {
    for (const mode of list.split(';')) if (MOUSE_MODES.has(mode)) { if (on === 'h') modes.add(mode); else modes.delete(mode); }
  }
  return modes;
}

module.exports = { spawnPty, trackMouseModes };
