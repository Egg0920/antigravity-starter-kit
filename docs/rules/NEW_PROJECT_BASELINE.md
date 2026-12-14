# 新專案自動初始化與維運接入基線

> 本文件為按需載入模組，僅於 `<WORKSPACE_ROOT>` 建立新正式 Web／服務專案（排除實驗沙盒）時讀取。

## 1. 必備標準接點
- **健康檢查與錯誤上報**：
  - `src/app/api/health/route.ts`：回傳 HTTP `200` JSON（`{ ok: true }`）。
  - `src/instrumentation.ts` 與 `src/lib/incidentReporter.ts`：優先讀取 `INCIDENT_REPORT_URL` 與 `INCIDENT_WEBHOOK_SECRET`（未設定時安全降級），所有回傳 `500` 的 API 路由 `catch` 區塊皆須呼叫 `reportServerIncident` 接入軌道 B 佇列。
- **容器包體與成本熔斷**：
  - `next.config.*` 啟用 `output: 'standalone'`、`productionBrowserSourceMaps: false` 並設定 `outputFileTracingExcludes` 排除無關編譯依賴。
  - `.dockerignore` 排除 `.git`、`.next/cache`、`node_modules`、`docs`、`*.md`、測試與備份檔。
  - 非 `root` 執行之 `Dockerfile`。
  - `deploy-cloudrun.sh`：必帶 `--max-instances 1`、`--timeout 60`（爬蟲／長任務為 `120`），且嚴守 `--update-env-vars`。
- **外部請求與 SQLite 並發**：
  - 所有對外 `fetch()` 設定 `AbortSignal.timeout()`（`8s–15s`）。
  - SQLite 初始化必設 `PRAGMA journal_mode = WAL;`（支援 `SQLITE_JOURNAL_MODE=DELETE` 供 GCS FUSE 切換）、`PRAGMA busy_timeout = 5000;`、`PRAGMA foreign_keys = ON;`。

## 2. 單一事實來源登記
- 初始化完成後，同步將專案名稱、分級（預設 `active-cloud` 且 `localReadyOnly: true`）、本機 Port 與健康路徑寫入 [workspace-registry.json](../../workspace-registry.json)。
- 未收到開發者手動發版指令前，嚴禁執行 Cloud Run 部署。

## 3. 例外判斷與錯誤邊界（Error Boundaries & Defensive Parsing）
- **Next.js 必備錯誤與 404 頁面**：所有公開 Next.js 專案必備 `src/app/global-error.tsx`、`src/app/error.tsx` 與 `src/app/not-found.tsx`，採用低飽和樸素介面並提供「重新載入／返回首頁」按鈕，**嚴禁對外暴露 Stack Trace 或內部錯誤堆疊**。
- **局部互動區隔離**：複雜互動區（Canvas / WebGL / 互動舞台 / 第三方元件）必須包覆獨立 React `ErrorBoundary`，確保局部執行期崩潰不影響頂部導覽列與全站切換。
- **防禦式解析與本機存檔自動修復**：所有 `localStorage` 讀取、`JSON.parse` 與外部輸入必須包覆 `try/catch` 與預設值回退；偵測到損壞或非法格式的本機存檔時，自動安全清除重置為預設值，嚴禁白屏。

## 4. 服務故障備援與優雅降級（Graceful Degradation & Fail-Safe）
- **逾時上限與非關鍵寫入降級**：外部請求與非核心資料庫查詢必須設定逾時上限（`3～5 秒` `AbortSignal.timeout`）；非關鍵寫入（如遙測統計、頁面瀏覽紀錄）失敗時靜默記錄並放行，嚴禁阻斷核心互動或頁面渲染。
- **故障回退與 WebGL 恢復**：資料庫或上游服務暫時不可用時，優先回傳安全預設清單或靜態快取資料並顯示低調提示條，避免整站 `500`/`503` 癱瘓；WebGL 場景須監聽 `webglcontextlost` 提供恢復或降級提示。

## 5. 技術型 SEO 標準（Technical SEO Baseline）
- **爬蟲索引與動態 Meta**：每個公開專案必備動態 `src/app/sitemap.ts`、`src/app/robots.ts`（封鎖 `/admin`、`/api/admin/`、`/api/internal/`）與動態 `generateMetadata`（含 `alternates.canonical`、`openGraph` 與 `twitter` card）。
- **SSR 首屏語意與結構化資料**：互動頁首屏 HTML（SSR）必須包含語意化 `<h1>`、純文字簡介與對應 `JSON-LD`（如 `VideoGame` / `SoftwareApplication` / `WebSite`），確保搜尋引擎無需執行複雜 JS 即可完整索引。

## 6. 一鍵開新專案腳手架（`npm run new:project`）
- 零 Token 耗用本地 CLI：於工作區根目錄執行
  ```bash
  npm run new:project -- <project-name> --port=<port>
  ```
  （可加 `--dry-run` 僅預覽將建立的檔案與註冊項目，不寫入磁碟）。
- 自動建立符合本基線的 Next.js 15 標準骨架（含預設關閉 `productionBrowserSourceMaps` 與安全標頭的 `next.config.ts`、基礎反爬蟲 `middleware.ts`、`/api/health`、`error.tsx` / `global-error.tsx` / `not-found.tsx`、`robots.ts`、`sitemap.ts`、`/privacy` 與 `/terms` 基礎頁、`.env.example`），並自動登記進 `workspace-registry.json`（預設 `active-local`）。
