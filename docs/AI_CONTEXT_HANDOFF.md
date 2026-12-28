# Antigravity 跨視窗協作與系統架構交接摘要

> 本文件供外部 AI（策略規劃、競品拆解、規格撰寫）與新對話視窗快速對齊系統現況，嚴守純淨脫敏原則。

## 1. 開發環境與技術棧
- **本機環境**：macOS（建議 16GB+ 記憶體），主工作區 `<WORKSPACE_ROOT>`（單一事實來源 `workspace-registry.json`）。
- **核心架構**：Next.js 15（TypeScript + App Router）+ SQLite（`WAL` 模式 + `busy_timeout=5000`，定時自動熱備份）。
- **雲端與維運**：Google Cloud Run（單實例 `--max-instances=1`，嚴禁用 `--set-env-vars`，一律 `--update-env-vars`）+ 本機純觀測維運通報服務（`sample-local-bot`，純監控報警與查詢）。

## 2. 架構與省 Token 上下文規範
- **極簡常駐憲法**：`GEMINI.md` 嚴控 `<= 3,500 bytes`（由 `scripts/check-guardrails.mjs` 自動守門），內建寫碼護欄：**假設透明化**、**極簡優先（Simplicity First）**、**外科手術修改（Surgical Changes）**，並嚴禁修改 `archived` 封存專案與自動部署。
- **按需載入模組（`docs/rules/`）**：僅在觸及對應領域時讀取，共 **10 份**：
  - `AGENT_ROUTING_AND_GUARDRAILS.md`、`DEPLOY_AND_ROLLBACK.md`、`TESTING_STRATEGY.md`、`DB_AND_API_STANDARDS.md`、`FRONTEND_PERF_BUDGET.md`、`M4_RESOURCE_AND_CONCURRENCY.md`、`NEW_PROJECT_BASELINE.md`、`OPS_AND_QUEUE_PROTOCOL.md`、`COMPLIANCE_AND_A11Y_CHECKLIST.md`、`RED_TEAM_AUDIT_TEMPLATE.md`。
- **省 Token 上下文紀律**：終端長輸出強制 `| tail -n 30`、錯誤日誌由 `scripts/lib/context-trimmer.mjs` 去噪截斷（`<= 1,500` 字元）；確定性重複修復優先交由零 Token AST 腳本（`codemod-baseline.mjs` / `verify:fix`）；單視窗小任務豁免寫 `.ai/HANDOFF.md`。
- **15 步收斂交接機制**：長任務每 15 步內收斂階段成果與驗證指令，配額吃緊或需跨視窗時輸出精簡交接清單，避免上下文膨脹失真。

## 3. 前端、效能與安全硬性門檻
- **效能與渲染**：首屏 First Load JS `<= 250 KB`（`verify-layered.mjs` 自動檢查）；內建 `PerformanceGovernor` 自適應幀率治理（DPR 上限 `2`、連續低於 45 FPS 自動降級 `high → balanced → lite`）；WebGL Draw Calls `<= 150`。
- **介面與適配**：5 大極端視口 RWD（`100dvh`、`env(safe-area-inset-*)`、零橫向溢出、`CLS <= 0.1`、圖片體積上限、行動觸控熱區與 `<html lang>`）；凡涉 UI 元件、CSP 設定或表單互動異動，上線前必過 `npm run audit:ui` 雙視窗（`1440×900` & `390×844`）零遮擋（碰撞面積 `0 px²`）與零 `console.error`／`pageerror`／CSP 違規驗收（嚴禁僅憑 Mock 或 Honeypot 200 判定 PASS）；低飽和中性色、高留白、去 AI 味視覺。
- **安全與防護**：多層反爬蟲 `middleware.ts`（關閉正式環境 Source Maps、封鎖扒站 UA 回 `403`、頁尾隱藏蜜罐自動封 IP）；壓測強制零 `5xx` 與分級 P95 延遲紅線（正式 `/health <= 300ms`、一般頁面/API `<= 1500ms`）。
- **穩定性、SEO 與合規**：必備 `error.tsx`、`global-error.tsx`、`not-found.tsx` 與局部 `ErrorBoundary` 隔離；技術型 SEO（`sitemap.ts`、`robots.ts`、`canonical`、`JSON-LD`）；上線前通過 20 項法務與 WCAG 2.1 AA 無障礙檢核。

## 4. 零 Token 自動化指令集
日常巡檢、壓測與開案一律優先執行本地零 Token CLI：
- `npm run setup`：一鍵初始化 `.env`、`workspace-registry.json` 與 `logs/`
- `npm run ops`（`ops:status` / `ops:incidents` / `ops:clean`）：服務健康與 Port 巡檢
- `npm run verify` / `npm run verify:fix`：6 道守門與分層驗收（`verify:fix` 自動套用 AST 修復並重跑守門）
- `npm run verify:full`：完整發版驗收（自動起站 + 壓測 + 5 大視口弱網檢查）
- `npm run codemod:dry` / `npm run codemod:apply`：確定性 AST 安全基線掃描與套用（含 `tsc` 驗證與失敗自動還原）
- `npm run test:prod`：零依賴冒煙與階梯式併發壓測（含 P95 延遲紅線）
- `npm run verify:rwd`：5 大極端視口、CLS、圖片體積、觸控熱區、`<html lang>` 與 Slow 3G 弱網驗收
- `npm run audit:ui`：雙視窗（`1440×900` & `390×844`）無遮擋（碰撞面積 `0 px²`）與零 Console/CSP 報錯守門
- `npm run scan:security`：靜態安全掃描
- `npm run backup:db`：現役專案 SQLite WAL 熱備份與過期清理
- `npm run new:project -- <name> --port=<port>`：一鍵生成標準 Next.js 15 基線專案
- `npm run review:prep`：零 Token 敏感字掃描與精簡審計 Diff 前處理（輸出至 `.tmp/review-diff.patch`）

## 5. 外部 AI 協作指令
當你收到本摘要與企劃想法、截圖或競品連結時，請扮演「系統架構師與規格轉譯器」：
1. 直接將需求拆解為**無歧義的技術規格書（PRD / Tech Spec）**，自動對齊上述效能、安全、SEO 與法務門檻，不偏離既有技術棧。
2. 輸出**可直接複製貼給開發 Agent 執行的零廢話施工提示詞**（明確列出目標檔案、實作邊界、禁改範圍與驗收指令）。
3. 依據任務複雜度主動標註建議模型檔位：**架構設計／多檔重構建議高推理模型**，**單點微調／文案樣式修改建議低推理高效率模型**。
