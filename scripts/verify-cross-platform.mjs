#!/usr/bin/env node
/**
 * 跨瀏覽器、極端視口 RWD、效能 HUD 與弱網（Slow 3G）自動化驗證腳本
 *
 * 使用方式：
 *   node scripts/verify-cross-platform.mjs --url http://127.0.0.1:3000
 *   node scripts/verify-cross-platform.mjs --project web-app --route /
 *   （若省略 --url，會嘗試從 workspace-registry.json 讀取專案的 prodUrl 或本機 port）
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = process.cwd();
const REGISTRY_PATH = path.join(ROOT, 'workspace-registry.json');

function loadPlaywright() {
  const candidates = ['playwright', 'playwright-core'];
  for (const name of candidates) {
    try {
      return require(name);
    } catch {
      // continue
    }
  }
  const npxRoot = path.join(os.homedir(), '.npm', '_npx');
  if (fs.existsSync(npxRoot)) {
    for (const dir of fs.readdirSync(npxRoot)) {
      for (const pkg of ['playwright', 'playwright-core']) {
        const full = path.join(npxRoot, dir, 'node_modules', pkg);
        if (fs.existsSync(full)) {
          return require(full);
        }
      }
    }
  }
  throw new Error('找不到可用的 playwright / playwright-core 模組，請先安裝或透過 npx playwright 執行。');
}

function findCachedExecutable(engineKey) {
  const cacheRoot = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  const dirs = fs.existsSync(cacheRoot) ? fs.readdirSync(cacheRoot).sort().reverse() : [];

  if (engineKey === 'chromium') {
    for (const d of dirs) {
      if (d.startsWith('chromium_headless_shell-')) {
        const p = path.join(cacheRoot, d, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell');
        if (fs.existsSync(p)) return p;
      }
    }
    const systemChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    if (fs.existsSync(systemChrome)) return systemChrome;
  }

  if (engineKey === 'webkit') {
    for (const d of dirs) {
      if (d.startsWith('webkit-')) {
        const p = path.join(cacheRoot, d, 'pw_run.sh');
        if (fs.existsSync(p)) return p;
      }
    }
  }

  if (engineKey === 'firefox') {
    for (const d of dirs) {
      if (d.startsWith('firefox-')) {
        const p = path.join(cacheRoot, d, 'firefox', 'Nightly.app', 'Contents', 'MacOS', 'firefox');
        if (fs.existsSync(p)) return p;
      }
    }
  }

  return undefined;
}

async function launchEngine(pw, engineKey) {
  try {
    return await pw[engineKey].launch({ headless: true });
  } catch (primaryErr) {
    const fallbackPath = findCachedExecutable(engineKey);
    if (!fallbackPath) throw primaryErr;
    return await pw[engineKey].launch({ headless: true, executablePath: fallbackPath });
  }
}

const VIEWPORTS = [
  { name: 'iPhone SE 3', width: 375, height: 667, deviceScaleFactor: 2, isMobile: true },
  { name: 'Surface Duo 單屏', width: 540, height: 720, deviceScaleFactor: 2, isMobile: true },
  { name: 'Surface Duo 雙屏展開', width: 1114, height: 720, deviceScaleFactor: 2, isMobile: false },
  { name: 'Android 360x800', width: 360, height: 800, deviceScaleFactor: 2, isMobile: true },
  { name: 'Mac 1440x900', width: 1440, height: 900, deviceScaleFactor: 2, isMobile: false },
];

function parseArgs() {
  const args = process.argv.slice(2);
  let url = null;
  let project = null;
  let route = '/';
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--url' && args[i + 1]) {
      url = args[i + 1].replace(/\/+$/, '');
      i += 1;
    } else if (args[i] === '--project' && args[i + 1]) {
      project = args[i + 1];
      i += 1;
    } else if (args[i] === '--route' && args[i + 1]) {
      route = args[i + 1].startsWith('/') ? args[i + 1] : `/${args[i + 1]}`;
      i += 1;
    }
  }
  return { url, project, route };
}

function resolveBaseUrl(cliUrl, projectName) {
  if (cliUrl) return cliUrl;
  if (!fs.existsSync(REGISTRY_PATH)) {
    throw new Error('請傳入 --url <目標網址>，或先執行 npm run setup 建立 workspace-registry.json');
  }
  const registry = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
  const target = (registry.projects || []).find((p) =>
    projectName ? p.name === projectName : p.tier === 'active-cloud'
  );
  if (!target) {
    throw new Error(`在 workspace-registry.json 找不到目標專案${projectName ? `: ${projectName}` : ''}`);
  }
  const resolved = target.prodUrl || (target.port ? `http://127.0.0.1:${target.port}` : null);
  if (!resolved) {
    throw new Error(`專案 ${target.name} 未設定 prodUrl 或 port`);
  }
  return resolved.replace(/\/+$/, '');
}

async function inspectPageIntegrity(page) {
  return page.evaluate(() => {
    const docEl = document.documentElement;
    const horizontalOverflow = docEl.scrollWidth > docEl.clientWidth + 1;
    const imgs = Array.from(document.querySelectorAll('img'));
    const brokenImages = imgs
      .filter((img) => {
        const style = window.getComputedStyle(img);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        return !img.complete || img.naturalWidth === 0;
      })
      .map((img) => img.getAttribute('src') || 'unknown');

    const header = document.querySelector('header');
    const headerOverlaps = [];
    if (header) {
      const els = Array.from(header.querySelectorAll('a, button')).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      for (let i = 0; i < els.length; i += 1) {
        const a = els[i].getBoundingClientRect();
        for (let j = i + 1; j < els.length; j += 1) {
          const b = els[j].getBoundingClientRect();
          const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (overlapX > 2 && overlapY > 2) {
            headerOverlaps.push(`${els[i].textContent?.trim() || 'el'} <-> ${els[j].textContent?.trim() || 'el'}`);
          }
        }
      }
    }

    return {
      scrollWidth: docEl.scrollWidth,
      clientWidth: docEl.clientWidth,
      horizontalOverflow,
      imageCount: imgs.length,
      brokenImages,
      headerOverlaps,
    };
  });
}

async function main() {
  const pw = loadPlaywright();
  const { url: cliUrl, project, route } = parseArgs();
  const baseUrl = resolveBaseUrl(cliUrl, project);
  const targetUrl = `${baseUrl}${route}`;

  const report = {
    baseUrl,
    route,
    browsers: {},
    viewports: [],
    perfHud: null,
    slow3g: null,
    passed: true,
  };

  // 1. 多瀏覽器引擎驗收（Chromium / WebKit / Firefox）
  const engineList = [
    { key: 'chromium', label: 'Chromium' },
    { key: 'webkit', label: 'WebKit (Safari/iOS)' },
    { key: 'firefox', label: 'Firefox' },
  ];

  for (const eng of engineList) {
    let browser = null;
    try {
      browser = await launchEngine(pw, eng.key);
    } catch (err) {
      report.browsers[eng.key] = {
        label: eng.label,
        status: 'skipped',
        reason: String(err?.message || err).split('\n')[0],
      };
      continue;
    }

    const consoleErrors = [];
    const pageErrors = [];
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => {
      pageErrors.push(String(err));
    });

    await page.goto(`${targetUrl}${targetUrl.includes('?') ? '&' : '?'}debug=perf`, {
      waitUntil: 'networkidle',
      timeout: 30000,
    });
    await page.waitForTimeout(1200);
    const check = await inspectPageIntegrity(page);

    const hudData = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="perf-debug-hud"]');
      if (!el) return null;
      return {
        fps: Number(el.getAttribute('data-fps') || 0),
        drawCalls: Number(el.getAttribute('data-draw-calls') || 0),
        tier: el.getAttribute('data-tier') || 'unknown',
        renderer: el.getAttribute('data-renderer') || 'unknown',
      };
    });

    if (eng.key === 'chromium' && hudData) {
      report.perfHud = hudData;
    }

    const enginePassed =
      consoleErrors.length === 0 &&
      pageErrors.length === 0 &&
      !check.horizontalOverflow &&
      check.brokenImages.length === 0 &&
      check.headerOverlaps.length === 0;

    if (!enginePassed) report.passed = false;

    report.browsers[eng.key] = {
      label: eng.label,
      status: enginePassed ? 'pass' : 'fail',
      consoleErrors,
      pageErrors,
      horizontalOverflow: check.horizontalOverflow,
      brokenImages: check.brokenImages,
      headerOverlaps: check.headerOverlaps,
      perfHud: hudData,
    };

    await browser.close();
  }

  // 2. 極端視口 RWD 矩陣驗證（使用 Chromium）
  const chromiumBrowser = await launchEngine(pw, 'chromium');
  for (const vp of VIEWPORTS) {
    const ctx = await chromiumBrowser.newContext({
      viewport: { width: vp.width, height: vp.height },
      deviceScaleFactor: vp.deviceScaleFactor,
      hasTouch: vp.isMobile,
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));

    await page.goto(targetUrl, { waitUntil: 'networkidle', timeout: 30000 });
    const check = await inspectPageIntegrity(page);

    const ok =
      errors.length === 0 &&
      !check.horizontalOverflow &&
      check.brokenImages.length === 0 &&
      check.headerOverlaps.length === 0;
    if (!ok) report.passed = false;

    report.viewports.push({
      device: vp.name,
      viewport: `${vp.width}x${vp.height}`,
      dpr: vp.deviceScaleFactor,
      horizontalOverflow: check.horizontalOverflow,
      headerOverlaps: check.headerOverlaps.length,
      status: ok ? 'pass' : 'fail',
    });
    await ctx.close();
  }

  // 3. Slow 3G 弱網模擬測試（下載 400 kbps / 上傳 150 kbps / RTT 400ms）
  const slowCtx = await chromiumBrowser.newContext({
    viewport: { width: 375, height: 667 },
    deviceScaleFactor: 2,
  });
  const slowPage = await slowCtx.newPage();
  const slowPageErrors = [];
  slowPage.on('pageerror', (e) => slowPageErrors.push(String(e)));

  const cdp = await slowCtx.newCDPSession(slowPage);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    downloadThroughput: (400 * 1024) / 8,
    uploadThroughput: (150 * 1024) / 8,
    latency: 400,
  });

  const t0 = Date.now();
  await slowPage.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
  const slowDurationMs = Date.now() - t0;
  const slowOk = slowPageErrors.length === 0;
  if (!slowOk) report.passed = false;

  report.slow3g = {
    url: targetUrl,
    profile: '400 kbps down / 150 kbps up / 400ms RTT',
    durationMs: slowDurationMs,
    pageErrors: slowPageErrors,
    status: slowOk ? 'pass' : 'fail',
  };

  await slowCtx.close();
  await chromiumBrowser.close();

  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[verify-cross-platform] FAILED:', err);
  process.exit(1);
});
