// Environment for PTY children.
//
// Two jobs:
//
// 1. Strip Electron internals that cause nested Electron apps (or node-pty
//    inside them) to malfunction.
//
// 2. Guarantee a UTF-8 character encoding. An app launched from Finder or the
//    Dock on macOS inherits no shell environment, so LANG/LC_* are simply
//    absent — launchd does not set them. Locale-sensitive tools then fall back
//    to the "standard C encoding", which on macOS means Mac OS Roman. `pbcopy`
//    is the one users notice: it reads UTF-8 bytes as Mac OS Roman, so an
//    agent response copied out of a session arrives on the clipboard as
//    "‚Ä¶‚Äî‚Üí" instead of "…—→" (issue #89).
//
//    LC_CTYPE alone is deliberate. It fixes character handling and nothing
//    else — collation, dates, and number formatting stay on the system
//    default rather than being forced to some guessed region.

// Left by the Claude Code session that started Switchboard, if one did. A child
// that inherits them believes it is nested inside that session. Settings such
// as CLAUDE_CODE_USE_BEDROCK or CLAUDE_CONFIG_DIR are the user's and stay.
const PARENT_SESSION_VARS = /^(?:CLAUDECODE|CLAUDE_CODE_(?:ENTRYPOINT|SSE_PORT|SESSION_ID|SESSION_ATTENDED|CHILD_SESSION|CHILD_NOTES_DIR|PARENT_SESSION_ID|EXECPATH|MESSAGING_SOCKET|MESSAGING_TOKEN|STARTER_READS_FOLDER_SETTINGS)|CLAUDE_PID|CLAUDE_EFFORT|AI_AGENT|PI_CODING_AGENT)$/;

const LOCALE_VARS = ['LC_ALL', 'LC_CTYPE', 'LANG'];

/**
 * Undo what a launch target changed in the environment of the session we were
 * started from. An agent on DeepSeek that delegates to Opus must not send that
 * work to DeepSeek as well. `withTargetEnv` in profiles.js leaves the note.
 */
function withoutTargetEnv(sourceEnv) {
  if (!sourceEnv.SWITCHBOARD_HOST_ENV) return sourceEnv;
  const { SWITCHBOARD_HOST_ENV: note, ...env } = sourceEnv;
  let saved;
  try { saved = JSON.parse(note); } catch { return env; }
  for (const [key, value] of Object.entries(saved || {})) {
    if (typeof value === 'string') env[key] = value; else delete env[key];
  }
  return env;
}

function buildPtyEnv(givenEnv) {
  const sourceEnv = withoutTargetEnv(givenEnv);
  const env = Object.fromEntries(
    Object.entries(sourceEnv).filter(([k]) =>
      !k.startsWith('ELECTRON_') &&
      !k.startsWith('GOOGLE_API_KEY') &&
      k !== 'NODE_OPTIONS' &&
      k !== 'ORIGINAL_XDG_CURRENT_DESKTOP' &&
      k !== 'WT_SESSION' &&
      !PARENT_SESSION_VARS.test(k)
    )
  );

  // Only when the parent handed us nothing usable — an inherited locale is the
  // user's own setting and must win. An empty value counts as absent, which is
  // what a GUI launch actually produces.
  if (!LOCALE_VARS.some((k) => env[k])) env.LC_CTYPE = 'UTF-8';

  return env;
}

module.exports = { buildPtyEnv };
