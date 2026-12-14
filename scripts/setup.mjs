#!/usr/bin/env node
/**
 * 一鍵初始化本機工作區設定檔 (0 Token)
 * - 若 workspace-registry.json 不存在，從 workspace-registry.example.json 複製建立
 * - 若 .env 不存在，從 .env.example 複製建立
 * - 建立常用本機目錄（logs/、task-queue/）
 * - 既有檔案絕不覆蓋，可安心重複執行
 *
 * 用法：
 *   npm run setup
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();

const COPY_PAIRS = [
  { src: 'workspace-registry.example.json', dest: 'workspace-registry.json' },
  { src: '.env.example', dest: '.env' },
];

const ENSURE_DIRS = ['logs', 'task-queue'];

console.log(`=== Antigravity Starter Kit 初始化 (${ROOT}) ===\n`);

for (const { src, dest } of COPY_PAIRS) {
  const srcPath = path.join(ROOT, src);
  const destPath = path.join(ROOT, dest);

  if (!fs.existsSync(srcPath)) {
    console.log(`⚠️ 找不到範本檔 ${src}，已略過`);
    continue;
  }

  if (fs.existsSync(destPath)) {
    console.log(`⏭️  ${dest} 已存在，保留原檔不覆蓋`);
    continue;
  }

  fs.copyFileSync(srcPath, destPath);
  console.log(`✅ 已建立 ${dest}（來源：${src}）`);
}

for (const dir of ENSURE_DIRS) {
  const dirPath = path.join(ROOT, dir);
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
    console.log(`📁 已建立目錄 ${dir}/`);
  }
}

console.log('\n🎉 初始化完成！下一步：');
console.log('  1. 編輯 workspace-registry.json，填入你的專案目錄、Port 與正式環境網址');
console.log('  2. 編輯 .env，填入本機開發或測試所需的環境變數');
console.log('  3. 執行 npm run ops:status 與 npm run git:status 確認環境就緒');
