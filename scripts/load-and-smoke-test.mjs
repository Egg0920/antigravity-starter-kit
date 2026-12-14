#!/usr/bin/env node
/**
 * 零依賴自動化冒煙測試與階梯式高併發壓測 CLI (0 Token)
 *
 * 特色：
 * - 純 Node.js 原生 ESM（fetch + perf_hooks），零外部套件依賴
 * - 從工作區 workspace-registry.json 動態讀取目標專案、健康檢查端點與 prodUrl
 * - 支援自訂 `--target=<project|all>`、`--url=<baseUrl>`、`--stages=10,30,50`、`--duration=10`、`--json-out=<path>`
 * - 透過環境變數 `SMOKE_TEST_SECRET` 自動帶入 `x-smoke-test-key` 標頭，避免觸發限流誤殺
 *
 * 用法：
 *   npm run test:prod -- --target=all
 *   node scripts/load-and-smoke-test.mjs --target=web-app --stages=10,30 --duration=5
 *   node scripts/load-and-smoke-test.mjs --url=http://127.0.0.1:3000 --stages=10,20 --duration=5
 */

import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const ROOT = process.cwd();
const REGISTRY_PATH = path.join(ROOT, 'workspace-registry.json');
const REQUEST_TIMEOUT_MS = 15_000;
const SMOKE_TEST_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SMOKE_TEST_KEY = process.env.SMOKE_TEST_SECRET?.trim() || '';

function parseArgs(argv) {
  const opts = {
    target: 'all',
    url: null,
    stages: [10, 30, 50],
    durationSec: 10,
    jsonOut: null,
  };

  for (const arg of argv) {
    if (arg.startsWith('--target=')) {
      opts.target = arg.slice('--target='.length).trim();
    } else if (arg.startsWith('--url=')) {
      opts.url = arg.slice('--url='.length).trim().replace(/\/+$/, '');
    } else if (arg.startsWith('--stages=')) {
      const parsed = arg
        .slice('--stages='.length)
        .split(',')
        .map((s) => Number.parseInt(s.trim(), 10))
        .filter((n) => Number.isInteger(n) && n > 0 && n <= 100);
      if (parsed.length > 0) opts.stages = parsed;
    } else if (arg.startsWith('--duration=')) {
      const n = Number.parseInt(arg.slice('--duration='.length).trim(), 10);
      if (Number.isInteger(n) && n >= 3 && n <= 60) opts.durationSec = n;
    } else if (arg.startsWith('--json-out=')) {
      opts.jsonOut = arg.slice('--json-out='.length).trim();
    }
  }
  return opts;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function computeLatencyStats(samples) {
  if (samples.length === 0) {
    return { avg: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const percentile = (p) => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return Number(sorted[idx].toFixed(1));
  };
  return {
    avg: Number((sum / sorted.length).toFixed(1)),
    min: Number(sorted[0].toFixed(1)),
    p50: percentile(50),
    p95: percentile(95),
    p99: percentile(99),
    max: Number(sorted[sorted.length - 1].toFixed(1)),
  };
}

async function timedFetch(url, options = {}) {
  const start = performance.now();
  const mergedHeaders = {
    'User-Agent': SMOKE_TEST_USER_AGENT,
    ...(SMOKE_TEST_KEY ? { 'x-smoke-test-key': SMOKE_TEST_KEY } : {}),
    ...(options.headers || {}),
  };
  try {
    const res = await fetch(url, {
      redirect: options.redirect ?? 'follow',
      method: options.method ?? 'GET',
      headers: mergedHeaders,
      body: options.body,
      signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
    });
    const text = await res.text();
    const latencyMs = performance.now() - start;
    return {
      ok: true,
      status: res.status,
      text,
      latencyMs,
      error: null,
    };
  } catch (err) {
    const latencyMs = performance.now() - start;
    return {
      ok: false,
      status: 0,
      text: '',
      latencyMs,
      error: err.name === 'TimeoutError' ? 'TIMEOUT' : err.message,
    };
  }
}

async function runConcurrencyStage({ name, url, method = 'GET', headers, body, concurrency, durationSec, expectedStatuses = [200] }) {
  const latencies = [];
  const statusCounts = {};
  let networkErrors = 0;
  let totalRequests = 0;

  const expectedSet = new Set(expectedStatuses);
  const startWall = performance.now();
  const endWall = startWall + durationSec * 1000;

  const worker = async () => {
    while (performance.now() < endWall) {
      if (totalRequests >= 30 && networkErrors === totalRequests) break;
      const res = await timedFetch(url, { method, headers, body, timeoutMs: REQUEST_TIMEOUT_MS });
      totalRequests += 1;
      latencies.push(res.latencyMs);
      if (!res.ok) {
        networkErrors += 1;
        statusCounts.NET_ERR = (statusCounts.NET_ERR || 0) + 1;
      } else {
        const key = String(res.status);
        statusCounts[key] = (statusCounts[key] || 0) + 1;
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const elapsedSec = (performance.now() - startWall) / 1000;
  const rps = Number((totalRequests / elapsedSec).toFixed(2));
  const stats = computeLatencyStats(latencies);

  let serverErrors = networkErrors;
  let rateLimited = statusCounts['429'] || 0;
  let nonExpectedNon429 = networkErrors;

  for (const [codeStr, count] of Object.entries(statusCounts)) {
    if (codeStr === 'NET_ERR') continue;
    const code = Number(codeStr);
    if (code >= 500) serverErrors += count;
    if (!expectedSet.has(code) && code !== 429) nonExpectedNon429 += count;
  }

  return {
    name,
    concurrency,
    durationSec: Number(elapsedSec.toFixed(2)),
    totalRequests,
    rps,
    latency: stats,
    statusCounts,
    rateLimited,
    serverErrors,
    serverErrorRatePct: totalRequests > 0 ? Number(((serverErrors / totalRequests) * 100).toFixed(2)) : 0,
    overallErrorRatePct: totalRequests > 0 ? Number(((nonExpectedNon429 / totalRequests) * 100).toFixed(2)) : 0,
  };
}

function resolveTargets(opts) {
  if (opts.url) {
    return [
      {
        name: 'custom-url',
        baseUrl: opts.url,
        healthPath: '/api/health',
        checks: [
          { name: 'GET /', method: 'GET', path: '/', expectStatus: 200 },
          { name: 'GET /api/health', method: 'GET', path: '/api/health', expectStatus: 200, expectJsonOk: true },
        ],
      },
    ];
  }

  if (!fs.existsSync(REGISTRY_PATH)) {
    console.error(`❌ 找不到 ${REGISTRY_PATH}，請先執行 npm run setup 或傳入 --url=http://127.0.0.1:3000`);
    process.exit(1);
  }

  const registry = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
  const candidates = (registry.projects || []).filter((p) => {
    if (p.tier !== 'active-cloud') return false;
    if (opts.target !== 'all' && p.name !== opts.target) return false;
    return true;
  });

  return candidates.map((p) => {
    const baseUrl = (p.prodUrl || (p.port ? `http://127.0.0.1:${p.port}` : '')).replace(/\/+$/, '');
    return {
      name: p.name,
      baseUrl,
      healthPath: p.healthPath || '/api/health',
      checks:
        Array.isArray(p.checks) && p.checks.length > 0
          ? p.checks
          : [
              { name: 'GET /', method: 'GET', path: '/', expectStatus: 200 },
              {
                name: `GET ${p.healthPath || '/api/health'}`,
                method: 'GET',
                path: p.healthPath || '/api/health',
                expectStatus: 200,
                expectJsonOk: true,
              },
            ],
    };
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const targets = resolveTargets(opts);

  if (targets.length === 0) {
    console.error(`❌ 找不到可測試的目標專案 (target=${opts.target})`);
    process.exit(1);
  }

  const report = {
    startedAt: new Date().toISOString(),
    options: opts,
    results: [],
    passed: true,
  };

  for (const target of targets) {
    if (!target.baseUrl) {
      console.log(`⚠️ [${target.name}] 未設定 prodUrl 或 port，略過測試`);
      continue;
    }

    console.log(`\n========================================`);
    console.log(`🎯 測試目標: ${target.name} (${target.baseUrl})`);
    console.log(`========================================`);

    // 1. 冒煙測試
    const smokeResults = [];
    for (const check of target.checks) {
      const res = await timedFetch(`${target.baseUrl}${check.path}`, { method: check.method || 'GET' });
      let jsonOk = true;
      if (check.expectJsonOk) {
        try {
          jsonOk = JSON.parse(res.text)?.ok === true;
        } catch {
          jsonOk = false;
        }
      }
      const passed = res.ok && res.status === (check.expectStatus ?? 200) && jsonOk;
      if (!passed) report.passed = false;
      smokeResults.push({
        name: check.name,
        passed,
        status: res.status,
        latencyMs: Number(res.latencyMs.toFixed(1)),
        error: res.error,
      });
      const icon = passed ? '✅' : '❌';
      console.log(`  ${icon} ${check.name.padEnd(24)} HTTP ${res.status} (${res.latencyMs.toFixed(1)}ms)`);
    }

    // 2. 階梯式壓測（針對健康端點與首頁，不寫入資料庫）
    const loadStages = [];
    const loadUrl = `${target.baseUrl}${target.healthPath}`;
    console.log(`\n▶ 階梯式壓測: GET ${target.healthPath}`);
    for (const concurrency of opts.stages) {
      process.stdout.write(`  - Stage (${concurrency} 併發, ${opts.durationSec}s)... `);
      const stageRes = await runConcurrencyStage({
        name: `GET ${target.healthPath}`,
        url: loadUrl,
        method: 'GET',
        concurrency,
        durationSec: opts.durationSec,
        expectedStatuses: [200],
      });
      loadStages.push(stageRes);
      if (stageRes.serverErrorRatePct > 1) report.passed = false;
      console.log(
        `請求=${stageRes.totalRequests} | RPS=${stageRes.rps} | P50=${stageRes.latency.p50}ms | P95=${stageRes.latency.p95}ms | 5xx=${stageRes.serverErrorRatePct}%`
      );
      await sleep(800);
    }

    report.results.push({
      name: target.name,
      baseUrl: target.baseUrl,
      smokeResults,
      loadStages,
    });
  }

  if (opts.jsonOut) {
    const outPath = path.resolve(ROOT, opts.jsonOut);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
    console.log(`\n📄 測試報告已寫入: ${outPath}`);
  }

  if (!report.passed) {
    console.error('\n❌ 冒煙或壓測發現異常，請檢查上方輸出。');
    process.exit(1);
  }
  console.log('\n✅ 所有冒煙與高併發壓測皆通過！');
}

main().catch((err) => {
  console.error('❌ 執行失敗:', err);
  process.exit(1);
});
