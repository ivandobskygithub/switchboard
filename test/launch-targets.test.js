const test = require('node:test');
const assert = require('node:assert/strict');
const { applyTarget, resolveLaunch, isLocal, costIsReal, findTarget, targetError } = require('../launch-targets');
const { isValidProfile } = require('../profiles');

const qwen = { id: 'q', name: 'Qwen under Pi', env: {}, harness: 'pi', model: 'basalt/qwen4', thinking: 'low' };
const deepseek = { id: 'd', name: 'DeepSeek', env: { ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic' } };
const opus = { id: 'o', name: 'Opus', env: {}, model: 'opus', thinking: 'high' };
const profiles = [qwen, deepseek, opus];

test('profiles from before targets stay valid, bad target fields do not', () => {
  assert.equal(isValidProfile(deepseek), true);
  assert.equal(isValidProfile(qwen), true);
  assert.equal(isValidProfile({ ...qwen, harness: 'vim' }), false);
  assert.equal(isValidProfile({ ...qwen, model: '--yolo' }), false);
  assert.match(targetError({ thinking: 'lots' }), /thinking/);
});

test('a picked target decides the model, a default only fills gaps', () => {
  assert.deepEqual(applyTarget({ model: 'sonnet' }, opus), { model: 'opus', effort: 'high' });
  assert.deepEqual(applyTarget({ model: 'sonnet' }, opus, { picked: false }), { model: 'sonnet', effort: 'high' });
  assert.deepEqual(applyTarget({}, qwen), { piModel: 'basalt/qwen4', piThinking: 'low' });
  assert.deepEqual(applyTarget({ model: 'x' }, null), { model: 'x' });
});

test('the target picks the CLI of a new session', () => {
  assert.equal(resolveLaunch({ profileId: 'q', runtime: 'claude', profiles }).runtime, 'pi');
  assert.equal(resolveLaunch({ profiles }).runtime, 'claude');
  assert.equal(resolveLaunch({ profileId: 'gone', profiles }).ok, false);
});

test('an existing session stays on the CLI that wrote it', () => {
  assert.match(resolveLaunch({ profileId: 'q', recorded: 'claude', profiles }).error, /Continue on/);
  const other = resolveLaunch({ recorded: 'claude', profiles, defaultProfileId: 'q' });
  assert.deepEqual([other.runtime, other.profile], ['claude', null]);
  assert.equal(resolveLaunch({ recorded: 'claude', profiles, defaultProfileId: 'o' }).profile, opus);
  assert.equal(resolveLaunch({ profileId: 'none', profiles, defaultProfileId: 'o' }).profile, null);
});

test('an explicitly chosen CLI is not overridden by the default target', () => {
  const r = resolveLaunch({ runtime: 'codex', profiles, defaultProfileId: 'q' });
  assert.deepEqual([r.runtime, r.profile], ['codex', null]);
});

test('local means this machine or network', () => {
  const pi = [{ model: 'basalt/qwen4', id: 'qwen4', baseUrl: 'http://127.0.0.1:8080/v1' }];
  assert.equal(isLocal(qwen, pi), true);
  assert.equal(isLocal(qwen, []), false);
  assert.equal(isLocal(deepseek), false);
  assert.equal(isLocal({ env: { ANTHROPIC_BASE_URL: 'http://192.168.1.5:8080' } }), true);
  assert.equal(isLocal({ env: { ANTHROPIC_BASE_URL: 'http://10.evil.com' } }), false);
});

test("Claude's price figure counts only on Anthropic's own API", () => {
  assert.equal(costIsReal(opus), true);
  assert.equal(costIsReal(deepseek), false);
  assert.equal(costIsReal({ env: { ANTHROPIC_BASE_URL: 'https://anthropic.com.evil.io' } }), false);
});

test('targets are found by id, name or unambiguous part', () => {
  assert.equal(findTarget(profiles, 'deepseek'), deepseek);
  assert.equal(findTarget(profiles, 'qwen'), qwen);
  assert.equal(findTarget(profiles, 'e'), null);
  assert.equal(findTarget(profiles, ''), null);
});

test('resuming on a recalled default target keeps the folder\'s model', () => {
  const { resolveLaunch, applyTarget } = require('../launch-targets');
  const profiles = [{ id: 'opus', name: 'Opus', env: {}, model: 'opus' }, { id: 'pi', name: 'Pi', env: {}, harness: 'pi' }];
  const resume = (recalled, extra) => resolveLaunch({ profiles, defaultProfileId: 'pi', recorded: 'claude', recalled, ...extra });
  const asDefault = resume({ id: 'opus', picked: false });
  assert.equal(applyTarget({ model: 'sonnet' }, asDefault.profile, asDefault).model, 'sonnet');
  const asChoice = resume({ id: 'opus', picked: true });
  assert.equal(applyTarget({ model: 'sonnet' }, asChoice.profile, asChoice).model, 'opus');
  assert.equal(resume({ id: 'pi', picked: true }).profile, null); // wrote by another CLI
  assert.equal(resume({ id: 'gone', picked: true }).ok, true);
  assert.equal(resume({ id: 'opus', picked: true }, { profileId: 'none' }).profile, null);
});
