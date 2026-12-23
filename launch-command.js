// launch-command.js — turn a harness argv into something a shell runs intact.
//
// Sessions start through the user's login shell so their PATH and version
// managers apply. That puts a shell, and on Windows sometimes two, between an
// argument and the CLI. Each one has its own way of damaging text:
//
//   Git Bash    rewrites arguments that look like POSIX paths, so the prompt
//               "/sb-work run T-1" arrives as "C:/Program Files/Git/sb-work…"
//   cmd.exe     has no escape for a quote inside quotes, expands %VAR% and
//               ends the command at a newline
//   PowerShell  5.1 drops double quotes when it calls a native program
//
// Prompts are the only free-form values, so for the last two they travel in a
// file whenever they hold a character that would not survive.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { quoteArgvForShell, shellArgs, isWslShell } = require('./shell-profiles');

const SPOOL_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
// CreateProcess allows 32k characters for a command line and cmd.exe 8k.
const MAX_INLINE = { posix: 12000, cmd: 3000, powershell: 6000 };

function shellFamily(shellPath) {
  const base = path.basename(String(shellPath).replace(/\\/g, '/')).toLowerCase();
  if (base === 'cmd.exe' || base === 'cmd') return 'cmd';
  if (base.includes('powershell') || base.includes('pwsh')) return 'powershell';
  return 'posix';
}

/** Can this shell hand the text to a program unchanged as one argument? */
function survivesInline(shellPath, text) {
  const family = shellFamily(shellPath);
  const value = String(text);
  if (value.length > MAX_INLINE[family]) return false;
  if (family === 'posix') return true;
  return !/["%!^\r\n]/.test(value);
}

/**
 * Move prompts the shell would damage into files.
 *
 * The system prompt becomes appendSystemPromptFile, which every harness maps
 * to its own flag. A first prompt has no such flag, so the agent is pointed at
 * the file instead.
 */
function spoolPrompts(options, { shell, dir }) {
  if (!options) return options;
  const out = { ...options };
  const write = (kind, text) => {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${kind}-${crypto.randomUUID()}.md`);
    fs.writeFileSync(file, text, { mode: 0o600 });
    return file;
  };
  if (out.appendSystemPrompt && !survivesInline(shell, out.appendSystemPrompt)) {
    out.appendSystemPromptFile = write('system', String(out.appendSystemPrompt));
    delete out.appendSystemPrompt;
  }
  if (out.initialPrompt && !survivesInline(shell, out.initialPrompt)) {
    const file = write('prompt', String(out.initialPrompt));
    out.initialPrompt = `Read ${file} and carry out the instructions in it exactly.`;
  }
  return out;
}

/** Remove prompt files from sessions started more than a week ago. */
function cleanSpool(dir, now = Date.now()) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return 0; }
  let removed = 0;
  for (const name of names) {
    if (!/^(?:system|prompt)-[0-9a-f-]{36}\.md$/.test(name)) continue;
    const file = path.join(dir, name);
    try {
      if (now - fs.statSync(file).mtimeMs > SPOOL_MAX_AGE_MS) { fs.unlinkSync(file); removed++; }
    } catch {}
  }
  return removed;
}

/**
 * MSYS2_ARG_CONV_EXCL assignment that protects exactly these arguments.
 *
 * The variable lists prefixes of arguments to leave alone. "*" would protect
 * everything, but the CLI and every command its agent runs inherit it, and
 * those do rely on path conversion. Naming our own arguments keeps it inert
 * for them.
 */
function msysGuard(argv) {
  const prefixes = new Set();
  for (const arg of argv) {
    const text = String(arg);
    if (!text.includes('/')) continue;
    // ";" separates entries, and a prefix of "/" alone would match any path.
    const prefix = text.split(/[;\r\n]/)[0].slice(0, 60);
    if (prefix.length > 1) prefixes.add(prefix);
  }
  if (prefixes.size === 0) return '';
  const list = [...prefixes].join(';').replace(/'/g, "'\\''");
  return `MSYS2_ARG_CONV_EXCL="\${MSYS2_ARG_CONV_EXCL:+$MSYS2_ARG_CONV_EXCL;}"'${list}' `;
}

/**
 * The command line for a harness launch. customArgs and preLaunchCmd are raw
 * shell by design (the user's own settings), so only newlines are refused.
 */
function buildCommand({ shell, binary, argv = [], customArgs, preLaunchCmd, platform = process.platform }) {
  for (const [name, value] of [['customArgs', customArgs], ['preLaunchCmd', preLaunchCmd]]) {
    if (value && /[\r\n]/.test(String(value))) return { ok: false, error: `${name} must not contain newlines` };
  }
  let command = binary;
  if (argv.length) command += ' ' + quoteArgvForShell(shell, argv);
  if (customArgs) command += ' ' + customArgs;
  if (preLaunchCmd) command = `${preLaunchCmd} ${command}`;
  if (platform === 'win32' && shellFamily(shell) === 'posix' && !isWslShell(shell)) command = msysGuard(argv) + command;
  return { ok: true, command };
}

/**
 * Arguments for pty.spawn(). cmd.exe parses its own command line, so it gets
 * one verbatim string: the \" that node-pty writes for an array means nothing
 * to it.
 */
function ptyArgs(shell, command, extraArgs) {
  if (command && shellFamily(shell) === 'cmd') return `/D /S /C "${command}"`;
  return shellArgs(shell, command, extraArgs);
}

/** The same for child_process.spawn(): [args, options to merge]. */
function childArgs(shell, command, extraArgs) {
  if (shellFamily(shell) === 'cmd') return [['/D', '/S', '/C', `"${command}"`], { windowsVerbatimArguments: true }];
  let args = shellArgs(shell, command, extraArgs);
  // An interactive Git Bash aliases node, python and others to winpty, which
  // refuses to run without a terminal. Its login profile alone sets the PATH.
  // Elsewhere version managers often sit in the interactive startup file.
  if (process.platform === 'win32' && shellFamily(shell) === 'posix' && !isWslShell(shell)) args = args.filter(a => a !== '-i');
  return [args, {}];
}

module.exports = { shellFamily, survivesInline, spoolPrompts, cleanSpool, msysGuard, buildCommand, ptyArgs, childArgs };
