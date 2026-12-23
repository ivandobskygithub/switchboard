const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { resolveShell } = require('../shell-profiles');

const shell = process.platform === 'win32' ? resolveShell('auto').path : '/bin/sh';
const posix = /(?:ba)?sh(?:\.exe)?$/i.test(shell) && !/powershell/i.test(shell);

test('the sb shell script passes prompts on untouched, also ones that look like paths', { skip: !posix && 'no POSIX shell' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-shim-'));
  const script = path.join(dir, 'echo.js');
  fs.writeFileSync(script, 'console.log(JSON.stringify(process.argv.slice(2)))');
  const before = process.env.SWITCHBOARD_DATA_DIR;
  process.env.SWITCHBOARD_DATA_DIR = dir;
  try {
    const bin = require('../agent-assets').installShims({ execPath: process.execPath, script });
    const args = ['run', '--to', 'Qwen', '/api/users returns 500; fix it', '/review', '--system', 'line one\n/line two', 'plain'];
    const quoted = args.map(a => `'${a}'`).join(' ');
    const r = spawnSync(shell, ['-c', `'${path.join(bin, 'sb').replace(/\\/g, '/')}' ${quoted}`], { encoding: 'utf8' });
    assert.deepEqual(JSON.parse(r.stdout), args, r.stderr);
  } finally { if (before === undefined) delete process.env.SWITCHBOARD_DATA_DIR; else process.env.SWITCHBOARD_DATA_DIR = before; }
});
