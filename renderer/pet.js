/* global pet, TPViews */
const $ = (id) => document.getElementById(id);
const petWrap = $('pet-wrap');
const petFlip = $('pet-flip');
const bubble = $('bubble');
const usageCard = $('usage-card');
const agentCard = $('agent-card');

let usage = { claude: null, codex: null };
let cfg = { chatterSeconds: 45 };
let hideTimers = {};
let agentSessions = [];
let unreadEvents = [];
const rowData = new WeakMap();
const MAX_UNREAD_SHOWN = 4;

// ---------- 原創幹話（依心情） ----------
const LINES = {
  happy: [
    'token 滿滿，今天可以亂問 🤩',
    '我是吃 token 長大的 🍡',
    'Claude 跟 Codex 都還很有精神！',
    '今天也是被 AI 寫 code 的一天',
    '先 commit 再說，出事再 revert',
    '這個 bug 一定是 feature',
    '你負責 prompt，我負責可愛',
    '「幫我重構整個專案」——好喔 😇'
  ],
  ok: [
    '用掉一半了，省著點用啊老闆…',
    '這個 prompt 真的需要那麼長嗎？',
    '要不要先 /compact 一下 🥺',
    '冷靜，不是每個問題都要開 Opus',
    '我覺得你可以自己 Google 一下（小聲）'
  ],
  low: [
    'token 快見底了 🫠',
    '再問下去我就要變化石了',
    '我先躺平，等重置再說',
    '節能模式啟動：只回答 yes / no',
    '要不要先去倒杯水？我需要休息 💦'
  ],
  empty: [
    '沒了。真的沒了。',
    '額度歸零，先去喝杯珍奶 🧋',
    '我睡一下，重置再叫我 💤',
    '今天的 AI 已下班'
  ]
};

// ---------- helpers ----------
// Same rule as main.js: each provider's tightest 5h/weekly window, then the best provider.
function lowestRemaining() {
  const vals = [];
  for (const u of Object.values(usage)) {
    if (!u || !u.ok) continue;
    const core = u.windows.filter((w) => w.core !== false);
    if (core.length) vals.push(Math.min(...core.map((w) => w.remainingPct)));
  }
  return vals.length ? Math.max(...vals) : null;
}

function moodOf(r) {
  if (r == null) return 'happy';
  if (r <= 5) return 'empty';
  if (r < 20) return 'low';
  if (r < 50) return 'ok';
  return 'happy';
}

function fmtReset(ts) {
  if (!ts) return '';
  const ms = ts - Date.now();
  if (ms <= 0) return '已重置';
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m} 分後重置`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h${m % 60 ? `${m % 60}m` : ''} 後重置`;
  const d = Math.floor(h / 24);
  return `${d} 天 ${h % 24}h 後重置`;
}

function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

function hideAll() {
  [bubble, usageCard, agentCard].forEach((el) => el.classList.add('hidden'));
}

function showFor(el, ms) {
  hideAll();
  el.classList.remove('hidden');
  clearTimeout(hideTimers.popup);
  if (ms) hideTimers.popup = setTimeout(() => el.classList.add('hidden'), ms);
}

function say(text, ms = 6000) {
  bubble.textContent = text;
  showFor(bubble, ms);
}

// ---------- usage card ----------
function renderUsage() {
  const body = $('usage-body');
  body.replaceChildren();
  if (!TPViews.appendUsage(body, usage)) body.appendChild(TPViews.el('div', 'tp-section tp-empty', 'Claude 和 Codex 都被關掉了'));
  $('usage-foot').textContent = `${TPViews.fmtClock(Date.now())} 更新`;
}

function updateMood() {
  const r = lowestRemaining();
  const mood = moodOf(r);
  const prev = petWrap.dataset.mood;
  petWrap.dataset.mood = mood;
  $('badge').textContent = r == null ? '' : `${Math.round(r)}%`;
  // Celebrate when quota comes back after a reset
  if ((prev === 'low' || prev === 'empty') && mood === 'happy') {
    jump();
    say('額度重置啦！！衝 🚀');
  }
}

// ---------- agent 動態 ----------
function renderAgents() {
  const { el, icon, agentRow } = TPViews;
  const head = $('agent-head');
  const closeBtn = $('btn-agent-close');
  head.replaceChildren(icon('agents'), el('span', '', unreadEvents.length ? `${unreadEvents.length} 則新通知` : 'Agent 動態'), closeBtn);

  const fresh = $('agent-new');
  const list = $('agent-sessions');
  fresh.replaceChildren();
  list.replaceChildren();
  const add = (parent, data) => {
    const row = agentRow(data);
    // 有訊息的那幾則可以點開，在獨立視窗看全文
    if (data.text) {
      row.classList.add('can-open');
      row.title = '點開看全文';
      rowData.set(row, data);
    }
    parent.appendChild(row);
  };
  for (const ev of unreadEvents.slice(0, MAX_UNREAD_SHOWN)) add(fresh, { ...ev, status: ev.kind });
  const seen = new Set(unreadEvents.map((ev) => `${ev.provider}|${ev.cwd}`));
  const others = agentSessions.filter((s) => !seen.has(`${s.provider}|${s.cwd}`));
  for (const s of others) add(list, { ...s, at: s.status === 'working' ? 0 : s.updatedAt });
  if (!unreadEvents.length && !others.length) list.appendChild(el('div', 'tp-empty', '最近 3 小時沒有 agent 在跑'));
}

function updateAlertDot() {
  $('alert-dot').classList.toggle('hidden', !unreadEvents.length);
}

function showAgents(ms) {
  renderAgents();
  showFor(agentCard, ms);
}

function markAgentsRead() {
  unreadEvents = [];
  updateAlertDot();
  agentCard.classList.add('hidden');
  pet.agentsRead();
}

// ---------- 角色（~/.token-pet/characters 裡的 sprite sheet） ----------
// 每張圖有幾列、哪一列是什麼動作，由 src/sprites.js 分析後放在 sheet.rows
const SPRITE_SIZE = 120;
// 以短間隔檢查而非照每格時間排程，某格停留很久時狀態一變也能立刻換動作
const SPRITE_TICK_MS = 33;
const spriteEl = $('sprite-pet');
const spriteFrames = $('sprite-frames');
const emptyEl = $('pet-empty');
let shownSpriteUrl = null;
let spriteRow = '';
let spriteStep = 0;
let spriteDueAt = 0;
let facingDir = 0; // 最後一次移動方向：-1 左、1 右

function activeSprite() {
  return cfg.sprite || null;
}

function spriteRowName(sheet) {
  const state = petWrap.dataset.state;
  if (state === 'held' || state === 'sleep') return state;
  if (petWrap.classList.contains('happy-jump')) return 'happy';
  if (state === 'run') return sheet.rows.run != null ? 'run' : 'walk';
  if (state === 'walk') return 'walk';
  const mood = petWrap.dataset.mood;
  return mood === 'low' || mood === 'empty' ? 'tired' : 'idle';
}

function drawSpriteFrame(sheet, rowIndex, col) {
  spriteFrames.style.backgroundPosition = `-${col * SPRITE_SIZE}px -${rowIndex * SPRITE_SIZE}px`;
  const offset = sheet.offsets && sheet.offsets[rowIndex] && sheet.offsets[rowIndex][col];
  const k = sheet.cell ? SPRITE_SIZE / sheet.cell : 0;
  spriteFrames.style.transform = offset && k ? `translate(${offset[0] * k}px, ${offset[1] * k}px)` : '';
}

function tickSprite() {
  const sheet = activeSprite();
  if (!sheet || !sheet.timing) return;
  const row = spriteRowName(sheet);
  const seq = sheet.timing[row];
  if (!seq || !seq.length) return;
  const now = performance.now();
  if (row !== spriteRow) {
    spriteRow = row;
    spriteStep = 0;
  } else if (now >= spriteDueAt) {
    spriteStep = (spriteStep + 1) % seq.length;
  } else {
    return;
  }
  const { col, ms } = seq[spriteStep];
  drawSpriteFrame(sheet, sheet.rows[row], col);
  spriteDueAt = now + ms;
}

function showCharacter() {
  const sheet = activeSprite();
  const url = sheet ? sheet.url : null;
  spriteEl.classList.toggle('hidden', !sheet);
  emptyEl.classList.toggle('hidden', !!sheet);
  applyFacing();
  if (url === shownSpriteUrl) return;
  const isSwitch = shownSpriteUrl !== null && url !== null;
  shownSpriteUrl = url;
  if (!sheet) return;
  spriteFrames.style.backgroundImage = `url("${sheet.url}")`;
  spriteFrames.style.backgroundSize = `${sheet.columns * SPRITE_SIZE}px ${Object.keys(sheet.rows).length * SPRITE_SIZE}px`;
  spriteRow = '';
  if (isSwitch) {
    spriteEl.classList.remove('char-swap');
    void spriteEl.getBoundingClientRect();
    spriteEl.classList.add('char-swap');
  }
}

function jump() {
  petWrap.classList.remove('happy-jump');
  void petWrap.offsetWidth;
  petWrap.classList.add('happy-jump');
  setTimeout(() => petWrap.classList.remove('happy-jump'), 1300);
}

// ---------- chatter ----------
function chatter() {
  const busy = !usageCard.classList.contains('hidden') || !agentCard.classList.contains('hidden');
  if (!busy) {
    const mood = petWrap.dataset.mood;
    // 有時改報重置倒數，不講幹話
    const soon = [usage.claude, usage.codex]
      .filter((u) => u && u.ok)
      .flatMap((u) => u.windows.map((w) => ({ u, w })))
      .filter(({ w }) => w.resetsAt && w.remainingPct < 40)
      .sort((a, b) => a.w.resetsAt - b.w.resetsAt)[0];
    if (soon && Math.random() < 0.4) say(`${soon.u.name} ${soon.w.label}：${fmtReset(soon.w.resetsAt)} ⏳`);
    else say(pick(LINES[mood] || LINES.happy));
  }
  const base = (cfg.chatterSeconds || 45) * 1000;
  setTimeout(chatter, base * (0.6 + Math.random() * 0.8));
}

// ---------- mouse: click-through, drag, click, dblclick ----------
let overHit = false;
document.addEventListener('mousemove', (e) => {
  const hit = !!e.target.closest('.hit');
  if (hit !== overHit) {
    overHit = hit;
    pet.setIgnore(!hit);
  }
});
document.addEventListener('mouseleave', () => {
  if (down) {
    down = null;
    pet.dragEnd();
  }
  overHit = false;
  pet.setIgnore(true);
});
window.addEventListener('blur', () => {
  if (down) {
    down = null;
    pet.dragEnd();
  }
});

let down = null;
let clickTimer = null;
petWrap.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return;
  down = { x: e.screenX, y: e.screenY, t: Date.now() };
  pet.dragStart();
});
window.addEventListener('mouseup', (e) => {
  if (!down) return;
  pet.dragEnd();
  const moved = Math.hypot(e.screenX - down.x, e.screenY - down.y);
  const quick = Date.now() - down.t < 450;
  down = null;
  if (moved > 5 || !quick) return; // it was a drag
  if (clickTimer) {
    clearTimeout(clickTimer);
    clickTimer = null;
    onDoubleClick();
  } else {
    clickTimer = setTimeout(() => {
      clickTimer = null;
      onClick();
    }, 280);
  }
});
petWrap.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  pet.contextMenu();
});

function onClick() {
  if (unreadEvents.length) return showAgents(30000);
  if (!usageCard.classList.contains('hidden')) return usageCard.classList.add('hidden');
  renderUsage();
  showFor(usageCard, 15000);
}

function onDoubleClick() {
  jump();
  if (!agentCard.classList.contains('hidden')) return markAgentsRead();
  showAgents(20000);
}

$('btn-refresh').addEventListener('click', () => {
  $('usage-foot').textContent = '更新中…';
  pet.refresh();
});
// 點某一則：開獨立視窗看全文；只有右上角 ✕ 會全部標為已讀並關閉
agentCard.addEventListener('click', (e) => {
  if (e.target.closest('#btn-agent-close')) return markAgentsRead();
  const row = e.target.closest('.tp-agent.can-open');
  const d = row && rowData.get(row);
  if (!d) return;
  pet.openMessage({
    project: d.project,
    providerName: d.providerName,
    model: d.model,
    status: d.status,
    at: d.at || d.updatedAt || 0,
    cwd: d.cwd,
    text: d.full || d.text
  });
});
// 滑鼠停在卡片上時不自動關閉，移開後再等一下才收起來
agentCard.addEventListener('mouseenter', () => clearTimeout(hideTimers.popup));
agentCard.addEventListener('mouseleave', () => {
  if (agentCard.classList.contains('hidden')) return;
  clearTimeout(hideTimers.popup);
  hideTimers.popup = setTimeout(() => agentCard.classList.add('hidden'), 8000);
});

// ---------- IPC ----------
pet.on('usage', (u) => {
  usage = u;
  updateMood();
  if (!usageCard.classList.contains('hidden')) renderUsage();
});

// 角色圖預設面向右邊；圖裡面向左邊的角色（.json 寫 "面向": "左"）要反過來翻
function applyFacing() {
  if (!facingDir) return;
  const sheet = activeSprite();
  const facesLeft = !!(sheet && sheet.facesLeft);
  petFlip.classList.toggle('left', (facingDir < 0) !== facesLeft);
}

pet.on('pet-state', ({ state, dir }) => {
  petWrap.dataset.state = state;
  if (dir) {
    facingDir = dir;
    applyFacing();
  }
});

pet.on('agent-event', (ev) => {
  // 同一個 session 只留最新一則
  unreadEvents = [ev, ...unreadEvents.filter((x) => !(x.provider === ev.provider && x.cwd === ev.cwd))];
  updateAlertDot();
  jump();
  showAgents(20000);
});

pet.on('agent-sessions', (list) => {
  agentSessions = list || [];
  if (!agentCard.classList.contains('hidden')) renderAgents();
});

pet.on('show-agents', () => showAgents(30000));

pet.on('pet-say', (text) => {
  jump();
  say(String(text || ''), 5000);
});

// 在選單列面板看過就算已讀
pet.on('agents-cleared', () => {
  unreadEvents = [];
  updateAlertDot();
  if (!agentCard.classList.contains('hidden')) renderAgents();
});

function applyScale() {
  const scale = Number(cfg.petScale) || 1;
  petWrap.style.transform = `scale(${scale})`;
  // 從貼著視窗邊緣的那一側縮放，放大時才不會超出視窗
  petWrap.style.transformOrigin = document.body.classList.contains('flipped') ? '50% 0%' : '50% 100%';
}

pet.on('config', (c) => {
  cfg = c || cfg;
  applyScale();
  showCharacter();
});

// 寵物靠近螢幕上緣時，main 會把寵物移到視窗頂部，泡泡和卡片改顯示在下方
pet.on('layout', ({ flipped }) => {
  document.body.classList.toggle('flipped', !!flipped);
  applyScale();
});

setTimeout(() => {
  if (activeSprite()) say('嗨！點我看額度，雙擊看 agent 動態 👋', 7000);
  else say('還沒有角色！右鍵 → 角色 → 打開角色圖資料夾，把 sprite sheet 丟進去 📂', 10000);
}, 1200);
setTimeout(chatter, 20000);
setInterval(tickSprite, SPRITE_TICK_MS);
// keep countdowns fresh
setInterval(() => {
  if (!usageCard.classList.contains('hidden')) renderUsage();
  if (!agentCard.classList.contains('hidden')) renderAgents();
}, 30000);
