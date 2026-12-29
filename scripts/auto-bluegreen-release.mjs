#!/usr/bin/env node
/**
 * 每日自動藍綠部署與線上驗收排程引擎（Auto Blue-Green Release）
 * - 純 Node.js ESM，零外部依賴
 * - 每日 07:00 與 19:00 由 macOS LaunchAgent 觸發（亦可手動執行）
 *
 * 功能：
 *   1. 防重入鎖檔：.ai/auto-release.lock（含 isPidAlive 死鎖回收與 2h TTL）
 *   2. 逐倉未上線差異檢測（預設從 workspace-registry.json 讀取可部署 active-cloud 網站）
 *      - 比對各倉庫 git rev-parse HEAD 與 release-status.json / 線上 /api/health 版本資訊
 *   3. 三重安全跳過條件（任一成立即跳過該倉庫並記錄具體原因，絕不誤推半成品）：
 *      (a) .ai/active-tasks.json 有存活活躍任務，或 .ai/resume-schedule.json 有該倉 pending/未完成任務
 *      (b) 工作區不乾淨（git status --porcelain 非空）或尚未推送到 upstream（git rev-list @{u}..HEAD 非空）
 *      (c) 列入 .ai/release-hold.json 暫緩發版清單（支援全域暫緩、單倉暫緩與 until 到期自動解鎖）
 *   4. 全自動藍綠部署＋線上驗收＋預覽埠清理＋版控閉環：
 *      - npx tsc --noEmit && npm run build（失敗立即中止該倉，絕不切流量）
 *      - 呼叫既有藍綠部署（子專案 deploy:bg 或根目錄 npm run deploy:bg -- --service <name>）
 *      - 線上驗收（帶 GATE_AUDIT_BYPASS_TOKEN 環境變數執行 audit:ui / audit:prod / 健康探測）
 *      - 驗收通過後自動釋放該倉庫本地預覽埠（絕不誤殺受保護埠如 3000 Bot 埠）
 *      - 原子更新 release-status.json、附加 docs/RELEASE_LOG.md（若存在），並自動 commit + push origin main
 *   5. 無論是否有倉庫觸發部署，皆發送精簡結構化總結戰報至 Telegram（依根目錄 .env 白名單）
 *
 * 用法：
 *   node scripts/auto-bluegreen-release.mjs [--dry-run] [--force-repo <name>] [--no-notify] [--json]
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_WORKSPACE_ROOT = path.resolve(process.env.WORKSPACE_ROOT || path.join(__dirname, '..'));
export const DEFAULT_LOCK_TTL_MS = 2 * 60 * 60 * 1000; // 2 小時
export const DEFAULT_LOG_MAX_BYTES = 2 * 1024 * 1024;
export const DEFAULT_LOG_KEEP_BYTES = 512 * 1024;
export const DEFAULT_HEALTH_TIMEOUT_MS = 15_000;
export const DEFAULT_ACTIVE_TASK_TTL_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_SCHEDULE_HOURS = [7, 19];
export const DEFAULT_SCHEDULE_WINDOW_MINUTES = 120; // 原定 07:00 / 19:00 起算 2 小時內
export const DEFAULT_NETWORK_RETRIES = 3;
export const DEFAULT_NETWORK_RETRY_DELAY_MS = 10_000;
export const NETWORK_PROBE_URLS = [
  { name: 'GitHub', url: 'https://api.github.com' },
  { name: 'GCP', url: 'https://run.googleapis.com' },
];
const CROSS_SITE_KEYWORD_RE = /(?:跨站|cross[-_\s]?site|multi[-_\s]?site|gatestore|ssot)/i;

/** 預設 5 個可部署網站（若 workspace-registry.json 存在則優先依 active-cloud && !localReadyOnly 動態解析） */
export const DEFAULT_TARGET_REPOS = [
  'craftlab-portfolio',
  'arcade-games',
  'mentor-studio',
  'smartdeal-finder',
  'time-rental-studio',
];

/** audit-ui-e2e.mjs 支援之站點清單 */
const AUDIT_UI_SUPPORTED_REPOS = new Set([
  'craftlab-portfolio',
  'mentor-studio',
  'arcade-games',
  'smartdeal-finder',
]);

/** 絕對禁止誤殺的受保護埠號（3000 = remote-agent-bot 常駐指揮中心） */
export const PROTECTED_PORTS = new Set([3000]);

/** 根目錄 .env 白名單鍵名（嚴禁跨專案讀 .env） */
const ENV_WHITELIST = new Set([
  'TELEGRAM_BOT_TOKEN',
  'ADMIN_TELEGRAM_CHAT_ID',
  'ALLOWED_USER_IDS',
  'GATE_AUDIT_BYPASS_TOKEN',
  'AUTO_RELEASE_DISABLE_TELEGRAM',
  'AUTO_RELEASE_PROTECTED_PORTS',
]);

/** 格式化台北時間 YYYY-MM-DD HH:mm:ss */
export function formatTaipeiTimestamp(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const map = new Map(parts.map((p) => [p.type, p.value]));
  const hour = String(parseInt(map.get('hour') || '00', 10) % 24).padStart(2, '0');
  return `${map.get('year')}-${map.get('month')}-${map.get('day')} ${hour}:${map.get('minute')}:${map.get('second')}`;
}

/** 判斷 PID 是否仍存活 */
export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/** 原地 2MB 日誌輪轉（保留最新完整行與原 inode） */
export function rotateLogIfNeeded(
  logPath,
  { maxBytes = DEFAULT_LOG_MAX_BYTES, keepBytes = DEFAULT_LOG_KEEP_BYTES } = {}
) {
  if (!logPath || !fs.existsSync(logPath)) return;
  try {
    const stat = fs.statSync(logPath);
    if (!stat.isFile() || stat.size <= maxBytes) return;
    const readSize = Math.min(stat.size, Math.max(1024, keepBytes));
    const fd = fs.openSync(logPath, 'r+');
    try {
      const buf = Buffer.allocUnsafe(readSize);
      fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
      const text = buf.toString('utf8');
      const nl = text.indexOf('\n');
      const tailText = nl !== -1 ? text.slice(nl + 1) : text;
      const notice = `[${formatTaipeiTimestamp()}] [auto-bluegreen-release] 日誌超過 ${maxBytes}B，已原地輪轉\n`;
      const nextBuf = Buffer.from(notice + tailText, 'utf8');
      fs.writeSync(fd, nextBuf, 0, nextBuf.length, 0);
      fs.ftruncateSync(fd, nextBuf.length);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // 忽略輪轉異常避免中斷排程
  }
}

function appendLog(logPath, line) {
  if (!logPath) return;
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    rotateLogIfNeeded(logPath);
    fs.appendFileSync(logPath, `[${formatTaipeiTimestamp()}] ${line}\n`, 'utf8');
  } catch {
    // ignore
  }
}

/** 安全讀取 JSON（不存在或損壞時回傳 fallback） */
function readJsonSafe(filePath, fallback = null) {
  if (!filePath || !fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

/** 原子寫入 JSON */
function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/** 僅讀取主工作區根目錄 .env 白名單鍵名 */
export function loadWhitelistRootEnv(workspaceRoot = DEFAULT_WORKSPACE_ROOT, baseEnv = process.env) {
  const merged = { ...baseEnv };
  const envPath = path.join(workspaceRoot, '.env');
  if (!fs.existsSync(envPath)) return merged;
  try {
    const raw = fs.readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      if (!ENV_WHITELIST.has(key)) continue;
      if (merged[key] !== undefined && String(merged[key]).trim() !== '') continue;
      let val = trimmed.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      merged[key] = val;
    }
  } catch {
    // 優雅降級
  }
  return merged;
}

/** 取得受保護埠號清單（預設保護 3000，支援環境變數擴充） */
export function getProtectedPorts(env = process.env) {
  const ports = new Set(PROTECTED_PORTS);
  const extra = String(env.AUTO_RELEASE_PROTECTED_PORTS || '').trim();
  if (extra) {
    for (const token of extra.split(',')) {
      const n = Number.parseInt(token.trim(), 10);
      if (Number.isInteger(n) && n > 0 && n <= 65535) ports.add(n);
    }
  }
  return ports;
}

/**
 * 取得跨行程防重入排他鎖（.ai/auto-release.lock + isPidAlive 死鎖回收 + TTL）
 */
export function acquireReleaseLock(
  lockPath,
  { ttlMs = DEFAULT_LOCK_TTL_MS, pid = process.pid, now = () => Date.now(), pidChecker = isPidAlive } = {}
) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      const payload = {
        pid,
        startedAt: new Date(now()).toISOString(),
        timestamp: now(),
      };
      try {
        fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return {
        acquired: true,
        recoveredStale: attempt > 0,
        lockPath,
        release: () => {
          try {
            if (!fs.existsSync(lockPath)) return;
            const current = readJsonSafe(lockPath, {});
            if (!current?.pid || Number(current.pid) === Number(pid)) {
              fs.unlinkSync(lockPath);
            }
          } catch {
            // ignore
          }
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let holderPid = null;
      let staleReason = '';
      try {
        const stat = fs.statSync(lockPath);
        const ageMs = now() - stat.mtimeMs;
        const parsed = readJsonSafe(lockPath, null);
        holderPid = Number(parsed?.pid) || null;
        const startedMs = parsed?.timestamp ? Number(parsed.timestamp) : Date.parse(parsed?.startedAt || '');
        const effectiveAge = Number.isFinite(startedMs) ? now() - startedMs : ageMs;

        if (holderPid && !pidChecker(holderPid)) {
          staleReason = `pid_dead(${holderPid})`;
        } else if (!holderPid && ageMs > 5_000) {
          staleReason = 'corrupted_lock';
        } else if (effectiveAge > ttlMs) {
          staleReason = `ttl_expired(${Math.round(effectiveAge / 60_000)}m)`;
        }
      } catch {
        continue;
      }

      if (staleReason) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // ignore
        }
        continue;
      }

      return {
        acquired: false,
        lockPath,
        holderPid,
        reason: `鎖檔已被執行中進程佔用 (PID: ${holderPid || 'unknown'})`,
        release: () => {},
      };
    }
  }
  return {
    acquired: false,
    lockPath,
    holderPid: null,
    reason: '重試回收陳舊鎖檔失敗',
    release: () => {},
  };
}

/**
 * 解析 CLI 參數
 */
export function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    dryRun: false,
    scheduled: false,
    ignoreWindow: false,
    skipNetworkCheck: false,
    skipSsotCheck: false,
    forceRepos: [],
    noNotify: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--scheduled') {
      opts.scheduled = true;
    } else if (arg === '--ignore-window') {
      opts.ignoreWindow = true;
    } else if (arg === '--skip-network-check') {
      opts.skipNetworkCheck = true;
    } else if (arg === '--skip-ssot-check') {
      opts.skipSsotCheck = true;
    } else if (arg === '--no-notify') {
      opts.noNotify = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--force-repo' && argv[i + 1]) {
      for (const name of argv[i + 1].split(',').map((s) => s.trim()).filter(Boolean)) {
        opts.forceRepos.push(name);
      }
      i += 1;
    } else if (arg.startsWith('--force-repo=')) {
      for (const name of arg.slice('--force-repo='.length).split(',').map((s) => s.trim()).filter(Boolean)) {
        opts.forceRepos.push(name);
      }
    } else {
      throw new Error(`無法辨識的參數：${arg}`);
    }
  }
  opts.forceRepos = [...new Set(opts.forceRepos)];
  return opts;
}

/**
 * 檢查是否處於排程允許時間窗內（台北時間 07:00~09:00 或 19:00~21:00，即距原定時段 <= 2 小時）
 */
export function checkScheduleWindow(
  nowMs = Date.now(),
  { scheduleHours = DEFAULT_SCHEDULE_HOURS, windowMinutes = DEFAULT_SCHEDULE_WINDOW_MINUTES, timeZone = 'Asia/Taipei' } = {}
) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(nowMs));
  const map = new Map(parts.map((p) => [p.type, p.value]));
  const hour = Number.parseInt(map.get('hour') || '0', 10) % 24;
  const minute = Number.parseInt(map.get('minute') || '0', 10);
  const currentTotalMin = hour * 60 + minute;

  let matchedHour = null;
  let minElapsed = Infinity;
  for (const sh of scheduleHours) {
    const startMin = sh * 60;
    const elapsed = (currentTotalMin - startMin + 1440) % 1440;
    if (elapsed < minElapsed) {
      minElapsed = elapsed;
      matchedHour = sh;
    }
  }
  const inWindow = minElapsed >= 0 && minElapsed <= windowMinutes;
  const slotLabel = `${String(matchedHour).padStart(2, '0')}:00`;
  return {
    inWindow,
    timeZone,
    currentTime: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    nearestSlot: slotLabel,
    elapsedMinutes: minElapsed,
    windowMinutes,
    reason: inWindow
      ? `處於 ${slotLabel} 正常時間窗內（已過 ${minElapsed} 分鐘）`
      : `已超過 ${slotLabel} 排程時間窗上限（已過 ${minElapsed} 分鐘 > ${windowMinutes} 分鐘，疑似休眠補跑）`,
  };
}

/**
 * 探測 GitHub 與 GCP 網路連通性（最多重試 3 次，每次間隔 10 秒）
 * 任何 HTTP 狀態回應（含 401/403/404）皆代表 TCP/TLS/HTTPS 已連通。
 */
export async function probeNetworkReadiness({
  targets = NETWORK_PROBE_URLS,
  retries = DEFAULT_NETWORK_RETRIES,
  retryDelayMs = DEFAULT_NETWORK_RETRY_DELAY_MS,
  timeoutMs = 8_000,
  fetchImpl = globalThis.fetch,
  sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  let lastFailures = [];
  for (let attempt = 1; attempt <= Math.max(1, retries); attempt += 1) {
    const checks = await Promise.all(
      targets.map(async (t) => {
        try {
          const res = await fetchImpl(t.url, {
            method: 'HEAD',
            signal: AbortSignal.timeout(timeoutMs),
          });
          return { name: t.name, url: t.url, ok: true, status: res.status };
        } catch (err) {
          return { name: t.name, url: t.url, ok: false, error: err?.message || String(err) };
        }
      })
    );
    const failed = checks.filter((c) => !c.ok);
    if (failed.length === 0) {
      return { ok: true, attempt, checks, reason: `GitHub 與 GCP 網路連通（第 ${attempt} 次探測）` };
    }
    lastFailures = failed;
    if (attempt < retries && retryDelayMs > 0) {
      await sleepFn(retryDelayMs);
    }
  }
  return {
    ok: false,
    attempt: retries,
    failed: lastFailures,
    reason: `網路未就緒（重試 ${retries} 次失敗：${lastFailures.map((f) => `${f.name}: ${f.error}`).join('; ')}）`,
  };
}

/**
 * 計算多份 gateStore.ts 之 SHA-256，確保跨站 SSOT 完全一致
 */
export function checkGateStoreConsistency(workspaceRoot, projects = null) {
  const targetList = Array.isArray(projects)
    ? projects.map((p) => (typeof p === 'string' ? p : p?.name)).filter(Boolean)
    : resolveTargetProjects(workspaceRoot).map((p) => p.name);

  const hashes = [];
  for (const repoName of targetList) {
    const filePath = path.join(workspaceRoot, repoName, 'src', 'lib', 'gateStore.ts');
    if (!fs.existsSync(filePath)) continue;
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
    hashes.push({ repo: repoName, filePath, sha256 });
  }
  if (hashes.length <= 1) {
    return { ok: true, count: hashes.length, hashes, reason: hashes.length === 1 ? '僅單站含 gateStore.ts' : '無 gateStore.ts' };
  }
  const uniqueHashes = [...new Set(hashes.map((h) => h.sha256))];
  if (uniqueHashes.length > 1) {
    return {
      ok: false,
      count: hashes.length,
      uniqueHashes,
      hashes,
      reason: `gateStore.ts SHA-256 不一致（${hashes.map((h) => `${h.repo}:${h.sha256.slice(0, 8)}`).join(', ')}）`,
    };
  }
  return {
    ok: true,
    count: hashes.length,
    sha256: uniqueHashes[0],
    hashes,
    reason: `${hashes.length} 份 gateStore.ts SHA-256 一致（${uniqueHashes[0].slice(0, 12)}）`,
  };
}

/**
 * 檢查 active-tasks.json 與 resume-schedule.json 是否存在跨站同步中未完成任務
 */
export function checkCrossSiteSyncTasks(activeTasksData, resumeScheduleData, { nowMs = Date.now(), ttlMs = DEFAULT_ACTIVE_TASK_TTL_MS, pidChecker = isPidAlive } = {}) {
  const conflicts = [];
  const tasks = Array.isArray(activeTasksData?.tasks) ? activeTasksData.tasks : [];
  for (const t of tasks) {
    if (!t || typeof t !== 'object') continue;
    const startedMs = Date.parse(t.startedAt || '');
    if (!Number.isFinite(startedMs) || nowMs - startedMs > ttlMs || !pidChecker(t.pid)) continue;
    const text = `${t.summary || ''} ${(t.scopes || []).join(' ')}`;
    if (t.crossSiteSync === true || t.crossRepo === true || CROSS_SITE_KEYWORD_RE.test(text)) {
      conflicts.push(`active-task(${t.taskId || 'unknown'}: "${String(t.summary || '').slice(0, 40)}")`);
    }
  }

  const pendingStatuses = new Set(['pending', 'in_progress', 'paused_quota', 'queued', 'running', 'waiting']);
  const scheduleItems = [
    ...(Array.isArray(resumeScheduleData?.queue) ? resumeScheduleData.queue : []),
    ...(Array.isArray(resumeScheduleData?.tasks) ? resumeScheduleData.tasks : []),
  ];
  for (const item of scheduleItems) {
    if (!item || typeof item !== 'object') continue;
    const status = String(item.status || 'pending').trim().toLowerCase();
    if (!pendingStatuses.has(status)) continue;
    const text = `${item.summary || ''} ${item.title || ''} ${item.repo || ''} ${(item.scopes || []).join(' ')}`;
    if (item.crossSiteSync === true || item.crossRepo === true || CROSS_SITE_KEYWORD_RE.test(text)) {
      conflicts.push(`resume-schedule(${item.id || item.taskId || 'unknown'}: status=${status})`);
    }
  }
  return {
    ok: conflicts.length === 0,
    conflicts,
    reason: conflicts.length === 0 ? '無跨站同步未完成任務' : `偵測到跨站同步未完成任務：${conflicts.join(', ')}`,
  };
}

/**
 * 跨站 SSOT 一致性守門（check-guardrails + gateStore SHA-256 + 跨站同步任務）
 */
export function runCrossSiteSsotGate({ workspaceRoot, projects, activeTasks, resumeSchedule, nowMs = Date.now(), env = process.env }) {
  const issues = [];
  const details = {};

  // 1. check-guardrails.mjs
  const guardrailsScript = path.join(workspaceRoot, 'scripts', 'check-guardrails.mjs');
  if (fs.existsSync(guardrailsScript)) {
    const gr = runExec(process.execPath, [guardrailsScript], { cwd: workspaceRoot, env, timeoutMs: 60_000 });
    details.guardrails = { ok: gr.ok, output: (gr.stdout || gr.stderr).trim().slice(0, 200) };
    if (!gr.ok) issues.push(`check-guardrails.mjs 未通過：${(gr.stderr || gr.stdout).trim().slice(0, 140)}`);
  }

  // 2. gateStore.ts SHA-256 一致性
  const gs = checkGateStoreConsistency(workspaceRoot, projects);
  details.gateStore = gs;
  if (!gs.ok) issues.push(gs.reason);

  // 3. 跨站同步未完成任務
  const cs = checkCrossSiteSyncTasks(activeTasks, resumeSchedule, { nowMs });
  details.crossSiteTasks = cs;
  if (!cs.ok) issues.push(cs.reason);

  return {
    ok: issues.length === 0,
    issues,
    details,
    summary: issues.length === 0 ? `SSOT 守門通過（${gs.reason}）` : issues.join('；'),
  };
}

/**
 * 將驗收失敗自動回滾的倉庫寫入 .ai/release-hold.json（保留既有 hold）
 */
export function recordAutoRollbackHold(
  holdPath,
  { repo, detail = '', failedRevision = null, rolledBackTo = null, now = new Date() }
) {
  const existing = readJsonSafe(holdPath, {}) || {};
  const next = { ...existing };
  const list = Array.isArray(next.repos) ? [...next.repos] : [];
  const filtered = list.filter((item) => {
    if (typeof item === 'string') return item !== repo;
    return String(item?.repo || item?.name || '').trim() !== repo;
  });
  filtered.push({
    repo,
    reason: 'auto_rollback_on_error',
    detail: String(detail || '').slice(0, 240),
    failedRevision,
    rolledBackTo,
    at: now.toISOString(),
  });
  next.repos = filtered;
  next.updatedAt = now.toISOString();
  writeJsonAtomic(holdPath, next);
  return next;
}

/**
 * 從 workspace-registry.json 取得可部署網站目標清單
 */
export function resolveTargetProjects(workspaceRoot = DEFAULT_WORKSPACE_ROOT, forceRepos = []) {
  const registryPath = path.join(workspaceRoot, 'workspace-registry.json');
  const registry = readJsonSafe(registryPath, null);
  const allProjects = Array.isArray(registry?.projects) ? registry.projects : [];
  const deployable = allProjects.filter(
    (p) => p && p.tier === 'active-cloud' && p.localReadyOnly !== true && p.readOnly !== true && p.cloudRunService
  );

  let selected = deployable.length > 0
    ? deployable
    : DEFAULT_TARGET_REPOS.map((name) => ({ name, cloudRunService: name, healthPath: '/api/health' }));

  if (forceRepos.length > 0) {
    const forceSet = new Set(forceRepos);
    const byName = new Map(selected.map((p) => [p.name, p]));
    const resolved = [];
    for (const name of forceSet) {
      const matched = byName.get(name) || allProjects.find((p) => p?.name === name || p?.cloudRunService === name);
      if (!matched) {
        throw new Error(`--force-repo 找不到倉庫 "${name}"`);
      }
      if (matched.tier === 'archived' || matched.readOnly === true) {
        throw new Error(`拒絕部署封存唯讀倉庫：${matched.name}`);
      }
      if (matched.tier !== 'active-cloud' || !matched.cloudRunService) {
        throw new Error(`倉庫 "${matched.name}" 非 active-cloud 可部署網站`);
      }
      resolved.push(matched);
    }
    selected = resolved;
  }

  return selected;
}

/** 執行 Git 指令 */
function runGit(args, cwd) {
  try {
    const out = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    });
    return { ok: true, stdout: out.trim(), stderr: '' };
  } catch (err) {
    return {
      ok: false,
      stdout: String(err?.stdout || '').trim(),
      stderr: String(err?.stderr || err?.message || '').trim(),
    };
  }
}

/**
 * 檢查 .ai/active-tasks.json 是否含有該倉庫的活躍任務（含 PID 存活與 TTL 過濾）
 */
export function checkActiveTaskConflict(
  repoName,
  activeTasksData,
  { nowMs = Date.now(), ttlMs = DEFAULT_ACTIVE_TASK_TTL_MS, pidChecker = isPidAlive } = {}
) {
  const tasks = Array.isArray(activeTasksData?.tasks) ? activeTasksData.tasks : [];
  const normRepo = repoName.toLowerCase();
  for (const t of tasks) {
    if (!t || typeof t !== 'object') continue;
    const startedMs = Date.parse(t.startedAt || '');
    const expired = !Number.isFinite(startedMs) || nowMs - startedMs > ttlMs;
    if (expired || !pidChecker(t.pid)) continue;

    const taskRepo = String(t.repo || '').trim().toLowerCase();
    const taskRepoBase = taskRepo.includes('/') ? path.basename(taskRepo) : taskRepo;
    const scopes = Array.isArray(t.scopes) ? t.scopes.map((s) => String(s || '').replace(/\\/g, '/').toLowerCase()) : [];

    const repoMatch = taskRepo === normRepo || taskRepoBase === normRepo;
    const scopeMatch = scopes.some((s) => s === normRepo || s.startsWith(`${normRepo}/`));
    if (repoMatch || scopeMatch) {
      return {
        blocked: true,
        reason: `活躍任務鎖定中 (taskId=${t.taskId || 'unknown'}, PID=${t.pid}, 摘要="${String(t.summary || '').slice(0, 60)}")`,
      };
    }
  }
  return { blocked: false, reason: null };
}

/**
 * 檢查 .ai/resume-schedule.json 是否含有該倉庫的 pending / 未完成自動續跑任務
 */
export function checkResumeScheduleConflict(repoName, resumeScheduleData) {
  if (!resumeScheduleData || typeof resumeScheduleData !== 'object') {
    return { blocked: false, reason: null };
  }
  const normRepo = repoName.toLowerCase();
  const pendingStatuses = new Set(['pending', 'in_progress', 'paused_quota', 'queued', 'running', 'waiting']);

  const matchesRepo = (item) => {
    const candidates = [item?.repo, item?.project, item?.service, item?.target]
      .filter(Boolean)
      .map((s) => String(s).trim().toLowerCase());
    if (candidates.some((c) => c === normRepo || path.basename(c) === normRepo)) return true;
    const scopeStr = Array.isArray(item?.scopes) ? item.scopes.join(' ').toLowerCase() : String(item?.scope || '').toLowerCase();
    return scopeStr.includes(`${normRepo}/`) || scopeStr.split(/[,\s]+/).includes(normRepo);
  };

  const lists = [
    ...(Array.isArray(resumeScheduleData.queue) ? resumeScheduleData.queue : []),
    ...(Array.isArray(resumeScheduleData.tasks) ? resumeScheduleData.tasks : []),
  ];
  for (const item of lists) {
    if (!item || typeof item !== 'object') continue;
    const status = String(item.status || 'pending').trim().toLowerCase();
    if (!pendingStatuses.has(status)) continue;
    if (matchesRepo(item)) {
      return {
        blocked: true,
        reason: `自動續跑佇列有未完成任務 (status=${status}, id=${item.id || item.taskId || 'unknown'})`,
      };
    }
  }

  // 支援單一物件格式的 resume-schedule.json
  const topStatus = String(resumeScheduleData.status || '').trim().toLowerCase();
  if (pendingStatuses.has(topStatus) && matchesRepo(resumeScheduleData)) {
    return {
      blocked: true,
      reason: `自動續跑排程待處理 (status=${topStatus})`,
    };
  }

  return { blocked: false, reason: null };
}

/**
 * 檢查 .ai/release-hold.json 是否暫緩該倉庫（支援全域暫緩、單倉暫緩與 until 到期自動失效）
 */
export function checkReleaseHold(repoName, holdData, { nowMs = Date.now() } = {}) {
  if (!holdData || typeof holdData !== 'object') {
    return { held: false, reason: null };
  }
  const isNotExpired = (until) => {
    if (!until) return true;
    const ts = Date.parse(until);
    return !Number.isFinite(ts) || nowMs < ts;
  };

  // 全域暫緩檢查
  if ((holdData.globalHold === true || holdData.holdAll === true || holdData.all === true) && isNotExpired(holdData.until || holdData.globalUntil)) {
    return {
      held: true,
      reason: `全域暫緩發版${holdData.reason ? `：${holdData.reason}` : ''}`,
    };
  }

  // 陣列格式：repos / holds
  const listFields = [holdData.repos, holdData.holds, holdData.holdRepos].filter(Array.isArray);
  for (const list of listFields) {
    for (const item of list) {
      if (typeof item === 'string') {
        if (item === '*' || item === repoName) {
          return {
            held: true,
            reason: item === '*'
              ? `全域暫緩發版${holdData.reason ? `：${holdData.reason}` : ''}`
              : `列入 release-hold.json 暫緩清單${holdData.reason ? `：${holdData.reason}` : ''}`,
          };
        }
      } else if (item && typeof item === 'object') {
        const target = String(item.repo || item.name || item.service || '').trim();
        const active = item.hold !== false && item.enabled !== false;
        if (active && (target === '*' || target === repoName) && isNotExpired(item.until || item.expiresAt)) {
          const note = item.reason || holdData.reason || '人工暫緩發版';
          return {
            held: true,
            reason: target === '*' ? `全域暫緩發版：${note}` : `暫緩發版：${note}`,
          };
        }
      }
    }
  }

  // 物件映射格式：{ "arcade-games": { hold: true, reason: "..." } } 或 { "repos": { "arcade-games": true } }
  const mapCandidates = [holdData, holdData.repos && !Array.isArray(holdData.repos) ? holdData.repos : null].filter(Boolean);
  for (const mapObj of mapCandidates) {
    if (Object.prototype.hasOwnProperty.call(mapObj, repoName)) {
      const val = mapObj[repoName];
      if (val === true) {
        return { held: true, reason: `列入 release-hold.json 暫緩清單` };
      }
      if (typeof val === 'string' && val.trim()) {
        return { held: true, reason: `暫緩發版：${val.trim()}` };
      }
      if (val && typeof val === 'object' && val.hold !== false && val.enabled !== false && isNotExpired(val.until || val.expiresAt)) {
        return { held: true, reason: `暫緩發版：${val.reason || '人工暫緩發版'}` };
      }
    }
  }

  return { held: false, reason: null };
}

/** 比對兩個 Git Commit SHA 是否代表同一版本（支援短/長 SHA 前綴比對） */
export function isSameCommit(commitA, commitB) {
  const a = String(commitA || '').trim().toLowerCase();
  const b = String(commitB || '').trim().toLowerCase();
  if (!a || !b) return false;
  if (a === b) return true;
  const minLen = Math.min(a.length, b.length);
  if (minLen < 7) return false;
  return a.startsWith(b) || b.startsWith(a);
}

/** 探測線上 /api/health 端點並擷取狀態與可選版本資訊 */
export async function probeLiveHealth(serviceUrl, healthPath = '/api/health', timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS, fetchImpl = globalThis.fetch) {
  if (!serviceUrl || typeof fetchImpl !== 'function') {
    return { ok: false, status: null, version: null, commit: null, error: 'missing_url' };
  }
  const cleanUrl = String(serviceUrl).replace(/\/+$/, '');
  const cleanPath = healthPath.startsWith('/') ? healthPath : `/${healthPath}`;
  const target = `${cleanUrl}${cleanPath}`;
  try {
    const res = await fetchImpl(target, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    const ok = res.status === 200 && json?.ok === true;
    const commit = json?.commit || json?.gitCommit || json?.buildCommit || null;
    const version = json?.version || json?.revision || null;
    return { ok, status: res.status, version, commit, url: target, error: ok ? null : `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, status: null, version: null, commit: null, url: target, error: err?.message || String(err) };
  }
}

/** 取得單一倉庫 Git 狀態摘要 */
export function inspectRepoGit(repoDir) {
  if (!fs.existsSync(repoDir) || !fs.existsSync(path.join(repoDir, '.git'))) {
    return { ok: false, error: '非 Git 倉庫或目錄不存在' };
  }
  const headFullRes = runGit(['rev-parse', 'HEAD'], repoDir);
  const headShortRes = runGit(['rev-parse', '--short', 'HEAD'], repoDir);
  const msgRes = runGit(['log', '-1', '--pretty=%s'], repoDir);
  const statusRes = runGit(['status', '--porcelain'], repoDir);
  const unpushedRes = runGit(['rev-list', '@{u}..HEAD'], repoDir);

  if (!headFullRes.ok || !headShortRes.ok) {
    return { ok: false, error: headFullRes.stderr || '無法讀取 HEAD' };
  }
  const dirtyLines = statusRes.ok
    ? statusRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    : [];
  const unpushedCommits = unpushedRes.ok
    ? unpushedRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    : [];
  const upstreamMissing = !unpushedRes.ok;

  return {
    ok: true,
    headFull: headFullRes.stdout,
    headShort: headShortRes.stdout,
    commitMessage: msgRes.ok ? msgRes.stdout : '',
    dirty: dirtyLines.length > 0,
    dirtyCount: dirtyLines.length,
    dirtyFiles: dirtyLines.slice(0, 10),
    unpushedCount: unpushedCommits.length,
    unpushedCommits,
    upstreamMissing,
    upstreamError: upstreamMissing ? unpushedRes.stderr : null,
  };
}

/**
 * 評估單一倉庫是否符合自動藍綠部署條件
 */
export async function evaluateRepoCandidate({
  project,
  workspaceRoot,
  releaseStatus,
  activeTasks,
  resumeSchedule,
  releaseHold,
  nowMs = Date.now(),
  fetchImpl = globalThis.fetch,
}) {
  const repoName = project.name;
  const repoDir = path.join(workspaceRoot, repoName);
  const svcStatus = releaseStatus?.services?.[repoName] || {};
  const liveUrl = svcStatus?.cloudRun?.url || null;
  const currentRevision = svcStatus?.cloudRun?.currentRevision || svcStatus?.cloudRun?.latestReadyRevision || null;
  const deployedCommit = svcStatus?.git?.commit || svcStatus?.cloudRun?.deployedCommit || svcStatus?.history?.[0]?.commit || null;

  const git = inspectRepoGit(repoDir);
  const health = liveUrl
    ? await probeLiveHealth(liveUrl, project.healthPath || '/api/health', DEFAULT_HEALTH_TIMEOUT_MS, fetchImpl)
    : { ok: false, status: null, version: null, commit: null, error: 'release-status.json 缺少正式網址' };

  const skipReasons = [];

  // 三重安全跳過條件 (a)：活躍任務鎖 / 自動續跑佇列
  const activeCheck = checkActiveTaskConflict(repoName, activeTasks, { nowMs });
  if (activeCheck.blocked) skipReasons.push(activeCheck.reason);

  const resumeCheck = checkResumeScheduleConflict(repoName, resumeSchedule);
  if (resumeCheck.blocked) skipReasons.push(resumeCheck.reason);

  // 三重安全跳過條件 (b)：工作區不乾淨 / 尚未推送至 upstream
  if (!git.ok) {
    skipReasons.push(`Git 狀態異常：${git.error}`);
  } else {
    if (git.dirty) {
      skipReasons.push(`工作區不乾淨（${git.dirtyCount} 筆未提交／未追蹤變更）`);
    }
    if (git.upstreamMissing) {
      skipReasons.push('尚未設定遠端 upstream 分支（無法確認是否已推送 origin/main）');
    } else if (git.unpushedCount > 0) {
      skipReasons.push(`本地有 ${git.unpushedCount} 筆 Commit 尚未推送至 origin/main`);
    }
  }

  // 三重安全跳過條件 (c)：release-hold.json 暫緩清單
  const holdCheck = checkReleaseHold(repoName, releaseHold, { nowMs });
  if (holdCheck.held) skipReasons.push(holdCheck.reason);

  // 版本差異比對：優先採 health.commit（若有），否則比對 release-status.json 紀錄的 deployedCommit
  const onlineCommit = health.commit || deployedCommit;
  const isUpToDate = git.ok && onlineCommit ? isSameCommit(git.headFull, onlineCommit) : false;

  let action = 'skip';
  if (skipReasons.length > 0) {
    action = 'skip_safety';
  } else if (isUpToDate) {
    action = 'skip_up_to_date';
    skipReasons.push(`線上已為最新 Commit（${git.headShort}，Revision: ${currentRevision || 'unknown'}）`);
  } else {
    action = 'deploy';
  }

  return {
    repo: repoName,
    cloudRunService: project.cloudRunService,
    port: project.port || null,
    liveUrl,
    currentRevision,
    deployedCommit: onlineCommit,
    headCommit: git.ok ? git.headShort : null,
    headFull: git.ok ? git.headFull : null,
    commitMessage: git.ok ? git.commitMessage : '',
    dirtyCount: git.ok ? git.dirtyCount : 0,
    unpushedCount: git.ok ? git.unpushedCount : 0,
    health,
    isUpToDate,
    action,
    skipReasons,
    repoDir,
  };
}

/** 執行外部命令並回傳結果（不經 shell，避免指令注入） */
function runExec(bin, args, { cwd, env = process.env, timeoutMs = 10 * 60 * 1000 } = {}) {
  const res = spawnSync(bin, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 20 * 1024 * 1024,
  });
  return {
    ok: res.status === 0 && !res.error,
    status: res.status,
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || (res.error ? res.error.message : '')),
  };
}

/**
 * 釋放指定本地預覽埠（嚴格保護 3000 等常駐 Bot 埠號）
 */
export function releasePreviewPort(port, protectedPorts = PROTECTED_PORTS) {
  const num = Number(port);
  if (!Number.isInteger(num) || num <= 0) {
    return { freed: false, reason: 'no_port' };
  }
  if (protectedPorts.has(num)) {
    return { freed: false, reason: `protected_port(${num})` };
  }
  const lookup = spawnSync('lsof', [`-tiTCP:${num}`, '-sTCP:LISTEN'], { encoding: 'utf8' });
  if (lookup.status !== 0 || !String(lookup.stdout || '').trim()) {
    return { freed: false, reason: 'not_listening' };
  }
  const pids = String(lookup.stdout)
    .split(/\r?\n/)
    .map((s) => Number.parseInt(s.trim(), 10))
    .filter((n) => Number.isInteger(n) && n > 1 && n !== process.pid);

  const killed = [];
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM');
      killed.push(pid);
    } catch {
      // ignore
    }
  }
  return { freed: killed.length > 0, pids: killed, reason: killed.length > 0 ? 'terminated' : 'none' };
}

/** 更新 release-status.json 的 git 欄位與 deployedCommit（搭配 deploy:bg 後閉環） */
function syncReleaseStatusGitMetadata({
  releaseStatusPath,
  repoName,
  headShort,
  headFull,
  commitMessage,
  newRevision,
  serviceUrl,
  verified,
}) {
  const doc = readJsonSafe(releaseStatusPath, { lastVerifiedAt: new Date().toISOString(), overallReady: true, services: {} });
  if (!doc.services || typeof doc.services !== 'object') doc.services = {};
  const entry = doc.services[repoName] || { id: repoName, type: 'cloud-run', cloudRun: {}, history: [] };
  const nowIso = new Date().toISOString();

  entry.ready = Boolean(verified);
  entry.git = {
    ok: true,
    commit: headShort,
    fullCommit: headFull,
    message: commitMessage,
    clean: true,
    dirtyCount: 0,
    dirtyFiles: [],
  };
  entry.cloudRun = {
    ...(entry.cloudRun || {}),
    ...(serviceUrl ? { url: serviceUrl } : {}),
    ...(newRevision ? { currentRevision: newRevision, latestReadyRevision: newRevision } : {}),
    deployedCommit: headShort,
    autoVerifiedAt: nowIso,
    autoVerifiedOk: Boolean(verified),
  };
  if (Array.isArray(entry.history) && entry.history.length > 0) {
    entry.history[0] = {
      ...entry.history[0],
      commit: headShort,
      gitClean: true,
      ...(newRevision ? { revision: newRevision } : {}),
    };
  }
  doc.services[repoName] = entry;
  doc.lastVerifiedAt = nowIso;
  writeJsonAtomic(releaseStatusPath, doc);
}

/** 若專案存在 docs/RELEASE_LOG.md，附加一筆自動藍綠發布紀錄 */
function appendProjectReleaseLog({ repoDir, repoName, headShort, newRevision, previousRevision, serviceUrl, verificationSummary }) {
  const logFile = path.join(repoDir, 'docs', 'RELEASE_LOG.md');
  if (!fs.existsSync(logFile)) return false;
  const line = `\n- **${formatTaipeiTimestamp()}** [auto-bluegreen-release] \`${repoName}\` commit \`${headShort}\` → Revision \`${newRevision || 'unknown'}\`（前一穩定版：\`${previousRevision || 'none'}\`）｜${serviceUrl || ''}｜驗收：${verificationSummary}\n`;
  fs.appendFileSync(logFile, line, 'utf8');
  return true;
}

/** 執行回滾並自動寫入 .ai/release-hold.json */
export function handleVerifyFailureRollback({ workspaceRoot, repo, previousRevision, failedRevision, failureDetail, env, logPath }) {
  const rollbackScript = path.join(workspaceRoot, 'scripts', 'rollback-cloudrun-bg.mjs');
  let rolledBack = false;
  let rolledBackTo = previousRevision || null;
  let rollbackError = null;

  if (fs.existsSync(rollbackScript)) {
    const args = ['run', 'rollback:bg', '--', '--service', repo, '--json'];
    if (previousRevision) args.push('--to-revision', previousRevision);
    appendLog(logPath, `[${repo}] 線上驗收失敗，啟動自動回滾：npm ${args.join(' ')}`);
    const rbRes = runExec('npm', args, { cwd: workspaceRoot, env, timeoutMs: 5 * 60 * 1000 });
    rolledBack = rbRes.ok;
    if (!rbRes.ok) {
      rollbackError = (rbRes.stderr || rbRes.stdout).slice(0, 300);
      appendLog(logPath, `[${repo}] 自動回滾失敗：${rollbackError}`);
    } else {
      appendLog(logPath, `[${repo}] 自動回滾完成 -> ${rolledBackTo || 'previous_stable'}`);
    }
  } else {
    rollbackError = '找不到 scripts/rollback-cloudrun-bg.mjs';
  }

  const holdPath = path.join(workspaceRoot, '.ai', 'release-hold.json');
  recordAutoRollbackHold(holdPath, {
    repo,
    detail: failureDetail,
    failedRevision,
    rolledBackTo: rolledBack ? rolledBackTo : null,
  });
  appendLog(logPath, `[${repo}] 已自動寫入 .ai/release-hold.json (reason: auto_rollback_on_error)`);
  return { rolledBack, rolledBackTo, rollbackError, holdAdded: true };
}

/** 執行單一倉庫之編譯檢查、藍綠部署、線上驗收與預覽埠釋放 */
async function executeRepoRelease({ candidate, workspaceRoot, env, protectedPorts, logPath }) {
  const {
    repo,
    repoDir,
    port,
    headCommit: headShort,
    headFull,
    commitMessage,
    currentRevision,
  } = candidate;
  const result = {
    repo,
    ok: false,
    stage: 'typecheck_build',
    headCommit: headShort,
    previousRevision: currentRevision,
    newRevision: null,
    serviceUrl: candidate.liveUrl,
    verification: '未執行',
    portCleanup: null,
    releaseLogUpdated: false,
    error: null,
  };

  // 1. npx tsc --noEmit && npm run build
  appendLog(logPath, `[${repo}] 開始型別檢查 npx tsc --noEmit`);
  const tscRes = runExec('npx', ['tsc', '--noEmit'], { cwd: repoDir, env });
  if (!tscRes.ok) {
    result.error = `tsc 型別檢查失敗：${(tscRes.stderr || tscRes.stdout).slice(0, 400)}`;
    appendLog(logPath, `[${repo}] 中止：${result.error}`);
    return result;
  }

  appendLog(logPath, `[${repo}] 開始建置 npm run build`);
  const buildRes = runExec('npm', ['run', 'build'], { cwd: repoDir, env });
  if (!buildRes.ok) {
    result.error = `npm run build 失敗：${(buildRes.stderr || buildRes.stdout).slice(0, 400)}`;
    appendLog(logPath, `[${repo}] 中止：${result.error}`);
    return result;
  }

  // 2. 執行既有藍綠部署腳本
  result.stage = 'deploy_bg';
  const childPkg = readJsonSafe(path.join(repoDir, 'package.json'), {});
  const hasChildDeployBg = Boolean(childPkg?.scripts?.['deploy:bg']);
  const deployBin = 'npm';
  const deployArgs = hasChildDeployBg
    ? ['run', 'deploy:bg']
    : ['run', 'deploy:bg', '--', '--service', repo, '--json'];
  const deployCwd = hasChildDeployBg ? repoDir : workspaceRoot;

  appendLog(logPath, `[${repo}] 執行藍綠部署：${deployBin} ${deployArgs.join(' ')}`);
  const deployRes = runExec(deployBin, deployArgs, { cwd: deployCwd, env, timeoutMs: 20 * 60 * 1000 });
  if (!deployRes.ok) {
    result.error = `藍綠部署失敗（舊版保留 100% 流量）：${(deployRes.stderr || deployRes.stdout).slice(0, 400)}`;
    appendLog(logPath, `[${repo}] 中止：${result.error}`);
    return result;
  }

  // 解析 deploy:bg JSON 輸出取得新 Revision 與 URL
  try {
    const jsonStart = deployRes.stdout.indexOf('{');
    if (jsonStart >= 0) {
      const parsed = JSON.parse(deployRes.stdout.slice(jsonStart));
      result.newRevision = parsed.currentRevision || parsed.revision || null;
      result.serviceUrl = parsed.serviceUrl || result.serviceUrl;
    }
  } catch {
    // 若非 JSON，改讀 release-status.json 補強
  }
  const releaseStatusPath = path.join(workspaceRoot, 'release-status.json');
  const latestStatus = readJsonSafe(releaseStatusPath, null);
  const latestSvc = latestStatus?.services?.[repo]?.cloudRun;
  if (!result.newRevision && latestSvc?.currentRevision) {
    result.newRevision = latestSvc.currentRevision;
  }
  if (!result.serviceUrl && latestSvc?.url) {
    result.serviceUrl = latestSvc.url;
  }

  // 3. 線上驗收（健康探測 + audit:ui / audit:prod，帶環境變數 GATE_AUDIT_BYPASS_TOKEN）
  result.stage = 'verify_online';
  const healthCheck = await probeLiveHealth(result.serviceUrl, '/api/health', DEFAULT_HEALTH_TIMEOUT_MS);
  if (!healthCheck.ok) {
    result.verification = `失敗（/api/health: ${healthCheck.error}）`;
    result.error = `線上健康探測失敗：${healthCheck.error}`;
    appendLog(logPath, `[${repo}] ${result.error}`);
    Object.assign(result, handleVerifyFailureRollback({
      workspaceRoot, repo, previousRevision: currentRevision, failedRevision: result.newRevision, failureDetail: result.error, env, logPath,
    }));
    return result;
  }

  const verifyNotes = ['/api/health 200'];
  const auditEnv = { ...env };
  const hasBypassToken = Boolean(String(auditEnv.GATE_AUDIT_BYPASS_TOKEN || '').trim());

  if (AUDIT_UI_SUPPORTED_REPOS.has(repo) && fs.existsSync(path.join(workspaceRoot, 'scripts', 'audit-ui-e2e.mjs'))) {
    appendLog(logPath, `[${repo}] 執行 audit:ui`);
    const uiRes = runExec('node', ['scripts/audit-ui-e2e.mjs', '--service', repo], {
      cwd: workspaceRoot,
      env: auditEnv,
      timeoutMs: 5 * 60 * 1000,
    });
    if (!uiRes.ok) {
      result.verification = 'audit:ui 失敗';
      result.error = `audit:ui 線上驗收失敗：${(uiRes.stderr || uiRes.stdout).slice(0, 300)}`;
      appendLog(logPath, `[${repo}] ${result.error}`);
      Object.assign(result, handleVerifyFailureRollback({
        workspaceRoot, repo, previousRevision: currentRevision, failedRevision: result.newRevision, failureDetail: result.error, env, logPath,
      }));
      return result;
    }
    verifyNotes.push('audit:ui PASS');
  }

  if (hasBypassToken && fs.existsSync(path.join(workspaceRoot, 'scripts', 'audit-production-all.mjs'))) {
    appendLog(logPath, `[${repo}] 執行 audit:prod`);
    const prodRes = runExec(
      'node',
      ['scripts/audit-production-all.mjs', '--service', repo, '--skip-rate-limit', '--skip-bot'],
      { cwd: workspaceRoot, env: auditEnv, timeoutMs: 8 * 60 * 1000 }
    );
    if (!prodRes.ok) {
      result.verification = 'audit:prod 失敗';
      result.error = `audit:prod 線上驗收失敗：${(prodRes.stderr || prodRes.stdout).slice(0, 300)}`;
      appendLog(logPath, `[${repo}] ${result.error}`);
      Object.assign(result, handleVerifyFailureRollback({
        workspaceRoot, repo, previousRevision: currentRevision, failedRevision: result.newRevision, failureDetail: result.error, env, logPath,
      }));
      return result;
    }
    verifyNotes.push('audit:prod PASS');
  } else if (!hasBypassToken) {
    verifyNotes.push('未設 GATE_AUDIT_BYPASS_TOKEN，略過 audit:prod');
  }

  result.verification = verifyNotes.join(' / ');
  result.ok = true;
  result.stage = 'done';

  // 4. 驗收通過：更新 release-status.json、釋放本地預覽埠、附加 docs/RELEASE_LOG.md
  syncReleaseStatusGitMetadata({
    releaseStatusPath,
    repoName: repo,
    headShort,
    headFull,
    commitMessage,
    newRevision: result.newRevision,
    serviceUrl: result.serviceUrl,
    verified: true,
  });

  if (port) {
    result.portCleanup = releasePreviewPort(port, protectedPorts);
    appendLog(logPath, `[${repo}] 預覽埠 ${port} 清理結果：${JSON.stringify(result.portCleanup)}`);
  }

  result.releaseLogUpdated = appendProjectReleaseLog({
    repoDir,
    repoName: repo,
    headShort,
    newRevision: result.newRevision,
    previousRevision: currentRevision,
    serviceUrl: result.serviceUrl,
    verificationSummary: result.verification,
  });

  appendLog(logPath, `[${repo}] 部署與驗收完成 -> ${result.newRevision} (${result.verification})`);
  return result;
}

/** 將更新後的 release-status.json（與若有的 docs/RELEASE_LOG.md）自動提交並推送至 origin/main */
function commitAndPushReleaseStatus(workspaceRoot, deployedResults, logPath) {
  const succeeded = deployedResults.filter((r) => r.ok);
  if (succeeded.length === 0) return { pushed: false, reason: 'no_deployments' };

  const filesToStage = ['release-status.json'];
  if (fs.existsSync(path.join(workspaceRoot, 'docs', 'RELEASE_LOG.md'))) {
    filesToStage.push('docs/RELEASE_LOG.md');
  }
  const addRes = runGit(['add', ...filesToStage], workspaceRoot);
  if (!addRes.ok) {
    appendLog(logPath, `git add release-status.json 失敗：${addRes.stderr}`);
    return { pushed: false, reason: addRes.stderr };
  }

  const diffCheck = runGit(['diff', '--cached', '--quiet'], workspaceRoot);
  if (diffCheck.ok) {
    return { pushed: false, reason: 'no_changes' };
  }

  const summary = succeeded.map((r) => `${r.repo}@${r.headCommit}->${r.newRevision || 'latest'}`).join(', ');
  const commitMsg = `chore(release): 自動藍綠部署更新 release-status.json (${summary})`;
  const commitRes = runGit(['commit', '-m', commitMsg], workspaceRoot);
  if (!commitRes.ok) {
    appendLog(logPath, `git commit 失敗：${commitRes.stderr}`);
    return { pushed: false, reason: commitRes.stderr };
  }

  const pushRes = runGit(['push', 'origin', 'main'], workspaceRoot);
  if (!pushRes.ok) {
    appendLog(logPath, `git push origin main 失敗：${pushRes.stderr}`);
    return { pushed: false, committed: true, reason: pushRes.stderr };
  }

  appendLog(logPath, `主倉庫已自動提交並推送：${commitMsg}`);
  return { pushed: true, committed: true, message: commitMsg };
}

/** 組裝 Telegram 精簡結構化總結戰報 */
export function buildTelegramReport({ dryRun, evaluations, deployResults, gitSyncResult, startedAt, windowCheck, networkCheck, ssotGate }) {
  const title = dryRun
    ? '🧪 [自動藍綠排程 DRY-RUN] 檢查報告'
    : '🚀 [自動藍綠排程] 每日發版總結戰報';

  const lines = [title, `時間：${formatTaipeiTimestamp(new Date(startedAt))} (台北)`];
  if (windowCheck) lines.push(`時間窗：${windowCheck.reason}`);
  if (networkCheck) lines.push(`網路探測：${networkCheck.reason}`);
  if (ssotGate) lines.push(`SSOT 守門：${ssotGate.summary}`);

  const deployed = deployResults.filter((r) => r.ok);
  const failed = deployResults.filter((r) => !r.ok);
  const skipped = evaluations.filter((e) => e.action !== 'deploy');

  if (ssotGate && !ssotGate.ok) {
    lines.push('\n🛑 跨站 SSOT 守門未通過，本輪全域暫緩推版（避免推出半套不一致更新）');
  } else if (dryRun) {
    const candidates = evaluations.filter((e) => e.action === 'deploy');
    lines.push(`\n📦 待上線倉庫（${candidates.length}）`);
    if (candidates.length === 0) {
      lines.push('• 無需部署之倉庫');
    } else {
      for (const c of candidates) {
        lines.push(`• ${c.repo}: ${c.deployedCommit || 'none'} → ${c.headCommit}（預定執行 tsc/build/deploy:bg/驗收）`);
      }
    }
  } else {
    lines.push(`\n✅ 已藍綠上線（${deployed.length}）`);
    if (deployed.length === 0) {
      lines.push('• 本次無倉庫觸發上線');
    } else {
      for (const d of deployed) {
        lines.push(`• ${d.repo}: ${d.newRevision || 'latest'} (${d.headCommit})｜${d.verification}`);
      }
    }
    if (failed.length > 0) {
      lines.push(`\n❌ 失敗／中止（${failed.length}）`);
      for (const f of failed) {
        const rbTag = f.rolledBack ? `｜已回滾至 ${f.rolledBackTo || '上一穩定版'} 並寫入 release-hold` : f.holdAdded ? '｜已寫入 release-hold' : '';
        lines.push(`• ${f.repo} [${f.stage}]: ${String(f.error || 'unknown').slice(0, 120)}${rbTag}`);
      }
    }
  }

  lines.push(`\n⏭ 略過未上線（${skipped.length}）`);
  if (skipped.length === 0) {
    lines.push('• 無');
  } else {
    for (const s of skipped) {
      lines.push(`• ${s.repo}: ${s.skipReasons.join('；')}`);
    }
  }

  if (!dryRun && gitSyncResult?.pushed) {
    lines.push('\n📝 版控：release-status.json 已自動 commit 並 push origin main');
  }
  return lines.join('\n').slice(0, 3500);
}

/** 發送 Telegram 通知 */
export async function sendTelegramReport(message, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  if (String(env.AUTO_RELEASE_DISABLE_TELEGRAM || '') === '1') {
    return { sent: false, reason: 'disabled' };
  }
  const token = String(env.TELEGRAM_BOT_TOKEN || '').trim();
  const rawIds = [env.ADMIN_TELEGRAM_CHAT_ID, env.ALLOWED_USER_IDS].filter(Boolean).join(',');
  const chatIds = [...new Set(rawIds.split(',').map((s) => s.trim()).filter(Boolean))];
  if (!token || chatIds.length === 0) {
    return { sent: false, reason: 'not_configured' };
  }
  let delivered = 0;
  let lastError = '';
  for (const chatId of chatIds) {
    try {
      const res = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text: message.slice(0, 3500) }),
        signal: AbortSignal.timeout(10_000),
      });
      if (res && res.ok) delivered += 1;
      else lastError = `HTTP ${res?.status ?? 'unknown'}`;
    } catch (err) {
      lastError = err?.message || String(err);
    }
  }
  return { sent: delivered > 0, delivered, ...(lastError ? { error: lastError } : {}) };
}

/** 主流程 */
export async function runAutoBlueGreenRelease(options = {}) {
  const workspaceRoot = path.resolve(options.workspaceRoot || DEFAULT_WORKSPACE_ROOT);
  const dryRun = Boolean(options.dryRun);
  const scheduled = Boolean(options.scheduled);
  const ignoreWindow = Boolean(options.ignoreWindow);
  const skipNetworkCheck = Boolean(options.skipNetworkCheck);
  const skipSsotCheck = Boolean(options.skipSsotCheck);
  const forceRepos = Array.isArray(options.forceRepos) ? options.forceRepos : [];
  const noNotify = Boolean(options.noNotify);
  const startedAt = Date.now();

  const env = loadWhitelistRootEnv(workspaceRoot, options.env || process.env);
  const protectedPorts = getProtectedPorts(env);
  const lockPath = path.join(workspaceRoot, '.ai', 'auto-release.lock');
  const logPath = path.join(workspaceRoot, 'logs', 'auto-bluegreen-release.log');

  // 0. 排程補跑時間窗過期保護（超過 07:00/19:00 兩小時直接靜默略過，不發誤報）
  const windowCheck = checkScheduleWindow(startedAt);
  if (scheduled && !ignoreWindow && !windowCheck.inWindow) {
    const msg = `[auto-bluegreen-release] 靜默略過（補跑時間窗已過期）：${windowCheck.reason}`;
    appendLog(logPath, msg);
    return { ok: true, skipped: true, reason: windowCheck.reason, windowCheck, evaluations: [], deployResults: [] };
  }

  // 1. 網路就緒探測（GitHub + GCP，重試 3 次每次 10 秒；斷網靜默延後不發誤報）
  const networkCheck = skipNetworkCheck
    ? { ok: true, skipped: true, reason: '已略過網路探測（--skip-network-check）' }
    : await probeNetworkReadiness({ retries: DEFAULT_NETWORK_RETRIES, retryDelayMs: DEFAULT_NETWORK_RETRY_DELAY_MS });
  if (!networkCheck.ok && !dryRun) {
    const msg = `[auto-bluegreen-release] 靜默延後（斷網）：${networkCheck.reason}`;
    appendLog(logPath, msg);
    return { ok: true, skipped: true, reason: networkCheck.reason, windowCheck, networkCheck, evaluations: [], deployResults: [] };
  }

  const lock = acquireReleaseLock(lockPath);
  if (!lock.acquired) {
    const msg = `[auto-bluegreen-release] 略過執行：${lock.reason}`;
    appendLog(logPath, msg);
    return { ok: true, skipped: true, reason: lock.reason, windowCheck, networkCheck, evaluations: [], deployResults: [] };
  }

  try {
    const projects = resolveTargetProjects(workspaceRoot, forceRepos);
    const releaseStatus = readJsonSafe(path.join(workspaceRoot, 'release-status.json'), { services: {} });
    const activeTasks = readJsonSafe(path.join(workspaceRoot, '.ai', 'active-tasks.json'), { tasks: [] });
    const resumeSchedule = readJsonSafe(path.join(workspaceRoot, '.ai', 'resume-schedule.json'), null);
    const releaseHold = readJsonSafe(path.join(workspaceRoot, '.ai', 'release-hold.json'), null);

    appendLog(logPath, `啟動檢查（mode=${dryRun ? 'dry-run' : 'live'}, scheduled=${scheduled}, targets=${projects.map((p) => p.name).join(',')})`);

    // 2. 跨站 SSOT 一致性守門（check-guardrails + gateStore SHA-256 + 跨站同步任務）
    const ssotGate = skipSsotCheck
      ? { ok: true, issues: [], summary: '已略過 SSOT 守門（--skip-ssot-check）' }
      : runCrossSiteSsotGate({ workspaceRoot, projects, activeTasks, resumeSchedule, nowMs: startedAt, env });
    if (!ssotGate.ok) {
      appendLog(logPath, `[SSOT 守門未通過] 全域暫緩推版：${ssotGate.summary}`);
    }

    const evaluations = [];
    for (const project of projects) {
      const ev = await evaluateRepoCandidate({
        project,
        workspaceRoot,
        releaseStatus,
        activeTasks,
        resumeSchedule,
        releaseHold,
        nowMs: startedAt,
      });
      if (!ssotGate.ok && ev.action === 'deploy') {
        ev.action = 'skip_ssot';
        ev.skipReasons.push(`跨站 SSOT 守門未通過：${ssotGate.summary}`);
      }
      evaluations.push(ev);
    }

    const deployResults = [];
    let gitSyncResult = { pushed: false, reason: dryRun ? 'dry_run' : 'no_deployments' };

    if (!dryRun && ssotGate.ok) {
      for (const ev of evaluations) {
        if (ev.action !== 'deploy') continue;
        const r = await executeRepoRelease({ candidate: ev, workspaceRoot, env, protectedPorts, logPath });
        deployResults.push(r);
      }
      gitSyncResult = commitAndPushReleaseStatus(workspaceRoot, deployResults, logPath);
    }

    const reportText = buildTelegramReport({
      dryRun,
      evaluations,
      deployResults,
      gitSyncResult,
      startedAt,
      windowCheck,
      networkCheck,
      ssotGate,
    });
    let notifyResult = { sent: false, reason: dryRun ? 'dry_run_skipped' : 'no_notify' };
    if (!dryRun && !noNotify) {
      notifyResult = await sendTelegramReport(reportText, { env });
    }

    const hasDeployFailure = deployResults.some((r) => !r.ok);
    return {
      ok: !hasDeployFailure && ssotGate.ok,
      dryRun,
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: new Date().toISOString(),
      recoveredStaleLock: lock.recoveredStale,
      windowCheck,
      networkCheck,
      ssotGate,
      evaluations,
      deployResults,
      gitSyncResult,
      notifyResult,
      reportText,
    };
  } finally {
    lock.release();
  }
}

function printHelp() {
  console.log(`用法：
  node scripts/auto-bluegreen-release.mjs [--dry-run] [--scheduled] [--force-repo <name>] [--no-notify] [--json]

選項：
  --dry-run            僅檢測各倉庫狀態、網路/時間窗/SSOT 守門與暫緩清單，不實際建置/部署/推播
  --scheduled          排程模式：若超過原定 07:00 / 19:00 超過 2 小時則靜默略過補跑
  --ignore-window      忽略時間窗限制（搭配 --scheduled 強制執行時使用）
  --skip-network-check 略過啟動前 GitHub / GCP 網路探測
  --skip-ssot-check    略過跨站 SSOT 一致性守門
  --force-repo <name>  僅檢測並執行指定倉庫（可逗號分隔或重複指定）
  --no-notify          停用排程結束之 Telegram 總結戰報
  --json               以 JSON 格式輸出結果`);
}

async function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`❌ ${err.message}`);
    process.exit(1);
  }
  if (opts.help) {
    printHelp();
    return;
  }
  const result = await runAutoBlueGreenRelease(opts);
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.skipped) {
    console.log(`⏭ ${result.reason}`);
  } else {
    console.log(result.reportText);
    if (result.dryRun) {
      console.log('\n--- 詳細判定 ---');
      for (const e of result.evaluations) {
        const healthTag = e.health?.ok ? `health=200` : `health=${e.health?.error || 'fail'}`;
        console.log(`- ${e.repo} [${e.action}] HEAD=${e.headCommit || 'N/A'} deployed=${e.deployedCommit || 'N/A'} ${healthTag} rev=${e.currentRevision || 'N/A'}`);
        if (e.skipReasons.length > 0) {
          console.log(`    原因：${e.skipReasons.join('；')}`);
        }
      }
    }
  }
  if (!result.ok) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`❌ [auto-bluegreen-release] 執行異常：${err?.message || err}`);
    process.exit(1);
  });
}
