# 新專案自動初始化與維運接入基線

> 本文件為按需載入模組，僅於 `<WORKSPACE_ROOT>` 建立新正式 Web／遊戲／服務專案（排除 `test-playground`）時讀取。所有新專案出生第一天即須符合以下 90 分資安、效能與治理基準線。

## 1. 執行環境、依賴與容器基線
- **Node.js 與 Docker LTS**：
  - `package.json` 必設 `"engines": { "node": ">=22.0.0 <26.0.0" }`。
  - `Dockerfile` 預設採 `FROM node:24-slim` 多階段建置、非 `root`（`USER node`）執行，並設定 `ENV SQLITE_JOURNAL_MODE=DELETE`（供雲端 FUSE 掛載）。
  - `.dockerignore` 排除 `.git`、`.next/cache`、`node_modules`、`docs`、`*.md`、`.env*` 與 `*.db`。
- **Zod v4 驗證規範**：
  - 若使用 `zod`，鎖定 `"zod": "^4.6.6"`；驗證錯誤一律讀取 `parsed.error.issues`，**嚴禁使用已棄用的 `.flatten()`**。
- **依賴漏洞 90 天到期豁免格式（`docs/audit-allowlist.json`）**：
  - 僅限鎖死於上游主版且無實際利用面之 High/Critical 依賴漏洞可納管，每筆最長 90 天；超過 `expiresAt` 或出現未登記漏洞將立即觸發 `npm run audit:monthly` FAIL：
    ```json
    {
      "schemaVersion": 1,
      "entries": [
        {
          "advisoryId": "GHSA-xxxx-xxxx-xxxx",
          "package": "package-name",
          "reason": "鎖死原因與風險評估說明",
          "reviewedAt": "YYYY-MM-DD",
          "expiresAt": "YYYY-MM-DD"
        }
      ]
    }
    ```
- **文件版控追蹤**：
  - `docs/spec.md` 與 `docs/overview.md` 出生即受 Git 追蹤，**嚴禁於 `.gitignore` 忽略 `docs/spec.md`**（`check-guardrails.mjs` 自動守門）。

## 2. 安全標頭、健康檢查與容器成本熔斷
- **完整 6 項安全標頭與建置設定（`next.config.ts`）**：
  - 必設 `poweredByHeader: false`、`productionBrowserSourceMaps: false`、`compress: true`、`output: 'standalone'` 及 `outputFileTracingExcludes`。
  - `headers()` 之 `source: '/:path*'` 必含完整 6 項標頭（`npm run codemod:dry` 自動檢查，已自訂更嚴格 CSP 者保留原值不覆蓋）：
    1. `X-Content-Type-Options: nosniff`
    2. `X-Frame-Options: SAMEORIGIN`
    3. `Referrer-Policy: strict-origin-when-cross-origin`
    4. `Permissions-Policy: camera=(), microphone=(), geolocation=()`
    5. `Strict-Transport-Security: max-age=31536000; includeSubDomains`
    6. `Content-Security-Policy: object-src 'none'; base-uri 'self'; frame-ancestors 'self'`（可依業務收緊）
- **健康檢查與錯誤上報**：
  - `src/app/api/health/route.ts` 強制包含 `export const dynamic = 'force-dynamic';` 並回傳 HTTP `200` JSON（`{ ok: true }`）。
  - `src/instrumentation.ts` 與 `src/lib/incidentReporter.ts` 優先讀取 `INCIDENT_REPORT_URL` 與 `INCIDENT_WEBHOOK_SECRET`（未設定時安全降級），所有 `500` API `catch` 區塊須呼叫 `reportServerIncident`。
- **雲端成本與部署紅線**：
  - `deploy-cloudrun.sh` 必帶 `--max-instances 1`、`--timeout 60`（爬蟲／長任務 `120`），且嚴守 `--update-env-vars`（禁 `--set-env-vars`）。
  - 未收到開發者手動發版指令前，嚴禁執行雲端部署；初始化須同步登記至 [workspace-registry.json](../../workspace-registry.json)（預設 `active-local` 且 `localReadyOnly: true`）。

## 3. IP 解析、反爬蟲與 SQLite 持久化限流
- **可信 Proxy IP 解析（`src/middleware.ts` & `src/lib/rateLimit.ts`）**：
  - 一律依 `TRUSTED_PROXY_HOPS`（預設 `1`）取 `x-forwarded-for` 最右側可信代理 IP（`parts[Math.max(0, parts.length - hops)]`）。
  - 正式環境（`NODE_ENV === 'production'`）**嚴禁回退讀取可偽造之 `x-real-ip`**。
- **7 大 AI 搜尋爬蟲白名單邊界**：
  - 放行正規搜尋引擎與 7 大 AI 搜尋爬蟲（`OAI-SearchBot`、`GPTBot`、`ChatGPT-User`、`PerplexityBot`、`Google-Extended`、`ClaudeBot`、`Applebot-Extended`）時，**嚴守 `!isApiPath && isReadMethod`（僅限非 `/api/` 之 `GET`/`HEAD` 頁面路由）**，防偽造 UA 繞過 API 限流。
- **限流記憶體防 OOM 與 SQLite 持久化**：
  - 記憶體限流 `buckets` 必設過期清理與 FIFO 驅逐上限（如 `MAX_BUCKETS = 2000`）。
  - 寫入型敏感端點（登入、表單送出、預約、AI 呼叫等）須落地 SQLite 持久化限流：時間戳欄位採 `BIGINT`（毫秒級 Epoch）、搭配 `BEGIN IMMEDIATE` 防競態，並於 DB 異常時 **Fail-Safe 降級至記憶體限流**（禁釀整站 `500`）。
- **外部請求與 SQLite 並發**：
  - 關鍵上游 API `fetch()` 設 `AbortSignal.timeout()`（`8s–15s`）；非關鍵或前端遙測設 `3s–5s`。
  - SQLite 初始化必先設 `PRAGMA busy_timeout = 5000;`，再設 `PRAGMA journal_mode = WAL;`（支援 `SQLITE_JOURNAL_MODE=DELETE`）與 `PRAGMA foreign_keys = ON;`。

## 4. 例外邊界、防白畫面護欄與優雅降級
- **錯誤與 404 頁面**：所有公開 Next.js 專案必備 `src/app/global-error.tsx`、`src/app/error.tsx` 與 `src/app/not-found.tsx`，嚴禁暴露 Stack Trace。
- **`ChunkLoadError` 自動修復護欄**：`src/app/global-error.tsx` 須偵測 `ChunkLoadError`／`Loading chunk ... failed`／`CSS_CHUNK_LOAD_FAILED`，並透過 `sessionStorage` 旗標執行**單次** `window.location.reload()` 防止發版後舊分頁白畫面（同時避免無限重載）。
- **局部隔離與防禦式解析**：Canvas／WebGL／遊戲舞台包覆獨立 `ErrorBoundary` 並監聽 `webglcontextlost`；所有 `localStorage` 與 `JSON.parse` 包覆 `try/catch` 與安全預設值重置。
- **非關鍵寫入降級**：遙測或非核心查詢失敗時靜默記錄放行，資料庫短暫異常優先回退安全預設清單。

## 5. 技術型 SEO、效能資產與 A11y 基線
- **Layout 與技術 SEO**：
  - `src/app/layout.tsx` 必設 `<html lang="zh-Hant">`、`export const viewport` 含 `viewportFit: 'cover'`、以及 `metadataBase` 與 `alternates.canonical`。
  - 公開專案必備動態 `src/app/sitemap.ts`、`src/app/robots.ts`（封鎖 `/admin`、`/api/admin/`、`/api/internal/`）與 SSR 首屏 `<h1>` 及逸出 `<`（`.replace(/</g, '\\u003c')`）之 `JSON-LD`。
- **圖片資產、視覺黃金標準與無障礙（A11y）**：
  - 全站視覺一律強制遵循工作區黃金標準（`.agents/rules/pm-frontend-ui.md`）：`h-16 sticky top-0 z-50` 頂欄（`w-9 h-9 rounded-xl bg-[#6D4AFF]/[0.12] border-[#6D4AFF]/30` 徽章 ＋ `font-mono font-bold tracking-wider uppercase` 品牌字標）、底部內嵌圓角表單卡片（禁右下角懸浮按鈕）、極簡單列頁尾（`© 2026 Egg STUDIO. All rights reserved.` ＋ `隱私權政策` / `服務條款`），優先複用 Token 與 Lucide 線性圖示，嚴禁另造風格不一的裝飾插圖。
  - 站內自託管圖檔一律轉為 WebP 且單檔 `<= 150KB`（避免壓垮行動 LCP 與容器體積）。
  - 所有互動按鈕與連結遵循 `min-h-[40px]`（至少 `40px` 行動觸控熱區）。
  - 所有表單控制項（`<input>`／`<textarea>`／`<select>`）必具對應 `<label htmlFor="...">`（或明確 `aria-label`），不得僅依賴 `placeholder`。

## 6. 一鍵開新專案腳手架（`npm run new:project`）
- 零 Token 本地 CLI（支援 `--dry-run`、`--out-dir=<path>` 與 `--no-register`）：
  ```bash
  npm run new:project -- <project-name> --port=<port>
  ```
- 原生生成完整 90 分基準骨架：含 `engines.node`、`zod@^4.6.6`（`src/lib/validation.ts`）、完整 6 項安全標頭 `next.config.ts`、`node:24-slim` `Dockerfile`、`TRUSTED_PROXY_HOPS` 與 7 大 AI 爬蟲白名單 `src/middleware.ts`、FIFO + SQLite `BIGINT` Fail-Safe 範本 `src/lib/rateLimit.ts`、`ChunkLoadError` 護欄 `src/app/global-error.tsx`、`force-dynamic` `/api/health`、`viewportFit: 'cover'` `layout.tsx`、`docs/spec.md` & `docs/overview.md`（受 Git 追蹤），並自動登記進 `workspace-registry.json`（`tier: "active-local"`, `localReadyOnly: true`）。

## 7. 分層驗收指令與高訊噪比測試規範
- **日常快速版（`npm run verify`）**：執行 `check-guardrails`（含封存保護、`--set-env-vars`、`force-dynamic`、middleware 白名單邊界、`GEMINI.md` / `HANDOFF.md` byte 上限、`docs/spec.md` 追蹤檢查）與目標專案 `tsc --noEmit` + `next build`。
- **發版完整版（`npm run verify:full -- --project=<name>`）**：依序執行 `verify` → 避開佔用 Port 啟用本機預覽 → `test:prod` 壓測 → `verify-rwd.mjs`（含 4 項 A11y 探針與 WebKit 冒煙）→ `try/finally` 乾淨結束預覽行程。
- **既有專案自動補齊與月檢**：`npm run codemod:dry` / `codemod:apply`（含 6 項安全標頭）與 `npm run audit:monthly`（5 項唯讀健檢＋`docs/audit-allowlist.json` 到期核對）。
- **測試把關 4 題與黑名單**：新增測試須驗證公開契約與真實退化、不迫使開 test-only seam；禁測實作細節、禁 mock 自我比較假陽性、禁無斷言探針、禁無生產呼叫者之 test-only export。
