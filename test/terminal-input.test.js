const { test } = require('node:test');
const assert = require('node:assert/strict');

const { shouldSendSpaceDirectly } = require('../public/terminal-manager');

// Build a keydown-like event with sensible defaults (plain Space, no IME).
function kd(overrides = {}) {
  return {
    key: ' ',
    type: 'keydown',
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    shiftKey: false,
    isComposing: false,
    keyCode: 32,
    ...overrides,
  };
}

test('plain Space (no IME) is sent directly to the PTY for push-to-talk key-repeat', () => {
  // The reason the direct-send path exists (#22): xterm's keydown path drops
  // plain Space, breaking Claude Code's "Hold Space to record".
  assert.equal(shouldSendSpaceDirectly(kd()), true);
});

test('Space during IME composition is NOT sent directly (isComposing)', () => {
  // Regression fix: intercepting this Space with preventDefault dropped/mangled
  // the in-progress Hangul syllable. Must defer to xterm's composition helper.
  assert.equal(shouldSendSpaceDirectly(kd({ isComposing: true })), false);
});

test('Space during IME composition is NOT sent directly (keyCode 229 sentinel)', () => {
  // Chromium reports keyCode 229 for keydowns consumed by the IME, and some
  // IMEs do not set isComposing on the committing keystroke.
  assert.equal(shouldSendSpaceDirectly(kd({ keyCode: 229 })), false);
});

test('Space combined with a modifier is not the push-to-talk path', () => {
  assert.equal(shouldSendSpaceDirectly(kd({ ctrlKey: true })), false);
  assert.equal(shouldSendSpaceDirectly(kd({ metaKey: true })), false);
  assert.equal(shouldSendSpaceDirectly(kd({ altKey: true })), false);
  assert.equal(shouldSendSpaceDirectly(kd({ shiftKey: true })), false);
});

test('non-Space keys are never on the direct-send path', () => {
  assert.equal(shouldSendSpaceDirectly(kd({ key: 'a', keyCode: 65 })), false);
});

test('the wheel scrolls the history while a CLI has the mouse', () => {
  const { setupMouseWheel } = require('../public/terminal-manager');
  let handler;
  const scrolled = [];
  const terminal = {
    rows: 10, element: { clientHeight: 200 }, modes: { mouseTrackingMode: 'any' }, buffer: { active: { type: 'normal' } },
    attachCustomWheelEventHandler(h) { handler = h; }, scrollLines(n) { scrolled.push(n); },
  };
  setupMouseWheel(terminal);
  let prevented = 0;
  const wheel = (deltaY, extra) => handler({ deltaY, deltaMode: 0, shiftKey: false, preventDefault() { prevented++; }, ...extra });
  assert.equal(wheel(-60), false); // three rows of 20px
  wheel(10); wheel(10); // half a row twice
  wheel(2, { deltaMode: 1 });
  assert.deepEqual(scrolled, [-3, 1, 2]);
  assert.equal(prevented, 4);
  // Without mouse reporting xterm scrolls by itself.
  terminal.modes.mouseTrackingMode = 'none';
  assert.equal(wheel(-60), true);
  // A fullscreen program gets the wheel, unless Shift is held.
  terminal.buffer.active.type = 'alternate';
  assert.deepEqual([wheel(-60), wheel(-60, { shiftKey: true })], [true, false]);
  assert.equal(scrolled.length, 3);
});
