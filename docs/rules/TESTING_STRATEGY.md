# 分級自動化驗證與審計策略（L1 / L2 / L3）

> 本文件為按需載入模組，調整驗證層級、建立測試流程或執行上線前審計時讀取。

## 1. 三層驗證架構總覽

| 層級 | 觸發時機 | 必要檢查項目 | 目標 |
| :--- | :--- | :--- | :--- |
| **L1 輕量快檢** | 每次小改（單檔／單模組調整後） | `npx tsc --noEmit` + 目標 Lint / 單測（優先讀 `workspace-registry.json` 的 `testCommand`） | 秒級攔截型別、語法與局部邏輯錯誤 |
| **L2 功能整合** | 單一功能完成、準備進入審計前 | `npm run build \| tail -n 30` + `npm run audit:all`（含前端四態與本機預覽） | 驗證建置完整性、跨專案 `.env` 與型別一致 |
| **L3 上線驗收** | 正式發版／切換流量前 | `npm run test:prod` + `npm run verify:rwd` + `npm run review:prep` 開新對話審計 | 驗證壓測穩定度、跨端 RWD 與無偏見 Diff 審計 |

## 2. 各層級執行細節

### L1：每次小改（Fast Feedback）
- 在目標專案目錄執行型別檢查與局部檢查：
  ```bash
  npx tsc --noEmit
  ```
- 若該專案已於 `workspace-registry.json` 設定 `testCommand`（例如 `"npm run lint && npx tsc --noEmit"`），直接執行該指令；若有單元測試框架，優先針對本次異動檔案執行目標單測，避免每次小改都全量重跑。

### L2：單功能完成（Feature Gate）
- 確認專案可完整通過生產建置（輸出加 `| tail -n 30` 避免洗版）：
  ```bash
  npm run build | tail -n 30
  ```
- 回到工作區根目錄執行跨專案巡檢，確認所有 active 專案的型別、`.env.example` vs `.env` 鍵名與 Git 狀態一致：
  ```bash
  npm run audit:all
  ```
- 若本次修改涵蓋前端畫面，必完成四態檢查（Loading / Empty / Error / Success）與本機預覽確認。

### L3：上線前最終驗收（Release Gate）
1. **冒煙與階梯式併發壓測**：
   ```bash
   npm run test:prod -- --project=<project-name>
   ```
   （若搭配 Cloud Run 藍綠部署，改對預覽網址執行 `-- --url=<preview-url>`，詳見 [DEPLOY_AND_ROLLBACK.md](./DEPLOY_AND_ROLLBACK.md)。）
2. **跨瀏覽器、極端視口與弱網驗收**：
   ```bash
   npm run verify:rwd
   ```
3. **零 Token 前處理 + 開新對話精簡 Diff 審計**：
   - 先於工作區執行：
     ```bash
     npm run review:prep
     ```
     自動掃描敏感字（金鑰、私鑰、多餘 `console.log`），並產出已剔除 lockfile、圖片與 build 產物的精簡 diff 至 `.tmp/review-diff.patch`。
   - **開啟全新對話視窗**，僅提供 `.tmp/review-diff.patch` 與本次需求規格進行獨立審計，避免原開發對話的確認偏誤（Confirmation Bias）與過長歷史雜訊。

## 3. 驗證反作弊紅線
- **禁止騙過綠燈**：嚴禁透過刪除測試案例、加上 `.skip` / `.only`、放寬斷言條件、關閉 ESLint 規則或補上 `@ts-ignore` / `as any` 來強行通過驗證。
- **測試失敗處置**：測試未過時必須修正程式缺陷；若確實為需求規格異動導致既有測試過時，須先向開發者明確說明並獲同意後，才可調整測試預期。
- **遵循停損規則**：同一驗證失敗連續修復 2 次仍未通過，立即依 [AGENT_ROUTING_AND_GUARDRAILS.md](./AGENT_ROUTING_AND_GUARDRAILS.md) 停損回報，不重複盲改。
