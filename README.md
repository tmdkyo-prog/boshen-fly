# 🐷 波神帶你飛 · 馬會足球AI 網頁版 (v2.4)

香港賽馬會足球 4 大量化模型＋落飛雷達＋實時 8 玩法抓賠＋今日重心一鍵出飛＋問波神免費 AI＋模擬投注。

## 自動維護機制 (GitHub Actions)
- **每 30 分鐘**：`.github/workflows/update-odds.yml` 自動執行 `scripts/update_odds.py`，直連香港賽馬會 GraphQL 更新 `data/live_odds_latest.csv`、`data/odds_history.csv`、`data/scraper_snapshot.json`。
- **每日 04:00 HKT**：`.github/workflows/update-team-db.yml` 自動執行 `scripts/update_team_db.py`，從 ESPN 公開聯賽積分榜更新 `model_bundle.json` 球隊 Elo 及近況攻防數據。

## 私隱說明
- 本倉庫僅包含純靜態前端程式碼與公開馬會賠率。
- 使用者的 OpenRouter API Key、模擬投注帳本、Google Drive 設定均只儲存於個人瀏覽器本機 `localStorage`，絕不回傳或公開。
