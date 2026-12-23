// data-dir.js — where Switchboard keeps its own state, for the app and the CLI.

const fs = require('fs');
const os = require('os');
const path = require('path');

function dataDir() {
  return process.env.SWITCHBOARD_DATA_DIR
    ? path.resolve(process.env.SWITCHBOARD_DATA_DIR)
    : path.join(os.homedir(), '.switchboard');
}

const inDataDir = (...parts) => path.join(dataDir(), ...parts);

/** Write a file we own, only when its content changed. */
function writeIfChanged(file, content, options) {
  try { if (fs.readFileSync(file, 'utf8') === content) return file; } catch {}
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, options);
  return file;
}

module.exports = { dataDir, inDataDir, writeIfChanged };
