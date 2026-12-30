# AI 跨視窗協作與開發治理規範

> **🔒 開工前去重與範圍衝突鎖紅線（最高優先級）**：任何工作階段在讀取大量檔案或修改任何程式碼前，**第一步**必須執行 `node scripts/task-dedup-lock.mjs claim --repo <repo> --task "<摘要>" --scopes "<路徑前綴>"`（狀態持久化於 `.ai/active-tasks.json`，內建 PID 存活與 2 小時 TTL 殭屍鎖自動回收）。若回傳非零退出碼（`exit 2`，判定為重複提示詞/意圖或同倉檔案範圍重疊），**嚴禁繼續探索或改檔**，必須第一時間回覆中止原因（含啟動時間、PID、目標範圍）並結束對話；若同倉路徑完全互不重疊（例如 `src/app/` vs `scripts/`）則允許並行登記。**例外放行**：緊急熱修可帶 `--preempt` 旗標回收同範圍舊鎖並接管；純只讀查詢（`status`、讀檔、日誌檢視）與 `.ai/release-hold.json` 狀態切換操作**豁免**登記去重鎖。任務正常完成或異常結束時必須執行 `node scripts/task-dedup-lock.mjs release` 清除登記。

> **🤖 全天候自動續跑與免確認放行白名單（最高優先級）**：自動續跑（`scripts/auto-resume.mjs`）偵測 `.ai/HANDOFF.md`（`in_progress` / `paused_quota` / `blocked`）、`.ai/audit-checkpoint.json` 與 `.ai/resume-schedule.json` 的 `resetAt`，時間一到自動以乾淨新工作階段喚醒 `agy`（預設最省額度模型參數與免互動確認旗標）跳過已完成 Commit 接續執行。除非任務明確標註 `"requireManualConfirm": true`，否則預設 `autoApproveResume: true`，**以下操作免人工確認自動放行**：讀取斷點檔續跑、常規編譯與型別檢查、單元/整合/護欄測試、`git commit` 與 `git push origin main`、本機服務平滑重啟。**硬阻斷黑名單（任何模式嚴禁自動執行）**：`git push --force` / `-f`、清空正式庫（`DROP TABLE` / `TRUNCATE` / 無條件 `DELETE`）、高危刪除（`rm -rf /`、`~`、`*`）。佇列多筆任務依序推進，單一任務連續失敗超過 3 次自動轉為 `paused_manual` 避免空轉。

與 [GEMINI.md](./GEMINI.md) 互補，提供跨 Agent 多視窗並行協作邊界與常用零 Token CLI 入口。核心鐵律、寫碼紀律與驗證規則請直接見 [GEMINI.md](./GEMINI.md)。

## 1. 常用零 Token CLI 入口
- 全域維運：`npm run ops:status`｜`npm run ops:bootstrap -- --check`（DR 環境校驗與排程範本比對）｜`npm run ops:test-alert -- --dry-run`（告警通道實測）｜`npm run audit:all`｜`npm run audit:ui`（雙視窗零遮擋與零 Console/CSP 報錯實測）｜`npm run audit:gcp`（GCP 成本與現網唯讀稽核）｜`npm run git:status`｜`npm run scan:security`｜`npm run backup:db`（含 `PRAGMA integrity_check`、查詢級還原驗證與 30 天滾動清理）｜`npm run uptime:probe`（每 15 分鐘零 Token 外部存活探針）
- 驗證與壓測：`npm run verify`（含 `check-guardrails` 與不變量守衛）｜`npm run verify:full`｜`npm run verify:rwd`｜`npm run test:prod`｜`npm run test:invariants`｜`npm run pipeline:gate`｜`npm run deploy:bg -- --service <project>`（Cloud Run 零停機藍綠切換＋`smokePaths`＋`--max-instances` 封頂）｜`npm run rollback:bg -- --service <project>`（一鍵秒級回滾至上一穩定版）｜`node scripts/auto-bluegreen-release.mjs [--dry-run] [--force-repo <name>]`（每日 07:00/19:00 自動藍綠排程、驗收與舊版清理）｜`node scripts/sync-ssot.mjs [--dry-run] [--auto-commit]`（確定性跨站 `gateStore.ts` SSOT 同步與 `tsc` 驗證）
- 自動改寫與守門修復：`npm run codemod:dry`｜`npm run codemod:apply`｜`npm run verify:fix`（零 Token AST 腳本，對應 `codemod-baseline.mjs` 與 `check-guardrails.mjs --fix`）｜`npm run hooks:install`
- 專案開案與審計：`npm run new:project`｜`npm run review:prep`｜`npm run review:packet`（零 Token 打包 Diff＋不變量狀態並複製剪貼簿）

## 2. 多視窗協作與交接
多視窗並行時以 `.ai/HANDOFF.md` 避免踩踏；單人單視窗的純問答、唯讀檢查或極小修正可豁免寫交接板。
- **開工必讀**：[.ai/HANDOFF.md](./.ai/HANDOFF.md) → [.ai/ARCHITECTURE.md](./.ai/ARCHITECTURE.md) → [.ai/DECISIONS.md](./.ai/DECISIONS.md)
- **收工更新**：有變更專案狀態或鎖定範圍時更新 `.ai/HANDOFF.md` 並解除鎖定；提交前核對 `git status`，發現非預期異動先停手回報。

### 三層權限邊界
多視窗並行或跨模組重構時依下表分工，避免互相覆蓋；單視窗小修且不涉跨層（如改元件順便修對應型別）可豁免。
| 層級 | 允許修改範圍 | 禁令 |
| :--- | :--- | :--- |
| **前端視圖層** | `src/app/`、`src/components/` | 禁動 DB Schema、API、排程 |
| **後端與腳本層** | `src/app/api/`、`src/lib/`、`scripts/` | 禁動前端視覺與樣式 |
| **文件與架構層** | `docs/`、`.ai/`、`*.md` | 禁改業務程式碼 |

## 3. 紅隊審計雙階段拆分
- **適用邊界**：僅限「全專案安全審計」需拆分兩視窗，避免掃描與大改混在一起難以審查；單一明確漏洞的定點修復直接處理即可。
- **Phase 1（唯讀審計）**：先跑 `npm run scan:security` 等靜態篩檢，只檢查 API、Webhook、認證 middleware、環境變數、外部指令與 DB 寫入；忽略 `archived`、`node_modules`、建置產物與文件。依 [RED_TEAM_AUDIT_TEMPLATE.md](./docs/rules/RED_TEAM_AUDIT_TEMPLATE.md) 將 P0/P1 風險寫入 `.ai/HANDOFF.md` 後立即結束，請使用者開新視窗執行 Phase 2。
- **Phase 2（定點修復）**：在新視窗讀 `.ai/HANDOFF.md` 清單定點修改，跑驗證與健康檢查後更新狀態。

## 4. 規格驅動開發（Spec-First）
- **適用邊界**：僅在「建立全新專案」或「規劃跨模組大型新功能」時啟動，避免做到一半才發現範圍沒對齊；修 Bug、微調樣式或明確小任務直接處理。
- **做法**：寫程式前確認目標、核心功能、不做什麼（Out of Scope）、資料與畫面、驗證標準，寫進該子專案目錄下的 `spec.md`（禁寫根目錄），核准後再動工。

## 5. AI 整塊開發、分支緩衝與不變量防線

### 5.1 契約優先與整塊開發（Contract-First）
1. **禁止微切分任務**：單一完整功能（含資料結構、核心邏輯、API／狀態機、UI 互動）必須由單一 Agent 在同一個連貫上下文中一次開發完成，禁止拆成碎票。
2. **契約先行鎖定（Contract-First）**：動手寫業務實作前，Agent 必須先輸出型別定義、Schema 或狀態機介面契約並通過靜態編譯檢查，鎖定後再全量實作；除錯階段非架構級變更不得破壞已鎖定契約。
3. **按狀態邊界並行**：僅當兩任務資料流與狀態機完全獨立時，才允許從 `staging` 切出 `feat/<task-name>` 子分支派發 Sub-agent 並行開發。

### 5.2 `staging` 緩衝層與主幹自動晉升／回滾
1. **分支流向**：開發與修復 Agent 通過本地靜態檢查與單元測試後，一律合併至 `staging`（禁止直接推送或合併至 `main`）。
2. **自動晉升與回滾（`npm run pipeline:gate`）**：`scripts/pipeline-gate.mjs` 監聽 `staging` 最新提交並執行整合、不變量模擬與無頭冒煙測試；全綠自動 `git checkout main && git merge --ff-only staging`，任一紅燈自動 `git revert --no-edit <bad_commit>` 還原 `staging` 並寫入異常佇列。

### 5.3 只讀不變量測試防線（Immutable Invariants）
1. 核心業務規則不變量（狀態機合法轉換、數值守恆／期望值、關鍵 API 輸出契約）存放於 `tests/invariants/`。
2. 一般開發與除錯 Agent **嚴禁修改或刪除** `tests/invariants/` 內任何檔案；由 `.githooks/` 與 `npm run verify`（`scripts/check-guardrails.mjs`）雙重阻斷，僅允許帶有 `[INVARIANT-UPDATE]` 授權標記之規格變更任務修改。

### 5.4 背景巡檢錯誤簽章去重與重試熔斷器
1. 異常收集以 `Error Type + 核心 Stack Trace 路徑與行號` 雜湊產生唯一 Error Signature，比對未結案佇列僅累加次數與最新日誌，禁止重複建立修復任務。
2. 同一簽章連續自動修復並驗證失敗達 **3 次** 時，立即熔斷標記為 `CIRCUIT_OPEN (BLOCKED)` 停止派發，並將簽章、3 次嘗試變更摘要與根因推測寫入 `.ai/HANDOFF.md`「人工介入／架構升級區」。

### 5.5 持久化資料 Schema 只增不刪與藍綠回滾相容紀律
1. **Schema 只增不刪（Additive-only）**：持久化資料與 SQLite Schema 嚴守只增不刪相容紀律，**禁止直接刪除或重命名既有欄位與資料表**（新增欄位須附預設值或允許 `NULL`），確保舊版 Revision 與本機產物快照隨時可無縫回滾。
2. **藍綠發版與外部存活**：Cloud Run 正式發版使用 `npm run deploy:bg -- --service <project>`（以 `--no-traffic --tag candidate` 探測通過才切流量，失敗保留藍版並寫入 `needs_human`）；線上公開站點由 `npm run uptime:probe` 定期零 Token 探測（連續 2 次失敗才去重告警）。
3. **預覽埠與常駐埠生命週期**：常駐埠 `3000`、`3005` **永久保護**；自動化腳本啟動的暫存測試埠（如 `3199`）於驗收（含 `audit:live` / `audit:ui`）通過後立即釋放；人工開發啟動的本機預覽埠（如 `3011`）保留供檢視並於結案附上連結，於每日自動藍綠發版完成時自動回收。
4. **每日 07:00 / 19:00 自動檢測與藍綠發版排程（`scripts/auto-bluegreen-release.mjs`）**：透過 `scripts/launchd/com.craftlab.auto-bluegreen-release.plist` 範本定時觸發（動態解析 Node 路徑，帶 `--scheduled`），內建 `.ai/auto-release.lock` 防重入鎖（含 `isPidAlive` 死鎖回收）與 Telegram 總結戰報。對 `workspace-registry.json` 中可部署 `active-cloud` 站點檢測差異，通過**三重安全防撞跳過條件**（無 `.ai/active-tasks.json` 活躍任務或 `.ai/resume-schedule.json` `pending` 續跑任務、工作區乾淨且已推送 `origin/main`、未列入 `.ai/release-hold.json` 暫緩清單）且領先線上版本者，依序執行 `tsc`/`build` → `deploy:bg` → 線上驗收（帶 `GATE_AUDIT_BYPASS_TOKEN`）→ 回收該倉人工預覽埠（嚴守永久保護 `3000`、`3005` 常駐埠）→ Cloud Run GC（保留最近 3 版），流程結尾非阻塞呼叫 `scripts/workspace-housekeeping.mjs --notify`（失敗僅記 `WARN` 不影響發版狀態），並自動更新 `release-status.json`（及若存在的 `docs/RELEASE_LOG.md`）執行 `git commit` 與 `git push origin main`。
   - **四大防呆例外**：(a) **網路與補跑時間窗**：啟動先探測 GitHub/GCP 連通性（重試 3 次×10s），斷網靜默延後不發誤報；若距原定 `07:00` / `19:00` 超過 2 小時才被休眠喚醒補跑，直接靜默略過。(b) **跨站 SSOT 一致性守門**：部署前先呼叫 `scripts/sync-ssot.mjs`（正式模式自動帶 `--auto-commit`）嘗試自動對齊，無法對齊時才觸發全域暫緩；接著跑 `check-guardrails.mjs`、比對多份 `gateStore.ts` SHA-256 完全一致，且無跨站同步中未完成任務，否則全域暫緩推版。(c) **驗收失敗自動回滾＋自動 Hold**：切流量後若線上健康／UI 驗收失敗，立即執行 `rollback:bg` 切回上一穩定 Revision，並將該倉寫入 `.ai/release-hold.json`（`reason: "auto_rollback_on_error"`）且發 Telegram 警報。(d) **分層原則**：`GEMINI.md` 僅放精簡紅線索引（維持 `<= 3,350 bytes`、硬上限 `< 3,500 bytes`），細節統一收斂於本檔。
   - **Cloud Run 保留最近 3 版自動清理（垃圾回收）**：每個服務藍綠部署且線上驗收通過後，`auto-bluegreen-release.mjs` 自動查詢該服務 Cloud Run Revisions，僅保留「目前承接流量的現行版本」與「最近 2 個歷史版本（共 3 版供緊急回滾）」，刪除更舊的閒置 Revision，並同步清理 Artifact Registry / Container Registry 中對應服務已無任何 Revision 引用的無標籤（untagged / orphaned）Docker 映像檔；刪除 Revision 失敗時自動保護其映像檔 digest，且任何清理異常僅記 `WARN` 不影響已成功的發版結果。
   - **確定性跨站 SSOT 同步規範（`scripts/sync-ssot.mjs`）**：以單一真相來源比對由 `workspace-registry.json` 動態推導之有後台／門禁可部署站點（`tier === "active-cloud" && !localReadyOnly && hasAdmin !== false`）的 `src/lib/gateStore.ts` SHA-256；支援 `--dry-run`、`--auto-commit`、`--json`。偵測到不一致且目標倉庫工作區乾淨時，自動複製覆蓋並執行 `npx tsc --noEmit`（驗證失敗自動還原原檔）；加上 `--auto-commit` 時自動建立標準化 Commit 並推送 `origin/main`。工作區不乾淨時跳過覆蓋不影響進行中改動。

### 5.6 UI、CSP 與表單視口零報錯驗收紅線
- 凡涉及 UI 元件、CSP 設定或表單互動異動，上線前除線上端點審計外，必須通過 Playwright 視口實測（**外部／完整三視口 `1920×1080`、`768×1024`、`390×844`；快速雙視口冒煙 `1920×1080`、`390×844`**）零遮擋（固定底部欄與懸浮元件碰撞面積 `0 px²`）及零 `console.error`／`pageerror`／CSP 違規驗收，**嚴禁僅憑 Mock 測試或 Honeypot 200 判定 PASS**（標準指令 `npm run audit:ui`，詳見 [.ai/ENGINEERING_GUARDRAILS.md](./.ai/ENGINEERING_GUARDRAILS.md)）。

### 5.7 全鏈路說明同步紅線（Code → Rules → Docs/README → Bot Help）
- 凡新增或修改 CLI 指令、巡檢腳本或系統功能，必須在**同一個 Commit 週期內**同步更新內部規則（`AGENTS.md` / `.ai/ENGINEERING_GUARDRAILS.md` / `docs/rules/`）、對外文件（`README.md` / `docs/`）以及本機通知機器人內建 `/help` 說明並重啟服務，**嚴禁分批補漏**。

### 5.8 額度中斷自動續跑與無感交接（Auto-Resume on Quota Recovery）
1. **進度即時落盤（Checkpointing）**：多步驟任務每完成一個原子步驟（檔案修改、建置、部署、驗收），必須立即將「當前進度、已完成項、剩餘待辦項與下一步指令」寫入 `.agent/state/active-task.json`（格式見 `.agent/state/active-task.schema.json`；發版任務同步 `release-status.json`）。
2. **額度恢復零提示接手（Zero-Prompt Auto-Resume）**：任務因 API／模型額度耗盡（429、Quota exceeded、Rate limit）中斷（狀態 `PAUSED_QUOTA`，或 `IN_PROGRESS` 但心跳逾時）後，一旦額度恢復或喚醒探針觸發，系統必須自動讀取最後檢查點並**直接接續執行未完成步驟**，**禁止卡在等待使用者手動輸入「繼續」**。
3. **機制**：`npm run auto-resume`（`scripts/auto-resume.mjs`，零 Token）由 `remote-agent-bot` 每 5 分鐘輪詢；額度類失敗指數退避（5→10→15 分鐘封頂），非額度失敗 3 次熔斷為 `BLOCKED`，完成後標記 `COMPLETED` 並發 Telegram 通知（僅一次）。

## 6. 驗證
詳見 [GEMINI.md §3 驗證](./GEMINI.md#3-驗證)。

<!-- AGY_MODELS_START -->
### 自動同步模型選用矩陣（單一真相來源：`.ai/agy-models.json`，更新：2026-12-30，來源：`api_direct`）

| 序 | 模型名稱 | 邏輯 ID | 思考層級 | 定位標籤 |
| :--- | :--- | :--- | :--- | :--- |
| 1 | Gemini 4 Carbon | `gemini-4-carbon` | LOW / MEDIUM / HIGH | 預設推薦 · High/Med/Low |
| 2 | Gemini 4 Neon | `gemini-4-neon` | LOW / MEDIUM / HIGH / XHIGH | XHigh/High/Med/Low |
| 3 | Gemini 4 Hydrogen | `gemini-4-hydrogen` | LOW / MEDIUM / HIGH / XHIGH | XHigh/High/Med/Low |
| 4 | Gemini 4 Argon | `gemini-4-argon` | LOW / MEDIUM / HIGH | High/Med/Low |
| 5 | Gemini 4 Hydrogen (Orchestrator) | `gemini-4-hydrogen-orchestrator` | Auto | 多代理統籌 |
| 6 | Claude Opus 5.5 | `claude-opus-5-5` | LOW / MEDIUM / HIGH / MAX | Max/High/Med/Low |
| 7 | Claude Sonnet 5.5 | `claude-sonnet-5-5` | LOW / MEDIUM / HIGH / MAX | Max/High/Med/Low |

**抽象角色自動映射（`roles`）**：
- 架構審計 / 紅隊審查 (`architect_audit`) → Claude Opus 5.5 (`claude-opus-5-5`)
- 重型開發 / 跨模組重構 (`heavy_dev`) → Gemini 4 Neon (`gemini-4-neon`)
- 日常微批次 / 快速修改 (`daily_micro_batch`) → Gemini 4 Carbon (`gemini-4-carbon`)
- 多代理統籌 (`orchestrator`) → Gemini 4 Hydrogen (Orchestrator) (`gemini-4-hydrogen-orchestrator`)
- 備援深度推理 (`fallback_reasoning`) → Claude Sonnet 5.5 (`claude-sonnet-5-5`)
<!-- AGY_MODELS_END -->
