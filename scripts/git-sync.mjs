#!/usr/bin/env node
/**
 * 多專案 Git 狀態與可清理分支檢查 (0 Token)
 * 用法：node scripts/git-sync.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const REGISTRY_PATH = path.join(ROOT, 'workspace-registry.json');

function inspectRepo(label, dir) {
  if (!fs.existsSync(path.join(dir, '.git'))) return;
  try {
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: dir,
      encoding: 'utf8',
    }).trim();
    const status = execFileSync('git', ['status', '--short'], {
      cwd: dir,
      encoding: 'utf8',
    }).trim();
    const dirtyCount = status ? status.split('\n').length : 0;
    const mergedHotfix = execFileSync('git', ['branch', '--merged', 'HEAD'], {
      cwd: dir,
      encoding: 'utf8',
    })
      .split('\n')
      .map((b) => b.trim())
      .filter((b) => b.startsWith('hotfix/'));

    const badge = dirtyCount === 0 ? '🟢 clean' : `🟡 ${dirtyCount} 筆未提交`;
    console.log(`- ${label.padEnd(22)} [${branch}] ${badge}`);
    if (mergedHotfix.length > 0) {
      console.log(`    🧹 可清理已合併分支: ${mergedHotfix.join(', ')}`);
    }
  } catch (err) {
    console.log(`- ${label.padEnd(22)} ⚠️ 讀取失敗: ${err.message}`);
  }
}

console.log('=== 工作區與 Active 專案 Git 狀態 ===');
inspectRepo('workspace (root)', ROOT);

if (!fs.existsSync(REGISTRY_PATH)) {
  console.log('⚠️ 找不到 workspace-registry.json，請先執行 npm run setup');
  process.exit(0);
}

const registry = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
for (const p of (registry.projects || []).filter((x) => String(x.tier || '').startsWith('active-'))) {
  inspectRepo(p.name, path.resolve(ROOT, p.path || p.name));
}
