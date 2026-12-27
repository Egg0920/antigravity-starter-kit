# Antigravity 工作區核心規範

## 1. 核心鐵律
- **單一事實來源**：專案分級、Port 與健康端點（`active-cloud` 統一 `/api/health` 回 `200` JSON）以 [workspace-registry.example.json](./workspace-registry.example.json)（首次使用請複製為 `workspace-registry.json`）為準。
- **保護封存專案（`archived`）**：`tier: "archived"` 或 `readOnly: true` 禁改或部署（`npm run verify` 自動守門）。
- **環境變數與密鑰安全**：Cloud Run 一律用 `--update-env-vars`（禁 `--set-env-vars`，`npm run verify` 自動守門）；禁跨專案讀 `.env` 或寫真實密鑰進追蹤檔。
- **安全紅線**：禁自動部署上線與毀滅性指令（`--force`、`git reset --hard`、`rm -rf`）。

## 2. 寫碼紀律與邊界
- **Think Before Coding**：動手前先列關鍵假設與取捨，有更簡解法直說；無破壞性缺口即直接推進。
- **Simplicity First & Surgical Changes**：只寫最少必要程式、僅改任務相關行並維持原風格；禁順手重構或刪舊碼，僅清本次孤立 import/變數。
- **測試把關**：只測可觀察契約，禁測實作細節或假陽性；測試資料一律採動態日期。
- **文件同步（Doc-Sync）**：僅於新增指令、DB Schema、環境變數、新目錄或架構異動時同步 `docs/rules/*.md`、`docs/overview.md` 或 `workspace-registry.json`；一般修 Bug 或 UI 微調豁免。
- **前端預覽**：UI 異動後先本機預覽確認手機與桌面正常，再由開發者手動發版。

## 3. 驗證
- 同類錯誤第二次出現時，先加可重複執行的自動檢查擋住再修本次問題；確定性修復優先走零 Token AST 腳本（`npm run codemod:dry` / `npm run verify:fix`）。
- `npm run verify` 內建 `scripts/check-guardrails.mjs` 自動守門：封存專案保護、禁 `--set-env-vars`、未入冊目錄、`active-cloud` `/api/health` 強制 `force-dynamic`、`middleware.ts` UA 白名單限非 `/api/` 之 `GET`/`HEAD`、`GEMINI.md <= 3,500 bytes`。
- 回報完成前附實際執行證據（測試輸出、截圖或指令結果）；未驗證處直說未驗證。

## 4. 上下文與防幻覺
- 優先讀目標專案 `docs/overview.md` 與 `docs/spec.md`；終端機禁 `$(...)` 與反引號，長輸出加 `| tail -n 30`，錯誤日誌經 `scripts/lib/context-trimmer.mjs` 截斷（`<= 1,500` 字元）。
- 改寫核心框架（Next.js/React/Tailwind/`@google/genai`/Zod/`better-sqlite3`/Cloud Run）前先核對 `package.json` 版本與官方最新規格。

## 5. 按需規範索引
[AGENT_ROUTING_AND_GUARDRAILS.md](./docs/rules/AGENT_ROUTING_AND_GUARDRAILS.md)｜[DEPLOY_AND_ROLLBACK.md](./docs/rules/DEPLOY_AND_ROLLBACK.md)｜[TESTING_STRATEGY.md](./docs/rules/TESTING_STRATEGY.md)｜[DB_AND_API_STANDARDS.md](./docs/rules/DB_AND_API_STANDARDS.md)｜[OPS_AND_QUEUE_PROTOCOL.md](./docs/rules/OPS_AND_QUEUE_PROTOCOL.md)｜[NEW_PROJECT_BASELINE.md](./docs/rules/NEW_PROJECT_BASELINE.md)｜[M4_RESOURCE_AND_CONCURRENCY.md](./docs/rules/M4_RESOURCE_AND_CONCURRENCY.md)｜[FRONTEND_PERF_BUDGET.md](./docs/rules/FRONTEND_PERF_BUDGET.md)｜[COMPLIANCE_AND_A11Y_CHECKLIST.md](./docs/rules/COMPLIANCE_AND_A11Y_CHECKLIST.md)｜[RED_TEAM_AUDIT_TEMPLATE.md](./docs/rules/RED_TEAM_AUDIT_TEMPLATE.md)
