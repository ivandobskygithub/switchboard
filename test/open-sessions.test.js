const test = require('node:test');
const assert = require('node:assert/strict');
const { createOpenSessions } = require('../open-sessions');

const db = {};
const start = () => createOpenSessions({ getSetting: k => db[k], setSetting: (k, v) => { db[k] = JSON.parse(JSON.stringify(v)); } });
const ids = (l) => l.map(s => s.sessionId);

test('sessions open at the end of a run are offered to the next', () => {
  const a = start();
  assert.equal(a.previous(), null); // the first run ever
  a.add('one', '/p'); a.add('temp', '/p'); a.add('done', '/p');
  a.rekey('temp', 'two');
  a.remove('done');
  a.freeze(); a.remove('one', 'two'); // killed by the quit

  const b = start();
  assert.deepEqual(b.previous(), [{ sessionId: 'one', projectPath: '/p' }, { sessionId: 'two', projectPath: '/p' }]);
  b.add('one', '/p'); // closed again before "two" was reopened
  assert.deepEqual(ids(start().previous()), ['one', 'two']);
  b.restored(); // "two" could not be reopened
  assert.deepEqual([ids(b.previous()), ids(start().previous())], [[], ['one']]);
});

test('a damaged list is ignored', () => {
  db.openSessions = [null, { x: 1 }, 'a'];
  assert.deepEqual(start().previous(), []);
  db.openSessions = 'nonsense';
  assert.equal(start().previous(), null);
});
