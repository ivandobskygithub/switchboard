const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../public/stats-view.js'), 'utf8');

/** loadStats() against a stub page. The fork reads local caches only. */
async function render({ stats = null, analytics = null, rejectCache = false } = {}) {
  const element = () => ({ children: [], appendChild(child) { this.children.push(child); }, setAttribute() {}, remove() {} });
  const body = Object.assign(element(), {
    html: '',
    set innerHTML(value) { this.html = value; this.children = []; },
    get innerHTML() { return this.html; },
  });
  const charts = [];
  let stopped = 0;
  const context = vm.createContext({
    document: { createElement: element, getElementById: () => null },
    statsViewerBody: body,
    escapeHtml: value => value,
    window: { api: {
      analytics: { getCache: async () => analytics, onUpdated: () => () => { stopped++; } },
      getStats: async () => { if (rejectCache) throw new Error('cache unavailable'); return stats; },
    } },
  });
  vm.runInContext(source, context);
  context.buildHeatmap = daily => charts.push(['heatmap', daily]);
  context.buildDailyBarChart = value => charts.push(['bars', value]);
  context.buildStatsSummary = () => {};
  context.buildAnalyticsSections = value => charts.push(['analytics', value]);
  await context.loadStats();
  return { body, charts, context, stops: () => stopped };
}

test('cached stats render the heatmap from either daily shape', async () => {
  const list = await render({ stats: { dailyActivity: [{ date: '2026-08-20', messageCount: 4 }] } });
  const map = await render({ stats: { dailyActivity: { '2026-08-20': { messages: 4 } } } });
  for (const { charts } of [list, map]) {
    assert.equal(charts.find(c => c[0] === 'heatmap')[1]['2026-08-20'], 4);
  }
});

test('nothing cached shows the empty state', async () => {
  assert.match((await render()).body.innerHTML, /No stats data found/);
});

test('a failed cache read keeps the analytics that did load', async () => {
  const { body, charts } = await render({ analytics: { totals: {} }, rejectCache: true });
  assert.deepEqual(charts.map(c => c[0]), ['analytics']);
  assert.doesNotMatch(body.innerHTML, /No stats data found/);
});

test('reopening the tab replaces the live-update listener instead of stacking them', async () => {
  const { context, stops } = await render({ analytics: { totals: {} } });
  await context.loadStats();
  assert.equal(stops(), 1);
});
