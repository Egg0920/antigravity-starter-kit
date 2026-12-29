# Antigravity 工作區核心規範

## 1. 核心鐵律
- **單一事實來源**：專案分級、Port 與健康端點（`active-cloud` 統一 `/api/health` 回 `200`）以 [workspace-registry.example.json](./workspace-registry.example.json)（複製為 `workspace-registry.json`）為準；查單案：`npm run ops:info -- <project>`。
- **封存保護**：`tier: "archived"` 或 `readOnly: true` 禁改或部署（`npm run verify` 守門）。
- **密鑰安全**：Cloud Run 用 `--update-env-vars`（禁 `--set-env-vars`）；禁跨專案讀 `.env` 或追蹤真實密鑰。
- **開工去重鎖**：讀大量檔或改碼前必先 `node scripts/task-dedup-lock.mjs claim --repo <repo> --task "<摘要>" --scopes "<前綴>"`；衝突（`exit 2`）禁探索或改檔，立即回報中止原因（時間、PID、範圍）並結束；收工必 `release`。
- **全天候自動續跑**：遇額度耗盡（429/Quota）即寫入斷點與 `resetAt` 至 `.ai/HANDOFF.md`、`.ai/audit-checkpoint.json` 與 `.ai/resume-schedule.json`，到期由 `scripts/auto-resume.mjs` 自動開乾淨新視窗接續（禁等「繼續」）。
- **放行白名單與硬阻斷**：自動續跑預設 `autoApproveResume: true`（除非 `requireManualConfirm: true`），編譯、測試、平滑重啟與 `git commit/push origin main` 免確認；硬阻斷 `git push --force`/`-f`、清庫（`DROP`/`TRUNCATE`/無條件 `DELETE`）與 `rm -rf /`、`~`、`*`；連敗 > 3 次轉 `paused_manual`。

## 2. 寫碼紀律與邊界
- **Think Before Coding**：動手前先列假設與取捨；無破壞性缺口即推進。
- **Surgical Changes**：只寫最少必要程式、僅改相關行並維持原風格；禁順手重構或刪舊碼。
- **測試把關**：只測可觀察契約，禁測實作細節或假陽性；測試資料採動態日期。
- **文件同步與預覽**：細則見 `docs/rules/OPS_AND_QUEUE_PROTOCOL.md`；部署且驗收通過後，清理暫存測試伺服器並確認 Port 釋放。

## 3. 驗證
- 同錯第二次出現先加自動檢查再修；重複修復走 AST 腳本（`npm run codemod:dry` / `verify:fix`）。
- `npm run verify` 自動守門（封存保護、禁 `--set-env-vars`、`GEMINI <= 3.5KB`、`HANDOFF <= 4KB`、`docs/spec.md` 不得忽略）。
- 結案前附實際執行證據；未驗證處直說。

## 4. 上下文與防幻覺
- 優先讀 `docs/overview.md` 與 `docs/spec.md`；終端機禁 `$(...)` 與反引號，長輸出加 `| tail -n 30`。
- 改核心框架（Next.js/React/Tailwind/`@google/genai`/Zod/`better-sqlite3`/Cloud Run）前先核對 `package.json` 版本與最新規格。

## 5. 按需規範索引
[ROUTING](docs/rules/AGENT_ROUTING_AND_GUARDRAILS.md)｜[DEPLOY](docs/rules/DEPLOY_AND_ROLLBACK.md)｜[TEST](docs/rules/TESTING_STRATEGY.md)｜[DB_API](docs/rules/DB_AND_API_STANDARDS.md)｜[OPS](docs/rules/OPS_AND_QUEUE_PROTOCOL.md)｜[BASELINE](docs/rules/NEW_PROJECT_BASELINE.md)｜[M4](docs/rules/M4_RESOURCE_AND_CONCURRENCY.md)｜[PERF](docs/rules/FRONTEND_PERF_BUDGET.md)｜[A11Y](docs/rules/COMPLIANCE_AND_A11Y_CHECKLIST.md)｜[RED_TEAM](docs/rules/RED_TEAM_AUDIT_TEMPLATE.md)

## 內版結案與批次部署（Local-First, Batch Deploy）
預設僅本地驗收（`tsc`+`build`、Playwright 雙主題×雙視口）、清暫存進程、`commit` 並 `push origin main`；禁預設 `deploy:bg`。僅明確收到「進版／批次上線」才批次發布。詳見 [LOCAL_FIRST_BATCH_DEPLOY.md](docs/rules/LOCAL_FIRST_BATCH_DEPLOY.md)。
