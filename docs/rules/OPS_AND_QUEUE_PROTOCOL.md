# 維運、發版、雙軌自癒與夜間排單規範

> 本文件為按需載入模組，執行發版、維運巡檢、雙軌自癒或斷點排單時讀取。

## 1. 狀態檢查與手動發版
- 線上與本機巡檢：優先讀取 `./workspace-registry.json`，並透過零 Token CLI 執行 `npm run ops:status`、`npm run audit:all`、`npm run git:status` 或 `npm run test:prod`。
- 手動發版原則：本機完成 `npx tsc --noEmit`、`npm run build` 與跨瀏覽器冒煙驗收後，再由開發者手動執行部署腳本（Cloud Run 一律強制 `--update-env-vars`，嚴禁 `--set-env-vars`），並將紀錄留存於 `logs/releases.jsonl` 與 `docs/RELEASE_LOG.md`。
- 外部網站部署完成後，必主動列出：可轉傳的**外網前台公開連結**（含主要更新區塊）與**外網後台連結**（如 `/admin`）。

## 2. 雙軌自動維運閉環
- **軌道 A（`config_or_infra`）**：由常駐監控服務每 5 分鐘巡檢，連續失敗即發送通知警報（附冷卻視窗）並零程式碼自動回滾 Cloud Run 舊版或拉起本機服務（0 Token）。
- **軌道 B（`module_bug`）**：平日零 Token 去重累積於 `logs/incident-queue.jsonl`，定時由自動化腳本依嚴重度與影響範圍分流模型，切 `hotfix/weekly-YYYYMMDD` 分支修復並寫入 `docs/HOTFIX_REPORT.md`；高風險保留現場標記 `needs_human`。

## 3. 夜間無人值守自動續跑佇列
- 遇配額不足須中斷時，將剩餘步驟、目標檔案與驗收指令原子寫入 `<WORKSPACE_ROOT>/task-queue/pending.json`（欄位：`id`、`title`、`projectPath`、`targetModel`、`prompt`、`createdAt`、`status: "pending"`、`retryCount: 0`、`lastError: ""`、`finishedAt: null`）。
- 使用者要求「排入佇列、暫不執行」時，僅寫入 `pending.json` 即結束，交由排程佇列執行器（FIFO）自動續跑。
