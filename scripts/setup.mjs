#!/usr/bin/env node
/**
 * Antigravity Starter Kit 一鍵初始化腳本
 * 功用：從範例檔生成本機設定檔（若已存在則略過，不覆蓋使用者既有設定）
 *
 * 用法：
 *   npm run setup
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();

const COPY_PAIRS = [
  { src: '.env.example', dest: '.env' },
  { src: 'workspace-registry.example.json', dest: 'workspace-registry.json' },
];

function main() {
  console.log('=== Antigravity Starter Kit 初始化 ===\n');

  for (const { src, dest } of COPY_PAIRS) {
    const srcPath = path.join(ROOT, src);
    const destPath = path.join(ROOT, dest);

    if (!fs.existsSync(srcPath)) {
      console.log(`⚠️  找不到範本檔 ${src}，已略過。`);
      continue;
    }

    if (fs.existsSync(destPath)) {
      console.log(`⏭️  ${dest} 已存在，保留原檔不覆蓋。`);
      continue;
    }

    let content = fs.readFileSync(srcPath, 'utf8');
    if (dest === 'workspace-registry.json') {
      content = content.replaceAll('<WORKSPACE_ROOT>', ROOT);
    }
    fs.writeFileSync(destPath, content, 'utf8');
    console.log(`✅ 已建立 ${dest}`);
  }

  const dirsToEnsure = ['logs', 'backups'];
  for (const dir of dirsToEnsure) {
    const full = path.join(ROOT, dir);
    if (!fs.existsSync(full)) {
      fs.mkdirSync(full, { recursive: true });
      console.log(`📁 已建立目錄 ${dir}/`);
    }
  }

  console.log('\n🎉 初始化完成！接下來請依序進行：');
  console.log('  1. 編輯 workspace-registry.json，填入你的專案目錄、Port 與正式網址');
  console.log('  2. 編輯 .env，填入需要的環境變數（.env 已加入 .gitignore，不會被提交）');
  console.log('  3. 執行 npm run ops:status 或 npm run audit:all 驗證工作區狀態');
}

main();
