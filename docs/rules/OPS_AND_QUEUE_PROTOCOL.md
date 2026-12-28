# 維運、發版、雙軌自癒與夜間排單規範

> 本文件為按需載入模組，執行發版、維運巡檢、雙軌自癒或斷點排單時讀取。

## 1. 狀態檢查與手動發版
- 線上與本機巡檢：優先讀取 `./workspace-registry.json`，並透過零 Token CLI 執行 `npm run ops:status`、`npm run audit:all`、`npm run git:status` 或 `npm run test:prod`。
- 手動發版原則：本機完成 `npx tsc --noEmit`、`npm run build` 與跨瀏覽器冒煙驗收後，再由開發者手動執行部署腳本（Cloud Run 一律強制 `--update-env-vars`，嚴禁 `--set-env-vars`），並將紀錄留存於 `logs/releases.jsonl` 與 `docs/RELEASE_LOG.md`。
- 外部網站部署完成後，必主動列出：可轉傳的**外網前台公開連結**（含主要更新區塊）與**外網後台連結**（如 `/admin`）。
- **部署正式版後自動清理本機測試進程（強制收尾）**：凡執行正式環境部署（`deploy:bg` / Cloud Run 推版）且線上全端驗收（`audit:live` / `audit:ui`）通過後，必須自動終止本次任務為了預覽或驗收而啟動的本機暫存 HTTP/Next.js 測試伺服器進程（並確認對應 Port 已釋放），僅保留系統常駐 LaunchAgent 服務，嚴禁將暫存測試伺服器遺留在背景佔用記憶體。
- **前端預覽與 UI/CSP 上線守門**：UI 異動後先透過本機預覽確認手機與桌面正常，再交由開發者手動發版。**凡涉及 UI 元件、CSP 設定或表單互動異動，上線前除線上端點審計外，必須通過桌面 `1440×900` 與手機 `390×844` 雙視窗零遮擋（固定底部欄與懸浮元件碰撞面積 `0 px²`）及零 `console.error`／`pageerror`／CSP 違規驗收（`npm run audit:ui`／`scripts/audit-ui-e2e.mjs`），嚴禁僅憑 Mock 測試或 Honeypot 200 判定 PASS**（詳見 `.ai/ENGINEERING_GUARDRAILS.md`）。

## 2. 雙軌自動維運閉環
- **軌道 A（`config_or_infra`）**：由常駐監控服務每 5 分鐘巡檢，連續失敗即發送通知警報（附冷卻視窗）並零程式碼自動回滾 Cloud Run 舊版或拉起本機服務（0 Token）。
- **軌道 B（`module_bug`）**：平日零 Token 去重累積於 `logs/incident-queue.jsonl`，定時由自動化腳本依嚴重度與影響範圍分流模型，切 `hotfix/weekly-YYYYMMDD` 分支修復並寫入 `docs/HOTFIX_REPORT.md`；高風險保留現場標記 `needs_human`。

## 3. 夜間無人值守自動續跑佇列
- 遇配額不足須中斷時，將剩餘步驟、目標檔案與驗收指令原子寫入 `<WORKSPACE_ROOT>/task-queue/pending.json`（欄位：`id`、`title`、`projectPath`、`targetModel`、`prompt`、`createdAt`、`status: "pending"`、`retryCount: 0`、`lastError: ""`、`finishedAt: null`）。
- 使用者要求「排入佇列、暫不執行」時，僅寫入 `pending.json` 即結束，交由排程佇列執行器（FIFO）自動續跑。

## 4. 規格變更同步檢核表（Spec-to-Doc Mapping 與雙向文件同步機制）
凡觸發以下任一異動，須於同一個任務回合內同步更新對應本機規範與文件，嚴禁事後補件；若異動涉及全局架構、規格、CLI 指令、技術棧或硬性門檻，結案時**必須主動輸出「可直接複製貼回外部 AI 筆記本（跨視窗協作與系統架構交接摘要，對應第 1～4 節）」的完整替換 Markdown 區塊**，確保外部規劃 AI 的記憶與本機 100% 同步。若本次任務無任何規格／文件需異動，須於結案摘要明確註記「無規範文件需同步」：

| 觸發條件 | 對應必改本機文件 | 外部 AI 筆記本交接摘要同步（對應第 1～4 節） |
| :--- | :--- | :--- |
| 新增／修改通知機器人指令或服務 | 同步更新 `<bot-project>/docs/overview.md` | 若異動全局維運或常用指令，結案須輸出對應替換 Markdown 區塊（第 2／3 節） |
| 新增／修改共用自動化腳本（`npm run ...`／CLI 指令） | 同步更新 `package.json` 與對應 `docs/rules/*.md` | **必同步**：結案須輸出完整替換 Markdown 區塊（對應第 3 節常用 CLI 指令） |
| 新增專案或變更 Port／網域／發布狀態／分級 | 同步更新 `workspace-registry.json`、`release-status.json` 與 `docs/ARCHITECTURE_AND_WORKFLOW.md` | **必同步**：結案須輸出完整替換 Markdown 區塊（對應第 1 節專案地圖與分級） |
| 新增／變更硬性技術門檻（效能、安全、DB、合規）或全局架構／技術棧 | 同步更新對應 `docs/rules/*.md`、`GEMINI.md` 與 `docs/ARCHITECTURE_AND_WORKFLOW.md` | **必同步**：結案須輸出完整替換 Markdown 區塊（對應第 1／2／4 節架構、技術棧與規範門檻） |

## 5. 終端機自動核准白名單（Auto-Approve）規範
- **設定檔位置**：工作區層級 `<WORKSPACE_ROOT>/.vscode/settings.json` 優先級高於使用者層級 `~/Library/Application Support/Antigravity/User/settings.json`，所有日常開發白名單以工作區設定為準。
- **允許自動執行（`true`）**：唯讀檢查（`ls`、`cat`、`head`、`tail`、`file`、`wc`、`pwd`、`which`、`grep`、`find`、`rg`）、日常 Git 操作（`git status`/`diff`/`log`/`show`/`branch`/`add`/`commit`/`push`）、建置與驗證（`npm run build`/`lint`/`verify`/`ops:status`/`audit:all`/`git:status`、`npm test`、`npx tsc`）及指定維運腳本。
- **強制人工確認（`false`）**：嚴禁將 `rm -rf`、`git push --force`、`git reset --hard`、`gcloud run deploy`、`kill`、`pkill` 及未列管之泛用執行器（`bash`、`sh`、`node`、`python3`、`npx`、`curl`）納入自動核准；另含管線（`|`）或複合運算符（`&&`）之指令若觸發前綴比對失敗，仍需人工確認或拆分為單一指令執行。

## 6. 額度中斷自動續跑與無感交接（Auto-Resume on Quota Recovery）
- **進度即時落盤**：代理執行多步驟任務時，每完成一個原子步驟（檔案修改、建置、部署、驗收）必須立即把「當前進度、已完成項、剩餘待辦項與下一步指令」寫入 `.agent/state/active-task.json`（欄位見 `.agent/state/active-task.schema.json`，寫入需 `.tmp` + rename 原子覆蓋；發版任務另同步 `release-status.json`）。`status` 僅允許 `IN_PROGRESS`／`PAUSED_QUOTA`／`COMPLETED`／`BLOCKED`。
- **額度恢復自動接手**：因 API／模型額度耗盡（`429`、`Quota exceeded`、`Rate limit`）中斷的任務，額度恢復或喚醒探針觸發後，必須自動讀取最後檢查點並直接接續未完成步驟，禁止等待使用者輸入「繼續」。
- **守護腳本**：`npm run auto-resume`（`scripts/auto-resume.mjs`，`--dry-run` 僅檢視）。`remote-agent-bot` 每 5 分鐘零 Token 輪詢（IDE 進程休眠也能自醒）：
  - `PAUSED_QUOTA` 且已過 `nextRetryAt` → 可選探針（`AUTO_RESUME_QUOTA_PROBE_CMD`，退出碼 0 代表可用）通過後續跑；
  - `IN_PROGRESS` 但 `updatedAt` 逾 20 分鐘（`AUTO_RESUME_STALE_MS`）視為進程被中斷並自動接手；
  - 額度類錯誤指數退避 5→10→15 分鐘（上限 15）；非額度失敗累計 3 次熔斷為 `BLOCKED` 並通知人工；
  - 全部步驟與 `verifyCommand` 通過後標記 `COMPLETED`，Telegram 僅通知一次（`notifiedAt` 去重），不得重複執行。
- **安全**：檢查點內的步驟指令僅允許 `npm`／`node`／`npx` 開頭，以 `execFile` 執行（不經 shell）；執行期檔案（`active-task.json`、`.lock`）不入版控。
- 驗證：`node --test tests/workflow/auto-resume.test.mjs`（模擬 `PAUSED_QUOTA` → 續跑 → `COMPLETED`）。
