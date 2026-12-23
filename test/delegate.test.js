const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { SessionStore } = require('../session-store');
const { delegate, runTodo, parseTodo, tickItem, delegateWorktree } = require('../delegate');

const target = { id: 'q', name: 'Qwen', env: {}, harness: 'pi', model: 'basalt/qwen4' };
const reviewer = { id: 'o', name: 'Opus', env: {}, model: 'opus' };
const ok = (text = 'did it', extra = {}) => ({ ok: true, text, error: null, nativeId: 'n1', model: 'm', usage: { inputTokens: 5, outputTokens: 2, cacheTokens: 0 }, costUSD: null, ...extra });
const nodeCheck = (code) => `node -e "${code}"`;

function repo() {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-del-')));
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com'); git('config', 'user.name', 't'); git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(dir, 'TODO.md'), '# List\r\n\r\n- [x] old\r\n- [ ] first\r\n  detail\r\n  - [ ] nested\r\n- [ ] second\r\n');
  git('add', '.'); git('commit', '-qm', 'init');
  return { dir, git, file: path.join(dir, 'TODO.md') };
}

test('todo items: top level only, details attached, code blocks skipped', () => {
  const items = parseTodo('- [ ] a\n  more\n\n  - [ ] sub\n- [x] b\n```\n- [ ] not me\n```\n1. [ ] c\n');
  assert.deepEqual(items.map(i => [i.title, i.done]), [['a', false], ['b', true], ['c', false]]);
  assert.match(items[0].detail, /more\n\n {2}- \[ \] sub/);
});

test('ticking survives edits above the item and keeps line endings', () => {
  const { file } = repo();
  const item = parseTodo(fs.readFileSync(file, 'utf8'))[1];
  fs.writeFileSync(file, 'New line\r\n' + fs.readFileSync(file, 'utf8'));
  assert.equal(tickItem(file, item), true);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /- \[x\] first\r\n {2}detail\r\n {2}- \[ \] nested/);
  assert.equal(tickItem(file, item), false);
});

test('a delegated run is recorded under its parent and adds up when continued', async () => {
  const store = new SessionStore(':memory:');
  const parent = store.create({ harness: 'claude' });
  const seen = [];
  const runner = async (o) => { seen.push(o); return ok(); };
  const first = await delegate({ store, target, prompt: 'Do x\nplease', cwd: '/w', parentId: parent.id, runner, env: {} });
  await delegate({ store, target, prompt: 'more', cwd: '/w', resumeId: first.sessionId, runner, env: {} });
  const s = store.get(first.sessionId);
  assert.deepEqual([s.title, s.state, s.parentId, s.inputTokens, s.links.length], ['Do x', 'done', parent.id, 10, 1]);
  assert.deepEqual(seen.map(o => o.resume), [null, 'n1']);
  assert.equal(seen[0].extraEnv.SWITCHBOARD_DEPTH, '1');
});

test('delegation does not nest without end or switch CLI mid-session', async () => {
  const store = new SessionStore(':memory:');
  const runner = async () => ok();
  assert.match((await delegate({ store, target, prompt: 'x', cwd: '/', runner, env: { SWITCHBOARD_DEPTH: '2' } })).error, /levels deep/);
  const a = await delegate({ store, target, prompt: 'x', cwd: '/', runner, env: {} });
  assert.match((await delegate({ store, target: reviewer, prompt: 'x', cwd: '/', resumeId: a.sessionId, runner, env: {} })).error, /cannot continue on claude/);
});

test('a list is worked through, checked, ticked and committed', async () => {
  const { dir, git, file } = repo();
  const store = new SessionStore(':memory:');
  let n = 0;
  const runner = async () => { fs.writeFileSync(path.join(dir, `f${++n}`), 'x'); return ok(); };
  const r = await runTodo({ store, file, target, cwd: dir, commit: true, check: nodeCheck('process.exit(0)'), runner, env: process.env });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.left, 0);
  assert.deepEqual(git('log', '--format=%s').trim().split('\n'), ['second', 'first', 'init']);
  assert.equal(git('status', '--porcelain'), '');
});

test('a failed check goes back into the same session, then stops the list', async () => {
  const { dir, file } = repo();
  const store = new SessionStore(':memory:');
  const prompts = [];
  const runner = async (o) => { prompts.push([o.resume, o.prompt]); return ok(); };
  const r = await runTodo({ store, file, target, cwd: dir, retries: 1, check: nodeCheck("console.log('boom');process.exit(1)"), runner, env: process.env });
  assert.equal(r.ok, false);
  assert.equal(r.results.length, 1);
  assert.equal(r.results[0].attempts, 2);
  assert.equal(prompts[1][0], 'n1');
  assert.match(prompts[1][1], /boom/);
  assert.equal(parseTodo(fs.readFileSync(file, 'utf8'))[1].done, false);
});

test('a reviewer sees the diff and its objection is acted on', async () => {
  const { dir, file } = repo();
  const store = new SessionStore(':memory:');
  let reviews = 0;
  const work = [];
  const runner = async (o) => {
    if (o.target === reviewer) { reviews++; assert.match(o.prompt, /\+hello/); return ok(reviews === 1 ? 'Bad name\nVERDICT: CHANGES' : 'VERDICT: APPROVED', { nativeId: `r${reviews}` }); }
    work.push(o.prompt); fs.writeFileSync(path.join(dir, 'new.txt'), 'hello\n'); return ok();
  };
  const r = await runTodo({ store, file, target, reviewTarget: reviewer, cwd: dir, limit: 1, runner, env: process.env });
  assert.equal(r.ok, true);
  assert.equal(r.results[0].attempts, 2);
  assert.match(work[1], /Bad name/);
});

test('blocked and failed items are left open; --keep-going moves on', async () => {
  const { dir, file } = repo();
  const store = new SessionStore(':memory:');
  let n = 0;
  const runner = async () => ++n === 1 ? ok('BLOCKED: no access') : { ...ok(), ok: false, error: 'server down' };
  const r = await runTodo({ store, file, target, cwd: dir, keepGoing: true, runner, env: process.env });
  assert.deepEqual(r.results.map(x => x.error), ['BLOCKED: no access', 'server down']);
  assert.equal(r.left, 2);
});

test('--commit refuses to sweep up changes that were there before', async () => {
  const { dir, file } = repo();
  fs.writeFileSync(path.join(dir, 'mine.txt'), 'x');
  const r = await runTodo({ store: new SessionStore(':memory:'), file, target, cwd: dir, commit: true, runner: async () => ok(), env: process.env });
  assert.match(r.error, /uncommitted/);
});

test('a worktree branches from the current commit and is reused', async () => {
  const { dir, git } = repo();
  const a = await delegateWorktree(dir, 'job');
  assert.equal(a.ok, true, a.error);
  assert.equal(a.branch, 'task/sb/job');
  assert.equal(git('-C', a.path, 'rev-parse', 'HEAD'), git('rev-parse', 'HEAD'));
  assert.equal((await delegateWorktree(dir, 'job')).reused, true);
  assert.doesNotMatch(git('status', '--porcelain', '-uall'), /worktrees/);
});
