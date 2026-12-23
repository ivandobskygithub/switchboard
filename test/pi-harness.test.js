const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-pi-'));
process.env.PI_CODING_AGENT_DIR = root;
process.env.SWITCHBOARD_DATA_DIR = path.join(root, 'data');
delete process.env.PI_CODING_AGENT_SESSION_DIR;
const pi = require('../harnesses/pi');
const { harnessForFolder } = require('../harnesses');

const ID = '01a2a358-4430-765e-97ba-4c5e7b8ff5ae';
const dir = path.join(root, 'sessions', '--D--work-app--');
const file = path.join(dir, `2026-12-23T14-52-10-087Z_${ID}.jsonl`);
const LINES = [
  { type: 'session', version: 3, id: ID, timestamp: '2026-12-23T14:52:10.087Z', cwd: 'D:\\work\\app' },
  { type: 'model_change', provider: 'basalt', modelId: 'qwen4' },
  { type: 'message', timestamp: '2026-12-23T14:52:11Z', message: { role: 'system', content: 'sys' } },
  { type: 'message', timestamp: '2026-12-23T14:52:12Z', message: { role: 'user', content: [{ type: 'text', text: 'Fix the parser' }] } },
  { type: 'message', timestamp: '2026-12-23T14:52:13Z', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hm' }, { type: 'toolCall', id: 't1', name: 'edit', arguments: { path: 'a.js' } }], usage: { input: 10, output: 5, cacheRead: 3, cacheWrite: 1, cost: { total: 0.5 } }, stopReason: 'toolUse' } },
  { type: 'message', timestamp: '2026-12-23T14:52:14Z', message: { role: 'toolResult', toolCallId: 't1', toolName: 'edit', content: [{ type: 'text', text: 'ok' }], isError: false } },
  { type: 'compaction', timestamp: '2026-12-23T14:52:15Z', summary: 'so far', usage: { input: 2, output: 1 } },
  { type: 'message', timestamp: '2026-12-23T14:52:16Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }], usage: { input: 1, output: 1 } } },
  { type: 'session_info', name: 'Parser fix' },
];
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(file, LINES.map(l => JSON.stringify(l)).join('\n')); // no final newline: pi may be mid-write

test('sessions are found and read', () => {
  assert.deepEqual(pi.listFolders(), ['pi/--D--work-app--']);
  assert.equal(harnessForFolder('pi/--D--work-app--').id, 'pi');
  const row = pi.readSessionFile(file, 'pi/--D--work-app--');
  assert.equal(row.sessionId, ID);
  assert.equal(row.projectPath, 'D:\\work\\app');
  assert.equal(row.summary, 'Fix the parser');
  assert.equal(row.aiTitle, 'Parser fix');
  assert.equal(row.messageCount, 3);
  assert.equal(row.modified, '2026-12-23T14:52:16Z');
  assert.equal(pi.findTranscript(ID), file);
  assert.equal(pi.findTranscript('nope'), null);
});

test('usage includes compaction and real cost', () => {
  assert.deepEqual(pi.readUsage(file), { inputTokens: 13, outputTokens: 7, cacheTokens: 4, costUSD: 0.5, hasCost: true, found: true });
});

test('the viewer gets Claude-shaped entries', () => {
  const out = pi.toViewerEntries(LINES);
  assert.deepEqual(out.map(e => e.message.content[0].type), ['text', 'thinking', 'tool_result', 'text', 'text']);
  assert.deepEqual(out[1].message.content[1], { type: 'tool_use', id: 't1', name: 'edit', input: { path: 'a.js' } });
});

test('a transcript without a prompt is not a session', () => {
  const empty = path.join(dir, '2026-12-23T15-00-00-000Z_empty1.jsonl');
  fs.writeFileSync(empty, JSON.stringify(LINES[0]) + '\n');
  assert.equal(pi.readSessionFile(empty, 'pi/x'), null);
});

test('launch arguments', () => {
  const args = pi.buildLaunchArgs({ sessionId: ID, isNew: true, options: { piModel: 'basalt/qwen4', piThinking: 'low', initialPrompt: 'go', appendSystemPromptFile: 'C:/x.md', addDirs: 'D:/other' } });
  assert.deepEqual(args.slice(0, 6), ['--session-id', ID, '--model', 'basalt/qwen4', '--thinking', 'low']);
  assert.equal(args.at(-1), 'go');
  assert.ok(fs.existsSync(args[args.indexOf('--extension') + 1]));
  const resumed = pi.buildLaunchArgs({ sessionId: ID, isNew: false, options: { initialPrompt: 'go', piThinking: 'bogus' } });
  assert.ok(!resumed.includes('go') && !resumed.includes('--thinking'));
  assert.deepEqual(pi.buildLaunchArgs({ sessionId: 'new1', isNew: true, options: { forkFrom: ID } }).slice(0, 4), ['--fork', ID, '--session-id', 'new1']);
});

test('the status extension and the title parser agree', async () => {
  const mod = await import('data:text/javascript,' + encodeURIComponent(pi.STATUS_EXTENSION));
  const handlers = {};
  mod.default({ on: (name, fn) => { handlers[name] = fn; }, getSessionName: () => 'My work' });
  const titles = [];
  const ctx = { hasUI: true, ui: { setTitle: t => titles.push(t) } };
  for (const name of ['session_start', 'agent_start', 'agent_settled']) await handlers[name]({}, ctx);
  assert.deepEqual(titles.map(pi.parseTitleState), ['idle', 'busy', 'idle']);
  assert.match(titles[0], /My work/);
  assert.equal(pi.parseTitleState('π - app'), null);
});

test('headless events: a failure that a retry fixed is no failure', () => {
  const result = { usage: { inputTokens: 0, outputTokens: 0, cacheTokens: 0 }, costUSD: null };
  const end = (message) => pi.readHeadlessEvent({ type: 'message_end', message: { role: 'assistant', content: [], ...message } }, result);
  end({ stopReason: 'error', errorMessage: 'overloaded' });
  assert.equal(result.error, 'overloaded');
  end({ stopReason: 'stop', content: [{ type: 'text', text: 'hi' }], usage: { input: 4, output: 2 } });
  assert.deepEqual([result.error, result.text, result.complete, result.usage.inputTokens], [null, 'hi', true, 4]);
});

test('custom models come from models.json', () => {
  assert.deepEqual(pi.readCustomModels(), []);
  fs.writeFileSync(path.join(root, 'models.json'), JSON.stringify({ providers: { basalt: { baseUrl: 'http://127.0.0.1:8080/v1', apiKey: 'secret', models: [{ id: 'qwen4' }] } } }));
  assert.deepEqual(pi.readCustomModels(), [{ provider: 'basalt', id: 'qwen4', model: 'basalt/qwen4', baseUrl: 'http://127.0.0.1:8080/v1' }]);
});
