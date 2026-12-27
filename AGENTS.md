# AI 跨視窗協作與開發治理規範

與 [GEMINI.md](./GEMINI.md) 互補，提供跨 Agent 多視窗並行協作邊界與常用零 Token CLI 入口。核心鐵律、寫碼紀律與驗證規則請直接見 [GEMINI.md](./GEMINI.md)。

## 1. 常用零 Token CLI 入口
- 全域維運：`npm run ops:status`｜`npm run audit:all`｜`npm run git:status`｜`npm run scan:security`｜`npm run backup:db`
- 驗證與壓測：`npm run verify`（含 `check-guardrails`）｜`npm run verify:full`｜`npm run verify:rwd`｜`npm run test:prod`
- 自動改寫與守門修復：`npm run codemod:dry`｜`npm run codemod:apply`｜`npm run verify:fix`（零 Token AST 腳本，對應 `codemod-baseline.mjs` 與 `check-guardrails.mjs --fix`）
- 專案開案與審計：`npm run new:project`｜`npm run review:prep`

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

## 5. 驗證
詳見 [GEMINI.md §3 驗證](./GEMINI.md#3-驗證)。
