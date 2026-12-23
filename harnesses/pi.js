// Pi harness (https://pi.dev).
//
//   - transcripts live at <agent dir>/sessions/--<encoded cwd>--/<ts>_<id>.jsonl.
//     The folder name is a lossy encoding of the cwd, but line 1 of every
//     transcript records it exactly, so projects are read per transcript.
//   - a session id can be chosen up front with --session-id, which also resumes
//     it later, so nothing has to be detected after the launch.
//   - pi shows no busy state in its title. A small extension passed with -e
//     reports it through the title instead (see STATUS_EXTENSION).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { scanLines } = require('../jsonl-scan');
const { inDataDir, writeIfChanged } = require('../data-dir');

const id = 'pi';
const label = 'Pi';
const binary = 'pi';
const folderPrefix = 'pi/';
const groupsByProject = false;

const TRANSCRIPT_RE = /^\d{4}-\d\d-\d\dT[\d-]+Z_([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\.jsonl$/;

// --- Layout ---

function agentDir() {
  return process.env.PI_CODING_AGENT_DIR
    ? path.resolve(process.env.PI_CODING_AGENT_DIR)
    : path.join(os.homedir(), '.pi', 'agent');
}

function sessionsRoot() {
  return process.env.PI_CODING_AGENT_SESSION_DIR
    ? path.resolve(process.env.PI_CODING_AGENT_SESSION_DIR)
    : path.join(agentDir(), 'sessions');
}

function available() {
  return fs.existsSync(sessionsRoot());
}

/**
 * One key per project folder. A custom session directory holds transcripts
 * directly, which is the "." folder.
 */
function listFolders() {
  let entries;
  try { entries = fs.readdirSync(sessionsRoot(), { withFileTypes: true }); } catch { return []; }
  const folders = entries.filter(e => e.isDirectory()).map(e => folderPrefix + e.name);
  if (entries.some(e => e.isFile() && TRANSCRIPT_RE.test(e.name))) folders.push(folderPrefix + '.');
  return folders;
}

function folderPath(folder) {
  return path.join(sessionsRoot(), String(folder));
}

/** Folder of a transcript from its path parts below the sessions root. */
function watchedFolder(parts) {
  return parts.length === 1 ? '.' : parts.length === 2 ? parts[0] : null;
}

function folderForProject() { return null; }
function deriveProjectPath() { return null; }

function listTranscripts(dir) {
  try {
    return fs.readdirSync(dir).filter(f => TRANSCRIPT_RE.test(f)).map(f => path.join(dir, f));
  } catch {
    return [];
  }
}

function sessionIdFromPath(filePath) {
  return TRANSCRIPT_RE.exec(path.basename(filePath))?.[1] || null;
}

function transcriptPath({ sessionFile }) {
  return sessionFile || null;
}

/** Find a transcript by session id alone: the file name ends in it. */
function findTranscript(sessionId) {
  const suffix = `_${sessionId}.jsonl`;
  for (const folder of listFolders()) {
    const dir = folderPath(folder.slice(folderPrefix.length));
    const hit = listTranscripts(dir).find(f => f.endsWith(suffix));
    if (hit) return hit;
  }
  return null;
}

// --- Transcript parsing ---

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n');
}

function readSessionFile(filePath, folder) {
  try {
    const stat = fs.statSync(filePath);
    const sessionId = sessionIdFromPath(filePath);
    if (!sessionId) return null;
    let projectPath = null, summary = '', name = null, messageCount = 0;
    let firstTimestamp = null, lastTimestamp = null;
    const textParts = [];

    const onLine = (line) => {
      if (!line) return;
      let entry;
      try { entry = JSON.parse(line); } catch { return; }
      if (entry.type === 'session') {
        projectPath = projectPath || entry.cwd || null;
        firstTimestamp = firstTimestamp || entry.timestamp || null;
        return;
      }
      if (entry.type === 'session_info') { name = (entry.name || '').trim() || null; return; }
      if (entry.type !== 'message') return;
      const role = entry.message?.role;
      if (role !== 'user' && role !== 'assistant') return;
      if (entry.timestamp && (!lastTimestamp || entry.timestamp > lastTimestamp)) lastTimestamp = entry.timestamp;
      messageCount++;
      const text = contentText(entry.message.content);
      if (!summary && role === 'user' && text) summary = text.slice(0, 120);
      if (text) textParts.push(text);
    };
    const scan = scanLines(filePath, 0, onLine, stat.size);
    if (scan.tail) onLine(scan.tail);
    if (!projectPath || !summary) return null;

    return {
      sessionId, folder, projectPath, runtime: id, sessionFile: filePath,
      summary, firstPrompt: summary,
      created: firstTimestamp || stat.birthtime.toISOString(),
      modified: lastTimestamp || firstTimestamp || stat.mtime.toISOString(),
      fileMtime: stat.mtime.toISOString(),
      messageCount, textContent: textParts.join('\n'),
      // A name set with /name or --name. Kept as the automatic title so a
      // rename in Switchboard still wins over it.
      slug: null, customTitle: null, aiTitle: name,
    };
  } catch {
    return null;
  }
}

/** Token and cost totals of one transcript. */
function readUsage(filePath) {
  const total = { inputTokens: 0, outputTokens: 0, cacheTokens: 0, costUSD: 0, hasCost: false, found: false };
  const add = (usage) => {
    if (!usage) return;
    total.found = true;
    total.inputTokens += usage.input || 0;
    total.outputTokens += usage.output || 0;
    total.cacheTokens += (usage.cacheRead || 0) + (usage.cacheWrite || 0);
    if (usage.cost?.total > 0) { total.costUSD += usage.cost.total; total.hasCost = true; }
  };
  const onLine = (line) => {
    let entry;
    try { entry = JSON.parse(line); } catch { return; }
    add(entry.type === 'message' ? entry.message?.usage : entry.usage);
  };
  const { tail } = scanLines(filePath, 0, onLine);
  if (tail) onLine(tail);
  return total;
}

/** A pi transcript as the records the JSONL viewer renders (Claude's shape). */
function toViewerEntries(entries) {
  const out = [];
  for (const entry of entries || []) {
    const timestamp = entry?.timestamp;
    if (entry?.type === 'compaction' && entry.summary) {
      out.push({ type: 'user', timestamp, message: { role: 'user', content: [{ type: 'text', text: `Context compacted:\n\n${entry.summary}` }] } });
      continue;
    }
    if (entry?.type !== 'message' || !entry.message) continue;
    const { role, content } = entry.message;
    if (role === 'user') {
      const text = contentText(content);
      if (text) out.push({ type: 'user', timestamp, message: { role, content: [{ type: 'text', text }] } });
    } else if (role === 'assistant') {
      const blocks = [];
      for (const block of Array.isArray(content) ? content : [{ type: 'text', text: contentText(content) }]) {
        if (block.type === 'text' && block.text) blocks.push({ type: 'text', text: block.text });
        else if (block.type === 'thinking' && block.thinking) blocks.push({ type: 'thinking', thinking: block.thinking });
        else if (block.type === 'toolCall') blocks.push({ type: 'tool_use', id: block.id, name: block.name, input: block.arguments ?? {} });
      }
      if (entry.message.errorMessage) blocks.push({ type: 'text', text: `Error: ${entry.message.errorMessage}` });
      if (blocks.length) out.push({ type: 'assistant', timestamp, message: { role, content: blocks } });
    } else if (role === 'toolResult') {
      out.push({ type: 'user', timestamp, message: { role: 'user', content: [{
        type: 'tool_result', tool_use_id: entry.message.toolCallId, content: contentText(content), is_error: !!entry.message.isError,
      }] } });
    }
  }
  return out;
}

// --- Activity signalling ---

const BUSY_MARK = '\u280b';  // braille frame, the mark Claude's titles use too
const IDLE_MARK = '\u2733';

// Runs inside pi. agent_settled, not agent_end: a retry, a compaction or a
// queued message can follow agent_end while pi is still working.
const STATUS_EXTENSION = `// Written by Switchboard; changes are overwritten.
// Reports busy/idle through the terminal title so Switchboard can show it.
export default function (pi) {
  let name = "pi";
  const show = (ctx, busy) => {
    if (!ctx.hasUI) return;
    try { name = pi.getSessionName?.() || name; } catch {}
    ctx.ui.setTitle((busy ? "\\u280b " : "\\u2733 ") + name);
  };
  pi.on("session_start", async (_event, ctx) => show(ctx, false));
  pi.on("agent_start", async (_event, ctx) => show(ctx, true));
  pi.on("agent_settled", async (_event, ctx) => show(ctx, false));
}
`;

function statusExtensionPath() {
  return writeIfChanged(inDataDir('pi', 'switchboard-status.js'), STATUS_EXTENSION);
}

function parseTitleState(title) {
  const first = String(title || '').charAt(0);
  if (first === BUSY_MARK) return 'busy';
  if (first === IDLE_MARK) return 'idle';
  return null;
}

/** pi sends no OSC 9 notifications of its own; an extension's mean "look here". */
function classifyNotification(message) {
  return /approval|permission|confirm|needs your/i.test(String(message || '')) ? 'attention' : null;
}

function needsIdDetection() { return false; }

// --- Launch ---

const THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

/** Flags shared by interactive and headless runs. */
function commonArgs({ sessionId, isNew, options = {} }) {
  const args = [];
  if (options.forkFrom) args.push('--fork', String(options.forkFrom));
  // Creates the session or, for one that exists in this directory, resumes it.
  args.push('--session-id', String(sessionId));
  if (options.piProvider) args.push('--provider', String(options.piProvider));
  if (options.piModel) args.push('--model', String(options.piModel));
  if (THINKING_LEVELS.has(options.piThinking)) args.push('--thinking', options.piThinking);
  if (options.piTools) args.push('--tools', String(options.piTools));
  if (options.piTrust === 'approve') args.push('--approve');
  if (options.piTrust === 'no-approve') args.push('--no-approve');
  if (options.sessionName && isNew) args.push('--name', String(options.sessionName));
  if (options.appendSystemPrompt) args.push('--append-system-prompt', String(options.appendSystemPrompt));
  if (options.appendSystemPromptFile) args.push('--append-system-prompt', String(options.appendSystemPromptFile));
  // pi has no --add-dir: it can already reach every path, but has to be told
  // which ones belong to the work.
  if (options.addDirs) args.push('--append-system-prompt', `Directories that also belong to this work: ${options.addDirs}`);
  return args;
}

function buildLaunchArgs({ sessionId, isNew, options }) {
  const args = [...commonArgs({ sessionId, isNew, options: options || {} }), '--extension', statusExtensionPath()];
  // The /sb-* commands, kept out of ~/.pi so other pi sessions stay as they were.
  const prompts = inDataDir('prompts-sb');
  if (fs.existsSync(prompts)) args.push('--prompt-template', prompts);
  // promptOnResume: Agent Teams hands a resumed worker its next instructions.
  if ((isNew || options?.promptOnResume) && !options?.forkFrom && options?.initialPrompt) args.push(String(options.initialPrompt));
  return args;
}

/** One unattended run: the prompt arrives on stdin, events leave on stdout. */
function buildHeadlessArgs({ sessionId, isNew, options = {} }) {
  const args = ['--print', '--mode', 'json', ...commonArgs({ sessionId, isNew, options })];
  // Nobody is there to answer the project trust question.
  if (!options.piTrust) args.push('--no-approve');
  return args;
}

/** Fold one JSON event of a headless run into the result. */
function readHeadlessEvent(event, result) {
  if (event.type === 'session' && event.id) result.nativeId = event.id;
  if (event.type === 'tool_execution_start') result.onActivity?.(event.toolName);
  if (event.type !== 'message_end' || event.message?.role !== 'assistant') return;
  const m = event.message;
  if (m.model) result.model = m.model;
  if (m.usage) {
    result.usage.inputTokens += m.usage.input || 0;
    result.usage.outputTokens += m.usage.output || 0;
    result.usage.cacheTokens += (m.usage.cacheRead || 0) + (m.usage.cacheWrite || 0);
    result.costUSD = (result.costUSD || 0) + (m.usage.cost?.total || 0);
  }
  const text = contentText(m.content);
  if (text) result.text = text;
  // pi exits 0 after a failed response; the event is the only sign of it. A
  // retry that then succeeds clears it.
  result.error = ['error', 'aborted'].includes(m.stopReason) ? (m.errorMessage || `response ${m.stopReason}`)
    : m.stopReason === 'length' ? 'the response was cut off at the output token limit' : null;
  result.complete = m.stopReason === 'stop' || m.stopReason === 'length';
}

/** Providers and models configured in models.json: the local and custom ones. */
function readCustomModels() {
  let data;
  try { data = JSON.parse(fs.readFileSync(path.join(agentDir(), 'models.json'), 'utf8')); } catch { return []; }
  const out = [];
  for (const [provider, cfg] of Object.entries(data?.providers || {})) {
    for (const m of Array.isArray(cfg?.models) ? cfg.models : []) {
      if (typeof m?.id !== 'string') continue;
      out.push({ provider, id: m.id, model: `${provider}/${m.id}`, baseUrl: typeof cfg.baseUrl === 'string' ? cfg.baseUrl : null });
    }
  }
  return out;
}

module.exports = {
  id, label, binary, folderPrefix, groupsByProject,
  available, agentDir, sessionsRoot, listFolders, folderPath, watchedFolder, folderForProject, deriveProjectPath,
  listTranscripts, sessionIdFromPath, transcriptPath, findTranscript,
  readSessionFile, readUsage, toViewerEntries,
  parseTitleState, classifyNotification, needsIdDetection,
  buildLaunchArgs, buildHeadlessArgs, readHeadlessEvent, readCustomModels,
  STATUS_EXTENSION, THINKING_LEVELS,
};
