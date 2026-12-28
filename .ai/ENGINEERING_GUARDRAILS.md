# Antigravity 工程守門與上線驗收規範（ENGINEERING_GUARDRAILS.md）

本文件固化跨專案上線前不可妥協之工程驗收守門紅線，與 [GEMINI.md](../GEMINI.md)、[OPS_AND_QUEUE_PROTOCOL.md](../docs/rules/OPS_AND_QUEUE_PROTOCOL.md) 及 [FRONTEND_PERF_BUDGET.md](../docs/rules/FRONTEND_PERF_BUDGET.md) 互補。

## 1. UI、CSP 與表單互動上線強制紅線
- **雙視窗真實瀏覽器強制把關**：**凡涉及 UI 元件、CSP 設定或表單互動異動，上線前除線上端點審計外，必須通過桌面 `1440×900` 與手機 `390×844` 雙視窗零遮擋（固定底部欄與懸浮元件碰撞面積 `0 px²`）及零 `console.error`／`pageerror`／CSP 違規驗收，嚴禁僅憑 Mock 測試或 Honeypot 200 判定 PASS。**
- **標準指令**：`npm run audit:ui`（底層 `scripts/audit-ui-e2e.mjs`）。
- **四項不可妥協斷言**：
  1. **雙視窗巡檢**：同時覆蓋桌面 `1440×900` 與手機 `390×844` 視窗，且零水平溢出（`scrollWidth <= innerWidth + 1`）。
  2. **零錯誤與零 CSP 違規**：全程 `console.error === 0`、`pageerror === 0`、`securitypolicyviolation === 0`（特別防範 `connect-src` 遺漏 `blob: data:` 導致 WebGL / 3D 模型內嵌貼圖被攔截）。
  3. **手機版幾何零碰撞**：固定底部欄（如底部 Sticky CTA、底部導覽欄）與右下角懸浮元件（如問題回報按鈕、客服氣泡）之矩形交集面積必須嚴格為 **`0 px²`**。
  4. **互動／3D WebGL 材質實測（依專案啟用）**：若專案包含 Canvas／3D WebGL 互動場景，須於真實瀏覽器實際進入場景，斷言 `<canvas>` 渲染成功且靜態貼圖／模型資源載入零失敗、零 CSP 攔截。

## 2. 管理後台（Admin）權限邊界與本機服務韌性
- **管理後台驗收**：凡異動後台路由或認證機制，必須透過真實瀏覽器確認未登入正確呈現登入牆（無白畫面、無 500 錯誤、無 JS 報錯），且錯誤憑證送出必回傳 `401` 並顯示明確錯誤提示。
- **本機常駐服務重啟存活**：重啟本機常駐服務（如 `com.example.local-bot`）後，必須確認新 PID 穩定存活無 CrashLoop、零啟動報錯、純觀測零 Token 模式與 SQLite 備份同步路徑正常。

## 3. 雙分支同步與發版前必過清單
1. `npm run verify`（靜態守門、封存保護、`tests/invariants/` 只讀守衛）
2. `npm run test:invariants`（核心業務不變量）
3. `npm run test:workflow`（自動化維運腳本單元測試）
4. `npm run audit:all` / 線上端點審計
5. `npm run audit:ui`（雙視窗 UI、零遮擋與零 Console/CSP 實測）

## 4. 全鏈路說明同步紅線（Code → Rules → Docs/README → Bot Help）
- **同週期強制同步**：凡新增或修改 CLI 指令、巡檢腳本或系統功能，必須在**同一個 Commit 週期內**同步更新：
  1. **內部規則**：`AGENTS.md`、`.ai/ENGINEERING_GUARDRAILS.md` 與對應 `docs/rules/*.md`
  2. **對外文件**：`README.md` 及 `docs/` 總覽文件（`docs/ARCHITECTURE_AND_WORKFLOW.md`、`docs/AI_CONTEXT_HANDOFF.md`）
  3. **通知機器人說明**：本機通知機器人（如 `sample-local-bot`）內建 `/help` 說明與指令清單，驗證通過後重啟常駐服務確認生效
- **嚴禁分批補漏**：未完成全鏈路說明同步前不得宣告任務結案。
