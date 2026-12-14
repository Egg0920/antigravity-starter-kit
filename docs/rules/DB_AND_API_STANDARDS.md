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
- **外部呼叫、逾時與優雅降級**：外部請求與非核心查詢設定逾時上限（互動端點／遙測 `3s–5s` `AbortSignal.timeout`，長任務 `8s–15s`）與短期記憶體 `TTL Cache`；非關鍵寫入（如遙測統計）失敗時靜默記錄並放行，嚴禁阻斷核心操作。
- **防禦式解析與故障回退**：讀取資料庫 JSON 欄位、`localStorage` 或外部輸入一律包覆 `try/catch` 並提供預設值回退（損壞本機存檔自動重置）；資料庫或上游服務短暫不可用時，優先回傳安全預設清單或快取資料並附帶低調提示，避免整站 500/503；外部通知與第三方廣告 SDK 未設定時須安全降級。
- **公開寫入限流**：無需登入的公開寫入或高耗時端點須掛載 IP Rate Limit。
- **隔離測試**：SQLite 測試透過 `DATABASE_PATH` 指向暫存 `.db` 並於結束後刪除。

## 3. 後台雙因素驗證（Telegram OTP Gate）
- **強制雙因素驗證**：所有公開 Cloud Run 服務的 `/admin` 後台除基本密碼驗證外，必須支援「點擊發送 6 位數一次性驗證碼（OTP）至管理員 Telegram 機器人」，通過「密碼＋OTP」雙重驗證後方可簽發後台 Session Cookie，杜絕純密碼爆破風險。
- **安全參數與生命週期**：
  - 驗證碼使用密碼學安全亂數（`crypto.randomInt(100000, 999999)`）生成，有效期 **`5 分鐘`**，**單次使用即作廢**。
  - **發送冷卻**：同 IP／Session 發送冷卻 **`60 秒`**，避免濫發轟炸。
  - **錯誤鎖定**：連續驗證錯誤 **`5 次`** 自動鎖定 **`15 分鐘`**。
- **憑證隔離與本地降級**：嚴禁在程式碼或日誌中寫死或印出 `TELEGRAM_BOT_TOKEN` 與 `ADMIN_TELEGRAM_CHAT_ID`；若未設定環境變數（例如純本地開發測試），須安全回傳明確提示或僅允許透過 `SMOKE_TEST_SECRET` 內部自動化冒煙測試放行，不影響 `test:prod` 壓測。
