#!/usr/bin/env node
/**
 * 通用跨視口 RWD 與 Slow 3G 弱網自動化驗證腳本
 * - 供沒有專屬 verify:rwd 腳本的 Next.js 專案復用
 * - 檢查 5 大極端視口：零 pageerror、零橫向溢出（scrollWidth <= innerWidth + 1）、CLS <= 0.1、圖片體積上限、行動觸控熱區與 <html lang>
 * - 以 CDP 模擬 Slow 3G（400 kbps / 150 kbps / RTT 400ms）確認首屏可於門檻內完成載入
 *
 * 用法：
 *   node scripts/verify-rwd.mjs --url http://127.0.0.1:3000
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const VIEWPORTS = [
  { name: 'iPhone SE 3', width: 375, height: 667, deviceScaleFactor: 2, isMobile: true },
  { name: 'Surface Duo 單屏', width: 540, height: 720, deviceScaleFactor: 2, isMobile: true },
  { name: 'Surface Duo 雙屏展開', width: 1114, height: 720, deviceScaleFactor: 2, isMobile: false },
  { name: 'Android 360x800', width: 360, height: 800, deviceScaleFactor: 2, isMobile: true },
  { name: 'Mac 1440x900', width: 1440, height: 900, deviceScaleFactor: 2, isMobile: false },
];

const SLOW_3G_MAX_MS = 20_000;
const CLS_MAX_THRESHOLD = 0.1;
const IMAGE_WARN_BYTES = 307_200; // 300 KB
const IMAGE_FAIL_BYTES = 512_000; // 500 KB
const MOBILE_TOUCH_MIN_PX = 32;
const MOBILE_TOUCH_CHECK_VIEWPORTS = new Set(['375x667', '360x800']);

function parseArgs(argv) {
  let url = '';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--url=')) {
      url = arg.slice('--url='.length).trim().replace(/\/+$/, '');
    } else if (arg === '--url' && argv[i + 1]) {
      url = argv[i + 1].trim().replace(/\/+$/, '');
      i += 1;
    }
  }
  return { url };
}

function loadPlaywright() {
  for (const name of ['playwright', 'playwright-core']) {
    try {
      return require(name);
    } catch {
      // 繼續尋找快取路徑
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
  try {
    return await pw.chromium.launch({ headless: true });
  } catch (err) {
    const fallback = findCachedChromium();
    if (!fallback) throw err;
    return await pw.chromium.launch({ headless: true, executablePath: fallback });
  }
}

async function main() {
  const { url } = parseArgs(process.argv.slice(2));
  if (!url) {
    console.error('❌ 請提供目標網址：node scripts/verify-rwd.mjs --url http://127.0.0.1:<port>');
    process.exit(1);
  }

  console.log(`\n📱 啟動通用 5 大視口 RWD 與 Slow 3G 弱網檢查：${url}`);
  const pw = loadPlaywright();
  const browser = await launchChromium(pw);

  let allPassed = true;
  try {
    // 1. 5 大極端視口橫向溢出、CLS、圖片體積、觸控熱區與語系防呆檢查
    for (const vp of VIEWPORTS) {
      const ctx = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        deviceScaleFactor: vp.deviceScaleFactor,
        isMobile: vp.isMobile,
      });
      const page = await ctx.newPage();
      const pageErrors = [];
      const imageSizeMap = new Map();
      page.on('pageerror', (e) => pageErrors.push(String(e)));

      // 預先注入 CLS 探針（排除使用者近期輸入引起的位移）
      await page.addInitScript(() => {
        window.__antigravityCls = 0;
        try {
          const observer = new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
              if (!entry.hadRecentInput) {
                window.__antigravityCls += entry.value || 0;
              }
            }
          });
          observer.observe({ type: 'layout-shift', buffered: true });
        } catch {
          // 瀏覽器不支援 layout-shift 時維持 0
        }
      });

      // 監聽頁面載入的 image/* 回應體積
      page.on('response', async (response) => {
        try {
          const headers = response.headers();
          const contentType = String(headers['content-type'] || '').toLowerCase();
          if (!contentType.startsWith('image/')) return;
          const reqUrl = response.url();
          let bytes = Number.parseInt(headers['content-length'] || '', 10);
          if (!Number.isFinite(bytes) || bytes <= 0) {
            const buf = await response.body().catch(() => null);
            bytes = buf ? buf.length : 0;
          }
          if (bytes > 0) {
            const prev = imageSizeMap.get(reqUrl) || 0;
            if (bytes > prev) imageSizeMap.set(reqUrl, bytes);
          }
        } catch {
          // 忽略已關閉或跨網域無法讀取 body 的回應
        }
      });

      const res = await page.goto(url, { waitUntil: 'networkidle', timeout: 30_000 });
      await page.waitForTimeout(300);
      const status = res ? res.status() : 0;
      const vpKey = `${vp.width}x${vp.height}`;
      const checkTouchTargets = MOBILE_TOUCH_CHECK_VIEWPORTS.has(vpKey);

      const metrics = await page.evaluate(({ shouldCheckTouch, minTouchPx }) => {
        const cls = Number((window.__antigravityCls || 0).toFixed(4));
        const htmlLang = (document.documentElement.getAttribute('lang') || '').trim();
        const smallTouchTargets = [];

        if (shouldCheckTouch) {
          const nodes = document.querySelectorAll('button, a, [role="button"]');
          for (const el of nodes) {
            const style = window.getComputedStyle(el);
            if (
              style.display === 'none' ||
              style.visibility === 'hidden' ||
              Number.parseFloat(style.opacity || '1') === 0 ||
              style.display === 'inline'
            ) {
              continue;
            }
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) continue;
            if (rect.width < minTouchPx || rect.height < minTouchPx) {
              const label =
                (el.getAttribute('aria-label') || el.textContent || el.tagName)
                  .replace(/\s+/g, ' ')
                  .trim()
                  .slice(0, 32) || el.tagName.toLowerCase();
              smallTouchTargets.push(
                `${el.tagName.toLowerCase()}[${label}](${Math.round(rect.width)}x${Math.round(rect.height)}px)`
              );
            }
          }
        }

        return {
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          cls,
          htmlLang,
          smallTouchTargets,
        };
      }, { shouldCheckTouch: checkTouchTargets, minTouchPx: MOBILE_TOUCH_MIN_PX });

      const overflow = metrics.scrollWidth > metrics.innerWidth + 1;
      const clsFailed = metrics.cls > CLS_MAX_THRESHOLD;
      const langMissing = metrics.htmlLang.length === 0;
      const imageWarns = [];
      const imageFails = [];
      for (const [imgUrl, bytes] of imageSizeMap.entries()) {
        const kb = (bytes / 1024).toFixed(1);
        if (bytes > IMAGE_FAIL_BYTES) {
          imageFails.push(`${imgUrl} (${kb} KB > 500 KB)`);
        } else if (bytes > IMAGE_WARN_BYTES) {
          imageWarns.push(`${imgUrl} (${kb} KB > 300 KB)`);
        }
      }

      const ok =
        status >= 200 &&
        status < 400 &&
        !overflow &&
        !clsFailed &&
        !langMissing &&
        imageFails.length === 0 &&
        pageErrors.length === 0;
      if (!ok) allPassed = false;

      console.log(
        `  ${ok ? '✅' : '❌'} ${vp.name.padEnd(18)} (${vp.width}x${vp.height}) | HTTP ${status} | 溢出=${overflow ? '是' : '否'} | CLS=${metrics.cls} (${clsFailed ? 'FAIL>0.1' : 'OK'}) | lang=${metrics.htmlLang || '缺漏'} | 圖超標=${imageFails.length}F/${imageWarns.length}W | 錯誤=${pageErrors.length}`
      );
      for (const item of imageFails) {
        console.error(`     ❌ [圖片過大 FAIL] ${item}`);
      }
      for (const item of imageWarns) {
        console.warn(`     ⚠️ [圖片體積告警] ${item}`);
      }
      if (checkTouchTargets && metrics.smallTouchTargets.length > 0) {
        console.warn(
          `     ⚠️ [行動觸控熱區 < ${MOBILE_TOUCH_MIN_PX}px] (${metrics.smallTouchTargets.length} 項): ${metrics.smallTouchTargets.slice(0, 6).join(', ')}${metrics.smallTouchTargets.length > 6 ? ' ...' : ''}`
        );
      }
      await ctx.close();
    }

    // 2. Slow 3G 弱網首屏載入檢查
    const slowCtx = await browser.newContext({
      viewport: { width: 375, height: 667 },
      deviceScaleFactor: 2,
      isMobile: true,
    });
    const slowPage = await slowCtx.newPage();
    const slowErrors = [];
    slowPage.on('pageerror', (e) => slowErrors.push(String(e)));

    const cdp = await slowCtx.newCDPSession(slowPage);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      downloadThroughput: (400 * 1024) / 8,
      uploadThroughput: (150 * 1024) / 8,
      latency: 400,
    });

    const t0 = Date.now();
    await slowPage.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    const elapsedMs = Date.now() - t0;
    const slowOk = elapsedMs <= SLOW_3G_MAX_MS && slowErrors.length === 0;
    if (!slowOk) allPassed = false;

    console.log(
      `  ${slowOk ? '✅' : '❌'} Slow 3G 首屏載入     (375x667) | 耗時=${elapsedMs}ms (門檻 <= ${SLOW_3G_MAX_MS}ms) | 錯誤=${slowErrors.length}`
    );
    await slowCtx.close();
  } finally {
    await browser.close();
  }

  console.log(`\n結果：${allPassed ? '✅ PASS（5 大視口與 Slow 3G 弱網皆通過）' : '❌ FAIL（偵測到版面溢出、錯誤或逾時）'}\n`);
  if (!allPassed) process.exit(1);
}

main().catch((err) => {
  console.error('❌ RWD 檢查執行失敗:', err?.message || err);
  process.exit(1);
});
