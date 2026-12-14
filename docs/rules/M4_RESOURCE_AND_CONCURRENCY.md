# Apple Silicon 16GB 多任務並行與資源控管規範

針對 16GB 統一記憶體本機開發環境（如 Apple Silicon M 系列筆電／桌機），避免多專案同時建置、測試與背景服務搶佔記憶體導致系統交換（Swap）過高或 OOM。

## 1. 並行任務上限
- **Next.js / TypeScript 建置與檢查**：同一時間最多執行 **1 個** `npm run build` 或 `npx tsc --noEmit`，禁止多個專案同時平行 build。
- **Dev Server**：本機同時開啟的開發伺服器建議不超過 **2 個**（例如 1 個前台 + 1 個測試/API），其餘專案用完即停。
- **Subagent / 腳本派工**：涉及大型檔案掃描或建置的子任務，避免同時啟動超過 **2 個**重型背景任務。

## 2. 記憶體與程序控管
- **Node.js 記憶體上限**：若單一建置出現記憶體吃緊，可於執行時加上 `NODE_OPTIONS="--max-old-space-size=4096"`，避免單一程序吃滿 16GB。
- **孤兒程序清理**：結束開發或測試後，若發現 `next-server`、`node` 或無頭瀏覽器（Chromium/Puppeteer/Playwright）殘留佔用記憶體，應主動釋放。
- **禁止全倉掃描**：嚴禁對 `node_modules/`、`.next/`、`dist/`、`build/`、`archived/` 進行搜尋或索引（已由 `.antigravityignore` 排除）。

## 3. 與工作區維運的搭配
- 批次巡檢或檢查請優先使用零 Token CLI：`npm run ops:status`、`npm run audit:all`、`npm run git:status`，避免同時開多個互動式檢查。
