// 找 claude CLI 的執行檔。從 Finder / 登入項目開的 app 拿不到 shell 的 PATH，
// 所以除了 PATH 之外，也找常見的安裝位置（官方安裝、Homebrew、nvm、VS Code 擴充內建）。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { expandHome } = require('../config');

function isExecutable(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

// "v22.17.1" / "anthropic.claude-code-2.1.333-darwin-arm64" → 可比較的數字陣列
function versionKey(name) {
  const m = String(name).match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? m.slice(1).map(Number) : [0, 0, 0];
}

function byVersionDesc(a, b) {
  const x = versionKey(a);
  const y = versionKey(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i] - x[i];
  return 0;
}

function listDir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function candidatePaths(home = os.homedir(), envPath = process.env.PATH || '') {
  const out = [];
  for (const dir of envPath.split(':').filter(Boolean)) out.push(path.join(dir, 'claude'));
  out.push(
    path.join(home, '.local', 'bin', 'claude'),
    path.join(home, '.claude', 'local', 'claude'),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude'
  );
  const nvm = path.join(home, '.nvm', 'versions', 'node');
  for (const v of listDir(nvm).sort(byVersionDesc)) out.push(path.join(nvm, v, 'bin', 'claude'));
  for (const extDir of ['.vscode', '.cursor', '.windsurf'].map((d) => path.join(home, d, 'extensions'))) {
    const exts = listDir(extDir).filter((n) => n.startsWith('anthropic.claude-code-')).sort(byVersionDesc);
    for (const e of exts) out.push(path.join(extDir, e, 'resources', 'native-binary', 'claude'));
  }
  return [...new Set(out)];
}

function findClaude(configured, opts = {}) {
  if (configured) {
    const p = expandHome(configured);
    return isExecutable(p) ? p : null;
  }
  return candidatePaths(opts.home, opts.envPath).find(isExecutable) || null;
}

module.exports = { findClaude, candidatePaths, byVersionDesc };
