/* global pet, TPViews */
// 指令視窗：選專案 → 輸入指令 → main 在那個資料夾裡跑 claude -p。
// 任務文字都是外部內容，一律用 textContent。
const { el, icon, fmtAgo } = TPViews;
const $ = (id) => document.getElementById(id);

const STATUS = { working: '執行中', done: '完成', error: '出錯了', stopped: '已停止' };
const PERMISSION_HINT = {
  acceptEdits: '可以改這個專案裡的檔案',
  default: '只能讀，修改和指令會被擋下',
  plan: '只規劃、不動手',
  bypassPermissions: '⚠️ 什麼都能做'
};
const LAST_CWD_KEY = 'tp.lastCwd';

let state = { tasks: [], projects: [], permissionMode: 'acceptEdits', claudeFound: true, triggerHint: '' };
let resumeOf = null;
let openId = null;
let sending = false;

function storageGet(k) {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
}
function storageSet(k, v) {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* 私密模式或被清掉都沒關係 */
  }
}

function tildify(p) {
  return state.home && p.startsWith(state.home) ? `~${p.slice(state.home.length)}` : p;
}

function renderProjects() {
  const sel = $('project');
  const current = sel.value || storageGet(LAST_CWD_KEY) || '';
  sel.replaceChildren();
  const cwds = state.projects.map((p) => p.cwd);
  if (current && !cwds.includes(current)) cwds.unshift(current);
  for (const cwd of cwds) {
    const p = state.projects.find((x) => x.cwd === cwd);
    const opt = el('option', '', `${p ? p.label : cwd.split('/').pop()}  —  ${tildify(cwd)}`);
    opt.value = cwd;
    sel.appendChild(opt);
  }
  if (!cwds.length) {
    const opt = el('option', '', '先按「選資料夾…」選一個專案');
    opt.value = '';
    sel.appendChild(opt);
  }
  sel.value = cwds.includes(current) ? current : cwds[0] || '';
}

function setResume(task) {
  resumeOf = task ? task.id : null;
  $('resume').classList.toggle('hidden', !task);
  $('resume-text').textContent = task ? task.prompt : '';
  if (task) {
    $('project').value = task.cwd;
    $('prompt').placeholder = '接著問什麼？';
  } else {
    $('prompt').placeholder = '要我做什麼？（Enter 送出，Shift+Enter 換行）';
  }
  $('project').disabled = !!task;
  $('prompt').focus();
}

function renderHint() {
  const left = state.claudeFound
    ? `權限：${PERMISSION_HINT[state.permissionMode] || state.permissionMode}${state.triggerHint ? ` · ${state.triggerHint} 叫出` : ''}`
    : '';
  $('hint-left').textContent = left;
  if (!state.claudeFound) showError('找不到 claude CLI：請安裝 Claude Code，或在設定檔 commander.claudePath 指定路徑');
}

function showError(msg) {
  $('error').textContent = msg || '';
}

function taskMeta(t) {
  const parts = [STATUS[t.status] || t.status];
  if (t.status === 'working') {
    if (t.steps) parts.push(`${t.steps} 步`);
  } else if (t.endedAt) {
    parts.push(fmtAgo(t.endedAt));
  }
  if (typeof t.costUsd === 'number' && t.costUsd > 0) parts.push(`$${t.costUsd.toFixed(2)}`);
  return parts.join(' · ');
}

function button(label, onClick, cls = '') {
  const b = el('button', `cmd-btn ${cls}`, label);
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    onClick();
  });
  return b;
}

function taskRow(t) {
  const row = el('div', `task tp-agent is-${t.status}${openId === t.id ? ' open' : ''}`);
  const top = el('div', 'tp-agent-top');
  const name = t.resumeOf ? `${t.project} ↩︎` : t.project;
  top.append(el('span', 'tp-dot'), el('span', 'tp-agent-name', name), el('span', 'tp-agent-meta', taskMeta(t)));
  row.append(top, el('div', 'task-prompt', t.prompt));
  // 展開時下方會顯示完整結果，就不再重複一行摘要
  const showActivity = t.status === 'working' || openId !== t.id || !t.result;
  if (showActivity && t.activity) row.appendChild(el('div', 'task-activity', t.activity));

  if (openId === t.id) {
    const detail = el('div', 'task-detail');
    if (t.result) detail.appendChild(el('div', 'task-result', t.result));
    if (t.denials && t.denials.length) {
      const d = el('div', 'task-denials', '這些動作被權限擋下了：');
      for (const x of t.denials) {
        d.appendChild(document.createElement('br'));
        d.appendChild(el('code', '', `• ${x}`));
      }
      detail.appendChild(d);
    }
    const actions = el('div', 'task-actions');
    if (t.status === 'working') actions.appendChild(button('停止', () => pet.commandStop(t.id), 'danger'));
    else if (t.sessionId) actions.appendChild(button('追問', () => setResume(t)));
    actions.appendChild(button('打開資料夾', () => pet.commandOpenDir(t.cwd)));
    if (t.status !== 'working') actions.appendChild(button('刪除紀錄', () => pet.commandRemove(t.id)));
    detail.appendChild(actions);
    row.appendChild(detail);
  }

  row.addEventListener('click', () => {
    if (window.getSelection().toString()) return; // 正在選取結果文字時不收合
    openId = openId === t.id ? null : t.id;
    renderTasks();
  });
  return row;
}

function renderTasks() {
  const box = $('tasks');
  box.replaceChildren();
  if (!state.tasks.length) {
    const empty = el('div', 'tp-section tp-empty');
    empty.textContent = '還沒有任務。選好專案、打一句話，我就叫 Claude Code 在那個資料夾裡開工。';
    box.appendChild(empty);
    return;
  }
  for (const t of state.tasks) box.appendChild(taskRow(t));
}

function render() {
  renderProjects();
  renderHint();
  renderTasks();
  if (resumeOf && !state.tasks.some((t) => t.id === resumeOf)) setResume(null);
}

async function send() {
  if (sending) return;
  const prompt = $('prompt').value.trim();
  const cwd = $('project').value;
  if (!prompt) return;
  if (!cwd) return showError('先選一個專案資料夾');
  sending = true;
  $('prompt').disabled = true;
  showError('');
  try {
    const r = await pet.commandRun({ cwd, prompt, resumeOf });
    if (!r || !r.ok) return showError((r && r.error) || '送出失敗');
    storageSet(LAST_CWD_KEY, cwd);
    $('prompt').value = '';
    openId = r.task.id;
    setResume(null);
  } finally {
    sending = false;
    $('prompt').disabled = false;
    $('prompt').focus();
  }
}

$('prompt').addEventListener('keydown', (e) => {
  // 中文輸入法選字中按 Enter 不送出
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send();
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (resumeOf) return setResume(null);
    pet.commandHide();
  }
});
$('resume-clear').addEventListener('click', () => setResume(null));
$('project').addEventListener('change', () => storageSet(LAST_CWD_KEY, $('project').value));
$('pick-dir').addEventListener('click', async () => {
  const cwd = await pet.commandPickDir();
  if (!cwd) return;
  storageSet(LAST_CWD_KEY, cwd);
  if (!state.projects.some((p) => p.cwd === cwd)) state.projects.unshift({ cwd, label: cwd.split('/').pop() });
  renderProjects();
  $('project').value = cwd;
  $('prompt').focus();
});

$('project-icon').replaceWith(icon('claude'));

pet.on('command-state', (s) => {
  state = s;
  render();
});
pet.on('command-focus', ({ taskId } = {}) => {
  if (state.claudeFound) showError('');
  if (taskId) {
    openId = taskId;
    renderTasks();
  }
  $('prompt').focus();
  $('prompt').select();
});

setInterval(renderTasks, 30000);
