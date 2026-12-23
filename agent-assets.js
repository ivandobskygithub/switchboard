// agent-assets.js — what Switchboard puts within reach of the agents it runs:
// the `sb` command on their PATH and, for Pi, the /sb-* prompt templates.
// (Claude reads the same templates from ~/.claude/commands, orch-bootstrap.js.)

const fs = require('fs');
const path = require('path');
const { inDataDir, writeIfChanged } = require('./data-dir');
const { COMMANDS, renderCommand } = require('./orch-templates');

const binDir = () => inDataDir('bin');
const promptsDir = () => inDataDir('prompts-sb');

// Git Bash turns an argument such as "/api/users fails" into a Windows path.
// Name every argument with a slash that is no existing file, so real paths are
// still converted. Only these prefixes are listed because agents inherit this.
const MSYS_GUARD = process.platform !== 'win32' ? '' : `for a in "$@"; do
  case "$a" in */*) if [ ! -e "$a" ]; then
    p=\${a%%;*}
    p=$(printf '%s' "$p" | head -n 1 | cut -c1-60)
    [ "\${#p}" -gt 1 ] && MSYS2_ARG_CONV_EXCL="\${MSYS2_ARG_CONV_EXCL:+$MSYS2_ARG_CONV_EXCL;}$p"
  fi ;; esac
done
export MSYS2_ARG_CONV_EXCL
`;

/**
 * \`sb\` runs on the app's own Electron in node mode, so it needs no node on the
 * machine and always matches the app.
 */
function installShims({ execPath = process.execPath, script = path.join(__dirname, 'sb-cli.js') } = {}) {
  const posix = (p) => p.replace(/\\/g, '/').replace(/'/g, "'\\''");
  const sh = writeIfChanged(path.join(binDir(), 'sb'), `#!/bin/sh\n${MSYS_GUARD}ELECTRON_RUN_AS_NODE=1 exec '${posix(execPath)}' '${posix(script)}' "$@"\n`, { mode: 0o755 });
  try { fs.chmodSync(sh, 0o755); } catch {}
  if (process.platform === 'win32') {
    const pct = (p) => p.replace(/%/g, '%%');
    writeIfChanged(path.join(binDir(), 'sb.cmd'), `@echo off\r\nsetlocal\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${pct(execPath)}" "${pct(script)}" %*\r\n`);
  }
  return binDir();
}

function installPrompts() {
  for (const [name, content] of Object.entries(COMMANDS)) writeIfChanged(path.join(promptsDir(), name), renderCommand(content));
  return promptsDir();
}

/** Put the shim directory in front of PATH, whatever its case is in this env. */
function withBin(env) {
  const key = Object.keys(env).find(k => k.toUpperCase() === 'PATH') || 'PATH';
  const dir = binDir();
  const parts = (env[key] || '').split(path.delimiter);
  return parts.includes(dir) ? env : { ...env, [key]: [dir, ...parts].filter(Boolean).join(path.delimiter) };
}

module.exports = { installShims, installPrompts, withBin, binDir, promptsDir };
