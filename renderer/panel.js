/* global pet, TPViews */
const { el, icon, appendUsage, agentRow, fmtClock } = TPViews;
const $ = (id) => document.getElementById(id);
const MAX_AGENTS = 8;

let state = null;
let refreshing = false;

function renderAgents() {
  const head = $('agents-head');
  head.replaceChildren(icon('agents'), el('span', '', 'Agent 動態'));
  if (state.unread) head.appendChild(el('span', 'tp-chip alert', `${state.unread} 則新通知`));

  const list = $('agents-list');
  list.replaceChildren();
  if (!state.agentsEnabled) return list.appendChild(el('div', 'tp-empty', 'Agent 提醒已關閉（設定檔 agents.enabled）'));
  if (!state.agents.length) return list.appendChild(el('div', 'tp-empty', '最近 3 小時沒有 agent 在跑'));
  for (const s of state.agents.slice(0, MAX_AGENTS)) {
    list.appendChild(agentRow({ ...s, at: s.status === 'working' ? 0 : s.updatedAt }));
  }
}

// 視窗高度跟著內容走。面板被螢幕高度限制時 Agent 列表會被壓縮，
// 所以要把列表被藏起來的部分加回去，才是內容原本需要的高度
function reportHeight() {
  const list = $('agents-list');
  const natural = $('panel').getBoundingClientRect().height - list.clientHeight + list.scrollHeight;
  pet.panelResize(Math.ceil(natural));
}

function render() {
  if (!state) return;
  const usage = $('usage');
  usage.replaceChildren();
  if (!appendUsage(usage, state.usage)) {
    const sec = el('section', 'tp-section');
    sec.appendChild(el('div', 'tp-empty', state.usageLoaded ? 'Claude 和 Codex 都被關掉了' : '讀取額度中…'));
    usage.appendChild(sec);
  }
  renderAgents();
  $('command-hint').textContent = state.commandHint || '';
  $('walk-label').textContent = state.walkPaused ? '讓牠散步' : '叫牠坐好';
  $('character-name').textContent = state.characterName || '還沒有角色';
  $('updated-at').textContent = refreshing ? '更新中…' : state.updatedAt ? `${fmtClock(state.updatedAt)} 更新` : '';
  requestAnimationFrame(reportHeight);
}

document.querySelectorAll('[data-action]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const action = btn.dataset.action;
    if (action === 'refresh') {
      refreshing = true;
      render();
    }
    pet.panelAction(action);
  });
});

pet.on('panel-state', (s) => {
  if (state && s.updatedAt !== state.updatedAt) refreshing = false;
  state = s;
  render();
});

// 倒數與「幾分鐘前」需要定期重算
setInterval(render, 30000);
