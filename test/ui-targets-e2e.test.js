// The real app, a real shell and a stand-in `pi`: launch targets, the session
// store, busy state, schedules' settings form and handing a session over.
//
// With SB_LIVE_PI=1 the real pi runs instead, on the first model of the
// machine's own models.json (a local server costs nothing).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startApp, waitUntil, skipReason } = require('./helpers/electron-app');

const LIVE = process.env.SB_LIVE_PI === '1';
const WAIT = LIVE ? 60_000 : 15_000;
const slash = (p) => p.replace(/\\/g, '/');

// Writes a transcript the way pi does and reports busy, then idle, by title.
const FAKE_PI = `
const fs=require('fs'),path=require('path');const a=process.argv.slice(2);const get=f=>a[a.indexOf(f)+1];
const id=get('--session-id'),cwd=process.cwd(),prompt=a.at(-1);
const dir=path.join(process.env.PI_CODING_AGENT_DIR,'sessions','--'+cwd.replace(/^[/\\\\]/,'').replace(/[/\\\\:]/g,'-')+'--');
fs.mkdirSync(dir,{recursive:true});const now=()=>new Date().toISOString();
const file=path.join(dir,now().replace(/[:.]/g,'-')+'_'+id+'.jsonl');
const w=o=>fs.appendFileSync(file,JSON.stringify(o)+'\\n');const title=t=>process.stdout.write('\\x1b]0;'+t+'\\x07');
fs.appendFileSync(path.join(process.env.PI_CODING_AGENT_DIR,'argv.jsonl'),JSON.stringify(a)+'\\n');
title('\\u2733 pi');w({type:'session',version:3,id,timestamp:now(),cwd});
setTimeout(()=>{title('\\u280b pi');w({type:'message',timestamp:now(),message:{role:'user',content:prompt}});},300);
setTimeout(()=>{w({type:'message',timestamp:now(),message:{role:'assistant',content:[{type:'text',text:'PONG'}],usage:{input:7,output:3}}});title('\\u2733 pi');console.log('PONG');},1800);
setTimeout(()=>{},1e8);`;

function sandbox() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-tgt-')));
  const project = path.join(home, 'work');
  const agentDir = path.join(home, '.pi', 'agent');
  const claudeDir = path.join(home, '.claude', 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'));
  for (const d of ['AppData/Roaming', 'AppData/Local', 'bin', 'work']) fs.mkdirSync(path.join(home, d), { recursive: true });
  for (const d of [agentDir, claudeDir]) fs.mkdirSync(d, { recursive: true });
  const id = 'aaaaaaaa-1111-2222-3333-444444444444';
  fs.writeFileSync(path.join(claudeDir, `${id}.jsonl`), [
    { type: 'user', cwd: project, sessionId: id, message: { role: 'user', content: 'Original request here' }, uuid: 'u1', timestamp: new Date().toISOString() },
    { type: 'assistant', cwd: project, sessionId: id, message: { role: 'assistant', content: [{ type: 'text', text: 'Halfway there' }] }, uuid: 'a1', timestamp: new Date().toISOString() },
  ].map(l => JSON.stringify(l) + '\n').join(''));
  // A set-up Claude Code that trusts the project, as on a real machine. Its
  // worktrees are not listed: they have to be covered by the project.
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark', projects: { [slash(project)]: { hasTrustDialogAccepted: true } } }));
  let model = 'local/qwen';
  const env = { PI_CODING_AGENT_DIR: agentDir };
  if (LIVE) {
    const config = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.pi', 'agent', 'models.json'), 'utf8'));
    fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify(config));
    const [provider, cfg] = Object.entries(config.providers)[0];
    model = `${provider}/${cfg.models[0].id}`;
  } else {
    fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({ providers: { local: { baseUrl: 'http://127.0.0.1:9/v1', models: [{ id: 'qwen' }] } } }));
    fs.writeFileSync(path.join(home, 'bin', 'fake.js'), FAKE_PI);
    fs.writeFileSync(path.join(home, 'bin', 'pi'), `#!/bin/sh\nexec '${slash(process.execPath)}' '${slash(path.join(home, 'bin', 'fake.js'))}' "$@"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(home, 'bin', 'pi.cmd'), `@"${process.execPath}" "${path.join(home, 'bin', 'fake.js')}" %*\r\n`);
    const key = Object.keys(process.env).find(k => k.toUpperCase() === 'PATH');
    env[key] = path.join(home, 'bin') + path.delimiter + process.env[key];
    // The login profile puts ~/bin first, and HOME is the sandbox.
  }
  return { home, project, agentDir, claudeId: id, env, model };
}

test('targets, store and handover work in the real app', { timeout: 170_000, skip: skipReason }, async () => {
  const { home, project, agentDir, claudeId, env, model } = sandbox();
  let app = await startApp(home, env);
  let { cdp } = app;
  const js = (v) => JSON.stringify(v);
  const shots = path.join(__dirname, 'artifacts');
  try {
    // The profile manager offers Pi's own local model, under both CLIs.
    await cdp.eval(`showProfilesManager()`);
    const presets = await waitUntil(() => cdp.eval(`[...document.querySelectorAll('.profile-preset-row .profile-row-name')].map(e => e.textContent)`), { label: 'templates' });
    assert.ok(presets.some(n => / \(Pi\)$/.test(n)) && presets.some(n => / \(Claude Code\)$/.test(n)), presets.join());
    await app.screenshot(path.join(shots, 'launch-targets.png'));

    // Create one from its template through the editor.
    await cdp.eval(`[...document.querySelectorAll('.profile-preset-row')].find(r => / \\(Pi\\)$/.test(r.querySelector('.profile-row-name').textContent) && !/DeepSeek/.test(r.textContent)).querySelector('.profile-preset-use').click()`);
    await waitUntil(() => cdp.eval(`document.querySelector('.profile-harness')?.value === 'pi'`), { label: 'editor' });
    await cdp.eval(`document.querySelector('.profile-thinking').value = 'off'`);
    await app.screenshot(path.join(shots, 'launch-target-editor.png'));
    await cdp.eval(`document.querySelector('.new-session-start-btn').click()`);
    const target = await waitUntil(() => cdp.eval(`window.api.profiles.list().then(d => d.profiles[0])`), { label: 'saved target' });
    assert.deepEqual([target.harness, target.model, target.thinking], ['pi', model, 'off']);
    await waitUntil(() => cdp.eval(`!!document.querySelector('.profile-row')`), { label: 'list' });
    await cdp.eval(`document.querySelectorAll('.new-session-overlay').forEach(e => e.remove())`);

    // Launch on it. The prompt starts like a path, which Git Bash rewrites.
    await cdp.eval(`window._busy = []; window.api.onCliBusyState?.((id, busy) => window._busy.push([id, busy])); 1`);
    await cdp.eval(`launchNewSession({ projectPath: ${js(project)} }, { profileId: ${js(target.id)}, runtime: 'pi', initialPrompt: '/ping: reply with exactly PONG' }).then(() => 1)`);
    const row = await waitUntil(() => cdp.eval(`window.api.store.list({ projectPath: ${js(project)} }).then(l => l[0])`), { label: 'store row' });
    assert.deepEqual([row.harness, row.state, row.targetId, row.links.length], ['pi', 'running', target.id, 1]);
    const piId = row.links[0].nativeId;
    if (!LIVE) {
      const argv = await waitUntil(() => JSON.parse(fs.readFileSync(path.join(agentDir, 'argv.jsonl'), 'utf8').split('\n')[0]), { label: 'pi started' });
      assert.equal(argv.at(-1), '/ping: reply with exactly PONG');
      assert.equal(argv[argv.indexOf('--model') + 1], model);
      assert.ok(argv.includes('--extension') && argv.includes('--prompt-template'));
    }
    // Its transcript is indexed as a Pi session, and busy went on and off.
    await waitUntil(() => cdp.eval(`(() => { const s = sessionMap.get(${js(piId)}); return s && s.runtime === 'pi' && s.messageCount >= 2; })()`), { label: 'indexed transcript', timeoutMs: WAIT });
    await waitUntil(() => cdp.eval(`window._busy.some(b => b[1] === true) && window._busy.at(-1)[1] === false`), { label: 'busy, then idle', timeoutMs: WAIT });
    await app.screenshot(path.join(shots, 'pi-session.png'));

    // Stopping it closes the record and counts its tokens.
    await cdp.eval(`window.api.stopSession(${js(piId)})`);
    const ended = await waitUntil(() => cdp.eval(`window.api.store.get(${js(piId)}).then(s => s.state !== 'running' && s)`), { label: 'ended' });
    assert.equal(ended.state, 'stopped');
    assert.ok(ended.outputTokens > 0);

    // A schedule can use the target: the shared form offers it for Pi only.
    const choices = await cdp.eval(`(() => { const d = document.createElement('div'); document.body.append(d);
      const names = r => { SessionConfigForm.mount(d, { runtime: r }); return [...d.querySelector('[data-config-field="profileId"] select').options].map(o => o.value); };
      const out = { pi: names('pi'), claude: names('claude') }; d.remove(); return out; })()`);
    assert.ok(choices.pi.includes(target.id) && !choices.claude.includes(target.id));

    // A daily task on Pi, fired the way the ticker fires it.
    const schedule = await cdp.eval(`window.api.createSchedule({ name: 'Daily', every: 'day', atHour: 9, atMinute: 0, cwd: ${js(project)}, cli: 'pi', prompt: 'Reply with exactly DAILY', sessionConfig: { pi: { profileId: ${js(target.id)} } } })`);
    assert.ok(!schedule?.error, schedule?.error);
    await cdp.eval(`window.api.listSchedules().then(l => runScheduleNow(l[0])).then(() => 1)`);
    const daily = await waitUntil(() => cdp.eval(`window.api.store.list({ kind: 'schedule' }).then(l => l[0])`), { label: 'scheduled run' });
    assert.deepEqual([daily.harness, daily.targetId, !!daily.scheduleId], ['pi', target.id, true]);
    await cdp.eval(`window.api.stopSession(${js(daily.links[0].nativeId)})`);

    // The sb command the app installed for its agents, through its own runtime.
    const shim = path.join(home, '.switchboard', 'bin', process.platform === 'win32' ? 'sb.cmd' : 'sb');
    const { status, stdout, stderr } = require('child_process').spawnSync(`"${shim}" targets --json`, { shell: true, encoding: 'utf8', env: {
      ...process.env, ...env, USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: path.join(home, '.config'), SWITCHBOARD_PROFILES: '', SWITCHBOARD_DATA_DIR: '' } });
    assert.equal(status, 0, stderr);
    assert.deepEqual(JSON.parse(stdout).map(t => [t.id, t.local]), [[target.id, true]]);

    // Hand the Claude session over to Pi through the UI.
    await cdp.eval(`continueSessionOn({ sessionId: ${js(claudeId)}, projectPath: ${js(project)} }, ${js(target)}); 1`);
    await waitUntil(() => cdp.eval(`!!document.querySelector('.handoff-note')`), { label: 'handover dialog' });
    await cdp.eval(`document.querySelector('.handoff-note').value = 'Finish it'; document.querySelector('.handoff-dialog .new-session-start-btn').click()`);
    const handed = await waitUntil(() => cdp.eval(`window.api.store.get(${js(claudeId)})`), { label: 'handover recorded' });
    assert.deepEqual(handed.links.map(l => l.harness), ['claude', 'pi']);
    const briefs = path.join(home, '.switchboard', 'handoffs');
    const brief = fs.readFileSync(path.join(briefs, fs.readdirSync(briefs)[0]), 'utf8');
    for (const part of ['Original request here', 'Halfway there', 'Finish it']) assert.ok(brief.includes(part), part);
    await cdp.eval(`window.api.stopSession(${js(handed.links[1].nativeId)})`);

    // The team dialog names each target's CLI.
    await cdp.eval(`showNewRunDialog()`);
    await waitUntil(() => cdp.eval(`[...document.querySelectorAll('.orch-new-run-modal option')].some(o => / · Pi$/.test(o.textContent))`), { label: 'team dialog' });
    await app.screenshot(path.join(shots, 'team-dialog.png'));
    await cdp.eval(`document.querySelectorAll('.orch-modal-overlay, .orch-new-run-modal').forEach(e => e.remove())`);

    // Real workers on the same model, one under Pi and one under Claude Code:
    // each gets a worktree and /sb-work, implements its task, commits and asks
    // for review. Nobody answers a prompt here, so a worker that asks fails this.
    if (LIVE) {
      const { execFileSync } = require('child_process');
      const proto = require('../orch-protocol');
      const git = (...args) => execFileSync('git', args, { cwd: project, windowsHide: true, encoding: 'utf8' });
      git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@example.com'); git('config', 'user.name', 't');
      fs.writeFileSync(path.join(project, 'README.md'), 'demo\n');
      git('add', '.'); git('commit', '-qm', 'init');
      const claude = await cdp.eval(`window.api.getPiModels().then(r => window.api.profiles.save((({ key, summary, ...p }) => ({ ...p, id: 'live-claude' }))(window.piTargetPresets(r).find(p => p.harness === 'claude')))).then(() => window.api.profiles.list()).then(d => d.profiles.find(p => p.harness === 'claude'))`);
      const roles = (id) => Object.fromEntries(['master', 'worker', 'reviewer'].map(r => [r, { profileId: id }]));
      const runs = [['pi', target.id, 'sum'], ['claude', claude.id, 'mul']].map(([cli, id, fn]) => {
        const { run } = proto.createRun(project, { title: `live ${cli}`, roles: roles(id), policy: { autoSpawnReviewers: false } });
        proto.writeTask(project, run.id, { id: 'T-1', title: `Add ${fn}.js`, status: 'ready', kind: 'leaf', spec: 'tasks/T-1.spec.md', acceptance: [`node -e "require('./${fn}').${fn}(2, 3)" exits 0`] });
        fs.writeFileSync(path.join(project, '.switchboard', 'runs', run.id, 'tasks', 'T-1.spec.md'), `# Add ${fn}.js\n\nCreate ${fn}.js in the worktree root exporting ${fn}(a, b): module.exports = { ${fn} };\nNo other files are needed. Run the acceptance command before you commit.\n`);
        proto.writeRun(project, { ...proto.readRun(project, run.id), status: 'active' });
        return { cli, id: run.id, fn };
      });
      await cdp.eval(`window._screens = {}; window.api.onTerminalData((id, d) => { window._screens[id] = ((window._screens[id] || '') + d).slice(-20000); }); 1`);
      await cdp.eval(`window.api.orchestration.watchProjects([${js(project)}])`);
      for (const { cli, id, fn } of runs) {
        const task = await waitUntil(() => { const t = proto.readTask(project, id, 'T-1'); return t.status === 'needs_review' && t; }, { label: `worker on ${cli} to ask for review`, timeoutMs: 75_000 }).catch(async (err) => {
          // What its terminal shows is usually the question it is waiting on.
          const screen = await cdp.eval(`window._screens[${js(proto.readTask(project, id, 'T-1').sessionIds?.at(-1) || '')}] || ''`);
          err.message += `\n--- terminal ---\n${screen.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, ' ').replace(/\s*\n\s*/g, '\n').slice(-3000)}`;
          throw err;
        });
        assert.match(git('show', `${task.branch}:${fn}.js`), /module\.exports/);
      }
      const workers = await cdp.eval(`window.api.store.list({ kind: 'team' })`);
      assert.deepEqual(workers.map(w => [w.role, w.harness]).sort(), [['worker', 'claude'], ['worker', 'pi']]);
    }
    // Open at the time of a crash: back after the next start. The sessions
    // stopped above and the scheduled one are not.
    await cdp.eval(`launchNewSession({ projectPath: ${js(project)} }, { profileId: ${js(target.id)}, runtime: 'pi', initialPrompt: 'Reply with exactly BACK' }).then(() => 1)`);
    const openId = await waitUntil(() => cdp.eval(`activeSessionId && [...activePtyIds].includes(activeSessionId) && sessionMap.get(activeSessionId)?.messageCount >= 2 && activeSessionId`), { label: 'session to reopen', timeoutMs: WAIT });
    await cdp.eval(`setActiveSession(null)`);
    await app.stop();
    app = await startApp(home, env);
    ({ cdp } = app);
    const back = await waitUntil(() => cdp.eval(`window.api.getActiveSessions().then(l => l.length && l)`), { label: 'reopened session', timeoutMs: WAIT });
    assert.deepEqual(back, [openId]);
    assert.equal(await cdp.eval(`openSessions.has(${js(openId)})`), true);
  } catch (err) {
    let log = '';
    try { log = fs.readFileSync(path.join(home, 'AppData', 'Roaming', 'switchboard', 'logs', 'main.log'), 'utf8').slice(-2500); } catch {}
    try { await app.screenshot(path.join(shots, 'failure.png')); } catch {}
    err.message += `\n--- log ---\n${log || app.stdout.slice(-2500)}\n${app.stderr.slice(-800)}`;
    throw err;
  } finally {
    await app.stop();
  }
});
