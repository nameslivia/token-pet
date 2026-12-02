// Offline tests for the usage parsers: `npm test`
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseUsage, parseCredentialBlob } = require('../src/usage/claude');
const { getCodexUsage, latestSnapshotFromText } = require('../src/usage/codex');

// Claude
const w = parseUsage({
  five_hour: { utilization: 35.0, resets_at: '2099-02-06T22:00:00+00:00' },
  seven_day: { utilization: 14.0, resets_at: '2099-02-12T20:00:00+00:00' },
  seven_day_opus: null
});
assert.strictEqual(w.length, 2);
assert.strictEqual(w[0].remainingPct, 65);
assert.strictEqual(w[1].label, '本週');
// regression: 1.0 means 1% used, not 100%
assert.strictEqual(parseUsage({ five_hour: { utilization: 1.0 } })[0].remainingPct, 99);
assert.strictEqual(parseUsage({ five_hour: { utilization: 0.5 } })[0].remainingPct, 99.5);
assert.deepStrictEqual(parseCredentialBlob(JSON.stringify({ claudeAiOauth: { accessToken: 'abc', expiresAt: 1 } })), { token: 'abc', expiresAt: 1 });

// Codex: fake ~/.codex
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-'));
const day = path.join(home, 'sessions', '2026', '11', '27');
fs.mkdirSync(day, { recursive: true });
const future = Math.floor(Date.now() / 1000) + 3600;
const lines = [
  { timestamp: new Date().toISOString(), type: 'session_meta', payload: {} },
  { timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: null } },
  {
    timestamp: new Date().toISOString(),
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: { total_tokens: 1000 } },
      rate_limits: {
        primary: { used_percent: 42.5, window_minutes: 300, resets_at: future },
        secondary: { used_percent: 10, window_minutes: 10080, resets_in_seconds: 86400 },
        plan_type: 'plus'
      }
    }
  }
];
fs.writeFileSync(path.join(day, 'rollout-2026-11-27T10-00-00-abc.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

assert.ok(latestSnapshotFromText(lines.map((l) => JSON.stringify(l)).join('\n')));

// Agent 解析
const { newSession, applyClaudeEntry, applyCodexEntry, looksLikeQuestion, modelLabel, modelName } = require('../src/agents/parse');
assert.strictEqual(modelName('claude-sonnet-4-5-20250929'), 'Sonnet 4.5');
assert.strictEqual(modelName('claude-3-5-sonnet-20241022'), 'Sonnet 3.5');
assert.strictEqual(modelName('claude-opus-4-6[1m]'), 'Opus 4.6');
assert.strictEqual(modelName('gpt-5-codex'), 'GPT-5 Codex');
const { AgentWatcher } = require('../src/agents/watcher');

const { projectName } = require('../src/agents/parse');
{
  // 訊息視窗用的全文：保留換行與程式碼，不像摘要那樣截到 140 字
  const { fullText, excerpt } = require('../src/agents/parse');
  const long = `第一段\n\n\n\n\`\`\`js\nconst a = 1;\n\`\`\`\n${'字'.repeat(300)}`;
  assert.ok(excerpt(long).length <= 140);
  const f = fullText(long);
  assert.ok(f.startsWith('第一段\n\n```js\nconst a = 1;'), f);
  assert.ok(f.endsWith('字'.repeat(300)));
  assert.strictEqual(fullText('x'.repeat(9000)).length, 8000);
}
assert.strictEqual(projectName('/Users/me/project/token-pet'), 'token-pet');
assert.strictEqual(projectName('/private/tmp/claude-501/-Users-me-project-TIGF/69a4/scratchpad'), 'TIGF');
assert.strictEqual(projectName('/private/tmp/claude-501/-Users-me-project-TIGF/69a4/scratchpad/tasks/T04'), 'TIGF/T04');
assert.strictEqual(projectName('/Users/me/project/TIGF/.sec_work/reviews/T03_r1'), 'TIGF/T03_r1');
assert.strictEqual(projectName('/Users/me/project/TIGF/.sec_work'), 'TIGF/.sec_work');

assert.ok(looksLikeQuestion('改好了。\n\n要我順便補測試嗎？'));
assert.ok(looksLikeQuestion('Should I continue? 🙂'));
assert.ok(!looksLikeQuestion('全部完成，測試通過。'));
assert.ok(!looksLikeQuestion('為什麼會壞？因為少了 null check。'));

const now = () => new Date().toISOString();
const claudeUser = (text) => ({ type: 'user', uuid: `u${Math.random()}`, timestamp: now(), cwd: '/work/token-pet', entrypoint: 'claude-vscode', message: { role: 'user', content: text } });
const claudeAssistant = (content, stop, extra = {}) => ({
  type: 'assistant',
  uuid: `a${Math.random()}`,
  timestamp: now(),
  cwd: '/work/token-pet',
  entrypoint: 'claude-vscode',
  effort: 'high',
  message: { role: 'assistant', model: 'claude-opus-5-5', content, stop_reason: stop },
  ...extra
});

{
  const s = newSession('claude', 'x');
  applyClaudeEntry(s, claudeUser('幫我修 bug'));
  assert.strictEqual(s.status, 'working');
  applyClaudeEntry(s, claudeAssistant([{ type: 'tool_use', name: 'Bash', input: {} }], 'tool_use'));
  assert.strictEqual(s.status, 'working');
  // subagent 結束不代表主 session 結束
  applyClaudeEntry(s, claudeAssistant([{ type: 'text', text: 'sub done' }], 'end_turn', { isSidechain: true }));
  assert.strictEqual(s.status, 'working');
  applyClaudeEntry(s, claudeAssistant([{ type: 'text', text: '**修好了**，測試全過。' }], 'end_turn'));
  assert.strictEqual(s.status, 'done');
  assert.strictEqual(s.signal.text, '修好了，測試全過。');
  assert.strictEqual(s.signal.full, '**修好了**，測試全過。');
  assert.strictEqual(modelLabel(s), 'Opus 5.5 High');
  // Claude Code 自己產生的錯誤訊息不能蓋掉真正的模型
  applyClaudeEntry(s, claudeAssistant([{ type: 'text', text: 'API Error' }], 'end_turn', { message: { role: 'assistant', model: '<synthetic>', content: [], stop_reason: 'end_turn' } }));
  assert.strictEqual(modelLabel(s), 'Opus 5.5 High');

  applyClaudeEntry(s, claudeUser('再加個功能'));
  applyClaudeEntry(s, claudeAssistant([{ type: 'tool_use', name: 'AskUserQuestion', input: { questions: [{ question: '要用哪個資料庫？' }] } }], 'tool_use'));
  assert.strictEqual(s.status, 'ask');
  assert.strictEqual(s.signal.text, '要用哪個資料庫？');

  applyClaudeEntry(s, claudeUser([{ type: 'text', text: '[Request interrupted by user]' }]));
  assert.strictEqual(s.status, 'idle');
  applyClaudeEntry(s, { ...claudeUser('x'), entrypoint: 'sdk-cli' });
  assert.ok(s.headless);
}

{
  const s = newSession('codex', 'y');
  applyCodexEntry(s, { type: 'session_meta', payload: { cwd: '/work/api', source: 'cli' } });
  assert.ok(!s.headless);
  applyCodexEntry(s, { timestamp: now(), type: 'turn_context', payload: { cwd: '/work/api', model: 'gpt-6.2-sol', effort: 'xhigh' } });
  assert.strictEqual(modelLabel(s), 'GPT-6.2 Sol XHigh');
  applyCodexEntry(s, { timestamp: now(), type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } });
  assert.strictEqual(s.status, 'working');
  applyCodexEntry(s, { timestamp: now(), type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: '我建議先拆兩支 API，你覺得呢？' } });
  assert.strictEqual(s.status, 'ask');
  applyCodexEntry(s, { timestamp: now(), type: 'event_msg', payload: { type: 'task_complete', turn_id: 't2', error: { message: 'usage limit' } } });
  assert.strictEqual(s.status, 'error');
  assert.strictEqual(s.signal.key, 't2');
  // 結束後的尾巴事件不能把狀態改回執行中
  applyCodexEntry(s, { timestamp: now(), type: 'event_msg', payload: { type: 'token_count' } });
  assert.strictEqual(s.status, 'error');
}

{
  // 長任務：第一次讀檔只讀到中段（沒有 task_started），中途事件也要算執行中，並持續更新時間
  const s = newSession('codex', 'long');
  applyCodexEntry(s, { timestamp: '2026-11-28T06:00:00Z', type: 'event_msg', payload: { type: 'item_completed' } });
  assert.strictEqual(s.status, 'working');
  applyCodexEntry(s, { timestamp: '2026-11-28T06:20:00Z', type: 'response_item', payload: { type: 'custom_tool_call' } });
  assert.strictEqual(s.updatedAt, Date.parse('2026-11-28T06:20:00Z'));
  // 中斷後的尾巴事件不改回執行中
  applyCodexEntry(s, { timestamp: '2026-11-28T06:21:00Z', type: 'event_msg', payload: { type: 'turn_aborted' } });
  applyCodexEntry(s, { timestamp: '2026-11-28T06:21:01Z', type: 'event_msg', payload: { type: 'token_count' } });
  assert.strictEqual(s.status, 'idle');
}

// watcher 整合：啟動前就結束的回合不補發，之後的新回合要提醒
function watcherTest() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-'));
  const projects = path.join(root, 'claude', 'projects', '-work-token-pet');
  fs.mkdirSync(projects, { recursive: true });
  const transcript = path.join(projects, 'session.jsonl');
  const append = (f, ...objs) => fs.appendFileSync(f, objs.map((o) => JSON.stringify(o)).join('\n') + '\n');
  append(transcript, { ...claudeUser('舊的'), timestamp: '2020-01-01T00:00:00Z' }, { ...claudeAssistant([{ type: 'text', text: '舊回合' }], 'end_turn'), timestamp: '2020-01-01T00:00:01Z' });

  const d = new Date();
  const codexDay = path.join(root, 'codex', 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  fs.mkdirSync(codexDay, { recursive: true });
  const rollout = path.join(codexDay, 'rollout-test.jsonl');
  append(rollout, { type: 'session_meta', payload: { cwd: '/work/api', source: 'cli' } });
  const headless = path.join(codexDay, 'rollout-exec.jsonl');
  append(headless, { type: 'session_meta', payload: { cwd: '/work/review', source: 'exec', originator: 'codex_exec' } });

  const hookFile = path.join(root, 'claude-events.jsonl');
  const w = new AgentWatcher({
    claudeProjectsDir: path.join(root, 'claude', 'projects'),
    codexSessionsDir: path.join(root, 'codex', 'sessions'),
    hookEventsFile: hookFile,
    settleMs: 0
  });
  const events = [];
  w.on('event', (e) => events.push(e));
  w.start();
  w.stop();
  assert.strictEqual(events.length, 0, '舊回合不該提醒');

  // 中文字跨越兩次讀取，確認不會變亂碼
  const line = JSON.stringify(claudeAssistant([{ type: 'text', text: '新功能做好了，已經跑過測試。' }], 'end_turn'));
  const bytes = Buffer.from(`${JSON.stringify(claudeUser('做新功能'))}\n${line}\n`);
  const cut = bytes.indexOf(Buffer.from('做好')) + 1;
  fs.appendFileSync(transcript, bytes.subarray(0, cut));
  w.poll();
  fs.appendFileSync(transcript, bytes.subarray(cut));
  append(rollout, { timestamp: now(), type: 'event_msg', payload: { type: 'task_complete', turn_id: 'z', last_agent_message: '完成' } });
  append(headless, { timestamp: now(), type: 'event_msg', payload: { type: 'task_complete', turn_id: 'h', last_agent_message: 'review done' } });
  append(hookFile, { hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash', cwd: '/work/web', transcript_path: '/nope' });
  append(hookFile, { hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'Claude is waiting for your input', cwd: '/work/web' });
  w.poll();
  w.poll();

  const byProject = Object.fromEntries(events.map((e) => [e.project, e]));
  assert.strictEqual(events.length, 3, JSON.stringify(events));
  assert.strictEqual(byProject['token-pet'].kind, 'done');
  assert.strictEqual(byProject['token-pet'].model, 'Opus 5.5 High');
  assert.strictEqual(byProject['token-pet'].text, '新功能做好了，已經跑過測試。');
  assert.strictEqual(byProject.api.providerName, 'Codex');
  assert.strictEqual(byProject.web.kind, 'ask');
  // 預設 headless: 'list'：codex exec 不發通知，但要出現在列表並標成背景任務
  assert.ok(!byProject.review, 'codex exec 不該發通知');
  const listed = w.list();
  assert.deepStrictEqual(listed.map((s) => s.project).sort(), ['api', 'review', 'token-pet']);
  const review = listed.find((s) => s.project === 'review');
  assert.strictEqual(review.headless, true);
  assert.strictEqual(review.status, 'done');
  assert.strictEqual(listed.find((s) => s.project === 'api').headless, false);

  // notify：背景任務也發通知；hide：完全不顯示
  w.configure({ headless: 'notify' });
  append(headless, { timestamp: now(), type: 'event_msg', payload: { type: 'task_complete', turn_id: 'h2', error: { message: 'usage limit' } } });
  w.poll();
  w.poll();
  assert.ok(events.some((e) => e.project === 'review' && e.kind === 'error'), JSON.stringify(events));
  w.configure({ headless: 'hide' });
  assert.ok(!w.list().some((s) => s.project === 'review'));
}

// sprite sheet 格式檢查
const { analyzeSheet } = require('../src/sprites');

function fakeSheet({ cell = 32, columns = 4, rows = 6, opaque = false, draw }) {
  const width = cell * columns;
  const height = cell * rows;
  const buf = Buffer.alloc(width * height * 4, 0);
  if (opaque) for (let i = 3; i < buf.length; i += 4) buf[i] = 255;
  const fill = (row, col, x0, y0, x1, y1) => {
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) buf[((row * cell + y) * width + col * cell + x) * 4 + 3] = 255;
    }
  };
  for (let row = 0; row < rows; row++) for (let col = 0; col < columns; col++) draw(fill, row, col);
  return { buf, width, height };
}

{
  const good = fakeSheet({ draw: (fill, r, c) => fill(r, c, 8, 6, 23, 27) });
  const res = analyzeSheet(good.buf, good.width, good.height);
  assert.deepStrictEqual(res.errors, []);
  assert.deepStrictEqual(res.warnings, []);
  assert.strictEqual(res.columns, 4);
  assert.strictEqual(res.cell, 32);

  // 每列 8 格也要能讀
  const wide = fakeSheet({ columns: 8, draw: (fill, r, c) => fill(r, c, 8, 6, 23, 27) });
  assert.strictEqual(analyzeSheet(wide.buf, wide.width, wide.height).columns, 8);

  assert.match(analyzeSheet(good.buf, good.width, good.height - 1).errors[0], /切不成 6 列或 7 列/);
  assert.match(analyzeSheet(good.buf, good.width + 5, good.height).errors[0], /切不成/);
  assert.deepStrictEqual(res.states, ['idle', 'walk', 'held', 'sleep', 'happy', 'tired']);

  // 7 列（含跑步）：依尺寸自動判斷；跑步列離地也不該被拉回地面
  const seven = fakeSheet({ rows: 7, columns: 8, draw: (fill, r, c) => (r === 2 ? fill(r, c, 8, 2 + (c % 2) * 4, 23, 23 + (c % 2) * 4) : fill(r, c, 8, 6, 23, 27)) });
  const r7 = analyzeSheet(seven.buf, seven.width, seven.height);
  assert.deepStrictEqual(r7.errors, []);
  assert.deepStrictEqual(r7.states, ['idle', 'walk', 'run', 'held', 'sleep', 'happy', 'tired']);
  assert.strictEqual(r7.columns, 8);
  assert.ok(r7.offsets[2].every(([, dy]) => dy === 0));
  // 指定的列數切不通時要報錯
  assert.match(analyzeSheet(good.buf, good.width, good.height, { rows: 7 }).errors[0], /切不成 7 列/);

  const opaque = fakeSheet({ opaque: true, draw: () => {} });
  assert.match(analyzeSheet(opaque.buf, opaque.width, opaque.height).errors[0], /背景不是透明/);

  // 走路第 3 格腳底高了 6px；被抓起來那列離地不算
  const offBase = fakeSheet({
    draw: (fill, r, c) => (r === 1 && c === 2 ? fill(r, c, 8, 0, 23, 21) : r === 2 ? fill(r, c, 8, 2, 23, 15) : fill(r, c, 8, 6, 23, 27))
  });
  const w1 = analyzeSheet(offBase.buf, offBase.width, offBase.height, { autoAlign: false }).warnings;
  assert.ok(w1.some((w) => /腳底沒對齊/.test(w) && w.includes('走路第 3 格') && !w.includes('被抓起來')), w1.join('\n'));

  const edgy = fakeSheet({ draw: (fill, r, c) => (r === 0 && c === 0 ? fill(r, c, 0, 6, 23, 27) : r === 4 && c === 1 ? null : fill(r, c, 8, 6, 23, 27)) });
  const w2 = analyzeSheet(edgy.buf, edgy.width, edgy.height).warnings;
  assert.ok(w2.some((w) => /碰到格子邊緣/.test(w) && w.includes('待機第 1 格')), w2.join('\n'));
  assert.ok(w2.some((w) => /空白的格子/.test(w) && w.includes('開心第 2 格')), w2.join('\n'));

  // 自動對齊：每格往右飄 c*2px、著地列腳底高低不一，修正後要回到同一個中心與同一條腳底線
  const drift = fakeSheet({
    cell: 64,
    draw: (fill, r, c) => {
      const lift = r === 1 ? c : 0;
      fill(r, c, 16 + c * 2, 10 - lift, 39 + c * 2, 53 - lift);
    }
  });
  const aligned = analyzeSheet(drift.buf, drift.width, drift.height);
  assert.deepStrictEqual(aligned.warnings, []);
  assert.match(aligned.notes[0], /已自動對齊/);
  const centers = [];
  const bottoms = [];
  for (let r = 0; r < 6; r++) {
    for (let c = 0; c < 4; c++) {
      const [dx, dy] = aligned.offsets[r][c];
      centers.push((16 + c * 2 + 39 + c * 2) / 2 + dx);
      if (r === 1 || r === 0) bottoms.push(53 - (r === 1 ? c : 0) + dy);
    }
  }
  assert.ok(Math.max(...centers) - Math.min(...centers) < 0.2, centers.join(','));
  assert.ok(Math.max(...bottoms) - Math.min(...bottoms) < 0.2, bottoms.join(','));
  // 離地的列（被抓起來、開心）不調整上下
  assert.ok(aligned.offsets[2].every(([, dy]) => dy === 0));
  assert.ok(aligned.offsets[4].every(([, dy]) => dy === 0));
  assert.strictEqual(analyzeSheet(drift.buf, drift.width, drift.height, { autoAlign: false }).offsets, null);
}

// 逐格節奏 character.json
const { buildTiming } = require('../src/sprites');
{
  const def = buildTiming(null, 4);
  assert.deepStrictEqual(def.timing.idle, [0, 1, 2, 3].map((col) => ({ col, ms: 250 })));
  assert.strictEqual(def.timing.walk[0].ms, 125);
  assert.deepStrictEqual(def.warnings, []);

  const custom = buildTiming({ 待機: { fps: 5, frames: [1, 1, 3, 2], hold: { 3: 90 } }, happy: { hold: { 3: 400 } } }, 4);
  assert.deepStrictEqual(custom.timing.idle, [
    { col: 0, ms: 200 },
    { col: 0, ms: 200 },
    { col: 2, ms: 90 },
    { col: 1, ms: 200 }
  ]);
  assert.deepStrictEqual(custom.timing.happy.map((f) => f.ms), [100, 100, 400, 100]);
  assert.deepStrictEqual(custom.customized, ['待機', '開心']);
  assert.deepStrictEqual(custom.warnings, []);
  // 沒寫到的動作維持預設
  assert.strictEqual(custom.timing.sleep[0].ms, 333);

  const bad = buildTiming({ 跳舞: {}, 走路: { fps: 99, frames: [1, 9, 'x'], hold: { 7: 100, 2: 1 } }, 睡覺: 3 }, 4);
  assert.ok(bad.warnings.some((w) => w.includes('不認得的動作「跳舞」')));
  assert.ok(bad.warnings.some((w) => w.includes('fps 要在')));
  assert.ok(bad.warnings.some((w) => w.includes('frames 只能填 1～4')));
  assert.ok(bad.warnings.some((w) => w.includes('格數「7」')));
  assert.ok(bad.warnings.some((w) => w.includes('第 2 格的 hold')));
  assert.ok(bad.warnings.some((w) => w.includes('「睡覺」的設定要是')));
  // 寫錯的值略過，其餘照常：只剩第 1 格、速度回到預設 8fps
  assert.deepStrictEqual(bad.timing.walk, [{ col: 0, ms: 125 }]);
  assert.ok(buildTiming([], 4).warnings[0].includes('最外層'));

  // 跑步：7 列的圖可以設定，6 列的圖會提醒沒有這一列；「列數」不算動作
  const states7 = ['idle', 'walk', 'run', 'held', 'sleep', 'happy', 'tired'];
  const t7 = buildTiming({ 跑步: { fps: 14 }, 列數: 7 }, 8, states7);
  assert.strictEqual(t7.timing.run.length, 8);
  assert.strictEqual(t7.timing.run[0].ms, 71);
  assert.deepStrictEqual(t7.warnings, []);
  assert.strictEqual(buildTiming(null, 8, states7).timing.run[0].ms, 83);
  const t6 = buildTiming({ 跑步: { fps: 14 } }, 4);
  assert.ok(t6.warnings[0].includes('沒有「跑步」這一列'));
  assert.strictEqual(t6.timing.run, undefined);
}

// 角色資料夾：檔名就是角色名稱，同名 .json 是節奏設定
const { loadSprites, formatReport } = require('../src/sprites');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chars-'));
  const good = fakeSheet({ draw: (fill, r, c) => fill(r, c, 8, 6, 23, 27) });
  const opaque = fakeSheet({ opaque: true, draw: () => {} });
  const images = { '手套魚.png': good, 'Ace.png': good, '壞掉.png': opaque };
  for (const f of [...Object.keys(images), '.hidden.png', 'notes.txt']) fs.writeFileSync(path.join(dir, f), 'x');
  fs.writeFileSync(path.join(dir, '手套魚.json'), JSON.stringify({ 待機: { frames: [2, 1] } }));
  const fakeNativeImage = {
    createFromPath(file) {
      const img = images[path.basename(file)];
      return { isEmpty: () => !img, getSize: () => ({ width: img.width, height: img.height }), toBitmap: () => img.buf };
    }
  };
  const info = loadSprites(fakeNativeImage, { dir });
  assert.deepStrictEqual(info.order, ['Ace', '壞掉', '手套魚'].sort((a, b) => a.localeCompare(b, 'zh-Hant')));
  assert.deepStrictEqual(Object.keys(info.sprites).sort(), ['Ace', '手套魚']);
  assert.strictEqual(info.sprites['手套魚'].name, '手套魚');
  assert.deepStrictEqual(info.sprites['手套魚'].rows, { idle: 0, walk: 1, held: 2, sleep: 3, happy: 4, tired: 5 });
  assert.deepStrictEqual(info.sprites['手套魚'].timing.idle.map((f) => f.col), [1, 0]);
  assert.strictEqual(info.sprites.Ace.timing.idle.length, 4);
  assert.ok(info.sprites['手套魚'].url.startsWith('file://'));
  const text = formatReport(info, dir);
  assert.ok(text.includes('壞掉：❌ 沒有載入'));
  assert.ok(text.includes('手套魚：✅ 已載入'));
  assert.ok(text.includes('手套魚.json 自訂了待機'));
  assert.ok(formatReport(loadSprites(fakeNativeImage, { dir: path.join(dir, 'nope') }), dir).includes('還沒有角色圖'));
}

// 指令視窗：stream-json 解析
{
  const { applyStreamEvent, describeTool, modelShort } = require('../src/commander/stream');
  assert.strictEqual(modelShort('claude-haiku-4-5-20251001'), 'Haiku 4.5');
  assert.strictEqual(modelShort('claude-opus-5-5'), 'Opus 5.5');
  assert.strictEqual(describeTool('Read', { file_path: '/a/b/main.js' }), '讀 main.js');
  assert.strictEqual(describeTool('Bash', { command: 'npm test', description: 'Run tests' }), '執行 Run tests');
  assert.strictEqual(describeTool('mcp__notion__create-pages', {}), '使用 notion · create-pages');

  const t = { status: 'working' };
  assert.ok(applyStreamEvent(t, { type: 'system', subtype: 'init', session_id: 'sid-1', model: 'claude-sonnet-5-5' }));
  assert.strictEqual(t.sessionId, 'sid-1');
  assert.strictEqual(t.model, 'Sonnet 5.5');
  assert.ok(applyStreamEvent(t, { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: '/x/y.js' } }] } }));
  assert.strictEqual(t.activity, '修改 y.js');
  assert.strictEqual(t.steps, 1);
  // 子代理的訊息不蓋掉主線的進度
  assert.ok(!applyStreamEvent(t, { type: 'assistant', parent_tool_use_id: 'x', message: { content: [{ type: 'text', text: 'sub' }] } }));
  assert.ok(!applyStreamEvent(t, { type: 'system', subtype: 'thinking_tokens' }));
  applyStreamEvent(t, {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: '改好了',
    total_cost_usd: 0.12,
    permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'rm -rf build' } }, { tool_name: 'Bash', tool_input: { command: 'rm -rf build' } }]
  });
  assert.strictEqual(t.status, 'done');
  assert.strictEqual(t.result, '改好了');
  assert.strictEqual(t.costUsd, 0.12);
  assert.deepStrictEqual(t.denials, ['Bash(rm -rf build)']);
  const bad = { status: 'working' };
  applyStreamEvent(bad, { type: 'result', subtype: 'error_max_turns', is_error: true });
  assert.strictEqual(bad.status, 'error');
  assert.ok(bad.result.includes('error_max_turns'));
}

// 指令視窗：找 claude 執行檔
{
  const { findClaude, byVersionDesc } = require('../src/commander/claudeBin');
  assert.deepStrictEqual(['v18.10.0', 'v22.17.1', 'v20.19.4'].sort(byVersionDesc), ['v22.17.1', 'v20.19.4', 'v18.10.0']);
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'home-'));
  const mk = (rel) => {
    const p = path.join(fakeHome, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '#!/bin/sh\n');
    fs.chmodSync(p, 0o755);
    return p;
  };
  assert.strictEqual(findClaude('', { home: fakeHome, envPath: '' }), null);
  const vscode = mk('.vscode/extensions/anthropic.claude-code-2.1.333-darwin-arm64/resources/native-binary/claude');
  assert.strictEqual(findClaude('', { home: fakeHome, envPath: '' }), vscode);
  const nvm = mk('.nvm/versions/node/v22.17.1/bin/claude');
  mk('.nvm/versions/node/v18.10.0/bin/claude');
  assert.strictEqual(findClaude('', { home: fakeHome, envPath: '' }), nvm);
  const onPath = mk('bin/claude');
  assert.strictEqual(findClaude('', { home: fakeHome, envPath: path.join(fakeHome, 'bin') }), onPath);
  assert.strictEqual(findClaude(vscode), vscode);
  assert.strictEqual(findClaude(path.join(fakeHome, 'nope')), null);
}

// 指令視窗：連按兩下修飾鍵
{
  const { DoubleTapDetector, normalizeModifier } = require('../src/commander/doubleTap');
  assert.strictEqual(normalizeModifier('alt'), 'Option');
  assert.strictEqual(normalizeModifier('⌘'), 'Command');
  assert.strictEqual(normalizeModifier(''), '');
  let hits = 0;
  const OPT = 56;
  const OPT_R = 3640;
  const C = 46; // C 鍵
  const d = new DoubleTapDetector({ modifier: 'Option', onTrigger: () => hits++ });
  const tap = (code, t, hold = 60) => {
    d.keydown(code, t);
    d.keyup(code, t + hold);
  };
  tap(OPT, 0);
  tap(OPT, 200);
  assert.strictEqual(hits, 1, '連按兩下要觸發');
  tap(OPT, 1000);
  tap(OPT_R, 1200);
  assert.strictEqual(hits, 2, '左右各按一下也算');
  // 間隔太久
  tap(OPT, 3000);
  tap(OPT, 3600);
  assert.strictEqual(hits, 2);
  // 第三下不會接著前一次觸發再觸發一次
  d.reset();
  tap(OPT, 5000);
  tap(OPT, 5200);
  tap(OPT, 5400);
  assert.strictEqual(hits, 3);
  // 按住太久
  d.reset();
  tap(OPT, 7000, 800);
  tap(OPT, 8000);
  assert.strictEqual(hits, 3);
  // ⌥ + 別的鍵（打特殊符號）不算
  d.reset();
  d.keydown(OPT, 9000);
  d.keydown(C, 9020);
  d.keyup(C, 9040);
  d.keyup(OPT, 9060);
  tap(OPT, 9200);
  assert.strictEqual(hits, 3);
  // 兩下中間按了別的鍵也不算
  d.reset();
  tap(OPT, 10000);
  d.keydown(C, 10100);
  tap(OPT, 10200);
  assert.strictEqual(hits, 3);
  // 按著 ⌥ 點滑鼠不算
  d.reset();
  d.keydown(OPT, 11000);
  d.interrupt();
  d.keyup(OPT, 11050);
  tap(OPT, 11200);
  assert.strictEqual(hits, 3);
  // 按住時的重複 keydown 不影響
  d.reset();
  d.keydown(OPT, 12000);
  d.keydown(OPT, 12030);
  d.keyup(OPT, 12060);
  tap(OPT, 12200);
  assert.strictEqual(hits, 4);
  // 設成 Command 時 ⌥ 沒反應
  const cmd = new DoubleTapDetector({ modifier: 'Command', onTrigger: () => hits++ });
  cmd.keydown(OPT, 0);
  cmd.keyup(OPT, 50);
  cmd.keydown(OPT, 100);
  cmd.keyup(OPT, 150);
  assert.strictEqual(hits, 4);
}

// 指令視窗：TaskRunner（假的 claude 程序）
function runnerTest() {
  const { TaskRunner } = require('../src/commander/runner');
  const { PassThrough } = require('stream');
  const { EventEmitter } = require('events');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-'));
  const historyFile = path.join(dir, 'tasks.json');
  const spawned = [];
  const spawnFn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.pid = 999999;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.input = '';
    child.stdin.on('data', (d) => (child.input += d));
    child.kill = () => setImmediate(() => child.emit('close', null, 'SIGTERM'));
    spawned.push({ cmd, args, opts, child });
    return child;
  };
  const r = new TaskRunner({ claudePath: '/fake/claude', historyFile, spawnFn });
  assert.throws(() => r.start({ cwd: dir, prompt: '  ' }), /空的/);
  assert.throws(() => r.start({ cwd: path.join(dir, 'nope'), prompt: 'hi' }), /不存在/);

  const finished = [];
  r.on('finished', (t) => finished.push(t));
  const t1 = r.start({ cwd: dir, prompt: '-- 幫我看 README' });
  const s1 = spawned[0];
  assert.ok(!s1.args.includes('-- 幫我看 README'), '指令要走 stdin，不能變成參數');
  assert.ok(s1.args.includes('stream-json') && s1.args.includes('acceptEdits'));
  assert.strictEqual(s1.opts.cwd, dir);
  assert.ok(s1.opts.env.PATH.startsWith('/fake:'));
  assert.strictEqual(r.runningCount(), 1);

  const emit = (child, obj) => child.stdout.write(`${JSON.stringify(obj)}\n`);
  emit(s1.child, { type: 'system', subtype: 'init', session_id: 'sess-A', model: 'claude-opus-5-5' });
  // 分兩段送的同一行也要能接起來
  const half = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '看完了', total_cost_usd: 0.01 });
  s1.child.stdout.write(half.slice(0, 20));
  s1.child.stdout.write(`${half.slice(20)}\n`);

  return new Promise((resolve) => setImmediate(resolve))
    .then(() => {
      assert.strictEqual(s1.child.input, '-- 幫我看 README');
      assert.strictEqual(r.get(t1.id).sessionId, 'sess-A');
      assert.strictEqual(r.get(t1.id).status, 'done');
      assert.ok(r.sessionIds().has('sess-A'));
      s1.child.emit('close', 0, null);
      assert.strictEqual(finished.length, 1);
      assert.strictEqual(finished[0].result, '看完了');
      assert.strictEqual(r.runningCount(), 0);

      // 追問：帶 --resume，用同一個 session
      const t2 = r.start({ cwd: dir, prompt: '再多說一點', resumeOf: t1.id });
      const s2 = spawned[1];
      assert.deepStrictEqual(s2.args.slice(-2), ['--resume', 'sess-A']);
      assert.strictEqual(t2.resumeOf, t1.id);
      assert.throws(() => r.start({ cwd: dir, prompt: 'x', resumeOf: t2.id }), /找不到要接續|還在跑/);
      // 沒有 result 就結束 → 錯誤，訊息取 stderr
      s2.child.stderr.write('Error: not logged in\n');
      return new Promise((resolve) => setImmediate(resolve)).then(() => {
        s2.child.emit('close', 1, null);
        assert.strictEqual(r.get(t2.id).status, 'error');
        assert.ok(r.get(t2.id).result.includes('not logged in'));

        // 停止
        const t3 = r.start({ cwd: dir, prompt: '跑很久的事' });
        assert.ok(r.stop(t3.id));
        return new Promise((resolve) => setTimeout(resolve, 10)).then(() => {
          assert.strictEqual(r.get(t3.id).status, 'stopped');
          assert.strictEqual(finished.length, 3);

          // 紀錄會存檔；重開時還在跑的任務標成中斷
          const saved = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
          assert.strictEqual(saved.length, 3);
          saved[0].status = 'working';
          fs.writeFileSync(historyFile, JSON.stringify(saved));
          const r2 = new TaskRunner({ claudePath: '/fake/claude', historyFile, spawnFn });
          assert.strictEqual(r2.list()[0].status, 'error');
          assert.ok(r2.remove(t3.id));
          assert.strictEqual(r2.list().length, 2);
        });
      });
    });
}

getCodexUsage({ codex: { home } }).then(async (u) => {
  await runnerTest();
  assert.ok(u.ok, u.error);
  assert.strictEqual(u.windows[0].label, '5 小時');
  assert.strictEqual(u.windows[0].remainingPct, 57.5);
  assert.strictEqual(u.windows[1].label, '本週');
  assert.strictEqual(u.windows[1].remainingPct, 90);
  assert.strictEqual(u.plan, 'plus');
  watcherTest();
  console.log('all tests passed ✓');
});
