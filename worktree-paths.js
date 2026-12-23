// worktree-paths.js — recognise the managed worktree layouts.
//
// Claude (`--worktree`), Agent Teams and a couple of older conventions check
// worktrees out inside the project itself. Usage roll-ups count those towards
// the parent project; the sidebar nests them under it.

const fs = require('fs');

// <project>/.claude/worktrees/<name>, <project>/.switchboard/worktrees/<name>,
// <project>/.claude-worktrees/<name> or <project>/.worktrees/<name>, with
// either separator (Windows transcripts record backslashes).
const WORKTREE_RE = /^(.+?)[\\/]\.(?:claude[\\/]worktrees|switchboard[\\/]worktrees|claude-worktrees|worktrees)[\\/]([^\\/]+)[\\/]?$/i;

/** { parent, name } when `cwd` is a managed worktree, else null. */
function parseWorktreePath(cwd) {
  const m = WORKTREE_RE.exec(String(cwd || ''));
  return m ? { parent: m[1], name: m[2] } : null;
}

/** The project a cwd belongs to: a managed worktree resolves to its parent. */
function resolveWorktreePath(cwd) {
  const wt = parseWorktreePath(cwd);
  return wt && fs.existsSync(wt.parent) ? wt.parent : cwd;
}

module.exports = { WORKTREE_RE, parseWorktreePath, resolveWorktreePath };
