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
