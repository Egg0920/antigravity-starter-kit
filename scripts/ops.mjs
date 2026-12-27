#!/usr/bin/env node
/**
 * 統一維運總控 CLI (0 Token)
 * 整合：本機常駐服務狀態、本機 Port 佔用、incident-queue 精簡檢視、暫存清理
 *
 * 用法：
 *   node scripts/ops.mjs status          # 查看本機服務與 Port 狀態
 *   node scripts/ops.mjs info <project>  # 僅輸出指定單一專案的註冊資訊（省 Token）
 *   node scripts/ops.mjs incidents       # 檢視精簡版異常佇列
 *   node scripts/ops.mjs clean           # 清理暫存檔（加 --ports 可釋放開發 Port）
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const REGISTRY_PATH = path.join(ROOT, 'workspace-registry.json');
const INCIDENT_QUEUE_PATH = path.join(ROOT, 'logs', 'incident-queue.jsonl');

function loadRegistry() {
  if (!fs.existsSync(REGISTRY_PATH)) {
    console.error(`❌ 找不到 ${REGISTRY_PATH}，請先執行 npm run setup 生成本機設定檔。`);
    process.exit(1);
  }
  return JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
}

function cmdStatus() {
  const registry = loadRegistry();
  const registeredLabels = new Set();
  for (const p of registry.projects || []) {
    if (p.launchdLabel) registeredLabels.add(p.launchdLabel);
    if (Array.isArray(p.launchdLabels)) {
      for (const lbl of p.launchdLabels) registeredLabels.add(lbl);
    }
  }
  const prefix = registry.launchdPrefix || '';

  if (process.platform === 'darwin') {
    console.log('=== 1. 本機 LaunchAgent 服務狀態 ===');
    try {
      const out = execFileSync('launchctl', ['list'], { encoding: 'utf8' });
      const lines = out.split('\n').filter((line) => {
        const cols = line.trim().split(/\s+/);
        const label = cols[2] || '';
        if (!label) return false;
        if (registeredLabels.has(label)) return true;
        if (prefix && label.startsWith(prefix)) return true;
        return false;
      });
      if (lines.length === 0) {
        console.log('  (未偵測到註冊的 LaunchAgent 常駐服務)');
      } else {
        for (const line of lines) {
          const [pid, status, label] = line.trim().split(/\s+/);
          const state = pid === '-' ? `未運行 (exit=${status})` : `運行中 (PID=${pid})`;
          console.log(`  - ${label.padEnd(36)} ${state}`);
        }
      }
    } catch (err) {
      console.log(`  ⚠️ 無法讀取 launchctl: ${err.message}`);
    }
  }

  console.log('\n=== 2. 註冊專案本機 Port 佔用狀態 ===');
  const portProjects = (registry.projects || []).filter((p) => p.port && p.tier !== 'archived');
  if (portProjects.length === 0) {
    console.log('  (workspace-registry.json 尚未設定帶 Port 的專案)');
    return;
  }

  for (const p of portProjects) {
    let listening = false;
    let pidInfo = '';
    try {
      const out = execFileSync('lsof', ['-iTCP:' + p.port, '-sTCP:LISTEN', '-n', '-P'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const rows = out.trim().split('\n').slice(1);
      if (rows.length > 0) {
        listening = true;
        const cols = rows[0].trim().split(/\s+/);
        pidInfo = `${cols[0]} (PID=${cols[1]})`;
      }
    } catch {
      listening = false;
    }
    const badge = listening ? `🟢 LISTEN ${pidInfo}` : '⚪ 空閒';
    console.log(`  - :${String(p.port).padEnd(5)} ${p.name.padEnd(24)} ${badge}`);
  }
}

function cmdIncidents(args) {
  if (!fs.existsSync(INCIDENT_QUEUE_PATH)) {
    console.log('✅ 目前沒有異常佇列檔案 (logs/incident-queue.jsonl)');
    return;
  }
  const raw = fs.readFileSync(INCIDENT_QUEUE_PATH, 'utf8').trim();
  if (!raw) {
    console.log('✅ 異常佇列為空');
    return;
  }

  const lines = raw.split('\n').filter(Boolean);
  const items = [];
  for (const line of lines) {
    try {
      items.push(JSON.parse(line));
    } catch {
      // 忽略損壞行
    }
  }

  if (args.includes('--clear-resolved')) {
    const kept = items.filter((i) => i.status !== 'resolved' && i.status !== 'fixed');
    const removed = items.length - kept.length;
    const tmpPath = INCIDENT_QUEUE_PATH + '.tmp';
    fs.writeFileSync(tmpPath, kept.map((i) => JSON.stringify(i)).join('\n') + (kept.length ? '\n' : ''));
    fs.renameSync(tmpPath, INCIDENT_QUEUE_PATH);
    console.log(`🧹 已清理 ${removed} 筆已解決異常，剩餘 ${kept.length} 筆。`);
    return;
  }

  console.log(`=== 異常佇列精簡檢視 (共 ${items.length} 筆) ===`);
  for (const item of items) {
    const msg = String(item.message || item.trimmedError || '').replace(/\s+/g, ' ').slice(0, 60);
    console.log(
      `  [${item.status || 'pending'}] ${item.id} | ${item.project} | x${item.count || 1} | ${msg}`
    );
  }
  console.log('\n💡 提示：加上 --clear-resolved 可清除已解決項目。');
}

function cmdClean(args) {
  console.log('=== 清理暫存檔與測試殘留 ===');
  let removedCount = 0;
  const targets = [
    path.join(ROOT, 'logs', 'incident-queue.jsonl.tmp'),
    path.join(ROOT, 'task-queue', 'pending.json.tmp'),
  ];
  for (const t of targets) {
    if (fs.existsSync(t)) {
      fs.unlinkSync(t);
      console.log(`  🗑️ 已刪除 ${path.relative(ROOT, t)}`);
      removedCount++;
    }
  }

  if (args.includes('--ports')) {
    const registry = loadRegistry();
    const ports = (registry.projects || [])
      .filter((p) => p.port && p.tier === 'active-cloud')
      .map((p) => p.port);
    for (const port of ports) {
      try {
        const out = execFileSync('lsof', ['-tiTCP:' + port, '-sTCP:LISTEN'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        const pids = out.trim().split('\n').filter(Boolean);
        for (const pid of pids) {
          process.kill(Number(pid), 'SIGTERM');
          console.log(`  🛑 已釋放 Port :${port} (SIGTERM PID=${pid})`);
          removedCount++;
        }
      } catch {
        // Port 未被佔用
      }
    }
  }

  console.log(`✅ 清理完成（共處理 ${removedCount} 項）。`);
}

function cmdInfo(args) {
  const registry = loadRegistry();
  const projects = Array.isArray(registry.projects) ? registry.projects : [];
  const rawName = (args.find((a) => !a.startsWith('-')) || '').trim();
  const isJson = args.includes('--json');

  if (!rawName) {
    console.log('用法：npm run ops:info -- <project> [--json]\n\n已登記專案一覽：');
    for (const p of projects) {
      const portTag = p.port ? `:${p.port}` : '-';
      console.log(`  - ${p.name.padEnd(24)} [${p.tier}] ${portTag}`);
    }
    return;
  }

  const target = projects.find(
    (p) => p.name === rawName || p.cloudRunService === rawName
  );
  if (!target) {
    console.error(`❌ workspace-registry.json 找不到專案：「${rawName}」`);
    console.error(`   可用專案：${projects.map((p) => p.name).join(', ')}`);
    process.exit(1);
  }

  if (isJson) {
    console.log(JSON.stringify(target, null, 2));
    return;
  }

  console.log(`=== 專案註冊資訊：${target.name} ===`);
  console.log(JSON.stringify(target, null, 2));
}

function printHelp() {
  console.log(`統一維運總控 CLI (0 Token)

用法:
  node scripts/ops.mjs <command> [options]

指令:
  status                     查看本機常駐服務與 Port 佔用狀態
  info <project> [--json]    僅輸出指定單一專案的註冊資訊（避免整份讀 registry）
  incidents                  精簡檢視 logs/incident-queue.jsonl
  incidents --clear-resolved 清除已解決 (resolved/fixed) 的異常紀錄
  clean                      清理暫存 .tmp 檔
  clean --ports              清理暫存檔並釋放 active-cloud 殘留開發 Port
`);
}

const [, , cmd, ...rest] = process.argv;
switch (cmd) {
  case 'status':
    cmdStatus();
    break;
  case 'info':
    cmdInfo(rest);
    break;
  case 'incidents':
    cmdIncidents(rest);
    break;
  case 'clean':
    cmdClean(rest);
    break;
  default:
    printHelp();
    break;
}
