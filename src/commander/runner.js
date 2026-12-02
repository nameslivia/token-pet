// 在指定專案資料夾裡跑 `claude -p`，把 stream-json 轉成任務狀態。
// 任務紀錄存在 ~/.token-pet/tasks.json，重開 app 之後還看得到（也才能接續追問）。
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { applyStreamEvent, oneLine } = require('./stream');

const MAX_STDERR_CHARS = 4000;
const EMIT_THROTTLE_MS = 250;

function projectLabel(cwd) {
  return path.basename(cwd) || cwd;
}

function newId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

class TaskRunner extends EventEmitter {
  // opts: { claudePath, historyFile, maxHistory, permissionMode, model, spawnFn }
  constructor(opts) {
    super();
    this.opts = { maxHistory: 30, permissionMode: 'acceptEdits', model: '', spawnFn: spawn, ...opts };
    this.tasks = [];
    this.procs = new Map();
    this.emitTimer = null;
    this.load();
  }

  configure(opts) {
    Object.assign(this.opts, opts);
  }

  load() {
    if (!this.opts.historyFile) return;
    try {
      const saved = JSON.parse(fs.readFileSync(this.opts.historyFile, 'utf8'));
      this.tasks = (Array.isArray(saved) ? saved : []).map((t) =>
        t.status === 'working' ? { ...t, status: 'error', activity: 'Token Pet 關閉時中斷', result: t.result || 'Token Pet 關閉時中斷' } : t
      );
    } catch {
      this.tasks = [];
    }
  }

  save() {
    if (!this.opts.historyFile) return;
    try {
      fs.mkdirSync(path.dirname(this.opts.historyFile), { recursive: true });
      fs.writeFileSync(this.opts.historyFile, JSON.stringify(this.tasks.slice(0, this.opts.maxHistory), null, 2));
    } catch (e) {
      console.error('[commander] 無法寫入任務紀錄', e.message);
    }
  }

  list() {
    return this.tasks.map((t) => ({ ...t }));
  }

  get(id) {
    return this.tasks.find((t) => t.id === id) || null;
  }

  runningCount() {
    return this.procs.size;
  }

  sessionIds() {
    return new Set(this.tasks.map((t) => t.sessionId).filter(Boolean));
  }

  changed(immediate) {
    clearTimeout(this.emitTimer);
    const fire = () => {
      this.emitTimer = null;
      this.emit('change', this.list());
    };
    if (immediate) fire();
    else this.emitTimer = setTimeout(fire, EMIT_THROTTLE_MS);
  }

  // { cwd, prompt, resumeOf? } → task；錯誤用 throw 回報給呼叫端
  start({ cwd, prompt, resumeOf }) {
    const text = String(prompt || '').trim();
    if (!text) throw new Error('指令是空的');
    if (!this.opts.claudePath) throw new Error('找不到 claude CLI，請在設定檔 commander.claudePath 指定路徑');
    let stat;
    try {
      stat = fs.statSync(cwd);
    } catch {
      throw new Error(`資料夾不存在：${cwd}`);
    }
    if (!stat.isDirectory()) throw new Error(`不是資料夾：${cwd}`);

    const parent = resumeOf ? this.get(resumeOf) : null;
    if (resumeOf && (!parent || !parent.sessionId)) throw new Error('找不到要接續的對話');
    if (parent && this.procs.has(parent.id)) throw new Error('上一輪還在跑，等它結束再追問');

    const task = {
      id: newId(),
      cwd,
      project: projectLabel(cwd),
      prompt: text,
      resumeOf: parent ? parent.id : null,
      status: 'working',
      startedAt: Date.now(),
      endedAt: 0,
      sessionId: '',
      model: '',
      activity: '啟動中…',
      steps: 0,
      result: '',
      denials: [],
      costUsd: null
    };
    this.tasks.unshift(task);

    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', this.opts.permissionMode];
    if (this.opts.model) args.push('--model', this.opts.model);
    if (parent) args.push('--resume', parent.sessionId);

    const env = { ...process.env };
    // GUI app 的 PATH 很陽春；補上 claude 所在資料夾和常見位置，claude 裡跑的指令（node、git…）才找得到
    env.PATH = [path.dirname(this.opts.claudePath), env.PATH, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']
      .filter(Boolean)
      .join(':');

    let child;
    try {
      child = this.opts.spawnFn(this.opts.claudePath, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    } catch (e) {
      this.finish(task, 'error', `無法啟動 claude：${e.message}`);
      return { ...task };
    }
    this.procs.set(task.id, child);

    // 指令用 stdin 傳，避免開頭是「-」的文字被當成參數
    child.stdin.on('error', () => {});
    child.stdin.end(text);

    let buf = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        this.handleLine(task, line);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-MAX_STDERR_CHARS);
    });
    child.on('error', (e) => {
      this.procs.delete(task.id);
      this.finish(task, 'error', `無法啟動 claude：${e.message}`);
    });
    child.on('close', (code, signal) => {
      if (buf.trim()) this.handleLine(task, buf);
      this.procs.delete(task.id);
      if (task.status !== 'working') return this.finish(task);
      if (task.stopped) return this.finish(task, 'stopped', '已停止');
      const why = oneLine(stderr, 400) || `claude 結束（代碼 ${code ?? signal}）但沒有回報結果`;
      this.finish(task, 'error', why);
    });

    this.save();
    this.changed(true);
    this.emit('started', { ...task });
    return { ...task };
  }

  handleLine(task, line) {
    if (!line.trim()) return;
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      return;
    }
    const wasWorking = task.status === 'working';
    if (applyStreamEvent(task, j)) this.changed(false);
    // result 出來就算結束；之後 process 關閉時不再改狀態
    if (wasWorking && task.status !== 'working') task.endedAt = Date.now();
  }

  finish(task, status, message) {
    if (status) {
      task.status = status;
      task.result = task.result || message || '';
      task.activity = oneLine(message || task.result);
    }
    if (!task.endedAt) task.endedAt = Date.now();
    if (task.notified) return;
    task.notified = true;
    this.save();
    this.changed(true);
    this.emit('finished', { ...task });
  }

  stop(id) {
    const child = this.procs.get(id);
    const task = this.get(id);
    if (!child || !task) return false;
    task.stopped = true;
    try {
      // detached → 自己是 process group leader，連同 claude 叫起來的子程序一起停
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
    return true;
  }

  stopAll() {
    for (const id of this.procs.keys()) this.stop(id);
  }

  remove(id) {
    if (this.procs.has(id)) return false;
    const before = this.tasks.length;
    this.tasks = this.tasks.filter((t) => t.id !== id);
    if (this.tasks.length === before) return false;
    this.save();
    this.changed(true);
    return true;
  }
}

module.exports = { TaskRunner };
