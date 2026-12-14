#!/usr/bin/env node
/**
 * Antigravity 分層一鍵驗收 CLI（零 Token）
 *
 * 模式 1：日常快速版（npm run verify）
 *   - 執行本機健康巡檢（node scripts/ops.mjs status）
 *   - 若指定 --project=<name>，同步進入該專案執行 `npx tsc --noEmit` 與 `npm run build`
 *   - 不啟動瀏覽器與長時壓測，確保日常秒級／十秒級完成
 *
 * 模式 2：發版完整版（npm run verify:full）
 *   - 先執行快速版（ops:status + tsc + build）
 *   - 自動避開已佔用 Port，背景啟動目標專案預覽服務並等待健康端點就緒
 *   - 依序執行冒煙與併發壓測（test:prod --url=...）及跨視口弱網檢查（verify:rwd）
 *   - 透過 try / finally 確保無論成功或失敗都乾淨終止暫時啟動的預覽子行程，絕不誤殺既有服務
 *
 * 用法：
 *   npm run verify
 *   npm run verify -- --project=craftlab-portfolio
 *   npm run verify:full -- --project=arcade-games
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { loadWorkspaceRegistry, WORKSPACE_ROOT } from './lib/workspace-registry.mjs';

const DEFAULT_FULL_PROJECT = 'arcade-games';
const HEALTH_WAIT_TIMEOUT_MS = 45_000;
const HEALTH_POLL_INTERVAL_MS = 500;

function printUsage() {
  console.log(`
用法：
  npm run verify [-- --project=<name>]
  npm run verify:full [-- --project=<name>] [--stages=5,15] [--duration=5]

參數說明：
  --full               切換為發版完整版（含自動起站、冒煙壓測與跨視口弱網檢查）
  --project=<name>     指定目標專案（需已登記於 workspace-registry.json，嚴禁 archived）
  --stages=<a,b>       完整版壓測併發階段（預設 5,15）
  --duration=<sec>     完整版每階段壓測秒數（預設 5）
`);
}

function parseArgs(argv) {
  const opts = {
    full: false,
    project: '',
    stages: '5,15',
    duration: '5',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    } else if (arg === '--full') {
      opts.full = true;
    } else if (arg.startsWith('--project=')) {
      opts.project = arg.slice('--project='.length).trim();
    } else if (arg === '--project' && argv[i + 1]) {
      opts.project = argv[i + 1].trim();
      i += 1;
    } else if (arg.startsWith('--stages=')) {
      opts.stages = arg.slice('--stages='.length).trim();
    } else if (arg.startsWith('--duration=')) {
      opts.duration = arg.slice('--duration='.length).trim();
    } else {
      console.error(`❌ 無法辨識的參數：${arg}`);
      printUsage();
      process.exit(1);
    }
  }
  return opts;
}

/**
 * 同步執行子指令並繼承終端機輸出
 */
function runStep(label, cmd, args, cwd = WORKSPACE_ROOT) {
  console.log(`\n▶ ${label}`);
  console.log(`  $ ${cmd} ${args.join(' ')}  (cwd: ${cwd})`);
  const res = spawnSync(cmd, args, {
    cwd,
    stdio: 'inherit',
    env: process.env,
  });
  if (res.error) {
    throw new Error(`${label} 無法啟動：${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`${label} 失敗（exit code ${res.status}）`);
  }
}

/**
 * 驗證目標專案是否合法且非 archived
 */
function resolveProject(projectName) {
  const registry = loadWorkspaceRegistry();
  const entry = registry.projects.find((p) => p.name === projectName);
  if (!entry) {
    throw new Error(`workspace-registry.json 找不到專案：${projectName}`);
  }
  if (entry.tier === 'archived' || entry.readOnly) {
    throw new Error(`嚴禁對封存專案（archived）執行驗收或建置：${projectName}`);
  }
  const projectDir = path.join(WORKSPACE_ROOT, entry.name);
  if (!fs.existsSync(projectDir)) {
    throw new Error(`專案目錄不存在：${projectDir}`);
  }
  const pkgPath = path.join(projectDir, 'package.json');
  const pkg = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : null;
  return { entry, projectDir, pkg };
}

/**
 * 測試單一 Port 是否可在 127.0.0.1 綁定（不干擾任何既有服務）
 */
function isPortAvailable(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen(port, '127.0.0.1');
  });
}

/**
 * 自動避開已佔用 Port，尋找一個空閒的本機預覽 Port
 */
async function findAvailablePort(preferredPort) {
  const base = Number.isInteger(preferredPort) && preferredPort >= 1024 ? preferredPort : 3100;
  // 若首選 Port 空閒就直接使用，否則從 base + 100 起自動避讓（最多嘗試 50 個）
  if (await isPortAvailable(base)) return base;
  for (let offset = 100; offset < 150; offset += 1) {
    const candidate = base + offset;
    if (candidate <= 65535 && (await isPortAvailable(candidate))) {
      return candidate;
    }
  }
  throw new Error(`無法在 ${base} 附近找到可用預覽 Port`);
}

/**
 * 輪詢等待本機預覽服務健康端點回傳 HTTP 200
 */
async function waitForHealth(baseUrl, healthPath, childProcess) {
  const url = `${baseUrl}${healthPath}`;
  const deadline = Date.now() + HEALTH_WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (childProcess.exitCode !== null) {
      throw new Error(`預覽服務提早結束（exit code ${childProcess.exitCode}）`);
    }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.status === 200) {
        return;
      }
    } catch {
      // 尚未就緒，稍後重試
    }
    await new Promise((r) => setTimeout(r, HEALTH_POLL_INTERVAL_MS));
  }
  throw new Error(`等待預覽服務就緒逾時（${HEALTH_WAIT_TIMEOUT_MS / 1000}s）：${url}`);
}

/**
 * 安全關閉本次暫時啟動的預覽子行程（僅針對本腳本啟動的 child，絕不誤殺既有服務）
 */
async function stopPreviewServer(child) {
  if (!child || child.exitCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch {
    return;
  }
  const closed = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
  if (!closed && child.exitCode === null) {
    try {
      child.kill('SIGKILL');
    } catch {
      // 忽略已終止錯誤
    }
  }
}

/**
 * 執行快速版檢查（ops:status + 指定專案的 tsc 與 build）
 */
function runFastVerify(projectInfo) {
  runStep('1. 本機健康與 Port 巡檢（ops:status）', 'node', [path.join(WORKSPACE_ROOT, 'scripts', 'ops.mjs'), 'status']);

  if (!projectInfo) {
    // 未指定專案時，額外驗證 workspace-registry.json 可正常解析
    const reg = loadWorkspaceRegistry();
    console.log(`\n✅ workspace-registry.json 校驗通過（共登記 ${reg.projects.length} 個專案）。`);
    console.log('💡 提示：加上 --project=<專案名> 可同步執行該專案的 npx tsc --noEmit 與 npm run build。');
    return;
  }

  const { entry, projectDir, pkg } = projectInfo;
  if (fs.existsSync(path.join(projectDir, 'tsconfig.json'))) {
    runStep(`2. 型別檢查（${entry.name}）`, 'npx', ['tsc', '--noEmit'], projectDir);
  } else {
    console.log(`\nℹ️ ${entry.name} 無 tsconfig.json，略過 tsc 檢查。`);
  }

  if (pkg?.scripts?.build) {
    runStep(`3. 正式建置檢查（${entry.name}）`, 'npm', ['run', 'build'], projectDir);
  } else {
    console.log(`\nℹ️ ${entry.name} 未定義 build 腳本，略過建置檢查。`);
  }
}

/**
 * 執行完整版檢查（verify → 自動起站 → test:prod → verify:rwd → 乾淨清理）
 */
async function runFullVerify(opts) {
  const targetName = opts.project || DEFAULT_FULL_PROJECT;
  const projectInfo = resolveProject(targetName);
  const { entry, projectDir, pkg } = projectInfo;

  console.log(`\n🚀 啟動發版完整驗收（verify:full）｜目標專案：${entry.name}`);

  // 步驟 1：先執行日常快速版（ops:status + tsc + build）
  runFastVerify(projectInfo);

  // 步驟 2：自動避開已佔用 Port，啟動本機預覽服務
  const freePort = await findAvailablePort(entry.port || 3100);
  const healthPath = entry.healthPath || '/api/health';
  const baseUrl = `http://127.0.0.1:${freePort}`;
  if (entry.port && freePort !== entry.port) {
    console.log(`\n⚠️ 預設 Port ${entry.port} 已被佔用，自動避讓改用暫時 Port ${freePort}（不干擾既有服務）`);
  } else {
    console.log(`\n🌐 於本機暫時啟動預覽服務：${baseUrl}`);
  }

  const nextBin = path.join(projectDir, 'node_modules', '.bin', 'next');
  const startCmd = fs.existsSync(nextBin) ? nextBin : 'npx';
  const startArgs = fs.existsSync(nextBin)
    ? ['start', '-H', '127.0.0.1', '-p', String(freePort)]
    : ['next', 'start', '-H', '127.0.0.1', '-p', String(freePort)];

  const previewChild = spawn(startCmd, startArgs, {
    cwd: projectDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(freePort), HOSTNAME: '127.0.0.1' },
  });

  // 捕捉預覽服務關鍵錯誤輸出，方便排查
  let stderrTail = '';
  previewChild.stderr?.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-1500);
  });

  // 確保收到中斷訊號時也能清理暫時啟動的子行程
  const handleSignal = async (sig) => {
    await stopPreviewServer(previewChild);
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);

  try {
    console.log(`⏳ 等待健康端點就緒：${baseUrl}${healthPath} ...`);
    await waitForHealth(baseUrl, healthPath, previewChild);
    console.log(`✅ 預覽服務已就緒（PID=${previewChild.pid}）`);

    // 步驟 3：執行冒煙與併發壓測（複用 test:prod 腳本）
    runStep(
      `4. 冒煙與併發壓測（test:prod -> ${baseUrl}）`,
      'node',
      [
        path.join(WORKSPACE_ROOT, 'scripts', 'load-and-smoke-test.mjs'),
        `--url=${baseUrl}`,
        `--health-path=${healthPath}`,
        `--stages=${opts.stages}`,
        `--duration=${opts.duration}`,
      ],
      WORKSPACE_ROOT
    );

    // 步驟 4：執行跨視口弱網檢查（若專案有專屬 verify:rwd 則優先呼叫，否則使用通用版）
    if (pkg?.scripts?.['verify:rwd']) {
      runStep(
        `5. 跨視口與弱網檢查（專案專屬 verify:rwd -> ${baseUrl}）`,
        'npm',
        ['run', 'verify:rwd', '--', '--url', baseUrl],
        projectDir
      );
    } else {
      runStep(
        `5. 跨視口與弱網檢查（主工作區通用 verify:rwd -> ${baseUrl}）`,
        'node',
        [path.join(WORKSPACE_ROOT, 'scripts', 'verify-rwd.mjs'), '--url', baseUrl],
        WORKSPACE_ROOT
      );
    }
  } catch (err) {
    if (stderrTail.trim()) {
      console.error('\n--- 預覽服務 stderr 摘要 ---\n' + stderrTail.trim() + '\n---------------------------');
    }
    throw err;
  } finally {
    process.removeListener('SIGINT', handleSignal);
    process.removeListener('SIGTERM', handleSignal);
    console.log(`\n🧹 清理暫時啟動的預覽服務（PID=${previewChild.pid}，Port ${freePort}）...`);
    await stopPreviewServer(previewChild);
    console.log('✅ 背景預覽服務已乾淨終止。');
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const startedAt = Date.now();

  if (opts.full) {
    await runFullVerify(opts);
  } else {
    const projectInfo = opts.project ? resolveProject(opts.project) : null;
    console.log(
      `\n⚡ 啟動日常快速驗收（verify）${projectInfo ? `｜目標專案：${projectInfo.entry.name}` : '｜全工作區快速巡檢'}`
    );
    runFastVerify(projectInfo);
  }

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`\n🎉 驗收全數通過！（總耗時 ${elapsedSec}s）\n`);
}

main().catch((err) => {
  console.error(`\n❌ 驗收未通過：${err?.message || err}\n`);
  process.exit(1);
});
