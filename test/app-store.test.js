const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const appStore = require('../app-store');

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-app-store-')), 'sessions.db');
const logger = () => { const errors = []; return { errors, error: (...a) => errors.push(a.join(' ')) }; };

test('records survive a restart, and a session left running is not still running', () => {
  const file = tmp();
  const store = appStore.init({ file });
  const { id } = store.create({ harness: 'pi', state: 'running', pid: 2 ** 30 });
  appStore.close();
  appStore.init({ file });
  assert.notEqual(appStore.attempt(s => s.get(id).state), 'running');
  appStore.close();
});

test('a damaged database is kept aside and recording goes on', () => {
  const file = tmp();
  fs.writeFileSync(file, 'this is no database, '.repeat(200));
  const log = logger();
  assert.ok(appStore.init({ file, logger: log }), log.errors.join());
  assert.ok(appStore.attempt(s => s.create({ harness: 'claude' })).id);
  appStore.close();
  const kept = fs.readdirSync(path.dirname(file)).find(n => n.includes('.damaged-'));
  assert.match(fs.readFileSync(path.join(path.dirname(file), kept), 'utf8'), /^this is no database/);
  assert.match(log.errors[0], /damaged/);
});

test('without a store, or when a call throws, callers get their fallback', () => {
  appStore.close();
  assert.equal(appStore.attempt(() => 1, 'none'), 'none');
  const log = logger();
  appStore.init({ file: tmp(), logger: log });
  assert.equal(appStore.attempt(() => { throw new Error('boom'); }, 7), 7);
  assert.match(log.errors[0], /boom/);
  appStore.close();
});

test('tokens are those of every transcript behind a session', () => {
  const dir = path.dirname(tmp());
  const file = path.join(dir, 't.jsonl'); fs.writeFileSync(file, '');
  const store = appStore.init({ file: path.join(dir, 'sessions.db') });
  store.recordLaunch('a', { harness: 'claude' });
  const record = store.recordLaunch('b', { harness: 'pi' }, { continues: 'a' });
  const usage = { claude: { outputTokens: 400, found: true }, pi: { outputTokens: 5, found: true } };
  let missing = null;
  const getHarness = id => ({ findTranscript: () => (id === missing ? null : file), readUsage: () => usage[id] });
  appStore.refreshUsage(store, record, getHarness);
  assert.equal(store.get(record.id).outputTokens, 405);
  missing = 'claude'; // its transcript was deleted: the known total stays
  appStore.refreshUsage(store, store.get(record.id), getHarness);
  assert.equal(store.get(record.id).outputTokens, 405);
  appStore.close();
});
