// agent-runner.js — run one prompt on a launch target without a terminal.
//
// The CLI starts through the user's login shell like a session does, reads the
// prompt from stdin (so no shell ever sees it) and prints JSON events, which
// its harness folds into one result whatever CLI it was:
//
//   { ok, text, error, nativeId, model, usage, costUSD, exitCode, durationMs }

const crypto = require('crypto');
const { spawn } = require('child_process');
const { StringDecoder } = require('string_decoder');
const { getHarness } = require('./harnesses');
const { harnessOf, applyTarget, costIsReal } = require('./launch-targets');
const { withTargetEnv } = require('./profiles');
const { inDataDir } = require('./data-dir');
const { buildPtyEnv } = require('./pty-env');
const { resolveShell, isWslShell } = require('./shell-profiles');
const { buildCommand, childArgs, spoolPrompts } = require('./launch-command');

const STDERR_KEEP = 4000;
const EXIT_GRACE_MS = 10_000;
const PIPE_GRACE_MS = 2000;

/** Stop a child and everything it started. */
function killTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
  } else {
    try { process.kill(-child.pid, 'SIGTERM'); } catch {}
    setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 3000).unref();
  }
}

/**
 * Call back once a child is over: when its pipes closed, or shortly after it
 * exited if something it left behind (a dev server) still holds them. That
 * process cannot be found through the child any more, and may be wanted.
 */
function onEnd(child, callback) {
  let over = false;
  const end = (code, error) => { if (!over) { over = true; callback(code, error); } };
  child.on('error', err => end(null, err.message));
  child.on('close', code => end(code));
  child.on('exit', code => setTimeout(() => {
    if (over) return;
    child.stdout?.destroy();
    child.stderr?.destroy();
    end(code);
  }, PIPE_GRACE_MS));
}

/**
 * JSON objects from a stream, one per line. Splits on LF only: U+2028 is
 * legal inside a JSON string and readline would break the line there.
 */
function lineParser(onEvent) {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  const feed = (text) => {
    pending += text;
    let nl;
    while ((nl = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, nl).trim();
      pending = pending.slice(nl + 1);
      if (line.startsWith('{')) { try { onEvent(JSON.parse(line)); } catch {} }
    }
  };
  return { write: chunk => feed(decoder.write(chunk)), end: () => feed(decoder.end() + '\n') };
}

function runAgent({
  target, prompt, cwd, options = {}, resume = null, sessionId = null, extraEnv = {},
  baseEnv = process.env, shell = null, timeoutMs = 0, signal = null, onActivity = null, onStart = null,
}) {
  const harness = getHarness(harnessOf(target));
  const id = resume || sessionId || crypto.randomUUID();
  let launchOptions = applyTarget(options, target);
  const started = Date.now();
  const result = {
    ok: false, text: '', error: null, nativeId: resume || null, model: target?.model || null,
    usage: { inputTokens: 0, outputTokens: 0, cacheTokens: 0 }, costUSD: null, complete: false, onActivity,
  };

  return new Promise((resolve) => {
    const finish = (exitCode, error) => {
      const { complete, onActivity: _cb, ...out } = result;
      out.exitCode = exitCode;
      out.durationMs = Date.now() - started;
      out.error = error || out.error;
      if (!out.error && exitCode !== 0) out.error = stderrTail() || `${harness.label} exited with code ${exitCode}`;
      if (!out.error && !complete) out.error = stderrTail() || `${harness.label} ended without an answer`;
      out.ok = !out.error;
      if (!costIsReal(target)) out.costUSD = null;
      resolve(out);
    };
    let stderr = '';
    // A login shell without a terminal complains about job control first.
    const stderrTail = () => stderr.split(/\r?\n/).filter(l => l.trim() && !/^(?:bash|zsh): .*(?:job control|process group)/.test(l)).slice(-8).join('\n').slice(-600);

    let resolvedShell = shell || resolveShell('auto');
    if (isWslShell(resolvedShell.path)) resolvedShell = resolveShell('auto');
    if (harness.id === 'codex' && launchOptions.appendSystemPrompt) {
      if (!resume) prompt = `${launchOptions.appendSystemPrompt}\n\n${prompt}`; // codex has no flag for it
    } else launchOptions = spoolPrompts(launchOptions, { shell: resolvedShell.path, dir: inDataDir('prompts') });
    const built = buildCommand({
      shell: resolvedShell.path, binary: harness.binary,
      argv: harness.buildHeadlessArgs({ sessionId: id, isNew: !resume, options: launchOptions }),
      customArgs: harness.id === 'claude' ? launchOptions.customArgs : '', preLaunchCmd: launchOptions.preLaunchCmd,
    });
    if (!built.ok) { finish(null, built.error); return; }
    const [args, spawnOptions] = childArgs(resolvedShell.path, built.command, resolvedShell.args || []);

    let child;
    try {
      child = spawn(resolvedShell.path, args, {
        cwd, env: { ...withTargetEnv(buildPtyEnv(baseEnv), target).env, ...extraEnv },
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32', ...spawnOptions,
      });
    } catch (err) { finish(null, err.message); return; }
    onStart?.({ pid: child.pid, sessionId: id });

    let stopped = null;
    const stop = (why) => { if (!stopped) { stopped = why; killTree(child); } };
    const timer = timeoutMs > 0 ? setTimeout(() => stop(`timed out after ${Math.round(timeoutMs / 1000)}s`), timeoutMs) : null;
    const onAbort = () => stop('stopped');
    if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });

    // A CLI can leave a helper holding the pipes open after its last event.
    let grace = null;
    const parser = lineParser((event) => {
      harness.readHeadlessEvent(event, result);
      clearTimeout(grace);
      if (result.complete && ['result', 'agent_settled', 'turn.completed', 'turn.failed'].includes(event.type)) {
        grace = setTimeout(() => killTree(child), EXIT_GRACE_MS);
      }
    });
    child.stdout.on('data', chunk => parser.write(chunk));
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-STDERR_KEEP); });
    child.stdin.on('error', () => {}); // the CLI exited before reading it all
    child.stdin.end(prompt);
    onEnd(child, (code, error) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      parser.end();
      const killedAfterAnswer = grace && !stopped && result.complete && code !== 0;
      clearTimeout(grace);
      finish(killedAfterAnswer && !result.error ? 0 : code, stopped || error);
    });
  });
}

module.exports = { runAgent, lineParser, killTree, onEnd };
