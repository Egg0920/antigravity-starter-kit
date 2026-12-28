## 內版結案與批次雲端部署規範（Local-First, Batch Deploy）

本範本預設採用「內版先結案、批次再上線」開發與部署流程。

### 1. 預設僅做「內版結案（Local-First）」
- 凡一般 UI 調整、文案修改、版型統一、功能微調等開發任務，**預設禁止自動執行 Cloud Run 雲端部署（`deploy:bg`）與線上全端探針（`audit:live` / `audit:ui`）**。
- 每個任務的標準結案終點為：
  1. 本地型別與編譯通過（`npx tsc --noEmit && npm run build`）。
  2. 本地 Playwright 雙主題（Light / Dark）× 雙視口（`1440×900` / `390×844`）功能與無溢位驗收通過。
  3. 終止所有本次啟動的暫存本機 HTTP / Next.js 測試進程並釋放 Port（僅保留常駐 LaunchAgent）。
  4. 將通過驗證的修改**直接提交（`git commit`）並推送至該倉庫遠端 `origin main`（內版結案）**，回報 Commit Hash 與修改摘要即可結束。

### 2. 僅在明確收到「進正式版 / 批次部署上線」指令時，才觸發雲端發布
- 當累積一批內版修改完成、並明確收到「進版」、「批次上線」、「部署到 Cloud Run」等指令時，才針對有異動的服務批次執行 `npm run deploy:bg -- --service <service>`、更新 `release-status.json` 並執行 `npm run audit:live` 與 `npm run audit:ui` 總驗收。
