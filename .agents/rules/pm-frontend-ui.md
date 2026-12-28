---
trigger: glob
globs: "**/*.tsx, **/*.jsx, **/*.html, **/*.css, **/*.vue, **/*.svelte"
description: PM 導向前端介面、黃金標準視覺設計系統與素材複用規範
---

# PM 導向前端介面與黃金標準視覺規範

> 所有公開網站與未來新建頁面、子專案一律強制沿用本設計規範，禁止各自重造風格或私自變更主色票與頂欄結構。

## 1. 雙主題色票 Token（單一主色 `#6D4AFF`）
- **Light Mode**：`--bg-canvas: #F7F7FA`、`--bg-surface: #FFFFFF`、`--bg-subtle: #EFEFF4`、`--border-subtle: #E2E1E8`、`--text-primary: #16141C`、`--text-secondary: #5E5C6B`
- **Dark Mode（`html.dark`）**：`--bg-canvas: #16141C`、`--bg-surface: #1C1B24`、`--bg-subtle: #262430`、`--border-subtle: #2A2833`、`--text-primary: #FFFFFF`、`--text-secondary: #8E8C99`
- **品牌主色**：`--accent-primary: #6D4AFF`（僅用於 Primary Action、選中態與品牌徽章）。
- **字型系統**：品牌主標與數字一律使用統一 `font-mono`（`ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, Liberation Mono, monospace`）與 `tabular-nums`。
- **嚴禁**：藍紫漸層背景、發光霓虹陰影、標題 Emoji。

## 2. 頂部導覽列標準（主站 Header & 內頁 DemoTopBar）
- **主站頂欄（固定 64px）**：
  - 外層：`sticky top-0 z-50 h-16 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]`
  - 內層：`mx-auto flex h-full max-w-6xl items-center justify-between gap-3 px-5`
  - **左側品牌識別區**：
    - 方框徽章：`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[#6D4AFF]/30 bg-[#6D4AFF]/[0.12] font-mono text-xs font-bold text-[#6D4AFF]`
    - 品牌字標：`truncate font-mono text-sm font-bold uppercase tracking-wider text-slate-900 md:text-base dark:text-white`
  - **中段導覽去重**：僅放核心區塊錨點，不與右側 CTA 按鈕或頁尾法律連結重複。
  - **右段操作群**：實心 `#6D4AFF` 主按鈕（若有）＋ 次要框線按鈕統一命名為 **`後台`** ＋ `ThemeToggle`（`h-9 w-9 rounded-lg border`）。
- **內頁頂欄（三段式 `DemoTopBar`）**：固定 `sticky top-0 z-50 h-16 border-b`、`max-w-6xl mx-auto px-5`，左段純文字 `← 返回 ...`，中段單行切換，右段單一操作或 `ThemeToggle`。

## 3. 內嵌表單卡片與極簡頁尾標準
- **內嵌表單卡片（禁止懸浮按鈕遮擋）**：
  - 互動表單（聯絡、預約、問題回報）一律採底部內嵌圓角卡片：`rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 md:p-8`、`rounded-xl` 輸入框（必配 `<label htmlFor>` 與 Honeypot）、左下角隱私權提示 ＋ 右下角實心 `#6D4AFF` 送出按鈕。
  - 禁止於右下角放置懸浮回報小按鈕遮擋畫面。
- **極簡單列頁尾（Footer）**：
  - `border-t py-8`，內層 `max-w-6xl mx-auto px-5` 單列左右對齊；左側統一 **`© 2026 Egg STUDIO. All rights reserved.`**，右側統一 `隱私權政策`（`/privacy`）與 `服務條款`（`/terms`）。

## 4. 素材複用與四態交互
- 優先複用既有設計 Token、`lucide-react` 線性圖示與共用版型元件；嚴禁為單一頁面重新製作風格不一的裝飾插圖。
- 網站 Favicon（`src/app/icon.svg`）統一採 `#16141C` 底＋`#6D4AFF` 淡紫框底符號模板。
- 每個資料區塊與按鈕必實作 `Default`、`Loading`（骨架屏）、`Empty`（引導）、`Error`（明確提示）。

## 5. 驗收與發版進程邊界
- 本機驗收必檢 Light / Dark 雙主題 × 桌機（`1440×900`）／手機（`390×844`）雙視口（零 Console Error、零水平溢位、頂欄 `64px`）。
- 預設採「內版結案（Local-First）」：本地驗收通過後即終止暫存測試進程並釋放 Port，再提交推送至 `origin main`；僅在明確收到「進版／批次上線」指令時才觸發雲端部署。
