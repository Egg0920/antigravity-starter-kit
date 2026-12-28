# Antigravity 工作區核心規範

## 1. 核心鐵律
- **單一事實來源**：專案分級、Port 與健康端點（`active-cloud` 統一 `/api/health` 回 `200` JSON）以 [workspace-registry.example.json](./workspace-registry.example.json)（複製為 `workspace-registry.json`）為準；查單案用 `npm run ops:info -- <project>`。
- **保護封存專案（`archived`）**：`tier: "archived"` 或 `readOnly: true` 禁改或部署（`npm run verify` 自動守門）。
- **環境變數與密鑰安全**：Cloud Run 一律用 `--update-env-vars`（禁 `--set-env-vars`，`npm run verify` 自動守門）；禁跨專案讀 `.env` 或寫真實密鑰進追蹤檔。
- **安全紅線**：禁自動部署上線與毀滅性指令（`--force`、`git reset --hard`、`rm -rf`）。

## 2. 寫碼紀律與邊界
- **Think Before Coding**：動手前先列關鍵假設與取捨，有更簡解法直說；無破壞性缺口即直接推進。
- **Simplicity First & Surgical Changes**：只寫最少必要程式、僅改任務相關行並維持原風格；禁順手重構或刪舊碼，僅清本次孤立 import/變數。
- **測試把關**：只測可觀察契約，禁測實作細節或假陽性；測試資料採動態日期。
- **額度中斷自動續跑**：多步任務每完成一個原子步驟即落盤 `.agent/state/active-task.json`；額度恢復後由 `npm run auto-resume` 直接接續，禁止等使用者輸入「繼續」。
- **文件同步與前端預覽**：細則見 `docs/rules/OPS_AND_QUEUE_PROTOCOL.md`；正式部署且線上驗收通過後，必須終止本機暫存測試伺服器並確認 Port 釋放。

## 3. 驗證
- 同類錯誤第二次出現先加可重複自動檢查再修；確定性修復優先走零 Token AST（`npm run codemod:dry` / `npm run verify:fix`）。
- `npm run verify` 自動守門（封存保護、禁 `--set-env-vars`、`force-dynamic`、UA 白名單、`GEMINI <= 3.5KB`、`HANDOFF <= 4KB`、`docs/spec.md` 不得忽略）。
- 回報完成前附實際執行證據；未驗證處直說未驗證。

## 4. 上下文與防幻覺
- 優先讀 `docs/overview.md` 與 `docs/spec.md`；終端機禁 `$(...)` 與反引號，長輸出加 `| tail -n 30`。
- 改寫核心框架（Next.js/React/Tailwind/`@google/genai`/Zod/`better-sqlite3`/Cloud Run）前先核對 `package.json` 版本與最新規格。

## 5. 按需規範索引
[AGENT_ROUTING_AND_GUARDRAILS.md](docs/rules/AGENT_ROUTING_AND_GUARDRAILS.md)｜[DEPLOY_AND_ROLLBACK.md](docs/rules/DEPLOY_AND_ROLLBACK.md)｜[TESTING_STRATEGY.md](docs/rules/TESTING_STRATEGY.md)｜[DB_AND_API_STANDARDS.md](docs/rules/DB_AND_API_STANDARDS.md)｜[OPS_AND_QUEUE_PROTOCOL.md](docs/rules/OPS_AND_QUEUE_PROTOCOL.md)｜[NEW_PROJECT_BASELINE.md](docs/rules/NEW_PROJECT_BASELINE.md)｜[M4_RESOURCE_AND_CONCURRENCY.md](docs/rules/M4_RESOURCE_AND_CONCURRENCY.md)｜[FRONTEND_PERF_BUDGET.md](docs/rules/FRONTEND_PERF_BUDGET.md)｜[COMPLIANCE_AND_A11Y_CHECKLIST.md](docs/rules/COMPLIANCE_AND_A11Y_CHECKLIST.md)｜[RED_TEAM_AUDIT_TEMPLATE.md](docs/rules/RED_TEAM_AUDIT_TEMPLATE.md)

## 內版結案與批次雲端部署規範（Local-First, Batch Deploy）
預設僅做本地驗收（`tsc`+`build`、Playwright 雙主題×雙視口）、清暫存進程、`commit` 並 `push origin main`；**禁預設部署 `deploy:bg`**。僅明確收到「進版／批次上線」指令才批次發布。詳見 [LOCAL_FIRST_BATCH_DEPLOY.md](docs/rules/LOCAL_FIRST_BATCH_DEPLOY.md)。
