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
