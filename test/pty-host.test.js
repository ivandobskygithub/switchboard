const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnPty, trackMouseModes } = require('../pty-host');

test('the console\'s question is answered once and not passed on', () => {
  let feed; const written = [], got = [], seen = [];
  const pty = { spawn: (...a) => { seen.push(a[2]); return { onData: f => { feed = f; }, onExit() {}, write: d => written.push(d) }; } };
  const p = spawnPty(pty, 'x', [], { cols: 5 }, true);
  const sub = p.onData(d => got.push(d));
  feed('\x1b[1t'); feed('\x1b[c'); feed('hi'); feed('\x1b[c'); // the second is the program's own
  sub.dispose(); feed('late');
  assert.deepEqual([got, written, seen[0]], [['\x1b[1t', 'hi', '\x1b[c'], ['\x1b[?1;2c'], { cols: 5, useConptyDll: true }]);
  spawnPty(pty, 'x', [], { cols: 5 }, false);
  assert.deepEqual(seen[1], { cols: 5 });
});

test('mouse requests are remembered until withdrawn', () => {
  const modes = new Set();
  trackMouseModes(modes, '\x1b[?1000h\x1b[?1002h\x1b[?2004h');
  trackMouseModes(modes, '\x1b[?1003;1006h\x1b[?1000l');
  assert.deepEqual([...modes].sort(), ['1002', '1003', '1006']);
});

test('every line of fast output arrives, with the program\'s own sequences', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const p = spawnPty(require('node-pty'), process.execPath, ['-e', "for(let i=1;i<=400;i++)console.log('L'+i);process.stdout.write('\\x1b[?1049h\\x1b[?1003h')"], { cols: 80, rows: 30 });
  let out = '';
  p.onData(d => { out += d; });
  const { exitCode } = await new Promise(r => p.onExit(r));
  await new Promise(r => setTimeout(r, 200));
  assert.equal(exitCode, 0);
  const lines = [...out.matchAll(/L(\d+)/g)].map(m => +m[1]);
  assert.deepEqual(lines, Array.from({ length: 400 }, (_, i) => i + 1)); // each once
  assert.ok(out.includes('\x1b[?1049h') && out.includes('\x1b[?1003h'));
});

test('a session told to stop is not touched again: its console is already gone', () => {
  const calls = []; let exit;
  const make = () => spawnPty({ spawn: () => ({ onData() {}, onExit: f => { exit = f; }, write: () => calls.push('write'), resize: () => calls.push('resize'), kill: () => calls.push('kill') }) }, 'x', [], {}, true);
  const a = make();
  a.resize(1, 1); a.kill(); a.resize(2, 2); a.write('x'); a.kill();
  assert.deepEqual(calls, ['resize', 'kill']);
  const b = make(); exit({ exitCode: 0 }); b.resize(1, 1); b.kill();
  assert.equal(calls.length, 2);
});
