---
trigger: glob
globs: "**/*.ts, **/*.tsx, **/*.js, **/*.jsx, **/*.mjs, **/*.cjs"
description: 通用 TypeScript / JavaScript 程式碼規範、型別安全、錯誤處理與安全性檢查規則
---

# 程式碼規範（Coding Standards）

本規範適用於工作區內所有現役（`active-*`）專案的 TypeScript / JavaScript 檔案（`archived` 封存專案嚴禁修改）。

## 1. 命名慣例
- **變數與函式**：`camelCase`（例如 `fetchItemList`、`isLocalReady`）。
- **React 元件、Class 與型別 / Interface**：`PascalCase`（例如 `ItemCard`、`ProjectRegistryEntry`）。
- **常數**：`UPPER_SNAKE_CASE`（例如 `DEFAULT_TIMEOUT_MS`、`MAX_RETRY_COUNT`）。
- **檔案與目錄**：
  - 元件檔：`PascalCase.tsx` 或 `kebab-case.tsx`（沿用該專案既有慣例，不混用）。
  - 工具模組與腳本：`kebab-case.ts` / `kebab-case.mjs`。
  - API Route：遵循框架慣例（如 Next.js App Router 的 `route.ts`）。

## 2. 型別安全要求
- 禁止無故使用 `any`；若需承接外部資料，優先使用 `unknown` 並以 Zod 或 Type Guard 驗證縮窄。
- 函式參數與回傳值（特別是核心邏輯與 API 匯出函式）應具備明確型別，不依賴隱式推論。
- 程式碼異動後必跑 `npm run verify`（或專案對應的 `npx tsc --noEmit`）確認零型別錯誤。

## 3. 錯誤處理標準
- 禁止空的 `catch {}` 或靜默吞掉錯誤；至少需記錄結構化上下文或回傳明確錯誤訊息。
- API Route 應回傳一致的 JSON 結構與合理 HTTP 狀態碼（如 `400`、`401`、`404`、`500`），避免將內部 Stack Trace 直接暴露給前端。
- 外部呼叫（HTTP、資料庫、檔案系統、AI API）必須處理逾時、空值與異常情況。

## 4. 安全性檢查規則
- **機密管理**：嚴禁硬編碼 API Key、Token、密碼或真實連線字串；一律透過環境變數讀取，且禁止跨專案讀取 `.env`。
- **雲端環境變數**：若使用 Cloud Run，嚴禁使用 `--set-env-vars`，一律使用 `--update-env-vars`。
- **輸入與查詢安全**：所有外部輸入需驗證；資料庫查詢一律使用參數化查詢（Prepared Statements），禁止字串拼接 SQL。
- **既有架構保護**：不擅自修改既有的 DB Schema、API Route 契約、Prompt 參數與 `archived` 封存專案。
