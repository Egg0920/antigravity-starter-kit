# Antigravity 工作區核心協作憲法（精簡版）

## 1. 三大鐵律（最高優先）
1. **單一事實來源**：專案分級、Port、健康端點（`active-cloud` 統一 `/api/health` 回 `200` JSON）與部署設定以 [workspace-registry.json](./workspace-registry.json) 為準。
2. **禁改封存專案 (`archived`)**：標記 `tier: "archived"` 或 `readOnly: true` 的專案嚴禁修改、註冊或部署。
3. **安全與高風險紅線**：Cloud Run 禁用 `--set-env-vars`（一律 `--update-env-vars`）；禁跨專案讀 `.env`、禁硬編碼金鑰或寫入追蹤檔；嚴禁 `--force`、`git reset --hard`、`rm -rf` 等高風險操作。

## 2. 寫碼護欄與自動化驗證紅線
- **假設透明與極簡外科**：不盲目猜測，多路徑取最簡方案並於回覆開頭條列假設；只寫最少必要程式，僅改任務相關行，禁順手重構無關檔或未經同意 `npm install`。
- **AI 代理護欄指標**：單次異動以 **1–3 個檔案**為限；同一錯誤**連續修 2 次即停損**，輸出根因與計畫交人工／高階模型接手。
- **高訊噪比測試把關**：僅測可觀察契約，禁測實作細節、自我比較假陽性或 test-only 匯出死碼。
- **藍綠部署與驗證紅線**：嚴禁透過刪減、跳過或放寬測試騙過綠燈；禁自動部署，Cloud Run 必走 `--no-traffic` 預覽 Tag 與冒煙測試通過後才切流量；改前端必驗收四態與本機預覽。
- **規格與文件同步（Doc-Sync）**：涉架構、指令、DB Schema、新環境變數或目錄時，結案必同步更新 `docs/rules/*.md`、`docs/overview.md` 或 `workspace-registry.json`（影響全局則附「外部 AI 交接摘要」更新段落；無異動則註記「無規範文件需同步」）。
- **收尾交卷格式**：結案精簡回覆，僅需條列：**異動檔案**、**驗證指令與結果**、**潛在風險**。

## 3. 上下文、終端機與防幻覺
- **先讀文件**：優先讀專案 `docs/overview.md` 與 `docs/spec.md`，禁掃 `node_modules`/`.next`/lockfile；架構異動同步更新 `docs/overview.md`。
- **終端機**：禁 `$(...)` 與反引號；長輸出加 `| tail -n 30` 或 `--limit=20`；收尾依驗證層級跑 `tsc --noEmit`、`lint`/`build` 或 `review:prep`。
- **文件與版本防幻覺**：修改核心框架或 Cloud Run 設定前，先核對 `package.json` 版本與官方最新規格，禁憑記憶編造 API。

## 4. 按需讀取模組化規範
- **代理分工與護欄**（多模組／停損切換前讀）：[AGENT_ROUTING_AND_GUARDRAILS.md](./docs/rules/AGENT_ROUTING_AND_GUARDRAILS.md)
- **藍綠部署與回滾**（部署／Schema 變更前必讀）：[DEPLOY_AND_ROLLBACK.md](./docs/rules/DEPLOY_AND_ROLLBACK.md)
- **分級驗證策略**（調整驗證層級前讀）：[TESTING_STRATEGY.md](./docs/rules/TESTING_STRATEGY.md)
- **DB/API 安全**：[DB_AND_API_STANDARDS.md](./docs/rules/DB_AND_API_STANDARDS.md)｜**維運與排單**：[OPS_AND_QUEUE_PROTOCOL.md](./docs/rules/OPS_AND_QUEUE_PROTOCOL.md)
- **新專案基線**：[NEW_PROJECT_BASELINE.md](./docs/rules/NEW_PROJECT_BASELINE.md)｜**本機資源控管**：[M4_RESOURCE_AND_CONCURRENCY.md](./docs/rules/M4_RESOURCE_AND_CONCURRENCY.md)
- **前端效能預算**：[FRONTEND_PERF_BUDGET.md](./docs/rules/FRONTEND_PERF_BUDGET.md)｜**合規與無障礙**：[COMPLIANCE_AND_A11Y_CHECKLIST.md](./docs/rules/COMPLIANCE_AND_A11Y_CHECKLIST.md)
