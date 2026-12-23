const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runAgent, lineParser } = require('../agent-runner');

// A stand-in `pi` on PATH, so the real shell, pipes and process handling run.
const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-bin-'));
fs.writeFileSync(path.join(bin, 'fake.js'), `
let input=''; process.stdin.on('data',d=>input+=d).on('end',()=>{
  const say=o=>process.stdout.write(JSON.stringify(o)+'\\n');
  const end=(m)=>say({type:'message_end',message:{role:'assistant',content:[],...m}});
  if(process.env.FAKE==='hang'){setInterval(()=>{},1000);return}
  if(process.env.FAKE==='crash'){console.error('no such model');process.exit(3)}
  if(process.env.FAKE==='silent')return;
  say({type:'session',id:process.argv[process.argv.indexOf('--session-id')+1]});
  if(process.env.FAKE==='error'){end({stopReason:'error',errorMessage:'429'});say({type:'agent_settled'});return}
  end({stopReason:'stop',model:'m',usage:{input:3,output:1},content:[{type:'text',text:'got '+input}]});
  say({type:'agent_settled'});
});`);
fs.writeFileSync(path.join(bin, 'pi'), `#!/bin/sh\nexec '${process.execPath.replace(/\\/g, '/')}' '${path.join(bin, 'fake.js').replace(/\\/g, '/')}' "$@"\n`, { mode: 0o755 });
fs.writeFileSync(path.join(bin, 'pi.cmd'), `@"${process.execPath}" "${path.join(bin, 'fake.js')}" %*\r\n`);
const key = Object.keys(process.env).find(k => k.toUpperCase() === 'PATH');
const target = { id: 'q', name: 'Q', env: {}, harness: 'pi', model: 'x/y' };
// A plain non-login shell: a login shell may put the real pi first on PATH.
const shell = process.platform === 'win32' ? { path: 'C:\\Windows\\System32\\cmd.exe', args: [] } : { path: '/bin/sh', args: [] };
const run = (mode, extra = {}) => runAgent({
  target, prompt: 'a "b"\n%PATH% ✓', cwd: bin, shell,
  baseEnv: { ...process.env, FAKE: mode, [key]: bin + path.delimiter + process.env[key] }, ...extra,
});

test('the prompt arrives whole and the answer comes back', async () => {
  const r = await run('ok', { sessionId: 'sid-1' });
  assert.equal(r.error, null);
  assert.equal(r.text, 'got a "b"\n%PATH% ✓');
  assert.deepEqual([r.ok, r.nativeId, r.model, r.usage.inputTokens], [true, 'sid-1', 'm', 3]);
});

test('every way of failing is reported', async () => {
  const [error, crash, silent] = await Promise.all([run('error'), run('crash'), run('silent')]);
  assert.deepEqual([error.ok, error.error], [false, '429']);
  assert.match(crash.error, /no such model/);
  assert.match(silent.error, /without an answer/);
});

test('a hanging agent is stopped by timeout and by the caller', async () => {
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 700);
  const [slow, stopped] = await Promise.all([run('hang', { timeoutMs: 700 }), run('hang', { signal: abort.signal })]);
  assert.match(slow.error, /timed out/);
  assert.equal(stopped.error, 'stopped');
});

test('events are split on newlines only, across chunks', () => {
  const seen = [];
  const p = lineParser(e => seen.push(e.t));
  const bytes = Buffer.from('{"t":"a\u2028b"}\nnoise\n{"t":"é"}');
  for (const b of bytes) p.write(Buffer.from([b]));
  p.end();
  assert.deepEqual(seen, ['a\u2028b', 'é']);
});

test('an agent that exits but leaves a helper on its pipes still ends the run', async () => {
  const { onEnd } = require('../agent-runner');
  const { EventEmitter } = require('events');
  const child = Object.assign(new EventEmitter(), { stdout: { destroy() { this.gone = true; } }, stderr: { destroy() {} } });
  const ended = new Promise(r => onEnd(child, (...a) => r(a)));
  child.emit('exit', 0); // and never 'close'
  assert.deepEqual(await ended, [0, undefined]);
  assert.equal(child.stdout.gone, true);
});

test('delegated work does not inherit the backend of the session that delegates', async () => {
  const { withTargetEnv } = require('../profiles');
  const { buildPtyEnv } = require('../pty-env');
  const host = { PATH: 'p', ANTHROPIC_BASE_URL: 'https://gateway.corp', LANG: 'C.UTF-8' };
  const deepseek = { env: { ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic', ANTHROPIC_MODEL: 'deepseek-flash' } };
  const session = withTargetEnv(host, deepseek).env;
  assert.equal(session.ANTHROPIC_BASE_URL, 'https://api.deepseek.com/anthropic');
  // Opus has no variables of its own: it gets the machine's, not DeepSeek's.
  assert.deepEqual(withTargetEnv(buildPtyEnv(session), { env: {} }).env, host);
  // Nested twice, still the machine's.
  const nested = withTargetEnv(buildPtyEnv(session), { env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8080' } }).env;
  assert.deepEqual(buildPtyEnv(nested), host);
  assert.equal('SWITCHBOARD_HOST_ENV' in buildPtyEnv({ ...host, SWITCHBOARD_HOST_ENV: 'broken{' }), false);
});
