# 🐷 波神帶你飛 · 馬會足球AI 網頁版 (v3.0)

香港賽馬會足球 **8 大量化模型融合**（Shin 市場還原／Dixon-Coles 泊松／Elo+xG／ML 校準／讓球大細 Skellam 逆推／資金動能貝氏／負二項肥尾進球／跨池 HHA+FHA 結構模型＋分歧度凱利折減）＋實時瀏覽器直連馬會＋走地 AI 拆局＋**24/7 自主模擬投注專家（單注/多串防重疊、落飛避雷、CLV 追蹤、三種風險風格切換）**。

## 自動維護機制 (GitHub Actions)
- **每 30 分鐘**：`.github/workflows/update-odds.yml` 自動執行 `scripts/update_odds.py`（抓取馬會最新 8 玩法賠率、歷史水位與 48 小時完場賽果）及 `scripts/auto_expert.py`（24/7 模擬投注專家自動結算、總結經驗、演化策略並嚴選新場次落注至 `data/expert_ledger.json`）。
- **每日 04:00 HKT**：`.github/workflows/update-team-db.yml` 自動執行 `scripts/update_team_db.py`，從 ESPN 23 個公開聯賽積分榜更新 `model_bundle.json` 球隊 Elo、近況戰績與攻防數據。

## 私隱說明
- 本倉庫僅包含純靜態前端程式碼與公開馬會賠率。
- 使用者的 OpenRouter API Key、模擬投注帳本、4 模型回測紀錄與 Google Drive 設定均只儲存於個人瀏覽器本機 `localStorage`（支援一鍵 JSON 匯出／還原備份），絕不回傳或公開。
