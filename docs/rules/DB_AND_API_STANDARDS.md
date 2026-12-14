# 資料庫、儲存與 API 安全邊界標準

> 本文件為按需載入模組，修改 SQLite Schema、本機 JSON 狀態檔或公開 API 路由時讀取。

## 1. SQLite 與 GCS FUSE 規範
- **必備 PRAGMA**：`PRAGMA busy_timeout = 5000;`、`PRAGMA foreign_keys = ON;`；高頻 `WHERE`／`ORDER BY` 建立 `CREATE INDEX IF NOT EXISTS`。
- **防競態唯一性約束**：名額、時段、短網址或帳號寫入必須在 Schema 建立 `UNIQUE` 約束並包在 `Transaction` 內。
- **防膨脹留存**：高頻寫入之 Log、Session、OTP 或流量追蹤表須內建過期清理邏輯。
- **Cloud Run 單實例與冪等遷移**：掛載 GCS FUSE 使用 SQLite 必鎖 `--max-instances=1`，啟動時執行冪等 `PRAGMA table_info` + `ALTER TABLE ADD COLUMN` 遷移。
- **本機 JSON 狀態檔**：一律採「寫入 `.tmp` → `fs.renameSync` 原子覆蓋」，並限制歷史陣列上限。

## 2. API 輸入防呆與外部呼叫
- **Zod 邊界**：公開 `POST`/`PUT` API 必用 Zod 驗證，字串加 `.max()`（一般 `≤ 200`、備註／內容 `≤ 2000`），陣列加 `.max(50)`。
- **外部呼叫與容錯**：設定 `Timeout`（`8s–15s`）與短期記憶體 `TTL Cache`；讀取資料庫 JSON 欄位一律 `try/catch`；外部通知與第三方廣告 SDK 未設定時須安全降級。
- **公開寫入限流**：無需登入的公開寫入或高耗時端點須掛載 IP Rate Limit。
- **隔離測試**：SQLite 測試透過 `DATABASE_PATH` 指向暫存 `.db` 並於結束後刪除。
