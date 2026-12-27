#!/usr/bin/env node
/**
 * 零依賴自動化冒煙測試與階梯式高併發壓測 CLI (0 Token)
 *
 * 特色：
 * - 純 Node.js 原生 ESM（fetch + perf_hooks），零外部套件依賴
 * - 從 workspace-registry.json 動態讀取目標專案、prodUrl（或本機 Port）與 checks 定義
 * - 強制零 5xx 與分級 P95 延遲紅線（正式環境 /health <= 300ms、一般頁面/API <= 1500ms；本機模擬 <= 3000ms）
 * - 支援 `--project=<name>`、`--url=<url>`、`--health-path=<path>`、`--stages=10,30,50`、`--duration=10`、`--json-out=<path>`
 *
 * 用法：
 *   npm run test:prod
 *   node scripts/load-and-smoke-test.mjs --project=example-app
 *   node scripts/load-and-smoke-test.mjs --url=http://127.0.0.1:3000 --stages=10,30 --duration=5
 */

import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const ROOT = process.cwd();
const REGISTRY_PATH = path.join(ROOT, 'workspace-registry.json');
const REQUEST_TIMEOUT_MS = 15_000;
const P95_HEALTH_THRESHOLD_MS = 300;
const P95_GENERAL_THRESHOLD_MS = 1500;
const P95_LOCAL_SIM_THRESHOLD_MS = 3000;

const SMOKE_TEST_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SMOKE_TEST_KEY = process.env.SMOKE_TEST_SECRET?.trim() || '';

function isLocalTargetUrl(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

function resolveP95ThresholdMs(url) {
  if (isLocalTargetUrl(url)) {
    return P95_LOCAL_SIM_THRESHOLD_MS;
  }
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    if (pathname.includes('/health')) {
      return P95_HEALTH_THRESHOLD_MS;
    }
  } catch {
    if (String(url).toLowerCase().includes('/health')) {
      return P95_HEALTH_THRESHOLD_MS;
    }
  }
  return P95_GENERAL_THRESHOLD_MS;
}

function parseArgs(argv) {
  const opts = {
    project: null,
    url: null,
    healthPath: '/api/health',
    stages: [10, 30, 50],
    durationSec: 10,
    jsonOut: null,
    skipLoad: false,
  };

  for (const arg of argv) {
    if (arg.startsWith('--project=')) {
      opts.project = arg.slice('--project='.length).trim();
    } else if (arg.startsWith('--url=')) {
      opts.url = arg.slice('--url='.length).trim().replace(/\/+$/, '');
    } else if (arg.startsWith('--health-path=')) {
      const hp = arg.slice('--health-path='.length).trim();
      if (hp.startsWith('/')) opts.healthPath = hp;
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
    } else if (arg === '--skip-load') {
      opts.skipLoad = true;
    }
  }
  return opts;
}

function loadRegistry() {
  if (!fs.existsSync(REGISTRY_PATH)) {
    return { projects: [] };
  }
  return JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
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

async function runSmokeChecks(baseUrl, checks, healthPath = '/api/health') {
  const results = [];
  const list =
    Array.isArray(checks) && checks.length > 0
      ? checks
      : [
          { name: 'GET /', method: 'GET', path: '/', expectStatus: 200 },
          { name: `GET ${healthPath}`, method: 'GET', path: healthPath, expectStatus: 200, expectJsonOk: true },
        ];

  for (const c of list) {
    const res = await timedFetch(`${baseUrl}${c.path}`, { method: c.method || 'GET' });
    let jsonOk = true;
    if (c.expectJsonOk) {
      try {
        jsonOk = JSON.parse(res.text)?.ok === true;
      } catch {
        jsonOk = false;
      }
    }
    const passed = res.ok && res.status === (c.expectStatus ?? 200) && jsonOk;
    results.push({
      name: c.name || `${c.method || 'GET'} ${c.path}`,
      path: c.path,
      passed,
      status: res.status,
      latencyMs: Number(res.latencyMs.toFixed(1)),
      detail: passed ? `HTTP ${res.status}` : res.error || `預期 ${c.expectStatus ?? 200}，實際 ${res.status}`,
    });
  }
  return results;
}

async function runConcurrencyStage({ name, url, method = 'GET', concurrency, durationSec, expectedStatuses = [200] }) {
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
      const res = await timedFetch(url, { method, timeoutMs: REQUEST_TIMEOUT_MS });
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
  const latency = computeLatencyStats(latencies);

  let serverErrors = networkErrors;
  let nonExpected = networkErrors;
  for (const [codeStr, count] of Object.entries(statusCounts)) {
    if (codeStr === 'NET_ERR') continue;
    const code = Number(codeStr);
    if (code >= 500) serverErrors += count;
    if (!expectedSet.has(code) && code !== 429) nonExpected += count;
  }

  const p95ThresholdMs = resolveP95ThresholdMs(url);
  const p95Exceeded = totalRequests > 0 && latency.p95 > p95ThresholdMs;

  return {
    name,
    concurrency,
    durationSec: Number(elapsedSec.toFixed(2)),
    totalRequests,
    rps,
    latency,
    p95ThresholdMs,
    p95Exceeded,
    statusCounts,
    serverErrors,
    serverErrorRatePct: totalRequests > 0 ? Number(((serverErrors / totalRequests) * 100).toFixed(2)) : 0,
    errorRatePct: totalRequests > 0 ? Number(((nonExpected / totalRequests) * 100).toFixed(2)) : 0,
  };
}

function resolveTargets(opts) {
  if (opts.url) {
    return [{ name: 'custom-url', baseUrl: opts.url, checks: null, healthPath: opts.healthPath }];
  }

  const registry = loadRegistry();
  const candidates = (registry.projects || []).filter((p) => {
    if (p.tier !== 'active-cloud') return false;
    if (opts.project && p.name !== opts.project) return false;
    return Boolean(p.prodUrl || p.port);
  });

  if (candidates.length === 0) {
    console.error('❌ 找不到可測試的 active-cloud 專案。請傳入 --url=<URL> 或確認 workspace-registry.json 設定。');
    process.exit(1);
  }

  return candidates.map((p) => ({
    name: p.name,
    baseUrl: (p.prodUrl || `http://127.0.0.1:${p.port}`).replace(/\/+$/, ''),
    checks: p.checks || null,
    healthPath: p.healthPath || '/api/health',
  }));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const targets = resolveTargets(opts);
  const report = {
    executedAt: new Date().toISOString(),
    stages: opts.stages,
    durationSec: opts.durationSec,
    targets: [],
    passed: true,
  };

  for (const target of targets) {
    console.log(`\n========================================`);
    console.log(`🎯 測試目標: ${target.name} (${target.baseUrl})`);
    console.log(`========================================`);

    const smokeResults = await runSmokeChecks(target.baseUrl, target.checks, target.healthPath);
    for (const r of smokeResults) {
      const icon = r.passed ? '✅' : '❌';
      console.log(`  ${icon} ${r.name.padEnd(28)} ${r.detail} (${r.latencyMs}ms)`);
      if (!r.passed) report.passed = false;
    }

    const loadResults = [];
    if (!opts.skipLoad) {
      const loadUrl = `${target.baseUrl}${target.healthPath}`;
      console.log(`\n▶ 階梯式併發壓測: GET ${target.healthPath}`);
      for (const concurrency of opts.stages) {
        process.stdout.write(`  - Stage (${concurrency} 併發, ${opts.durationSec}s)... `);
        const res = await runConcurrencyStage({
          name: `GET ${target.healthPath}`,
          url: loadUrl,
          concurrency,
          durationSec: opts.durationSec,
          expectedStatuses: [200],
        });
        loadResults.push(res);
        const p95Flag = res.p95Exceeded ? ` ❌ P95超標(>${res.p95ThresholdMs}ms)` : '';
        console.log(
          `總請求=${res.totalRequests} | RPS=${res.rps} | P50=${res.latency.p50}ms | P95=${res.latency.p95}ms (紅線<=${res.p95ThresholdMs}ms) | P99=${res.latency.p99}ms | 5xx=${res.serverErrorRatePct}%${p95Flag}`
        );
        if (res.serverErrors > 0 || res.errorRatePct > 1 || res.p95Exceeded) {
          report.passed = false;
        }
        await sleep(500);
      }
    }

    report.targets.push({
      name: target.name,
      baseUrl: target.baseUrl,
      smokeResults,
      loadResults,
    });
  }

  if (opts.jsonOut) {
    const outPath = path.resolve(ROOT, opts.jsonOut);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
    console.log(`\n📄 已輸出報告至 ${outPath}`);
  }

  if (!report.passed) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('❌ 執行失敗:', err);
  process.exit(1);
});
