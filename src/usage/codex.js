// Codex (ChatGPT plan) quota.
// Codex CLI writes every session to $CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl
// and each `token_count` event carries a `rate_limits` snapshot:
//   primary   -> 5-hour window   { used_percent, window_minutes, resets_at | resets_in_seconds }
//   secondary -> weekly window
// We read the newest snapshot across the most recent rollout files.
// Note: it only updates when you actually use Codex (CLI / IDE extension).
const fs = require('fs');
const os = require('os');
const path = require('path');

function codexHome(cfg) {
  const { expandHome } = require('../config');
  return expandHome((cfg && cfg.codex && cfg.codex.home) || process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
}

function listDirDesc(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => b.name.localeCompare(a.name));
  } catch (_) {
    return [];
  }
}

// Walk YYYY/MM/DD newest-first, stop once we have `limit` rollout files.
function findRecentRollouts(sessionsDir, limit = 6) {
  const found = [];
  const walk = (dir, depth) => {
    if (found.length >= limit) return;
    const entries = listDirDesc(dir);
    const files = entries
      .filter((e) => e.isFile() && /^rollout-.*\.jsonl$/.test(e.name))
      .map((e) => {
        const p = path.join(dir, e.name);
        return { p, mtime: fs.statSync(p).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
    for (const f of files) {
      if (found.length >= limit) break;
      found.push(f);
    }
    if (depth < 4) {
      for (const e of entries) if (e.isDirectory()) walk(path.join(dir, e.name), depth + 1);
    }
  };
  walk(sessionsDir, 0);
  return found.sort((a, b) => b.mtime - a.mtime);
}

function readTail(file, maxBytes = 4 * 1024 * 1024) {
  const { size } = fs.statSync(file);
  const fd = fs.openSync(file, 'r');
  try {
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function normWindow(w, lineTsMs, label) {
  if (!w || w.used_percent == null) return null;
  let resetsAt = null;
  if (w.resets_at != null) resetsAt = Number(w.resets_at) * (Number(w.resets_at) < 1e12 ? 1000 : 1);
  else if (w.resets_in_seconds != null && lineTsMs) resetsAt = lineTsMs + Number(w.resets_in_seconds) * 1000;

  let used = Math.max(0, Math.min(100, Number(w.used_percent)));
  // Snapshot is older than the reset time → window has rolled over since.
  const stale = resetsAt != null && Date.now() > resetsAt;
  if (stale) used = 0;
  const mins = w.window_minutes;
  const autoLabel = mins ? (mins <= 360 ? `${Math.round(mins / 60)} 小時` : mins >= 10000 ? '本週' : `${Math.round(mins / 60)} 小時`) : label;
  return { key: label, core: true, label: autoLabel || label, usedPct: used, remainingPct: 100 - used, resetsAt: stale ? null : resetsAt, rolledOver: stale };
}

// Find the last line in a JSONL text that has a non-null rate_limits snapshot.
function latestSnapshotFromText(text) {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes('"rate_limits"')) continue;
    let j;
    try {
      j = JSON.parse(line);
    } catch (_) {
      continue;
    }
    const p = j.payload || j.msg || j;
    const rl = p.rate_limits || (p.info && p.info.rate_limits);
    if (!rl || (!rl.primary && !rl.secondary)) continue;
    const ts = j.timestamp ? Date.parse(j.timestamp) : null;
    return { rl, ts };
  }
  return null;
}

function parseSnapshot(snap) {
  const windows = [normWindow(snap.rl.primary, snap.ts, 'primary'), normWindow(snap.rl.secondary, snap.ts, 'secondary')].filter(Boolean);
  return { windows, plan: snap.rl.plan_type || null, snapshotAt: snap.ts };
}

async function getCodexUsage(cfg) {
  const sessions = path.join(codexHome(cfg), 'sessions');
  if (!fs.existsSync(sessions)) {
    return { ok: false, error: '找不到 ~/.codex/sessions，先用一次 Codex CLI' };
  }
  let best = null;
  for (const f of findRecentRollouts(sessions)) {
    try {
      const snap = latestSnapshotFromText(readTail(f.p));
      if (snap && (!best || (snap.ts || f.mtime) > (best.ts || 0))) best = { ...snap, ts: snap.ts || f.mtime };
    } catch (_) {}
  }
  if (!best) return { ok: false, error: '最近的 Codex session 裡沒有額度資料（需要較新版 Codex CLI）' };
  const parsed = parseSnapshot(best);
  return { ok: true, provider: 'codex', name: 'Codex', ...parsed, fetchedAt: Date.now() };
}

module.exports = { getCodexUsage, latestSnapshotFromText, parseSnapshot, findRecentRollouts, codexHome };
