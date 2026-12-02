/* global pet, TPViews */
// 訊息全文視窗：Agent 動態卡片點某一則打開。
// 訊息是外部文字，一律用 textContent 放入，不用 innerHTML。
const $ = (id) => document.getElementById(id);
let current = null;

// 把 ``` 圍起來的部分當程式碼區塊，其餘照段落顯示；行內 `code` 用等寬字
function renderBody(text) {
  const body = $('msg-body');
  body.replaceChildren();
  if (!text) {
    body.appendChild(TPViews.el('p', 'msg-empty', '這則沒有文字內容'));
    return;
  }
  const parts = text.split(/```[^\n]*\n?/);
  parts.forEach((part, i) => {
    if (i % 2 === 1) {
      const pre = document.createElement('pre');
      pre.appendChild(TPViews.el('code', '', part.replace(/\n$/, '')));
      body.appendChild(pre);
      return;
    }
    for (const para of part.split(/\n{2,}/)) {
      if (!para.trim()) continue;
      const p = document.createElement('p');
      para.split(/(`[^`\n]+`)/).forEach((seg) => {
        if (/^`[^`\n]+`$/.test(seg)) p.appendChild(TPViews.el('code', '', seg.slice(1, -1)));
        else if (seg) p.appendChild(document.createTextNode(seg));
      });
      body.appendChild(p);
    }
  });
  body.scrollTop = 0;
}

function show(msg) {
  current = msg || {};
  $('msg-project').textContent = current.project || 'Agent 訊息';
  const status = TPViews.STATUS_LABEL[current.status] || '';
  const when = current.at ? TPViews.fmtAgo(current.at) : '';
  $('msg-meta').textContent = [current.providerName, current.model, status, when].filter(Boolean).join(' · ');
  $('msg-meta').title = current.cwd || '';
  $('msg-dot').className = `tp-dot is-${current.status || 'idle'}`;
  document.title = `${current.project || 'Agent'} 訊息`;
  renderBody(current.text || '');
  $('msg-copy').textContent = '複製';
}

$('msg-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText((current && current.text) || '');
    $('msg-copy').textContent = '已複製';
  } catch (_) {
    $('msg-copy').textContent = '複製失敗';
  }
  setTimeout(() => ($('msg-copy').textContent = '複製'), 1500);
});
$('msg-close').addEventListener('click', () => pet.messageClose());
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') pet.messageClose();
});

pet.on('message-show', show);
