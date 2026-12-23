#!/usr/bin/env node
// sb — Switchboard from a shell. Run by people and by agents, so results go to
// stdout, progress to stderr, and the exit code says whether the work succeeded.

const fs = require('fs');
const path = require('path');
const { parseArgs } = require('util');
const { SessionStore, pidAlive } = require('./session-store');
const { loadProfiles } = require('./profiles');
const { findTarget, harnessOf, isLocal } = require('./launch-targets');
const { getHarness } = require('./harnesses');
const { delegate, runTodo, delegateWorktree } = require('./delegate');

const USAGE = `sb — hand work to an agent on any Switchboard launch target

  sb targets                       list the launch targets (CLI, model, local or remote)
  sb run --to <target> [prompt]    run one prompt; reads stdin when no prompt is given
  sb todo <file> --to <target>     work through the open "- [ ]" items of a markdown file
  sb continue <id> [prompt]        send a follow-up to a delegated session
  sb status [--all]                running and recent sessions of this project
  sb show <id>                     one session: state, answer, tokens, transcript
  sb stop <id>                     stop a delegated run

Options for run, todo and continue
  --cwd <dir>             directory to work in (default: here)
  --worktree <name>       work in a git worktree of its own, on branch task/sb/<name>
  --timeout <minutes>     limit per agent run (default 60)
  --system <text>         extra system prompt
  --permission-mode <m>   Claude targets only (default acceptEdits)
  --json                  print the result as JSON

Options for todo
  --check <command>       must pass before an item counts as done, e.g. "npm test"
  --review <target>       have another target approve each change
  --commit                commit after each item
  --retries <n>           rounds of fixes after a failed check or review (default 2)
  --limit <n>             stop after n items
  --keep-going            carry on with the next item when one fails

A target is named by its name, its id, or an unambiguous part of its name.`;

const OPTIONS = {
  to: { type: 'string' }, cwd: { type: 'string' }, worktree: { type: 'string' }, timeout: { type: 'string' },
  system: { type: 'string' }, 'permission-mode': { type: 'string' }, json: { type: 'boolean' }, check: { type: 'string' },
  review: { type: 'string' }, commit: { type: 'boolean' }, retries: { type: 'string' }, limit: { type: 'string' },
  'keep-going': { type: 'boolean' }, all: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
};

class UsageError extends Error {}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function number(values, name, fallback, min) {
  if (values[name] === undefined) return fallback;
  const n = Number(values[name]);
  if (!Number.isFinite(n) || n < min) throw new UsageError(`--${name} must be a number of at least ${min}`);
  return n;
}

function pickTarget(profiles, query, flag = '--to') {
  if (!query) throw new UsageError(`${flag} <target> is required; "sb targets" lists them`);
  const target = findTarget(profiles, query);
  if (!target) throw new UsageError(`no single target matches "${query}". Targets: ${profiles.map(p => p.name).join(', ') || 'none; add one in Switchboard under Profiles'}`);
  return target;
}

function findSession(store, id) {
  if (!id) throw new UsageError('a session id is required');
  const exact = store.get(id) || store.byNative(id);
  if (exact) return exact;
  const hits = id.length >= 4 ? store.list({ limit: 1000 }).filter(s => s.id.startsWith(id)) : [];
  if (hits.length !== 1) throw new UsageError(hits.length ? `"${id}" matches ${hits.length} sessions` : `no session "${id}"`);
  return hits[0];
}

const tokens = (s) => `${(s.inputTokens || 0) + (s.cacheTokens || 0)} in, ${s.outputTokens || 0} out`;

function row(s, profiles) {
  const target = profiles.find(p => p.id === s.targetId)?.name || s.model || s.harness;
  return `${s.id.slice(0, 8)}  ${s.state.padEnd(7)}  ${s.kind.padEnd(11)}  ${target.padEnd(24).slice(0, 24)}  ${s.title || ''}`;
}

async function main(argv, { env = process.env, out = s => process.stdout.write(s + '\n'), err = s => process.stderr.write(s + '\n'), stdin = readStdin, runner, signal } = {}) {
  let parsed;
  try { parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true }); } catch (e) { err(e.message); return 2; }
  const { values, positionals: [command, ...rest] } = parsed;
  if (values.help || !command || command === 'help') { out(USAGE); return command || values.help ? 0 : 2; }

  const { profiles } = loadProfiles();
  let store;
  try {
    if (command === 'targets') {
      const piModels = getHarness('pi').readCustomModels();
      const list = profiles.map(p => ({ id: p.id, name: p.name, harness: harnessOf(p), model: p.model || null, thinking: p.thinking || null, local: isLocal(p, piModels) }));
      if (values.json) out(JSON.stringify(list, null, 2));
      else if (!list.length) out('No launch targets yet. Add one in Switchboard under Profiles.');
      else for (const t of list) out(`${t.name.padEnd(30)}  ${t.harness.padEnd(6)}  ${t.local ? 'local ' : 'remote'}  ${t.model || '(default model)'}${t.thinking ? `, thinking ${t.thinking}` : ''}`);
      return 0;
    }

    store = new SessionStore();
    let cwd = path.resolve(values.cwd || process.cwd());
    if (!fs.existsSync(cwd)) throw new UsageError(`no such directory: ${cwd}`);
    const projectPath = cwd;

    if (command === 'status') {
      const list = store.list(values.all ? { limit: 50 } : { projectPath, limit: 20 });
      if (values.json) out(JSON.stringify(list, null, 2));
      else out(list.length ? list.map(s => row(s, profiles)).join('\n') : 'No sessions recorded here. --all shows every project.');
      return 0;
    }
    if (command === 'show') {
      const s = findSession(store, rest[0]);
      const link = s.links.at(-1);
      const transcript = link && getHarness(link.harness).findTranscript(link.nativeId, [s.cwd]);
      if (values.json) { out(JSON.stringify({ ...s, transcript, children: store.children(s.id) }, null, 2)); return 0; }
      out([row(s, profiles), `directory   ${s.cwd || ''}`, `tokens      ${tokens(s)}${s.costUSD ? `, $${s.costUSD.toFixed(4)}` : ''}`,
        transcript ? `transcript  ${transcript}` : '', s.error ? `error       ${s.error}` : '', s.result ? `\n${s.result}` : '',
        ...store.children(s.id).map(c => `  └ ${row(c, profiles)}`)].filter(Boolean).join('\n'));
      return 0;
    }
    if (command === 'stop') {
      const s = findSession(store, rest[0]);
      if (s.kind !== 'delegate' || s.state !== 'running') throw new UsageError('only a running delegated session can be stopped here');
      if (s.pid && s.pid !== process.pid && pidAlive(s.pid)) {
        // The runner's own handler stops the agent; Windows has no such signal.
        if (process.platform === 'win32') require('child_process').spawnSync('taskkill', ['/PID', String(s.pid), '/T', '/F'], { windowsHide: true });
        else process.kill(s.pid, 'SIGTERM');
      }
      store.update(s.id, { state: 'stopped', error: 'stopped', pid: null });
      out(`stopped ${s.id.slice(0, 8)}`);
      return 0;
    }
    if (!['run', 'todo', 'continue'].includes(command)) throw new UsageError(`unknown command "${command}"; see sb --help`);

    const parent = env.SWITCHBOARD_PARENT ? store.get(env.SWITCHBOARD_PARENT)
      : env.SWITCHBOARD_SESSION_ID ? store.byNative(env.SWITCHBOARD_SESSION_ID) : null;
    let last = 0;
    const common = {
      store, projectPath, parentId: parent?.id, env, runner, signal,
      timeoutMs: number(values, 'timeout', 60, 0.1) * 60_000,
      options: { appendSystemPrompt: values.system, permissionMode: values['permission-mode'] },
      onActivity: (tool) => { if (Date.now() - last > 5000) { last = Date.now(); err(`  … ${tool}`); } },
    };

    if (command === 'continue') {
      const s = findSession(store, rest.shift());
      const prompt = rest.join(' ') || (await stdin()).trim();
      if (!prompt) throw new UsageError('a prompt is required');
      if (s.state === 'running') throw new UsageError('that session is still running');
      const target = profiles.find(p => p.id === s.targetId);
      if (!target) throw new UsageError('the launch target of that session no longer exists');
      if (values.to && pickTarget(profiles, values.to).id !== target.id) throw new UsageError('a session continues on its own target; start a new run to change it');
      const result = await delegate({ ...common, target, prompt, cwd: s.cwd || cwd, projectPath: s.projectPath, resumeId: s.id });
      return report(result);
    }

    const target = pickTarget(profiles, values.to);
    const file = command === 'todo' && rest[0] ? path.resolve(cwd, rest[0]) : null;
    if (command === 'todo' && (!file || !fs.existsSync(file))) throw new UsageError(file ? `no such file: ${file}` : 'a todo file is required');
    const prompt = command === 'run' ? rest.join(' ') || (await stdin()).trim() : null;
    if (command === 'run' && !prompt) throw new UsageError('a prompt is required, as an argument or on stdin');
    const reviewTarget = values.review ? pickTarget(profiles, values.review, '--review') : null;

    let tree = null;
    if (values.worktree) {
      tree = await delegateWorktree(cwd, values.worktree);
      if (!tree.ok) throw new UsageError(`worktree: ${tree.error}`);
      // Stay in the folder the user was in, inside the new checkout.
      cwd = path.join(tree.path, path.relative(fs.realpathSync.native(tree.root), fs.realpathSync.native(cwd)));
      if (!fs.existsSync(cwd)) throw new UsageError(`${path.relative(tree.path, cwd)} is not in the worktree: commit it first`);
      err(`worktree ${tree.path} (branch ${tree.branch})`);
    }
    if (command === 'run') return report(await delegate({ ...common, target, prompt, cwd }));

    const result = await runTodo({
      ...common, file, target, reviewTarget, cwd, check: values.check, commit: values.commit, keepGoing: values['keep-going'],
      retries: number(values, 'retries', 2, 0), limit: number(values, 'limit', Infinity, 1), log: err,
    });
    if (values.json) out(JSON.stringify({ ...result, worktree: tree?.path || null, branch: tree?.branch || null }, null, 2));
    else {
      if (result.error) err(result.error);
      for (const r of result.results) out(`${r.ok ? 'done  ' : 'FAILED'}  ${r.title}${r.ok ? '' : ` (${r.error})`}  [${(r.sessionId || '').slice(0, 8)}]`);
      out(`${result.results.filter(r => r.ok).length} done, ${result.left ?? '?'} still open${tree ? `; work is on branch ${tree.branch}` : ''}`);
    }
    return result.ok ? 0 : 1;

    function report(result) {
      if (values.json) out(JSON.stringify({ ...result, worktree: tree?.path || null, branch: tree?.branch || null }, null, 2));
      else {
        if (result.text) out(result.text);
        if (!result.ok) err(`failed: ${result.error}`);
        if (result.sessionId) err(`session ${result.sessionId.slice(0, 8)} on ${result.model || 'default model'}`);
      }
      return result.ok ? 0 : 1;
    }
  } catch (e) {
    if (!(e instanceof UsageError)) { err(e.stack || e.message); return 1; }
    err(e.message);
    return 2;
  } finally {
    store?.close();
  }
}

if (require.main === module) {
  const abort = new AbortController();
  for (const name of ['SIGINT', 'SIGTERM']) process.on(name, () => abort.abort());
  main(process.argv.slice(2), { signal: abort.signal }).then(code => { process.exitCode = code; });
}

module.exports = { main, USAGE };
