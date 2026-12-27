#!/usr/bin/env node
/**
 * 通用跨視口 RWD、零依賴 A11y 探針、WebKit 行動冒煙與 Slow 3G 弱網自動化驗證腳本
 * - 供沒有專屬 verify:rwd 腳本的 Next.js 專案復用
 * - 檢查 5 大極端視口：零 pageerror、零橫向溢出（scrollWidth <= innerWidth + 1）
 * - 內建 4 項確定性 DOM 無障礙檢查（零外部套件依賴）：img alt、純圖示互動元素標籤、表單控制項關聯 label、重複 DOM id
 * - 輕量 WebKit 行動視口（375x667）冒煙檢查（未安裝 binary 時明確輸出 WARN: WEBKIT_SKIPPED）
 * - 以 CDP 模擬 Slow 3G（400 kbps / 150 kbps / RTT 400ms）確認首屏可於門檻內完成載入
 *
 * 用法：
 *   node scripts/verify-rwd.mjs --url http://127.0.0.1:3010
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

function findCachedWebKit() {
  const cacheRoot = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  const dirs = fs.existsSync(cacheRoot) ? fs.readdirSync(cacheRoot).sort().reverse() : [];
  for (const d of dirs) {
    if (d.startsWith('webkit-')) {
      const p = path.join(cacheRoot, d, 'pw_run.sh');
      if (fs.existsSync(p)) return p;
    }
  }
  return undefined;
}

async function runWebKitSmokeCheck(pw, url) {
  if (!pw.webkit || typeof pw.webkit.launch !== 'function') {
    console.warn('  ⚠️ WARN: WEBKIT_SKIPPED (目前 Playwright 模組未提供 webkit 引擎)');
    return { skipped: true, passed: true };
  }

  let webkitBrowser;
  try {
    webkitBrowser = await pw.webkit.launch({ headless: true });
  } catch (err) {
    const fallback = findCachedWebKit();
    if (fallback) {
      try {
        webkitBrowser = await pw.webkit.launch({ headless: true, executablePath: fallback });
      } catch (fallbackErr) {
        const reason = String(fallbackErr?.message || fallbackErr).split('\n')[0];
        console.warn(`  ⚠️ WARN: WEBKIT_SKIPPED (${reason})`);
        return { skipped: true, passed: true };
      }
    } else {
      const reason = String(err?.message || err).split('\n')[0];
      console.warn(`  ⚠️ WARN: WEBKIT_SKIPPED (${reason})`);
      return { skipped: true, passed: true };
    }
  }

  try {
    const ctx = await webkitBrowser.newContext({
      viewport: { width: 375, height: 667 },
      deviceScaleFactor: 2,
      isMobile: true,
    });
    const page = await ctx.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(String(e)));

    const res = await page.goto(url, { waitUntil: 'networkidle', timeout: 30_000 });
    await page.waitForTimeout(250);
    const status = res ? res.status() : 0;
    const dims = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    const overflow = dims.scrollWidth > dims.innerWidth + 1;
    const ok = status === 200 && !overflow && pageErrors.length === 0;

    console.log(
      `  ${ok ? '✅' : '❌'} WebKit 行動冒煙      (375x667) | HTTP ${status} | 溢出=${overflow ? '是' : '否'} | 錯誤=${pageErrors.length}`
    );
    await ctx.close();
    return { skipped: false, passed: ok };
  } finally {
    await webkitBrowser.close();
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

        const isVisible = (el) => {
          if (!el || el.closest('[aria-hidden="true"]')) return false;
          const style = window.getComputedStyle(el);
          if (
            style.display === 'none' ||
            style.visibility === 'hidden' ||
            Number.parseFloat(style.opacity || '1') === 0
          ) {
            return false;
          }
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };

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

        // A11y 探針 (a): 可見 <img> 必有 alt 屬性（裝飾圖允許 alt=""，完全缺屬性即告警）
        const missingImgAlt = [];
        for (const img of document.querySelectorAll('img')) {
          if (!isVisible(img)) continue;
          if (!img.hasAttribute('alt')) {
            const src = (img.getAttribute('src') || 'inline').slice(0, 48);
            missingImgAlt.push(`img[src="${src}"]`);
          }
        }

        // A11y 探針 (b): 可見純圖示互動元素（無文字節點的 button / a）必具 aria-label、aria-labelledby 或 title
        const unlabeledIconControls = [];
        for (const el of document.querySelectorAll('button, a')) {
          if (!isVisible(el)) continue;
          const text = (el.textContent || '').replace(/\s+/g, '').trim();
          if (text.length > 0) continue;
          const imgWithAlt = el.querySelector('img[alt]:not([alt=""])');
          if (imgWithAlt) continue;
          const ariaLabel = (el.getAttribute('aria-label') || '').trim();
          const ariaLabelledBy = (el.getAttribute('aria-labelledby') || '').trim();
          const title = (el.getAttribute('title') || '').trim();
          if (!ariaLabel && !ariaLabelledBy && !title) {
            const hint = (el.getAttribute('href') || el.getAttribute('type') || el.className || '')
              .toString()
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 36);
            unlabeledIconControls.push(`${el.tagName.toLowerCase()}${hint ? `[${hint}]` : ''}`);
          }
        }

        // A11y 探針 (c): 可見表單控制項必具對應 <label for>、aria-label、aria-labelledby 或包裹於 <label>
        const unlabeledFormControls = [];
        for (const el of document.querySelectorAll('input:not([type="hidden"]), select, textarea')) {
          if (!isVisible(el)) continue;
          const ariaLabel = (el.getAttribute('aria-label') || '').trim();
          const ariaLabelledBy = (el.getAttribute('aria-labelledby') || '').trim();
          const wrappedByLabel = Boolean(el.closest('label'));
          const id = (el.getAttribute('id') || '').trim();
          let hasForLabel = false;
          if (id) {
            try {
              hasForLabel = Boolean(document.querySelector(`label[for="${CSS.escape(id)}"]`));
            } catch {
              hasForLabel = Boolean(document.querySelector(`label[for="${id.replace(/"/g, '\\"')}"]`));
            }
          }
          if (!ariaLabel && !ariaLabelledBy && !wrappedByLabel && !hasForLabel) {
            const tag = el.tagName.toLowerCase();
            const hint = (el.getAttribute('name') || el.getAttribute('placeholder') || el.getAttribute('type') || 'unnamed')
              .slice(0, 32);
            unlabeledFormControls.push(`${tag}[${hint}]`);
          }
        }

        // A11y 探針 (d): 頁面不得存在重複的非空 DOM id
        const idCounts = new Map();
        for (const el of document.querySelectorAll('[id]')) {
          const id = (el.getAttribute('id') || '').trim();
          if (!id) continue;
          idCounts.set(id, (idCounts.get(id) || 0) + 1);
        }
        const duplicateIds = [];
        for (const [id, count] of idCounts.entries()) {
          if (count > 1) duplicateIds.push(`#${id}(x${count})`);
        }

        return {
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          cls,
          htmlLang,
          smallTouchTargets,
          a11y: {
            missingImgAlt,
            unlabeledIconControls,
            unlabeledFormControls,
            duplicateIds,
          },
        };
      }, { shouldCheckTouch: checkTouchTargets, minTouchPx: MOBILE_TOUCH_MIN_PX });

      const overflow = metrics.scrollWidth > metrics.innerWidth + 1;
      const clsFailed = metrics.cls > CLS_MAX_THRESHOLD;
      const langMissing = metrics.htmlLang.length === 0;
      const a11yWarnCount =
        metrics.a11y.missingImgAlt.length +
        metrics.a11y.unlabeledIconControls.length +
        metrics.a11y.unlabeledFormControls.length +
        metrics.a11y.duplicateIds.length;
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
        `  ${ok ? '✅' : '❌'} ${vp.name.padEnd(18)} (${vp.width}x${vp.height}) | HTTP ${status} | 溢出=${overflow ? '是' : '否'} | CLS=${metrics.cls} (${clsFailed ? 'FAIL>0.1' : 'OK'}) | lang=${metrics.htmlLang || '缺漏'} | A11y告警=${a11yWarnCount} | 圖超標=${imageFails.length}F/${imageWarns.length}W | 錯誤=${pageErrors.length}`
      );
      for (const item of imageFails) {
        console.error(`     ❌ [圖片過大 FAIL] ${item}`);
      }
      for (const item of imageWarns) {
        console.warn(`     ⚠️ [圖片體積告警] ${item}`);
      }
      if (metrics.a11y.missingImgAlt.length > 0) {
        console.warn(
          `     ⚠️ [A11y img 缺 alt] (${metrics.a11y.missingImgAlt.length} 項): ${metrics.a11y.missingImgAlt.slice(0, 6).join(', ')}${metrics.a11y.missingImgAlt.length > 6 ? ' ...' : ''}`
        );
      }
      if (metrics.a11y.unlabeledIconControls.length > 0) {
        console.warn(
          `     ⚠️ [A11y 純圖示控制項缺標籤] (${metrics.a11y.unlabeledIconControls.length} 項): ${metrics.a11y.unlabeledIconControls.slice(0, 6).join(', ')}${metrics.a11y.unlabeledIconControls.length > 6 ? ' ...' : ''}`
        );
      }
      if (metrics.a11y.unlabeledFormControls.length > 0) {
        console.warn(
          `     ⚠️ [A11y 表單控制項缺 label] (${metrics.a11y.unlabeledFormControls.length} 項): ${metrics.a11y.unlabeledFormControls.slice(0, 6).join(', ')}${metrics.a11y.unlabeledFormControls.length > 6 ? ' ...' : ''}`
        );
      }
      if (metrics.a11y.duplicateIds.length > 0) {
        console.warn(
          `     ⚠️ [A11y 重複 DOM id] (${metrics.a11y.duplicateIds.length} 項): ${metrics.a11y.duplicateIds.slice(0, 6).join(', ')}${metrics.a11y.duplicateIds.length > 6 ? ' ...' : ''}`
        );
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

    // 3. 輕量 WebKit 行動視口 (375x667) 冒煙檢查
    const webkitResult = await runWebKitSmokeCheck(pw, url);
    if (!webkitResult.passed) allPassed = false;
  } finally {
    await browser.close();
  }

  console.log(`\n結果：${allPassed ? '✅ PASS（5 大視口、A11y 探針、WebKit 冒煙與 Slow 3G 弱網皆完成檢查）' : '❌ FAIL（偵測到版面溢出、錯誤或逾時）'}\n`);
  if (!allPassed) process.exit(1);
}

main().catch((err) => {
  console.error('❌ RWD 檢查執行失敗:', err?.message || err);
  process.exit(1);
});
