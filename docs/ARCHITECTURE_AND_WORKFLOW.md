# Antigravity 工作區：日常開發與自動化維運單一事實來源手冊（範本）

> 本手冊為 `<WORKSPACE_ROOT>` 工作區的架構總覽與標準作業指南（SSOT），對齊 `workspace-registry.json`、`GEMINI.md` 與 `docs/rules/*.md`。
> 目標是讓自動化維運於背景獨立無人值守運轉，開發者日後僅需專注於 **新功能開發、測試指令與 UI/UX 調整**。

---

## 一、日常開發分工、雙模型協作邊界與新功能隔離原則

### 1. 雙模型協作分工邊界
- **架構規劃與規格拆解（高推理規劃模型）**：負責新功能架構設計、資料流拆解與風險評估，產出結構化規格書與交接清單（包含資料庫 Schema、API 契約、安全邊界與 UI 四態定義）。
- **實作寫碼與工具驗證（高效率工具執行模型）**：嚴格依規格書實作程式碼，調用或修改外部框架／套件 API 前先查證官方最新文件（如透過 Context7 MCP），並完成 `tsc` / `lint` / `build` 建置驗證與瀏覽器 UI/UX 四態＋Console/Network 自動驗收。

### 2. 新功能隔離與手動發版唯一入口
- **新功能隔離鐵律**：嚴禁任何背景排程或自動化腳本自動合併、自動部署開發中的未完成新功能。新功能與 UI/UX 更新**僅限開發者手動觸發發版**。
- **手動發版標準**：本機完成 `npx tsc --noEmit`、`npm run build` 與冒煙驗收後，再由開發者手動執行部署腳本（Cloud Run 一律強制 `--update-env-vars`，嚴禁 `--set-env-vars`），並將紀錄雙軌留存於 `logs/releases.jsonl` 與 `docs/RELEASE_LOG.md`。

### 3. 四大常駐寫碼護欄與雙向規格文件同步（Doc-Sync Guardrail）
- **四大寫碼護欄（對齊 `GEMINI.md`，嚴控 `<= 3,500 bytes`）**：
  1. **假設透明化**：不盲目猜測需求；存在多種實作路徑時，直接採行最簡方案執行並於回覆開頭條列假設（僅在資訊缺失會導致無法執行或破壞資料時才停下詢問）。
  2. **極簡優先（Simplicity First）**：只寫解決當前問題的最少程式碼，禁止主動增加未要求的功能、過度抽象化或單次使用的包裝層。
  3. **外科手術修改（Surgical Changes）**：僅修改與任務直接相關的程式碼行，禁止順手重構、重新格式化無關檔案或清理既有未觸及的舊代碼。
  4. **高訊噪比測試把關（Test Behavior, Not Implementation）**：僅針對可觀察契約新增或保留測試（須通過 4 題準入檢核），禁止斷言實作細節、自我比較假陽性、無斷言探針與無生產端呼叫者的 test-only export 死碼；測試瘦身以維持回歸信心為優先並設定量化邊界（細則詳見 `docs/rules/NEW_PROJECT_BASELINE.md` 第 8 節）。
  5. **規格與文件同步（Doc-Sync on Change）**：凡涉架構變更、新增功能／指令、DB Schema 異動、新環境變數或新目錄建立，宣告完成（或重啟／收斂）前必同步更新 `docs/rules/*.md`、專案 `docs/overview.md` 或 `workspace-registry.json`；若異動影響全局架構、CLI 指令、技術棧或硬性門檻，結案時須一併輸出「可直接複製貼回外部 AI 筆記本（跨視窗協作與系統架構交接摘要，對應第 1～4 節）的完整替換 Markdown 區塊」（無需異動時，結案摘要須註記「無規範文件需同步」）。
- **規格變更同步檢核表（Spec-to-Doc Mapping 與雙向文件同步機制，對齊 `docs/rules/OPS_AND_QUEUE_PROTOCOL.md`）**：
  | 觸發條件 | 對應必改本機文件 | 外部 AI 筆記本交接摘要同步（對應第 1～4 節） |
  | :--- | :--- | :--- |
  | 新增／修改通知機器人指令或服務 | 同步更新 `<bot-project>/docs/overview.md` | 若異動全局維運或常用指令，結案須輸出對應替換 Markdown 區塊（第 2／3 節） |
  | 新增／修改共用自動化腳本（`npm run ...`／CLI 指令） | 同步更新 `package.json` 與對應 `docs/rules/*.md` | **必同步**：結案須輸出完整替換 Markdown 區塊（對應第 3 節常用 CLI 指令） |
  | 新增專案或變更 Port／網域／發布狀態／分級 | 同步更新 `workspace-registry.json`、`release-status.json` 與 `docs/ARCHITECTURE_AND_WORKFLOW.md` | **必同步**：結案須輸出完整替換 Markdown 區塊（對應第 1 節專案地圖與分級） |
  | 新增／變更硬性技術門檻（效能、安全、DB、合規）或全局架構／技術棧 | 同步更新對應 `docs/rules/*.md`、`GEMINI.md` 與 `docs/ARCHITECTURE_AND_WORKFLOW.md` | **必同步**：結案須輸出完整替換 Markdown 區塊（對應第 1／2／4 節架構、技術棧與規範門檻） |

---

## 二、按需模組化規範（共 9 份）與零 Token 審計前處理
- **按需規範清單（`docs/rules/`，共 9 份）**：
  - 代理護欄與驗證部署：`AGENT_ROUTING_AND_GUARDRAILS.md`、`DEPLOY_AND_ROLLBACK.md`、`TESTING_STRATEGY.md`
  - 工程與維運門檻：`DB_AND_API_STANDARDS.md`、`FRONTEND_PERF_BUDGET.md`、`COMPLIANCE_AND_A11Y_CHECKLIST.md`、`NEW_PROJECT_BASELINE.md`、`M4_RESOURCE_AND_CONCURRENCY.md`、`OPS_AND_QUEUE_PROTOCOL.md`
- **零 Token 審計前處理（`npm run review:prep`）**：
  - 上線前（L3）先執行 `npm run review:prep`，自動掃描本次異動中的敏感字（`sk-`、`AIza`、`BEGIN PRIVATE KEY` 與多餘 `console.log`），並剔除 lockfile、圖片與 build 產物輸出精簡 Diff 至 `.tmp/review-diff.patch`，再另開新對話進行獨立審計。
