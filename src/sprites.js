// 讀取 ~/.token-pet/characters/ 裡的角色圖（<名稱>.png，節奏設定為同名 .json），檢查格式後提供給寵物視窗播放。
// 格式：透明 PNG，6 或 7 列（狀態）× N 欄（畫格），格子為正方形，依尺寸判斷是哪一種排法。
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { CONFIG_DIR } = require('./config');

const CHARACTERS_DIR = path.join(CONFIG_DIR, 'characters');
const PNG_RE = /\.png$/i;
// 角色數量上限：每張都要整張掃描檢查，太多會拖慢啟動
const MAX_CHARACTERS = 30;
// 列的排法：陣列順序就是圖上由上到下的列
const LAYOUTS = {
  6: ['idle', 'walk', 'held', 'sleep', 'happy', 'tired'],
  7: ['idle', 'walk', 'run', 'held', 'sleep', 'happy', 'tired']
};
const STATE_NAMES = { idle: '待機', walk: '走路', run: '跑步', held: '被抓起來', sleep: '睡覺', happy: '開心', tired: '沒力' };
const ROW_NAMES = LAYOUTS[6].map((k) => STATE_NAMES[k]);
// 跑步、被抓起來、開心都有離地的畫格，不對齊腳底
const GROUNDED_STATES = ['idle', 'walk', 'sleep', 'tired'];
const SIZE_STATES = ['idle', 'walk'];
const MAX_COLUMNS = 16;
const MAX_FILE_BYTES = 30 * 1024 * 1024;
const MAX_DIMENSION = 4096;
const SOLID_ALPHA = 32;
const CLEAR_ALPHA = 16;
const MAX_LISTED = 6;
// 自動對齊每格最多移動格子大小的 30%，超過多半是畫錯而不是飄移
const MAX_ALIGN_RATIO = 0.3;

const ALL_STATES = LAYOUTS[7];
const DEFAULT_FPS = { idle: 4, walk: 8, run: 12, held: 10, sleep: 3, happy: 10, tired: 4 };
const KEY_ALIASES = { 待機: 'idle', 走路: 'walk', 跑步: 'run', 被抓起來: 'held', 被抓: 'held', 睡覺: 'sleep', 開心: 'happy', 沒力: 'tired' };
// character.json 裡不是動作的設定鍵
const ROWS_KEYS = ['列數', 'rows'];
const FACING_KEYS = ['面向', 'facing'];
const MIN_FPS = 1;
const MAX_FPS = 30;
const MIN_HOLD_MS = 30;
const MAX_HOLD_MS = 5000;
const MAX_TIMING_BYTES = 64 * 1024;

function cellName(states, row, col) {
  return `${STATE_NAMES[states[row]]}第 ${col + 1} 格`;
}

function listCells(states, cells) {
  const names = cells.slice(0, MAX_LISTED).map((c) => cellName(states, c.row, c.col));
  return cells.length > MAX_LISTED ? `${names.join('、')} 等 ${cells.length} 格` : names.join('、');
}

// 回傳符合正方形格子的列數；指定 rows 時只檢查那一種
function detectRows(width, height, rows) {
  const fits = (n) => Number.isInteger(height / n) && Number.isInteger(width / (height / n)) && width / (height / n) >= 2 && width / (height / n) <= MAX_COLUMNS;
  if (rows) return fits(rows) ? rows : null;
  return [6, 7].find(fits) || null;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

// cx 是不透明像素的平均 x（重心），手腳擺動對它的影響比外框小
function cellBox(buf, width, cell, row, col) {
  let left = cell;
  let right = -1;
  let top = cell;
  let bottom = -1;
  let sumX = 0;
  let count = 0;
  for (let y = 0; y < cell; y++) {
    const rowStart = ((row * cell + y) * width + col * cell) * 4;
    for (let x = 0; x < cell; x++) {
      if (buf[rowStart + x * 4 + 3] <= SOLID_ALPHA) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
      sumX += x;
      count++;
    }
  }
  return right < 0 ? null : { left, right, top, bottom, height: bottom - top + 1, cx: sumX / count };
}

function clamp(v, limit) {
  return Math.max(-limit, Math.min(limit, v));
}

/**
 * 算出每格要位移多少（格子像素），讓所有格的重心對到同一條垂直線、
 * 著地動作的腳底對到同一條水平線。離地的列（被抓起來、開心）不調整上下。
 * @returns {number[][][]} offsets[row][col] = [dx, dy]
 */
function alignOffsets(boxes, states, columns, cell) {
  const offsets = Array.from({ length: states.length }, () => Array.from({ length: columns }, () => [0, 0]));
  if (!boxes.length) return offsets;
  const isGrounded = (b) => GROUNDED_STATES.includes(states[b.row]);
  const targetX = median(boxes.map((b) => b.cx));
  const grounded = boxes.filter(isGrounded);
  const targetBottom = grounded.length ? median(grounded.map((b) => b.bottom)) : null;
  const limit = cell * MAX_ALIGN_RATIO;
  for (const b of boxes) {
    const dx = clamp(targetX - b.cx, limit);
    const dy = targetBottom != null && isGrounded(b) ? clamp(targetBottom - b.bottom, limit) : 0;
    offsets[b.row][b.col] = [Math.round(dx * 10) / 10, Math.round(dy * 10) / 10];
  }
  return offsets;
}

/**
 * 分析 RGBA / BGRA 點陣圖（alpha 都在第 4 個位元組）。
 * @returns {{ errors: string[], warnings: string[], columns: number, cell: number }}
 */
/**
 * @param {{ autoAlign?: boolean, rows?: 6|7 }} [opts]  rows 由 character.json 的「列數」指定，省略時依尺寸判斷
 */
function analyzeSheet(buf, width, height, { autoAlign = true, rows } = {}) {
  const errors = [];
  const warnings = [];
  const notes = [];
  const rowCount = detectRows(width, height, rows);
  if (!rowCount) {
    const hint = rows ? `${rows} 列` : '6 列或 7 列';
    errors.push(`圖片 ${width}×${height} 切不成 ${hint}的正方形格子。格子大小 = 圖高 ÷ 列數，寬度要是格子大小的整數倍（例如 6 列 4 欄是 1024×1536、7 列 8 欄是 2048×1792）`);
    return { errors, warnings, notes, columns: 0, cell: 0, states: [] };
  }
  const states = LAYOUTS[rowCount];
  const cell = height / rowCount;
  const columns = width / cell;

  let clear = 0;
  for (let i = 3; i < buf.length; i += 4) if (buf[i] < CLEAR_ALPHA) clear++;
  const clearRatio = clear / (width * height);
  if (clearRatio < 0.2) {
    errors.push(`背景不是透明的（透明像素只佔 ${Math.round(clearRatio * 100)}%）。GPT 有時會畫出假的灰白棋盤格，請它輸出真正有 alpha 通道的 PNG`);
    return { errors, warnings, notes, columns, cell, states };
  }

  const boxes = [];
  const empty = [];
  const touching = [];
  for (let row = 0; row < states.length; row++) {
    for (let col = 0; col < columns; col++) {
      const box = cellBox(buf, width, cell, row, col);
      if (!box) {
        empty.push({ row, col });
        continue;
      }
      boxes.push({ row, col, ...box });
      if (box.left <= 1 || box.top <= 1 || box.right >= cell - 2 || box.bottom >= cell - 2) touching.push({ row, col });
    }
  }
  if (empty.length) warnings.push(`有空白的格子：${listCells(states, empty)}`);
  if (touching.length) warnings.push(`角色碰到格子邊緣，可能被切到或格線沒對齊：${listCells(states, touching)}`);

  const tolerance = Math.max(2, Math.round(cell * 0.05));
  const grounded = boxes.filter((b) => GROUNDED_STATES.includes(states[b.row]));
  const offsets = autoAlign ? alignOffsets(boxes, states, columns, cell) : null;
  if (offsets) {
    const flat = offsets.flat();
    const maxX = Math.round(Math.max(...flat.map(([dx]) => Math.abs(dx))));
    const maxY = Math.round(Math.max(...flat.map(([, dy]) => Math.abs(dy))));
    notes.push(maxX || maxY ? `已自動對齊：最多修正左右 ${maxX}px、上下 ${maxY}px（以 ${cell}px 格子計）` : '各格位置一致，不需要對齊');
  } else if (grounded.length) {
    const base = median(grounded.map((b) => b.bottom));
    const off = grounded.filter((b) => Math.abs(b.bottom - base) > tolerance);
    if (off.length) warnings.push(`腳底沒對齊（誤差超過 ${tolerance}px，播放時會上下跳）：${listCells(states, off)}`);
  }

  const sized = boxes.filter((b) => SIZE_STATES.includes(states[b.row]));
  if (sized.length) {
    const h = median(sized.map((b) => b.height));
    const odd = sized.filter((b) => Math.abs(b.height - h) / h > 0.2);
    if (odd.length) warnings.push(`角色大小不一致（和其他格差超過 20%）：${listCells(states, odd)}`);
  }
  return { errors, warnings, notes, columns, cell, states, offsets };
}

function defaultSequence(key, columns) {
  const ms = Math.round(1000 / DEFAULT_FPS[key]);
  return Array.from({ length: columns }, (_, col) => ({ col, ms }));
}

function isPlainObject(v) {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * 把 character.json 的內容轉成每個動作的播放序列 [{ col, ms }]（col 從 0 起算）。
 * 寫錯的部分略過並回報，其餘照常套用。
 */
function buildTiming(spec, columns, states = LAYOUTS[6]) {
  const timing = {};
  for (const key of states) timing[key] = defaultSequence(key, columns);
  const warnings = [];
  const customized = [];
  if (spec == null) return { timing, warnings, customized };
  if (!isPlainObject(spec)) {
    warnings.push('character.json 最外層要是 { } 物件，先用預設節奏');
    return { timing, warnings, customized };
  }

  for (const [rawKey, value] of Object.entries(spec)) {
    if (ROWS_KEYS.includes(rawKey) || FACING_KEYS.includes(rawKey)) continue;
    const key = KEY_ALIASES[rawKey] || (ALL_STATES.includes(rawKey) ? rawKey : null);
    if (!key) {
      warnings.push(`character.json 有不認得的動作「${rawKey}」，可用：${ALL_STATES.map((k) => STATE_NAMES[k]).join('、')}`);
      continue;
    }
    const name = STATE_NAMES[key];
    if (!states.includes(key)) {
      warnings.push(`這張圖沒有「${name}」這一列，「${name}」的設定已略過`);
      continue;
    }
    if (!isPlainObject(value)) {
      warnings.push(`「${name}」的設定要是 { } 物件，已略過`);
      continue;
    }

    let fps = DEFAULT_FPS[key];
    if (value.fps != null) {
      const n = Number(value.fps);
      if (n >= MIN_FPS && n <= MAX_FPS) fps = n;
      else warnings.push(`「${name}」的 fps 要在 ${MIN_FPS}～${MAX_FPS} 之間，先用預設 ${fps}`);
    }

    let frames = Array.from({ length: columns }, (_, i) => i + 1);
    if (value.frames != null) {
      if (!Array.isArray(value.frames)) {
        warnings.push(`「${name}」的 frames 要是陣列，例如 [1, 2, 3, 2]`);
      } else {
        const valid = value.frames.filter((n) => Number.isInteger(n) && n >= 1 && n <= columns);
        if (valid.length !== value.frames.length) warnings.push(`「${name}」的 frames 只能填 1～${columns}，已略過無效的值`);
        if (valid.length) frames = valid;
      }
    }

    const hold = {};
    if (value.hold != null) {
      if (!isPlainObject(value.hold)) {
        warnings.push(`「${name}」的 hold 要是物件，例如 { "3": 300 }`);
      } else {
        for (const [k, v] of Object.entries(value.hold)) {
          const col = Number(k);
          const ms = Number(v);
          if (!Number.isInteger(col) || col < 1 || col > columns) warnings.push(`「${name}」的 hold 格數「${k}」不在 1～${columns} 之間，已略過`);
          else if (!(ms >= MIN_HOLD_MS && ms <= MAX_HOLD_MS)) warnings.push(`「${name}」第 ${col} 格的 hold 要在 ${MIN_HOLD_MS}～${MAX_HOLD_MS} 毫秒之間，已略過`);
          else hold[col] = Math.round(ms);
        }
      }
    }

    const baseMs = Math.round(1000 / fps);
    timing[key] = frames.map((n) => ({ col: n - 1, ms: hold[n] || baseMs }));
    customized.push(name);
  }
  return { timing, warnings, customized };
}

function readTimingSpec(file) {
  if (!fs.existsSync(file)) return { spec: null };
  if (fs.statSync(file).size > MAX_TIMING_BYTES) return { spec: null, error: 'character.json 太大（上限 64KB），先用預設節奏' };
  try {
    return { spec: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (e) {
    return { spec: null, error: `character.json 格式錯誤（${e.message}），先用預設節奏。JSON 不能有註解或結尾多餘的逗號` };
  }
}

function listCharacterFiles(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((f) => PNG_RE.test(f) && !f.startsWith('.'));
  } catch (_) {}
  return names
    .sort((a, b) => a.localeCompare(b, 'zh-Hant'))
    .slice(0, MAX_CHARACTERS)
    .map((f) => ({ id: f.replace(PNG_RE, ''), file: path.join(dir, f) }));
}

function loadOne(nativeImage, id, file, dir, autoAlign) {
  const report = { file, errors: [], warnings: [], notes: [], columns: 0, cell: 0 };
  const st = fs.statSync(file);
  if (st.size > MAX_FILE_BYTES) {
    report.errors.push(`檔案太大（${Math.round(st.size / 1024 / 1024)}MB），上限 30MB`);
    return { report };
  }
  const img = nativeImage.createFromPath(file);
  if (img.isEmpty()) {
    report.errors.push('讀不出圖片，請確認是 PNG 檔');
    return { report };
  }
  const { width, height } = img.getSize();
  if (width > MAX_DIMENSION || height > MAX_DIMENSION) {
    report.errors.push(`圖片太大（${width}×${height}），長寬上限 ${MAX_DIMENSION}px`);
    return { report };
  }
  // 先讀節奏設定：裡面的「列數」會影響怎麼切圖
  const { spec, error } = readTimingSpec(path.join(dir, `${id}.json`));
  const rows = rowsFromSpec(spec, report);
  const facesLeft = facingFromSpec(spec, report);
  Object.assign(report, analyzeSheet(img.toBitmap(), width, height, { autoAlign, rows }));
  if (error) report.warnings.push(error);
  if (report.errors.length) return { report };

  const { timing, warnings, customized } = buildTiming(spec, report.columns, report.states);
  report.warnings.push(...warnings);
  if (customized.length) report.notes.push(`節奏：${id}.json 自訂了${customized.join('、')}`);
  return {
    report,
    sprite: {
      name: id,
      // 換檔後 URL 要變，renderer 才不會拿到快取的舊圖
      url: `${pathToFileURL(file).href}?v=${Math.round(st.mtimeMs)}`,
      columns: report.columns,
      cell: report.cell,
      rows: Object.fromEntries(report.states.map((k, i) => [k, i])),
      offsets: report.offsets || null,
      facesLeft,
      timing
    }
  };
}

// 圖裡角色面向哪邊；預設面向右邊
function facingFromSpec(spec, report) {
  if (!isPlainObject(spec)) return false;
  const key = FACING_KEYS.find((k) => spec[k] != null);
  if (!key) return false;
  const v = String(spec[key]).trim().toLowerCase();
  if (v === '左' || v === 'left') return true;
  if (v === '右' || v === 'right') return false;
  report.warnings.push(`「${key}」只能填「左」或「右」，改用預設（面向右邊）`);
  return false;
}

function rowsFromSpec(spec, report) {
  if (!isPlainObject(spec)) return undefined;
  const key = ROWS_KEYS.find((k) => spec[k] != null);
  if (!key) return undefined;
  const n = Number(spec[key]);
  if (n === 6 || n === 7) return n;
  report.warnings.push(`「${key}」只能填 6 或 7，改用尺寸自動判斷`);
  return undefined;
}

/**
 * @param {Electron.NativeImage} nativeImage  由 main process 傳入，讓本模組不直接依賴 electron
 * @returns {{ sprites: Object<string, object>, reports: Object<string, object>, order: string[] }}
 *   order 是資料夾裡所有角色的名稱（含載入失敗的），依名稱排序
 */
function loadSprites(nativeImage, { autoAlign = true, dir = CHARACTERS_DIR } = {}) {
  const sprites = {};
  const reports = {};
  const order = [];
  for (const { id, file } of listCharacterFiles(dir)) {
    order.push(id);
    try {
      const { report, sprite } = loadOne(nativeImage, id, file, dir, autoAlign);
      reports[id] = report;
      if (sprite) sprites[id] = sprite;
    } catch (e) {
      reports[id] = { file, errors: [`讀取失敗：${e.message}`], warnings: [], notes: [] };
    }
  }
  return { sprites, reports, order };
}

function formatReport({ reports, order }, dir = CHARACTERS_DIR) {
  const lines = [];
  if (!order.length) lines.push('資料夾裡還沒有角色圖。把 sprite sheet（.png）直接放進資料夾，檔名就是角色名稱。');
  for (const id of order) {
    const r = reports[id];
    if (r.errors.length) lines.push(`${id}：❌ 沒有載入`);
    else lines.push(`${id}：✅ 已載入（${r.states.length} 列${r.states.includes('run') ? '，含跑步' : ''}，每列 ${r.columns} 格，格子 ${r.cell}px）`);
    for (const e of r.errors) lines.push(`   • ${e}`);
    for (const w of r.warnings) lines.push(`   ⚠️ ${w}`);
    for (const n of r.notes || []) lines.push(`   ↔︎ ${n}`);
  }
  lines.push('', `資料夾：${dir}`);
  return lines.join('\n');
}

const GUIDE = `把角色的 sprite sheet（.png）直接放進這個資料夾，檔名就是角色名稱，例如：
  手套魚.png
  手套魚.json   （選用，調整動作節奏）

選角色：右鍵寵物 → 角色，或選單列面板的「切換角色」。
放好或改完後：右鍵寵物 → 角色 → 重新載入並檢查角色圖…

格式：透明背景 PNG，6 或 7 列 × N 欄的正方形格子，格子大小 = 圖高 ÷ 列數。
  6 列：待機、走路、被抓起來、睡覺、開心、沒力（例如 1024×1536 = 每列 4 格、每格 256px）
  7 列：待機、走路、跑步、被抓起來、睡覺、開心、沒力（例如 2048×1792 = 每列 8 格、每格 256px）
有跑步列的角色，去比較遠的地方時偶爾會用跑的。角色面向右邊，腳底對齊同一條線。
尺寸剛好兩種都切得通時會當成 6 列，可在 .json 加 "列數": 7 指定。

節奏設定（與圖片同名的 .json）：
{
  "待機": { "fps": 4, "frames": [1, 1, 1, 2, 3, 2], "hold": { "3": 100 } },
  "走路": { "fps": 10 },
  "開心": { "hold": { "3": 300 } }
}
  fps     這個動作的基本速度（每秒幾格，1～30）
  frames  播放順序，格數從 1 開始，可以重複或跳過
  hold    某一格停留幾毫秒（30～5000），例如眨眼那格快速帶過、跳到最高點停久一點
動作名稱：待機、走路、跑步、被抓起來、睡覺、開心、沒力。沒寫到的動作用預設節奏。
`;

function ensureFolder() {
  fs.mkdirSync(CHARACTERS_DIR, { recursive: true });
  // 說明檔是程式產生的，內容更新時直接覆寫
  const guide = path.join(CHARACTERS_DIR, '放圖說明.txt');
  if (!fs.existsSync(guide) || fs.readFileSync(guide, 'utf8') !== GUIDE) fs.writeFileSync(guide, GUIDE);
}

module.exports = { analyzeSheet, buildTiming, loadSprites, formatReport, ensureFolder, CHARACTERS_DIR, ROW_NAMES };
