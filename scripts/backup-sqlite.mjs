#!/usr/bin/env node
/**
 * 現役專案 SQLite 自動線上安全備份腳本 (0 Token)
 * - 依據 workspace-registry.json 僅掃描現役專案（active-*），自動跳過 archived 與 scratch
 * - 使用 `sqlite3 <src> ".backup '<dest>'"` 確保 WAL 模式下備份資料一致不損毀
 * - 備份存放於 backups/<YYYY-MM-DD>/<project>__<dbName>
 * - 自動清理超過 7 天的舊備份資料夾
 *
 * 用法：
 *   npm run backup:db
 *   node scripts/backup-sqlite.mjs --retention-days=7
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const REGISTRY_PATH = path.join(ROOT, 'workspace-registry.json');
const BACKUPS_ROOT = path.join(ROOT, 'backups');
const IGNORED_DIRS = new Set(['node_modules', '.next', '.git', 'dist', 'build', 'backups', 'coverage']);
const DB_EXTS = new Set(['.db', '.sqlite', '.sqlite3']);

function parseRetentionDays() {
  const arg = process.argv.find((a) => a.startsWith('--retention-days='));
  if (!arg) return 7;
  const n = Number.parseInt(arg.slice('--retention-days='.length), 10);
  return Number.isInteger(n) && n >= 1 ? n : 7;
}

function getTodayDateString() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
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
      console.log(`  🧹 已清理過期備份目錄: backups/${entry.name}`);
      removed += 1;
    }
  }
  return removed;
}

function main() {
  if (!fs.existsSync(REGISTRY_PATH)) {
    console.error(`❌ 找不到 ${REGISTRY_PATH}`);
    process.exit(1);
  }

  const retentionDays = parseRetentionDays();
  const today = getTodayDateString();
  const destDir = path.join(BACKUPS_ROOT, today);
  fs.mkdirSync(destDir, { recursive: true });

  const registry = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
  const activeProjects = (registry.projects || []).filter((p) =>
    String(p.tier || '').startsWith('active-')
  );

  console.log(`=== SQLite 現役專案安全備份 (${today}, 保留 ${retentionDays} 天) ===`);
  let backedUpCount = 0;
  let failedCount = 0;

  for (const proj of activeProjects) {
    const projDir = path.join(ROOT, proj.name);
    const dbFiles = findDbFiles(projDir);
    for (const srcPath of dbFiles) {
      const relLabel = path.relative(projDir, srcPath).replace(/[\\/]/g, '__');
      const destPath = path.join(destDir, `${proj.name}__${relLabel}`);
      const escapedDest = destPath.replace(/'/g, "''");
      try {
        execFileSync('sqlite3', [srcPath, `.backup '${escapedDest}'`], {
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 30000,
        });
        const sizeKb = (fs.statSync(destPath).size / 1024).toFixed(1);
        console.log(`  ✅ ${proj.name}/${path.relative(projDir, srcPath)} -> backups/${today}/${path.basename(destPath)} (${sizeKb} KB)`);
        backedUpCount += 1;
      } catch (err) {
        console.error(`  ❌ 備份失敗 ${srcPath}: ${err.message}`);
        failedCount += 1;
      }
    }
  }

  const cleaned = cleanupOldBackups(retentionDays);
  console.log(`\n📦 備份完成：成功 ${backedUpCount} 筆、失敗 ${failedCount} 筆、清理過期目錄 ${cleaned} 個。`);
  if (failedCount > 0) process.exit(1);
}

main();
