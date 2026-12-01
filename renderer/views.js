// 選單列面板與寵物卡片共用的畫面元件。
// 錯誤訊息與 agent 回覆屬外部文字，一律以 textContent 放入；innerHTML 只用於下方固定的圖示字串。
(function () {
  const ICONS = {
    claude:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"><path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4"/></svg>',
    codex:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="4"/><path d="m8 10 3 2-3 2M13 15h3"/></svg>',
    agents:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 3 5 14h6l-1 7 8-11h-6l1-7z"/></svg>'
  };
  const NAMES = { claude: 'Claude', codex: 'Codex' };
  const STATUS_LABEL = { working: '執行中', done: '完成了', ask: '等你回覆', error: '出錯了', idle: '閒置' };

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }

  function icon(name) {
    const span = el('span', `tp-icon ${name}`);
    span.innerHTML = ICONS[name] || '';
    return span;
  }

  function fmtCountdown(ts) {
    const ms = ts - Date.now();
    if (ms <= 0) return '已重置';
    const m = Math.max(1, Math.round(ms / 60000));
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h ${m % 60}m`;
    return `${Math.floor(h / 24)}d ${h % 24}h`;
  }

  function fmtAgo(ts) {
    const m = Math.round((Date.now() - ts) / 60000);
    if (m < 1) return '剛剛';
    if (m < 60) return `${m} 分鐘前`;
    return `${Math.floor(m / 60)} 小時前`;
  }

  function fmtClock(ts) {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function levelClass(used) {
    if (used >= 90) return 'crit';
    if (used >= 70) return 'warn';
    return '';
  }

  function meter(w) {
    const used = Math.round(w.usedPct);
    const row = el('div', 'tp-meter');
    const top = el('div', 'tp-meter-top');
    const label = el('span', 'tp-label', w.label);
    const countdown = w.resetsAt ? fmtCountdown(w.resetsAt) : w.rolledOver ? '已重置' : '';
    if (countdown) label.appendChild(el('span', 'tp-dim', countdown));
    top.append(label, el('span', 'tp-value', `已用 ${used}%`));
    const bar = el('div', 'tp-bar');
    const fill = el('i', levelClass(used));
    fill.style.width = `${Math.min(100, Math.max(0, used))}%`;
    bar.appendChild(fill);
    row.append(top, bar);
    return row;
  }

  function usageSection(u, provider) {
    const sec = el('section', 'tp-section');
    const head = el('div', 'tp-head');
    head.append(icon(provider), el('span', '', u.name || NAMES[provider]));
    if (u.ok && u.plan) head.appendChild(el('span', 'tp-chip', u.plan));
    sec.appendChild(head);
    if (!u.ok) {
      sec.appendChild(el('div', 'tp-error', u.error));
      return sec;
    }
    for (const w of u.windows) sec.appendChild(meter(w));
    if (provider === 'codex' && u.snapshotAt) sec.appendChild(el('div', 'tp-note', `最後一次 Codex 回報 ${fmtClock(u.snapshotAt)}`));
    return sec;
  }

  // 依序放入各家額度區塊，中間用分隔線隔開；回傳是否有任何區塊
  function appendUsage(container, usage) {
    let count = 0;
    for (const provider of ['claude', 'codex']) {
      const u = usage && usage[provider];
      if (!u) continue;
      if (count++) container.appendChild(el('div', 'tp-sep'));
      container.appendChild(usageSection(u, provider));
    }
    return count > 0;
  }

  function agentRow({ status, project, providerName, model, headless, text, at }) {
    const row = el('div', `tp-agent is-${status}`);
    const top = el('div', 'tp-agent-top');
    const meta = at ? `${STATUS_LABEL[status] || ''} · ${fmtAgo(at)}` : STATUS_LABEL[status] || '';
    top.append(el('span', 'tp-dot'), el('span', 'tp-agent-name', project), el('span', 'tp-agent-meta', meta));
    row.append(top, el('div', 'tp-agent-model', [providerName, model, headless ? '背景任務' : ''].filter(Boolean).join(' · ')));
    if (text) row.appendChild(el('div', 'tp-agent-text', text));
    return row;
  }

  window.TPViews = { el, icon, appendUsage, agentRow, fmtClock, fmtAgo, STATUS_LABEL };
})();
