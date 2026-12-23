# Switchboard

Desktop app for running coding agents side by side: Claude Code, Codex and Pi, on any mix of remote and local models. This is a fork of [doctly/switchboard](https://github.com/doctly/switchboard) — see below for what's different and why.

## Changes from upstream

This fork exists because upstream's design center is the individual developer on the public internet. I needed something that works in a different environment — corporate, offline-capable, and opinionated about what leaves the machine.

### What's been added

| Area | What changed |
|------|-------------|
| **Voice dictation** | Local whisper.cpp integration — managed whisper-server process, nothing leaves the machine. PTT/toggle modes, AltGr-aware hotkeys, transcript preview, bracketed-paste injection, model autodetection. |
| **Launch targets** | A CLI, a model, a thinking level and the environment they need, under one name. Used by sessions, schedules, Agent Teams roles and the `sb` command. |
| **Pi** | [Pi](https://pi.dev) sessions are listed, searched, resumed, forked and launched next to Claude's and Codex's. |
| **Delegation** | `sb` hands a prompt or a todo list to an agent on another target, with checks, review, worktrees and commits. |
| **Session store** | Switchboard's own record of what ran where, linked to each CLI's transcripts. |
| **Analytics** | Session-level usage stats, token counts, model usage, tool call frequency. Activity heatmap, aggregated charts, background aggregation worker. All stored locally in SQLite. |
| **Window bounds** | Remembers where you put it, clamps to the active display, survives restarts across multi-monitor setups. Doesn't save a maximized state that breaks on a different screen. Hard caps + 17 contract tests. |
| **Taskbar flash** | Flashes the Windows taskbar / bounces the macOS dock when Claude needs approval or attention and the window isn't focused. |
| **Light theme** | Complete light-mode stylesheet for every panel — sidebar, viewer panels, session items, settings, dialogs. Each element styled individually, not a color-invert. |
| **Status dots** | Running, busy, response-ready, and needs-attention states visible from the sidebar. Dots enlarged for actual visibility. |
| **Scheduled tasks** | Cron-based recurring sessions on any CLI and launch target, for example a Pi agent on a local model every morning. |
| **Skins / branding** | Runtime skin loader with `SWITCHBOARD_SKIN` env var support. Drop in icons, colors, and product name per build. |
| **Build-and-run** | One-command build + launch per platform (`npm run build-and-run`). No hunting for the output binary. |

### What's been hardened

| Area | What changed |
|------|-------------|
| **Path guard** | IPC file-path whitelist (project dirs + `~/.claude/`), links resolved, with deny list for credential files (`.ssh`, `.aws/credentials`, `.netrc`, `.gnupg`, SSH keys). |
| **MCP auth** | Per-session localhost WebSocket with constant-time token comparison, `0600` lockfiles, Origin-header rejection. Binds `127.0.0.1` only. |
| **CSP** | `connect-src` restricted to `'self'` and `ws(s)://127.0.0.1:*`. No external domains. |
| **Renderer** | Sandboxed with context isolation, no Node integration. |
| **Shell commands** | Arguments are quoted for the shell in use and tested against the real cmd.exe, PowerShell and Git Bash (`launch-command.js`). Prompts a shell would damage travel in files. |
| **Deps** | Pinned to exact versions in `package-lock.json`. `npm install` blocked by a preinstall guard — use `npm ci`. |
| **No auto-updates** | `electron-updater` removed. The app never contacts GitHub or any update server. |
| **No usage API** | `claude-auth.js` and Rate-Limits panel removed. The child `claude` process makes its own API calls; the app doesn't phone home. |
| **Zero runtime egress** | The only outbound call from the app itself is `shell.openExternal` on a user-clicked link. |

## Core features

### Mixing models: launch targets, `sb` and handover

Create launch targets with the person icon in the sidebar. Templates cover Claude Fable and Opus, DeepSeek under
Claude Code or Pi, and every model in Pi's `models.json`. A local model is offered under Pi and under Claude Code.
A session started on a target returns to it when resumed.

**Delegate.** Every session has `sb` on its PATH, and Claude and Pi know the `/sb-delegate` command:

```bash
sb targets                                       # what is available, local or remote
sb run --to qwen "Add JSDoc to src/api.js"       # one job
sb todo TODO.md --to qwen --worktree docs --commit \
   --check "npm test" --review deepseek          # a list: one fresh session per item
sb status; sb show <id>; sb continue <id> "…"    # follow up
```

An item of a list is ticked once its check and review passed. A failure goes back to the same session, twice by
default. Outside a Switchboard session, add `~/.switchboard/bin` to your PATH.

Pi runs commands without asking, and so do its delegated runs. Claude targets accept edits and refuse other commands
unless `--permission-mode` says otherwise. Use `--worktree` to keep the work apart from your checkout.

**Hand over.** *Hand over to…* in a session's launch menu continues it on any target. The new session gets a brief:
the request, the files changed, the latest messages and where the transcript is.

**Records.** `~/.switchboard/sessions.db` holds one record per session: its target, what started it, its state,
tokens and cost, and links to the Claude, Codex or Pi transcripts behind it. The transcripts stay where the CLIs keep
them. `SWITCHBOARD_DATA_DIR` moves the folder.

### Agent Teams — multi-model orchestration
Plan a build with a strong model, then have cheaper/local models implement and
review it in parallel — fully automated after planning, fully visible on a
kanban board. Cost scales with task complexity via model tiers (e.g. local Qwen
for trivial tasks, Opus for critical ones). See
**[docs/agent-teams/README.md](docs/agent-teams/README.md)**.

```bash
# Populate the Agent Teams tab with a demo run (no tokens spent):
node scripts/seed-agent-teams-demo.js /path/to/a/git/project
```

Docs: [overview](docs/agent-teams/README.md) ·
[configuration](docs/agent-teams/CONFIGURATION.md) ·
[extending](docs/agent-teams/EXTENDING.md) ·
[roadmap & gaps](docs/agent-teams/ROADMAP.md).

### Session management
- Browse, launch, resume, and fork Claude Code sessions across projects
- Full-text search across session history (titles, summaries, and message content)
- Project grouping with collapse/expand, archive, and reorder
- Worktree-aware sidebar — nested session groups for git worktrees
- Star and archive sessions for triage
- Filter toggles: starred, archived, running, today

### Terminal & diff review
- Built-in xterm.js terminal with WebGL rendering, search, and web links
- MCP-based diff/file review panel — view patches and file changes inline
- JSONL viewer for browsing raw conversation logs with collapsible tool results
- Plans viewer (`CLAUDE.md` plans directory) and Memory viewer in side panels

### Real-time session status
Switchboard parses OSC escape sequences from each Claude CLI PTY and surfaces state:

- **Busy / idle** — spinner indicator on sidebar entries when Claude is processing
- **Attention needed** — orange ripple badge when Claude needs approval, permission, or attention
- **Taskbar flash** — Windows taskbar / macOS dock bounces when attention is needed and the window isn't focused
- **Response ready** — blue dot when Claude finishes and has unread output
- **Status bar** — free-form status messages from the main process

## Build / run

```bash
npm ci                          # reproducible install; npm install is blocked
npm start                       # bundles codemirror + runs electron in dev mode
npm run build-and-run           # build for current platform + open the app
npm test                        # node --test
SB_LIVE_PI=1 node --test test/ui-targets-e2e.test.js   # the app with the real pi and your first models.json model
```

Platform-specific builds:

```bash
npm run build:mac               # macOS (DMG + zip, both archs)
npm run build:win               # Windows (NSIS installer)
npm run build:linux             # Linux (AppImage + deb)
npm run build-and-run:win       # Windows portable build + launch
npm run build-and-run:mac       # macOS build + open .app
npm run build-and-run:linux     # Linux build + launch AppImage
```

Output in `dist/`.

## Reskin / rebrand

Skins live under `skins/<name>/` — see [`skins/README.md`](skins/README.md) for the full workflow. Quick version:

```bash
cp -r skins/switchboard skins/<name>
$EDITOR skins/<name>/branding.json        # edit productName, appId, ...
# drop in icon.png / icon.icns / icon.ico / dmg-background.png
SWITCHBOARD_SKIN=<name> npm run build:mac
```

`skins/*` other than `skins/switchboard/` is git-ignored, so private skins stay local.

## Env vars

| Var | Purpose |
|-----|---------|
| `ANTHROPIC_BASE_URL` | Private Anthropic gateway for the child `claude` process |
| `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY` | Token for the child `claude` process |
| `CLAUDE_CONFIG_DIR` | Override `~/.claude` |
| `SWITCHBOARD_DATA_DIR` | Override `~/.switchboard` (session records, `sb`, handover briefs) |
| `SWITCHBOARD_SKIN` | Skin name under `skins/<name>/` (default `switchboard`) |
| `SWITCHBOARD_BRANDING` | Absolute path to a skin directory or `branding.json` (overrides `SWITCHBOARD_SKIN`) |
| `SWITCHBOARD_ALLOW_NPM_INSTALL=1` | Bypass the preinstall guard to add a new dep |

## Prereqs

- Node.js 22.13+, npm 10+ (the tests use `node:sqlite`)
- Native build tools: Xcode CLT (macOS), `build-essential python3` (Linux), VS Build Tools (Windows)
- Optional: [whisper.cpp](https://github.com/ggerganov/whisper.cpp) for local voice dictation

## Layout

```
main.js                 Electron main process
preload.js              IPC bridge
db.js                   SQLite cache + settings
path-guard.js           IPC file path whitelist
harnesses/              One adapter per CLI: claude, codex, pi
launch-command.js       Shell-safe command lines for launching a CLI
launch-targets.js       What a launch target means and which CLI it picks
session-store.js        Switchboard's session records (node:sqlite)
agent-runner.js         One unattended agent run
delegate.js, sb-cli.js  Delegation and the sb command
handoff.js              Briefs for continuing on another target
mcp-bridge.js           Per-session localhost MCP WebSocket server
mcp-auth.js             MCP token auth
branding.js             Runtime branding loader
profiles.js             Saved launch targets
whisper-manager.js      Local whisper.cpp process manager
analytics.js            Session analytics collector
analytics-aggregator.js Background stats aggregation worker
window-bounds.js        Window bounds with display clamping + multi-monitor
skins/<name>/           Branding assets (default: skins/switchboard/)
public/                 Renderer (HTML/CSS/JS)
scripts/                Build helpers (branding, icons, codesign, build-and-run)
test/                   node:test suites
```

## Further reading

- [`docs/customizing-colors.md`](docs/customizing-colors.md) — changing the app's colors and applying a light theme (in French).

## License

MIT. See [LICENSE](LICENSE).
