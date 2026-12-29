# Antigravity 工作區核心規範

## 1. 核心鐵律
- **單一事實來源**：分級/Port/健康端點以 [workspace-registry.example.json](./workspace-registry.example.json)（複製為 `workspace-registry.json`）為準；查單案：`npm run ops:info -- <project>`。
- **封存與密鑰**：`archived`/`readOnly` 禁改部署；Cloud Run 用 `--update-env-vars`（禁 `--set-env-vars`）；禁跨倉讀 `.env` 或追蹤密鑰。
- **開工去重鎖**：讀大量檔/改碼前必跑 `node scripts/task-dedup-lock.mjs claim --repo <repo> --task "<摘要>" --scopes "<前綴>"`；衝突(`exit 2`)即回報並結束；收工必 `release`。
- **自動續跑與放行**：遇 429/Quota 寫斷點與 `resetAt` 至 `.ai/HANDOFF.md`、`.ai/audit-checkpoint.json` 與 `.ai/resume-schedule.json`，由 `scripts/auto-resume.mjs` 自動喚醒；預設 `autoApproveResume: true`（編譯/測試/重啟/`commit`/`push origin main` 免確認），硬阻斷 `push --force`、清庫、`rm -rf /`、`~`、`*`；連敗>3轉 `paused_manual`。

## 2. 寫碼紀律與邊界
- **Think Before Coding**：先列假設與取捨，無破壞性缺口即推進。
- **Surgical Changes**：最少必要程式、維持原風格；禁順手重構或刪舊碼。
- **測試與預覽**：只測可觀察契約、用動態日期；驗收後清暫存並釋放 Port。細則見 `docs/rules/OPS_AND_QUEUE_PROTOCOL.md`。

## 3. 驗證
- 同錯重現先加自動檢查；重複修復走 AST（`npm run codemod:dry` / `verify:fix`）。
- `npm run verify` 守門（封存、禁 `--set-env-vars`、`GEMINI<=3.5KB`、`HANDOFF<=4KB`、禁忽略 `docs/spec.md`）。結案附證據。

## 4. 上下文與防幻覺
- 優先讀 `docs/overview.md` 與 `docs/spec.md`；終端機禁 `$(...)` 與反引號，長輸出 `| tail -n 30`。
- 改核心框架前核對 `package.json` 版本與最新規格。

## 5. 按需規範索引
[ROUTING](docs/rules/AGENT_ROUTING_AND_GUARDRAILS.md)｜[DEPLOY](docs/rules/DEPLOY_AND_ROLLBACK.md)｜[TEST](docs/rules/TESTING_STRATEGY.md)｜[DB_API](docs/rules/DB_AND_API_STANDARDS.md)｜[OPS](docs/rules/OPS_AND_QUEUE_PROTOCOL.md)｜[BASELINE](docs/rules/NEW_PROJECT_BASELINE.md)｜[M4](docs/rules/M4_RESOURCE_AND_CONCURRENCY.md)｜[PERF](docs/rules/FRONTEND_PERF_BUDGET.md)｜[A11Y](docs/rules/COMPLIANCE_AND_A11Y_CHECKLIST.md)｜[RED_TEAM](docs/rules/RED_TEAM_AUDIT_TEMPLATE.md)

## 內版結案與定時藍綠部署
預設本地驗收（`tsc`+`build`、Playwright）、清暫存並 `commit`/`push origin main`；每日 `07:00`/`19:00` 由 `scripts/auto-bluegreen-release.mjs` 自動檢測藍綠部署；三重跳過：活躍/續跑任務、不乾淨或未推送、`.ai/release-hold.json` 暫緩；通過自動更新 `release-status.json` 並推送。詳見 [LOCAL_FIRST_BATCH_DEPLOY.md](docs/rules/LOCAL_FIRST_BATCH_DEPLOY.md)。
