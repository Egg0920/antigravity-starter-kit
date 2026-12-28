# Antigravity 工作區：日常開發與自動化維運單一事實來源手冊（範本）

> 本手冊為 `<WORKSPACE_ROOT>` 工作區的架構總覽與標準作業指南（SSOT），對齊 `workspace-registry.json`、`GEMINI.md`、`AGENTS.md` 與 `docs/rules/*.md`。
> 目標是讓自動化守門與維運於本地零 Token 運轉，開發者專注於 **新功能開發、測試指令與 UI/UX 調整**。

---

## 一、日常開發分工、高/低推理模型分流與新功能隔離原則

### 1. 高/低推理模型任務分流邊界
- **架構設計與跨模組重構（高推理模型）**：負責新功能架構設計、資料流拆解、風險評估與多檔重構，產出結構化規格書與交接清單（含資料庫 Schema、API 契約、安全邊界與 UI 四態定義）。
- **單點微調與工具驗證（低推理／高效率執行模型）**：負責單檔文案／樣式微調、依規格實作程式碼與執行 `tsc` / `lint` / `build` 與瀏覽器 UI/UX 四態驗收。
- **單視窗小任務豁免**：單人單視窗的純問答、唯讀檢查或極小修正，豁免寫入 `.ai/HANDOFF.md`，減少不必要的 Token 與檔案維護成本。

### 2. 新功能隔離與手動發版唯一入口
- **新功能隔離鐵律**：嚴禁任何背景排程或自動化腳本自動合併、自動部署開發中的未完成新功能。新功能與 UI/UX 更新**僅限開發者手動觸發發版**。
- **手動發版標準**：本機完成 `npm run verify`（或 `npm run verify:full -- --project=<name>`）與冒煙驗收後，再由開發者手動執行部署腳本（Cloud Run 一律強制 `--update-env-vars`，嚴禁 `--set-env-vars`），並將紀錄雙軌留存於 `logs/releases.jsonl` 與 `docs/RELEASE_LOG.md`。

### 3. 四大常駐寫碼護欄與雙向規格文件同步（Doc-Sync Guardrail）
- **四大寫碼護欄（對齊 `GEMINI.md`，嚴控 `<= 3,500 bytes` 並由 `check-guardrails.mjs` 強制守門）**：
  1. **假設透明化**：不盲目猜測需求；存在多種實作路徑時，直接採行最簡方案執行並於回覆開頭條列假設（僅在資訊缺失會導致無法執行或破壞資料時才停下詢問）。
  2. **極簡優先（Simplicity First）**：只寫解決當前問題的最少程式碼，禁止主動增加未要求的功能、過度抽象化或單次使用的包裝層。
  3. **外科手術修改（Surgical Changes）**：僅修改與任務直接相關的程式碼行，禁止順手重構、重新格式化無關檔案或清理既有未觸及的舊代碼。
  4. **高訊噪比測試把關（Test Behavior, Not Implementation）**：僅針對可觀察契約新增或保留測試，禁止斷言實作細節或自我比較假陽性。
  5. **規格與文件同步（Doc-Sync on Change）**：凡涉架構變更、新增功能／指令、DB Schema 異動、新環境變數或新目錄建立，宣告完成前必同步更新 `docs/rules/*.md`、專案 `docs/overview.md` 或 `workspace-registry.json`；一般修 Bug 或 UI 微調豁免。

---

## 二、省 Token 上下文控管與確定性 AST 自動修復

### 1. 省 Token 五大機制
- **極簡常駐憲法**：`GEMINI.md` 嚴格 `<= 3,500 bytes`，由 `scripts/check-guardrails.mjs` 自動檢查超標即 `FAIL`。
- **按需載入規則（`docs/rules/`，共 10 份）**：細則全部拆分至 `docs/rules/`，不常駐載入，僅於觸及對應領域時讀取。
- **終端輸出與日誌截斷**：終端長輸出強制加 `| tail -n 30`；自動化異常收集統一透過 `scripts/lib/context-trimmer.mjs` 過濾瞬斷雜訊與 `node_modules/` 冗餘堆疊、折疊重複行並將單筆錯誤截斷於 `1,500` 字元內。
- **確定性重複修復零 Token 化**：安全基線補齊優先交由 `scripts/codemod-baseline.mjs`（或 `npm run verify:fix`）以 TypeScript Compiler API 確定性完成，不消耗任何 LLM Token。
- **審計前處理（`npm run review:prep`）**：自動掃描敏感字並剔除 lockfile、圖片與 build 產物，輸出精簡 Diff 至 `.tmp/review-diff.patch`。

### 2. 確定性底層自動改寫（`scripts/codemod-baseline.mjs`）
- 嚴格限定僅掃描 `workspace-registry.json` 中 `tier === "active-cloud"` 且非 `archived` 的專案，涵蓋 4 項安全基線：
  1. `src/app/api/health/route.ts` 補齊 `export const dynamic = 'force-dynamic'`。
  2. `next.config.ts`/`next.config.mjs` 補齊 4 項零副作用基礎安全標頭（`X-Content-Type-Options`、`X-Frame-Options`、`Referrer-Policy`、`Permissions-Policy`）。
  3. 含 `application/ld+json` 檔案之 `JSON.stringify(...)` 補齊 `.replace(/</g, '\\u003c')`。
  4. JSX 帶 `target="_blank"` 但缺 `noopener` 之 `<a>` 補齊 `rel`（讀取專案 `externalLinkRel` 或預設 `noopener noreferrer`）。
- 預設 `--dry-run` 唯讀預覽；`--apply`（或 `npm run verify:fix`）寫入後自動執行 `npx tsc --noEmit`，失敗立即自動還原該專案本次所有修改。

---

## 三、自動化效能、弱網、無障礙與壓測硬門檻
- **`scripts/verify-layered.mjs`**：`npm run build` 後讀取 `.next/build-manifest.json` 檢查共用與各路由首屏 First Load JS（Gzip `<= 250 KB`）預算告警。
- **`scripts/verify-rwd.mjs`**：5 大極端視口注入 `CLS <= 0.1`（超過即 `FAIL`）、單張圖片 `> 300 KB` 告警 / `> 500 KB` 直接 `FAIL`、`html[lang]` 非空（缺漏即 `FAIL`）、行動端 `< 32px` 觸控熱區告警，以及 Slow 3G 首屏載入逾時檢查。
- **`scripts/audit-ui-e2e.mjs`（`npm run audit:ui`）**：針對 UI 元件、CSP 設定或表單互動異動，強制執行桌面 `1440×900` 與手機 `390×844` 雙視窗真實瀏覽器守門，斷言固定底部欄與右下角懸浮元件碰撞面積 `0 px²`、零水平溢出及零 `console.error`／`pageerror`／CSP 違規（嚴禁僅憑 Mock 測試或 Honeypot 200 判定 PASS）。
- **`scripts/load-and-smoke-test.mjs`**：強制零 `5xx` 並執行分級 P95 延遲紅線（正式環境 `/health <= 300ms`、一般頁面/API `<= 1500ms`；本機模擬放寬至 `<= 3000ms`）。
- **`docs/rules/` 按需規範清單（共 10 份）**：
  - 代理護欄與驗證部署：`AGENT_ROUTING_AND_GUARDRAILS.md`、`DEPLOY_AND_ROLLBACK.md`、`TESTING_STRATEGY.md`、`RED_TEAM_AUDIT_TEMPLATE.md`
  - 工程與維運門檻：`DB_AND_API_STANDARDS.md`、`FRONTEND_PERF_BUDGET.md`、`COMPLIANCE_AND_A11Y_CHECKLIST.md`、`NEW_PROJECT_BASELINE.md`、`M4_RESOURCE_AND_CONCURRENCY.md`、`OPS_AND_QUEUE_PROTOCOL.md`
