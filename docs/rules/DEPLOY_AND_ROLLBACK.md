# Cloud Run 藍綠部署、資料庫相容與秒級回滾規範

> 本文件為按需載入模組，執行正式環境部署、Cloud Run 流量切換或資料庫 Schema 變更前**必須讀取**。

## 1. 部署前硬性檢查
- 確認專案已通過 L2（`npm run build` + `npm run audit:all`）與 L3 上線前檢查（詳見 [TESTING_STRATEGY.md](./TESTING_STRATEGY.md)）。
- 嚴禁自動部署：本機與預覽驗收完成前不得切換正式流量，發版由開發者手動觸發。
- 環境變數紅線：Cloud Run 一律使用 `--update-env-vars`，**嚴禁使用 `--set-env-vars`** 以免覆蓋既有線上密鑰。
- 記錄目前線上穩定 Revision 名稱（例如透過 `gcloud run services describe <service> --region=asia-east1`），作為回滾基準點。

## 2. Cloud Run 藍綠切換 SOP
每次正式上線必須遵循「無流量部署 → 預覽冒煙驗證 → 100% 切流」三步驟：

### Step 1：部署新 Revision（零流量 + 預覽 Tag）
```bash
gcloud run deploy <service> \
  --region=asia-east1 \
  --source=. \
  --no-traffic \
  --tag=canary
```
> 產出獨立預覽網址 `https://canary---<service>-<hash>.a.run.app`，完全不影響現行線上流量。

### Step 2：預覽環境健康檢查與冒煙測試
1. 確認預覽端點 `/api/health` 回傳 HTTP `200` 且 JSON 狀態正常。
2. 執行零依賴冒煙與併發驗證：
   ```bash
   npm run test:prod -- --url=https://canary---<service>-<hash>.a.run.app
   ```
3. 抽查預覽 Revision 的 Cloud Run 日誌，確認無未捕獲例外、5xx 或啟動異常。

### Step 3：驗證通過後切換 100% 流量
```bash
gcloud run services update-traffic <service> \
  --region=asia-east1 \
  --to-latest
```
- 若需精準指定版本，改用 `--to-revisions=<new-revision>=100`。
- 切流完成後再次確認正式網址 `/api/health` 為 `200`，並於發版紀錄留存外網前／後台連結。
- **部署正式版後自動清理本機測試進程（強制收尾）**：正式環境部署且線上全端驗收（`audit:live` / `audit:ui`）通過後，必須自動終止本次任務為了預覽或驗收而啟動的本機暫存 HTTP/Next.js 測試伺服器進程（並確認對應 Port 已釋放），僅保留系統常駐 LaunchAgent 服務，嚴禁將暫存測試伺服器遺留在背景佔用記憶體。

## 3. 資料庫向後相容原則（Expand & Contract）
藍綠切換期間與緊急回滾當下，**新舊兩個版本的應用程式可能會同時或先後存取同一份資料庫（SQLite / DB）**。因此所有 Schema 異動必採 Expand & Contract 兩階段演進：

1. **Expand（擴充階段 — 隨新功能上線）**
   - 僅允許新增可為 `NULL` 或具備明確 `DEFAULT` 值的欄位、新資料表或新索引。
   - **禁止**在同一次發布中執行 `DROP COLUMN`、`RENAME COLUMN`、`DROP TABLE` 或破壞舊版讀寫語意的欄位型別變更。
   - 執行重大遷移前，先以 `npm run backup:db` 建立 SQLite WAL 熱備份。
2. **Migrate / Dual-Write（過渡遷移 — 視需要）**
   - 若涉及欄位搬遷，先由應用層雙寫新舊欄位並以腳本補齊歷史資料，確保回滾至舊版仍可正常讀寫。
3. **Contract（收斂階段 — 獨立後續版本）**
   - 確認新版穩定運行、且已無回滾至舊版需求後，才於**下一個獨立版本**移除廢棄欄位或舊表。

## 4. 異常秒級回滾流程
切流後若出現 `/api/health` 異常、錯誤率上升、核心業務流程失敗或效能嚴重退化，立即執行秒級回滾：

```bash
gcloud run services update-traffic <service> \
  --region=asia-east1 \
  --to-revisions=<last-good-revision>=100
```

### 緊急應變兩大紅線
1. **禁止線上盲修**：故障發生時**先回滾止血，再於本機重現修復**；嚴禁在服務異常狀態下邊猜邊改程式直接重部署。
2. **禁止刪除穩定 Revision**：至少保留最近 **2–3 個已驗證穩定的 Revision**，嚴禁任意清理歷史穩定版本，確保任何時候都能秒級切回。
3. 回滾後確認正式端點 `/api/health` 恢復 `200`，並將事件摘要與受影響 Revision 記入 `logs/incident-queue.jsonl` 或發版紀錄。
