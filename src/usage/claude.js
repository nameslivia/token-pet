// Claude subscription quota (Pro / Max).
// Uses the same endpoint Claude Code's /usage screen calls:
//   GET https://api.anthropic.com/api/oauth/usage
// with the OAuth token Claude Code stores in the macOS Keychain
// (service "Claude Code-credentials"), or ~/.claude/.credentials.json as fallback.
// This endpoint is not officially documented and may change.
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';

function readKeychain() {
  if (process.platform !== 'darwin') return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      'security',
      ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
      { timeout: 15000 },
      (err, stdout) => resolve(err ? null : String(stdout).trim())
    );
  });
}

function parseCredentialBlob(raw) {
  if (!raw) return null;
  try {
    const j = JSON.parse(raw);
    const o = j.claudeAiOauth || j;
    if (o && o.accessToken) return { token: o.accessToken, expiresAt: o.expiresAt || null };
  } catch (_) {
    // Some setups store the bare token string.
    if (/^sk-ant-/.test(raw)) return { token: raw, expiresAt: null };
  }
  return null;
}

async function getToken(cfg) {
  const manual = (cfg && cfg.claude && cfg.claude.oauthToken) || process.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (manual) return { token: manual, expiresAt: null, source: 'config' };

  const fromKeychain = parseCredentialBlob(await readKeychain());
  if (fromKeychain) return { ...fromKeychain, source: 'keychain' };

  const file = path.join(os.homedir(), '.claude', '.credentials.json');
  if (fs.existsSync(file)) {
    const fromFile = parseCredentialBlob(fs.readFileSync(file, 'utf8'));
    if (fromFile) return { ...fromFile, source: 'file' };
  }
  return null;
}

// utilization comes back as a percentage already (e.g. 35.0, or 1.0 = 1%).
function toPct(u) {
  if (u == null || isNaN(u)) return null;
  return Number(u);
}

function parseUsage(j) {
  const windows = [];
  const add = (key, label) => {
    const w = j && j[key];
    if (!w || w.utilization == null) return;
    const used = Math.max(0, Math.min(100, toPct(w.utilization)));
    windows.push({
      key,
      label,
      // model-specific weekly caps don't stop you from working, so they don't affect mood
      core: key === 'five_hour' || key === 'seven_day',
      usedPct: used,
      remainingPct: 100 - used,
      resetsAt: w.resets_at ? new Date(w.resets_at).getTime() : null
    });
  };
  add('five_hour', '5 小時');
  add('seven_day', '本週');
  add('seven_day_opus', '本週 Opus');
  add('seven_day_sonnet', '本週 Sonnet');
  return windows;
}

async function getClaudeUsage(cfg) {
  const cred = await getToken(cfg);
  if (!cred) {
    return { ok: false, error: '找不到 Claude Code 登入資訊，先在終端機跑一次 `claude` 並登入' };
  }
  if (cred.expiresAt && Date.now() > cred.expiresAt) {
    return { ok: false, error: 'Claude token 過期了，開一下 Claude Code 讓它自動更新' };
  }
  try {
    const res = await fetch(USAGE_URL, {
      headers: {
        Authorization: `Bearer ${cred.token}`,
        'anthropic-beta': 'oauth-2025-04-20',
        'Content-Type': 'application/json',
        'User-Agent': 'token-pet/0.1'
      },
      signal: AbortSignal.timeout(15000)
    });
    if (res.status === 401 || res.status === 403) {
      return { ok: false, error: 'Claude 授權失敗，開一下 Claude Code 重新整理登入' };
    }
    if (!res.ok) return { ok: false, error: `Claude API 回傳 ${res.status}` };
    const windows = parseUsage(await res.json());
    if (!windows.length) return { ok: false, error: '沒有拿到額度資料（API key 計費帳號不適用）' };
    return { ok: true, provider: 'claude', name: 'Claude', windows, fetchedAt: Date.now() };
  } catch (e) {
    return { ok: false, error: `Claude 連線失敗：${e.message}` };
  }
}

module.exports = { getClaudeUsage, parseUsage, parseCredentialBlob };
