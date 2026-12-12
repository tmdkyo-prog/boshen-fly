# 🐷 波神帶你飛 · 馬會足球AI 網頁版 (v2.5)

香港賽馬會足球 4 大量化模型＋全 8 玩法估值（HAD / HDC / HIL / FHA / CHL / HHA / HLH / HLA）＋落飛雷達（主客和／讓球／大細）＋今日重心一鍵出飛＋問波神免費 AI（支援自由追問）＋模擬投注＆自動結算＋PWA 離線快取。

## 自動維護機制 (GitHub Actions)
- **每 30 分鐘**：`.github/workflows/update-odds.yml` 自動執行 `scripts/update_odds.py`，直連香港賽馬會 GraphQL 更新 `data/live_odds_latest.csv`、`data/odds_history.csv`（追蹤 HAD/HDC/HIL 變動）、`data/scraper_snapshot.json`，並同步抓取過去 48 小時完場全場／半場賽果至 `data/recent_results.json`，確保自動結算與 4 模型回測準確運作。
- **每日 04:00 HKT**：`.github/workflows/update-team-db.yml` 自動執行 `scripts/update_team_db.py`，從 ESPN 23 個公開聯賽積分榜更新 `model_bundle.json` 球隊 Elo、近況戰績與攻防數據。

## 私隱說明
- 本倉庫僅包含純靜態前端程式碼與公開馬會賠率。
- 使用者的 OpenRouter API Key、模擬投注帳本、4 模型回測紀錄與 Google Drive 設定均只儲存於個人瀏覽器本機 `localStorage`（支援一鍵 JSON 匯出／還原備份），絕不回傳或公開。
