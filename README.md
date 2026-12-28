# Antigravity Full-Stack Starter Kit

一套專為 AI 協作與多專案開發設計的全端工作區範本，整合**極簡常駐協作憲法（`GEMINI.md <= 3,500 bytes`）**、**按需載入模組化規範（`docs/rules/`）**、**前端自適應效能控制器**，以及**零 AI Token 消耗的本地守門、AST Codemod、弱網 RWD 與壓測 CLI**。

---

## Quick Start: 複製這段 Prompt 交給你的 Antigravity 自動架設

Clone 本專案並以 Antigravity（`agy`）開啟工作區後，直接複製以下指令貼給你的 AI 協作夥伴，即可自動完成環境檢查、本機治理初始化與第一個專案建置：

```text
請幫我初始化這個 Antigravity 工作區，依序完成以下步驟並回報結果：

1. **檢查環境依賴**：
   - 確認本機已安裝 Node.js >= 20 與 Git（若版本不足請提示升級方式）。
2. **初始化本機治理設定與 Git 保護**：
   - 執行 `npm run setup` 建立 `.env`、`workspace-registry.json`、`logs/` 與 `backups/`（若已存在則保留不覆蓋）。
   - 確認 `.gitignore` 已正確忽略 `.env`、`backups/` 與 `workspace-registry.json`，並視需要協助設定本機 Git pre-commit hook（提交前自動跑 `npm run verify`）。
   - 執行 `npm run verify` 與 `npm run backup:db`，確認 6 道治理守門與備份腳本在初始狀態下皆能正常通過（exit 0）。
3. **互動式個人化設定（請先詢問我再動手）**：
   - 詢問我是否需要設定 SQLite 異地備份目錄（若需要，將路徑寫入本機 `.env` 的 `BACKUP_SYNC_DIR`，嚴禁提交 `.env`）。
   - 詢問我是否要立刻建立第一個子專案（若需要，請詢問專案名稱與 Port，並執行 `npm run new:project -- <project-name> --port=<port>` 自動生成標準 Next.js 15 骨架並註冊）。
```

---

## 核心設計理念（省 Token × 高確定性）

1. **極簡常駐 `GEMINI.md`（嚴格 `<= 3,500 bytes`）**
   將最高優先的鐵律與寫碼護欄濃縮在 3,500 bytes 內，並由 `scripts/check-guardrails.mjs` 自動守門，避免每次對話塞入冗長規則而浪費 Token 或稀釋 AI 注意力。
2. **按需載入 `docs/rules/` 與日誌截斷（精準控管上下文）**
   把代理分工、藍綠部署、分級驗證、DB/API 安全、前端效能預算、法務與 WCAG 2.1 AA 無障礙、本機資源控管與紅隊審計拆成 10 份獨立規範，僅於觸及領域時按需讀取；搭配終端長輸出 `| tail -n 30` 與 `scripts/lib/context-trimmer.mjs`（過濾 `node_modules/` 堆疊、折疊重複行、截斷 `<= 1,500` 字元），大幅降低上下文膨脹。
3. **確定性重複修復交由零 Token AST 腳本（`codemod-baseline.mjs`）**
   凡是可 100% 規則化的安全與契約基線（`/api/health` 補 `force-dynamic`、`next.config.*` 補 4 項基礎安全標頭、JSON-LD 逸出 `<`、`<a target="_blank">` 補 `rel`），一律先以 TypeScript Compiler API 執行零 Token AST 改寫，寫入後自動跑 `tsc --noEmit`，型別失敗即自動還原。
4. **自動化守門、雙視窗 UI/CSP 驗收與零依賴本地 CLI（`scripts/`）**
   用純 Node.js ESM 完成封存保護、環境變數防呆、First Load JS（`<= 250 KB`）預算、5 大視口 RWD／CLS／圖檔／熱區／Slow 3G 檢查、雙視窗（桌面 `1440×900` & 手機 `390×844`）無遮擋與零 Console/CSP 報錯守門（`npm run audit:ui`）與階梯式併發壓測（P95 延遲紅線），把 AI 額度留給真正需要思考的架構與寫碼工作。

---

## 開箱即用 3 步驟快速上手

> 環境需求：Node.js `>= 20`（零外部套件依賴，無需先編譯；若需執行 `verify:rwd` 可另裝 Playwright）。

### Step 1：Clone 並執行一鍵初始化
```bash
git clone https://github.com/your-github-username/antigravity-starter-kit.git my-workspace
cd my-workspace
npm run setup
```
`npm run setup` 會自動從範本建立 `.env` 與 `workspace-registry.json`（若本機已存在則不會覆蓋），並建立 `logs/` 與 `backups/` 目錄。

### Step 2：登記專案清單或一鍵開新專案
打開 `workspace-registry.json`，將子專案填入 `projects` 陣列（或直接用 `npm run new:project -- example-app --port=3000` 生成標準 Next.js 15 基線專案並自動註冊）：
- `tier: "active-cloud"`：會部署上雲（如 Cloud Run）的 Web / API 服務，統一提供 `/api/health`（可選設 `externalLinkRel` 自訂外連 `rel` 屬性，預設 `noopener noreferrer`）
- `tier: "active-local"`：本機常駐服務、排程爬蟲或 CLI 工具
- `tier: "archived"`：封存唯讀專案（`npm run verify` 自動守門禁止異動或部署）

### Step 3：執行自動化守門與 AST 基線巡檢
```bash
npm run verify         # 執行 6 道鐵律守門（含 GEMINI.md <= 3,500 bytes）+ 快速健康巡檢
npm run codemod:dry    # 零 Token AST 唯讀預覽所有 active-cloud 專案的基線 diff
npm run verify:fix     # 自動套用安全基線修復（含 tsc 驗證與失敗自動還原）並重跑守門
npm run ops:status     # 檢查本機常駐服務與 Port 佔用
npm run audit:all      # 檢查所有 active 專案的 TypeScript 型別與 .env 鍵名
npm run audit:ui -- --dry-run # 預覽雙視窗（1440×900 & 390×844）UI/CSP 零報錯守門清單
```
若專案包含 Canvas / WebGL / 互動特效，可直接複製 `templates/frontend/PerformanceGovernor.ts` 到專案的 `src/lib/` 中，自動獲得三檔畫質分級（`high` / `balanced` / `lite`）、DPR 上限鎖定（`<= 2`）與動態 FPS 降級能力。

---

## 自動化守門與 AST Codemod 總覽

### 6 道核心守門（`scripts/check-guardrails.mjs`）
1. **封存專案保護**：`workspace-registry.json` 中 `tier: "archived"` 或 `readOnly: true` 的專案有 Git 異動即 `FAIL`。
2. **禁用 `--set-env-vars`**：掃描腳本與設定檔，強制 Cloud Run 一律改用 `--update-env-vars`。
3. **未入冊專案檢查**：根目錄存在未登記於 `workspace-registry.json` 的專案目錄即告警阻擋。
4. **健康檢查動態契約**：`active-cloud` 之 `src/app/api/health/route.ts` 必含 `export const dynamic = 'force-dynamic'`。
5. **反爬蟲 UA 白名單邊界**：`src/middleware.ts` 搜尋引擎 UA 白名單必限定於非 `/api/` 之 `GET`/`HEAD` 路由。
6. **極簡憲法上限**：`GEMINI.md` 檔案大小嚴格 `<= 3,500 bytes`。

### 雙視窗 UI 與零 Console/CSP 守門（`scripts/audit-ui-e2e.mjs`）
- 凡涉及 UI 元件、CSP 設定或表單互動異動，上線前除線上端點審計外，必須通過 `npm run audit:ui` 真實瀏覽器雙視窗驗收（詳見 `.ai/ENGINEERING_GUARDRAILS.md`），**嚴禁僅憑 Mock 測試或 Honeypot 200 判定 PASS**：
  1. **雙視窗覆蓋**：桌面 `1440×900` 與手機 `390×844` 皆須零水平溢出（`scrollWidth <= innerWidth + 1`）。
  2. **零遮擋碰撞紅線**：手機版固定底部欄與右下角懸浮元件矩形碰撞面積必須嚴格為 **`0 px²`**。
  3. **零錯誤與零 CSP 違規**：全程 `console.error === 0`、`pageerror === 0`、`securitypolicyviolation === 0`。

### 確定性 AST Codemod（`scripts/codemod-baseline.mjs`）
- `health-force-dynamic`：自動補齊 `/api/health/route.ts` 之 `export const dynamic = 'force-dynamic'`。
- `security-headers`：於 `next.config.ts`/`next.config.mjs` 自動補齊 4 項零副作用安全標頭（`X-Content-Type-Options`、`X-Frame-Options`、`Referrer-Policy`、`Permissions-Policy`）。
- `jsonld-escape-lt`：含 `application/ld+json` 的檔案自動補齊 `JSON.stringify(...).replace(/</g, '\\u003c')`。
- `anchor-rel-noopener`：JSX 中帶 `target="_blank"` 但缺 `noopener` 的 `<a>` 自動補齊 `rel`（讀取專案 `externalLinkRel` 或預設 `noopener noreferrer`）。

---

## 內建規範總覽（`docs/rules/`）

| 檔案 | 適用情境 | 核心內容 |
| :--- | :--- | :--- |
| `AGENT_ROUTING_AND_GUARDRAILS.md` | 多模組改動、模型切換或連續失敗停損 | 高/低推理雙模型分工、單次 1–3 檔上限、連錯 2 次停損交接、禁順手重構 |
| `DEPLOY_AND_ROLLBACK.md` | Cloud Run 部署或資料庫 Schema 變更前 | `--no-traffic` 藍綠切換 SOP、Expand & Contract 向後相容、秒級回滾 |
| `TESTING_STRATEGY.md` | 調整驗證層級或執行上線前審計 | L1（快檢）／L2（建置與巡檢）／L3（壓測、RWD 與獨立 Diff 審計）三層驗證 |
| `DB_AND_API_STANDARDS.md` | 修改 SQLite Schema 或公開 API | WAL / `busy_timeout` / `UNIQUE` 交易保護、Zod 驗證、限流與雙因素驗證 |
| `FRONTEND_PERF_BUDGET.md` | 開發前台頁面、互動動畫或反爬蟲 | 首屏 First Load JS `<= 250 KB`、三檔自適應畫質、CLS/圖檔/熱區、Draw Call 與反爬蟲 |
| `COMPLIANCE_AND_A11Y_CHECKLIST.md` | 公開產品上線前合規驗收 | 隱私權與條款頁、一鍵清除本機資料、反暗黑模式、WCAG 2.1 AA 無障礙 20 項檢核 |
| `NEW_PROJECT_BASELINE.md` | 初始化新正式專案 | `/api/health`、500 異常上報、錯誤邊界、技術 SEO 與一鍵開新專案腳手架 |
| `M4_RESOURCE_AND_CONCURRENCY.md` | 16GB 記憶體本機多專案開發 | 單一平行 `build` 上限、Dev Server 數量控制、孤兒程序清理 |
| `OPS_AND_QUEUE_PROTOCOL.md` | 維運巡檢、發版與夜間排單 | 狀態巡檢、雙軌自癒閉環、斷點佇列續跑規格 |
| `RED_TEAM_AUDIT_TEMPLATE.md` | 全專案雙階段安全審計 | Phase 1 唯讀掃描交接格式與 Phase 2 定點修復驗收模板 |

---

## 內建 CLI 指令總覽

| 指令 | 說明 |
| :--- | :--- |
| `npm run setup` | 由範本檔一鍵初始化 `.env`、`workspace-registry.json` 與 `logs/` |
| `npm run verify` | 執行 6 道 `check-guardrails.mjs` 守門與 `verify-layered.mjs` 快速驗收（支援 `-- --project=<name>` 檢查 `tsc`、`build` 與 First Load JS `<= 250 KB`） |
| `npm run verify:fix` | 執行 `check-guardrails.mjs --fix`（自動套用確定性 AST 修復並重跑 6 道守門） |
| `npm run verify:full` | 完整發版驗收：快速版 + 自動避讓 Port 起站 + `test:prod` 壓測 + `verify:rwd` 弱網與視口檢查 |
| `npm run codemod:dry` / `codemod:apply` | 確定性 AST 安全基線掃描（唯讀預覽 diff／套用並跑 `tsc --noEmit`，失敗自動還原） |
| `npm run verify:rwd` | 5 大極端視口 RWD、`CLS <= 0.1`、圖片體積上限、行動觸控熱區、`<html lang>` 與 Slow 3G 弱網驗收 |
| `npm run audit:ui` | 雙視窗（桌面 `1440×900` & 手機 `390×844`）無遮擋（碰撞面積 `0 px²`）與零 `console.error`／`pageerror`／CSP 違規守門（支援 `-- --dry-run` 與 `-- --url https://example.run.app`） |
| `npm run test:prod` | 零依賴冒煙測試與階梯式高併發壓測（強制零 `5xx` 與分級 P95 延遲紅線） |
| `npm run scan:security` | 靜態安全掃描（密鑰外洩、危險指令與設定檢查） |
| `npm run ops:status` / `ops:incidents` / `ops:clean` | 本機服務與 Port 巡檢、異常佇列檢視與 `.tmp` 清理 |
| `npm run audit:all` / `git:status` | 跨專案 `.env` / 型別巡檢與多倉 Git 狀態盤點 |
| `npm run backup:db` | 動態掃描現役專案 SQLite 資料庫並執行 WAL 安全熱備份（預設保留 7 天；`BACKUP_SYNC_DIR` 與 `BACKUP_SYNC_GCS_BUCKET` 可直接寫入根目錄 `.env`，由 `backup-sqlite.mjs` 透過白名單自動載入異地同步） |
| `npm run new:project -- <name> --port=<port>` | 一鍵生成標準 Next.js 15 基線專案骨架並自動註冊（支援 `--dry-run`） |
| `npm run review:prep` | 零 Token 審計前處理：掃描敏感字並輸出精簡 Diff 至 `.tmp/review-diff.patch` |

---

## 專案結構

```text
antigravity-starter-kit/
├── GEMINI.md                              # 極簡常駐協作憲法（嚴控 <= 3,500 bytes）
├── AGENTS.md                              # 跨 Agent 協作邊界與零 Token CLI 索引
├── .ai/
│   ├── ENGINEERING_GUARDRAILS.md          # UI/CSP 雙視窗零遮擋與上線驗收強制紅線
│   └── HANDOFF.md                         # 多視窗協作交接板（嚴控 <= 4,096 bytes）
├── .antigravityignore                     # 索引排除清單（防掃描 node_modules / logs）
├── .gitignore                             # 版控忽略清單（防誤傳 .env / .db / backups）
├── .env.example                           # 通用環境變數鍵名範本
├── workspace-registry.example.json        # 多專案單一事實來源範本
├── package.json                           # 零 Token CLI 總控入口
├── README.md                              # 開箱即用說明文件
├── docs/
│   ├── ARCHITECTURE_AND_WORKFLOW.md       # 工作區架構與維運標準手冊範本
│   ├── AI_CONTEXT_HANDOFF.md              # 跨視窗與外部 AI 協作交接摘要範本
│   └── rules/                             # 10 份按需載入模組化規範
├── scripts/
│   ├── lib/
│   │   ├── workspace-registry.mjs         # 單一事實來源共用載入器
│   │   └── context-trimmer.mjs            # 錯誤日誌去噪、折疊與 1,500 字元截斷器
│   ├── check-guardrails.mjs               # 6 道核心鐵律守門（含 --fix 與 GEMINI.md 上限）
│   ├── codemod-baseline.mjs               # 確定性 TypeScript AST 安全基線改寫
│   ├── verify-layered.mjs                 # 分層驗收與 First Load JS (<= 250 KB) 預算檢查
│   ├── verify-rwd.mjs                     # 5 大視口、CLS、圖檔、觸控熱區與 Slow 3G 檢查
│   ├── load-and-smoke-test.mjs            # 零依賴冒煙與階梯式併發壓測（含 P95 紅線）
│   ├── verify-cross-platform.mjs          # 跨瀏覽器（Chromium/WebKit/Firefox）驗收
│   ├── setup.mjs                          # 一鍵初始化腳本
│   ├── ops.mjs                            # 統一維運總控 CLI
│   ├── audit-projects.mjs                 # 跨專案環境與型別巡檢
│   ├── audit-ui-e2e.mjs                   # 雙視窗（1440×900 & 390×844）零遮擋與零 Console/CSP 守門範本
│   ├── git-sync.mjs                       # 多倉 Git 狀態盤點
│   ├── backup-sqlite.mjs                  # 現役專案 SQLite 安全線上備份
│   ├── new-project.mjs                    # 一鍵生成 Next.js 15 標準新專案骨架
│   ├── review-prep.mjs                    # 零 Token 敏感字掃描與精簡審計 Diff
│   └── security-scan.sh                   # 靜態安全掃描腳本
└── templates/
    └── frontend/
        └── PerformanceGovernor.ts         # 裝置效能分級與動態 FPS 降級控制器
```
