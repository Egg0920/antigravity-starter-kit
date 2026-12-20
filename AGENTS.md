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

## Red Team Audit & Remediation Protocol (紅隊審計與修復鐵律)

當使用者要求執行「紅隊審計」、「安全檢查」或「漏洞排查」時，**嚴格禁止**在單一對話視窗內一條龍執行「全專案掃描 + 改碼 + 重啟」。必須強制拆分為兩個獨立階段與獨立對話執行：

### Phase 1：唯讀審計（指定模型：`Gemini 4 Neon (High)`；極高風險核心系統可選 `Gemini 4 Neon (Extra)`）
1. **先跑零 Token 靜態篩檢**：優先執行單行終端機指令（如 `npm run scan:security`、`npm audit --omit=dev` 或針對 `eval`、`exec`、`spawn`、`process.env`、`dangerouslySetInnerHTML` 的 `rg` 搜尋），禁止盲目逐檔讀取。
2. **嚴格目錄邊界**：
   - **僅檢查**：API 路由、Webhook/Bot 訊息處理器、認證與權限中介層（middleware）、環境變數讀取處、外部指令/子程序呼叫、資料庫寫入邏輯。
   - **絕對忽略**：`archived` 封存專案、`node_modules`、`.next`、`dist`、`build`、`logs`、`*.test.*`、`*.spec.*`、純靜態資源與 Markdown 文件。
3. **禁止修改與重啟**：Phase 1 為「絕對唯讀」，禁止修改任何程式碼、禁止執行寫入操作或重啟服務。
4. **交接與強制停機（Stop Condition）**：
   - 僅列出實質風險（P0 致命漏洞、P1 高風險缺陷），無風險項目直接省略。
   - 將修復清單依下方標準格式寫入 `.ai/HANDOFF.md`（覆寫「待辦修復清單」區塊），完成後**立即結束回應並明確提示使用者：「Phase 1 審計完成，請關閉目前視窗，開新對話並切換至 `Gemini Helium (Medium)` 執行 Phase 2 修復」**，嚴禁繼續往下執行。

### Phase 2：照單修復與驗證（必須在全新對話視窗執行，指定模型：`Gemini Helium (Medium)`；單純檔案修改或低風險調整可選 `Gemini Helium (Low)`）
1. **讀取交接檔**：讀取 `.ai/HANDOFF.md` 中的審計清單，嚴禁重新對全專案進行發散式掃描。
2. **定點修改**：嚴格依照清單指定的檔案與行號進行最小化修改。
3. **驗證與重啟**：執行專案既有的驗證指令（如 `npm run verify`）與單一問題的驗證測試，確認通過後再執行服務安全重啟與健康檢查，並更新 `.ai/HANDOFF.md` 狀態為已完成（嚴禁自動部署上雲）。

### `.ai/HANDOFF.md` 審計修復標準格式
```markdown
## Red Team Audit Findings ([日期] - [專案名稱])
- **狀態**：待執行 Phase 2 修復（建議執行模型：`Gemini Helium (Medium)`）
- **目標專案**：`[專案路徑]`

### [P0/P1] 問題簡稱
- **位置**：`檔案路徑:行號`
- **風險與觸發**：（兩句話以內說明攻擊路徑或崩潰條件）
- **修復指令**：（明確指出要替換或新增的程式碼邏輯）
- **驗證指令**：（單行 CLI 測試指令，例如 `curl -I ...` 或測試腳本）
```
