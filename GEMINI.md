# Antigravity 工作區核心規範

## 1. 核心鐵律
- **單一事實來源**：專案分級、Port 與健康端點（`active-cloud` 統一 `/api/health` 回 `200` JSON）以 [workspace-registry.example.json](./workspace-registry.example.json)（首次使用請複製為 `workspace-registry.json`）為準，避免設定與文件脫節。
- **保護封存專案（`archived`）**：`tier: "archived"` 或 `readOnly: true` 為歷史封存專案，禁改或部署，避免誤動舊系統（由 `npm run verify` 自動檢查）。
- **環境變數與密鑰安全**：Cloud Run 一律用 `--update-env-vars`（`--set-env-vars` 會覆蓋清空其他環境變數，由 `npm run verify` 自動檢查）；禁跨專案讀 `.env` 或寫真實密鑰進追蹤檔。
- **安全紅線**：禁止自動部署上線與執行毀滅性指令（`--force`、`git reset --hard`、`rm -rf`），避免未經確認破壞線上環境與本機歷史。

## 2. 寫碼紀律與邊界
- **Think Before Coding**：動手前先列關鍵假設與取捨，有更簡解法直說；無破壞性缺口就直接推進。
- **Simplicity First & Surgical Changes**：只寫最少必要程式、僅改任務相關行並維持原風格；禁順手重構或刪既有舊碼，僅清本次產生的孤立 import/變數。
- **測試把關**：只測可觀察契約，不測實作細節或自我比較的假陽性；測試資料一律使用動態日期，避免跨日或寫死日期造成假失敗。
- **文件同步（Doc-Sync）**：僅在新增指令、DB Schema、新環境變數、新目錄或架構異動時，同步更新 `docs/rules/*.md`、`docs/overview.md` 或 `workspace-registry.json`；一般修 Bug 或 UI 微調豁免。
- **前端預覽**：UI 異動後先透過本機預覽確認手機與桌面正常，再由開發者手動執行發版流程。

## 3. 驗證
- 同一個錯誤第二次出現時，先加一道可重複執行的自動檢查（測試、lint、型別檢查或腳本）擋住，再修這次的問題，因為文字提醒會被忘記、檢查不會。
- `npm run verify` 內建 `scripts/check-guardrails.mjs` **5 項自動守門**：
  1. 封存專案（`tier: "archived"` / `readOnly: true`）保護
  2. 禁用 `--set-env-vars`（請改用 `--update-env-vars`）
  3. 未登記於 `workspace-registry.json` 的專案目錄檢查（尚未建立 `workspace-registry.json` 時自動略過）
  4. `active-cloud` 之 `/api/health/route.ts` 強制 `export const dynamic = 'force-dynamic'`
  5. `middleware.ts` 搜尋引擎 UA 白名單僅限非 `/api/` 之 `GET`/`HEAD` 路由
- 回報完成前附上實際執行證據（測試輸出、截圖或指令結果）；還沒驗證的部分直接說還沒驗證。

## 4. 上下文與防幻覺
- 優先讀目標專案 `docs/overview.md` 與 `docs/spec.md`；終端機禁 `$(...)` 與反引號，長輸出加 `| tail -n 30`。
- 改寫核心框架（Next.js/React/Tailwind/`@google/genai`/Zod/`better-sqlite3`/Cloud Run）前，先核對 `package.json` 版本與官方最新規格，避免憑記憶寫出過期 API。

## 5. 按需規範索引
[AGENT_ROUTING_AND_GUARDRAILS.md](./docs/rules/AGENT_ROUTING_AND_GUARDRAILS.md)｜[DEPLOY_AND_ROLLBACK.md](./docs/rules/DEPLOY_AND_ROLLBACK.md)｜[TESTING_STRATEGY.md](./docs/rules/TESTING_STRATEGY.md)｜[DB_AND_API_STANDARDS.md](./docs/rules/DB_AND_API_STANDARDS.md)｜[OPS_AND_QUEUE_PROTOCOL.md](./docs/rules/OPS_AND_QUEUE_PROTOCOL.md)｜[NEW_PROJECT_BASELINE.md](./docs/rules/NEW_PROJECT_BASELINE.md)｜[M4_RESOURCE_AND_CONCURRENCY.md](./docs/rules/M4_RESOURCE_AND_CONCURRENCY.md)｜[FRONTEND_PERF_BUDGET.md](./docs/rules/FRONTEND_PERF_BUDGET.md)｜[COMPLIANCE_AND_A11Y_CHECKLIST.md](./docs/rules/COMPLIANCE_AND_A11Y_CHECKLIST.md)｜[RED_TEAM_AUDIT_TEMPLATE.md](./docs/rules/RED_TEAM_AUDIT_TEMPLATE.md)
