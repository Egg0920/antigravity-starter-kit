#!/usr/bin/env node
/**
 * 改檔前原子級任務去重與範圍衝突鎖（Task Dedup & File Scope Collision Guard）
 *
 * 狀態持久化於 `.ai/active-tasks.json`（支援 `--state <path>` 覆寫供測試隔離）。
 * 子命令：
 *   - claim  ：登記新任務前先回收殭屍鎖，再檢查「重複提示詞/意圖」與「同倉檔案範圍衝突」；衝突回傳 exit 2。
 *              支援 `--preempt` 緊急熱修搶佔旗標：明確標註熱修時可回收同範圍／衝突舊鎖並接管。
 *   - release：依 `--id`、`--pid` 或 `--repo` + `--task` 釋放鎖。
 *   - status ：回收殭屍鎖後輸出目前活躍任務清單。
 *
 * 豁免操作（免 claim 去重鎖）：
 *   - 純只讀查詢（`status`、讀檔、日誌檢視）
 *   - `.ai/release-hold.json` 暫緩狀態切換操作
 *
 * 用法範例：
 *   node scripts/task-dedup-lock.mjs claim --repo antigravity --task "修正 auto-resume 邏輯" --scopes "scripts/,AGENTS.md"
 *   node scripts/task-dedup-lock.mjs claim --preempt --repo antigravity --task "緊急熱修" --scopes "src/"
 *   node scripts/task-dedup-lock.mjs release --id <taskId>
 *   node scripts/task-dedup-lock.mjs status [--json]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');
export const DEFAULT_STATE_FILE = path.join(ROOT, '.ai', 'active-tasks.json');
export const DEFAULT_TTL_MS = 2 * 60 * 60_000; // 2 小時上限
const FILE_LOCK_STALE_MS = 30_000;
const FILE_LOCK_RETRY_MAX = 40;
const FILE_LOCK_RETRY_DELAY_MS = 25;

// 常見停用詞（避免「請」「的」「修改」等虛詞誤觸重複判定）
const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'your', 'please', 'file', 'files',
  'code', 'fix', 'add', 'update', 'run', 'check', 'all', 'use', 'make', 'new', 'not',
  '的', '了', '在', '是', '我', '你', '他', '請', '幫', '把', '與', '和', '及', '或', '也', '都',
  '要', '會', '能', '可', '就', '再', '先', '後', '上', '下', '中', '內', '到', '對', '為', '於',
  '並', '但', '若', '有', '無', '個', '項', '次', '一', '這', '那',
]);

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

/** 同步等待（用於短期檔案鎖競爭退避） */
function sleepSync(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // busy wait max ~25ms
  }
}

/** 取得原子級短期檔案鎖（wx 建立 + 死 PID / 超時回收） */
function acquireMutex(stateFile) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const lockPath = `${stateFile}.lock`;
  for (let i = 0; i < FILE_LOCK_RETRY_MAX; i += 1) {
    try {
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx' });
      return () => {
        try {
          fs.rmSync(lockPath, { force: true });
        } catch { /* ignore */ }
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const raw = fs.readFileSync(lockPath, 'utf8');
        const info = JSON.parse(raw);
        const age = Date.now() - (Number(info?.at) || fs.statSync(lockPath).mtimeMs);
        if (age > FILE_LOCK_STALE_MS || !isPidAlive(info?.pid)) {
          fs.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        try {
          const age = Date.now() - fs.statSync(lockPath).mtimeMs;
          if (age > FILE_LOCK_STALE_MS) fs.rmSync(lockPath, { force: true });
        } catch { /* lock already gone */ }
      }
      sleepSync(FILE_LOCK_RETRY_DELAY_MS);
    }
  }
  throw new Error(`無法取得鎖檔 ${lockPath}，請稍後再試`);
}

function readStateRaw(stateFile) {
  try {
    const data = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (data && Array.isArray(data.tasks)) return data;
  } catch { /* treat as empty */ }
  return { schemaVersion: 1, updatedAt: new Date(0).toISOString(), tasks: [] };
}

function writeStateAtomic(stateFile, state) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const tmpPath = `${stateFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2) + '\n');
  fs.renameSync(tmpPath, stateFile);
}

/** 正規化倉庫識別名稱 */
export function normalizeRepo(repo) {
  const raw = String(repo || ROOT).trim();
  if (!raw) return path.basename(ROOT).toLowerCase();
  const resolved = raw.includes('/') ? path.resolve(raw) : raw;
  return resolved.replace(/\/+$/, '').toLowerCase();
}

/** 正規化檔案範圍前綴（空陣列視為 ['*']） */
export function normalizeScopes(scopesInput) {
  const list = Array.isArray(scopesInput)
    ? scopesInput
    : String(scopesInput || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
  if (list.length === 0) return ['*'];
  const normalized = list
    .map((item) => item.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, ''))
    .filter(Boolean);
  if (normalized.length === 0 || normalized.includes('*')) return ['*'];
  return [...new Set(normalized)].sort();
}

/** 判斷兩組檔案範圍前綴是否重疊 */
export function findScopeCollisions(scopesA, scopesB) {
  const aList = normalizeScopes(scopesA);
  const bList = normalizeScopes(scopesB);
  const collisions = [];
  for (const a of aList) {
    for (const b of bList) {
      if (a === '*' || b === '*' || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) {
        collisions.push({ requested: a, active: b });
      }
    }
  }
  return collisions;
}

/** 產生正規化摘要雜湊（taskHash）與關鍵字集合 */
export function computeTaskSignature(taskText) {
  const raw = String(taskText || '').trim().toLowerCase();
  const normalized = raw
    .replace(/[`'"“”‘’()[\]{}<>,.;:!?，。；：！？、/\\|@#$%^&*+=~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const taskHash = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);

  const keywords = new Set();
  // 英文 / 數字 / 識別字 token（長度 >= 2）
  for (const token of normalized.split(' ')) {
    if (!token || STOPWORDS.has(token)) continue;
    if (/^[a-z0-9_-]{2,}$/.test(token)) {
      keywords.add(token);
      continue;
    }
    // 中文片段：保留完整詞 + 2 字元切分，強化語意重疊辨識
    const cjkRuns = token.match(/[\u4e00-\u9fff]+/g) || [];
    for (const run of cjkRuns) {
      if (run.length <= 2) {
        if (!STOPWORDS.has(run)) keywords.add(run);
      } else {
        keywords.add(run);
        for (let i = 0; i <= run.length - 2; i += 1) {
          const gram = run.slice(i, i + 2);
          if (!STOPWORDS.has(gram)) keywords.add(gram);
        }
      }
    }
  }
  return { normalized, taskHash, keywords: [...keywords].sort() };
}

/** 計算關鍵字重疊指標 */
function computeOverlap(keysA, keysB) {
  const setA = new Set(keysA || []);
  const setB = new Set(keysB || []);
  if (setA.size === 0 || setB.size === 0) return { shared: 0, jaccard: 0, overlap: 0 };
  let shared = 0;
  for (const k of setA) {
    if (setB.has(k)) shared += 1;
  }
  const union = setA.size + setB.size - shared;
  const minSize = Math.min(setA.size, setB.size);
  return {
    shared,
    jaccard: union > 0 ? shared / union : 0,
    overlap: minSize > 0 ? shared / minSize : 0,
  };
}

/** 回收殭屍鎖（PID 已結束或超過 TTL） */
function pruneStaleTasks(tasks, nowMs, ttlMs, pidChecker = isPidAlive) {
  const alive = [];
  const pruned = [];
  for (const task of tasks) {
    const startedMs = Date.parse(task?.startedAt || 0);
    const expired = !Number.isFinite(startedMs) || nowMs - startedMs > ttlMs;
    const pidDead = !pidChecker(task?.pid);
    if (expired || pidDead) {
      pruned.push({
        taskId: task?.taskId,
        pid: task?.pid,
        reason: pidDead ? 'pid_dead' : 'ttl_expired',
      });
    } else {
      alive.push(task);
    }
  }
  return { alive, pruned };
}

function formatConflictHeader(existing, reason) {
  return (
    `偵測到重複任務正在執行中（${reason}，啟動時間：${existing.startedAt}，` +
    `PID：${existing.pid}，目標範圍：${(existing.scopes || ['*']).join(', ')}），已中止以避免浪費額度`
  );
}

/**
 * 登記任務鎖（原子操作）
 * 回傳 { ok, code, reason?, message, task?, conflict?, pruned }
 */
export function claimTask({
  stateFile = DEFAULT_STATE_FILE,
  repo = ROOT,
  task = '',
  scopes = '*',
  pid = process.pid,
  taskId = null,
  owner = 'agent',
  preempt = false,
  ttlMs = DEFAULT_TTL_MS,
  now = () => Date.now(),
  pidChecker = isPidAlive,
} = {}) {
  const normRepo = normalizeRepo(repo);
  const normScopes = normalizeScopes(scopes);
  const sig = computeTaskSignature(task);
  if (!sig.normalized) {
    return { ok: false, code: 1, reason: 'empty_task', message: '缺少任務摘要（--task）', pruned: [] };
  }

  const releaseMutex = acquireMutex(stateFile);
  try {
    const nowMs = now();
    const state = readStateRaw(stateFile);
    const { alive, pruned } = pruneStaleTasks(state.tasks, nowMs, ttlMs, pidChecker);
    const preempted = [];
    const remaining = [];

    // 1. 重複提示詞 / 意圖與同倉檔案範圍衝突檢查
    for (const existing of alive) {
      if (existing.repo !== normRepo) {
        remaining.push(existing);
        continue;
      }
      const isHashDup = existing.taskHash === sig.taskHash;
      const metrics = computeOverlap(existing.keywords, sig.keywords);
      const isIntentDup = !isHashDup && metrics.shared >= 2 && (metrics.jaccard >= 0.6 || metrics.overlap >= 0.75);
      const collisions = findScopeCollisions(normScopes, existing.scopes);
      const isScopeCollision = collisions.length > 0;

      if (isHashDup || isIntentDup || isScopeCollision) {
        if (preempt) {
          preempted.push({
            taskId: existing.taskId,
            pid: existing.pid,
            scopes: existing.scopes,
            reason: isHashDup ? 'duplicate_hash' : isIntentDup ? 'duplicate_intent' : 'scope_collision',
          });
          continue;
        }
        if (pruned.length > 0) {
          writeStateAtomic(stateFile, { schemaVersion: 1, updatedAt: new Date(nowMs).toISOString(), tasks: alive });
        }
        if (isHashDup) {
          return {
            ok: false,
            code: 2,
            reason: 'duplicate_hash',
            conflict: existing,
            pruned,
            message: formatConflictHeader(existing, `雜湊重複 taskHash=${sig.taskHash}`),
          };
        }
        if (isIntentDup) {
          return {
            ok: false,
            code: 2,
            reason: 'duplicate_intent',
            conflict: existing,
            overlap: metrics,
            pruned,
            message: formatConflictHeader(
              existing,
              `關鍵字高度重疊 ${(metrics.overlap * 100).toFixed(0)}% / Jaccard ${(metrics.jaccard * 100).toFixed(0)}%`
            ),
          };
        }
        return {
          ok: false,
          code: 2,
          reason: 'scope_collision',
          conflict: existing,
          collisions,
          pruned,
          message:
            `偵測到重複任務正在執行中（同倉檔案範圍衝突：` +
            `${collisions.map((c) => `${c.requested} ∩ ${c.active}`).join('; ')}，` +
            `啟動時間：${existing.startedAt}，PID：${existing.pid}，` +
            `目標範圍：${(existing.scopes || ['*']).join(', ')}），已中止以避免浪費額度`,
        };
      }
      remaining.push(existing);
    }

    // 3. 允許登記（同倉路徑完全隔離、不同倉庫，或已帶 --preempt 緊急熱修搶佔）
    const entry = {
      taskId: taskId || `task-${sig.taskHash.slice(0, 8)}-${nowMs.toString(36)}`,
      repo: normRepo,
      owner,
      pid: Number(pid),
      scopes: normScopes,
      summary: String(task).trim().slice(0, 200),
      taskHash: sig.taskHash,
      keywords: sig.keywords,
      preempted: preempted.length > 0,
      startedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
    };
    remaining.push(entry);
    writeStateAtomic(stateFile, { schemaVersion: 1, updatedAt: new Date(nowMs).toISOString(), tasks: remaining });
    const preemptNote = preempted.length > 0
      ? `（緊急搶佔回收 ${preempted.length} 筆舊鎖：${preempted.map((p) => p.taskId).join(', ')}）`
      : '';
    return {
      ok: true,
      code: 0,
      task: entry,
      pruned,
      preempted,
      message: `已成功登記任務鎖 ${entry.taskId}（PID: ${entry.pid}，範圍: ${entry.scopes.join(', ')}）${preemptNote}`,
    };
  } finally {
    releaseMutex();
  }
}

/**
 * 釋放任務鎖（原子操作）
 */
export function releaseTask({
  stateFile = DEFAULT_STATE_FILE,
  taskId = null,
  pid = null,
  repo = null,
  task = null,
  ttlMs = DEFAULT_TTL_MS,
  now = () => Date.now(),
  pidChecker = isPidAlive,
} = {}) {
  const releaseMutex = acquireMutex(stateFile);
  try {
    const nowMs = now();
    const state = readStateRaw(stateFile);
    const { alive, pruned } = pruneStaleTasks(state.tasks, nowMs, ttlMs, pidChecker);
    const targetRepo = repo ? normalizeRepo(repo) : null;
    const targetHash = task ? computeTaskSignature(task).taskHash : null;
    const targetPid = pid !== null && pid !== undefined ? Number(pid) : null;

    const kept = [];
    const released = [];
    for (const entry of alive) {
      const matchId = taskId && entry.taskId === taskId;
      const matchPid = !taskId && targetPid !== null && Number(entry.pid) === targetPid;
      const matchTask = !taskId && targetPid === null && targetHash && entry.taskHash === targetHash && (!targetRepo || entry.repo === targetRepo);
      if (matchId || matchPid || matchTask) {
        released.push(entry);
      } else {
        kept.push(entry);
      }
    }

    if (released.length > 0 || pruned.length > 0 || fs.existsSync(stateFile)) {
      writeStateAtomic(stateFile, { schemaVersion: 1, updatedAt: new Date(nowMs).toISOString(), tasks: kept });
    }
    return {
      ok: true,
      code: 0,
      released,
      pruned,
      activeCount: kept.length,
      message: released.length > 0
        ? `已釋放 ${released.length} 筆任務鎖（剩餘活躍：${kept.length}）`
        : `未找到符合條件的活躍任務鎖（已回收殭屍鎖：${pruned.length}，剩餘活躍：${kept.length}）`,
    };
  } finally {
    releaseMutex();
  }
}

/**
 * 查詢目前活躍任務（同步回收殭屍鎖）
 */
export function getTaskStatus({
  stateFile = DEFAULT_STATE_FILE,
  ttlMs = DEFAULT_TTL_MS,
  now = () => Date.now(),
  pidChecker = isPidAlive,
} = {}) {
  const releaseMutex = acquireMutex(stateFile);
  try {
    const nowMs = now();
    const state = readStateRaw(stateFile);
    const { alive, pruned } = pruneStaleTasks(state.tasks, nowMs, ttlMs, pidChecker);
    if (pruned.length > 0) {
      writeStateAtomic(stateFile, { schemaVersion: 1, updatedAt: new Date(nowMs).toISOString(), tasks: alive });
    }
    return {
      ok: true,
      code: 0,
      stateFile,
      activeCount: alive.length,
      tasks: alive,
      pruned,
    };
  } finally {
    releaseMutex();
  }
}

function getArg(argv, flag) {
  const idx = argv.indexOf(flag);
  if (idx < 0 || idx + 1 >= argv.length) return undefined;
  return argv[idx + 1];
}

function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const stateFile = getArg(argv, '--state') ? path.resolve(getArg(argv, '--state')) : DEFAULT_STATE_FILE;
  const asJson = argv.includes('--json');

  if (cmd === 'claim') {
    const res = claimTask({
      stateFile,
      repo: getArg(argv, '--repo') || ROOT,
      task: getArg(argv, '--task') || getArg(argv, '--summary') || '',
      scopes: getArg(argv, '--scopes') || getArg(argv, '--scope') || '*',
      pid: getArg(argv, '--pid') ? Number(getArg(argv, '--pid')) : process.pid,
      taskId: getArg(argv, '--id') || null,
      owner: getArg(argv, '--owner') || 'agent',
      preempt: argv.includes('--preempt'),
    });
    if (asJson) console.log(JSON.stringify(res));
    else (res.ok ? console.log : console.error)(res.message);
    process.exit(res.code);
  }

  if (cmd === 'release') {
    const pidArg = getArg(argv, '--pid');
    const res = releaseTask({
      stateFile,
      taskId: getArg(argv, '--id') || null,
      pid: pidArg !== undefined ? Number(pidArg) : null,
      repo: getArg(argv, '--repo') || null,
      task: getArg(argv, '--task') || getArg(argv, '--summary') || null,
    });
    if (asJson) console.log(JSON.stringify(res));
    else console.log(res.message);
    process.exit(res.code);
  }

  if (cmd === 'status') {
    const res = getTaskStatus({ stateFile });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.activeCount === 0) {
      console.log(`目前無活躍任務鎖（已自動回收殭屍鎖：${res.pruned.length}）`);
    } else {
      console.log(`目前活躍任務鎖：${res.activeCount} 筆（已自動回收殭屍鎖：${res.pruned.length}）`);
      for (const t of res.tasks) {
        console.log(`- [${t.taskId}] PID=${t.pid} repo=${t.repo} scopes=${t.scopes.join(',')} started=${t.startedAt} task="${t.summary}"`);
      }
    }
    process.exit(0);
  }

  console.error('用法：node scripts/task-dedup-lock.mjs <claim|release|status> [--preempt] [--repo <path>] [--task <text>] [--scopes <a,b>] [--id <taskId>] [--pid <pid>] [--state <path>] [--json]');
  console.error('豁免：純只讀查詢（status/讀檔）與 .ai/release-hold.json 狀態切換免登記去重鎖。');
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
