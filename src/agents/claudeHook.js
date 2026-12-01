// 選用功能：在 ~/.claude/settings.json 加一個 Notification hook，
// 讓 Claude Code 跳出「工具核准」時也能提醒（這類事件不會寫進 transcript）。
// 只在使用者從選單手動開啟時才修改設定檔。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CONFIG_DIR } = require('../config');

const MARK = '# token-pet';
const EVENTS_FILE = path.join(CONFIG_DIR, 'claude-events.jsonl');
// hook 的 stdin 是一份 JSON；去掉換行後逐行附加，watcher 才能用 jsonl 方式增量讀取
const COMMAND = `mkdir -p "$HOME/.token-pet" && { tr -d '\\n'; echo; } >> "$HOME/.token-pet/claude-events.jsonl" ${MARK}`;

function settingsPath() {
  const home = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(home, 'settings.json');
}

function readSettings() {
  const file = settingsPath();
  if (!fs.existsSync(file)) return {};
  // 解析失敗要直接拋出，不能用空物件覆寫使用者的設定
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function isOurs(group) {
  return group && Array.isArray(group.hooks) && group.hooks.some((h) => typeof h.command === 'string' && h.command.includes(MARK));
}

function isInstalled() {
  try {
    const s = readSettings();
    return !!(s.hooks && Array.isArray(s.hooks.Notification) && s.hooks.Notification.some(isOurs));
  } catch (_) {
    return false;
  }
}

function writeSettings(s) {
  const file = settingsPath();
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.token-pet.bak`);
  else fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(s, null, 2)}\n`);
}

function install() {
  const s = readSettings();
  s.hooks = s.hooks || {};
  const list = Array.isArray(s.hooks.Notification) ? s.hooks.Notification : [];
  if (list.some(isOurs)) return;
  list.push({ matcher: '', hooks: [{ type: 'command', command: COMMAND }] });
  s.hooks.Notification = list;
  writeSettings(s);
}

function uninstall() {
  const s = readSettings();
  if (!s.hooks || !Array.isArray(s.hooks.Notification)) return;
  s.hooks.Notification = s.hooks.Notification.filter((g) => !isOurs(g));
  if (!s.hooks.Notification.length) delete s.hooks.Notification;
  if (!Object.keys(s.hooks).length) delete s.hooks;
  writeSettings(s);
}

module.exports = { install, uninstall, isInstalled, settingsPath, EVENTS_FILE };
