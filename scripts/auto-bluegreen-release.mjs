#!/usr/bin/env node
/**
 * 每日自動藍綠部署與線上驗收排程引擎範本（Auto Blue-Green Release Template）
 * - 純 Node.js ESM，零外部依賴
 * - 每日 07:00 與 19:00 由 macOS LaunchAgent（或 cron）觸發
 * - 可透過環境變數 WORKSPACE_ROOT 指定工作區根目錄（預設為腳本上一層目錄）
 *
 * 功能：
 *   1. 防重入鎖檔：.ai/auto-release.lock（含 isPidAlive 死鎖回收與 2h TTL）
 *   2. 逐倉未上線差異檢測（從 workspace-registry.json 動態讀取 active-cloud && !localReadyOnly）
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

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_WORKSPACE_ROOT = path.resolve(process.env.WORKSPACE_ROOT || path.join(__dirname, '..'));
export const DEFAULT_LOCK_TTL_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_LOG_MAX_BYTES = 2 * 1024 * 1024;
export const DEFAULT_LOG_KEEP_BYTES = 512 * 1024;
export const DEFAULT_HEALTH_TIMEOUT_MS = 15_000;
export const DEFAULT_ACTIVE_TASK_TTL_MS = 2 * 60 * 60 * 1000;

/** 絕對禁止誤殺的受保護埠號（預設保護 3000 常駐服務埠） */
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

/** 格式化台北時間 YYYY-MM-DD HH:mm:ss（可透過 AUTO_RELEASE_TZ 覆寫） */
export function formatTimestamp(now = new Date(), timeZone = process.env.AUTO_RELEASE_TZ || 'Asia/Taipei') {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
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

/** 原地 2MB 日誌輪轉 */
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
      const notice = `[${formatTimestamp()}] [auto-bluegreen-release] 日誌超過 ${maxBytes}B，已原地輪轉\n`;
      const nextBuf = Buffer.from(notice + tailText, 'utf8');
      fs.writeSync(fd, nextBuf, 0, nextBuf.length, 0);
      fs.ftruncateSync(fd, nextBuf.length);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // ignore
  }
}

function appendLog(logPath, line) {
  if (!logPath) return;
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    rotateLogIfNeeded(logPath);
    fs.appendFileSync(logPath, `[${formatTimestamp()}] ${line}\n`, 'utf8');
  } catch {
    // ignore
  }
}

function readJsonSafe(filePath, fallback = null) {
  if (!filePath || !fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/** 僅讀取工作區根目錄 .env 白名單鍵名 */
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
    // ignore
  }
  return merged;
}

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

/** 取得跨行程防重入排他鎖（.ai/auto-release.lock + isPidAlive 死鎖回收） */
export function acquireReleaseLock(
  lockPath,
  { ttlMs = DEFAULT_LOCK_TTL_MS, pid = process.pid, now = () => Date.now(), pidChecker = isPidAlive } = {}
) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      const payload = { pid, startedAt: new Date(now()).toISOString(), timestamp: now() };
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
            if (!current?.pid || Number(current.pid) === Number(pid)) fs.unlinkSync(lockPath);
          } catch {
            // ignore
          }
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let holderPid = null;
      let stale = false;
      try {
        const stat = fs.statSync(lockPath);
        const ageMs = now() - stat.mtimeMs;
        const parsed = readJsonSafe(lockPath, null);
        holderPid = Number(parsed?.pid) || null;
        const startedMs = parsed?.timestamp ? Number(parsed.timestamp) : Date.parse(parsed?.startedAt || '');
        const effectiveAge = Number.isFinite(startedMs) ? now() - startedMs : ageMs;
        if ((holderPid && !pidChecker(holderPid)) || (!holderPid && ageMs > 5_000) || effectiveAge > ttlMs) {
          stale = true;
        }
      } catch {
        continue;
      }
      if (stale) {
        try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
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
  return { acquired: false, lockPath, holderPid: null, reason: '重試回收陳舊鎖檔失敗', release: () => {} };
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = { dryRun: false, forceRepos: [], noNotify: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--no-notify') opts.noNotify = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--force-repo' && argv[i + 1]) {
      for (const name of argv[i + 1].split(',').map((s) => s.trim()).filter(Boolean)) opts.forceRepos.push(name);
      i += 1;
    } else if (arg.startsWith('--force-repo=')) {
      for (const name of arg.slice('--force-repo='.length).split(',').map((s) => s.trim()).filter(Boolean)) opts.forceRepos.push(name);
    } else {
      throw new Error(`無法辨識的參數：${arg}`);
    }
  }
  opts.forceRepos = [...new Set(opts.forceRepos)];
  return opts;
}

/** 從 workspace-registry.json 動態解析所有可部署網站 */
export function resolveTargetProjects(workspaceRoot = DEFAULT_WORKSPACE_ROOT, forceRepos = []) {
  const registryPath = path.join(workspaceRoot, 'workspace-registry.json');
  const registry = readJsonSafe(registryPath, null);
  const allProjects = Array.isArray(registry?.projects) ? registry.projects : [];
  let selected = allProjects.filter(
    (p) => p && p.tier === 'active-cloud' && p.localReadyOnly !== true && p.readOnly !== true && p.cloudRunService
  );

  if (forceRepos.length > 0) {
    const resolved = [];
    for (const name of new Set(forceRepos)) {
      const matched = allProjects.find((p) => p?.name === name || p?.cloudRunService === name);
      if (!matched) throw new Error(`--force-repo 找不到倉庫 "${name}"`);
      if (matched.tier === 'archived' || matched.readOnly === true) throw new Error(`拒絕部署封存唯讀倉庫：${matched.name}`);
      if (matched.tier !== 'active-cloud' || !matched.cloudRunService) throw new Error(`倉庫 "${matched.name}" 非 active-cloud 可部署網站`);
      resolved.push(matched);
    }
    selected = resolved;
  }
  return selected;
}

function runGit(args, cwd) {
  try {
    const out = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 });
    return { ok: true, stdout: out.trim(), stderr: '' };
  } catch (err) {
    return { ok: false, stdout: String(err?.stdout || '').trim(), stderr: String(err?.stderr || err?.message || '').trim() };
  }
}

export function checkActiveTaskConflict(repoName, activeTasksData, { nowMs = Date.now(), ttlMs = DEFAULT_ACTIVE_TASK_TTL_MS, pidChecker = isPidAlive } = {}) {
  const tasks = Array.isArray(activeTasksData?.tasks) ? activeTasksData.tasks : [];
  const normRepo = repoName.toLowerCase();
  for (const t of tasks) {
    if (!t || typeof t !== 'object') continue;
    const startedMs = Date.parse(t.startedAt || '');
    if (!Number.isFinite(startedMs) || nowMs - startedMs > ttlMs || !pidChecker(t.pid)) continue;
    const taskRepo = String(t.repo || '').trim().toLowerCase();
    const taskRepoBase = taskRepo.includes('/') ? path.basename(taskRepo) : taskRepo;
    const scopes = Array.isArray(t.scopes) ? t.scopes.map((s) => String(s || '').replace(/\\/g, '/').toLowerCase()) : [];
    if (taskRepo === normRepo || taskRepoBase === normRepo || scopes.some((s) => s === normRepo || s.startsWith(`${normRepo}/`))) {
      return { blocked: true, reason: `活躍任務鎖定中 (taskId=${t.taskId || 'unknown'}, PID=${t.pid})` };
    }
  }
  return { blocked: false, reason: null };
}

export function checkResumeScheduleConflict(repoName, resumeScheduleData) {
  if (!resumeScheduleData || typeof resumeScheduleData !== 'object') return { blocked: false, reason: null };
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
    if (pendingStatuses.has(status) && matchesRepo(item)) {
      return { blocked: true, reason: `自動續跑佇列有未完成任務 (status=${status}, id=${item.id || item.taskId || 'unknown'})` };
    }
  }
  const topStatus = String(resumeScheduleData.status || '').trim().toLowerCase();
  if (pendingStatuses.has(topStatus) && matchesRepo(resumeScheduleData)) {
    return { blocked: true, reason: `自動續跑排程待處理 (status=${topStatus})` };
  }
  return { blocked: false, reason: null };
}

export function checkReleaseHold(repoName, holdData, { nowMs = Date.now() } = {}) {
  if (!holdData || typeof holdData !== 'object') return { held: false, reason: null };
  const isNotExpired = (until) => {
    if (!until) return true;
    const ts = Date.parse(until);
    return !Number.isFinite(ts) || nowMs < ts;
  };
  if ((holdData.globalHold === true || holdData.holdAll === true || holdData.all === true) && isNotExpired(holdData.until || holdData.globalUntil)) {
    return { held: true, reason: `全域暫緩發版${holdData.reason ? `：${holdData.reason}` : ''}` };
  }
  for (const list of [holdData.repos, holdData.holds, holdData.holdRepos].filter(Array.isArray)) {
    for (const item of list) {
      if (typeof item === 'string' && (item === '*' || item === repoName)) {
        return { held: true, reason: item === '*' ? '全域暫緩發版' : `列入 release-hold.json 暫緩清單` };
      }
      if (item && typeof item === 'object') {
        const target = String(item.repo || item.name || item.service || '').trim();
        if (item.hold !== false && item.enabled !== false && (target === '*' || target === repoName) && isNotExpired(item.until || item.expiresAt)) {
          return { held: true, reason: `暫緩發版：${item.reason || holdData.reason || '人工暫緩發版'}` };
        }
      }
    }
  }
  for (const mapObj of [holdData, holdData.repos && !Array.isArray(holdData.repos) ? holdData.repos : null].filter(Boolean)) {
    if (Object.prototype.hasOwnProperty.call(mapObj, repoName)) {
      const val = mapObj[repoName];
      if (val === true) return { held: true, reason: '列入 release-hold.json 暫緩清單' };
      if (typeof val === 'string' && val.trim()) return { held: true, reason: `暫緩發版：${val.trim()}` };
      if (val && typeof val === 'object' && val.hold !== false && val.enabled !== false && isNotExpired(val.until || val.expiresAt)) {
        return { held: true, reason: `暫緩發版：${val.reason || '人工暫緩發版'}` };
      }
    }
  }
  return { held: false, reason: null };
}

export function isSameCommit(commitA, commitB) {
  const a = String(commitA || '').trim().toLowerCase();
  const b = String(commitB || '').trim().toLowerCase();
  if (!a || !b) return false;
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 7) return false;
  return a.startsWith(b) || b.startsWith(a);
}

export async function probeLiveHealth(serviceUrl, healthPath = '/api/health', timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS, fetchImpl = globalThis.fetch) {
  if (!serviceUrl || typeof fetchImpl !== 'function') return { ok: false, status: null, commit: null, error: 'missing_url' };
  const target = `${String(serviceUrl).replace(/\/+$/, '')}${healthPath.startsWith('/') ? healthPath : `/${healthPath}`}`;
  try {
    const res = await fetchImpl(target, { method: 'GET', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
    const json = await res.json().catch(() => null);
    const ok = res.status === 200 && json?.ok === true;
    return { ok, status: res.status, commit: json?.commit || json?.gitCommit || json?.buildCommit || null, url: target, error: ok ? null : `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, status: null, commit: null, url: target, error: err?.message || String(err) };
  }
}

export function inspectRepoGit(repoDir) {
  if (!fs.existsSync(repoDir) || !fs.existsSync(path.join(repoDir, '.git'))) return { ok: false, error: '非 Git 倉庫或目錄不存在' };
  const headFullRes = runGit(['rev-parse', 'HEAD'], repoDir);
  const headShortRes = runGit(['rev-parse', '--short', 'HEAD'], repoDir);
  const msgRes = runGit(['log', '-1', '--pretty=%s'], repoDir);
  const statusRes = runGit(['status', '--porcelain'], repoDir);
  const unpushedRes = runGit(['rev-list', '@{u}..HEAD'], repoDir);
  if (!headFullRes.ok || !headShortRes.ok) return { ok: false, error: headFullRes.stderr || '無法讀取 HEAD' };
  const dirtyLines = statusRes.ok ? statusRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
  const unpushedCommits = unpushedRes.ok ? unpushedRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
  return {
    ok: true,
    headFull: headFullRes.stdout,
    headShort: headShortRes.stdout,
    commitMessage: msgRes.ok ? msgRes.stdout : '',
    dirty: dirtyLines.length > 0,
    dirtyCount: dirtyLines.length,
    unpushedCount: unpushedCommits.length,
    upstreamMissing: !unpushedRes.ok,
  };
}

export async function evaluateRepoCandidate({ project, workspaceRoot, releaseStatus, activeTasks, resumeSchedule, releaseHold, nowMs = Date.now(), fetchImpl = globalThis.fetch }) {
  const repoName = project.name;
  const repoDir = path.join(workspaceRoot, repoName);
  const svcStatus = releaseStatus?.services?.[repoName] || {};
  const liveUrl = svcStatus?.cloudRun?.url || null;
  const currentRevision = svcStatus?.cloudRun?.currentRevision || svcStatus?.cloudRun?.latestReadyRevision || null;
  const deployedCommit = svcStatus?.git?.commit || svcStatus?.cloudRun?.deployedCommit || svcStatus?.history?.[0]?.commit || null;

  const git = inspectRepoGit(repoDir);
  const health = liveUrl
    ? await probeLiveHealth(liveUrl, project.healthPath || '/api/health', DEFAULT_HEALTH_TIMEOUT_MS, fetchImpl)
    : { ok: false, status: null, commit: null, error: 'release-status.json 缺少正式網址' };

  const skipReasons = [];
  const activeCheck = checkActiveTaskConflict(repoName, activeTasks, { nowMs });
  if (activeCheck.blocked) skipReasons.push(activeCheck.reason);
  const resumeCheck = checkResumeScheduleConflict(repoName, resumeSchedule);
  if (resumeCheck.blocked) skipReasons.push(resumeCheck.reason);
  if (!git.ok) {
    skipReasons.push(`Git 狀態異常：${git.error}`);
  } else {
    if (git.dirty) skipReasons.push(`工作區不乾淨（${git.dirtyCount} 筆未提交／未追蹤變更）`);
    if (git.upstreamMissing) skipReasons.push('尚未設定遠端 upstream 分支');
    else if (git.unpushedCount > 0) skipReasons.push(`本地有 ${git.unpushedCount} 筆 Commit 尚未推送至 origin/main`);
  }
  const holdCheck = checkReleaseHold(repoName, releaseHold, { nowMs });
  if (holdCheck.held) skipReasons.push(holdCheck.reason);

  const onlineCommit = health.commit || deployedCommit;
  const isUpToDate = git.ok && onlineCommit ? isSameCommit(git.headFull, onlineCommit) : false;

  let action = 'deploy';
  if (skipReasons.length > 0) action = 'skip_safety';
  else if (isUpToDate) {
    action = 'skip_up_to_date';
    skipReasons.push(`線上已為最新 Commit（${git.headShort}，Revision: ${currentRevision || 'unknown'}）`);
  }

  return {
    repo: repoName,
    port: project.port || null,
    liveUrl,
    currentRevision,
    deployedCommit: onlineCommit,
    headCommit: git.ok ? git.headShort : null,
    headFull: git.ok ? git.headFull : null,
    commitMessage: git.ok ? git.commitMessage : '',
    health,
    action,
    skipReasons,
    repoDir,
  };
}

function runExec(bin, args, { cwd, env = process.env, timeoutMs = 10 * 60 * 1000 } = {}) {
  const res = spawnSync(bin, args, { cwd, env, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024 });
  return { ok: res.status === 0 && !res.error, stdout: String(res.stdout || ''), stderr: String(res.stderr || (res.error ? res.error.message : '')) };
}

export function releasePreviewPort(port, protectedPorts = PROTECTED_PORTS) {
  const num = Number(port);
  if (!Number.isInteger(num) || num <= 0) return { freed: false, reason: 'no_port' };
  if (protectedPorts.has(num)) return { freed: false, reason: `protected_port(${num})` };
  const lookup = spawnSync('lsof', [`-tiTCP:${num}`, '-sTCP:LISTEN'], { encoding: 'utf8' });
  if (lookup.status !== 0 || !String(lookup.stdout || '').trim()) return { freed: false, reason: 'not_listening' };
  const pids = String(lookup.stdout).split(/\r?\n/).map((s) => Number.parseInt(s.trim(), 10)).filter((n) => Number.isInteger(n) && n > 1 && n !== process.pid);
  const killed = [];
  for (const pid of pids) {
    try { process.kill(pid, 'SIGTERM'); killed.push(pid); } catch { /* ignore */ }
  }
  return { freed: killed.length > 0, pids: killed, reason: killed.length > 0 ? 'terminated' : 'none' };
}

function syncReleaseStatusGitMetadata({ releaseStatusPath, repoName, headShort, headFull, commitMessage, newRevision, serviceUrl, verified }) {
  const doc = readJsonSafe(releaseStatusPath, { lastVerifiedAt: new Date().toISOString(), overallReady: true, services: {} });
  if (!doc.services || typeof doc.services !== 'object') doc.services = {};
  const entry = doc.services[repoName] || { id: repoName, type: 'cloud-run', cloudRun: {}, history: [] };
  const nowIso = new Date().toISOString();
  entry.ready = Boolean(verified);
  entry.git = { ok: true, commit: headShort, fullCommit: headFull, message: commitMessage, clean: true, dirtyCount: 0, dirtyFiles: [] };
  entry.cloudRun = {
    ...(entry.cloudRun || {}),
    ...(serviceUrl ? { url: serviceUrl } : {}),
    ...(newRevision ? { currentRevision: newRevision, latestReadyRevision: newRevision } : {}),
    deployedCommit: headShort,
    autoVerifiedAt: nowIso,
    autoVerifiedOk: Boolean(verified),
  };
  if (Array.isArray(entry.history) && entry.history.length > 0) {
    entry.history[0] = { ...entry.history[0], commit: headShort, gitClean: true, ...(newRevision ? { revision: newRevision } : {}) };
  }
  doc.services[repoName] = entry;
  doc.lastVerifiedAt = nowIso;
  writeJsonAtomic(releaseStatusPath, doc);
}

async function executeRepoRelease({ candidate, workspaceRoot, env, protectedPorts, logPath }) {
  const { repo, repoDir, port, headCommit: headShort, headFull, commitMessage, currentRevision } = candidate;
  const result = { repo, ok: false, stage: 'typecheck_build', headCommit: headShort, previousRevision: currentRevision, newRevision: null, serviceUrl: candidate.liveUrl, verification: '未執行', portCleanup: null, error: null };

  const tscRes = runExec('npx', ['tsc', '--noEmit'], { cwd: repoDir, env });
  if (!tscRes.ok) { result.error = `tsc 失敗：${(tscRes.stderr || tscRes.stdout).slice(0, 400)}`; appendLog(logPath, `[${repo}] ${result.error}`); return result; }
  const buildRes = runExec('npm', ['run', 'build'], { cwd: repoDir, env });
  if (!buildRes.ok) { result.error = `build 失敗：${(buildRes.stderr || buildRes.stdout).slice(0, 400)}`; appendLog(logPath, `[${repo}] ${result.error}`); return result; }

  result.stage = 'deploy_bg';
  const childPkg = readJsonSafe(path.join(repoDir, 'package.json'), {});
  const hasChildDeployBg = Boolean(childPkg?.scripts?.['deploy:bg']);
  const deployArgs = hasChildDeployBg ? ['run', 'deploy:bg'] : ['run', 'deploy:bg', '--', '--service', repo, '--json'];
  const deployRes = runExec('npm', deployArgs, { cwd: hasChildDeployBg ? repoDir : workspaceRoot, env, timeoutMs: 20 * 60 * 1000 });
  if (!deployRes.ok) { result.error = `deploy:bg 失敗：${(deployRes.stderr || deployRes.stdout).slice(0, 400)}`; appendLog(logPath, `[${repo}] ${result.error}`); return result; }

  try {
    const idx = deployRes.stdout.indexOf('{');
    if (idx >= 0) {
      const parsed = JSON.parse(deployRes.stdout.slice(idx));
      result.newRevision = parsed.currentRevision || parsed.revision || null;
      result.serviceUrl = parsed.serviceUrl || result.serviceUrl;
    }
  } catch { /* ignore */ }

  const releaseStatusPath = path.join(workspaceRoot, 'release-status.json');
  const latestSvc = readJsonSafe(releaseStatusPath, null)?.services?.[repo]?.cloudRun;
  if (!result.newRevision && latestSvc?.currentRevision) result.newRevision = latestSvc.currentRevision;
  if (!result.serviceUrl && latestSvc?.url) result.serviceUrl = latestSvc.url;

  result.stage = 'verify_online';
  const health = await probeLiveHealth(result.serviceUrl, '/api/health', DEFAULT_HEALTH_TIMEOUT_MS);
  if (!health.ok) { result.verification = `失敗（/api/health: ${health.error}）`; result.error = `健康探測失敗：${health.error}`; return result; }

  const verifyNotes = ['/api/health 200'];
  if (fs.existsSync(path.join(workspaceRoot, 'scripts', 'audit-ui-e2e.mjs'))) {
    const uiRes = runExec('node', ['scripts/audit-ui-e2e.mjs', '--service', repo], { cwd: workspaceRoot, env, timeoutMs: 5 * 60 * 1000 });
    if (!uiRes.ok) { result.verification = 'audit:ui 失敗'; result.error = `audit:ui 失敗：${(uiRes.stderr || uiRes.stdout).slice(0, 300)}`; return result; }
    verifyNotes.push('audit:ui PASS');
  }
  if (String(env.GATE_AUDIT_BYPASS_TOKEN || '').trim() && fs.existsSync(path.join(workspaceRoot, 'scripts', 'audit-production-all.mjs'))) {
    const prodRes = runExec('node', ['scripts/audit-production-all.mjs', '--service', repo, '--skip-rate-limit', '--skip-bot'], { cwd: workspaceRoot, env, timeoutMs: 8 * 60 * 1000 });
    if (!prodRes.ok) { result.verification = 'audit:prod 失敗'; result.error = `audit:prod 失敗：${(prodRes.stderr || prodRes.stdout).slice(0, 300)}`; return result; }
    verifyNotes.push('audit:prod PASS');
  }

  result.verification = verifyNotes.join(' / ');
  result.ok = true;
  result.stage = 'done';

  syncReleaseStatusGitMetadata({ releaseStatusPath, repoName: repo, headShort, headFull, commitMessage, newRevision: result.newRevision, serviceUrl: result.serviceUrl, verified: true });
  if (port) result.portCleanup = releasePreviewPort(port, protectedPorts);

  const projLog = path.join(repoDir, 'docs', 'RELEASE_LOG.md');
  if (fs.existsSync(projLog)) {
    fs.appendFileSync(projLog, `\n- **${formatTimestamp()}** [auto-bluegreen-release] \`${repo}\` commit \`${headShort}\` → Revision \`${result.newRevision || 'unknown'}\`｜驗收：${result.verification}\n`, 'utf8');
  }
  return result;
}

function commitAndPushReleaseStatus(workspaceRoot, deployResults, logPath) {
  if (!deployResults.some((r) => r.ok)) return { pushed: false, reason: 'no_deployments' };
  const files = ['release-status.json'];
  if (fs.existsSync(path.join(workspaceRoot, 'docs', 'RELEASE_LOG.md'))) files.push('docs/RELEASE_LOG.md');
  if (!runGit(['add', ...files], workspaceRoot).ok) return { pushed: false, reason: 'git_add_failed' };
  if (runGit(['diff', '--cached', '--quiet'], workspaceRoot).ok) return { pushed: false, reason: 'no_changes' };
  const summary = deployResults.filter((r) => r.ok).map((r) => `${r.repo}@${r.headCommit}`).join(', ');
  const msg = `chore(release): 自動藍綠部署更新 release-status.json (${summary})`;
  if (!runGit(['commit', '-m', msg], workspaceRoot).ok) return { pushed: false, reason: 'git_commit_failed' };
  const pushRes = runGit(['push', 'origin', 'main'], workspaceRoot);
  appendLog(logPath, pushRes.ok ? `已推送主倉庫：${msg}` : `推送失敗：${pushRes.stderr}`);
  return { pushed: pushRes.ok, message: msg };
}

export function buildTelegramReport({ dryRun, evaluations, deployResults, gitSyncResult, startedAt }) {
  const lines = [dryRun ? '🧪 [自動藍綠排程 DRY-RUN] 檢查報告' : '🚀 [自動藍綠排程] 每日發版總結戰報', `時間：${formatTimestamp(new Date(startedAt))}`];
  const skipped = evaluations.filter((e) => e.action !== 'deploy');
  if (dryRun) {
    const candidates = evaluations.filter((e) => e.action === 'deploy');
    lines.push(`\n📦 待上線倉庫（${candidates.length}）`);
    for (const c of candidates) lines.push(`• ${c.repo}: ${c.deployedCommit || 'none'} → ${c.headCommit}`);
    if (candidates.length === 0) lines.push('• 無需部署之倉庫');
  } else {
    const deployed = deployResults.filter((r) => r.ok);
    const failed = deployResults.filter((r) => !r.ok);
    lines.push(`\n✅ 已藍綠上線（${deployed.length}）`);
    for (const d of deployed) lines.push(`• ${d.repo}: ${d.newRevision || 'latest'} (${d.headCommit})｜${d.verification}`);
    if (deployed.length === 0) lines.push('• 本次無倉庫觸發上線');
    if (failed.length > 0) {
      lines.push(`\n❌ 失敗／中止（${failed.length}）`);
      for (const f of failed) lines.push(`• ${f.repo} [${f.stage}]: ${String(f.error || 'unknown').slice(0, 140)}`);
    }
  }
  lines.push(`\n⏭ 略過未上線（${skipped.length}）`);
  for (const s of skipped) lines.push(`• ${s.repo}: ${s.skipReasons.join('；')}`);
  if (skipped.length === 0) lines.push('• 無');
  if (!dryRun && gitSyncResult?.pushed) lines.push('\n📝 版控：release-status.json 已自動 commit 並 push origin main');
  return lines.join('\n').slice(0, 3500);
}

export async function sendTelegramReport(message, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  if (String(env.AUTO_RELEASE_DISABLE_TELEGRAM || '') === '1') return { sent: false, reason: 'disabled' };
  const token = String(env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatIds = [...new Set([env.ADMIN_TELEGRAM_CHAT_ID, env.ALLOWED_USER_IDS].filter(Boolean).join(',').split(',').map((s) => s.trim()).filter(Boolean))];
  if (!token || chatIds.length === 0) return { sent: false, reason: 'not_configured' };
  let delivered = 0;
  for (const chatId of chatIds) {
    try {
      const res = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text: message.slice(0, 3500) }),
        signal: AbortSignal.timeout(10_000),
      });
      if (res && res.ok) delivered += 1;
    } catch { /* ignore */ }
  }
  return { sent: delivered > 0, delivered };
}

export async function runAutoBlueGreenRelease(options = {}) {
  const workspaceRoot = path.resolve(options.workspaceRoot || DEFAULT_WORKSPACE_ROOT);
  const dryRun = Boolean(options.dryRun);
  const forceRepos = Array.isArray(options.forceRepos) ? options.forceRepos : [];
  const noNotify = Boolean(options.noNotify);
  const startedAt = Date.now();
  const env = loadWhitelistRootEnv(workspaceRoot, options.env || process.env);
  const protectedPorts = getProtectedPorts(env);
  const lockPath = path.join(workspaceRoot, '.ai', 'auto-release.lock');
  const logPath = path.join(workspaceRoot, 'logs', 'auto-bluegreen-release.log');

  const lock = acquireReleaseLock(lockPath);
  if (!lock.acquired) {
    appendLog(logPath, `略過執行：${lock.reason}`);
    return { ok: true, skipped: true, reason: lock.reason, evaluations: [], deployResults: [] };
  }
  try {
    const projects = resolveTargetProjects(workspaceRoot, forceRepos);
    const releaseStatus = readJsonSafe(path.join(workspaceRoot, 'release-status.json'), { services: {} });
    const activeTasks = readJsonSafe(path.join(workspaceRoot, '.ai', 'active-tasks.json'), { tasks: [] });
    const resumeSchedule = readJsonSafe(path.join(workspaceRoot, '.ai', 'resume-schedule.json'), null);
    const releaseHold = readJsonSafe(path.join(workspaceRoot, '.ai', 'release-hold.json'), null);

    const evaluations = [];
    for (const project of projects) {
      evaluations.push(await evaluateRepoCandidate({ project, workspaceRoot, releaseStatus, activeTasks, resumeSchedule, releaseHold, nowMs: startedAt }));
    }

    const deployResults = [];
    let gitSyncResult = { pushed: false, reason: dryRun ? 'dry_run' : 'no_deployments' };
    if (!dryRun) {
      for (const ev of evaluations) {
        if (ev.action === 'deploy') deployResults.push(await executeRepoRelease({ candidate: ev, workspaceRoot, env, protectedPorts, logPath }));
      }
      gitSyncResult = commitAndPushReleaseStatus(workspaceRoot, deployResults, logPath);
    }

    const reportText = buildTelegramReport({ dryRun, evaluations, deployResults, gitSyncResult, startedAt });
    const notifyResult = (!dryRun && !noNotify) ? await sendTelegramReport(reportText, { env }) : { sent: false, reason: 'skipped' };
    return { ok: !deployResults.some((r) => !r.ok), dryRun, evaluations, deployResults, gitSyncResult, notifyResult, reportText };
  } finally {
    lock.release();
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('用法：node scripts/auto-bluegreen-release.mjs [--dry-run] [--force-repo <name>] [--no-notify] [--json]');
    return;
  }
  const result = await runAutoBlueGreenRelease(opts);
  if (opts.json) console.log(JSON.stringify(result, null, 2));
  else if (result.skipped) console.log(`⏭ ${result.reason}`);
  else console.log(result.reportText);
  if (!result.ok) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => { console.error(`❌ [auto-bluegreen-release] ${err?.message || err}`); process.exit(1); });
}
