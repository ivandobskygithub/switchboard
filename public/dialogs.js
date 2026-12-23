// --- Dialogs & session launch helpers ---
// Depends on globals: launchNewSession, cachedProjects, cachedAllProjects, sessionMap,
// pendingSessions, openSessions, activePtyIds, refreshSidebar, pollActiveSessions (app.js)
// Depends on: ICONS (icons.js)//
// Dialog rule: a click on the backdrop does nothing. These hold typed work, and
// a stray click used to throw it away. Escape and Cancel are the ways out.

// --- New session dialog ---
async function resolveDefaultSessionOptions(project) {
  const effective = await window.api.getEffectiveSettings(project.projectPath);
  // All quick-launch callers share the same option registry as the forms.
  // A harness reads only its own fields; explicit false/null/empty defaults
  // remain intact instead of being mistaken for missing settings.
  const keys = new Set(Object.keys(SessionConfig.FIELDS).flatMap(runtime =>
    SessionConfig.fieldsFor(runtime).map(field => field.key)));
  return Object.fromEntries([...keys].filter(key => SessionConfig.own(effective, key))
    .map(key => [key, effective[key]]));
}

async function forkSession(session, project) {
  const options = await resolveDefaultSessionOptions(project);
  options.forkFrom = session.sessionId;
  // A fork runs on the CLI that wrote the session being forked, not whatever
  // the default is — `codex fork` cannot continue a Claude transcript.
  if (session.runtime) options.runtime = session.runtime;
  launchNewSession(project, options);
}

function showNewSessionPopover(project, anchorEl) {
  // Remove any existing popover
  document.querySelectorAll('.new-session-popover').forEach(el => el.remove());

  // Launch targets (saved profiles) fill in once main answers.
  let profilesData = { profiles: [], defaultProfileId: null };

  const popover = document.createElement('div');
  popover.className = 'new-session-popover';

  function addOption(html, className, onClick) {
    const btn = document.createElement('button');
    btn.className = 'popover-option' + (className ? ' ' + className : '');
    btn.innerHTML = html;
    btn.onclick = onClick;
    popover.appendChild(btn);
    return btn;
  }

  // One pair of rows per CLI, built from what main reports rather than
  // hardcoded, so a CLI added later appears without a change here. Switching
  // one off in settings is what takes it out of the list.
  function render(harnesses) {
    popover.replaceChildren();
    for (const h of harnesses) {
      const icon = harnessIcon(h.id, 16, `popover-option-icon ${h.id}-icon`);
      addOption(`${icon} ${escapeHtml(h.label)}`, 'popover-option-' + h.id, async () => {
        popover.remove();
        const options = await resolveDefaultSessionOptions(project);
        options.runtime = h.id;
        launchNewSession(project, options);
      });
      addOption(`${icon} ${escapeHtml(h.label)} (Configure...)`, 'popover-option-' + h.id, () => {
        popover.remove();
        showNewSessionDialog(project, h.id);
      });
    }
    renderTargets(harnesses);
    addOption(
      ICONS.terminal(16, 'popover-option-icon terminal-icon') + ' Terminal',
      'popover-option-terminal',
      () => { popover.remove(); launchTerminalSession(project); }
    );
    position();
  }

  // One row per saved launch target. A target names its own CLI, so picking
  // "Qwen (Pi)" starts Pi and "DeepSeek (Claude)" starts Claude Code.
  function renderTargets(harnesses) {
    const enabled = new Set(harnesses.map(h => h.id));
    const targets = profilesData.profiles.filter(p => enabled.has(p.harness || 'claude'));
    if (targets.length === 0) return;
    const sep = document.createElement('div');
    sep.className = 'popover-separator';
    sep.textContent = 'Launch targets';
    popover.appendChild(sep);
    for (const profile of targets) {
      const btn = addOption('', 'popover-option-profile', async () => {
        popover.remove();
        const options = await resolveDefaultSessionOptions(project);
        options.runtime = profile.harness || 'claude';
        options.profileId = profile.id;
        launchNewSession(project, options);
      });
      btn.appendChild(profileIconEl(profile));
      btn.appendChild(document.createTextNode(' ' + profile.name));
      appendTag(btn, runtimeLabel(profile.harness || 'claude') + (profile.id === profilesData.defaultProfileId ? ' · default' : ''));
    }
    const end = document.createElement('div');
    end.className = 'popover-separator';
    popover.appendChild(end);
  }

  function position() {
    const rect = anchorEl.getBoundingClientRect();
    const popoverHeight = popover.offsetHeight;
    if (rect.bottom + 4 + popoverHeight > window.innerHeight) {
      popover.style.top = (rect.top - popoverHeight - 4) + 'px';
    } else {
      popover.style.top = (rect.bottom + 4) + 'px';
    }
    popover.style.left = rect.left + 'px';
  }

  document.body.appendChild(popover);
  // Claude alone until main answers, so the popover never renders empty.
  render([{ id: 'claude', label: 'Claude' }]);
  Promise.all([window.api.getHarnesses(), window.api.profiles.list().catch(() => null)])
    .then(([list, profiles]) => {
      if (profiles) profilesData = profiles;
      // Every switched-on CLI is offered. Whether its binary is actually
      // installed is not something the main process can tell — sessions run
      // through a login shell with a different PATH — so launching is what
      // finds out, and the shell's own error lands in the terminal.
      const usable = (list || []).filter(h => h.enabled);
      if (popover.isConnected && usable.length) render(usable);
    })
    .catch(() => {});

  // Close on click outside
  function onClickOutside(e) {
    if (!popover.contains(e.target) && e.target !== anchorEl) {
      popover.remove();
      document.removeEventListener('mousedown', onClickOutside);
    }
  }
  setTimeout(() => document.addEventListener('mousedown', onClickOutside), 0);
}

/** Start or reattach a raw terminal without routing it through a CLI harness. */
async function openRawTerminalSession(session, { show = true } = {}) {
  const { sessionId, projectPath } = session;
  const entry = openSessions.get(sessionId) || createTerminalEntry(session);
  const result = await window.api.openTerminal(sessionId, projectPath, true, {
    type: 'terminal',
    projectId: session.projectId || null,
    trackId: session.trackId || null,
  });
  if (!result.ok) {
    entry.terminal.write(`\r\nError: ${result.error}\r\n`);
    entry.closed = true;
    return result;
  }
  entry.closed = false;
  persistTerminalSession(session);
  if (show) showSession(sessionId);
  return result;
}

async function launchTerminalSession(project) {
  const session = {
    sessionId: crypto.randomUUID(),
    summary: 'Terminal',
    firstPrompt: '',
    projectPath: project.projectPath,
    name: null,
    starred: 0,
    archived: 0,
    messageCount: 0,
    modified: new Date().toISOString(),
    created: new Date().toISOString(),
    type: 'terminal',
  };
  // Started from a project or one of its tracks: the terminal belongs there,
  // so it shows in the project's list and not only in its own window.
  if (project.projectId) {
    session.projectId = project.projectId;
    session.trackId = project.trackId || null;
  }

  // Track as pending
  const { sessionId, projectPath } = session;
  const folder = encodeProjectPath(projectPath);
  pendingSessions.set(sessionId, { session, projectPath, folder });

  // Inject into cached project data
  sessionMap.set(sessionId, session);
  for (const projList of [cachedProjects, cachedAllProjects]) {
    let proj = projList.find(p => p.projectPath === projectPath);
    if (!proj) {
      proj = { folder, projectPath, sessions: [] };
      projList.unshift(proj);
    }
    proj.sessions.unshift(session);
  }
  if (typeof injectPendingIntoTree === 'function') injectPendingIntoTree(session);
  refreshSidebar();

  await openRawTerminalSession(session);
  pollActiveSessions();
}

// The CLIs switched on in settings. Menus are built without waiting, so the
// list is kept here and refreshed when it can have changed.
let enabledClis = [{ id: 'claude', label: 'Claude' }];
async function refreshClis() {
  try {
    const list = (await window.api.getHarnesses()).filter(h => h.enabled);
    if (list.length) enabledClis = list;
  } catch {}
}
refreshClis();

/** Menu rows, one per CLI: fn(cliId). */
function cliMenuItems(fn, { suffix = '', muted = false } = {}) {
  return enabledClis.map(h => ({
    label: h.label + suffix, muted, icon: muted ? undefined : harnessIcon(h.id, 14, `${h.id}-icon`), onClick: () => fn(h.id),
  }));
}

/** A submenu row with the launch targets: fn(options) gets profileId and runtime. */
function targetMenuItems(fn) {
  const on = new Set(enabledClis.map(h => h.id));
  const list = Object.values(window._profilesById || {}).filter(p => on.has(p.harness || 'claude'));
  if (!list.length) return [];
  return [{ label: 'On a launch target', icon: harnessIcon('claude', 14, ''), submenu: list.map(p => ({
    label: p.name, hint: runtimeLabel(p.harness || 'claude'), icon: profileIconEl(p).innerHTML,
    onClick: () => fn({ profileId: p.id, runtime: p.harness || 'claude' }),
  })) }];
}

/** Carry a session's work over to a target on any CLI. */
async function continueSessionOn(session, profile) {
  const note = await showHandoffDialog(session, profile);
  if (note === null) return;
  const result = await window.api.handoffSession(session.sessionId, { profileId: profile.id, note });
  if (!result?.ok) { alert(result?.error || 'The handoff failed.'); return; }
  const project = { projectPath: result.projectPath, projectId: session.projectId || undefined, trackId: session.trackId || undefined };
  launchNewSession(project, { ...await resolveDefaultSessionOptions(project), ...result.options });
}

/** Ask what the next agent should do. Resolves to the text, or null. */
function showHandoffDialog(session, profile) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'new-session-overlay';
    overlay.innerHTML = `<div class="new-session-dialog handoff-dialog" role="dialog" aria-modal="true">
      <h3>Continue on ${escapeHtml(profile.name)}</h3>
      <div class="settings-description">A new ${escapeHtml(runtimeLabel(profile.harness || 'claude'))} session starts with a brief of this one: the request, the files changed and the latest messages. This session stays as it is.</div>
      <textarea class="settings-input handoff-note" rows="4" placeholder="What should it do next? (optional)" aria-label="What to do next"></textarea>
      <div class="new-session-actions">
        <button type="button" class="new-session-cancel-btn">Cancel</button>
        <button type="button" class="new-session-start-btn">Continue</button>
      </div></div>`;
    document.body.appendChild(overlay);
    const input = overlay.querySelector('.handoff-note');
    const close = (value) => { overlay.remove(); document.removeEventListener('keydown', onKey); resolve(value); };
    function onKey(e) {
      if (e.key === 'Escape') close(null);
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) close(input.value.trim());
    }
    document.addEventListener('keydown', onKey);
    overlay.querySelector('.new-session-cancel-btn').onclick = () => close(null);
    overlay.querySelector('.new-session-start-btn').onclick = () => close(input.value.trim());
    input.focus();
  });
}

function runtimeLabel(runtime) {
  return { claude: 'Claude', codex: 'Codex', pi: 'Pi' }[runtime] || runtime;
}

/** The CLI's own mark, used wherever a session or launch entry names its CLI. */
function harnessIcon(runtime, size, className) {
  const icon = ICONS[runtime === 'codex' || runtime === 'pi' ? runtime : 'claude'];
  return icon(size, className);
}

function profileIconEl(profile) {
  const wrap = document.createElement('span');
  wrap.className = 'popover-option-icon';
  wrap.style.display = 'inline-flex';
  if (profile.icon && typeof window.renderProfileIcon === 'function') {
    wrap.appendChild(window.renderProfileIcon(profile.icon, 16));
  } else {
    wrap.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4 21v-2a4 4 0 014-4h8a4 4 0 014 4v2"/></svg>';
  }
  return wrap;
}

function appendTag(el, text) {
  const tag = document.createElement('span');
  tag.className = 'popover-default-tag';
  tag.textContent = text;
  el.append(' ', tag);
}

async function showNewSessionDialog(project, runtime = 'claude') {
  const effective = await window.api.getEffectiveSettings(project.projectPath);
  const overlay = document.createElement('div');
  overlay.className = 'new-session-overlay';
  const dialog = document.createElement('div');
  dialog.className = 'new-session-dialog';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.innerHTML = `
    <h3>New ${escapeHtml(runtimeLabel(runtime))} Session — ${escapeHtml(shortProjectPath(project.projectPath))}</h3>
    <div class="session-config-fields"></div>
    <div class="session-config-error" role="alert" hidden></div>
    <div class="new-session-actions">
      <button type="button" class="new-session-cancel-btn">Cancel</button>
      <button type="button" class="new-session-start-btn">Start</button>
    </div>`;
  const form = SessionConfigForm.mount(dialog.querySelector('.session-config-fields'), { runtime, defaults: effective });
  overlay.appendChild(dialog);
  document.body.appendChild(overlay);
  function close() { overlay.remove(); document.removeEventListener('keydown', onKey); }
  function start() {
    let options;
    try { options = form.getOptions(); } catch (err) {
      const error = dialog.querySelector('.session-config-error');
      error.textContent = err.message; error.hidden = false;
      return;
    }
    close();
    launchNewSession(project, { ...options, runtime });
  }
  dialog.querySelector('.new-session-cancel-btn').onclick = close;
  dialog.querySelector('.new-session-start-btn').onclick = start;
  function onKey(e) {
    if (e.key === 'Escape') close();
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) start();
  }
  document.addEventListener('keydown', onKey);
}

// Quick-resume popover: anchored to the launch-config (rocket) button on
// each session row. Lists "Resume" (default — uses last-recorded profile
// if any, otherwise global default), then one entry per saved profile,
// then "More options…" which opens the full resume dialog. The current
// recorded profile gets a check/highlight so you can see at a glance
// which backend you're already on.
async function showResumeProfilePopover(session, anchorEl) {
  document.querySelectorAll('.new-session-popover').forEach(el => el.remove());

  let profilesData = { profiles: [], defaultProfileId: null };
  let lastProfileId = null;
  try { profilesData = await window.api.profiles.list(); } catch {}
  try {
    const map = await window.api.sessionProfiles.getAll();
    lastProfileId = map[session.sessionId] || null;
  } catch {}

  const popover = document.createElement('div');
  popover.className = 'new-session-popover';

  // Top entry: plain resume — keeps last-used profile (the fix in PR #8).
  const plainBtn = document.createElement('button');
  plainBtn.className = 'popover-option';
  plainBtn.innerHTML = '<svg class="popover-option-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="5 3 19 12 5 21 5 3"/></svg>';
  plainBtn.appendChild(document.createTextNode(' Resume'));
  if (lastProfileId) {
    const profile = profilesData.profiles.find(p => p.id === lastProfileId);
    if (profile) {
      const tag = document.createElement('span');
      tag.className = 'popover-default-tag';
      tag.textContent = 'on ' + profile.name;
      plainBtn.appendChild(document.createTextNode(' '));
      plainBtn.appendChild(tag);
    }
  }
  plainBtn.onclick = () => { popover.remove(); openSession(session); };
  popover.appendChild(plainBtn);

  // Per-profile resume entries. Only targets on the CLI that wrote this
  // transcript can resume it; changing CLI is a handoff, not a resume.
  const sessionRuntime = session.runtime || 'claude';
  const allTargets = profilesData.profiles;
  profilesData.profiles = allTargets.filter(p => (p.harness || 'claude') === sessionRuntime);
  if (profilesData.profiles.length > 0) {
    const sep = document.createElement('div');
    sep.className = 'popover-separator';
    sep.textContent = 'Resume on…';
    popover.appendChild(sep);

    for (const profile of profilesData.profiles) {
      const isCurrent = profile.id === lastProfileId;
      const profBtn = document.createElement('button');
      profBtn.className = 'popover-option popover-option-profile' + (isCurrent ? ' is-current' : '');
      profBtn.appendChild(profileIconEl(profile));
      profBtn.appendChild(document.createTextNode(' ' + profile.name));
      if (isCurrent) {
        const tag = document.createElement('span');
        tag.className = 'popover-default-tag';
        tag.textContent = 'current';
        profBtn.appendChild(document.createTextNode(' '));
        profBtn.appendChild(tag);
      }
      profBtn.onclick = () => {
        popover.remove();
        openSession(session, { profileId: profile.id });
      };
      popover.appendChild(profBtn);
    }

    // Pass-through entry — explicitly clears any recorded profile.
    const noneBtn = document.createElement('button');
    noneBtn.className = 'popover-option popover-option-profile';
    noneBtn.innerHTML = '<svg class="popover-option-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><line x1="5" y1="5" x2="19" y2="19"/></svg>';
    noneBtn.appendChild(document.createTextNode(' No profile (pass-through)'));
    noneBtn.onclick = () => {
      popover.remove();
      openSession(session, { profileId: 'none' });
    };
    popover.appendChild(noneBtn);
  }

  // Any target, whichever CLI it runs on: a new session that takes over.
  const others = allTargets.filter(p => p.id !== lastProfileId);
  if (others.length) {
    const sep = document.createElement('div');
    sep.className = 'popover-separator';
    sep.textContent = 'Hand over to…';
    popover.appendChild(sep);
    for (const profile of others) {
      const btn = document.createElement('button');
      btn.className = 'popover-option popover-option-profile popover-option-handoff';
      btn.appendChild(profileIconEl(profile));
      btn.appendChild(document.createTextNode(' ' + profile.name));
      appendTag(btn, runtimeLabel(profile.harness || 'claude'));
      btn.onclick = () => { popover.remove(); continueSessionOn(session, profile); };
      popover.appendChild(btn);
    }
  }

  // Bottom entry: full dialog for permission-mode, addDirs etc.
  const sep2 = document.createElement('div');
  sep2.className = 'popover-separator';
  popover.appendChild(sep2);
  const moreBtn = document.createElement('button');
  moreBtn.className = 'popover-option popover-option-manage';
  moreBtn.innerHTML = '<svg class="popover-option-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="5" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/></svg> More options…';
  moreBtn.onclick = () => { popover.remove(); showResumeSessionDialog(session); };
  popover.appendChild(moreBtn);

  document.body.appendChild(popover);
  const rect = anchorEl.getBoundingClientRect();
  const popoverHeight = popover.offsetHeight;
  if (rect.bottom + 4 + popoverHeight > window.innerHeight) {
    popover.style.top = (rect.top - popoverHeight - 4) + 'px';
  } else {
    popover.style.top = (rect.bottom + 4) + 'px';
  }
  // Anchor right-edge so it doesn't run off the screen (action buttons sit
  // on the right side of session rows).
  const popoverWidth = popover.offsetWidth;
  let left = rect.right - popoverWidth;
  if (left < 8) left = 8;
  popover.style.left = left + 'px';

  function onClickOutside(e) {
    if (!popover.contains(e.target) && e.target !== anchorEl) {
      popover.remove();
      document.removeEventListener('mousedown', onClickOutside);
    }
  }
  setTimeout(() => document.addEventListener('mousedown', onClickOutside), 0);
}

async function showResumeSessionDialog(session) {
  const effective = await window.api.getEffectiveSettings(session.projectPath);
  // Same form as New Session, for the CLI that wrote this session, so a codex
  // session shows and passes codex settings rather than Claude's.
  const runtime = session.runtime || 'claude';
  const sessionName = session.name || session.aiTitle || session.summary || session.sessionId.slice(0, 8);
  const overlay = document.createElement('div');
  overlay.className = 'new-session-overlay';
  const dialog = document.createElement('div');
  dialog.className = 'new-session-dialog';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.innerHTML = `
    <h3>Resume ${escapeHtml(runtimeLabel(runtime))} Session — ${escapeHtml(sessionName)}</h3>
    <div class="session-config-fields"></div>
    <div class="session-config-error" role="alert" hidden></div>
    <div class="new-session-actions">
      <button type="button" class="new-session-cancel-btn">Cancel</button>
      <button type="button" class="new-session-start-btn">Resume</button>
    </div>`;
  const form = SessionConfigForm.mount(dialog.querySelector('.session-config-fields'), { runtime, defaults: effective, resume: true });
  overlay.appendChild(dialog);
  document.body.appendChild(overlay);
  function close() { overlay.remove(); document.removeEventListener('keydown', onKey); }
  function resume() {
    let options;
    try { options = form.getOptions(); } catch (err) {
      const error = dialog.querySelector('.session-config-error');
      error.textContent = err.message; error.hidden = false;
      return;
    }
    close();
    openSession(session, options);
  }
  dialog.querySelector('.new-session-cancel-btn').onclick = close;
  dialog.querySelector('.new-session-start-btn').onclick = resume;
  function onKey(e) {
    if (e.key === 'Escape') close();
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || !e.target.matches('input, textarea, select'))) resume();
  }
  document.addEventListener('keydown', onKey);
}

// Settings viewer is in settings-panel.js (openSettingsViewer / closeSettingsViewer)
// Global settings button & add project button bindings are in app.js (need DOM refs)

function showAddProjectDialog() {
  const overlay = document.createElement('div');
  overlay.className = 'add-project-overlay';

  const dialog = document.createElement('div');
  dialog.className = 'add-project-dialog';

  dialog.innerHTML = `
    <h3>Add Folder</h3>
    <div class="add-project-hint">Select a folder. Its sessions appear in the Sessions tab. To start a session in a folder that is already listed, use the + on its header.</div>
    <div class="folder-input-row">
      <input type="text" id="add-project-path" placeholder="/path/to/folder" autocomplete="off" spellcheck="false">
      <button class="add-project-browse-btn">Browse</button>
    </div>
    <div class="add-project-error" id="add-project-error"></div>
    <div class="add-project-actions">
      <button class="add-project-cancel-btn">Cancel</button>
      <button class="add-project-add-btn">Add</button>
    </div>
  `;

  overlay.appendChild(dialog);
  document.body.appendChild(overlay);

  const pathInput = dialog.querySelector('#add-project-path');
  const errorEl = dialog.querySelector('#add-project-error');
  pathInput.focus();

  function close() {
    overlay.remove();
    document.removeEventListener('keydown', onKey);
  }

  async function addProject() {
    const projectPath = pathInput.value.trim();
    if (!projectPath) {
      errorEl.textContent = 'Please enter a folder path.';
      errorEl.style.display = 'block';
      return;
    }
    errorEl.style.display = 'none';
    const result = await window.api.addProject(projectPath);
    if (result.error) {
      errorEl.textContent = result.error;
      errorEl.style.display = 'block';
      return;
    }
    close();

    await loadProjects();
  }

  dialog.querySelector('.add-project-browse-btn').onclick = async () => {
    const folder = await window.api.browseFolder();
    if (folder) pathInput.value = folder;
  };

  dialog.querySelector('.add-project-cancel-btn').onclick = close;
  dialog.querySelector('.add-project-add-btn').onclick = addProject;

  function onKey(e) {
    if (e.key === 'Escape') close();
    if (e.key === 'Enter') addProject();
  }
  document.addEventListener('keydown', onKey);
}
