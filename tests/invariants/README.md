# 只讀不變量測試防線（Immutable Invariants）

本目錄存放核心業務規則不變量測試（狀態機合法轉換、數值期望值／守恆檢查、關鍵契約邊界）。
一般功能開發與自動除錯 Agent **嚴禁修改或刪除**本目錄檔案；僅帶有明確 `[INVARIANT-UPDATE]` 授權標記之規格變更任務允許修改。

```bash
npm run test:invariants
```
