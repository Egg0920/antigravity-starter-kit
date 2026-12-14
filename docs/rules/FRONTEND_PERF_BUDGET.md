# 前端包體與 5 年內裝置順跑效能規範（Frontend Performance Budget）

本規範旨在確保工作區內所有前台網站與互動應用（WebGL / Canvas / Next.js）皆能在 **2021 年後中階行動裝置與筆電** 上維持流暢體驗（目標穩定 60 FPS，重載場景不低於 45 FPS），同時避免記憶體溢位閃退與弱網卡死。

---

## 1. 包體與資源預算（Bundle & Asset Budget）
- **首屏 JS 上限**：單頁 First Load JS（Gzip）目標 **< 250 KB**；共用 Layout Chunk 應盡量精簡，禁止將單一互動引擎、大型圖表庫或 3D 渲染庫（如 `three`）靜態匯入至首頁或共用 Layout。
- **按需懶載入（Lazy Load）**：非當頁核心模組、重型 Modal、後台面板與進階音效必須透過 `next/dynamic`（客戶端互動元件建議關閉不必要 SSR）或動態 `import()` 按需切分，確保未使用的重型模組不會打包進共用主 Bundle。
- **靜態資源與圖檔**：靜態圖檔優先採用 **WebP / AVIF** 格式，單張一般封面圖上限 **150 KB**、全螢幕背景圖上限 **300 KB**；非首屏圖片一律標註 `loading="lazy"` 與明確寬高防 CLS。
- **Tree-Shaking 與依賴瘦身**：`next.config.*` 應啟用 `compress: true` 與 `experimental.optimizePackageImports`（如 `lucide-react`），並在容器建置時透過 `outputFileTracingExcludes` 排除非執行期大型工具鏈。

## 2. 5 年內裝置渲染自適應（2021+ 中階機順跑標準）
- **DPR 渲染上限**：所有 Canvas 2D 與 WebGL / Three.js 渲染器必須鎖定像素比上限為 `Math.min(window.devicePixelRatio || 1, 2)`（低階降級檔位進一步降至 `<= 1.25` 或 `1`），防止 3x Retina 螢幕拖垮中低階行動 GPU。
- **三檔品質分級（`high` / `balanced` / `lite`）**（可直接套用 [`templates/frontend/PerformanceGovernor.ts`](../../templates/frontend/PerformanceGovernor.ts)）：
  - **初始硬體偵測**：裝置記憶體 `navigator.deviceMemory <= 4`（GB）、CPU 執行緒 `navigator.hardwareConcurrency <= 4` 或系統開啟 `prefers-reduced-motion: reduce` 時，預設即進入 `balanced` 或 `lite` 檔位。
  - **動態 FPS 監控降級**：渲染引擎運行期間持續取樣滑動視窗幀率；若**連續檢測窗口低於 45 FPS**，自動平滑降檔（`high` → `balanced` → `lite`）；若持續穩定回升（如 ≥ 55 FPS 連續多個窗口）且無硬體硬上限鎖定，才允許漸進恢復。
  - **降級策略對照**：
    - `high`：全粒子數（1.0x）、開啟陰影 / 發光濾鏡（`shadowBlur`、SVG 動態模糊、全螢幕 `backdrop-blur`）、DPR 上限 `2`。
    - `balanced`：粒子數與生成速率降至 **0.65x**、減弱 `shadowBlur` 與反鋸齒負擔、DPR 上限 `1.5`。
    - `lite`（等同 `low` 檔位）：粒子數與生成速率 **減半（≤ 0.45x–0.5x）**、**停用高耗能全螢幕模糊／發光濾鏡**（關閉 `shadowBlur`、SVG `feGaussianBlur`、`backdrop-blur` 與疊加光束）、DPR 上限 `1`（或 `1.25`）。

## 3. 記憶體與生命週期回收（Memory & Lifecycle Cleanup）
- **零殘留卸載原則**：切換頁面、重新開始或元件卸載（`useEffect` cleanup）時，必須完整釋放：
  1. **動畫迴圈與計時器**：呼叫 `cancelAnimationFrame`、`clearTimeout`、`clearInterval`、`ResizeObserver.disconnect()` 與移除 `window` / `document` 事件監聽。
  2. **Canvas 2D 與離屏畫布**：清空物件池、重置 `canvas.width = 0; canvas.height = 0` 以強制行動端 Safari / WebKit 立刻歸還繪圖緩衝記憶體。
  3. **WebGL / Three.js**：遞迴釋放所有 `BufferGeometry`、`Material`、`Texture`、`CanvasTexture`，並呼叫 `renderer.dispose()` 與移除 DOM Canvas。
  4. **Web Audio 節點**：停止所有 BGM/環境音計時器與循環 `AudioBufferSourceNode`，動態建立的 `OscillatorNode` / `GainNode` / `BiquadFilterNode` 於 `onended` 斷開連接（`disconnect()`），避免 iOS Safari 超過 AudioContext 上限或記憶體溢位閃退。
- **物件池零 GC**：高頻粒子一律使用預配置物件池（`ObjectPool`），禁止在 `requestAnimationFrame` 內大量 `new` 物件或重建漸層。

## 4. 禁止過度預載與弱網容錯（Preload Discipline & Slow-3G Resilience）
- **禁止過度預載（Preload Discipline）**：非關鍵轉換路徑之 Next.js `<Link>` 全面設定 `prefetch={false}`，避免瀏覽器在首頁靜默預抓大量路由 Chunk 與 RSC Payload，拖垮行動端主執行緒與弱網頻寬。
- **請求逾時控制與自動指數退避重試**：所有核心互動、動態模組載入與遙測請求必須設定逾時上限 **8 秒**（如 `AbortSignal.timeout(8_000)` 或 `AbortController`）；於慢速網路（**Slow 3G：下載 400 kbps / 上傳 150 kbps / RTT 400ms**）下，應顯示明確的載入進度與骨架畫面，遇逾時或網路波動自動執行**指數退避重試（最多 2 次，例如 800ms → 1800ms）**，並提供手動「重新連線」按鈕，**嚴禁直接中止載入、卡死或顯示全螢幕錯誤頁**。
- **防重複點擊鎖**：所有提交、領獎與狀態變更按鈕在處理中必須具備同步鎖（Ref Lock + UI Disabled），防止連點造成重複扣款或狀態錯亂。
- **斷網與例外回滾**：網路失敗、逾時或分頁切至背景時，必須安全中止或快轉過場動畫並提供明確提示／狀態回滾，**嚴禁動畫無限空轉卡死主流程**。

## 5. 樸素視覺與高留白原則（Anti-AI-Slop UI）
- **去 AI 味配色與材質**：禁止高飽和紫藍漸層（Purple/Cyan Neon Gradient）、過度發光陰影（Neon Glow）與花俏玻璃擬態背景；採用低飽和中性底色（如 `#0c0d10` / `#13151a` 或潔淨淺灰白）搭配**單一克制強調色**與 **`1px` 細框線**。
- **高留白與資訊降噪**：大幅精簡行銷廢話、冗長副標題與過密標籤徽章；主要區塊間距維持 **`20px～32px` 以上**。
- **卡片極簡規則**：每張卡片僅保留「**視覺主圖＋名稱＋核心操作入口**」，次要說明嚴格收斂至 **1 行內**（或收納進可展開的詳細彈窗）。

## 6. 極端裝置 RWD 基準視口（Extreme Viewport Matrix）
- **必測裝置視口**：
  - `iPhone SE 3`：`375×667`（DPR 2）
  - `Surface Duo 單屏`：`540×720`
  - `Surface Duo 雙屏展開`：`1114×720`
  - `Android 主流小／中屏`：`360×800` / `412×915`
  - `Mac 筆電`：`1280×800` / `1440×900`
- **版面安全基準**：統一使用 `100dvh` / `min-h-dvh` 與 `env(safe-area-inset-*)` 處理行動端動態工具列與瀏海安全區；所有頁面須滿足 `document.documentElement.scrollWidth <= window.innerWidth`（零橫向溢出），確保導覽選單、主要畫布與操作按鈕在任何視口下皆**無重疊、無截斷、可點擊**。

## 7. Draw Call 上限與效能監測（Draw Call Budget）
- **Draw Call 硬性上限**：單一互動畫面穩定控制在 **100～150 Draw Calls 以內（目標 `< 100`）**。
- **合批優化策略**：3D 場景（Three.js）透過**共用 `BufferGeometry` / `Material`、`InstancedMesh` 批次繪製靜態物件**與離屏 `CanvasTexture` 合併達成；2D 粒子與畫布透過狀態分組批次繪製與物件池減少每幀狀態切換。
- **即時效能疊層（`?debug=perf`）**：支援在 URL 帶 `?debug=perf` 參數時，於畫面角落顯示即時 FPS、目前品質檔位與當前 `renderer.info.render.calls`（或 2D 批次繪製計數），供本機與自動化腳本直接驗收。

## 8. 跨瀏覽器與弱網自動化驗收基準
- 發版前須透過跨瀏覽器自動化腳本（`scripts/verify-cross-platform.mjs`，依本機可用引擎覆蓋 **Chromium、WebKit、Firefox**）驗證：
  1. 首頁、選單開合與核心互動頁面**零 JS Console Error**、**無破圖（`naturalWidth > 0`）**、**無水平捲軸溢出**。
  2. 全極端視口矩陣（SE3 / Surface Duo 單雙屏 / Android / Mac）導覽可互動且關鍵控制按鈕不重疊。
  3. **Slow 3G（400 kbps ↓ / 150 kbps ↑ / RTT 400ms）** 節流下正確顯示載入等待狀態並最終完成渲染，不中斷報錯。

## 9. 反爬蟲與資產保護（Anti-Scraping）
- **關閉正式環境 Source Maps 與核心邏輯隔離**：正式環境必須於 `next.config.*` 明確設定 `productionBrowserSourceMaps: false`，防止還原前端原始碼；核心商業邏輯或數值權重僅存於後端或受保護模組，不得裸露於公開客戶端設定。
- **搜尋引擎白名單與扒站黑名單**：透過 `src/middleware.ts` 放行靜態資源（`/_next/static`）與正規搜尋引擎（`Googlebot`、`Bingbot`），嚴格攔截空 `User-Agent` 及批量扒站工具（`HTTrack`、`WebCopier`、`Offline Explorer`、`Scrapy`、`python-requests`、`Go-http-client` 等），直接回傳 `HTTP 403 Forbidden`。
- **隱藏蜜罐陷阱與滑動視窗限流**：
  - 於頁尾置入對人類完全不可見且標註 `rel="nofollow"`、`hidden`、`aria-hidden="true"`、`tabIndex={-1}` 的隱藏蜜罐路由（如 `/api/internal/archive-export`），並於 `robots.txt` 宣告 `Disallow`，任何踩中該路由的來源 IP 自動列入記憶體封鎖名單（預設 1 小時），後續請求一律回傳 `403`。
  - 非靜態頁面啟用單 IP 滑動視窗速率保護（建議上限每分鐘 `600` 次），同時保留 `SMOKE_TEST_SECRET` 壓測白名單標頭（`x-smoke-test-key`），確保高併發壓測與自動化巡檢不被誤殺。

## 10. 數值體感雙指標（Hit Frequency & Max Win Cap，互動／博弈類選用）
- **體感與爆發雙軌驗算**：互動抽獎或遊戲數值無頭模擬報告除總 RTP (%) 外，應同步輸出：
  1. **基礎命中率（Hit Frequency %）**：衡量基礎操作觸發回饋的頻率，避免長期空轉導致體感乾涸。
  2. **單局最高倍數（Max Win Multiplier）**：追蹤模擬樣本中的單局最大倍率（`maxWin / bet`），驗證極端爆發倍數符合上限設計且無數值溢位風險。
