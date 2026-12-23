const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseFrontmatter, cronMatches } = require('../schedule-runner');

const FILE = '---\nname: Nightly\ncron: "0 9 * * *"\ncli:\n  model: opus\n  permission-mode: plan\n---\n\nDo the thing.\nTwice.\n';

test('frontmatter: top-level keys, the nested cli block and the prompt body', () => {
  const { meta, body } = parseFrontmatter(FILE);
  assert.equal(meta.name, 'Nightly');
  assert.deepEqual(meta.cli, { model: 'opus', 'permission-mode': 'plan' });
  assert.equal(body, 'Do the thing.\nTwice.');
});

test('frontmatter: a file saved with CRLF line endings parses the same', () => {
  assert.deepEqual(parseFrontmatter(FILE.replace(/\n/g, '\r\n')), parseFrontmatter(FILE));
});

test('frontmatter: a file without any is all prompt', () => {
  assert.deepEqual(parseFrontmatter('Just do it.\n'), { meta: {}, body: 'Just do it.' });
});

test('cronMatches: steps, ranges and lists', () => {
  const wed = new Date(2026, 8, 9, 9, 30);
  assert.equal(cronMatches('30 9 * * *', wed), true);
  assert.equal(cronMatches('*/15 9 * * 1-5', wed), true);
  assert.equal(cronMatches('0,30 8,9 * * 3', wed), true);
  assert.equal(cronMatches('30 9 * * 6', wed), false);
  assert.equal(cronMatches('30 9 * *', wed), false, 'four fields is not an expression');
});

test('scanSchedules finds a project\'s schedule files, disabled ones included, and skips incomplete ones', () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { execFileSync } = require('child_process');
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-sched-')));
  const project = path.join(home, 'work');
  const commands = path.join(project, '.claude', 'commands');
  const folder = path.join(home, '.claude', 'projects', 'work');
  for (const d of [commands, folder]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(folder, 's.jsonl'), 'not json\n' + JSON.stringify({ cwd: project }) + '\n');
  fs.writeFileSync(path.join(commands, 'schedule-daily.md'), '---\nname: Daily\ncron: 0 9 * * *\ncli:\n  model: opus\n---\nDo it\n');
  fs.writeFileSync(path.join(commands, 'schedule-off.md'), '---\ncron: 0 9 * * *\nenabled: false\n---\nLater\n');
  fs.writeFileSync(path.join(commands, 'schedule-no-prompt.md'), '---\ncron: 0 9 * * *\n---\n');
  fs.writeFileSync(path.join(commands, 'other.md'), '---\ncron: 0 9 * * *\n---\nNot a schedule\n');
  // The module reads the home folder when it loads, so it gets its own process.
  const out = execFileSync(process.execPath, ['-e', `console.log(JSON.stringify(require(${JSON.stringify(path.join(__dirname, '..', 'schedule-runner.js'))}).scanSchedules()))`],
    { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
  const found = JSON.parse(out).sort((a, b) => a.slug.localeCompare(b.slug));
  assert.deepEqual(found.map(s => [s.slug, s.name, s.enabled, s.prompt]), [['daily', 'Daily', true, 'Do it'], ['off', 'schedule-off.md', false, 'Later']]);
  assert.deepEqual(found[0].cli, { model: 'opus' });
  assert.equal(found[0].projectPath, project);
});
