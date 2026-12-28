#!/usr/bin/env node
/**
 * 現役專案 SQLite 自動線上安全備份腳本 (0 Token)
 * - 依據 workspace-registry.json 僅掃描現役專案（active-*），自動跳過 archived 與 scratch
 * - 使用 `sqlite3 <src> ".backup '<dest>'"` 確保 WAL 模式下備份資料一致不損毀
 * - 每日備份存放於 backups/<YYYY-MM-DD>/<project>__<dbName>（預設保留 7 天）
 * - 週日／每週首份快照獨立保留至 backups/weekly/<YYYY-Www>/（預設保留近 4 週）
 * - 選配異地同步：
 *     - BACKUP_SYNC_DIR：本機掛載雲端硬碟（如 iCloud Drive / NAS），以 `rsync -a` 同步
 *     - BACKUP_SYNC_GCS_BUCKET：私有 GCS Bucket，以 `gcloud storage cp -r` 同步
 *   未設定時輸出提示並正常結束（exit 0）；同步失敗時明確記錄錯誤但不中斷本機備份。
 *
 * 用法：
 *   npm run backup:db
 *   node scripts/backup-sqlite.mjs --retention-days=7 --weekly-retention-weeks=4
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const REGISTRY_PATH = path.join(ROOT, 'workspace-registry.json');
const BACKUPS_ROOT = path.join(ROOT, 'backups');
const WEEKLY_BACKUPS_ROOT = path.join(BACKUPS_ROOT, 'weekly');
const IGNORED_DIRS = new Set(['node_modules', '.next', '.git', 'dist', 'build', 'backups', 'coverage']);
const DB_EXTS = new Set(['.db', '.sqlite', '.sqlite3']);

function parsePositiveIntArg(flagName, fallback) {
  const prefix = `--${flagName}=`;
  const arg = process.argv.find((a) => a.startsWith(prefix));
  if (!arg) return fallback;
  const n = Number.parseInt(arg.slice(prefix.length), 10);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

function getTodayDateString(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * 計算 ISO-8601 週次字串（格式：YYYY-Www，例如 2026-W52）
 */
function getIsoWeekString(now = new Date()) {
  const utc = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
  const dayNum = utc.getUTCDay() || 7; // 週一=1 .. 週日=7
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((utc.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function findDbFiles(dir, depth = 0, maxDepth = 4, found = []) {
  if (depth > maxDepth || !fs.existsSync(dir)) return found;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return found;
  }

  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      findDbFiles(path.join(dir, entry.name), depth + 1, maxDepth, found);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (DB_EXTS.has(ext)) {
        found.push(path.join(dir, entry.name));
      }
    }
  }
  return found;
}

function cleanupOldBackups(retentionDays) {
  if (!fs.existsSync(BACKUPS_ROOT)) return 0;
  const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  const datePattern = /^\d{4}-\d{2}-\d{2}$/;
  let removed = 0;

  for (const entry of fs.readdirSync(BACKUPS_ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory() || !datePattern.test(entry.name)) continue;
    const dirDateMs = Date.parse(`${entry.name}T00:00:00Z`);
    if (Number.isFinite(dirDateMs) && dirDateMs < cutoffMs) {
      fs.rmSync(path.join(BACKUPS_ROOT, entry.name), { recursive: true, force: true });
      console.log(`  🧹 已清理過期每日備份目錄: backups/${entry.name}`);
      removed += 1;
    }
  }
  return removed;
}

function syncWeeklySnapshot(now, dailyDir, backedUpFiles, weeklyRetentionWeeks) {
  const weekKey = getIsoWeekString(now);
  const weeklyDir = path.join(WEEKLY_BACKUPS_ROOT, weekKey);
  const isSunday = now.getDay() === 0;
  const isFirstOfWeek = !fs.existsSync(weeklyDir);
  let snapshotUpdated = false;

  if (backedUpFiles.length > 0 && (isSunday || isFirstOfWeek)) {
    fs.mkdirSync(weeklyDir, { recursive: true });
    for (const fileName of backedUpFiles) {
      fs.copyFileSync(path.join(dailyDir, fileName), path.join(weeklyDir, fileName));
    }
    const reason = isSunday ? '週日定期快照' : '本週首份快照';
    console.log(
      `  🗓️  已保留週快照 (${reason}): backups/weekly/${weekKey}/ (${backedUpFiles.length} 筆)`
    );
    snapshotUpdated = true;
  }

  let removedWeekly = 0;
  if (fs.existsSync(WEEKLY_BACKUPS_ROOT)) {
    const weekPattern = /^\d{4}-W\d{2}$/;
    const weekDirs = fs
      .readdirSync(WEEKLY_BACKUPS_ROOT, { withFileTypes: true })
      .filter((e) => e.isDirectory() && weekPattern.test(e.name))
      .map((e) => e.name)
      .sort()
      .reverse();

    for (const staleWeek of weekDirs.slice(weeklyRetentionWeeks)) {
      fs.rmSync(path.join(WEEKLY_BACKUPS_ROOT, staleWeek), { recursive: true, force: true });
      console.log(`  🧹 已清理過期週快照目錄: backups/weekly/${staleWeek}`);
      removedWeekly += 1;
    }
  }

  return { weekKey, weeklyDir, snapshotUpdated, removedWeekly };
}

/**
 * 僅從根目錄 .env 白名單解析指定的異地同步鍵值（支援單／雙引號去殼），
 * 絕不讀取、留存或輸出其他任何密鑰變數。
 */
function readAllowedKeysFromDotenv(allowedKeys) {
  const result = {};
  const envPath = path.join(ROOT, '.env');
  if (!fs.existsSync(envPath)) return result;

  const allowedSet = new Set(allowedKeys);
  let content = '';
  try {
    content = fs.readFileSync(envPath, 'utf8');
  } catch {
    return result;
  }

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;

    const key = line.slice(0, eqIndex).trim().replace(/^export\s+/, '');
    if (!allowedSet.has(key)) continue;

    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value.trim();
  }

  return result;
}

function runOptionalOffsiteSync(dailyDir, today, weeklyInfo) {
  let syncDir = (process.env.BACKUP_SYNC_DIR || '').trim();
  let gcsBucket = (process.env.BACKUP_SYNC_GCS_BUCKET || '').trim();

  if (!syncDir || !gcsBucket) {
    const fallbackEnv = readAllowedKeysFromDotenv(['BACKUP_SYNC_DIR', 'BACKUP_SYNC_GCS_BUCKET']);
    if (!syncDir && fallbackEnv.BACKUP_SYNC_DIR) syncDir = fallbackEnv.BACKUP_SYNC_DIR;
    if (!gcsBucket && fallbackEnv.BACKUP_SYNC_GCS_BUCKET) {
      gcsBucket = fallbackEnv.BACKUP_SYNC_GCS_BUCKET;
    }
  }

  if (!syncDir && !gcsBucket) {
    console.log(
      '  ℹ️  未設定異地同步環境變數（BACKUP_SYNC_DIR / BACKUP_SYNC_GCS_BUCKET），已略過異地同步。'
    );
    return;
  }

  if (syncDir) {
    try {
      const targetRoot = path.resolve(syncDir);
      const targetDaily = path.join(targetRoot, today);
      fs.mkdirSync(targetDaily, { recursive: true });
      execFileSync('rsync', ['-a', `${dailyDir}${path.sep}`, `${targetDaily}${path.sep}`], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 120000,
      });
      console.log(`  ☁️  已透過 rsync 同步每日備份至: ${targetDaily}`);

      if (weeklyInfo.snapshotUpdated && fs.existsSync(weeklyInfo.weeklyDir)) {
        const targetWeekly = path.join(targetRoot, 'weekly', weeklyInfo.weekKey);
        fs.mkdirSync(targetWeekly, { recursive: true });
        execFileSync(
          'rsync',
          ['-a', `${weeklyInfo.weeklyDir}${path.sep}`, `${targetWeekly}${path.sep}`],
          {
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 120000,
          }
        );
        console.log(`  ☁️  已透過 rsync 同步週快照至: ${targetWeekly}`);
      }
    } catch (err) {
      console.error(
        `  ⚠️  BACKUP_SYNC_DIR 異地同步失敗（不影響本機備份）: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  if (gcsBucket) {
    try {
      const normalizedBase = gcsBucket.startsWith('gs://')
        ? gcsBucket.replace(/\/+$/, '')
        : `gs://${gcsBucket.replace(/\/+$/, '')}`;
      const gcsDailyDest = `${normalizedBase}/daily/`;
      execFileSync('gcloud', ['storage', 'cp', '-r', dailyDir, gcsDailyDest], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 180000,
      });
      console.log(`  ☁️  已透過 gcloud storage 同步每日備份至: ${gcsDailyDest}${today}`);

      if (weeklyInfo.snapshotUpdated && fs.existsSync(weeklyInfo.weeklyDir)) {
        const gcsWeeklyDest = `${normalizedBase}/weekly/`;
        execFileSync('gcloud', ['storage', 'cp', '-r', weeklyInfo.weeklyDir, gcsWeeklyDest], {
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 180000,
        });
        console.log(
          `  ☁️  已透過 gcloud storage 同步週快照至: ${gcsWeeklyDest}${weeklyInfo.weekKey}`
        );
      }
    } catch (err) {
      console.error(
        `  ⚠️  BACKUP_SYNC_GCS_BUCKET 異地同步失敗（不影響本機備份）: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
}

function main() {
  if (!fs.existsSync(REGISTRY_PATH)) {
    console.log(
      'ℹ️  尚未建立 workspace-registry.json（請先執行 npm run setup 並登記專案），已略過 SQLite 備份。'
    );
    return;
  }

  const now = new Date();
  const retentionDays = parsePositiveIntArg('retention-days', 7);
  const weeklyRetentionWeeks = parsePositiveIntArg('weekly-retention-weeks', 4);
  const today = getTodayDateString(now);
  const destDir = path.join(BACKUPS_ROOT, today);
  fs.mkdirSync(destDir, { recursive: true });

  const registry = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
  const activeProjects = (registry.projects || []).filter((p) =>
    String(p.tier || '').startsWith('active-')
  );

  console.log(
    `=== SQLite 現役專案安全備份 (${today}, 每日保留 ${retentionDays} 天 / 週快照保留 ${weeklyRetentionWeeks} 週) ===`
  );
  let backedUpCount = 0;
  let failedCount = 0;
  const backedUpFiles = [];

  for (const proj of activeProjects) {
    const projDir = path.join(ROOT, proj.name);
    const dbFiles = findDbFiles(projDir);
    for (const srcPath of dbFiles) {
      const relLabel = path.relative(projDir, srcPath).replace(/[\\/]/g, '__');
      const fileName = `${proj.name}__${relLabel}`;
      const destPath = path.join(destDir, fileName);
      const escapedDest = destPath.replace(/'/g, "''");
      try {
        execFileSync('sqlite3', [srcPath, `.backup '${escapedDest}'`], {
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 30000,
        });
        const sizeKb = (fs.statSync(destPath).size / 1024).toFixed(1);
        console.log(
          `  ✅ ${proj.name}/${path.relative(projDir, srcPath)} -> backups/${today}/${fileName} (${sizeKb} KB)`
        );
        backedUpCount += 1;
        backedUpFiles.push(fileName);
      } catch (err) {
        console.error(`  ❌ 備份失敗 ${srcPath}: ${err.message}`);
        failedCount += 1;
      }
    }
  }

  const weeklyInfo = syncWeeklySnapshot(now, destDir, backedUpFiles, weeklyRetentionWeeks);
  const cleanedDaily = cleanupOldBackups(retentionDays);
  runOptionalOffsiteSync(destDir, today, weeklyInfo);

  console.log(
    `\n📦 備份完成：成功 ${backedUpCount} 筆、失敗 ${failedCount} 筆、清理過期每日目錄 ${cleanedDaily} 個、清理過期週快照 ${weeklyInfo.removedWeekly} 個。`
  );
  if (failedCount > 0) process.exit(1);
}

main();
