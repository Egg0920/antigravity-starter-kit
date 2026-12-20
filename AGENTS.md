# AI 跨視窗協作與開發治理規範（AGENTS / 通用精簡版）

本文件與 [GEMINI.md](./GEMINI.md) 互補，提供跨 Agent（Codex、Claude、Antigravity 等）多視窗並行協作的快速索引。

## 1. 多視窗並行防踩踏與交接規範
每個對話視窗（Session）遵守單一職責與狀態外置原則，以 `.ai/HANDOFF.md` 作為跨視窗交接板。

### 開工前必讀順序（Read Before Act）
1. [.ai/HANDOFF.md](./.ai/HANDOFF.md)（即時鎖定與進度）
2. [.ai/ARCHITECTURE.md](./.ai/ARCHITECTURE.md)（專案分級與規則索引）
3. [.ai/DECISIONS.md](./.ai/DECISIONS.md)（核心鐵律與權限邊界）

### 三層權限邊界
| 層級 | 允許修改範圍 | 既有禁令 |
| :--- | :--- | :--- |
| **前端視圖層** | `src/app/`、`src/components/`（UI/RWD/互動） | 禁更動 DB Schema、API、排程 |
| **後端與腳本層** | `src/app/api/`、`src/lib/`、`scripts/` | 禁更動前端視覺元件與樣式 |
| **文件與架構層** | `docs/`、`.ai/`、`*.md` | 禁直接修改業務程式碼 |

> 全層級均維持 [GEMINI.md](./GEMINI.md) 禁令：嚴禁修改 `archived` 封存專案、嚴禁自動部署至正式環境。

### 四大防呆鐵律
1. **開工必讀、收工必寫交接板**：開工前必依序讀取 `.ai/HANDOFF.md` → `.ai/ARCHITECTURE.md` → `.ai/DECISIONS.md` 確認檔案鎖定狀態與規則；收工前**強制更新** [.ai/HANDOFF.md](./.ai/HANDOFF.md) 進度並解除鎖定。
2. **提交／發版前核對 `git status`**：嚴禁無差別全專案格式化；若發現非本視窗鎖定範圍的異動，立即停手並回報使用者。
3. **前端異動先預覽、後發版**：畫面修改後優先透過本機預覽或預覽環境確認手機與桌面顯示正常，再進入發版流程。
4. **修改後強制驗證**：程式碼異動完成後必跑 `npm run verify`（或專案對應的建置／測試腳本）；未通過一律不准進入推版流程。
