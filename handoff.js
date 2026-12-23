// handoff.js — carry a session over to another CLI or model.
//
// No CLI can resume another's transcript, and replaying a long one into a
// small local model would overflow it. The next agent gets a brief instead:
// what was asked, which files were touched, how the conversation ended, and
// where the full transcript is.

const fs = require('fs');
const path = require('path');
const { scanLines } = require('./jsonl-scan');
const { inDataDir } = require('./data-dir');

const MAX_BRIEF = 24_000;
const MAX_MESSAGE = 4000;

const clip = (text, max) => text.length <= max ? text : `${text.slice(0, max * 0.7 | 0)}\n[… ${text.length - max} characters left out …]\n${text.slice(-(max * 0.3 | 0))}`;

// Text a CLI injects into the user's turn rather than something they typed.
const INJECTED_RE = /^\s*(?:<(?:system-reminder|command-|local-command|environment_context|user_instructions|task-notification)|Caveat:|\[Request interrupted)/;

function digest(viewerEntries) {
  const messages = [];
  const files = new Set();
  for (const entry of viewerEntries) {
    if (entry.isMeta || entry.isSidechain) continue;
    const content = entry.message?.content;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
    const role = entry.message?.role || entry.type;
    for (const block of blocks) {
      if (block.type === 'tool_use') {
        const file = block.input?.file_path || block.input?.path || block.input?.notebook_path;
        if (typeof file === 'string' && /edit|write|patch/i.test(block.name || '')) files.add(file);
      }
    }
    const text = blocks.filter(b => b.type === 'text' && b.text).map(b => b.text).join('\n').trim();
    if (!text || (role === 'user' && INJECTED_RE.test(text))) continue;
    if (role === 'user' || role === 'assistant') messages.push({ role, text });
  }
  return { messages, files: [...files] };
}

function renderBrief({ viewerEntries, transcript, from, cwd, note }) {
  const { messages, files } = digest(viewerEntries);
  const first = messages.find(m => m.role === 'user');
  const head = [
    '# Handoff',
    '',
    `You are taking over a session that ran in ${from}. Continue the work from where it stopped.`,
    'Check the current state of the files before relying on anything below: this is a summary, not the whole conversation.',
    '',
    cwd ? `Working directory: ${cwd}` : '',
    transcript ? `Full transcript (JSON lines, may be large; search it rather than reading it whole): ${transcript}` : '',
    note ? `\n## What to do next\n\n${clip(note, MAX_MESSAGE)}` : '',
    first ? `\n## Original request\n\n${clip(first.text, MAX_MESSAGE)}` : '',
    files.length ? `\n## Files changed so far\n\n${files.slice(-60).map(f => `- ${f}`).join('\n')}` : '',
    '\n## Latest messages, oldest first\n',
  ].filter((line, i) => line !== '' || i < 6).join('\n');
  // Fill what is left from the end of the conversation backwards.
  let room = MAX_BRIEF - head.length;
  const tail = [];
  for (let i = messages.length - 1; i >= 0 && tail.length < 30; i--) {
    if (messages[i] === first) continue;
    const text = `### ${messages[i].role === 'user' ? 'User' : 'Agent'}\n\n${clip(messages[i].text, MAX_MESSAGE)}\n`;
    if (text.length > room) break;
    room -= text.length;
    tail.unshift(text);
  }
  return head + '\n' + (tail.join('\n') || '(none)\n');
}

/** Write the brief for a transcript; returns { file, prompt }. */
function createHandoff({ harness, transcript, sessionId, cwd, note, dir = inDataDir('handoffs') }) {
  const entries = [];
  const onLine = (line) => { try { entries.push(JSON.parse(line)); } catch {} };
  const { tail } = scanLines(transcript, 0, onLine);
  if (tail) onLine(tail);
  const viewerEntries = harness.toViewerEntries ? harness.toViewerEntries(entries) : entries;
  const brief = renderBrief({ viewerEntries, transcript, from: harness.label, cwd, note });
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_')}-${Date.now()}.md`);
  fs.writeFileSync(file, brief, { mode: 0o600 });
  return { file, prompt: `Read the handoff brief at ${file} and continue the work it describes.` };
}

module.exports = { createHandoff, renderBrief, digest };
