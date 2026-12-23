const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { buildCommand, childArgs, spoolPrompts, survivesInline, msysGuard, cleanSpool, ptyArgs } = require('../launch-command');
const { resolveShell } = require('../shell-profiles');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sb-launch-'));

test('prompts a shell would damage are moved to files', () => {
  const dir = tmp();
  const options = { initialPrompt: 'line 1\nline "2"', appendSystemPrompt: '100% done' };
  const cmd = spoolPrompts(options, { shell: 'C:\\Windows\\System32\\cmd.exe', dir });
  assert.equal(cmd.appendSystemPrompt, undefined);
  assert.equal(fs.readFileSync(cmd.appendSystemPromptFile, 'utf8'), '100% done');
  const file = /Read (.+\.md) and/.exec(cmd.initialPrompt)[1];
  assert.equal(fs.readFileSync(file, 'utf8'), options.initialPrompt);
  assert.deepEqual(spoolPrompts(options, { shell: '/bin/bash', dir }), options);
  assert.equal(options.appendSystemPrompt, '100% done', 'input is not modified');
});

test('a prompt beyond the command line limit is spooled in every shell', () => {
  assert.equal(survivesInline('/bin/zsh', 'x'.repeat(20000)), false);
  assert.equal(survivesInline('cmd.exe', '/sb-work run-1 T-1'), true);
});

test('old prompt files are cleaned up, others are left alone', () => {
  const dir = tmp();
  const { appendSystemPromptFile: file } = spoolPrompts({ appendSystemPrompt: 'a\nb' }, { shell: 'cmd.exe', dir });
  fs.writeFileSync(path.join(dir, 'mine.md'), 'x');
  assert.equal(cleanSpool(dir), 0);
  assert.equal(cleanSpool(dir, Date.now() + 8 * 24 * 3600 * 1000), 1);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(path.join(dir, 'mine.md')), true);
});

test('the MSYS guard names our arguments only', () => {
  assert.equal(msysGuard(['--model', 'opus']), '');
  assert.match(msysGuard(['/sb-work r t']), /'\/sb-work r t' $/);
  assert.doesNotMatch(msysGuard(['/']), /EXCL=.*'\/'/);
});

test('raw settings may not smuggle in a second command line', () => {
  for (const key of ['customArgs', 'preLaunchCmd']) {
    assert.equal(buildCommand({ shell: '/bin/sh', binary: 'claude', [key]: 'a\nb' }).ok, false);
  }
});

test('cmd.exe gets one verbatim string', () => {
  assert.equal(ptyArgs('C:\\Windows\\System32\\cmd.exe', 'claude "a b"', []), '/D /S /C "claude "a b""');
});

// The real thing: what does a program receive through each shell?
const VALUES = ['/sb-work run-1 T-1', 'a "quoted" word', '100% & <more> | ^x', "it's", 'C:\\Program Files\\x\\', 'model/with:colon',
  '%PATH%', '$HOME `x` $(y)', '!bang!', 'ünï ✓', '--flag=/a/b', 'trailing\\"', '', ';/x;/y'];
const shells = process.platform === 'win32'
  ? [{ path: 'C:\\Windows\\System32\\cmd.exe' }, { path: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' }, resolveShell('auto')]
  : [resolveShell('auto')];

for (const shell of shells) {
  test(`arguments arrive unchanged through ${path.basename(shell.path)}`, { skip: !fs.existsSync(shell.path) }, async () => {
    const script = path.join(tmp(), 'argv.js');
    fs.writeFileSync(script, 'process.stdout.write("<<" + Buffer.from(JSON.stringify(process.argv.slice(2))).toString("base64") + ">>")');
    // An empty argument is dropped by PowerShell 5.1; no launch passes one.
    const values = /powershell/i.test(shell.path) ? VALUES.filter(Boolean) : VALUES;
    const { command } = buildCommand({ shell: shell.path, binary: 'node', argv: [script, ...values] });
    const [args, options] = childArgs(shell.path, command, shell.args || []);
    const out = await new Promise((resolve, reject) => {
      const child = spawn(shell.path, args, { ...options, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let text = '';
      child.stdout.on('data', d => { text += d; });
      child.stderr.on('data', d => { text += d; });
      child.on('error', reject);
      child.on('close', () => resolve(text));
    });
    const got = /<<(.*)>>/.exec(out);
    assert.ok(got, out);
    assert.deepEqual(JSON.parse(Buffer.from(got[1], 'base64').toString()), values);
  });
}
