const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHandoff } = require('../handoff');
const claude = require('../harnesses/claude');

const user = (text) => ({ type: 'user', message: { role: 'user', content: text } });
const agent = (...content) => ({ type: 'assistant', message: { role: 'assistant', content } });

function handoff(entries, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-hand-'));
  const transcript = path.join(dir, 't.jsonl');
  fs.writeFileSync(transcript, entries.map(e => JSON.stringify(e)).join('\n'));
  const r = createHandoff({ harness: claude, transcript, sessionId: 's/1', cwd: '/w', dir, ...extra });
  return { ...r, text: fs.readFileSync(r.file, 'utf8'), transcript };
}

test('the brief has the request, the files, the end and the transcript', () => {
  const r = handoff([
    user('<system-reminder>noise</system-reminder>'), user('Build the thing'),
    agent({ type: 'tool_use', name: 'Edit', input: { file_path: 'src/a.js' } }, { type: 'tool_use', name: 'Read', input: { file_path: 'src/b.js' } }),
    agent({ type: 'text', text: 'Half done' }),
  ], { note: 'Finish the tests' });
  for (const part of ['Build the thing', 'src/a.js', 'Half done', 'Finish the tests', r.transcript]) assert.ok(r.text.includes(part), part);
  assert.ok(!r.text.includes('noise') && !r.text.includes('src/b.js'));
  assert.ok(r.prompt.includes(r.file));
});

test('a long session gives a brief a small model can hold, newest kept', () => {
  const entries = [user('Start')];
  for (let i = 0; i < 200; i++) entries.push(agent({ type: 'text', text: `step ${i} ${'x'.repeat(3000)}` }));
  const { text } = handoff(entries);
  assert.ok(text.length < 26_000, String(text.length));
  assert.ok(text.includes('step 199') && !text.includes('step 5 '));
});
