// session-store.js — Switchboard's own record of agent sessions.
//
// Claude, Codex and Pi each keep transcripts in their own place and format,
// and none of them knows about the others. This store holds what only
// Switchboard knows: which target and model a session ran on, what started it
// (a person, a schedule, a team, another agent), what it cost, and how pieces
// of work relate. The transcripts stay where the CLIs put them; a session here
// links to them.
//
//   sessions   one unit of work, with an id of its own
//   links      the native transcripts behind it, in order. Continuing a
//              session on another CLI adds a link rather than a new session.
//
// Uses node:sqlite, not better-sqlite3: the `sb` command and the tests run
// under plain node, where the app's Electron build of the latter cannot load.
// The app and any number of `sb` processes write at once, hence WAL and a
// busy timeout.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { inDataDir } = require('./data-dir');

const KINDS = new Set(['interactive', 'schedule', 'team', 'delegate']);
const STATES = new Set(['running', 'done', 'failed', 'stopped']);
const COLUMNS = {
  title: 'title', harness: 'harness', targetId: 'target_id', model: 'model', projectPath: 'project_path', cwd: 'cwd',
  branch: 'branch', kind: 'kind', role: 'role', runId: 'run_id', taskId: 'task_id', scheduleId: 'schedule_id',
  parentId: 'parent_id', state: 'state', error: 'error', result: 'result', pid: 'pid',
  inputTokens: 'input_tokens', outputTokens: 'output_tokens', cacheTokens: 'cache_tokens', costUSD: 'cost_usd', endedAt: 'ended_at',
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, title TEXT, harness TEXT NOT NULL, target_id TEXT, model TEXT,
  project_path TEXT, cwd TEXT, branch TEXT, kind TEXT NOT NULL DEFAULT 'interactive',
  role TEXT, run_id TEXT, task_id TEXT, schedule_id TEXT,
  parent_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  state TEXT NOT NULL DEFAULT 'running', error TEXT, result TEXT, pid INTEGER,
  input_tokens INTEGER, output_tokens INTEGER, cache_tokens INTEGER, cost_usd REAL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, ended_at TEXT
);
CREATE INDEX IF NOT EXISTS sessions_project ON sessions(project_path, updated_at);
CREATE INDEX IF NOT EXISTS sessions_parent ON sessions(parent_id);
CREATE INDEX IF NOT EXISTS sessions_run ON sessions(run_id);
CREATE TABLE IF NOT EXISTS links (
  native_id TEXT NOT NULL, harness TEXT NOT NULL,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  target_id TEXT, seq INTEGER NOT NULL, created_at TEXT NOT NULL,
  picked INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (native_id, harness)
);
CREATE INDEX IF NOT EXISTS links_session ON links(session_id, seq);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
PRAGMA user_version = 1;
`;

function openDatabase(file) {
  // Loading node:sqlite prints an ExperimentalWarning, which would land in
  // the output of every \`sb\` call. Drop that one warning and no other.
  const emit = process.emitWarning;
  process.emitWarning = (warning, ...rest) => {
    if (/SQLite is an experimental/i.test(String(warning?.message || warning))) return;
    emit.call(process, warning, ...rest);
  };
  let DatabaseSync;
  try { ({ DatabaseSync } = require('node:sqlite')); } finally { process.emitWarning = emit; }
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    db.exec(SCHEMA);
    // A store made before the column existed.
    if (!db.prepare('PRAGMA table_info(links)').all().some(c => c.name === 'picked')) db.exec('ALTER TABLE links ADD COLUMN picked INTEGER NOT NULL DEFAULT 1');
  } catch (err) {
    db.close(); // or the file could not be moved aside on Windows
    throw err;
  }
  return db;
}

function fromRow(row) {
  if (!row) return null;
  const out = { id: row.id, createdAt: row.created_at, updatedAt: row.updated_at };
  for (const [key, column] of Object.entries(COLUMNS)) out[key] = row[column];
  return out;
}

class SessionStore {
  constructor(file = inDataDir('sessions.db')) {
    this.db = openDatabase(file);
    this.statements = new Map();
  }

  sql(text) {
    if (!this.statements.has(text)) this.statements.set(text, this.db.prepare(text));
    return this.statements.get(text);
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  create(fields) {
    if (!fields.harness) throw new Error('a session needs a harness');
    const kind = fields.kind || 'interactive';
    if (!KINDS.has(kind)) throw new Error(`unknown session kind: ${kind}`);
    const id = fields.id || crypto.randomUUID();
    const now = new Date().toISOString();
    this.sql('INSERT INTO sessions (id, harness, kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, fields.harness, kind, fields.createdAt || now, now);
    return this.update(id, { ...fields, kind });
  }

  update(id, patch) {
    if (patch.state !== undefined && !STATES.has(patch.state)) throw new Error(`unknown session state: ${patch.state}`);
    const keys = Object.keys(patch).filter(k => k in COLUMNS && patch[k] !== undefined);
    const now = new Date().toISOString();
    if (patch.state && patch.state !== 'running' && patch.endedAt === undefined) { keys.push('endedAt'); patch = { ...patch, endedAt: now }; }
    if (patch.state === 'running') { keys.push('endedAt'); patch = { ...patch, endedAt: null }; }
    const unique = [...new Set(keys)];
    const set = unique.map(k => `${COLUMNS[k]} = ?`).concat('updated_at = ?').join(', ');
    this.db.prepare(`UPDATE sessions SET ${set} WHERE id = ?`).run(...unique.map(k => patch[k] ?? null), now, id);
    return this.get(id);
  }

  get(id) {
    const session = fromRow(this.sql('SELECT * FROM sessions WHERE id = ?').get(id));
    if (session) session.links = this.links(id);
    return session;
  }

  links(id) {
    return this.sql('SELECT native_id AS nativeId, harness, target_id AS targetId, seq, created_at AS createdAt FROM links WHERE session_id = ? ORDER BY seq').all(id).map(r => ({ ...r }));
  }

  children(id) {
    return this.sql('SELECT * FROM sessions WHERE parent_id = ? ORDER BY created_at').all(id).map(fromRow);
  }

  /**
   * Attach a native transcript, or make a known one the latest again. The
   * latest link is where the session continues. `picked` is false when the
   * target was only the default, not somebody's choice.
   */
  link(id, { harness, nativeId, targetId = null, picked = true }) {
    this.sql(`INSERT INTO links (native_id, harness, session_id, target_id, seq, created_at, picked)
      VALUES (?, ?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM links WHERE session_id = ?), ?, ?)
      ON CONFLICT(native_id, harness) DO UPDATE SET target_id = excluded.target_id, seq = excluded.seq, picked = excluded.picked`)
      .run(nativeId, harness, id, targetId, id, new Date().toISOString(), picked ? 1 : 0);
  }

  /** The session behind a native transcript. */
  byNative(nativeId) {
    const row = this.sql('SELECT session_id AS id FROM links WHERE native_id = ? LIMIT 1').get(this.currentNative(nativeId));
    return row ? this.get(row.id) : null;
  }

  /** The id a launch id turned into, or the id itself. */
  currentNative(id) {
    return this.sql('SELECT value FROM meta WHERE key = ?').get(`alias:${id}`)?.value || id;
  }

  /** A CLI chose its own id after the launch: move the link from the temporary one. */
  rekeyNative(oldId, newId) {
    if (!oldId || !newId || oldId === newId) return;
    this.transaction(() => {
      this.sql('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(`alias:${oldId}`, newId);
      if (this.sql('SELECT 1 FROM links WHERE native_id = ?').get(newId)) {
        this.sql('DELETE FROM links WHERE native_id = ?').run(oldId);
      } else {
        this.sql('UPDATE links SET native_id = ? WHERE native_id = ?').run(newId, oldId);
      }
    });
  }

  /**
   * Record a launch of a native session: a new one is created, a known one is
   * running again. `continues` is the native id it takes over from.
   */
  recordLaunch(nativeId, fields, { continues } = {}) {
    return this.transaction(() => {
      const known = this.byNative(nativeId) || (continues && this.byNative(continues));
      const { harness, targetId = null, picked = true } = fields;
      let id;
      if (known) {
        const patch = { harness, targetId, pid: fields.pid, model: fields.model ?? null, state: 'running', error: null };
        // The app runs it now. `sb stop` kills the process of a delegate, which
        // from here on would be the app itself.
        if (known.kind === 'delegate') patch.kind = 'interactive';
        id = this.update(known.id, patch).id;
      } else {
        id = this.create(fields).id;
        if (continues) this.link(id, { harness: fields.continuesHarness || harness, nativeId: continues });
      }
      this.link(id, { harness, nativeId, targetId, picked });
      return this.get(id);
    });
  }

  /** The process behind a native session ended. Only its latest link counts. */
  recordExit(nativeId, { exitCode = 0, stopped = false } = {}) {
    const session = this.byNative(nativeId);
    if (!session || session.state !== 'running' || session.links.at(-1).nativeId !== nativeId) return null;
    return this.update(session.id, { state: stopped ? 'stopped' : exitCode === 0 ? 'done' : 'failed' });
  }

  list({ projectPath, kind, state, runId, parentId, since, limit = 100 } = {}) {
    const where = [], args = [];
    for (const [column, value] of [['project_path', projectPath], ['kind', kind], ['state', state], ['run_id', runId], ['parent_id', parentId]]) {
      if (value) { where.push(`${column} = ?`); args.push(value); }
    }
    if (since) { where.push('updated_at >= ?'); args.push(since); }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = this.db.prepare(`SELECT * FROM sessions ${clause} ORDER BY updated_at DESC, rowid DESC LIMIT ?`)
      .all(...args, Math.max(1, Math.min(1000, Number(limit) || 100)));
    return rows.map(r => ({ ...fromRow(r), links: this.links(r.id) }));
  }

  /** native id → target id, for the sidebar's badges. */
  targetsByNative() {
    return Object.fromEntries(this.sql('SELECT native_id, target_id FROM links WHERE target_id IS NOT NULL').all().map(r => [r.native_id, r.target_id]));
  }

  /** The target a transcript last ran on: { id, picked }, or null. */
  lastTarget(nativeId) {
    const row = this.sql('SELECT target_id AS id, picked FROM links WHERE native_id = ? AND target_id IS NOT NULL').get(this.currentNative(nativeId));
    return row ? { id: row.id, picked: !!row.picked } : null;
  }

  setTarget(nativeId, targetId) {
    this.sql('UPDATE links SET target_id = ? WHERE native_id = ?').run(targetId || null, nativeId);
  }

  /**
   * Close sessions whose process is gone. Interactive ones belong to the app,
   * which calls this at startup before it has started any. A delegate belongs
   * to the \`sb\` process whose pid it recorded.
   */
  recoverStale(isAlive = pidAlive) {
    let count = 0;
    for (const row of this.sql("SELECT id, kind, pid FROM sessions WHERE state = 'running'").all()) {
      if (row.pid && isAlive(row.pid)) continue;
      this.update(row.id, { state: 'stopped', error: 'Switchboard closed while it was running' });
      count++;
    }
    return count;
  }

  /** One-time import of the session → profile map this store replaces. */
  importSessionProfiles(file) {
    if (this.sql("SELECT 1 FROM meta WHERE key = 'session-profiles-imported'").get()) return 0;
    let map = {};
    try { map = JSON.parse(fs.readFileSync(file, 'utf8')).sessions || {}; } catch (err) { if (err.code !== 'ENOENT') return 0; }
    return this.transaction(() => {
      let count = 0;
      for (const [nativeId, targetId] of Object.entries(map)) {
        if (typeof targetId !== 'string' || this.byNative(nativeId)) continue;
        const { id } = this.create({ harness: 'claude', targetId, state: 'done' });
        this.link(id, { harness: 'claude', nativeId, targetId });
        count++;
      }
      this.sql("INSERT INTO meta (key, value) VALUES ('session-profiles-imported', ?)").run(new Date().toISOString());
      return count;
    });
  }

  close() { this.db.close(); }
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

module.exports = { SessionStore, pidAlive };
