// 把 Claude Code transcript / Codex rollout 的單行紀錄轉成 session 狀態。
// 狀態：working | done | ask | error | idle；done / ask / error 會附帶 signal 供 watcher 判斷是否要提醒。
const path = require('path');

const ASK_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);
const SIGNAL_STATUSES = new Set(['done', 'ask', 'error']);

function newSession(provider, file) {
  return { provider, file, cwd: '', headless: false, status: 'idle', signal: null, updatedAt: 0, lastText: '', model: '', effort: '' };
}

function titleCase(word) {
  return word ? word[0].toUpperCase() + word.slice(1) : '';
}

// claude-opus-5-5 → Opus 5.5；claude-3-5-sonnet-20241022 → Sonnet 3.5；gpt-6.2-sol → GPT-6.2 Sol
function modelName(model) {
  const id = String(model || '').replace(/\[.*\]$/, '').trim();
  if (!id) return '';
  let m = id.match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/);
  if (m) return `${titleCase(m[1])} ${m[2]}${m[3] ? `.${m[3]}` : ''}`;
  m = id.match(/^claude-(\d+)(?:-(\d{1,2}))?-([a-z]+)(?:-\d{8})?$/);
  if (m) return `${titleCase(m[3])} ${m[1]}${m[2] ? `.${m[2]}` : ''}`;
  m = id.match(/^gpt-([\d.]+)(?:-(.+))?$/i);
  if (m) return `GPT-${m[1]}${m[2] ? ` ${m[2].split('-').map(titleCase).join(' ')}` : ''}`;
  return id;
}

function effortName(effort) {
  const e = String(effort || '').trim().toLowerCase();
  if (!e) return '';
  return e.startsWith('x') ? `X${titleCase(e.slice(1))}` : titleCase(e);
}

function modelLabel(s) {
  return [modelName(s.model), effortName(s.effort)].filter(Boolean).join(' ');
}

// Claude 的 scratchpad 路徑長這樣：/private/tmp/claude-501/-Users-me-project-TIGF/<session>/scratchpad/wt-T04
// 專案名稱藏在編碼過的資料夾名；若專案名本身含 "-" 只能取到最後一段
const SCRATCHPAD_RE = /\/claude-\d+\/(-[^/]+)\/[^/]+\/scratchpad(?:\/(.+))?$/;

// 專案底下隱藏工作目錄裡的任務，例如 TIGF/.sec_work/reviews/T03_r1，只看最後一段會不知道是哪個專案
const HIDDEN_WORKDIR_RE = /\/([^/.][^/]*)\/\.[^/]+(?:\/[^/]+)*\/([^/.][^/]*)$/;

function projectName(cwd) {
  if (!cwd) return '未知專案';
  const m = cwd.match(SCRATCHPAD_RE);
  if (m) {
    const base = m[1].split('-').filter(Boolean).pop();
    return m[2] ? `${base}/${path.basename(m[2])}` : base;
  }
  const h = cwd.match(HIDDEN_WORKDIR_RE);
  if (h) return `${h[1]}/${h[2]}`;
  const base = path.basename(cwd);
  // 工作目錄本身就是隱藏資料夾時，帶上所屬專案
  return base.startsWith('.') ? `${path.basename(path.dirname(cwd))}/${base}` : base;
}

function cleanText(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`#>]+/g, '')
    .replace(/^\s*[-•]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function lastLine(text) {
  const lines = String(text || '')
    .split('\n')
    .map((l) => cleanText(l))
    .filter(Boolean);
  return lines.length ? lines[lines.length - 1] : '';
}

// 結尾 emoji 或括號不影響判斷，例如「要我順便改嗎？🙂」
function looksLikeQuestion(text) {
  return /[?？]\s*[^\p{L}\p{N}?？]*$/u.test(lastLine(text));
}

function excerpt(text, max = 140) {
  const t = cleanText(text);
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

// 訊息視窗看的全文：保留換行和程式碼，只去掉多餘空行，太長才截
function fullText(text, max = 8000) {
  const t = String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function setStatus(s, status, key, text) {
  s.status = status;
  if (key != null && SIGNAL_STATUSES.has(status)) {
    const shown = status === 'ask' && looksLikeQuestion(text) ? lastLine(text) : text;
    s.signal = { kind: status, key: String(key), text: excerpt(shown), full: fullText(text), at: s.updatedAt };
  }
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && b.text)
    .map((b) => b.text)
    .join('\n');
}

function askToolText(block) {
  const input = block.input || {};
  if (block.name === 'ExitPlanMode') return '計畫寫好了，等你確認要不要開始做';
  const q = Array.isArray(input.questions) && input.questions[0];
  return (q && q.question) || input.question || '有問題要問你';
}

function applyClaudeEntry(s, j) {
  if (!j || (j.type !== 'user' && j.type !== 'assistant')) return;
  // sidechain 是 subagent 的對話，主 session 還沒結束
  if (j.isSidechain || j.isMeta) return;
  if (j.cwd) s.cwd = j.cwd;
  if (j.entrypoint) s.headless = /^sdk/.test(j.entrypoint);
  s.updatedAt = Date.parse(j.timestamp) || Date.now();
  const msg = j.message || {};

  if (j.type === 'user') {
    if (/^\[Request interrupted/.test(textOf(msg.content).trim())) return setStatus(s, 'idle');
    return setStatus(s, 'working');
  }

  // <synthetic> 是 Claude Code 自己產生的錯誤訊息，不是真的模型
  if (msg.model && msg.model !== '<synthetic>') s.model = msg.model;
  if (j.effort) s.effort = j.effort;
  const blocks = Array.isArray(msg.content) ? msg.content : [];
  const text = textOf(blocks);
  if (text) s.lastText = text;
  const ask = blocks.find((b) => b && b.type === 'tool_use' && ASK_TOOLS.has(b.name));
  if (ask) return setStatus(s, 'ask', j.uuid, askToolText(ask));
  if (msg.stop_reason === 'end_turn') {
    // 最後一個 text block 有時跟 end_turn 分在不同行
    const finalText = text || s.lastText;
    return setStatus(s, looksLikeQuestion(finalText) ? 'ask' : 'done', j.uuid, finalText || '這一輪做完了');
  }
  setStatus(s, 'working');
}

const CODEX_LIFECYCLE = new Set(['task_started', 'task_complete', 'turn_aborted']);

function applyCodexEntry(s, j) {
  if (!j) return;
  const p = j.payload || {};
  if (j.type === 'session_meta') {
    if (p.cwd) s.cwd = p.cwd;
    s.headless = p.source === 'exec' || p.originator === 'codex_exec';
    return;
  }
  if (j.type === 'turn_context') {
    if (p.cwd) s.cwd = p.cwd;
    if (p.model) s.model = p.model;
    if (p.effort) s.effort = p.effort;
  }
  if (j.type !== 'event_msg' && j.type !== 'response_item') return;
  const ts = Date.parse(j.timestamp) || Date.now();
  if (j.type === 'response_item' || !CODEX_LIFECYCLE.has(p.type)) {
    // 長任務第一次讀檔時「task_started」可能落在讀取範圍外，中途的工具呼叫也算在執行中；
    // 但結束或中斷後偶爾還有尾巴事件，不能因此改回執行中
    if (s.status === 'working' || !s.updatedAt) {
      s.updatedAt = ts;
      setStatus(s, 'working');
    }
    return;
  }
  if (p.type === 'task_started') {
    s.updatedAt = ts;
    setStatus(s, 'working');
  } else if (p.type === 'task_complete') {
    s.updatedAt = ts;
    const key = p.turn_id || ts;
    if (p.error) return setStatus(s, 'error', key, (p.error && p.error.message) || '執行失敗');
    const text = p.last_agent_message || '';
    setStatus(s, looksLikeQuestion(text) ? 'ask' : 'done', key, text || '這一輪做完了');
  } else if (p.type === 'turn_aborted') {
    s.updatedAt = ts;
    setStatus(s, 'idle');
  }
}

module.exports = {
  newSession,
  projectName,
  modelName,
  modelLabel,
  applyClaudeEntry,
  applyCodexEntry,
  looksLikeQuestion,
  excerpt,
  fullText,
  SIGNAL_STATUSES
};
