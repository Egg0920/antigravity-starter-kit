# Antigravity 工作區核心規範

## 1. 核心鐵律
- **單一事實來源**：專案分級、Port 與健康端點（`active-cloud` 統一 `/api/health` 回 `200` JSON）以 [workspace-registry.example.json](./workspace-registry.example.json)（首次使用請複製為 `workspace-registry.json`）為準，避免設定與文件脫節。
- **保護封存專案（`archived`）**：標記 `tier: "archived"` 或 `readOnly: true` 的專案禁改或部署，避免誤動舊系統。
- **環境變數與密鑰安全**：Cloud Run 一律用 `--update-env-vars`（`--set-env-vars` 會覆蓋清空其他環境變數）；禁跨專案讀 `.env` 或硬編碼金鑰進追蹤檔。
- **安全紅線**：禁止自動部署上線與執行毀滅性指令（`--force`、`git reset --hard`、`rm -rf`），避免未經確認破壞線上環境與本機歷史。

## 2. 寫碼紀律與邊界
- **假設透明與極簡外科**：動手前條列關鍵假設，只寫最少必要程式、僅改相關行，禁順手重構或未經同意 `npm install`。
- **護欄指標**：單次異動以 1–3 檔為原則（大規模重命名或明確核准重構可豁免）；同一錯誤連修 2 次未果先停損，避免越改越偏。
- **測試與部署紅線**：只測可觀察契約，禁刪減／放寬測試騙過綠燈；Cloud Run 須走 `--no-traffic` 預覽 Tag 與冒煙測試通過後才切流量；改前端必驗收四態與本機預覽。
- **文件同步（Doc-Sync）**：僅在新增指令、DB Schema、新環境變數、新目錄或架構異動時同步更新 `docs/rules/*.md`、`docs/overview.md` 或 `workspace-registry.json`；一般修 Bug 或 UI 微調豁免。

## 3. 驗證
- 同一個錯誤第二次出現時，先加一道可重複執行的自動檢查（測試、lint、型別檢查或腳本）擋住，再修這次的問題，因為文字提醒會被忘記、檢查不會。
- 回報完成前附上實際執行證據（測試輸出、截圖或指令結果）；還沒驗證的部分直接說還沒驗證。

## 4. 上下文與防幻覺
- 優先讀目標專案 `docs/overview.md` 與 `docs/spec.md`；終端機禁 `$(...)` 與反引號，長輸出加 `| tail -n 30`。
- 改寫核心框架或 Cloud Run 設定前，先核對 `package.json` 版本與官方最新規格，避免憑記憶寫出過期 API。

## 5. 按需規範索引
[AGENT_ROUTING_AND_GUARDRAILS.md](./docs/rules/AGENT_ROUTING_AND_GUARDRAILS.md)｜[DEPLOY_AND_ROLLBACK.md](./docs/rules/DEPLOY_AND_ROLLBACK.md)｜[TESTING_STRATEGY.md](./docs/rules/TESTING_STRATEGY.md)｜[DB_AND_API_STANDARDS.md](./docs/rules/DB_AND_API_STANDARDS.md)｜[OPS_AND_QUEUE_PROTOCOL.md](./docs/rules/OPS_AND_QUEUE_PROTOCOL.md)｜[NEW_PROJECT_BASELINE.md](./docs/rules/NEW_PROJECT_BASELINE.md)｜[M4_RESOURCE_AND_CONCURRENCY.md](./docs/rules/M4_RESOURCE_AND_CONCURRENCY.md)｜[FRONTEND_PERF_BUDGET.md](./docs/rules/FRONTEND_PERF_BUDGET.md)｜[COMPLIANCE_AND_A11Y_CHECKLIST.md](./docs/rules/COMPLIANCE_AND_A11Y_CHECKLIST.md)｜[RED_TEAM_AUDIT_TEMPLATE.md](./docs/rules/RED_TEAM_AUDIT_TEMPLATE.md)
