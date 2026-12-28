#!/usr/bin/env node
/**
 * 現役專案 SQLite 自動線上安全備份腳本（通用脫敏版，0 Token）
 * - 依據 workspace-registry.json 僅掃描現役專案（active-*），自動跳過 archived 與 scratch
 * - 每次備份產出後執行 `sqlite3 "<file>" "PRAGMA integrity_check;"` 驗證完整性
 * - 每日備份（預設保留 7 天）＋ 週快照（預設保留 4 週）＋ 30 天滾動清理本機 backups/ 與 BACKUP_SYNC_DIR
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const DEFAULT_RETENTION_DAYS = 7;
export const DEFAULT_WEEKLY_RETENTION_WEEKS = 4;
export const DEFAULT_MAX_FILE_AGE_DAYS = 30;

const IGNORED_DIRS = new Set(['node_modules', '.next', '.git', 'dist', 'build', 'backups', 'coverage']);
const DB_EXTS = new Set(['.db', '.sqlite', '.sqlite3']);
const DATE_DIR_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function parsePositiveIntArg(flagName, fallback, argv = process.argv) {
  const prefix = `--${flagName}=`;
  const arg = argv.find((a) => a.startsWith(prefix));
  if (!arg) return fallback;
  const n = Number.parseInt(arg.slice(prefix.length), 10);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

export function getTodayDateString(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getIsoWeekString(now = new Date()) {
  const utc = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((utc.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export function findDbFiles(dir, depth = 0, maxDepth = 4, found = []) {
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
      if (DB_EXTS.has(path.extname(entry.name).toLowerCase())) {
        found.push(path.join(dir, entry.name));
      }
    }
  }
  return found;
}

export function verifySqliteIntegrity(dbFilePath, { execFileSyncImpl = execFileSync, timeoutMs = 30_000 } = {}) {
  if (!dbFilePath || !fs.existsSync(dbFilePath)) {
    return { ok: false, output: '', tables: [], queriedTable: null, rowCount: null, error: `備份檔不存在：${dbFilePath}` };
  }
  try {
    const raw = execFileSyncImpl('sqlite3', [dbFilePath, 'PRAGMA integrity_check;'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
    });
    const output = String(raw || '').trim();
    const lines = output.split(/\r?\n/).map((l) => l.trim().toLowerCase()).filter(Boolean);
    const integrityOk = lines.length === 1 && lines[0] === 'ok';
    if (!integrityOk) {
      return { ok: false, output, tables: [], queriedTable: null, rowCount: null, error: `PRAGMA integrity_check 未通過：${output || '(empty)'}` };
    }

    const tablesRaw = execFileSyncImpl(
      'sqlite3',
      [dbFilePath, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name;"],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs }
    );
    const tables = String(tablesRaw || '').split(/\r?\n/).map((t) => t.trim()).filter(Boolean);

    let queriedTable = null;
    let rowCount = null;
    if (tables.length > 0) {
      queriedTable = tables[0];
      const safeIdent = `"${queriedTable.replace(/"/g, '""')}"`;
      const countRaw = execFileSyncImpl('sqlite3', [dbFilePath, `SELECT COUNT(*) FROM ${safeIdent};`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: timeoutMs,
      });
      const parsedCount = Number.parseInt(String(countRaw || '').trim(), 10);
      if (!Number.isInteger(parsedCount) || parsedCount < 0) {
        return { ok: false, output, tables, queriedTable, rowCount: null, error: `查詢驗證失敗：${queriedTable}` };
      }
      rowCount = parsedCount;
    }

    return { ok: true, output, tables, queriedTable, rowCount };
  } catch (err) {
    return { ok: false, output: '', tables: [], queriedTable: null, rowCount: null, error: `sqlite3 完整性／查詢驗證執行失敗：${err?.message || String(err)}` };
  }
}

export function cleanupOldBackups(retentionDays, { backupsRoot, nowMs = Date.now(), logger = console } = {}) {
  if (!backupsRoot || !fs.existsSync(backupsRoot)) return 0;
  const cutoffMs = nowMs - retentionDays * 24 * 60 * 60 * 1000;
  let removed = 0;
  for (const entry of fs.readdirSync(backupsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !DATE_DIR_PATTERN.test(entry.name)) continue;
    const dirDateMs = Date.parse(`${entry.name}T00:00:00Z`);
    if (Number.isFinite(dirDateMs) && dirDateMs < cutoffMs) {
      fs.rmSync(path.join(backupsRoot, entry.name), { recursive: true, force: true });
      logger.log(`  🧹 已清理過期每日備份目錄: backups/${entry.name}`);
      removed += 1;
    }
  }
  return removed;
}

export function cleanupExpiredBackupFiles(
  targetDir,
  { maxAgeDays = DEFAULT_MAX_FILE_AGE_DAYS, nowMs = Date.now(), label = 'backups', logger = console } = {}
) {
  if (!targetDir || !fs.existsSync(targetDir)) return { removedFiles: [], removedDirs: [] };
  const cutoffMs = nowMs - maxAgeDays * 24 * 60 * 60 * 1000;
  const removedFiles = [];
  const removedDirs = [];

  const walk = (currentDir, isRoot) => {
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, false);
        try {
          if (fs.readdirSync(fullPath).length === 0) {
            fs.rmdirSync(fullPath);
            removedDirs.push(fullPath);
          }
        } catch {
          // ignore
        }
      } else if (entry.isFile() && DB_EXTS.has(path.extname(entry.name).toLowerCase())) {
        try {
          const stat = fs.statSync(fullPath);
          const parentName = path.basename(currentDir);
          const parentDateMs = DATE_DIR_PATTERN.test(parentName) ? Date.parse(`${parentName}T00:00:00Z`) : Number.NaN;
          if (stat.mtimeMs < cutoffMs || (Number.isFinite(parentDateMs) && parentDateMs < cutoffMs)) {
            fs.unlinkSync(fullPath);
            removedFiles.push(fullPath);
            logger.log(`  🧹 已清理超過 ${maxAgeDays} 天之過期備份 (${label}): ${path.relative(targetDir, fullPath)}`);
          }
        } catch {
          // ignore
        }
      }
    }
    if (!isRoot) {
      try {
        if (fs.readdirSync(currentDir).length === 0) {
          fs.rmdirSync(currentDir);
          removedDirs.push(currentDir);
        }
      } catch {
        // ignore
      }
    }
  };

  walk(targetDir, true);
  return { removedFiles, removedDirs };
}

function readAllowedKeysFromDotenv(allowedKeys, rootDir) {
  const result = {};
  const envPath = path.join(rootDir, '.env');
  if (!fs.existsSync(envPath)) return result;
  const allowedSet = new Set(allowedKeys);
  try {
    for (const rawLine of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eqIndex = line.indexOf('=');
      if (eqIndex <= 0) continue;
      const key = line.slice(0, eqIndex).trim().replace(/^export\s+/, '');
      if (!allowedSet.has(key)) continue;
      let value = line.slice(eqIndex + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
      result[key] = value.trim();
    }
  } catch {
    // ignore
  }
  return result;
}

export function runBackup(options = {}) {
  const rootDir = path.resolve(options.rootDir || process.cwd());
  const registryPath = options.registryPath || path.join(rootDir, 'workspace-registry.json');
  const backupsRoot = options.backupsRoot || path.join(rootDir, 'backups');
  const weeklyBackupsRoot = path.join(backupsRoot, 'weekly');
  const now = options.now instanceof Date ? options.now : new Date();
  const retentionDays = Number(options.retentionDays || DEFAULT_RETENTION_DAYS);
  const weeklyRetentionWeeks = Number(options.weeklyRetentionWeeks || DEFAULT_WEEKLY_RETENTION_WEEKS);
  const maxAgeDays = Number(options.maxAgeDays || DEFAULT_MAX_FILE_AGE_DAYS);
  const logger = options.logger || console;
  const env = options.env || process.env;

  if (!fs.existsSync(registryPath)) {
    logger.log('ℹ️  尚未建立 workspace-registry.json，已略過 SQLite 備份。');
    return { ok: true, skipped: true, backedUpCount: 0, failedCount: 0 };
  }

  const today = getTodayDateString(now);
  const destDir = path.join(backupsRoot, today);
  fs.mkdirSync(destDir, { recursive: true });

  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  const activeProjects = (registry.projects || []).filter((p) => String(p.tier || '').startsWith('active-'));

  let backedUpCount = 0;
  let failedCount = 0;
  const backedUpFiles = [];

  for (const proj of activeProjects) {
    const projDir = path.join(rootDir, proj.name);
    for (const srcPath of findDbFiles(projDir)) {
      const fileName = `${proj.name}__${path.relative(projDir, srcPath).replace(/[\\/]/g, '__')}`;
      const destPath = path.join(destDir, fileName);
      const escapedDest = destPath.replace(/'/g, "''");
      try {
        execFileSync('sqlite3', [srcPath, `.backup '${escapedDest}'`], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });
        const integrity = verifySqliteIntegrity(destPath);
        if (!integrity.ok) {
          try {
            fs.unlinkSync(destPath);
          } catch {
            // ignore
          }
          logger.error(`  ❌ 備份完整性驗證失敗 (${fileName}): ${integrity.error}`);
          failedCount += 1;
          continue;
        }
        backedUpCount += 1;
        backedUpFiles.push(fileName);
      } catch (err) {
        logger.error(`  ❌ 備份失敗 ${srcPath}: ${err.message}`);
        failedCount += 1;
      }
    }
  }

  const weekKey = getIsoWeekString(now);
  const weeklyDir = path.join(weeklyBackupsRoot, weekKey);
  if (backedUpFiles.length > 0 && (now.getDay() === 0 || !fs.existsSync(weeklyDir))) {
    fs.mkdirSync(weeklyDir, { recursive: true });
    for (const f of backedUpFiles) fs.copyFileSync(path.join(destDir, f), path.join(weeklyDir, f));
  }
  if (fs.existsSync(weeklyBackupsRoot)) {
    const weekDirs = fs
      .readdirSync(weeklyBackupsRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^\d{4}-W\d{2}$/.test(e.name))
      .map((e) => e.name)
      .sort()
      .reverse();
    for (const stale of weekDirs.slice(weeklyRetentionWeeks)) {
      fs.rmSync(path.join(weeklyBackupsRoot, stale), { recursive: true, force: true });
    }
  }

  cleanupOldBackups(retentionDays, { backupsRoot, nowMs: now.getTime(), logger });
  const cleanedLocal = cleanupExpiredBackupFiles(backupsRoot, { maxAgeDays, nowMs: now.getTime(), label: 'local', logger });

  const fallbackEnv = readAllowedKeysFromDotenv(['BACKUP_SYNC_DIR'], rootDir);
  const syncDir = (env.BACKUP_SYNC_DIR || fallbackEnv.BACKUP_SYNC_DIR || '').trim();
  let syncDirCleanedCount = 0;
  if (syncDir) {
    try {
      const targetRoot = path.resolve(syncDir);
      const targetDaily = path.join(targetRoot, today);
      fs.mkdirSync(targetDaily, { recursive: true });
      execFileSync('rsync', ['-a', `${destDir}${path.sep}`, `${targetDaily}${path.sep}`], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 });
      syncDirCleanedCount = cleanupExpiredBackupFiles(targetRoot, { maxAgeDays, nowMs: now.getTime(), label: 'BACKUP_SYNC_DIR', logger }).removedFiles.length;
    } catch (err) {
      logger.error(`  ⚠️  BACKUP_SYNC_DIR 同步失敗：${err?.message || err}`);
    }
  }

  return {
    ok: failedCount === 0,
    backedUpCount,
    failedCount,
    cleanedLocalExpiredCount: cleanedLocal.removedFiles.length,
    cleanedSyncDirExpiredCount: syncDirCleanedCount,
  };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  const res = runBackup({
    retentionDays: parsePositiveIntArg('retention-days', DEFAULT_RETENTION_DAYS),
    weeklyRetentionWeeks: parsePositiveIntArg('weekly-retention-weeks', DEFAULT_WEEKLY_RETENTION_WEEKS),
    maxAgeDays: parsePositiveIntArg('max-age-days', DEFAULT_MAX_FILE_AGE_DAYS),
  });
  if (!res.ok) process.exit(1);
}
