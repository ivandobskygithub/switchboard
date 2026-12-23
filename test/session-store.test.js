const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SessionStore } = require('../session-store');

const open = () => new SessionStore(':memory:');

test('one session follows the work across CLIs', () => {
  const s = open();
  const a = s.recordLaunch('claude-1', { harness: 'claude', title: 'Work', projectPath: '/p' });
  s.recordExit('claude-1');
  const b = s.recordLaunch('pi-1', { harness: 'pi', targetId: 'q' }, { continues: 'claude-1' });
  assert.equal(b.id, a.id);
  assert.deepEqual(b.links.map(l => [l.harness, l.nativeId]), [['claude', 'claude-1'], ['pi', 'pi-1']]);
  assert.equal(b.title, 'Work');
  assert.equal(b.endedAt, null);
  assert.equal(s.byNative('claude-1').id, a.id);
});

test('continuing a session the store never saw links both', () => {
  const s = open();
  const r = s.recordLaunch('pi-1', { harness: 'pi', continuesHarness: 'claude' }, { continues: 'old' });
  assert.deepEqual(r.links.map(l => [l.harness, l.nativeId]), [['claude', 'old'], ['pi', 'pi-1']]);
});

test('the exit of a superseded transcript does not end the session', () => {
  const s = open();
  s.recordLaunch('a', { harness: 'claude' });
  s.recordLaunch('b', { harness: 'pi' }, { continues: 'a' });
  assert.equal(s.recordExit('a'), null);
  assert.equal(s.byNative('b').state, 'running');
  assert.equal(s.recordExit('b', { exitCode: 3 }).state, 'failed');
});

test('a launch id keeps working after the CLI chose its own', () => {
  const s = open();
  s.recordLaunch('temp', { harness: 'codex', targetId: 't' });
  s.rekeyNative('temp', 'real');
  assert.equal(s.byNative('temp').id, s.byNative('real').id);
  assert.equal(s.currentNative('temp'), 'real');
  assert.deepEqual(s.targetsByNative(), { real: 't' });
});

test('sessions of dead processes are closed, live ones kept', () => {
  const s = open();
  const dead = s.create({ harness: 'pi', pid: 1 }), live = s.create({ harness: 'pi', pid: 2 }), none = s.create({ harness: 'pi' });
  assert.equal(s.recoverStale(pid => pid === 2), 2);
  assert.deepEqual([dead, live, none].map(x => s.get(x.id).state), ['stopped', 'running', 'stopped']);
});

test('bad kinds and states are refused, nothing half-written', () => {
  const s = open();
  assert.throws(() => s.create({ harness: 'pi', kind: 'x' }), /kind/);
  assert.throws(() => s.recordLaunch('n', { harness: 'pi', state: 'x' }), /state/);
  assert.equal(s.list().length, 0);
});

test('lists filter and nest', () => {
  const s = open();
  const parent = s.create({ harness: 'claude', projectPath: '/a' });
  const child = s.create({ harness: 'pi', projectPath: '/b', kind: 'delegate', parentId: parent.id });
  assert.deepEqual(s.list({ projectPath: '/b' }).map(x => x.id), [child.id]);
  assert.deepEqual(s.children(parent.id).map(x => x.id), [child.id]);
  assert.equal(s.list({ kind: 'delegate' }).length, 1);
});

test('the old session-profiles.json is imported once', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-store-')), 'session-profiles.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, sessions: { n1: 'p1', bad: 4 } }));
  const s = open();
  assert.equal(s.importSessionProfiles(file), 1);
  assert.equal(s.importSessionProfiles(file), 0);
  assert.deepEqual(s.targetsByNative(), { n1: 'p1' });
});

test('two processes can share the file', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-store-')), 's.db');
  const a = new SessionStore(file), b = new SessionStore(file);
  const x = a.create({ harness: 'pi' });
  b.update(x.id, { state: 'done' });
  assert.equal(a.get(x.id).state, 'done');
  a.close(); b.close();
});

test('a session handed over and then resumed ends when that one ends', () => {
  const s = new SessionStore(':memory:');
  s.recordLaunch('A', { harness: 'claude', pid: 1 });
  s.recordExit('A');
  s.recordLaunch('B', { harness: 'pi', pid: 1 }, { continues: 'A' });
  s.recordExit('B');
  s.recordLaunch('A', { harness: 'claude', pid: 1 });
  assert.equal(s.byNative('A').links.at(-1).nativeId, 'A');
  assert.equal(s.recordExit('A').state, 'done');
});

test('a delegated session opened in the app is no longer sb\'s to kill', () => {
  const s = new SessionStore(':memory:');
  const { id } = s.create({ harness: 'pi', kind: 'delegate', state: 'done' });
  s.link(id, { harness: 'pi', nativeId: 'n' });
  s.recordLaunch('n', { harness: 'pi', pid: process.pid });
  assert.equal(s.get(id).kind, 'interactive');
});

test('the last target is remembered with whether it was chosen, also in an older store', () => {
  const fs = require('fs'), path = require('path');
  const file = path.join(fs.mkdtempSync(path.join(require('os').tmpdir(), 'sb-store-')), 's.db');
  const { DatabaseSync } = require('node:sqlite');
  const old = new DatabaseSync(file);
  old.exec('CREATE TABLE links (native_id TEXT NOT NULL, harness TEXT NOT NULL, session_id TEXT NOT NULL, target_id TEXT, seq INTEGER NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (native_id, harness))');
  old.close();
  const s = new SessionStore(file);
  s.recordLaunch('d', { harness: 'claude', targetId: 'opus', picked: false });
  s.recordLaunch('c', { harness: 'claude', targetId: 'opus' });
  assert.deepEqual([s.lastTarget('d'), s.lastTarget('c'), s.lastTarget('x')], [{ id: 'opus', picked: false }, { id: 'opus', picked: true }, null]);
  s.close();
});
