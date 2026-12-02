// 輪詢 Claude Code / Codex 的 session 紀錄，在 agent 完成、提問或出錯時發出 'event'。
// 只讀檔、不改檔；session 清單變化時發出 'change'。
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { newSession, projectName, modelLabel, applyClaudeEntry, applyCodexEntry, SIGNAL_STATUSES } = require('./parse');

const POLL_MS = 2000;
const DISCOVER_MS = 10000;
// 檔案停止寫入一段時間才提醒，避免 Stop hook 讓 agent 接著跑時誤報
const SETTLE_MS = 2500;
const TRACK_WINDOW_MS = 3 * 60 * 60 * 1000;
// 「執行中」太久沒新紀錄，多半是 session 被關掉或在跑 slash command
const STALE_WORKING_MS = 15 * 60 * 1000;
const INITIAL_BYTES = 512 * 1024;
const MAX_READ = 8 * 1024 * 1024;
const NOTIFY_HOOK_TYPES = new Set(['permission_prompt', 'elicitation_dialog']);

const PROVIDER_NAMES = { claude: 'Claude', codex: 'Codex' };

function statSafe(p) {
  try {
    return fs.statSync(p);
  } catch (_) {
    return null;
  }
}

function readRange(file, start, length) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    const n = fs.readSync(fd, buf, 0, length, start);
    return buf.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}

function readFirstLine(file, cap = 4 * 1024 * 1024) {
  const chunk = 64 * 1024;
  let buf = Buffer.alloc(0);
  for (let pos = 0; pos < cap; pos += chunk) {
    const part = readRange(file, pos, chunk);
    if (!part.length) break;
    buf = Buffer.concat([buf, part]);
    const nl = buf.indexOf(0x0a);
    if (nl >= 0) return buf.subarray(0, nl).toString('utf8');
  }
  return null;
}

// Codex 的 cwd、模型記在檔案開頭的 session_meta / turn_context，
// 只跑一輪的長 session 這些資訊會落在尾端讀取範圍之外
const HEAD_BYTES = 2 * 1024 * 1024;
const HEAD_TYPES = /"type":"(session_meta|turn_context)"/;

function readCodexHead(file) {
  const first = readFirstLine(file);
  const head = readRange(file, 0, HEAD_BYTES);
  const nl = head.lastIndexOf(0x0a);
  const lines = nl < 0 ? [] : head.subarray(0, nl).toString('utf8').split('\n');
  if (first != null && lines[0] !== first) lines[0] = first;
  return lines.filter((l) => HEAD_TYPES.test(l.slice(0, 200)));
}

// 以 Buffer 保留未完成的行：中文字的 UTF-8 位元組可能被切在兩次讀取之間
function readNewLines(t) {
  const st = statSafe(t.file);
  if (!st) return null;
  t.mtime = st.mtimeMs;
  if (st.size < t.offset) {
    t.offset = 0;
    t.rest = Buffer.alloc(0);
  }
  if (st.size === t.offset) return [];

  let start = t.offset;
  let dropFirst = false;
  const budget = t.offset === 0 ? INITIAL_BYTES : MAX_READ;
  if (st.size - start > budget) {
    start = st.size - budget;
    t.rest = Buffer.alloc(0);
    dropFirst = true;
  }
  const buf = Buffer.concat([t.rest, readRange(t.file, start, st.size - start)]);
  t.offset = st.size;
  const nl = buf.lastIndexOf(0x0a);
  if (nl < 0) {
    t.rest = buf;
    return [];
  }
  t.rest = buf.subarray(nl + 1);
  const lines = buf.subarray(0, nl).toString('utf8').split('\n');
  if (dropFirst) lines.shift();
  return lines;
}

function parseLine(line) {
  if (!line) return null;
  try {
    return JSON.parse(line);
  } catch (_) {
    return null;
  }
}

function localDayDir(root, date) {
  const y = String(date.getFullYear());
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return path.join(root, y, m, d);
}

class AgentWatcher extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.claudeProjectsDir  ~/.claude/projects
   * @param {string} opts.codexSessionsDir   ~/.codex/sessions
   * @param {string} opts.hookEventsFile     Claude Notification hook 寫入的 jsonl
   * @param {number} [opts.settleMs]
   */
  constructor(opts) {
    super();
    this.opts = { settleMs: SETTLE_MS, ...opts };
    this.cfg = { claude: true, codex: true, headless: 'list' };
    this.tracked = new Map();
    this.startedAt = Date.now();
    this.lastDiscover = 0;
    this.lastSignature = '';
    this.timer = null;
    this.hook = null;
  }

  configure(agentCfg) {
    this.cfg = { ...this.cfg, ...(agentCfg || {}) };
    for (const [file, t] of this.tracked) {
      if (!this.cfg[t.session.provider]) this.tracked.delete(file);
    }
    this.lastDiscover = 0;
  }

  start() {
    this.stop();
    this.startedAt = Date.now();
    this.initHookTail();
    this.poll();
    this.timer = setInterval(() => this.poll(), POLL_MS);
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  initHookTail() {
    const file = this.opts.hookEventsFile;
    if (!file) return;
    const st = statSafe(file);
    // 啟動前的舊事件不提醒
    this.hook = { file, offset: st ? st.size : 0, rest: Buffer.alloc(0) };
  }

  candidateFiles() {
    const out = [];
    const now = Date.now();
    const recent = (p) => {
      const st = statSafe(p);
      return st && now - st.mtimeMs < TRACK_WINDOW_MS;
    };
    if (this.cfg.claude && this.opts.claudeProjectsDir) {
      let dirs = [];
      try {
        dirs = fs.readdirSync(this.opts.claudeProjectsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
      } catch (_) {}
      for (const d of dirs) {
        const dir = path.join(this.opts.claudeProjectsDir, d.name);
        let files = [];
        try {
          files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
        } catch (_) {}
        for (const f of files) {
          const p = path.join(dir, f);
          if (recent(p)) out.push({ file: p, provider: 'claude' });
        }
      }
    }
    if (this.cfg.codex && this.opts.codexSessionsDir) {
      const today = new Date();
      const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000);
      for (const day of [localDayDir(this.opts.codexSessionsDir, today), localDayDir(this.opts.codexSessionsDir, yesterday)]) {
        let files = [];
        try {
          files = fs.readdirSync(day).filter((f) => /^rollout-.*\.jsonl$/.test(f));
        } catch (_) {}
        for (const f of files) {
          const p = path.join(day, f);
          if (recent(p)) out.push({ file: p, provider: 'codex' });
        }
      }
    }
    return out;
  }

  discover() {
    const seen = new Set();
    for (const { file, provider } of this.candidateFiles()) {
      seen.add(file);
      if (this.tracked.has(file)) continue;
      const t = { file, offset: 0, rest: Buffer.alloc(0), mtime: 0, session: newSession(provider, file), notifiedKey: null, fresh: true };
      if (provider === 'codex') {
        try {
          for (const line of readCodexHead(file)) applyCodexEntry(t.session, parseLine(line));
        } catch (_) {}
      }
      this.tracked.set(file, t);
    }
    for (const file of this.tracked.keys()) {
      if (!seen.has(file)) this.tracked.delete(file);
    }
  }

  // 非互動執行（claude -p / codex exec）常一次派出好幾個，預設只列出、不發通知
  hidden(s) {
    return s.headless && this.cfg.headless === 'hide';
  }

  shouldNotify(s) {
    return !s.headless || this.cfg.headless === 'notify';
  }

  emitSignal(s, signal) {
    const ev = {
      id: `${s.provider}:${signal.key}`,
      provider: s.provider,
      providerName: PROVIDER_NAMES[s.provider],
      project: projectName(s.cwd),
      cwd: s.cwd,
      model: modelLabel(s),
      kind: signal.kind,
      text: signal.text,
      full: signal.full || '',
      at: signal.at || Date.now(),
      sessionId: sessionIdOf(s.file)
    };
    this.emit('event', ev);
  }

  pollFile(t, now) {
    const lines = readNewLines(t);
    if (lines == null) return;
    const apply = t.session.provider === 'claude' ? applyClaudeEntry : applyCodexEntry;
    for (const line of lines) apply(t.session, parseLine(line));

    const s = t.session;
    const signal = SIGNAL_STATUSES.has(s.status) ? s.signal : null;
    if (t.fresh) {
      t.fresh = false;
      // 第一次讀到的檔案：app 啟動前就結束的回合不補發
      if (signal && signal.at < this.startedAt) t.notifiedKey = signal.key;
    }
    if (!signal || signal.key === t.notifiedKey) return;
    // settleMs 為 0（測試）時不等；mtime 可能比 now 晚零點幾毫秒，相減會是負的
    if (this.opts.settleMs > 0 && now - t.mtime < this.opts.settleMs) return;
    t.notifiedKey = signal.key;
    if (this.shouldNotify(s)) this.emitSignal(s, signal);
  }

  pollHook() {
    if (!this.hook) return;
    for (const line of readNewLines(this.hook) || []) {
      const j = parseLine(line);
      if (!j || j.hook_event_name !== 'Notification') continue;
      const type = j.notification_type;
      if (type ? !NOTIFY_HOOK_TYPES.has(type) : !/permission/i.test(j.message || '')) continue;
      const t = j.transcript_path && this.tracked.get(j.transcript_path);
      const s = t ? t.session : { ...newSession('claude', j.transcript_path || ''), cwd: j.cwd || '' };
      if (!s.cwd && j.cwd) s.cwd = j.cwd;
      s.status = 'ask';
      s.updatedAt = Date.now();
      const signal = { kind: 'ask', key: `hook-${this.hook.offset}-${s.updatedAt}`, text: j.message || '需要你核准', at: s.updatedAt };
      s.signal = signal;
      if (t) t.notifiedKey = signal.key;
      if (this.shouldNotify(s)) this.emitSignal(s, signal);
    }
  }

  poll() {
    const now = Date.now();
    try {
      if (now - this.lastDiscover >= DISCOVER_MS) {
        this.lastDiscover = now;
        this.discover();
      }
      for (const t of this.tracked.values()) {
        try {
          this.pollFile(t, now);
        } catch (e) {
          console.error('[agents] 讀取失敗', t.file, e.message);
        }
      }
      this.pollHook();
    } catch (e) {
      console.error('[agents] poll 失敗', e.message);
    }
    const list = this.list();
    const sig = JSON.stringify(list.map((x) => [x.provider, x.cwd, x.status, x.text, x.model, x.headless]));
    if (sig !== this.lastSignature) {
      this.lastSignature = sig;
      this.emit('change', list);
    }
  }

  list(limit = 8) {
    const now = Date.now();
    const out = [];
    for (const t of this.tracked.values()) {
      const s = t.session;
      if (!s.updatedAt || this.hidden(s)) continue;
      let status = s.status;
      if (status === 'working' && now - s.updatedAt > STALE_WORKING_MS) status = 'idle';
      out.push({
        provider: s.provider,
        providerName: PROVIDER_NAMES[s.provider],
        project: projectName(s.cwd),
        cwd: s.cwd,
        model: modelLabel(s),
        headless: s.headless,
        status,
        text: SIGNAL_STATUSES.has(status) && s.signal ? s.signal.text : '',
        full: SIGNAL_STATUSES.has(status) && s.signal ? s.signal.full || '' : '',
        updatedAt: s.updatedAt,
        sessionId: sessionIdOf(s.file)
      });
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
  }
}

// Claude Code 的 transcript 檔名就是 session id（<uuid>.jsonl）
function sessionIdOf(file) {
  return file ? path.basename(file, '.jsonl') : '';
}

function defaultPaths(codexHome) {
  const claudeHome = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return {
    claudeProjectsDir: path.join(claudeHome, 'projects'),
    codexSessionsDir: path.join(codexHome, 'sessions')
  };
}

module.exports = { AgentWatcher, defaultPaths, readNewLines };
