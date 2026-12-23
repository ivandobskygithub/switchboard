// Start the real app against a sandboxed home and drive it over the DevTools
// protocol. Shared by the UI end-to-end tests.

const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const APP_DIR = path.join(__dirname, '..', '..');

let WebSocket = null;
let electronPath = null;
try {
  WebSocket = require('ws');
  electronPath = require('electron'); // returns the binary path under plain node
} catch {}

/** Why the UI tests cannot run here, or false. */
const skipReason = process.env.SB_SKIP_UI_E2E === '1' || !electronPath || !WebSocket ? 'electron/ws unavailable or SB_SKIP_UI_E2E=1' : false;

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method} ${String(params.expression || '').slice(0, 160)}`));
        }
      }, 15_000);
    });
  }
  // Evaluate an expression in the page; returns the JSON value.
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error('page eval failed: ' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text));
    }
    return res.result?.value;
  }
}

function httpGetJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

async function waitUntil(fn, { timeoutMs = 30_000, label = 'condition', intervalMs = 250 } = {}) {
  const start = Date.now();
  let lastErr;
  while (Date.now() - start < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) { lastErr = err; }
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`timeout waiting for ${label}${lastErr ? ` (last error: ${lastErr.message})` : ''}`);
}

/** Boot the app; resolves once projects are discovered. */
async function startApp(home, extraEnv = {}) {
  const env = {
    ...process.env, USERPROFILE: home, HOME: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    SB_UI_E2E: '1', ...extraEnv,
  };
  // Settings of the session that runs the tests must not reach the sandbox.
  for (const key of ['SWITCHBOARD_DATA_DIR', 'SWITCHBOARD_PROFILES', 'PI_CODING_AGENT_SESSION_DIR', ...(extraEnv.PI_CODING_AGENT_DIR ? [] : ['PI_CODING_AGENT_DIR'])]) delete env[key];
  const child = spawn(electronPath, [APP_DIR, '--remote-debugging-port=0'], { cwd: APP_DIR, env, windowsHide: true });
  const app = { child, stderr: '', stdout: '', cdp: null };
  child.stderr.on('data', (d) => { app.stderr += d; });
  child.stdout.on('data', (d) => { app.stdout += d; });
  app.stop = async () => {
    try { app.cdp?.ws.close(); } catch {}
    try { child.kill(); } catch {}
    await new Promise(r => setTimeout(r, 500)); // temp cleanup must not race its exit
  };
  try {
    const port = await waitUntil(() => {
      const m = app.stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      return m ? Number(m[1]) : null;
    }, { label: 'remote debugging port', timeoutMs: 40_000 });
    const target = await waitUntil(async () => {
      const targets = await httpGetJson(`http://127.0.0.1:${port}/json/list`);
      return targets.find(t => t.type === 'page' && /index\.html/.test(t.url));
    }, { label: 'page target' });
    const ws = new WebSocket(target.webSocketDebuggerUrl, { maxPayload: 64 * 1024 * 1024 });
    await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
    app.cdp = new Cdp(ws);
    await app.cdp.send('Runtime.enable');
    await app.cdp.send('Page.enable');
    await waitUntil(() => app.cdp.eval(`!!(window.api && document.querySelector('.sidebar-tab[data-tab="teams"]'))`), { label: 'app boot' });
    await waitUntil(() => app.cdp.eval(`typeof cachedProjects !== 'undefined' && cachedProjects.length > 0`), { label: 'project discovery', timeoutMs: 40_000 });
  } catch (err) {
    err.message += `\n--- electron stderr (tail) ---\n${app.stderr.slice(-2000)}`;
    await app.stop();
    throw err;
  }
  // The announcement of a first start would cover everything under test.
  const seen = await waitUntil(() => app.cdp.eval(`!!document.querySelector('.whats-new-close')`), { timeoutMs: 4000 }).catch(() => false);
  if (seen) await app.cdp.eval(`document.querySelector('.whats-new-close').click()`);
  app.screenshot = async (file) => {
    const shot = await app.cdp.send('Page.captureScreenshot', { format: 'png' });
    require('fs').mkdirSync(path.dirname(file), { recursive: true });
    require('fs').writeFileSync(file, Buffer.from(shot.data, 'base64'));
  };
  return app;
}

module.exports = { startApp, waitUntil, skipReason };
