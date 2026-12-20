# Antigravity Full-Stack Starter Kit

一套專為 AI 協作與多專案開發設計的全端工作區範本，整合**極簡常駐協作憲法（`GEMINI.md`）**、**按需載入模組化規範（`docs/rules/`）**、**前端自適應效能控制器**，以及**零 AI Token 消耗的本地維運與壓測 CLI**。

---

## 核心設計理念

1. **極簡常駐 `GEMINI.md`（省 Context、降雜訊）**
   將最高優先的三大鐵律與寫碼護欄濃縮在約 3 KB 內的 `GEMINI.md`，避免每次對話都塞入數萬字規則而稀釋 AI 注意力。
2. **按需載入 `docs/rules/`（精準對齊）**
   把代理分工護欄、藍綠部署與回滾、分級驗證策略、DB/API 安全、前端效能預算、法務合規與 WCAG 2.1 AA 無障礙、本機資源控管、新專案基線拆成 9 份獨立規範，只在觸及對應任務時由 Agent 按需讀取。
3. **零 Token 本地自動化 CLI（`scripts/`）**
   用純 Node.js ESM 處理 Port 檢查、型別巡檢（`tsc --noEmit`）、`.env` 鍵名對帳、多倉 Git 狀態、跨瀏覽器 RWD / Slow 3G 驗收與階梯式併發壓測，把 AI 額度留給真正需要思考的架構與寫碼工作。

---

## 3 步驟快速套用指南

### Step 1：Clone 並執行一鍵初始化
```bash
git clone <your-repo-url> my-workspace
cd my-workspace
npm run setup
```
`npm run setup` 會自動從範本建立 `.env` 與 `workspace-registry.json`（若本機已存在則不會覆蓋），並建立 `logs/` 與 `backups/` 目錄。

### Step 2：登記你的專案清單
打開 `workspace-registry.json`，將你的子專案填入 `projects` 陣列：
- `tier: "active-cloud"`：會部署上雲（如 Cloud Run）的 Web / API 服務，統一提供 `/api/health`
- `tier: "active-local"`：本機常駐服務、排程爬蟲或 CLI 工具
- `tier: "archived"`：封存唯讀專案（規則強制 AI 禁止修改或部署）

### Step 3：驗證工作區與接入前端範本
```bash
npm run ops:status     # 檢查本機常駐服務與 Port 佔用
npm run audit:all      # 檢查所有 active 專案的 TypeScript 型別與 .env 鍵名
npm run git:status     # 一次盤點主倉與所有子專案 Git 狀態
```
若專案包含 Canvas / WebGL / 互動特效，可直接複製 `templates/frontend/PerformanceGovernor.ts` 到專案的 `src/lib/` 中，自動獲得三檔畫質分級（`high` / `balanced` / `lite`）、DPR 上限鎖定（`<= 2`）與動態 FPS 降級能力。

---

## 內建規範總覽（`docs/rules/`）

| 檔案 | 適用情境 | 核心內容 |
| :--- | :--- | :--- |
| `AGENT_ROUTING_AND_GUARDRAILS.md` | 多模組改動、模型切換或連續失敗停損 | 手動雙模型分工、單次 1–3 檔上限、連錯 2 次停損交接、禁順手重構與未授權 `npm install` |
| `DEPLOY_AND_ROLLBACK.md` | Cloud Run 部署或資料庫 Schema 變更前 | `--no-traffic` 藍綠切換 SOP、Expand & Contract 向後相容、秒級回滾與禁線上盲修紅線 |
| `TESTING_STRATEGY.md` | 調整驗證層級或執行上線前審計 | L1（快檢）／L2（建置與巡檢）／L3（壓測、RWD 與新對話 Diff 審計）三層驗證與反作弊紅線 |
| `DB_AND_API_STANDARDS.md` | 修改 SQLite Schema 或公開 API | WAL / `busy_timeout` / `UNIQUE` 交易保護、Zod 邊界驗證、限流、隔離測試與後台 Telegram OTP 雙因素驗證 |
| `FRONTEND_PERF_BUDGET.md` | 開發前台頁面、互動動畫或反爬蟲 | 首屏 JS < 250KB、三檔自適應畫質、極端視口 RWD、Draw Call 預算、反爬蟲與蜜罐 |
| `COMPLIANCE_AND_A11Y_CHECKLIST.md` | 公開產品上線前合規驗收 | 隱私權與條款頁、一鍵清除本機資料、反暗黑模式、WCAG 2.1 AA 無障礙 20 項檢核 |
| `NEW_PROJECT_BASELINE.md` | 初始化新正式專案 | `/api/health`、500 異常上報、錯誤邊界與降級、技術 SEO 與一鍵開新專案腳手架 |
| `M4_RESOURCE_AND_CONCURRENCY.md` | 16GB 記憶體本機多專案開發 | 單一平行 `build` 上限、Dev Server 數量控制、孤兒程序清理 |
| `OPS_AND_QUEUE_PROTOCOL.md` | 維運巡檢、發版與夜間排單 | 狀態巡檢、雙軌自癒閉環、斷點佇列續跑規格 |

---

## 內建 CLI 指令總覽

| 指令 | 說明 |
| :--- | :--- |
| `npm run setup` | 由範本檔一鍵初始化 `.env`、`workspace-registry.json` 與 `logs/` |
| `npm run ops:status` | 檢視本機 LaunchAgent 常駐服務與註冊專案 Port 佔用狀態 |
| `npm run ops:incidents` | 精簡檢視 `logs/incident-queue.jsonl`（可加 `-- --clear-resolved` 清理已解決項目） |
| `npm run ops:clean` | 清理 `.tmp` 暫存檔（可加 `-- --ports` 釋放殘留開發 Port） |
| `npm run audit:all` | 跨專案檢查 `.env.example` vs `.env` 鍵名、`tsc --noEmit` 與 Git 狀態 |
| `npm run git:status` | 盤點工作區與所有 `active-*` 子專案的分支、未提交筆數與可清理 `hotfix/*` 分支 |
| `npm run test:prod` | 零依賴冒煙測試與階梯式高併發壓測（支援 `-- --project=<名>`、`-- --url=<URL>`、`-- --stages=10,30,50`） |
| `npm run verify:rwd` | Playwright 跨瀏覽器（Chromium / WebKit / Firefox）、5 大極端視口與 Slow 3G 弱網驗收（需本機安裝 Playwright） |
| `npm run backup:db` | 動態掃描 `workspace-registry.json` 中 `active-*` 專案的 SQLite 資料庫並執行 WAL 安全線上備份（預設保留 7 天） |
| `npm run new:project -- <name> --port=<port>` | 一鍵生成符合效能、錯誤邊界、反爬蟲、合規與技術 SEO 基線的 Next.js 15 新專案骨架並自動註冊（支援 `--dry-run`） |
| `npm run review:prep` | 零 Token 審計前處理：掃描敏感字（`sk-` / `AIza` / `BEGIN PRIVATE KEY` / 多餘 `console.log`）並輸出精簡 Diff 至 `.tmp/review-diff.patch` |

---

## 專案結構

```text
antigravity-starter-kit/
├── GEMINI.md                              # 極簡常駐協作憲法
├── .antigravityignore                     # 索引排除清單（防掃描 node_modules / logs）
├── .gitignore                             # 版控忽略清單（防誤傳 .env / .db / backups）
├── .env.example                           # 通用環境變數鍵名範本
├── workspace-registry.example.json        # 多專案單一事實來源範本
├── package.json                           # 零 Token CLI 總控入口
├── README.md                              # 說明文件
├── docs/
│   ├── AI_CONTEXT_HANDOFF.md              # 跨視窗與外部 AI 協作交接摘要範本
│   └── rules/                             # 9 份按需載入模組化規範
├── scripts/
│   ├── setup.mjs                          # 一鍵初始化腳本
│   ├── ops.mjs                            # 統一維運總控 CLI
│   ├── audit-projects.mjs                 # 跨專案環境與型別巡檢
│   ├── git-sync.mjs                       # 多倉 Git 狀態盤點
│   ├── load-and-smoke-test.mjs            # 零依賴冒煙與階梯式壓測
│   ├── verify-cross-platform.mjs          # 跨瀏覽器、極端視口與 Slow 3G 驗收
│   ├── backup-sqlite.mjs                  # 現役專案 SQLite 安全線上備份（含過期清理）
│   ├── new-project.mjs                    # 一鍵生成 Next.js 15 標準新專案骨架與自動註冊
│   └── review-prep.mjs                    # 零 Token 敏感字掃描與精簡審計 Diff 前處理
└── templates/
    └── frontend/
        └── PerformanceGovernor.ts         # 裝置效能分級與動態 FPS 降級控制器
```
