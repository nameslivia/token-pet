// 解析 `claude -p --output-format stream-json --verbose` 的每一行，更新任務狀態。
// 純函式、不碰 I/O，方便測試。

const MAX_RESULT_CHARS = 20000;
const MAX_ACTIVITY_CHARS = 160;

function oneLine(text, max = MAX_ACTIVITY_CHARS) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function baseName(p) {
  const s = String(p || '');
  return s.slice(s.lastIndexOf('/') + 1) || s;
}

// 把工具呼叫濃縮成一行「正在做什麼」
function describeTool(name, input = {}) {
  switch (name) {
    case 'Read':
      return `讀 ${baseName(input.file_path)}`;
    case 'Write':
      return `寫入 ${baseName(input.file_path)}`;
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return `修改 ${baseName(input.file_path || input.notebook_path)}`;
    case 'Bash':
      return `執行 ${oneLine(input.description || input.command, 80)}`;
    case 'Grep':
    case 'Glob':
      return `搜尋 ${oneLine(input.pattern, 60)}`;
    case 'WebSearch':
      return `上網查 ${oneLine(input.query, 60)}`;
    case 'WebFetch':
      return `讀網頁 ${oneLine(input.url, 60)}`;
    case 'Task':
    case 'Agent':
      return `派子代理：${oneLine(input.description, 60)}`;
    case 'TodoWrite':
      return '更新待辦清單';
    default:
      return name.startsWith('mcp__') ? `使用 ${name.split('__').slice(1).join(' · ')}` : `使用 ${name}`;
  }
}

function modelShort(model) {
  const m = String(model || '').match(/claude-(opus|sonnet|haiku|fable)-(\d+)-(\d+)/i);
  if (!m) return model || '';
  return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}.${m[3]}`;
}

function describeDenial(d) {
  const input = (d && d.tool_input) || {};
  const detail = input.command || input.file_path || input.url || '';
  return detail ? `${d.tool_name}(${oneLine(detail, 80)})` : String((d && d.tool_name) || '?');
}

// task 是一般物件；回傳 true 表示有值得推給畫面的變化
function applyStreamEvent(task, j) {
  if (!j || typeof j !== 'object') return false;
  if (j.session_id && !task.sessionId) task.sessionId = j.session_id;

  if (j.type === 'system' && j.subtype === 'init') {
    task.sessionId = j.session_id || task.sessionId;
    if (j.model) task.model = modelShort(j.model);
    task.activity = '開始思考…';
    return true;
  }

  if (j.type === 'assistant' && j.message && !j.parent_tool_use_id) {
    if (j.message.model) task.model = modelShort(j.message.model);
    let changed = false;
    for (const c of j.message.content || []) {
      if (c.type === 'tool_use') {
        task.activity = describeTool(c.name, c.input);
        task.steps = (task.steps || 0) + 1;
        changed = true;
      } else if (c.type === 'text' && c.text && c.text.trim()) {
        task.activity = oneLine(c.text);
        task.lastText = c.text;
        changed = true;
      }
    }
    return changed;
  }

  if (j.type === 'result') {
    const denials = Array.isArray(j.permission_denials) ? j.permission_denials.map(describeDenial) : [];
    task.status = j.is_error || j.subtype !== 'success' ? 'error' : 'done';
    task.result = String(j.result || task.lastText || (task.status === 'error' ? `執行失敗（${j.subtype || '未知原因'}）` : '')).slice(0, MAX_RESULT_CHARS);
    task.denials = [...new Set(denials)];
    task.costUsd = typeof j.total_cost_usd === 'number' ? j.total_cost_usd : task.costUsd;
    task.durationMs = j.duration_ms || task.durationMs;
    task.activity = oneLine(task.result);
    return true;
  }

  return false;
}

module.exports = { applyStreamEvent, describeTool, modelShort, oneLine };
