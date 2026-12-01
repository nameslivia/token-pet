const { app, BrowserWindow, ipcMain, screen, Tray, Menu, nativeImage, shell, Notification, dialog, nativeTheme } = require('electron');
const path = require('path');
const { loadConfig, saveSetting, CONFIG_PATH } = require('./src/config');
const { getClaudeUsage } = require('./src/usage/claude');
const { getCodexUsage, codexHome } = require('./src/usage/codex');
const { AgentWatcher, defaultPaths } = require('./src/agents/watcher');
const claudeHook = require('./src/agents/claudeHook');
const sprites = require('./src/sprites');

const WIN_W = 280;
const WIN_H = 400;
// 寵物區高度，要和 renderer 的 #pet-wrap 一致；視窗其餘高度留給泡泡和卡片
const PET_H = 126;
const POPUP_H = WIN_H - PET_H;
// 版面翻轉的緩衝，避免寵物在臨界高度來回翻
const FLIP_HYSTERESIS = 24;
const PANEL_W = 320;

let cfg = loadConfig();
let win = null;
let tray = null;
let lastUsage = { claude: null, codex: null };
let refreshTimer = null;
let watcher = null;
let agentSessions = [];
let unreadAgentEvents = 0;
const liveNotifications = new Set();
let panel = null;
let panelHiddenAt = 0;
let lastUsageAt = 0;

// ---------- wandering ----------
const walk = {
  target: null,
  // true：寵物在視窗頂部、泡泡在下方（寵物靠近螢幕上緣時用）
  flipped: false,
  pauseUntil: Date.now() + 3000,
  dragging: false,
  paused: !cfg.wander,
  sleeping: false,
  lastState: '',
  lastDir: 0
};

function sendState(state, dir) {
  if (!win) return;
  if (state !== walk.lastState || dir !== walk.lastDir) {
    walk.lastState = state;
    walk.lastDir = dir;
    win.webContents.send('pet-state', { state, dir });
  }
}

// 目的地夠遠時偶爾用跑的；只有角色圖有跑步列、而且額度不低時才跑
const RUN_MIN_DISTANCE = 400;
const RUN_CHANCE = 0.4;
const RUN_SPEED_FACTOR = 2.2;

function canRun() {
  const id = currentCharacterId();
  const sprite = id && spriteInfo.sprites[id];
  return !!(sprite && sprite.rows && sprite.rows.run != null) && moodFactor() === 1;
}

// 以下的 y 都是「寵物區頂端」在螢幕上的位置，視窗位置再依版面推算
function petTopOf(winY) {
  return winY + (walk.flipped ? 0 : POPUP_H);
}

function winYFor(petTop) {
  return petTop - (walk.flipped ? 0 : POPUP_H);
}

// 泡泡放在上方會超出螢幕時，改放到寵物下方
function updateFlip(wa, petTop) {
  const limit = wa.y + POPUP_H + (walk.flipped ? FLIP_HYSTERESIS : 0);
  const flipped = petTop < limit;
  if (flipped === walk.flipped) return;
  walk.flipped = flipped;
  if (win && !win.isDestroyed()) win.webContents.send('layout', { flipped });
}

function workAreaAt(x, petTop) {
  return screen.getDisplayNearestPoint({ x: Math.round(x + WIN_W / 2), y: Math.round(petTop + PET_H / 2) }).workArea;
}

function placePet(x, petTop) {
  updateFlip(workAreaAt(x, petTop), petTop);
  win.setPosition(Math.round(x), Math.round(winYFor(petTop)));
}

function pickTarget(wa) {
  const maxX = wa.x + wa.width - WIN_W;
  const maxY = wa.y + wa.height - PET_H;
  const x = wa.x + Math.random() * (maxX - wa.x);
  // 65% of the time stroll along the bottom edge, otherwise wander anywhere
  const y = Math.random() < 0.65 ? maxY : wa.y + Math.random() * (maxY - wa.y);
  return { x, y };
}

function tick() {
  if (!win || win.isDestroyed() || walk.dragging) return;
  if (walk.paused || walk.sleeping) {
    sendState(walk.sleeping ? 'sleep' : 'idle', walk.lastDir);
    return;
  }
  const now = Date.now();
  if (now < walk.pauseUntil) return sendState('idle', walk.lastDir);

  const [x, winY] = win.getPosition();
  const y = petTopOf(winY);
  const wa = workAreaAt(x, y);
  const isNewTarget = !walk.target;
  if (isNewTarget) walk.target = pickTarget(wa);

  const dx = walk.target.x - x;
  const dy = walk.target.y - y;
  const dist = Math.hypot(dx, dy);
  if (isNewTarget) walk.target.run = dist > RUN_MIN_DISTANCE && Math.random() < RUN_CHANCE && canRun();
  if (dist < 3) {
    walk.target = null;
    walk.pauseUntil = now + 2000 + Math.random() * 6000;
    return sendState('idle', walk.lastDir);
  }
  const mood = moodFactor();
  const running = walk.target.run && canRun();
  const step = Math.min(dist, Math.max(0.5, Number(cfg.speed) || 2.5) * mood * (running ? RUN_SPEED_FACTOR : 1));
  placePet(x + (dx / dist) * step, y + (dy / dist) * step);
  sendState(running ? 'run' : 'walk', dx >= 0 ? 1 : -1);
}

// Pet walks slower when tokens run low
function moodFactor() {
  const r = effectiveRemaining();
  if (r == null) return 1;
  if (r < 10) return 0.5;
  if (r < 30) return 0.75;
  return 1;
}

// Each provider's usable % = its tightest core window (5h / weekly).
// The pet's energy = the best provider: if one AI still works, you can still work.
function effectiveRemaining() {
  const vals = [];
  for (const u of Object.values(lastUsage)) {
    if (!u || !u.ok) continue;
    const core = u.windows.filter((w) => w.core !== false);
    if (core.length) vals.push(Math.min(...core.map((w) => w.remainingPct)));
  }
  return vals.length ? Math.max(...vals) : null;
}

function statusText() {
  if (walk.dragging) return '被你抓著';
  if (walk.sleeping) return `睡覺中（兩邊額度都只剩 ${Math.round(effectiveRemaining())}%）`;
  if (walk.paused) return '坐好中（選單可以讓牠散步）';
  return walk.target && walk.target.run && canRun() ? '跑步中' : '散步中';
}

// ---------- usage ----------
async function refreshUsage() {
  const [claude, codex] = await Promise.all([
    cfg.claude.enabled ? getClaudeUsage(cfg) : Promise.resolve(null),
    cfg.codex.enabled ? getCodexUsage(cfg) : Promise.resolve(null)
  ]);
  lastUsage = { claude, codex };
  lastUsageAt = Date.now();
  const eff = effectiveRemaining();
  walk.sleeping = eff != null && eff <= 2;
  for (const u of [claude, codex]) {
    if (!u) continue;
    if (!u.ok) console.log(`[usage] ${u.error}`);
    else console.log(`[usage] ${u.name}: ${u.windows.map((w) => `${w.label} 剩 ${Math.round(w.remainingPct)}%`).join(', ')}`);
  }
  console.log(`[pet] 狀態：${statusText()}`);
  if (win && !win.isDestroyed()) win.webContents.send('usage', lastUsage);
  updateTray();
}

function shortPct(u) {
  if (!u) return '';
  if (!u.ok) return '?';
  const w = u.windows[0];
  return w ? `${Math.round(w.remainingPct)}%` : '?';
}

function updateTray() {
  if (!tray) return;
  const parts = [];
  if (cfg.claude.enabled) parts.push(`C ${shortPct(lastUsage.claude)}`);
  if (cfg.codex.enabled) parts.push(`X ${shortPct(lastUsage.codex)}`);
  if (unreadAgentEvents) parts.push(`🔔${unreadAgentEvents}`);
  tray.setTitle(` ${parts.join(' · ')}`);
  tray.setToolTip('Token Pet');
  pushPanelState();
}

// ---------- 選單列面板（左鍵）；右鍵仍是原生選單 ----------
function panelState() {
  return {
    usage: lastUsage,
    usageLoaded: lastUsageAt > 0,
    updatedAt: lastUsageAt,
    agents: agentSessions,
    agentsEnabled: cfg.agents.enabled,
    unread: unreadAgentEvents,
    walkPaused: walk.paused,
    characterName: currentCharacterId()
  };
}

function pushPanelState() {
  if (panel && !panel.isDestroyed() && panel.isVisible()) panel.webContents.send('panel-state', panelState());
}

function createPanel() {
  panel = new BrowserWindow({
    width: PANEL_W,
    height: 420,
    show: false,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    transparent: true,
    vibrancy: 'popover',
    visualEffectState: 'active',
    roundedCorners: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  panel.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  panel.loadFile(path.join(__dirname, 'renderer', 'panel.html'));
  panel.on('blur', hidePanel);
}

function hidePanel() {
  if (!panel || panel.isDestroyed() || !panel.isVisible()) return;
  panel.hide();
  panelHiddenAt = Date.now();
}

function clearUnread() {
  if (!unreadAgentEvents) return;
  unreadAgentEvents = 0;
  sendToPet('agents-cleared');
  updateTray();
}

function isOnScreen(b) {
  return screen.getAllDisplays().some(({ bounds: d }) => b.x >= d.x && b.x < d.x + d.width && b.y >= d.y && b.y < d.y + d.height);
}

// 選單列項目太多被系統收起來時，tray 回報的位置可能不在任何螢幕上，改貼在游標下方
function panelAnchor(clickBounds) {
  const b = clickBounds && clickBounds.width ? clickBounds : tray.getBounds();
  if (isOnScreen(b)) return { x: b.x + b.width / 2, y: b.y + b.height, workArea: screen.getDisplayMatching(b).workArea };
  const c = screen.getCursorScreenPoint();
  const workArea = screen.getDisplayNearestPoint(c).workArea;
  return { x: c.x, y: workArea.y, workArea };
}

function showPanel(clickBounds) {
  const { x: cx, y, workArea: wa } = panelAnchor(clickBounds);
  const x = Math.min(Math.max(Math.round(cx - PANEL_W / 2), wa.x + 8), wa.x + wa.width - PANEL_W - 8);
  panel.setPosition(x, Math.round(y + 6));
  panel.webContents.send('panel-state', panelState());
  panel.show();
  panel.focus();
  clearUnread();
}

function togglePanel(_event, bounds) {
  if (panel.isVisible()) return hidePanel();
  // 點選單列圖示會先讓面板失焦關閉，緊接著的 click 不該又把它打開
  if (Date.now() - panelHiddenAt < 300) return;
  showPanel(bounds);
}

const PANEL_ACTIONS = {
  refresh: refreshUsage,
  'toggle-walk': () => {
    walk.paused = !walk.paused;
    updateTray();
  },
  center: () => {
    hidePanel();
    centerPet();
  },
  'open-characters': () => {
    hidePanel();
    openCharactersFolder();
  },
  'choose-character': () => {
    hidePanel();
    tray.popUpContextMenu(Menu.buildFromTemplate(characterMenuItems()));
  },
  more: () => {
    hidePanel();
    tray.popUpContextMenu(buildMenu());
  },
  quit: () => app.quit()
};

function buildMenu() {
  const lines = [];
  for (const u of Object.values(lastUsage)) {
    if (!u) continue;
    if (!u.ok) {
      lines.push({ label: `⚠️ ${u.error}`, enabled: false });
      continue;
    }
    for (const w of u.windows) {
      lines.push({ label: `${u.name} ${w.label}：剩 ${Math.round(w.remainingPct)}%`, enabled: false });
    }
  }
  const agentLines = agentSessions.length
    ? agentSessions.map((s) => ({ label: `${AGENT_STATUS_ICON[s.status] || '•'} ${s.project} · ${s.model || s.providerName} ${AGENT_STATUS_LABEL[s.status] || ''}`, enabled: false }))
    : [{ label: cfg.agents.enabled ? '最近 3 小時沒有 agent 在跑' : 'Agent 提醒已關閉', enabled: false }];
  return Menu.buildFromTemplate([
    { label: `🍡 ${statusText()}`, enabled: false },
    { type: 'separator' },
    ...lines,
    { type: 'separator' },
    { label: 'Agent 動態', enabled: false },
    ...agentLines,
    { type: 'separator' },
    { label: '立即更新額度', click: refreshUsage },
    { label: '看 Agent 動態', click: () => win && win.webContents.send('show-agents') },
    {
      label: 'Claude 跳出核准請求時也提醒（會修改 ~/.claude/settings.json）',
      type: 'checkbox',
      checked: claudeHook.isInstalled(),
      click: toggleClaudeHook
    },
    {
      label: walk.paused ? '讓牠散步' : '叫牠坐好',
      click: () => {
        walk.paused = !walk.paused;
        updateTray();
      }
    },
    { label: '叫牠回來（移到螢幕中間）', click: centerPet },
    {
      label: '角色',
      submenu: characterMenuItems()
    },
    { type: 'separator' },
    { label: '打開設定檔…', click: () => shell.openPath(CONFIG_PATH) },
    { label: '重新載入設定', click: reloadConfig },
    { label: '開機時自動啟動', type: 'checkbox', checked: app.getLoginItemSettings().openAtLogin, click: (m) => app.setLoginItemSettings({ openAtLogin: m.checked }) },
    { type: 'separator' },
    { label: '離開', role: 'quit' }
  ]);
}

let spriteInfo = { sprites: {}, reports: {}, order: [] };

// 設定檔指定的角色不存在或載入失敗時，改用資料夾裡第一個能用的
function currentCharacterId() {
  if (cfg.character && spriteInfo.sprites[cfg.character]) return cfg.character;
  return spriteInfo.order.find((id) => spriteInfo.sprites[id]) || null;
}

function characterMenuItems() {
  const current = currentCharacterId();
  const items = spriteInfo.order.length
    ? spriteInfo.order.map((id) =>
        spriteInfo.sprites[id]
          ? { label: id, type: 'radio', checked: id === current, click: () => setCharacter(id) }
          : { label: `${id}（無法載入，看檢查報告）`, enabled: false }
      )
    : [{ label: '資料夾裡還沒有角色圖', enabled: false }];
  return [
    ...items,
    { type: 'separator' },
    { label: '打開角色圖資料夾…', click: openCharactersFolder },
    { label: '重新載入並檢查角色圖…', click: () => reloadSprites(true) }
  ];
}

function reloadSprites(showReport) {
  try {
    sprites.ensureFolder();
  } catch (e) {
    console.error('[sprites] 無法建立角色圖資料夾', e.message);
  }
  spriteInfo = sprites.loadSprites(nativeImage, { autoAlign: cfg.spriteAutoAlign !== false });
  for (const [id, r] of Object.entries(spriteInfo.reports)) {
    for (const msg of [...r.errors, ...r.warnings]) console.log(`[sprites] ${id}: ${msg}`);
  }
  sendToPet('config', publicConfig());
  pushPanelState();
  if (!showReport) return;
  const hasError = Object.values(spriteInfo.reports).some((r) => r.errors.length);
  dialog.showMessageBox({
    type: hasError || !spriteInfo.order.length ? 'warning' : 'info',
    message: '角色圖檢查結果',
    detail: sprites.formatReport(spriteInfo)
  });
}

function openCharactersFolder() {
  try {
    sprites.ensureFolder();
  } catch (e) {
    return dialog.showErrorBox('Token Pet', `沒辦法建立 ${sprites.CHARACTERS_DIR}：${e.message}`);
  }
  shell.openPath(sprites.CHARACTERS_DIR);
}

function setCharacter(id) {
  cfg.character = id;
  sendToPet('config', publicConfig());
  pushPanelState();
  try {
    saveSetting('character', id);
  } catch (e) {
    dialog.showErrorBox('Token Pet', `角色已切換，但沒辦法寫入 ${CONFIG_PATH}：${e.message}`);
  }
}

function centerPet() {
  const wa = screen.getPrimaryDisplay().workArea;
  placePet(wa.x + wa.width / 2 - WIN_W / 2, wa.y + wa.height - PET_H);
  walk.target = null;
  walk.pauseUntil = Date.now() + 5000;
}

function reloadConfig() {
  cfg = loadConfig();
  spriteInfo = sprites.loadSprites(nativeImage, { autoAlign: cfg.spriteAutoAlign !== false });
  walk.paused = !cfg.wander;
  win.webContents.send('config', publicConfig());
  scheduleTimers();
  refreshUsage();
  startAgentWatcher();
}

function publicConfig() {
  const id = currentCharacterId();
  return { petScale: cfg.petScale, chatterSeconds: cfg.chatterSeconds, sprite: id ? spriteInfo.sprites[id] : null };
}

function scheduleTimers() {
  clearInterval(refreshTimer);
  refreshTimer = setInterval(refreshUsage, Math.max(1, cfg.refreshMinutes) * 60 * 1000);
}

// ---------- agent 動態 ----------
const AGENT_STATUS_ICON = { working: '⏳', done: '✅', ask: '❓', error: '⚠️', idle: '💤' };
const AGENT_STATUS_LABEL = { working: '執行中', done: '完成了', ask: '在等你回覆', error: '出錯了', idle: '閒置' };

function sendToPet(channel, data) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
}

function notifySystem(ev) {
  if (!cfg.agents.systemNotification || !Notification.isSupported()) return;
  const n = new Notification({
    title: `${AGENT_STATUS_ICON[ev.kind]} ${ev.project} · ${ev.providerName} ${AGENT_STATUS_LABEL[ev.kind]}`,
    subtitle: ev.model || '',
    body: ev.text || '',
    silent: !cfg.agents.sound
  });
  // 沒保留參照的話 Notification 可能被 GC，點擊事件就收不到
  liveNotifications.add(n);
  const release = () => liveNotifications.delete(n);
  n.on('click', () => {
    release();
    sendToPet('show-agents');
  });
  n.on('close', release);
  n.show();
}

function onAgentEvent(ev) {
  console.log(`[agents] ${ev.providerName} ${ev.model} ${ev.project} ${ev.kind}: ${ev.text}`);
  unreadAgentEvents += 1;
  sendToPet('agent-event', ev);
  notifySystem(ev);
  updateTray();
}

function startAgentWatcher() {
  if (watcher) watcher.stop();
  watcher = null;
  agentSessions = [];
  if (!cfg.agents.enabled) {
    sendToPet('agent-sessions', agentSessions);
    return;
  }
  watcher = new AgentWatcher({ ...defaultPaths(codexHome(cfg)), hookEventsFile: claudeHook.EVENTS_FILE });
  watcher.configure(cfg.agents);
  watcher.on('event', onAgentEvent);
  watcher.on('change', (list) => {
    agentSessions = list;
    sendToPet('agent-sessions', list);
    updateTray();
  });
  watcher.start();
}

function toggleClaudeHook(item) {
  try {
    if (item.checked) claudeHook.install();
    else claudeHook.uninstall();
  } catch (e) {
    dialog.showErrorBox('Token Pet', `沒辦法修改 ${claudeHook.settingsPath()}：${e.message}\n\n設定檔沒有被改動。`);
  }
  updateTray();
}

// ---------- window ----------
function createWindow() {
  const wa = screen.getPrimaryDisplay().workArea;
  win = new BrowserWindow({
    width: WIN_W,
    height: WIN_H,
    x: Math.round(wa.x + wa.width - WIN_W - 40),
    y: Math.round(wa.y + wa.height - WIN_H),
    transparent: true,
    frame: false,
    resizable: false,
    hasShadow: false,
    skipTaskbar: true,
    focusable: true,
    alwaysOnTop: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  win.setAlwaysOnTop(true, 'floating');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.setIgnoreMouseEvents(true, { forward: true });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.on('did-finish-load', () => {
    win.webContents.send('config', publicConfig());
    win.webContents.send('layout', { flipped: walk.flipped });
    if (lastUsage.claude || lastUsage.codex) win.webContents.send('usage', lastUsage);
    win.webContents.send('agent-sessions', agentSessions);
  });
}

// ---------- IPC ----------
let dragTimer = null;
// 游標相對於寵物區的位置；用寵物而非視窗當基準，拖曳中翻轉版面時寵物才會留在游標下
let dragOffset = { x: 0, y: 0 };

ipcMain.on('set-ignore', (_e, ignore) => {
  if (win && !walk.dragging) win.setIgnoreMouseEvents(!!ignore, { forward: true });
});

ipcMain.on('drag-start', () => {
  const c = screen.getCursorScreenPoint();
  const [wx, wy] = win.getPosition();
  dragOffset = { x: c.x - wx, y: c.y - petTopOf(wy) };
  walk.dragging = true;
  walk.target = null;
  win.setIgnoreMouseEvents(false);
  sendState('held', walk.lastDir);
  clearInterval(dragTimer);
  const dragStartedAt = Date.now();
  dragTimer = setInterval(() => {
    // safety net: never stay stuck in "held" if a mouseup got lost
    if (Date.now() - dragStartedAt > 20000) {
      clearInterval(dragTimer);
      walk.dragging = false;
      return;
    }
    const p = screen.getCursorScreenPoint();
    placePet(p.x - dragOffset.x, p.y - dragOffset.y);
  }, 16);
});

ipcMain.on('drag-end', () => {
  clearInterval(dragTimer);
  walk.dragging = false;
  walk.pauseUntil = Date.now() + 6000;
  sendState('idle', walk.lastDir);
});

ipcMain.on('refresh', refreshUsage);
ipcMain.on('context-menu', () => buildMenu().popup({ window: win }));
ipcMain.on('agents-read', () => {
  unreadAgentEvents = 0;
  updateTray();
});
ipcMain.on('panel-action', (e, action) => {
  if (!panel || e.sender !== panel.webContents) return;
  if (Object.prototype.hasOwnProperty.call(PANEL_ACTIONS, action)) PANEL_ACTIONS[action]();
});
ipcMain.on('panel-resize', (e, height) => {
  if (!panel || e.sender !== panel.webContents) return;
  const [, y] = panel.getPosition();
  const wa = screen.getDisplayMatching(panel.getBounds()).workArea;
  const maxH = wa.y + wa.height - y - 8;
  panel.setSize(PANEL_W, Math.min(Math.max(Math.round(Number(height) || 0), 120), maxH));
});

// ---------- lifecycle ----------
app.whenReady().then(() => {
  if (process.platform === 'darwin' && app.dock) app.dock.hide();
  // 面板的毛玻璃材質跟著系統外觀；固定深色才會和設計稿一致
  nativeTheme.themeSource = 'dark';
  reloadSprites(false);
  createWindow();
  createPanel();
  tray = new Tray(nativeImage.createEmpty());
  tray.setTitle(' 🥚 …');
  tray.on('click', togglePanel);
  tray.on('right-click', () => {
    hidePanel();
    tray.popUpContextMenu(buildMenu());
  });
  updateTray();
  setInterval(tick, 33);
  scheduleTimers();
  refreshUsage();
  startAgentWatcher();
  screen.on('display-removed', centerPet);
});

app.on('window-all-closed', () => app.quit());
