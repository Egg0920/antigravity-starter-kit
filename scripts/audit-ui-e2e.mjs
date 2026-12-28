#!/usr/bin/env node
/**
 * 雙視窗 UI 與真實互動端對端自動化守門腳本範本（Audit UI E2E）
 * - 支援透過 --url、release-status.json、workspace-registry.json 或內建範例清單載入受測服務
 * - 針對前台公開站點執行桌面（1440×900）與手機（390×844）雙視窗 Playwright 實測
 * - 內建核心守門斷言：
 *   1. 零 console.error、零 pageerror、零 CSP 違規攔截（securitypolicyviolation）
 *   2. 零水平溢出（scrollWidth <= innerWidth + 1）
 *   3. 手機版（390×844）固定底部欄與右下角懸浮元件碰撞面積必須嚴格為 0 px²
 *
 * 用法：
 *   npm run audit:ui -- --dry-run
 *   npm run audit:ui -- --url https://example.run.app
 *   npm run audit:ui -- --service sample-web-app
 *   npm run audit:ui -- --timeout 35000
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_WORKSPACE_ROOT = path.resolve(__dirname, '..');
export const DEFAULT_TIMEOUT_MS = 35_000;

export const VIEWPORTS = [
  { key: 'desktop', label: '桌面 1440×900', width: 1440, height: 900, isMobile: false, deviceScaleFactor: 1 },
  { key: 'mobile', label: '手機 390×844', width: 390, height: 844, isMobile: true, deviceScaleFactor: 2 },
];

/**
 * 佔位範例服務清單（請於專案的 release-status.json 或 workspace-registry.json 填入實際服務）
 */
export const EXAMPLE_TARGETS = [
  { service: 'sample-web-app', baseUrl: 'https://example.run.app', path: '/' },
];

/**
 * 解析 CLI 參數
 */
export function parseArgs(argv = process.argv.slice(2)) {
  const options = {
    dryRun: false,
    serviceFilter: null,
    explicitUrl: null,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--service' && argv[i + 1]) {
      options.serviceFilter = argv[i + 1].trim();
      i += 1;
    } else if (arg.startsWith('--service=')) {
      options.serviceFilter = arg.slice('--service='.length).trim();
    } else if (arg === '--url' && argv[i + 1]) {
      options.explicitUrl = argv[i + 1].trim();
      i += 1;
    } else if (arg.startsWith('--url=')) {
      options.explicitUrl = arg.slice('--url='.length).trim();
    } else if (arg === '--timeout' && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`無效的 --timeout 參數值：${argv[i + 1]}`);
      }
      options.timeoutMs = Math.floor(parsed);
      i += 1;
    } else if (arg.startsWith('--timeout=')) {
      const parsed = Number(arg.slice('--timeout='.length));
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`無效的 --timeout 參數值：${arg}`);
      }
      options.timeoutMs = Math.floor(parsed);
    }
  }

  return options;
}

/**
 * 載入本機 Playwright（支援專案依賴或 ~/.npm/_npx 快取）
 */
function loadPlaywright() {
  for (const name of ['playwright', 'playwright-core']) {
    try {
      return require(name);
    } catch {
      // 繼續檢查快取目錄
    }
  }
  const npxRoot = path.join(os.homedir(), '.npm', '_npx');
  if (fs.existsSync(npxRoot)) {
    for (const dir of fs.readdirSync(npxRoot)) {
      for (const pkg of ['playwright', 'playwright-core']) {
        const full = path.join(npxRoot, dir, 'node_modules', pkg);
        if (fs.existsSync(full)) return require(full);
      }
    }
  }
  throw new Error('找不到可用的 playwright / playwright-core 模組，請先安裝或透過 npx playwright 快取。');
}

function findCachedChromium() {
  const cacheRoot = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  const dirs = fs.existsSync(cacheRoot) ? fs.readdirSync(cacheRoot).sort().reverse() : [];
  for (const d of dirs) {
    if (d.startsWith('chromium_headless_shell-')) {
      const p = path.join(cacheRoot, d, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell');
      if (fs.existsSync(p)) return p;
    }
  }
  const systemChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  return fs.existsSync(systemChrome) ? systemChrome : undefined;
}

async function launchChromium(pw) {
  const launchArgs = [
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--enable-webgl',
    '--ignore-gpu-blocklist',
  ];
  try {
    return await pw.chromium.launch({ headless: true, args: launchArgs });
  } catch (err) {
    const fallback = findCachedChromium();
    if (!fallback) throw err;
    return await pw.chromium.launch({ headless: true, executablePath: fallback, args: launchArgs });
  }
}

/**
 * 依優先序載入受測服務目標：
 * 1. CLI --url 指定單一目標
 * 2. release-status.json（services.<name>.cloudRun.url 或 url）
 * 3. workspace-registry.json（tier === 'active-cloud' 且具備 prodUrl）
 * 4. 內建佔位範例 EXAMPLE_TARGETS（https://example.run.app）
 */
export function loadTargetServices(rootDir = DEFAULT_WORKSPACE_ROOT, options = {}) {
  if (options.explicitUrl) {
    const clean = String(options.explicitUrl).replace(/\/+$/, '');
    return [
      {
        service: options.serviceFilter || 'custom-target',
        baseUrl: clean,
        path: '/',
        fullUrl: `${clean}/`,
      },
    ];
  }

  const targets = [];

  const releaseStatusPath = path.join(rootDir, 'release-status.json');
  if (fs.existsSync(releaseStatusPath)) {
    const parsed = JSON.parse(fs.readFileSync(releaseStatusPath, 'utf8'));
    const services = parsed?.services || {};
    for (const [name, entry] of Object.entries(services)) {
      const url = entry?.cloudRun?.url || entry?.url || '';
      if (url) {
        const clean = String(url).replace(/\/+$/, '');
        targets.push({ service: name, baseUrl: clean, path: '/', fullUrl: `${clean}/` });
      }
    }
  }

  if (targets.length === 0) {
    const registryPath = path.join(rootDir, 'workspace-registry.json');
    if (fs.existsSync(registryPath)) {
      const parsed = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
      const projects = Array.isArray(parsed?.projects) ? parsed.projects : [];
      for (const proj of projects) {
        if (proj?.tier === 'active-cloud' && proj?.prodUrl) {
          const clean = String(proj.prodUrl).replace(/\/+$/, '');
          const routePath = typeof proj.sampleRoute === 'string' && proj.sampleRoute.startsWith('/')
            ? proj.sampleRoute
            : '/';
          targets.push({
            service: proj.name,
            baseUrl: clean,
            path: routePath,
            fullUrl: `${clean}${routePath}`,
          });
        }
      }
    }
  }

  const list = targets.length > 0
    ? targets
    : EXAMPLE_TARGETS.map((item) => ({
        ...item,
        fullUrl: `${item.baseUrl.replace(/\/+$/, '')}${item.path}`,
      }));

  if (options.serviceFilter) {
    return list.filter((t) => t.service === options.serviceFilter);
  }
  return list;
}

/**
 * 判斷 console 訊息是否屬於 CSP 違規攔截
 */
export function isCspViolationText(text) {
  const s = String(text || '');
  return (
    /Content Security Policy/i.test(s) ||
    /Refused to (load|connect|execute|frame|eval|apply)/i.test(s)
  );
}

/**
 * 計算兩個 DOMRect 的碰撞面積（px²）
 */
export function computeOverlapArea(a, b) {
  const w = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
  const h = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  return Math.round(w * h);
}

/**
 * 巡檢單一服務於單一視窗的頁面健康度、CSP 與手機版固定元素碰撞幾何
 */
export async function auditViewportPage(browser, { service, url, viewport, timeoutMs }) {
  const ctx = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: viewport.deviceScaleFactor,
    isMobile: viewport.isMobile,
  });
  const page = await ctx.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  const cspViolations = [];

  await page.addInitScript(() => {
    window.__auditCspViolations = [];
    window.addEventListener('securitypolicyviolation', (ev) => {
      window.__auditCspViolations.push({
        effectiveDirective: ev.effectiveDirective || ev.violatedDirective || 'unknown',
        blockedURI: ev.blockedURI || '',
      });
    });
  });

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      consoleErrors.push(text);
      if (isCspViolationText(text)) cspViolations.push(text);
    }
  });
  page.on('pageerror', (err) => {
    pageErrors.push(String(err));
  });

  try {
    const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
    await page.waitForTimeout(800);

    const httpStatus = res ? res.status() : 0;

    // 收集頁面內觸發的 DOM securitypolicyviolation 事件
    const domCsp = await page.evaluate(() => window.__auditCspViolations || []);
    for (const item of domCsp) {
      cspViolations.push(`${item.effectiveDirective}: ${item.blockedURI}`);
    }

    // 幾何檢查：水平溢出＋手機版固定底部欄與右下角懸浮元件碰撞面積
    const layoutInfo = await page.evaluate((isMobileViewport) => {
      const innerWidth = window.innerWidth;
      const innerHeight = window.innerHeight;
      const overflowPx = Math.max(0, document.documentElement.scrollWidth - innerWidth);

      const describeEl = (el) => {
        const tag = el.tagName.toLowerCase();
        const aria = el.getAttribute('aria-label');
        const text = (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 24);
        return aria ? `${tag}[aria-label="${aria}"]` : `${tag}("${text}")`;
      };

      const isVisible = (el) => {
        const st = window.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number.parseFloat(st.opacity || '1') === 0) {
          return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const fixedBottomBars = [];
      const floatingCornerWidgets = [];

      if (isMobileViewport) {
        const all = Array.from(document.querySelectorAll('*'));
        for (const el of all) {
          const st = window.getComputedStyle(el);
          if (st.position !== 'fixed') continue;
          if (!isVisible(el)) continue;
          const r = el.getBoundingClientRect();

          // 固定底部欄：貼近視窗底部、寬度橫跨大半螢幕、高度 <= 160px
          if (r.bottom >= innerHeight - 24 && r.width >= innerWidth * 0.65 && r.height <= 160) {
            fixedBottomBars.push({
              el,
              desc: describeEl(el),
              rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
            });
          } else if (
            // 右下角懸浮元件：靠右且位於畫面下半部、寬度小於螢幕 60%
            r.right >= innerWidth - 40 &&
            r.bottom >= innerHeight * 0.5 &&
            r.width < innerWidth * 0.6 &&
            r.height <= 120
          ) {
            floatingCornerWidgets.push({
              el,
              desc: describeEl(el),
              rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
            });
          }
        }
      }

      const collisions = [];
      for (const bar of fixedBottomBars) {
        for (const widget of floatingCornerWidgets) {
          // 排除彼此包含的父子節點
          if (bar.el.contains(widget.el) || widget.el.contains(bar.el)) continue;
          const overlapW = Math.max(0, Math.min(bar.rect.right, widget.rect.right) - Math.max(bar.rect.left, widget.rect.left));
          const overlapH = Math.max(0, Math.min(bar.rect.bottom, widget.rect.bottom) - Math.max(bar.rect.top, widget.rect.top));
          const areaPx2 = Math.round(overlapW * overlapH);
          collisions.push({
            bar: bar.desc,
            widget: widget.desc,
            barTop: Math.round(bar.rect.top),
            widgetBottom: Math.round(widget.rect.bottom),
            areaPx2,
          });
        }
      }

      return {
        overflowPx,
        bottomBarCount: fixedBottomBars.length,
        floatingWidgetCount: floatingCornerWidgets.length,
        collisions,
      };
    }, viewport.isMobile);

    const maxCollisionPx2 = layoutInfo.collisions.reduce((max, c) => Math.max(max, c.areaPx2), 0);
    const passed =
      httpStatus === 200 &&
      consoleErrors.length === 0 &&
      pageErrors.length === 0 &&
      cspViolations.length === 0 &&
      layoutInfo.overflowPx <= 1 &&
      maxCollisionPx2 === 0;

    return {
      service,
      url,
      viewport: viewport.key,
      label: viewport.label,
      httpStatus,
      consoleErrors,
      pageErrors,
      cspViolations,
      overflowPx: layoutInfo.overflowPx,
      bottomBarCount: layoutInfo.bottomBarCount,
      floatingWidgetCount: layoutInfo.floatingWidgetCount,
      collisions: layoutInfo.collisions,
      maxCollisionPx2,
      passed,
    };
  } finally {
    await ctx.close();
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const targets = loadTargetServices(DEFAULT_WORKSPACE_ROOT, options);

  if (targets.length === 0) {
    throw new Error(`找不到指定的服務：${options.serviceFilter || '(未指定)'}`);
  }

  console.log(`\n🧭 Antigravity UI E2E 雙視窗與零報錯自動化守門巡檢 (${options.dryRun ? 'DRY-RUN' : 'LIVE'})`);
  console.log(`   視窗規格：桌面 1440×900 / 手機 390×844 | 碰撞紅線：0 px² | 超時：${options.timeoutMs}ms\n`);

  if (options.dryRun) {
    for (const t of targets) {
      for (const vp of VIEWPORTS) {
        console.log(`  [DRY-RUN] ${t.service.padEnd(20)} | ${vp.label} | ${t.fullUrl}`);
      }
    }
    console.log('\n✅ DRY-RUN 檢查清單規劃完成。');
    return;
  }

  const pw = loadPlaywright();
  const browser = await launchChromium(pw);

  const viewportResults = [];

  try {
    for (const t of targets) {
      for (const vp of VIEWPORTS) {
        const result = await auditViewportPage(browser, {
          service: t.service,
          url: t.fullUrl,
          viewport: vp,
          timeoutMs: options.timeoutMs,
        });
        viewportResults.push(result);

        const icon = result.passed ? '✅' : '❌';
        const collisionSummary =
          vp.isMobile
            ? ` | 底部碰撞=${result.maxCollisionPx2} px² (底欄:${result.bottomBarCount}, 懸浮:${result.floatingWidgetCount})`
            : '';
        console.log(
          `  ${icon} ${t.service.padEnd(19)} | ${vp.label} | HTTP ${result.httpStatus} | consoleErr=${result.consoleErrors.length} | pageErr=${result.pageErrors.length} | CSP=${result.cspViolations.length} | 溢出=${result.overflowPx}px${collisionSummary}`
        );

        if (!result.passed) {
          if (result.consoleErrors.length) console.error('     ↳ console.error:', result.consoleErrors);
          if (result.pageErrors.length) console.error('     ↳ pageerror:', result.pageErrors);
          if (result.cspViolations.length) console.error('     ↳ CSP 違規:', result.cspViolations);
          if (result.maxCollisionPx2 > 0) console.error('     ↳ 碰撞明細:', JSON.stringify(result.collisions));
        }
      }
    }
  } finally {
    await browser.close();
  }

  const allPassed = viewportResults.every((r) => r.passed);
  const totalChecks = viewportResults.length;
  const passedChecks = viewportResults.filter((r) => r.passed).length;

  console.log(`\n📊 UI E2E 守門結果：${passedChecks}/${totalChecks} 項通過`);
  if (!allPassed) {
    console.error('❌ UI E2E 自動化守門未通過，請先修正上方異常再發版。');
    process.exit(1);
  }
  console.log('🎉 全部雙視窗零遮擋與零 Console/CSP 報錯斷言 PASS！');
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error('❌ audit-ui-e2e 執行失敗：', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
