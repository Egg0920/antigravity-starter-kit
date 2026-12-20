# 新專案自動初始化與維運接入基線

> 本文件為按需載入模組，僅於 `<WORKSPACE_ROOT>` 建立新正式 Web／服務專案（排除 `test-playground`）時讀取。

## 1. 必備標準接點（參考 `craftlab-portfolio`）
- **健康檢查與錯誤上報**：
  - `src/app/api/health/route.ts`：回傳 HTTP `200` JSON（`{ ok: true }`）。
  - `src/instrumentation.ts` 與 `src/lib/incidentReporter.ts`：優先讀取 `INCIDENT_REPORT_URL` 與 `INCIDENT_WEBHOOK_SECRET`（未設定時安全降級），所有回傳 `500` 的 API 路由 `catch` 區塊皆須呼叫 `reportServerIncident` 接入軌道 B 佇列。
- **容器包體與成本熔斷**：
  - `next.config.*` 啟用 `output: 'standalone'` 並設定 `outputFileTracingExcludes` 排除無關編譯依賴。
  - `.dockerignore` 排除 `.git`、`.next/cache`、`node_modules`、`docs`、`*.md`、測試與備份檔。
  - 非 `root` 執行之 `Dockerfile`。
  - `deploy-cloudrun.sh`：必帶 `--max-instances 1`、`--timeout 60`（爬蟲／長任務為 `120`），且嚴守 `--update-env-vars`。
- **外部請求與 SQLite 並發**：
  - 關鍵上游 API 對外 `fetch()` 設定 `AbortSignal.timeout()`（`8s–15s`）；非關鍵或前端遙測請求設定 `3s–5s`。
  - SQLite 初始化必先設 `PRAGMA busy_timeout = 5000;`，再設 `PRAGMA journal_mode = WAL;`（支援 `SQLITE_JOURNAL_MODE=DELETE` 供 GCS FUSE 切換）與 `PRAGMA foreign_keys = ON;`。

## 2. 單一事實來源登記
- 初始化完成後，同步將專案名稱、分級（預設 `active-cloud` 且 `localReadyOnly: true`）、本機 Port 與健康路徑寫入 [workspace-registry.json](../../workspace-registry.json)。
- 未收到開發者手動發版指令前，嚴禁執行 Cloud Run 部署。

## 3. 例外判斷與錯誤邊界（Error Boundaries & Defensive Parsing）
- **Next.js 必備錯誤與 404 頁面**：所有公開 Next.js 專案必備 `src/app/global-error.tsx`、`src/app/error.tsx` 與 `src/app/not-found.tsx`，採用低飽和樸素介面並提供「重新載入／返回首頁」按鈕，**嚴禁對外暴露 Stack Trace 或內部錯誤堆疊**。
- **局部互動區隔離**：複雜互動區（Canvas / WebGL / 遊戲舞台 / 第三方元件）必須包覆獨立 React `ErrorBoundary`，確保局部執行期崩潰不影響頂部導覽列與全站切換。
- **防禦式解析與本機存檔自動修復**：所有 `localStorage` 讀取、`JSON.parse` 與外部輸入必須包覆 `try/catch` 與預設值回退；偵測到損壞或非法格式的本機存檔時，自動安全清除重置為預設值，嚴禁白屏。

## 4. 服務故障備援與優雅降級（Graceful Degradation & Fail-Safe）
- **逾時上限與非關鍵寫入降級**：非關鍵外部請求、前端遙測與非核心資料庫查詢必須設定短逾時上限（`3s–5s` `AbortSignal.timeout`，關鍵上游 API 依第一節上限為 `8s–15s`）；非關鍵寫入（如遙測統計、頁面瀏覽紀錄）失敗時靜默記錄並放行，嚴禁阻斷核心遊玩或頁面渲染。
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
- 自動建立符合本基線的 Next.js 15 標準骨架（含預設關閉 `productionBrowserSourceMaps` 與安全標頭的 `next.config.ts`、基礎反爬蟲 `middleware.ts`、`/api/health`、`error.tsx` / `global-error.tsx` / `not-found.tsx`、`robots.ts`、`sitemap.ts`、`/privacy` 與 `/terms` 基礎頁、`.env.example`，以及內建 `verify` 與 `verify:full` 驗收指令的 `package.json`），並自動登記進 `workspace-registry.json`（預設 `active-local` 且標記 `localReadyOnly: true`，待手動指令再部署）。

## 7. 分層一鍵驗收指令（`npm run verify` / `npm run verify:full`）
- **日常快速版（`npm run verify`）**：
  - 主工作區執行 `npm run verify`（或指定專案 `npm run verify -- --project=<name>`），於子專案內可直接執行 `npm run verify`。
  - 依序執行本機健康巡檢（`ops:status`）與目標專案之 `npx tsc --noEmit` + `npm run build`；不啟動瀏覽器或長時壓測，確保日常秒級／十秒級完成。
- **發版完整版（`npm run verify:full`）**：
  - 主工作區執行 `npm run verify:full -- --project=<name>`（或於子專案內直接執行 `npm run verify:full`）。
  - 自動執行 `verify` → 避開已佔用 Port 背景啟動本機預覽服務並等待 `/api/health` 就緒 → 依序執行冒煙與併發壓測（`test:prod --url=...`）及跨視口弱網檢查（優先呼叫專案專屬 `verify:rwd`，無專屬腳本時使用主工作區通用 `scripts/verify-rwd.mjs`）→ 透過 `try / finally` 確保無論成功或失敗皆乾淨終止暫時啟動的預覽子行程（不誤殺既有服務）。
- **既有線上發版狀態核對**：保留 `npm run verify:release`（及 `verify:dry`）對應 `scripts/verify-release.mjs`。

## 8. 高訊噪比測試與驗證規範（High-Signal Testing & Audit Rules）
- **新增／修改測試前的 4 題把關**：
  1. 這個測試保護哪一個可觀察行為或公開契約（API／回傳值／狀態轉移）？
  2. 哪一種真實退化（Regression）會讓它失敗？
  3. 為什麼現有的 `tsc`、`build` 或既有測試抓不到這個問題？
  4. 是否會迫使生產程式碼開出「無生產端呼叫者」的測試接縫（test-only seam）？
- **禁寫垃圾測試模式（黑名單）**：
  - 禁止斷言實作細節（如內部私有函式呼叫次數、內部暫存結構）而非外部可觀察行為。
  - 禁止自我比較／寫死假陽性（mock-tautologies，例如 mock 自己寫的回傳值再斷言等於該值）。
  - 禁止無斷言探針（只執行不驗證行為結果的低訊噪比樣板測試）。
  - 禁止無生產端呼叫者的 test-only export 死碼（若需測試，應透過公開介面驗證）。
- **測試修剪原則（Optimize for confidence, not line count）**：
  - 修剪目標是「最大化回歸信心與執行訊噪比」，而非單純追求刪除行數。
  - 執行測試瘦身時，須先設定明確的量化邊界（例如：「維持核心契約驗證全過，移除冗餘或重疊的實作細節測試」），確認驗證覆蓋不降級再行移除。
