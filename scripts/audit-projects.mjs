#!/usr/bin/env node
/**
 * 跨專案環境與型別自動巡檢腳本 (0 Token)
 * 掃描 workspace-registry.json 中所有 active-* 專案：
 *   1. .env.example vs .env 缺失 Key 比對（僅比對 Key，不讀取/印出任何 Value）
 *   2. npx tsc --noEmit 型別檢查（失敗時僅擷取前 5 行關鍵錯誤）
 *   3. git status --short 未提交變更數
 *
 * 用法：
 *   node scripts/audit-projects.mjs              # 巡檢所有 active 專案
 *   node scripts/audit-projects.mjs <project>    # 僅巡檢單一專案
 *   node scripts/audit-projects.mjs --local-tsc  # 批次對所有 localReadyOnly: true 專案執行 npx tsc --noEmit
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const REGISTRY_PATH = path.join(ROOT, 'workspace-registry.json');

function parseEnvKeys(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const keys = new Set();
  const lines = fs.readFileSync(filePath, 'utf8').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx > 0) {
      keys.add(trimmed.slice(0, eqIdx).trim());
    }
  }
  return keys;
}

function checkTsc(projDir) {
  if (!fs.existsSync(path.join(projDir, 'tsconfig.json'))) {
    return { status: 'skip', detail: '無 tsconfig.json' };
  }
  try {
    execFileSync('npx', ['tsc', '--noEmit'], {
      cwd: projDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60000,
    });
    return { status: 'ok', detail: '0 errors' };
  } catch (err) {
    const output = (err.stdout || '') + '\n' + (err.stderr || '');
    const lines = output
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 5);
    return { status: 'fail', detail: lines };
  }
}

function checkGitDirty(projDir) {
  if (!fs.existsSync(path.join(projDir, '.git'))) return '非獨立 Git 庫';
  try {
    const out = execFileSync('git', ['status', '--short'], {
      cwd: projDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!out) return 'clean';
    const count = out.split('\n').length;
    return `${count} 個未提交檔案`;
  } catch {
    return 'git 檢查失敗';
  }
}

function runLocalTscAudit(registry) {
  const localProjects = (registry.projects || []).filter((p) => p.localReadyOnly === true);
  if (localProjects.length === 0) {
    console.error('❌ workspace-registry.json 中找不到任何 localReadyOnly: true 專案');
    process.exit(1);
  }

  console.log(
    `=== localReadyOnly 專案定期 TypeScript 型別巡檢 (${new Date().toISOString().slice(0, 16)}) ===\n`
  );

  let passed = 0;
  let failed = 0;

  for (const p of localProjects) {
    const projDir = path.resolve(ROOT, p.path || p.name);
    if (!fs.existsSync(projDir)) {
      console.log(`❌ ${p.name} (${p.tier}): 目錄不存在`);
      failed += 1;
      continue;
    }

    const tsc = checkTsc(projDir);
    if (tsc.status === 'ok') {
      passed += 1;
      console.log(`✅ ${p.name} (${p.tier}) — tsc --noEmit: 0 errors`);
    } else if (tsc.status === 'skip') {
      failed += 1;
      console.log(`❌ ${p.name} (${p.tier}) — ${tsc.detail}`);
    } else {
      failed += 1;
      console.log(`❌ ${p.name} (${p.tier}) — tsc --noEmit 失敗:`);
      for (const line of tsc.detail) {
        console.log(`    ${line}`);
      }
    }
  }

  console.log(`\n摘要：通過 ${passed}/${localProjects.length} | 失敗 ${failed}/${localProjects.length}`);
  if (failed > 0) {
    process.exit(1);
  }
  console.log(`✅ localReadyOnly 型別巡檢全數通過 (${passed}/${localProjects.length} PASS)`);
}

function main() {
  if (!fs.existsSync(REGISTRY_PATH)) {
    console.error(`❌ 找不到 ${REGISTRY_PATH}，請先執行 npm run setup 生成本機設定檔。`);
    process.exit(1);
  }

  const args = process.argv.slice(2);
  const isLocalTsc = args.includes('--local-tsc');
  const targetName = args.find((a) => !a.startsWith('-'));
  const registry = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));

  if (isLocalTsc) {
    runLocalTscAudit(registry);
    return;
  }

  const projects = (registry.projects || []).filter(
    (p) => p.tier?.startsWith('active-') && (!targetName || p.name === targetName)
  );

  if (projects.length === 0) {
    console.error(`❌ 找不到符合的 active 專案${targetName ? `: ${targetName}` : ''}`);
    process.exit(1);
  }

  console.log(`=== 跨專案環境與型別巡檢報告 (${new Date().toISOString().slice(0, 16)}) ===\n`);
  let hasFailure = false;

  for (const p of projects) {
    const projDir = path.resolve(ROOT, p.path || p.name);
    if (!fs.existsSync(projDir)) {
      console.log(`⚪ ${p.name}: 目錄尚未建立 (${path.relative(ROOT, projDir)})`);
      continue;
    }

    const exampleKeys = parseEnvKeys(path.join(projDir, '.env.example'));
    const envKeys = parseEnvKeys(path.join(projDir, '.env'));
    let envMsg = '無 .env.example';
    if (exampleKeys) {
      if (!envKeys) {
        envMsg = `⚠️ 缺少 .env (需 ${exampleKeys.size} 個變數)`;
      } else {
        const missing = [...exampleKeys].filter((k) => !envKeys.has(k));
        envMsg = missing.length === 0 ? 'OK' : `⚠️ 缺少: ${missing.join(', ')}`;
      }
    }

    const tsc = checkTsc(projDir);
    const gitState = checkGitDirty(projDir);
    const tscBadge = tsc.status === 'ok' ? '✅' : tsc.status === 'skip' ? '⚪' : '❌';

    console.log(`[${p.name}] (${p.tier})`);
    console.log(`  - TypeScript: ${tscBadge} ${tsc.status === 'fail' ? '失敗' : tsc.detail}`);
    if (tsc.status === 'fail') {
      hasFailure = true;
      for (const line of tsc.detail) {
        console.log(`      ${line}`);
      }
    }
    console.log(`  - Env 檢查  : ${envMsg}`);
    console.log(`  - Git 狀態  : ${gitState}\n`);
  }

  if (hasFailure) {
    console.log('💡 提示：可將上方 ❌ 區塊直接貼給 AI 修復，無需讓 AI 全庫搜尋。');
    process.exit(1);
  }
  console.log('✅ 所有受檢專案 TypeScript 皆通過！');
}

main();
