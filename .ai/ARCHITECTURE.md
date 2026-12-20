# 專案架構與介面規範 (ARCHITECTURE.md)

> 單一事實來源以 `workspace-registry.json`（範本見 [workspace-registry.example.json](../workspace-registry.example.json)）為準。修改任何 API 介面、資料結構或核心公式時，請同步更新本檔與對應的規範文件。

## 1. 專案分級與核心目錄
- **active-cloud**：雲端部署服務（建議統一提供 `/api/health` 回傳 `200` JSON）
- **active-local**：本機排程、機器人或 CLI 工具
- **archived**：唯讀封存專案（嚴禁修改或部署）
- **scratch**：實驗沙盒（不納入正式部署驗收）

## 2. 常見技術棧（依實際專案調整）
- **Web 專案**：Node.js + Next.js + TypeScript + Tailwind CSS
- **資料與儲存**：SQLite（或專案選用之資料庫）、容器化雲端部署
- **報表與 AI**：依專案需求填寫核心套件與服務邊界

## 3. 規範文件索引
- 多代理共用規範：[AGENTS.md](../AGENTS.md)｜[GEMINI.md](../GEMINI.md)
- 專案規格與交接說明：`docs/`
