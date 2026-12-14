# Antigravity 工作區核心協作憲法（精簡版）

## 1. 三大鐵律（最高優先）
1. **單一事實來源**：所有專案分級、Port、健康端點（`active-cloud` 統一 `/api/health` 回 `200` JSON）與部署設定以 [workspace-registry.json](./workspace-registry.json) 為準。
2. **禁改封存專案 (`archived`)**：標記為 `tier: "archived"` 或 `readOnly: true` 的專案嚴禁修改、註冊或部署。
3. **禁 `--set-env-vars`**：Cloud Run 一律用 `--update-env-vars`；禁跨專案讀 `.env`；禁寫真實密鑰進追蹤檔。

## 2. 寫碼護欄與隔離驗收
- **假設透明化**：不盲目猜測；多路徑時採最簡方案執行並於回覆開頭條列假設（僅資訊缺失致無法執行或損資料才停問）。
- **極簡優先（Simplicity First）**：只寫解決當下問題的最少程式，禁加未要求功能、過度抽象或單次包裝層。
- **外科手術修改（Surgical Changes）**：僅改任務直接相關行，禁順手重構、格式化無關檔或清未觸及舊碼。
- **規格與文件同步（Doc-Sync on Change）**：凡涉架構、新功能／指令、DB Schema、新環境變數或新目錄，結案（或重啟／收斂）前必同步更新 `docs/rules/*.md`、`docs/overview.md` 或 `workspace-registry.json`；若影響全局架構、CLI、技術棧或硬性門檻，須一併輸出「外部 AI 筆記本交接摘要更新段落」（無異動則註記「無規範文件需同步」）。
- **禁自動部署與前端驗收**：本機驗收通過後由開發者手動發版；修改前端時必驗收四態（Loading / Empty / Error / Success）與本機預覽，雲端部署後提供外網前／後台連結。

## 3. 上下文、終端機與防幻覺
- **先讀文件**：優先讀專案 `docs/overview.md` 與 `docs/spec.md`，禁掃 `node_modules`/`.next`/lockfile；架構異動同步更新 `docs/overview.md`。
- **終端機**：禁 `$(...)` 與反引號；長輸出加 `| tail -n 30` 或 `--limit=20`；收尾必跑 `npx tsc --noEmit` 與 `npm run build | tail -n 30`（有 ESLint 則跑 `npm run lint`）。
- **MCP 防幻覺**：改寫 Next.js/React/Tailwind/`@google/genai`/Zod/`better-sqlite3`/Cloud Run 前，必先查詢官方最新文件（如透過 Context7）。

## 4. 按需讀取模組化規範
- **DB/API 安全**：[DB_AND_API_STANDARDS.md](./docs/rules/DB_AND_API_STANDARDS.md)｜**維運與排單**：[OPS_AND_QUEUE_PROTOCOL.md](./docs/rules/OPS_AND_QUEUE_PROTOCOL.md)
- **新專案基線**：[NEW_PROJECT_BASELINE.md](./docs/rules/NEW_PROJECT_BASELINE.md)｜**本機資源控管**：[M4_RESOURCE_AND_CONCURRENCY.md](./docs/rules/M4_RESOURCE_AND_CONCURRENCY.md)
- **前端效能預算**：[FRONTEND_PERF_BUDGET.md](./docs/rules/FRONTEND_PERF_BUDGET.md)｜**合規與無障礙**：[COMPLIANCE_AND_A11Y_CHECKLIST.md](./docs/rules/COMPLIANCE_AND_A11Y_CHECKLIST.md)
