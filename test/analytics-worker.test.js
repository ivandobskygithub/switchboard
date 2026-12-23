const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Worker } = require('worker_threads');
const { CACHE_VERSION } = require('../analytics-aggregator');

test('the worker writes a cache the app accepts on its next start', async () => {
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-an-'));
  const result = await new Promise((resolve, reject) => {
    const w = new Worker(path.join(__dirname, '..', 'workers', 'analytics-worker.js'), { workerData: { projectsDir, fullScan: true } });
    w.on('message', resolve); w.on('error', reject);
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.cache.version, CACHE_VERSION);
  assert.ok(result.cache.totals);
});
