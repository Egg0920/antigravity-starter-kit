# Antigravity Full-Stack Starter Kit

一套專為 **AI 輔助多專案全端開發** 設計的開源工作區範本，整合精簡 AI 協作憲法、模組化工程規範、前端自適應效能控制器與零 Token 本地自動化維運 CLI。

---

## 核心設計理念

1. **極簡常駐 `GEMINI.md`（~3 KB）**：
   只把最高優先鐵律（單一事實來源、禁改封存專案、禁 `--set-env-vars`）與三大寫碼護欄（假設透明化、極簡優先、外科手術修改）常駐於系統提示，避免長篇規範吃掉對話 Context 與干擾推論。
2. **按需讀取 `docs/rules/`（模組化知識庫）**：
   將資料庫安全、前端效能預算、極端視口 RWD、反爬蟲、20 項法務與無障礙（WCAG 2.1 AA）檢核、16GB 本機資源控管拆分為 6 份獨立規範，需要改該領域時再讀取，兼顧嚴謹度與 Token 效率。
3. **零 Token 本地 CLI 維運**：
   把環境變數 Key 比對、跨專案 TypeScript 巡檢、Git 分支狀態、Port 佔用檢查、高併發壓測與跨瀏覽器 RWD 驗證全部寫成原生 Node.js ESM 腳本——日常巡檢完全不消耗任何 AI 額度。

---

## 3 步驟快速套用指南

```bash
# 1. Clone 範本並進入目錄（可改成你的工作區名稱）
git clone <YOUR_REPO_URL> my-workspace
cd my-workspace

# 2. 執行一鍵初始化（自動產生 workspace-registry.json 與 .env，不覆蓋既有檔）
npm run setup

# 3. 編輯設定檔並驗證工作區狀態
#    - 修改 workspace-registry.json 填入你的子專案目錄、Port 與正式環境網址
#    - 修改 .env 填入本機開發環境變數
npm run ops:status
npm run git:status
```

---

## 內建規範總覽（`docs/rules/`）

| 規範檔案 | 適用情境 | 核心內容 |
| :--- | :--- | :--- |
| [`GEMINI.md`](./GEMINI.md) | 全程常駐 | 三大鐵律、極簡／外科手術寫碼護欄、終端機與防幻覺紀律 |
| [`DB_AND_API_STANDARDS.md`](./docs/rules/DB_AND_API_STANDARDS.md) | 改 DB / API | SQLite PRAGMA、單實例鎖、Zod 輸入邊界、Rate Limit 與原子寫入 |
| [`FRONTEND_PERF_BUDGET.md`](./docs/rules/FRONTEND_PERF_BUDGET.md) | 改前端 / 互動 | First Load JS < 250KB、DPR 上限、極端視口 RWD、Slow 3G 容錯、反爬蟲蜜罐 |
| [`COMPLIANCE_AND_A11Y_CHECKLIST.md`](./docs/rules/COMPLIANCE_AND_A11Y_CHECKLIST.md) | 公開上線前 | 20 項 GDPR / 消保法 / 反暗黑模式 / WCAG 2.1 AA 檢核點 |
| [`M4_RESOURCE_AND_CONCURRENCY.md`](./docs/rules/M4_RESOURCE_AND_CONCURRENCY.md) | 16GB 本機開發 | 單 Build 鎖、Dev Server 上限、孤兒程序清理與 `.antigravityignore` |
| [`NEW_PROJECT_BASELINE.md`](./docs/rules/NEW_PROJECT_BASELINE.md) | 新增正式專案 | `/api/health`、異常上報、Standalone 容器瘦身與成本熔斷 |
| [`OPS_AND_QUEUE_PROTOCOL.md`](./docs/rules/OPS_AND_QUEUE_PROTOCOL.md) | 維運與排程 | 雙軌維運閉環概念、手動發版規範與夜間斷點續跑佇列 |

---

## 內建腳本與模板指令

| 指令 | 說明 |
| :--- | :--- |
| `npm run setup` | 一鍵從範例檔建立 `workspace-registry.json`、`.env` 與必要目錄（不覆蓋既有檔案） |
| `npm run ops:status` | 檢視已登記的 macOS LaunchAgent 狀態與各專案本機 Port 佔用 |
| `npm run ops:incidents` | 精簡檢視 `logs/incident-queue.jsonl`（可加 `-- --clear-resolved` 清理已解決項目） |
| `npm run ops:clean` | 清理 `.tmp` 暫存檔（加 `-- --ports` 可釋放 `active-cloud` 開發 Port） |
| `npm run audit:all` | 掃描所有 `active-*` 專案的 `.env` 缺漏 Key（不印 Value）、`tsc --noEmit` 與 Git 狀態 |
| `npm run git:status` | 一次總覽工作區與所有 `active-*` 子專案分支、未提交數與可清理 `hotfix/*` 分支 |
| `npm run test:prod` | 零依賴冒煙與階梯式高併發壓測（支援 `-- --target=all`、`--url=`、`--stages=10,30`） |
| `npm run verify:rwd` | Playwright 跨瀏覽器（Chromium/WebKit/Firefox）、極端視口 RWD 與 Slow 3G 驗證 |

### 前端自適應效能控制器模板
- [`templates/frontend/PerformanceGovernor.ts`](./templates/frontend/PerformanceGovernor.ts)：可直接複製至 Next.js / React 專案，提供硬體偵測（`deviceMemory`、`hardwareConcurrency`、`prefers-reduced-motion`）、動態 FPS 滑動視窗降檔（`high` → `balanced` → `lite`）與 DPR 上限鎖定。

---

## 系統需求
- Node.js `>= 20.0.0`（所有維運與壓測腳本皆採原生 ESM，零 `npm install` 依賴即可執行）
- 如需執行 `npm run verify:rwd`，請確保本機已安裝 `playwright` 或 `playwright-core`
