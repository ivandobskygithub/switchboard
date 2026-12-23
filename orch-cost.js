// orch-cost.js — token/cost telemetry for Agent Teams runs.
//
// Every worker, reviewer and master session writes a transcript in its CLI's
// own format and place; the harness turns one into token and cost totals. We
// sum those by the session ids a task
// owns, and roll the result up per task, per complexity tier, and per run.
//
// Tokens are always reported (reliable). Cost is reported only when the
// transcripts actually contain cost figures — never estimated from a guessed
// price table, so the number you see is real or absent.

const fs = require('fs');
const os = require('os');
const path = require('path');
const proto = require('./orch-protocol');
const claude = require('./harnesses/claude');
const { allHarnesses } = require('./harnesses');
const appStore = require('./app-store');

let PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');
function setProjectsDirForTesting(dir) { PROJECTS_DIR = dir; _cache.clear(); }

// Per-file usage cache keyed by path → {mtimeMs, usage}. computeSpend runs
// every reconcile when a budget cap is set; without this it would re-parse
// every transcript each pass. A stat is cheap; a re-parse only on change.
const _cache = new Map();

function emptyUsage() {
  return { inputTokens: 0, outputTokens: 0, cacheTokens: 0, costUSD: 0, hasCost: false, sessions: 0, found: false };
}

function addInto(acc, b) {
  acc.inputTokens += b.inputTokens;
  acc.outputTokens += b.outputTokens;
  acc.cacheTokens += b.cacheTokens;
  acc.costUSD += b.costUSD;
  acc.hasCost = acc.hasCost || b.hasCost;
  acc.found = acc.found || b.found;
}

// Find a session's transcript, whichever CLI wrote it. Worker sessions run
// with cwd = their worktree, so those folders are tried first.
function findTranscript(sessionId, candidateCwds) {
  // Codex mints its own id after the launch; the store knows the new one.
  const id = appStore.attempt(s => s.currentNative(sessionId), sessionId);
  const file = claude.findTranscript(id, candidateCwds, PROJECTS_DIR);
  if (file) return { harness: claude, file };
  for (const harness of allHarnesses()) {
    if (harness === claude || !harness.findTranscript) continue;
    const found = harness.findTranscript(id);
    if (found) return { harness, file: found };
  }
  return null;
}

function sessionUsage(sessionId, candidateCwds) {
  const out = emptyUsage();
  const hit = findTranscript(sessionId, candidateCwds);
  if (!hit) return out;
  out.sessions = 1;
  try {
    // Skip re-parsing an unchanged transcript.
    const { mtimeMs } = fs.statSync(hit.file);
    let cached = _cache.get(hit.file);
    if (!cached || cached.mtimeMs !== mtimeMs) {
      cached = { mtimeMs, usage: hit.harness.readUsage(hit.file) };
      _cache.set(hit.file, cached);
    }
    return { ...out, ...cached.usage };
  } catch {
    return out;
  }
}

// Roll up usage for a whole run. Returns:
//   { run: <usage>, byTask: {taskId: usage}, byTier: {complexity: usage} }
function runUsage(projectPath, run, tasks) {
  const byTask = {};
  const byTier = {};
  const total = emptyUsage();
  for (const t of tasks) {
    const ids = [...(t.sessionIds || []), ...(t.reviewSessionIds || [])];
    const candidates = [t.worktree, projectPath];
    const u = emptyUsage();
    for (const sid of ids) addInto(u, sessionUsage(sid, candidates));
    u.sessions = ids.length;
    byTask[t.id] = u;
    addInto(total, u);
    const tier = proto.taskComplexity(t);
    if (!byTier[tier]) byTier[tier] = emptyUsage();
    addInto(byTier[tier], u);
  }
  // Master session counts toward the run total (planning/orchestration cost).
  if (run && run.masterSessionId) {
    const mu = sessionUsage(run.masterSessionId, [projectPath]);
    addInto(total, mu);
    byTask.__master__ = mu;
  }
  return { run: total, byTask, byTier };
}

module.exports = { runUsage, sessionUsage, setProjectsDirForTesting, emptyUsage };
