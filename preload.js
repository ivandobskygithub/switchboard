const { contextBridge, ipcRenderer, webUtils } = require('electron');

// Brand strings are resolved in the main process and fetched synchronously
// at preload time (sandbox-compatible). Usage in the renderer:
//   const label = (window.api.strings && window.api.strings.sidebar_sessions) || 'Sessions';
let brandingStringsSnapshot = {};
try {
  const raw = ipcRenderer.sendSync('branding:getStrings');
  if (raw && typeof raw === 'object') brandingStringsSnapshot = Object.freeze({ ...raw });
} catch {}

contextBridge.exposeInMainWorld('api', {
  strings: brandingStringsSnapshot,

  // Disk logging bridge — renderer messages go through main and into
  // electron-log (<userData>/logs/main.log). Use this instead of
  // console.* so logs survive even when DevTools won't open.
  log: {
    debug: (msg, meta) => ipcRenderer.send('renderer-log', 'debug', msg, meta),
    info:  (msg, meta) => ipcRenderer.send('renderer-log', 'info', msg, meta),
    warn:  (msg, meta) => ipcRenderer.send('renderer-log', 'warn', msg, meta),
    error: (msg, meta) => ipcRenderer.send('renderer-log', 'error', msg, meta),
  },
  getLogPath: () => ipcRenderer.invoke('get-log-path'),
  // Invoke (request-response)
  getPlans: () => ipcRenderer.invoke('get-plans'),
  readPlan: (filename) => ipcRenderer.invoke('read-plan', filename),
  savePlan: (filePath, content) => ipcRenderer.invoke('save-plan', filePath, content),
  getStats: () => ipcRenderer.invoke('get-stats'),
  refreshStats: () => ipcRenderer.invoke('refresh-stats'),
  getMemories: () => ipcRenderer.invoke('get-memories'),
  readMemory: (filePath) => ipcRenderer.invoke('read-memory', filePath),
  saveMemory: (filePath, content) => ipcRenderer.invoke('save-memory', filePath, content),
  reloadShellEnv: () => ipcRenderer.invoke('reload-shell-env'),
  getProjects: (showArchived) => ipcRenderer.invoke('get-projects', showArchived),
  getHarnesses: () => ipcRenderer.invoke('get-harnesses'),
  getCodexModels: () => ipcRenderer.invoke('get-codex-models'),
  sessionsToReopen: () => ipcRenderer.invoke('sessions-to-reopen'),
  sessionsReopened: () => ipcRenderer.invoke('sessions-reopened'),
  getActiveSessions: () => ipcRenderer.invoke('get-active-sessions'),
  getActiveTerminals: () => ipcRenderer.invoke('get-active-terminals'),
  stopSession: (id) => ipcRenderer.invoke('stop-session', id),
  toggleStar: (id) => ipcRenderer.invoke('toggle-star', id),
  renameSession: (id, name) => ipcRenderer.invoke('rename-session', id, name),
  archiveSession: (id, archived) => ipcRenderer.invoke('archive-session', id, archived),
  openTerminal: (id, projectPath, isNew, sessionOptions) => ipcRenderer.invoke('open-terminal', id, projectPath, isNew, sessionOptions),
  search: (type, query, titleOnly) => ipcRenderer.invoke('search', type, query, titleOnly),
  searchSessionIds: (query, sessionIds) => ipcRenderer.invoke('search-session-ids', query, sessionIds),
  readSessionJsonl: (sessionId) => ipcRenderer.invoke('read-session-jsonl', sessionId),
  getSessionLastMessage: (sessionId) => ipcRenderer.invoke('get-session-last-message', sessionId),

  // Settings
  getSetting: (key) => ipcRenderer.invoke('get-setting', key),
  setSetting: (key, value) => ipcRenderer.invoke('set-setting', key, value),
  deleteSetting: (key) => ipcRenderer.invoke('delete-setting', key),
  getEffectiveSettings: (projectPath) => ipcRenderer.invoke('get-effective-settings', projectPath),
  getShellProfiles: () => ipcRenderer.invoke('get-shell-profiles'),

  // Claude profiles (env-var bundles applied at session spawn)
  profiles: {
    list: () => ipcRenderer.invoke('profiles:list'),
    save: (profile) => ipcRenderer.invoke('profiles:save', profile),
    delete: (id) => ipcRenderer.invoke('profiles:delete', id),
    setDefault: (id) => ipcRenderer.invoke('profiles:set-default', id),
  },

  // Switchboard's own session records, linked to every CLI's transcripts.
  store: {
    list: (filter) => ipcRenderer.invoke('store:list', filter),
    get: (id) => ipcRenderer.invoke('store:get', id),
  },
  handoffSession: (sessionId, opts) => ipcRenderer.invoke('session-handoff', sessionId, opts),
  getPiModels: () => ipcRenderer.invoke('get-pi-models'),

  // Map of sessionId → profileId. Populated at session spawn; renderer reads
  // the whole map at startup to drive sidebar icon badges.
  sessionProfiles: {
    getAll: () => ipcRenderer.invoke('session-profiles:get-all'),
  },

  // Agent Teams orchestration — run/task state is file-based in each
  // project's .switchboard dir; main watches it and pushes snapshots.
  orchestration: {
    watchProjects: (projectPaths) => ipcRenderer.invoke('orch:watch-projects', projectPaths),
    getState: () => ipcRenderer.invoke('orch:get-state'),
    getRun: (projectPath, runId) => ipcRenderer.invoke('orch:get-run', projectPath, runId),
    readTaskFile: (projectPath, runId, taskId, which) => ipcRenderer.invoke('orch:read-task-file', projectPath, runId, taskId, which),
    createRun: (projectPath, opts) => ipcRenderer.invoke('orch:create-run', projectPath, opts),
    runAction: (projectPath, runId, action) => ipcRenderer.invoke('orch:run-action', projectPath, runId, action),
    taskAction: (projectPath, runId, taskId, action) => ipcRenderer.invoke('orch:task-action', projectPath, runId, taskId, action),
    onUpdated: (cb) => {
      const handler = (_e, state) => cb(state);
      ipcRenderer.on('orchestration-updated', handler);
      return () => ipcRenderer.removeListener('orchestration-updated', handler);
    },
  },

  // Pre-aggregated per-backend analytics computed by a worker thread from
  // the JSONL session history. getCache returns instantly (cached read);
  // refresh kicks the worker; analytics-updated fires when fresh data is ready.
  analytics: {
    getCache: () => ipcRenderer.invoke('analytics:get-cache'),
    refresh: (opts) => ipcRenderer.invoke('analytics:refresh', opts || {}),
    onUpdated: (cb) => {
      const handler = () => cb();
      ipcRenderer.on('analytics-updated', handler);
      return () => ipcRenderer.removeListener('analytics-updated', handler);
    },
  },

  // Local whisper.cpp HTTP server: status + lifecycle control + scheduled-task
  // (logon-trigger) install for "always available" mode.
  whisper: {
    status: () => ipcRenderer.invoke('whisper:status'),
    ping: () => ipcRenderer.invoke('whisper:ping'),
    start: () => ipcRenderer.invoke('whisper:start'),
    stop: () => ipcRenderer.invoke('whisper:stop'),
    restart: () => ipcRenderer.invoke('whisper:restart'),
    updateSettings: (next) => ipcRenderer.invoke('whisper:update-settings', next),
    onState: (cb) => {
      const handler = (_e, s) => cb(s);
      ipcRenderer.on('whisper-state', handler);
      return () => ipcRenderer.removeListener('whisper-state', handler);
    },
  },
  // Project/worktree tasks
  listProjectTasks: (projectPath) => ipcRenderer.invoke('list-project-tasks', projectPath),
  listTasksForProjects: (projectPaths) => ipcRenderer.invoke('list-tasks-for-projects', projectPaths),
  getTaskRun: (projectPath, label) => ipcRenderer.invoke('get-task-run', projectPath, label),
  startTask: (projectPath, label) => ipcRenderer.invoke('start-task', projectPath, label),
  stopTask: (projectPath, label) => ipcRenderer.invoke('stop-task', projectPath, label),
  stopAllTasks: (projectPath) => ipcRenderer.invoke('stop-all-tasks', projectPath),
  restartTask: (projectPath, label) => ipcRenderer.invoke('restart-task', projectPath, label),

  browseFolder: () => ipcRenderer.invoke('browse-folder'),
  addProject: (projectPath) => ipcRenderer.invoke('add-project', projectPath),
  removeProject: (projectPath) => ipcRenderer.invoke('remove-project', projectPath),

  // Projects (a piece of work with a folder on disk; see projects.js)
  getProjectTree: (showArchived) => ipcRenderer.invoke('get-project-tree', showArchived),
  createProject: (spec) => ipcRenderer.invoke('create-project', spec),
  updateProject: (id, patch) => ipcRenderer.invoke('update-project', id, patch),
  deleteProject: (id) => ipcRenderer.invoke('delete-project', id),
  attachProjectFolder: (id, spec) => ipcRenderer.invoke('attach-project-folder', id, spec),
  detachProjectFolder: (id, folderPath, opts) => ipcRenderer.invoke('detach-project-folder', id, folderPath, opts),
  setSessionAssignment: (sessionId, projectId, trackId) => ipcRenderer.invoke('set-session-assignment', sessionId, projectId, trackId),
  getProjectsRoot: () => ipcRenderer.invoke('get-projects-root'),
  getProjectGitStatus: (id, opts) => ipcRenderer.invoke('get-project-git-status', id, opts),
  getProjectGitInfo: (id) => ipcRenderer.invoke('get-project-git-info', id),
  getProjectGitDiff: (id, folderPath, filePath) => ipcRenderer.invoke('get-project-git-diff', id, folderPath, filePath),
  getFolderGitStatus: (folderPath) => ipcRenderer.invoke('get-folder-git-status', folderPath),

  // Git Graph tab (read-only)
  getProjectGitGraph: (id, folderPath, opts) => ipcRenderer.invoke('get-project-git-graph', id, folderPath, opts),
  getGitGraphCommitDetail: (id, folderPath, hash) => ipcRenderer.invoke('get-git-graph-commit-detail', id, folderPath, hash),
  getGitGraphCompareDetail: (id, folderPath, fromHash, toHash) => ipcRenderer.invoke('get-git-graph-compare-detail', id, folderPath, fromHash, toHash),
  getGitGraphFileAtRevision: (id, folderPath, rev, filePath) => ipcRenderer.invoke('get-git-graph-file-at-revision', id, folderPath, rev, filePath),
  getGitGraphFileDiffBetween: (id, folderPath, fromRev, toRevOrNull, filePath) => ipcRenderer.invoke('get-git-graph-file-diff-between', id, folderPath, fromRev, toRevOrNull, filePath),
  onGitGraphRepoChanged: (callback) => {
    ipcRenderer.on('git-graph-repo-changed', (_event, folderPath) => callback(folderPath));
  },
  listEnvFiles: (folderPath) => ipcRenderer.invoke('list-env-files', folderPath),
  saveProjectBrief: (id, content) => ipcRenderer.invoke('save-project-brief', id, content),
  createProjectFile: (id, name, content) => ipcRenderer.invoke('create-project-file', id, name, content),
  addProjectFiles: (id, sourcePaths) => ipcRenderer.invoke('add-project-files', id, sourcePaths),
  listRecentProjectFiles: (id) => ipcRenderer.invoke('list-recent-project-files', id),
  getProjectPlan: (id) => ipcRenderer.invoke('get-project-plan', id),
  setPlanItem: (id, kind, line, done) => ipcRenderer.invoke('set-plan-item', id, kind, line, done),
  appendPlanItem: (id, kind, text) => ipcRenderer.invoke('append-plan-item', id, kind, text),
  editPlanItem: (id, kind, line, text) => ipcRenderer.invoke('edit-plan-item', id, kind, line, text),
  adoptPlan: (id, filename, opts) => ipcRenderer.invoke('adopt-plan', id, filename, opts),
  listTemplates: () => ipcRenderer.invoke('list-templates'),
  // Worktrees tab (worktrees.js)
  getProjectWorktrees: (id) => ipcRenderer.invoke('get-project-worktrees', id),
  getWorktreeSettings: (id) => ipcRenderer.invoke('get-worktree-settings', id),
  setWorktreeSettings: (id, patch) => ipcRenderer.invoke('set-worktree-settings', id, patch),
  listWorktreeBranches: (id, repoPath) => ipcRenderer.invoke('list-worktree-branches', id, repoPath),
  suggestWorktreePath: (id, repoPath, ref) => ipcRenderer.invoke('suggest-worktree-path', id, repoPath, ref),
  createWorktree: (id, spec) => ipcRenderer.invoke('worktree-create', id, spec),
  runWorktreePostCreate: (id, worktreePath) => ipcRenderer.invoke('worktree-run-post-create', id, worktreePath),
  removeWorktree: (id, worktreePath, opts) => ipcRenderer.invoke('worktree-remove', id, worktreePath, opts),
  deleteWorktreeBranch: (id, repoPath, branch, opts) => ipcRenderer.invoke('worktree-delete-branch', id, repoPath, branch, opts),
  getMergedWorktrees: (id, repoPath, base) => ipcRenderer.invoke('worktree-merged', id, repoPath, base),
  lockWorktree: (id, worktreePath, reason) => ipcRenderer.invoke('worktree-lock', id, worktreePath, reason),
  unlockWorktree: (id, worktreePath) => ipcRenderer.invoke('worktree-unlock', id, worktreePath),
  moveWorktree: (id, worktreePath, newPath) => ipcRenderer.invoke('worktree-move', id, worktreePath, newPath),
  repairWorktrees: (id, repoPath, paths) => ipcRenderer.invoke('worktree-repair', id, repoPath, paths),
  previewWorktreePrune: (id, repoPath) => ipcRenderer.invoke('worktree-prune-preview', id, repoPath),
  pruneWorktrees: (id, repoPath, opts) => ipcRenderer.invoke('worktree-prune', id, repoPath, opts),
  attachWorktreeToProject: (id, worktreePath) => ipcRenderer.invoke('worktree-attach', id, worktreePath),
  detachWorktreeFromProject: (id, worktreePath) => ipcRenderer.invoke('worktree-detach', id, worktreePath),
  onProjectPlanChanged: (callback) => {
    ipcRenderer.on('project-plan-changed', (_event, projectId) => callback(projectId));
  },
  listSchedules: () => ipcRenderer.invoke('list-schedules'),
  createSchedule: (spec) => ipcRenderer.invoke('create-schedule', spec),
  updateSchedule: (id, patch) => ipcRenderer.invoke('update-schedule', id, patch),
  deleteSchedule: (id) => ipcRenderer.invoke('delete-schedule', id),
  resolveScheduleLaunch: (id) => ipcRenderer.invoke('resolve-schedule-launch', id),
  getScheduleContext: (spec) => ipcRenderer.invoke('get-schedule-context', spec),
  onScheduleDue: (callback) => {
    ipcRenderer.on('schedule-due', (_event, launch) => callback(launch));
  },
  createTrack: (projectId, spec) => ipcRenderer.invoke('create-track', projectId, spec),
  updateTrack: (id, patch) => ipcRenderer.invoke('update-track', id, patch),
  deleteTrack: (id, options) => ipcRenderer.invoke('delete-track', id, options),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  openPath: (target) => ipcRenderer.invoke('open-path', target),
  writeClipboard: (text) => ipcRenderer.invoke('clipboard-write-text', text),

  // Send (fire-and-forget)
  sendInput: (id, data) => ipcRenderer.send('terminal-input', id, data),
  resizeTerminal: (id, cols, rows) => ipcRenderer.send('terminal-resize', id, cols, rows),
  closeTerminal: (id) => ipcRenderer.send('close-terminal', id),
  voiceLog: (level, event, data) => ipcRenderer.send('voice-log', level, event, data),
  // Streamed-to-disk recording — main process owns the file lifecycle.
  // start() returns { ok, recordingId, path }; chunk(...) is fire-and-
  // forget; stop() and cancel() return { ok, ... }. transcribeFile()
  // submits a recorded file to whisper-server and returns { ok, transcript }.
  voiceRecord: {
    start:   () => ipcRenderer.invoke('voice-record-start'),
    chunk:   (id, seq, bytes) => ipcRenderer.invoke('voice-record-chunk', id, seq, bytes),
    stop:    (id) => ipcRenderer.invoke('voice-record-stop', id),
    cancel:  (id) => ipcRenderer.invoke('voice-record-cancel', id),
    transcribeFile: (path, opts) => ipcRenderer.invoke('voice-transcribe-file', path, opts || {}),
  },
  sendTaskInput: (projectPath, label, data) => ipcRenderer.send('task-input', projectPath, label, data),
  resizeTask: (projectPath, label, cols, rows) => ipcRenderer.send('task-resize', projectPath, label, cols, rows),

  // Listeners (main → renderer)
  onTerminalData: (callback) => {
    ipcRenderer.on('terminal-data', (_event, sessionId, data) => callback(sessionId, data));
  },
  onSessionDetected: (callback) => {
    ipcRenderer.on('session-detected', (_event, tempId, realId) => callback(tempId, realId));
  },
  onHarnessesChanged: (callback) => {
    ipcRenderer.on('harnesses-changed', () => callback());
  },
  onProcessExited: (callback) => {
    ipcRenderer.on('process-exited', (_event, sessionId, exitCode, signal, userStopped) =>
      callback(sessionId, exitCode, signal, userStopped));
  },
  onTerminalNotification: (callback) => {
    ipcRenderer.on('terminal-notification', (_event, sessionId, message, kind) => callback(sessionId, message, kind));
  },
  onCliBusyState: (callback) => {
    ipcRenderer.on('cli-busy-state', (_event, sessionId, busy) => callback(sessionId, busy));
  },
  onSessionForked: (callback) => {
    ipcRenderer.on('session-forked', (_event, oldId, newId) => callback(oldId, newId));
  },
  onProjectsChanged: (callback) => {
    ipcRenderer.on('projects-changed', (_e, reason) => callback(reason || 'project'));
  },
  onStatusUpdate: (callback) => {
    ipcRenderer.on('status-update', (_event, text, type) => callback(text, type));
  },
  onTaskOutput: (callback) => {
    ipcRenderer.on('task-output', (_event, projectPath, label, data) => callback(projectPath, label, data));
  },
  onTaskStateChanged: (callback) => {
    ipcRenderer.on('task-state-changed', (_event, run) => callback(run));
  },
  onProjectTasksChanged: (callback) => {
    ipcRenderer.on('project-tasks-changed', (_event, projectPath) => callback(projectPath));
  },

  // File drag-and-drop
  getPathForFile: (file) => webUtils.getPathForFile(file),

  // Platform
  platform: process.platform,

  // App version
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),

  // MCP bridge (main → renderer)
  onMcpOpenDiff: (callback) => {
    ipcRenderer.on('mcp-open-diff', (_event, sessionId, diffId, data) => callback(sessionId, diffId, data));
  },
  onMcpOpenFile: (callback) => {
    ipcRenderer.on('mcp-open-file', (_event, sessionId, data) => callback(sessionId, data));
  },
  onMcpCloseAllDiffs: (callback) => {
    ipcRenderer.on('mcp-close-all-diffs', (_event, sessionId) => callback(sessionId));
  },
  onMcpCloseTab: (callback) => {
    ipcRenderer.on('mcp-close-tab', (_event, sessionId, diffId) => callback(sessionId, diffId));
  },

  // MCP bridge (renderer → main)
  mcpDiffResponse: (sessionId, diffId, action, editedContent) => {
    ipcRenderer.send('mcp-diff-response', sessionId, diffId, action, editedContent);
  },
  readFileForPanel: (filePath) => ipcRenderer.invoke('read-file-for-panel', filePath),
  openFileExternally: (filePath, projectRoot) => ipcRenderer.invoke('open-file-externally', filePath, projectRoot),
  resolveTerminalFiles: (references, context) => ipcRenderer.invoke('resolve-terminal-files', references, context),
  listProjectDirectory: (projectPath, relativePath) => ipcRenderer.invoke('list-project-directory', projectPath, relativePath),
  readProjectFile: (projectPath, relativePath) => ipcRenderer.invoke('read-project-file', projectPath, relativePath),
  manageProjectEntry: (projectPath, relativePath, action, newName) => ipcRenderer.invoke('manage-project-entry', projectPath, relativePath, action, newName),
  saveFileForPanel: (filePath, content) => ipcRenderer.invoke('save-file-for-panel', filePath, content),
  watchFile: (filePath) => ipcRenderer.invoke('watch-file', filePath),
  unwatchFile: (filePath) => ipcRenderer.invoke('unwatch-file', filePath),
  onFileChanged: (callback) => {
    ipcRenderer.on('file-changed', (_event, filePath) => callback(filePath));
  },
});
