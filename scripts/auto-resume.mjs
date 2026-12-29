#!/usr/bin/env node
/**
 * 額度恢復自動續跑守護腳本（Auto-Resume on Quota Recovery，零 Token）
 *
 * 解決 IDE / 代理進程因額度耗盡休眠後無法自醒的問題：由外部排程（例如每 5 分鐘輪詢一次的
 * cron / LaunchAgent / Bot 排程器）呼叫本腳本，讀取 `.agent/state/active-task.json` 檢查點並直接接續未完成步驟。
 *
 * 狀態機：IN_PROGRESS / PAUSED_QUOTA → (續跑) → COMPLETED | BLOCKED
 *  - 命中 429 / Quota exceeded / Rate limit / RESOURCE_EXHAUSTED → PAUSED_QUOTA，指數退避 5→10→15 分鐘（上限 15）
 *  - 非額度失敗累計 3 次 → BLOCKED（重試熔斷，停止自動派發並通知人工）
 *  - IN_PROGRESS 但心跳逾時（預設 20 分鐘無更新）視為進程被中斷，自動接手
 *  - 全數完成且驗收指令通過 → COMPLETED + 單次 Telegram 通知（notifiedAt 防重複）
 *
 * 用法：node scripts/auto-resume.mjs [--state <path>] [--dry-run]
 * 環境變數：AUTO_RESUME_QUOTA_PROBE_CMD（退出碼 0 代表額度可用，選填）、AUTO_RESUME_STALE_MS、
 *           QUEUE_DISABLE_TELEGRAM=1（停用推播）、TELEGRAM_BOT_TOKEN / ALLOWED_USER_IDS（推播）。
 * 安全：步驟指令僅允許 npm / node / npx 開頭，以 execFile 執行（不經 shell），防止檢查點檔被注入任意指令。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');
export const DEFAULT_STATE_FILE = path.join(ROOT, '.agent', 'state', 'active-task.json');
export const DEFAULT_HANDOFF_FILE = path.join(ROOT, '.ai', 'HANDOFF.md');
export const DEFAULT_CHECKPOINT_FILE = path.join(ROOT, '.ai', 'audit-checkpoint.json');
export const DEFAULT_SCHEDULE_FILE = path.join(ROOT, '.ai', 'resume-schedule.json');

export const RESUMABLE = new Set(['IN_PROGRESS', 'PAUSED_QUOTA']);
export const HANDOFF_RESUMABLE_RE = /\b(in_progress|paused_quota|blocked)\b/i;
export const QUOTA_ERROR_RE = /\b429\b|quota\s*exceeded|rate[\s_-]*limit|RESOURCE_EXHAUSTED|too\s+many\s+requests/i;
// 硬阻斷高危指令（任何自動核准模式皆嚴禁放行）
export const DANGEROUS_COMMAND_RE = /(?:git\s+push\s+(?:.*?\s)?(?:--force|-f|--force-with-lease)\b|\b(?:drop\s+table|drop\s+database|truncate\s+table)\b|\bdelete\s+from\s+\w+\s*(?:;|$)|\brm\s+-rf\s+(?:\/|~|\*|\.\.)(?:\s|$)|\bmkfs\b|\bdd\s+if=)/i;
export const BACKOFF_BASE_MS = 5 * 60_000;
export const BACKOFF_MAX_MS = 15 * 60_000;
export const MAX_NON_QUOTA_FAILURES = 3;
export const DEFAULT_AUTO_APPROVE_RESUME = true;
export const DEFAULT_AGY_MODEL = process.env.AUTO_RESUME_MODEL || 'gemini-2.5-flash';
const ALLOWED_BIN = new Set(['npm', 'node', 'npx']);
const STEP_TIMEOUT_MS = 15 * 60_000;

/** 判斷是否為硬阻斷高危指令 */
export function isDangerousCommand(command) {
  return DANGEROUS_COMMAND_RE.test(String(command || ''));
}

/** 決定任務的自動續跑核准策略：除非明確標註 requireManualConfirm: true，否則預設自動核准 */
export function resolveTaskPolicy(task = {}) {
  const requireManualConfirm = task?.requireManualConfirm === true;
  const autoApproveResume = requireManualConfirm
    ? false
    : (typeof task?.autoApproveResume === 'boolean' ? task.autoApproveResume : DEFAULT_AUTO_APPROVE_RESUME);
  return { autoApproveResume, requireManualConfirm };
}

/** 組裝喚醒乾淨新工作階段 agy 的指令（預設最省額度模型參數與免互動確認旗標） */
export function buildAgyWakeCommand({
  model = DEFAULT_AGY_MODEL,
  prompt = '讀取 .ai/HANDOFF.md、.ai/audit-checkpoint.json 與 .ai/resume-schedule.json，跳過已完成 Commit 直接接續未完成步驟。',
  autoApprove = true,
  agyBin = process.env.AUTO_RESUME_AGY_BIN || 'agy',
} = {}) {
  const args = ['--model', model];
  if (autoApprove) args.push('--yes');
  args.push('--prompt', prompt);
  return { bin: agyBin, args, command: [agyBin, '--model', model, ...(autoApprove ? ['--yes'] : []), '--prompt', JSON.stringify(prompt)].join(' ') };
}

/** 解析 .ai/HANDOFF.md 是否含有可續跑狀態（in_progress / paused_quota / blocked） */
export function parseHandoffStatus(handoffFile = DEFAULT_HANDOFF_FILE) {
  if (!fs.existsSync(handoffFile)) return { exists: false, hasResumable: false, matches: [] };
  try {
    const content = fs.readFileSync(handoffFile, 'utf8');
    const matches = [];
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('<!--') || line.includes('目前無 `CIRCUIT_OPEN')) continue;
      if (line.startsWith('|') && HANDOFF_RESUMABLE_RE.test(line)) {
        const stateMatch = line.match(HANDOFF_RESUMABLE_RE);
        matches.push({ line: line.slice(0, 180), status: stateMatch ? stateMatch[1].toLowerCase() : 'in_progress' });
      }
    }
    return { exists: true, hasResumable: matches.length > 0, matches };
  } catch {
    return { exists: false, hasResumable: false, matches: [] };
  }
}

/**
 * 24 小時事件驅動續跑偵測：綜合檢查 HANDOFF.md、audit-checkpoint.json 與 resume-schedule.json 的 resetAt
 */
export function inspectResumeSources({
  handoffFile = DEFAULT_HANDOFF_FILE,
  checkpointFile = DEFAULT_CHECKPOINT_FILE,
  scheduleFile = DEFAULT_SCHEDULE_FILE,
  now = () => Date.now(),
} = {}) {
  const nowMs = now();
  const handoff = parseHandoffStatus(handoffFile);
  const checkpoint = readState(checkpointFile);
  const schedule = readState(scheduleFile);

  const resetCandidates = [];
  if (checkpoint?.resetAt) resetCandidates.push({ source: 'audit-checkpoint.json', resetAt: checkpoint.resetAt, status: checkpoint.status || null });
  if (schedule?.resetAt) resetCandidates.push({ source: 'resume-schedule.json', resetAt: schedule.resetAt, status: schedule.status || null });

  const dueResets = resetCandidates.filter((c) => {
    const ts = Date.parse(c.resetAt);
    return Number.isFinite(ts) && nowMs >= ts;
  });
  const pendingResets = resetCandidates.filter((c) => {
    const ts = Date.parse(c.resetAt);
    return Number.isFinite(ts) && nowMs < ts;
  });

  const policy = resolveTaskPolicy(schedule || checkpoint || {});
  const nextQueueTask = Array.isArray(schedule?.queue)
    ? schedule.queue.find((t) => !['completed', 'paused_manual', 'blocked'].includes(String(t?.status || '').toLowerCase())) || null
    : null;

  const shouldWake = dueResets.length > 0 || (handoff.hasResumable && Boolean(nextQueueTask));
  const wake = buildAgyWakeCommand({
    model: nextQueueTask?.model || schedule?.model || DEFAULT_AGY_MODEL,
    autoApprove: resolveTaskPolicy(nextQueueTask || schedule || {}).autoApproveResume,
  });

  return {
    checkedAt: new Date(nowMs).toISOString(),
    handoff,
    hasCheckpoint: Boolean(checkpoint),
    hasSchedule: Boolean(schedule),
    dueResets,
    pendingResets,
    policy,
    nextQueueTask,
    shouldWake,
    wakeCommand: wake.command,
  };
}

/**
 * 順序佇列推進：讀取 `.ai/resume-schedule.json` 的 queue，依序推進待辦任務。
 * - 除非任務明確標註 requireManualConfirm: true，否則預設 autoApproveResume: true 免人工確認推進。
 * - 遇高危指令硬阻斷。
 * - 單一任務連續失敗超過 3 次（failureCount >= 3）自動轉為 paused_manual，避免空轉。
 */
export async function advanceResumeQueue({
  scheduleFile = DEFAULT_SCHEDULE_FILE,
  executor = defaultExecutor,
  notify = defaultNotify,
  now = () => Date.now(),
  dryRun = false,
} = {}) {
  const schedule = readState(scheduleFile);
  if (!schedule || !Array.isArray(schedule.queue) || schedule.queue.length === 0) {
    return { action: 'idle', reason: 'no_queue' };
  }
  const nowMs = now();
  if (schedule.resetAt && nowMs < Date.parse(schedule.resetAt)) {
    return { action: 'waiting', resetAt: schedule.resetAt };
  }

  const target = schedule.queue.find((t) => !['completed', 'paused_manual', 'blocked'].includes(String(t?.status || '').toLowerCase()));
  if (!target) return { action: 'idle', reason: 'queue_completed' };

  const policy = resolveTaskPolicy(target);
  if (policy.requireManualConfirm) {
    return {
      action: 'awaiting_manual_confirm',
      taskId: target.id || target.taskId || 'unknown',
      reason: 'requireManualConfirm',
      autoApproveResume: false,
    };
  }
  if (target.command && isDangerousCommand(target.command)) {
    target.status = 'paused_manual';
    target.lastError = '硬阻斷：偵測到高危指令（git push --force / 清庫 / 高危刪除）';
    target.updatedAt = new Date(nowMs).toISOString();
    if (!dryRun) writeState(scheduleFile, { ...schedule, updatedAt: new Date(nowMs).toISOString() });
    return { action: 'hard_blocked', taskId: target.id || target.taskId || 'unknown', reason: 'dangerous_command' };
  }

  if (dryRun) {
    const wake = buildAgyWakeCommand({ model: target.model || schedule.model || DEFAULT_AGY_MODEL, autoApprove: policy.autoApproveResume });
    return {
      action: 'dry_run_queue',
      taskId: target.id || target.taskId || 'unknown',
      autoApproveResume: policy.autoApproveResume,
      wakeCommand: wake.command,
    };
  }

  const release = acquireLock(scheduleFile);
  if (!release) return { action: 'busy', reason: 'locked' };
  try {
    const saveSchedule = () => writeState(scheduleFile, { ...schedule, updatedAt: new Date(now()).toISOString() });
    target.status = 'in_progress';
    target.updatedAt = new Date(now()).toISOString();
    saveSchedule();

    const { code, output } = await executor(target.command);
    if (code === 0) {
      target.status = 'completed';
      target.completedAt = new Date(now()).toISOString();
      target.lastError = null;
      saveSchedule();
      return { action: 'queue_task_completed', taskId: target.id || target.taskId || 'unknown' };
    }
    if (QUOTA_ERROR_RE.test(output)) {
      const retryCount = (target.retryCount || 0) + 1;
      target.status = 'paused_quota';
      target.retryCount = retryCount;
      target.lastError = output.slice(-500);
      schedule.resetAt = new Date(now() + backoffMs(retryCount)).toISOString();
      saveSchedule();
      return { action: 'paused_quota', taskId: target.id || target.taskId || 'unknown', resetAt: schedule.resetAt };
    }
    const failures = (target.failureCount || 0) + 1;
    target.failureCount = failures;
    target.lastError = output.slice(-500);
    if (failures > MAX_NON_QUOTA_FAILURES) {
      target.status = 'paused_manual';
      saveSchedule();
      await notify(`⏸ 佇列任務 ${target.id || target.taskId || ''} 連續失敗超過 ${MAX_NON_QUOTA_FAILURES} 次，已轉為 paused_manual 避免空轉。`);
      return { action: 'paused_manual', taskId: target.id || target.taskId || 'unknown', failureCount: failures };
    }
    target.status = 'pending';
    saveSchedule();
    return { action: 'queue_task_retry', taskId: target.id || target.taskId || 'unknown', failureCount: failures };
  } finally {
    release();
  }
}

/** 指數退避：5 → 10 → 15 分鐘封頂 */
export function backoffMs(retryCount) {
  return Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, retryCount - 1), BACKOFF_MAX_MS);
}

/** 原子寫入（.tmp + rename） */
export function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

export function readState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/** 單一實例鎖（wx 建立；檢查 PID 存活＋30 分鐘超時自動回收殘留鎖） */
function acquireLock(file) {
  const lock = `${file}.lock`;
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
  } catch {
    try {
      const existingPid = fs.readFileSync(lock, 'utf8').trim();
      const ageMs = Date.now() - fs.statSync(lock).mtimeMs;
      if (ageMs < 30 * 60_000 && isPidAlive(existingPid)) return null;
      fs.rmSync(lock, { force: true });
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
    } catch {
      return null;
    }
  }
  return () => fs.rmSync(lock, { force: true });
}

/** 預設步驟執行器：先檢查高危硬阻斷，再驗證白名單後以 execFile 執行，回傳 { code, output } */
export function defaultExecutor(command, cwd = ROOT) {
  if (isDangerousCommand(command)) {
    return Promise.resolve({ code: 126, output: `硬阻斷：偵測到高危指令（禁止 force push / 清庫 / 高危刪除）：${command}` });
  }
  const [bin, ...args] = String(command || '').trim().split(/\s+/);
  if (!ALLOWED_BIN.has(bin)) {
    return Promise.resolve({ code: 126, output: `指令不在白名單（僅允許 npm/node/npx）：${bin}` });
  }
  return new Promise((resolve) => {
    execFile(bin, args, { cwd, timeout: STEP_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const output = `${stdout || ''}\n${stderr || ''}`.trim().slice(-1500);
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, output });
    });
  });
}

/** 額度探針：未設定探針指令視為可用（直接嘗試，429 會再次退避） */
export async function defaultProbe(executor = defaultExecutor) {
  const cmd = process.env.AUTO_RESUME_QUOTA_PROBE_CMD;
  if (!cmd) return true;
  return (await executor(cmd)).code === 0;
}

/** Telegram 推播（純 HTTP，失敗不影響主流程） */
export async function defaultNotify(message) {
  if (process.env.QUEUE_DISABLE_TELEGRAM === '1') return;
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const users = (process.env.ALLOWED_USER_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!token || users.length === 0) return;
  for (const chat_id of users) {
    try {
      await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id, text: message }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch { /* 推播失敗不中斷 */ }
  }
}

/** 載入工作區根目錄 .env 白名單鍵名（嚴禁跨專案讀取其他子專案 .env） */
function loadBotEnv() {
  const allowedKeys = new Set([
    'TELEGRAM_BOT_TOKEN',
    'ALLOWED_USER_IDS',
    'TELEGRAM_ADMIN_CHAT_ID',
    'AUTO_RESUME_QUOTA_PROBE_CMD',
    'AUTO_RESUME_STALE_MS',
    'QUEUE_DISABLE_TELEGRAM',
  ]);
  const p = path.join(ROOT, '.env');
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (m && allowedKeys.has(m[1]) && !(m[1] in process.env)) {
      process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
    }
  }
}

/**
 * 執行一次續跑巡檢。回傳 { action, ... }：
 * idle | waiting | busy | resumed | paused_quota | blocked | completed
 */
export async function runOnce({
  stateFile = DEFAULT_STATE_FILE,
  executor = defaultExecutor,
  probe = () => defaultProbe(executor),
  notify = defaultNotify,
  now = () => Date.now(),
  staleMs = Number(process.env.AUTO_RESUME_STALE_MS || 20 * 60_000),
  dryRun = false,
} = {}) {
  const state = readState(stateFile);
  if (!state || !RESUMABLE.has(state.status)) return { action: 'idle', status: state?.status ?? null };

  const t = now();
  if (state.status === 'PAUSED_QUOTA' && state.nextRetryAt && t < Date.parse(state.nextRetryAt)) {
    return { action: 'waiting', nextRetryAt: state.nextRetryAt };
  }
  // IN_PROGRESS 且心跳仍新鮮 → 代理仍在工作，不搶執行
  if (state.status === 'IN_PROGRESS' && t - Date.parse(state.updatedAt || 0) < staleMs) {
    return { action: 'busy' };
  }
  if (dryRun) return { action: 'dry_run', remaining: (state.remainingSteps || []).length };

  const release = acquireLock(stateFile);
  if (!release) return { action: 'busy', reason: 'locked' };
  try {
    const save = (patch) => {
      Object.assign(state, patch, { updatedAt: new Date(now()).toISOString() });
      writeState(stateFile, state);
    };

    if (state.status === 'PAUSED_QUOTA' && !(await probe())) {
      const retryCount = (state.retryCount || 0) + 1;
      save({ retryCount, nextRetryAt: new Date(now() + backoffMs(retryCount)).toISOString() });
      return { action: 'paused_quota', reason: 'probe_failed', retryCount };
    }

    save({ status: 'IN_PROGRESS', resumedAt: new Date(now()).toISOString(), nextRetryAt: null });
    state.completedSteps ||= [];
    state.remainingSteps ||= [];

    // 逐步續跑；每步完成即落盤（Checkpointing）
    while (state.remainingSteps.length > 0) {
      const step = state.remainingSteps[0];
      const { code, output } = await executor(step.command);
      if (code === 0) {
        state.completedSteps.push({ ...step, completedAt: new Date(now()).toISOString() });
        state.remainingSteps.shift();
        save({ currentStep: state.remainingSteps[0]?.id ?? null, nextCommand: state.remainingSteps[0]?.command ?? null, lastError: null });
        continue;
      }
      if (QUOTA_ERROR_RE.test(output)) {
        const retryCount = (state.retryCount || 0) + 1;
        save({
          status: 'PAUSED_QUOTA', retryCount, lastError: output.slice(-500),
          nextRetryAt: new Date(now() + backoffMs(retryCount)).toISOString(),
        });
        return { action: 'paused_quota', stepId: step.id, retryCount };
      }
      const failures = (state.failureCount || 0) + 1;
      if (failures >= MAX_NON_QUOTA_FAILURES) {
        save({ status: 'BLOCKED', failureCount: failures, lastError: output.slice(-500) });
        await notify(`⛔ 任務 ${state.taskId} 於步驟 ${step.id} 連續失敗 ${failures} 次，已熔斷（BLOCKED），需人工介入。`);
        return { action: 'blocked', stepId: step.id };
      }
      save({ failureCount: failures, lastError: output.slice(-500) });
      return { action: 'resumed', stepId: step.id, failed: true, failureCount: failures };
    }

    // 全部步驟完成 → 驗收
    if (state.verifyCommand) {
      const v = await executor(state.verifyCommand);
      if (v.code !== 0) {
        save({ status: 'BLOCKED', lastError: `驗收失敗：${v.output.slice(-400)}` });
        await notify(`⛔ 任務 ${state.taskId} 驗收未通過，已標記 BLOCKED。`);
        return { action: 'blocked', reason: 'verify_failed' };
      }
    }
    const shouldNotify = !state.notifiedAt;
    save({ status: 'COMPLETED', completedAt: new Date(now()).toISOString(), currentStep: null, nextCommand: null, retryCount: 0, ...(shouldNotify ? { notifiedAt: new Date(now()).toISOString() } : {}) });
    if (shouldNotify) await notify(`✅ 任務 ${state.taskId}「${state.title || ''}」已於額度恢復後自動續跑完成（COMPLETED）。`);
    return { action: 'completed', taskId: state.taskId };
  } finally {
    release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  loadBotEnv();
  const argv = process.argv.slice(2);
  const getFlag = (name) => {
    const idx = argv.indexOf(name);
    return idx >= 0 && idx + 1 < argv.length ? path.resolve(argv[idx + 1]) : undefined;
  };
  const stateFile = getFlag('--state') || DEFAULT_STATE_FILE;
  const handoffFile = getFlag('--handoff') || DEFAULT_HANDOFF_FILE;
  const checkpointFile = getFlag('--checkpoint') || DEFAULT_CHECKPOINT_FILE;
  const scheduleFile = getFlag('--schedule') || DEFAULT_SCHEDULE_FILE;
  const dryRun = argv.includes('--dry-run');

  if (argv.includes('--check-schedule')) {
    console.log(JSON.stringify(inspectResumeSources({ handoffFile, checkpointFile, scheduleFile }), null, 2));
    process.exit(0);
  }

  const result = await runOnce({ stateFile, dryRun });
  if (dryRun) {
    const scheduleStatus = inspectResumeSources({ handoffFile, checkpointFile, scheduleFile });
    const queuePreview = await advanceResumeQueue({ scheduleFile, dryRun: true });
    console.log(JSON.stringify({ ...result, autoApproveResume: DEFAULT_AUTO_APPROVE_RESUME, scheduleStatus, queuePreview }, null, 2));
  } else {
    let queueResult = null;
    if (result.action === 'idle' && fs.existsSync(scheduleFile)) {
      queueResult = await advanceResumeQueue({ scheduleFile, dryRun: false });
    }
    console.log(JSON.stringify(queueResult ? { ...result, queue: queueResult } : result));
  }
}
