#!/usr/bin/env node
/**
 * 啟用版本受控 Git Hooks（.githooks/）
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const HOOKS_DIR = path.join(ROOT, '.githooks');
for (const name of fs.readdirSync(HOOKS_DIR)) {
  const full = path.join(HOOKS_DIR, name);
  if (fs.statSync(full).isFile()) fs.chmodSync(full, 0o755);
}
execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: ROOT, stdio: 'inherit' });
console.log('✅ 已啟用 .githooks（pre-commit + commit-msg 不變量守衛就緒）');
