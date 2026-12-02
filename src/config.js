// Config lives at ~/.token-pet/config.json. Created with defaults on first run.
const fs = require('fs');
const os = require('os');
const path = require('path');

const CONFIG_DIR = path.join(os.homedir(), '.token-pet');
const CONFIG_PATH = path.join(CONFIG_DIR, 'config.json');

const DEFAULTS = {
  // 多久更新一次額度（分鐘）
  refreshMinutes: 3,
  // 寵物會不會自己在桌面上亂走
  wander: true,
  // 走路速度（px / frame，約 30fps）
  speed: 2.5,
  // 寵物縮放
  petScale: 1,
  // 多久冒一次泡泡講幹話（秒）
  chatterSeconds: 45,
  claude: {
    enabled: true,
    // 留空 = 自動從 macOS Keychain（Claude Code-credentials）讀取
    oauthToken: ''
  },
  codex: {
    enabled: true,
    // 留空 = $CODEX_HOME 或 ~/.codex
    home: ''
  },
  agents: {
    // 盯著 Claude Code / Codex 的 session，完成或提問時提醒
    enabled: true,
    claude: true,
    codex: true,
    // 同時發 macOS 系統通知
    systemNotification: true,
    sound: true,
    // `claude -p`、`codex exec` 這類非互動執行（通常是腳本或其他 agent 叫起來的）：
    // "list" 只列在 Agent 動態、不發通知；"notify" 也發通知；"hide" 完全不顯示
    headless: 'list'
  },
  // 指令視窗：在指定專案裡叫 Claude Code（claude -p）幫你做事
  commander: {
    enabled: true,
    // 連按兩下哪個修飾鍵叫出指令視窗："Option"（⌥）或 "Command"（⌘）；留空 = 不用。
    // 需要「系統設定 → 隱私權與安全性 → 輔助使用」權限，右鍵選單可以引導開啟
    doubleTap: 'Option',
    // 留空 = 自動找（PATH、~/.local/bin、Homebrew、nvm、VS Code 擴充內建）
    claudePath: '',
    // 非互動執行沒辦法問你要不要核准，所以要先決定給多少權限：
    // "acceptEdits" 可以改專案裡的檔案（預設）；"default" 只能讀、其他動作會被擋下；
    // "bypassPermissions" 什麼都能做（危險，只建議在可以隨便弄壞的資料夾用）
    permissionMode: 'acceptEdits',
    // 留空 = 用 Claude Code 預設的模型；例如 "sonnet"、"opus"、"haiku"
    model: '',
    // 固定出現在專案選單裡的資料夾；最近用過的、Agent 動態裡的專案也會自動列出
    projects: []
  },
  // 使用的角色：~/.token-pet/characters 裡的檔名（不含 .png）；空白或找不到時用資料夾裡第一個
  character: '',
  // 載入角色圖時自動修正 AI 畫圖造成的左右飄移與腳底高低
  spriteAutoAlign: true
};

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function deepMerge(base, over) {
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object') {
      out[k] = deepMerge(base[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function loadConfig() {
  try {
    if (!fs.existsSync(CONFIG_PATH)) {
      fs.mkdirSync(CONFIG_DIR, { recursive: true });
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULTS, null, 2));
      return { ...DEFAULTS };
    }
    const user = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return deepMerge(DEFAULTS, user);
  } catch (e) {
    console.error('[config] failed to load, using defaults:', e.message);
    return { ...DEFAULTS };
  }
}

// 只改單一欄位並保留使用者檔案裡的其他內容；檔案壞掉時拋錯，不覆寫
function saveSetting(key, value) {
  let user = {};
  if (fs.existsSync(CONFIG_PATH)) user = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  user[key] = value;
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(user, null, 2));
}

module.exports = { loadConfig, saveSetting, expandHome, CONFIG_PATH, CONFIG_DIR, DEFAULTS };
