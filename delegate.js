// delegate.js — hand work to an agent on another launch target.
//
// Used by the `sb` command (sb-cli.js), so an agent in any session, or a
// person in a terminal, can give a cheaper or local model a prompt or a whole
// todo list. Every run is recorded in the session store under the session
// that asked for it.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { runAgent, killTree, onEnd } = require('./agent-runner');
const { harnessOf } = require('./launch-targets');
const { resolveShell, isWslShell } = require('./shell-profiles');
const { childArgs } = require('./launch-command');
const { buildPtyEnv } = require('./pty-env');
const wt = require('./worktree-manager');
const { ensureOrchGitignore } = require('./orch-templates');

// An agent handed work may hand some on, but not without end.
const MAX_DEPTH = 2;
const CHECK_OUTPUT_KEEP = 6000;
const DIFF_KEEP = 40_000;

/** Run one prompt and record it. Returns the runner's result plus sessionId. */
async function delegate({ store, target, prompt, cwd, projectPath, resumeId = null, title, parentId, options = {}, timeoutMs, signal, onActivity, env = process.env, runner = runAgent }) {
  const depth = Number(env.SWITCHBOARD_DEPTH) || 0;
  if (depth >= MAX_DEPTH) return { ok: false, text: '', error: `delegated work may only be handed on ${MAX_DEPTH} levels deep` };

  const harness = harnessOf(target);
  let session = resumeId ? store.get(resumeId) : null;
  const native = session?.links.at(-1);
  if (session && native?.harness !== harness) return { ok: false, text: '', error: `session ${resumeId} ran on ${native?.harness || 'nothing yet'} and cannot continue on ${harness}` };
  const fields = { kind: 'delegate', harness, targetId: target.id, model: target.model || null, state: 'running', error: null, pid: process.pid };
  session = session ? store.update(session.id, fields) : store.create({
    ...fields, kind: 'delegate', title: title || prompt.trim().split('\n')[0].slice(0, 100),
    projectPath: projectPath || cwd, cwd, parentId,
  });

  // Unattended, a permission question is a refusal. Edits are what was asked for.
  const launch = { ...options };
  if (harness === 'claude' && !launch.permissionMode && !launch.dangerouslySkipPermissions) launch.permissionMode = 'acceptEdits';
  if (harness === 'codex' && !launch.codexSandbox) launch.codexSandbox = 'workspace-write';
  if (!native && !launch.sessionName) launch.sessionName = session.title;

  const result = await runner({
    target, prompt, cwd, options: launch, resume: native?.nativeId || null, timeoutMs, signal, onActivity, baseEnv: env,
    extraEnv: { SWITCHBOARD_DEPTH: String(depth + 1), SWITCHBOARD_PARENT: session.id },
  });
  if (result.nativeId) store.link(session.id, { harness, nativeId: result.nativeId, targetId: target.id });
  // A resumed run reports only itself, so totals add up across runs.
  const usage = result.usage || {};
  const plus = (a, b) => (a || 0) + (b || 0);
  store.update(session.id, {
    state: result.ok ? 'done' : result.error === 'stopped' ? 'stopped' : 'failed',
    error: result.ok ? null : result.error, result: (result.text || '').slice(0, 20_000), model: result.model || target.model || null,
    inputTokens: plus(session.inputTokens, usage.inputTokens), outputTokens: plus(session.outputTokens, usage.outputTokens),
    cacheTokens: plus(session.cacheTokens, usage.cacheTokens),
    costUSD: result.costUSD == null ? session.costUSD : plus(session.costUSD, result.costUSD), pid: null,
  });
  return { ...result, sessionId: session.id };
}

/** Run a check command in the user's shell. */
function runCheck(command, cwd, { timeoutMs = 600_000, signal, env = process.env } = {}) {
  return new Promise((resolve) => {
    let shell = resolveShell('auto');
    if (isWslShell(shell.path)) shell = { path: 'cmd.exe', args: [] };
    const [args, spawnOptions] = childArgs(shell.path, command, shell.args || []);
    const child = spawn(shell.path, args, { cwd, env: buildPtyEnv(env), windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], ...spawnOptions });
    let output = '', stopped = null;
    const add = (chunk) => { output = (output + chunk).slice(-CHECK_OUTPUT_KEEP); };
    const stop = (why) => { stopped = why; killTree(child); };
    const timer = setTimeout(() => stop('timed out'), timeoutMs);
    const onAbort = () => stop('stopped');
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    onEnd(child, (code, error) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ ok: code === 0 && !stopped, code, output: [output.trim(), stopped || error].filter(Boolean).join('\n') });
    });
  });
}

// --- Todo lists ---

const ITEM_RE = /^(\s*)(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s+(.*)$/;

/**
 * Checkbox items of a markdown file. Indented lines below an item, nested
 * checkboxes included, are detail of that item: a list is worked through at
 * its top level.
 */
function parseTodo(text) {
  const items = [];
  let current = null, fenced = false;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const indent = line.match(/^\s*/)[0].length;
    if (current && (line.trim() === '' || indent > current.indent)) { current.detail.push(line); continue; }
    if (/^\s*(?:```|~~~)/.test(line)) { fenced = !fenced; current = null; continue; }
    const m = fenced ? null : ITEM_RE.exec(line);
    if (!m) { current = null; continue; }
    current = { line: i, indent: m[1].length, done: m[2] !== ' ', title: m[3].trim(), detail: [] };
    items.push(current);
  }
  return items.map(({ indent, detail, ...item }) => ({ ...item, detail: detail.join('\n').trimEnd() }));
}

/**
 * Tick one item. The file is read again first, because the agent or a person
 * may have edited it meanwhile; the item is found by its text.
 */
function tickItem(file, item) {
  const text = fs.readFileSync(file, 'utf8');
  const open = parseTodo(text).filter(i => !i.done && i.title === item.title);
  if (!open.length) return false;
  const target = open.reduce((a, b) => Math.abs(b.line - item.line) < Math.abs(a.line - item.line) ? b : a);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  lines[target.line] = lines[target.line].replace('[ ]', '[x]');
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, lines.join(eol));
  fs.renameSync(tmp, file);
  return true;
}

function itemPrompt({ item, file, total, position, instructions }) {
  return [
    `You are working through a task list, one item per session. This is item ${position} of ${total}.`,
    '',
    '## Your item',
    '',
    item.title,
    item.detail.trim() ? item.detail : '',
    '',
    instructions ? `## Instructions for every item\n\n${instructions}\n` : '',
    '## Rules',
    '',
    `- Do this item completely, and nothing from the rest of the list. The list is ${file} if you need context.`,
    '- Do not edit the list and do not commit: both happen after your work was checked.',
    '- Follow the conventions of the surrounding code.',
    '- If you cannot do it, change nothing and start your answer with BLOCKED: and the reason.',
    '- Finish with a short summary of what you changed.',
  ].filter((l, i, all) => l !== '' || all[i - 1] !== '').join('\n');
}

function reviewPrompt({ item, diff }) {
  return [
    'Review a change made by another agent. Do not modify any files.',
    '', '## What was asked', '', item.title, item.detail,
    '', '## The change', '', '````diff', diff, '````', '',
    'Judge whether it does what was asked and is correct. Read the surrounding code where you need to.',
    'Ignore matters of taste. The last line of your answer must be exactly one of:',
    'VERDICT: APPROVED', 'VERDICT: CHANGES',
  ].join('\n');
}

/** Everything that changed since the last commit, new files included. */
async function workingDiff(cwd) {
  // intent-to-add makes new files show up without staging their content.
  await wt.git(cwd, ['add', '--intent-to-add', '--all']);
  const r = await wt.git(cwd, ['diff', 'HEAD'], { maxBuffer: 64 * 1024 * 1024 });
  if (!r.ok) return null;
  return r.stdout.length > DIFF_KEEP ? `${r.stdout.slice(0, DIFF_KEEP)}\n[… diff cut, read the files for the rest …]` : r.stdout;
}

// A reviewer that fixes things itself would get its edits committed unchecked.
const READ_ONLY = {
  permissionMode: 'dontAsk', allowedTools: 'Read,Glob,Grep', disallowedTools: 'Edit,Write,NotebookEdit',
  codexSandbox: 'read-only', piTools: 'read,grep,find,ls',
};

/** Paths with uncommitted changes, relative to the repository's root. */
async function changedPaths(cwd) {
  const top = await wt.git(cwd, ['rev-parse', '--show-toplevel']);
  const r = top.ok ? await wt.git(cwd, ['status', '--porcelain', '-z', '-uall']) : top;
  if (!r.ok) return { ok: false, error: r.error };
  const parts = r.stdout.split('\0').filter(Boolean);
  const paths = [];
  for (let i = 0; i < parts.length; i++) {
    paths.push(parts[i].slice(3));
    if (/^[RC]/.test(parts[i])) paths.push(parts[++i]); // followed by the old name
  }
  return { ok: true, paths, root: path.resolve(top.stdout.trim()) };
}

/** The todo file as git names it, or null when it is outside the repository. */
function listedAs(root, file) {
  const real = (p) => { try { return fs.realpathSync.native(p); } catch { return p; } };
  const rel = path.relative(real(root), real(file));
  return rel.startsWith('..') || path.isAbsolute(rel) ? null : rel.replace(/\\/g, '/');
}

/** Put a failed item's changes into a named stash; the list itself stays. */
async function setAside(cwd, file, title) {
  const changed = await changedPaths(cwd);
  if (!changed.ok) return changed;
  const listed = listedAs(changed.root, file);
  if (!changed.paths.some(p => p !== listed)) return { ok: true };
  const scope = ['--', ':/', ...(listed ? [`:(top,exclude,literal)${listed}`] : [])];
  // Entries that are only marked as intended make git refuse to stash.
  const added = await wt.git(cwd, ['add', '--all', ...scope]);
  if (!added.ok) return added;
  const r = await wt.git(cwd, ['stash', 'push', '-m', `switchboard failed item: ${title.slice(0, 100)}`, ...scope]);
  return { ok: r.ok, error: r.error, stashed: r.ok };
}

/**
 * Work through the open items of a todo file.
 *
 * Each item gets a session of its own, so a small model starts with an empty
 * context. A failed check or a reviewer's objection goes back into that
 * session, up to `retries` times. An item is ticked only after it passed.
 */
async function runTodo({
  store, file, target, reviewTarget = null, cwd, projectPath, check = null, commit = false, retries = 2, limit = Infinity,
  keepGoing = false, instructions = '', parentId, options, timeoutMs, signal, env = process.env, log = () => {}, onActivity, runner,
}) {
  const all = parseTodo(fs.readFileSync(file, 'utf8'));
  const open = all.filter(i => !i.done);
  const results = [];
  const base = { store, cwd, projectPath, parentId, options, timeoutMs, signal, env, onActivity, runner };

  if (commit) {
    const status = await changedPaths(cwd);
    if (!status.ok) return { ok: false, error: `cannot commit: ${status.error}`, results };
    const listed = listedAs(status.root, file);
    const dirty = status.paths.filter(p => p !== listed);
    // The commits would sweep up work that is not the agent's.
    if (dirty.length) return { ok: false, error: 'the working tree has uncommitted changes; commit them first or use --worktree', results };
  }

  for (const item of open.slice(0, limit)) {
    if (signal?.aborted) break;
    const position = all.indexOf(item) + 1;
    log(`[${position}/${all.length}] ${item.title}`);
    const entry = { title: item.title, ok: false, attempts: 0, sessionId: null, error: null, summary: '' };
    results.push(entry);

    let prompt = itemPrompt({ item, file, total: all.length, position, instructions });
    for (let attempt = 0; attempt <= retries; attempt++) {
      entry.attempts++;
      const run = await delegate({ ...base, target, prompt, title: item.title, resumeId: entry.sessionId });
      entry.sessionId = run.sessionId || entry.sessionId;
      entry.summary = run.text;
      entry.error = run.ok ? null : run.error;
      if (!run.ok) break; // the CLI or the model server failed; asking again will not fix it
      if (/^\W*BLOCKED:/.test(run.text)) { entry.error = run.text.trim().split('\n')[0]; break; }

      if (check) {
        log(`  checking: ${check}`);
        const checked = await runCheck(check, cwd, { signal, env });
        if (signal?.aborted) { entry.error = 'stopped'; break; }
        if (!checked.ok) {
          entry.error = `check failed: ${check}`;
          log('  check failed');
          prompt = `The check \`${check}\` fails after your change:\n\n\`\`\`\n${checked.output}\n\`\`\`\n\nFix the cause. Do not weaken or skip the check.`;
          continue;
        }
      }
      if (reviewTarget) {
        const diff = await workingDiff(cwd);
        log(`  reviewing on ${reviewTarget.name}`);
        const review = await delegate({ ...base, options: { ...options, ...READ_ONLY }, target: reviewTarget, prompt: reviewPrompt({ item, diff: diff || '(no difference found)' }), title: `Review: ${item.title}` });
        const verdicts = [...(review.text || '').matchAll(/VERDICT:\W*(APPROVED|CHANGES)/g)];
        if (!review.ok || !verdicts.length) { entry.error = `review gave no verdict${review.error ? `: ${review.error}` : ''}`; break; }
        if (verdicts.at(-1)[1] === 'CHANGES') {
          entry.error = 'the reviewer asked for changes';
          log('  changes requested');
          prompt = `A reviewer asked for changes to your work:\n\n${review.text}\n\nAddress every point.`;
          continue;
        }
      }
      entry.ok = true;
      break;
    }

    if (entry.ok) {
      tickItem(file, item);
      if (commit) {
        await wt.git(cwd, ['add', '--all']);
        const committed = await wt.git(cwd, ['commit', '-m', item.title.slice(0, 200), '-m', `Done by ${target.name} via Switchboard.`]);
        if (!committed.ok) { entry.ok = false; entry.error = `commit failed: ${committed.error}`; }
      }
    }
    // Left in place, a failed item's changes would end up in the next commit.
    if (!entry.ok && commit && keepGoing) {
      const aside = await setAside(cwd, file, item.title);
      if (!aside.ok) { log(`  failed: ${entry.error}`); entry.error += `; its changes could not be set aside: ${aside.error}`; break; }
      if (aside.stashed) entry.error += '; its changes are in git stash';
    }
    log(entry.ok ? '  done' : `  failed: ${entry.error}`);
    if (!entry.ok && !keepGoing) break;
  }
  const left = parseTodo(fs.readFileSync(file, 'utf8')).filter(i => !i.done).length;
  return { ok: results.every(r => r.ok) && !signal?.aborted, results, left };
}

/** A worktree for delegated work, branched from what is checked out now. */
async function delegateWorktree(cwd, name) {
  const top = await wt.git(cwd, ['rev-parse', '--show-toplevel']);
  if (!top.ok) return { ok: false, error: 'not a git repository' };
  const root = path.resolve(top.stdout.trim());
  const head = await wt.git(root, ['rev-parse', 'HEAD']);
  if (!head.ok) return { ok: false, error: 'the repository has no commits yet' };
  ensureOrchGitignore(root);
  const made = await wt.ensureTaskWorktree(root, 'sb', name, head.stdout.trim(), { startPoint: true });
  return made.ok ? { ...made, root } : made;
}

module.exports = { delegate, runTodo, runCheck, parseTodo, tickItem, itemPrompt, delegateWorktree, MAX_DEPTH };
