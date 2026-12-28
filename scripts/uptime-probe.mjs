#!/usr/bin/env node
/**
 * 線上站點外部存活探針（通用脫敏版，零 Token、零外部依賴）
 * - 讀取 workspace-registry.json / release-status.json 中已發布的公開 HTTPS 網址
 * - 鎖檔與連續失敗狀態檔置於系統暫存目錄（os.tmpdir()），不污染工作樹
 * - 單次失敗僅寫入日誌（含 2MB 原地 ftruncate 輪轉），連續失敗達 2 次才去重寫入異常佇列（needs_human）與推播告警
 * - 恢復正常時發送一次恢復通知並歸零計數
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WORKSPACE_ROOT } from './lib/workspace-registry.mjs';

export const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_ALERT_THRESHOLD = 2;
export const DEFAULT_LOCK_STALE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_LOG_MAX_BYTES = 2 * 1024 * 1024;
export const DEFAULT_LOG_KEEP_BYTES = 512 * 1024;

const ENV_WHITELIST = new Set([
  'TELEGRAM_BOT_TOKEN',
  'ADMIN_TELEGRAM_CHAT_ID',
  'ALLOWED_USER_IDS',
  'UPTIME_PROBE_DISABLE_TELEGRAM',
]);

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function repoHash(repoDir) {
  return crypto.createHash('sha1').update(path.resolve(repoDir)).digest('hex').slice(0, 12);
}

export function resolveUptimeLockPath(repoDir = WORKSPACE_ROOT) {
  return path.join(os.tmpdir(), `antigravity-uptime-probe-${repoHash(repoDir)}.lock`);
}

export function resolveUptimeStatePath(repoDir = WORKSPACE_ROOT) {
  return path.join(os.tmpdir(), `antigravity-uptime-probe-state-${repoHash(repoDir)}.json`);
}

export function acquireUptimeLock(lockPath, { staleTtlMs = DEFAULT_LOCK_STALE_TTL_MS, repoDir = WORKSPACE_ROOT } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now(), repoDir: path.resolve(repoDir) }), 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return {
        acquired: true,
        lockPath,
        release: () => {
          try {
            if (!fs.existsSync(lockPath)) return;
            const current = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
            if (!current?.pid || Number(current.pid) === process.pid) fs.unlinkSync(lockPath);
          } catch {
            // ignore
          }
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let isStale = false;
      let holderPid = null;
      try {
        const stat = fs.statSync(lockPath);
        const ageMs = Date.now() - stat.mtimeMs;
        try {
          holderPid = Number(JSON.parse(fs.readFileSync(lockPath, 'utf8'))?.pid) || null;
        } catch {
          if (ageMs > 5_000) isStale = true;
        }
        if ((holderPid && !isPidAlive(holderPid)) || ageMs > staleTtlMs) isStale = true;
      } catch {
        continue;
      }
      if (isStale) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // ignore
        }
        continue;
      }
      return { acquired: false, lockPath, holderPid, release: () => {} };
    }
  }
  return { acquired: false, lockPath, holderPid: null, release: () => {} };
}

export function rotateLogFileIfNeeded(logPath, { maxBytes = DEFAULT_LOG_MAX_BYTES, keepBytes = DEFAULT_LOG_KEEP_BYTES } = {}) {
  if (!logPath || !fs.existsSync(logPath)) return { rotated: false, sizeBefore: 0, sizeAfter: 0 };
  try {
    const stat = fs.statSync(logPath);
    if (!stat.isFile() || stat.size <= maxBytes) return { rotated: false, sizeBefore: stat.size, sizeAfter: stat.size };
    const readSize = Math.min(stat.size, Math.max(1024, keepBytes));
    const fd = fs.openSync(logPath, 'r+');
    try {
      const buf = Buffer.allocUnsafe(readSize);
      fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
      const text = buf.toString('utf8');
      const nl = text.indexOf('\n');
      const tailText = nl !== -1 ? text.slice(nl + 1) : text;
      const nextBuf = Buffer.from(`[${new Date().toISOString()}] [uptime-probe] rotated log\n${tailText}`, 'utf8');
      fs.writeSync(fd, nextBuf, 0, nextBuf.length, 0);
      fs.ftruncateSync(fd, nextBuf.length);
      return { rotated: true, sizeBefore: stat.size, sizeAfter: nextBuf.length };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { rotated: false, sizeBefore: 0, sizeAfter: 0 };
  }
}

export function loadWhitelistRootEnv(repoDir = WORKSPACE_ROOT, baseEnv = process.env) {
  const merged = { ...baseEnv };
  const envPath = path.join(repoDir, '.env');
  if (!fs.existsSync(envPath)) return merged;
  try {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      if (!ENV_WHITELIST.has(key)) continue;
      if (merged[key] !== undefined && String(merged[key]).trim() !== '') continue;
      let val = trimmed.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
      merged[key] = val;
    }
  } catch {
    // ignore
  }
  return merged;
}

export function resolveTelegramConfig(env = process.env) {
  if (String(env.UPTIME_PROBE_DISABLE_TELEGRAM || '') === '1') {
    return { enabled: false, reason: 'disabled', token: '', chatIds: [] };
  }
  const token = String(env.TELEGRAM_BOT_TOKEN || '').trim();
  const rawIds = [env.ADMIN_TELEGRAM_CHAT_ID, env.ALLOWED_USER_IDS].filter(Boolean).join(',');
  const chatIds = [...new Set(rawIds.split(',').map((s) => s.trim()).filter(Boolean))];
  if (!token || chatIds.length === 0) return { enabled: false, reason: 'not_configured', token: '', chatIds: [] };
  return { enabled: true, reason: 'ok', token, chatIds };
}

async function sendTelegramAlert(message, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const cfg = resolveTelegramConfig(env);
  if (!cfg.enabled || typeof fetchImpl !== 'function') return { sent: false, reason: cfg.reason || 'no_fetch', delivered: 0 };
  let delivered = 0;
  for (const chatId of cfg.chatIds) {
    try {
      const res = await fetchImpl(`https://api.telegram.org/bot${cfg.token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text: String(message || '').slice(0, 3500) }),
        signal: AbortSignal.timeout(10_000),
      });
      if (res && res.ok) delivered += 1;
    } catch {
      // silent degrade
    }
  }
  return { sent: delivered > 0, reason: delivered > 0 ? 'ok' : 'degraded', delivered };
}

function isPublicHttpsUrl(url) {
  if (typeof url !== 'string' || !url.trim().startsWith('https://')) return false;
  try {
    const host = new URL(url.trim()).hostname.toLowerCase();
    return host !== 'localhost' && host !== '127.0.0.1' && host !== '0.0.0.0';
  } catch {
    return false;
  }
}

export function collectProbeTargets({
  repoDir = WORKSPACE_ROOT,
  registryPath = path.join(repoDir, 'workspace-registry.json'),
  releaseStatusPath = path.join(repoDir, 'release-status.json'),
} = {}) {
  const targets = [];
  const seen = new Set();
  const projectMap = new Map();
  const ignored = new Set();

  const add = ({ id, project, baseUrl, healthPath = '/api/health', kind }) => {
    if (!isPublicHttpsUrl(baseUrl)) return;
    const url = `${baseUrl.trim().replace(/\/+$/, '')}${healthPath.startsWith('/') ? healthPath : `/${healthPath}`}`;
    if (seen.has(url)) return;
    seen.add(url);
    targets.push({ id, project, baseUrl: baseUrl.trim().replace(/\/+$/, ''), healthPath, url, kind });
  };

  if (fs.existsSync(registryPath)) {
    try {
      const reg = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
      for (const p of reg.projects || []) {
        if (!p?.name) continue;
        if (p.tier === 'archived' || p.readOnly === true || p.tier === 'scratch') {
          ignored.add(p.name);
          continue;
        }
        projectMap.set(p.name, p);
        const directUrl = p.hosting?.productionUrl || p.productionUrl || p.publicUrl || '';
        if (directUrl) add({ id: p.name, project: p.name, baseUrl: directUrl, healthPath: p.healthPath || '/api/health', kind: 'registry-public' });
        if (p.tunnelUrl) add({ id: `${p.name}:tunnel`, project: p.name, baseUrl: p.tunnelUrl, healthPath: p.healthPath || '/api/health', kind: 'cloudflared-tunnel' });
      }
    } catch {
      // ignore
    }
  }

  if (fs.existsSync(releaseStatusPath)) {
    try {
      const doc = JSON.parse(fs.readFileSync(releaseStatusPath, 'utf8'));
      for (const [key, svc] of Object.entries(doc?.services || {})) {
        const projectName = svc?.id || key;
        if (ignored.has(projectName)) continue;
        const hp = projectMap.get(projectName)?.healthPath || '/api/health';
        const url = svc?.cloudRun?.url || svc?.productionUrl || svc?.publicUrl || '';
        if (url) add({ id: projectName, project: projectName, baseUrl: url, healthPath: hp, kind: 'cloud-run' });
        if (svc?.tunnelUrl) add({ id: `${projectName}:tunnel`, project: projectName, baseUrl: svc.tunnelUrl, healthPath: hp, kind: 'cloudflared-tunnel' });
      }
    } catch {
      // ignore
    }
  }

  return targets;
}

function appendNeedsHumanIncident(queuePath, record) {
  fs.mkdirSync(path.dirname(queuePath), { recursive: true });
  const existing = fs.existsSync(queuePath)
    ? fs
        .readFileSync(queuePath, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        })
        .filter(Boolean)
    : [];

  const nowIso = new Date().toISOString();
  const idx = existing.findIndex(
    (item) => item.project === record.project && item.signature === record.signature && item.status !== 'fixed'
  );
  let deduplicated = false;
  let saved;
  if (idx !== -1) {
    deduplicated = true;
    saved = { ...existing[idx], count: Number(existing[idx].count || 1) + 1, lastSeen: nowIso, message: record.message, status: 'needs_human', autoFixDisabled: true };
    existing[idx] = saved;
  } else {
    saved = {
      id: `INC-${nowIso.replace(/[-:T.]/g, '').slice(0, 8)}-${record.signature.slice(0, 6)}-${String(existing.length + 1).padStart(3, '0')}`,
      ...record,
      firstSeen: nowIso,
      lastSeen: nowIso,
      count: 1,
      status: 'needs_human',
      autoFixDisabled: true,
    };
    existing.push(saved);
  }
  const tmpPath = `${queuePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${existing.map((i) => JSON.stringify(i)).join('\n')}\n`, 'utf8');
  fs.renameSync(tmpPath, queuePath);
  return { deduplicated, incident: saved };
}

export async function runUptimeProbe(options = {}) {
  const repoDir = path.resolve(options.repoDir || WORKSPACE_ROOT);
  const dryRun = Boolean(options.dryRun);
  const timeoutMs = Math.max(200, Number(options.timeoutMs || DEFAULT_TIMEOUT_MS));
  const alertThreshold = Math.max(1, Number(options.alertThreshold || DEFAULT_ALERT_THRESHOLD));
  const logPath = options.logPath !== undefined ? options.logPath : path.join(repoDir, 'logs', 'uptime-probe.log');
  const queuePath = options.queuePath || path.join(repoDir, 'logs', 'incident-queue.jsonl');
  const lockPath = options.lockPath || resolveUptimeLockPath(repoDir);
  const statePath = options.statePath || resolveUptimeStatePath(repoDir);
  const notifyEnabled = options.notify !== false;
  const env = loadWhitelistRootEnv(repoDir, options.env || process.env);
  const fetchImpl = options.fetchImpl || globalThis.fetch;

  const targets = Array.isArray(options.targets)
    ? options.targets
    : collectProbeTargets({ repoDir, registryPath: options.registryPath, releaseStatusPath: options.releaseStatusPath });

  const lock = acquireUptimeLock(lockPath, { repoDir });
  if (!lock.acquired) {
    return { ok: true, action: 'locked_skipped', lockPath, lockHolderPid: lock.holderPid };
  }

  try {
    if (dryRun) {
      return { ok: true, action: 'dry_run', repoDir, lockPath, statePath, logPath, targets, telegramConfigured: resolveTelegramConfig(env).enabled };
    }

    rotateLogFileIfNeeded(logPath);
    const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : { targets: {} };
    if (!state.targets) state.targets = {};
    const stamp = new Date().toISOString();
    const results = [];
    const alertsSent = [];
    const recoveriesSent = [];
    const incidents = [];
    const appendLog = (line) => {
      if (!logPath) return;
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.appendFileSync(logPath, `${line}\n`, 'utf8');
    };

    for (const target of targets) {
      let ok = false;
      let status = null;
      let detail = '';
      const startedAt = Date.now();
      try {
        const res = await fetchImpl(target.url, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
        status = res.status;
        ok = res.status === 200;
        detail = `HTTP ${res.status}`;
      } catch (err) {
        detail = err?.message || String(err);
      }
      const latencyMs = Date.now() - startedAt;
      const prev = state.targets[target.id] || { consecutiveFailures: 0, alerted: false };

      if (ok) {
        const wasAlerted = Boolean(prev.alerted);
        state.targets[target.id] = { consecutiveFailures: 0, alerted: false, lastStatus: status, lastError: null, lastCheckedAt: stamp };
        if (wasAlerted) {
          appendLog(`[${stamp}] RECOVERED ${target.id} ${target.url}`);
          const tg = notifyEnabled
            ? await sendTelegramAlert(`✅ [Uptime 恢復] ${target.project} (${target.url}) 已恢復正常`, { env, fetchImpl })
            : { sent: false, reason: 'notify_disabled', delivered: 0 };
          recoveriesSent.push({ targetId: target.id, url: target.url, telegram: tg });
        }
        results.push({ ...target, ok: true, status, latencyMs, consecutiveFailures: 0, alerted: false, recovered: wasAlerted });
      } else {
        const nextFailures = Number(prev.consecutiveFailures || 0) + 1;
        let alerted = Boolean(prev.alerted);
        appendLog(`[${stamp}] FAIL #${nextFailures} ${target.id} ${target.url} -> ${detail}`);
        if (nextFailures >= alertThreshold) {
          const sig = crypto.createHash('sha256').update(`${target.project}|UptimeProbeError|${target.id}`).digest('hex').slice(0, 16);
          incidents.push({
            targetId: target.id,
            ...appendNeedsHumanIncident(queuePath, {
              project: target.project,
              errorType: 'UptimeProbeError',
              signature: sig,
              endpoint: target.url,
              message: `[UPTIME_PROBE][NEEDS_HUMAN] ${target.project} 連續 ${nextFailures} 次失敗 (${target.url}): ${detail}`,
              source: 'uptime-probe',
            }),
          });
          if (!alerted) {
            const tg = notifyEnabled
              ? await sendTelegramAlert(`🚨 [Uptime 告警] ${target.project} 連續 ${nextFailures} 次存活探測失敗 (${target.url}): ${detail}`, { env, fetchImpl })
              : { sent: false, reason: 'notify_disabled', delivered: 0 };
            alerted = true;
            alertsSent.push({ targetId: target.id, url: target.url, consecutiveFailures: nextFailures, telegram: tg });
          }
        }
        state.targets[target.id] = { consecutiveFailures: nextFailures, alerted, lastStatus: status, lastError: detail, lastCheckedAt: stamp };
        results.push({ ...target, ok: false, status, latencyMs, consecutiveFailures: nextFailures, alerted, recovered: false });
      }
    }

    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const tmp = `${statePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, statePath);

    const failed = results.filter((r) => !r.ok);
    if (failed.length === 0) appendLog(`[${stamp}] PASS (${results.length}/${results.length})`);
    return { ok: failed.length === 0, action: failed.length === 0 ? 'passed' : 'degraded', total: results.length, failedCount: failed.length, results, alertsSent, recoveriesSent, incidents };
  } finally {
    lock.release();
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  const dryRun = process.argv.includes('--dry-run');
  const json = process.argv.includes('--json');
  const notify = !process.argv.includes('--no-notify');
  const res = await runUptimeProbe({ dryRun, notify });
  console.log(json ? JSON.stringify(res, null, 2) : `[uptime-probe] ${res.action} (targets=${res.targets?.length ?? res.total ?? 0})`);
}
