# 🐷 波神帶你飛 · 馬會足球AI 全球情報＆全能專家儀錶盤 (v4.0)

香港賽馬會足球 **桌面常駐戰情儀錶盤**＋**11 大玩法即時直連抓賠**（新增半場大細 `FHL`、第一隊入球 `FTS`、入球單雙 `OOE`）＋**47 國聯賽／盃賽完場賽果自動結算**＋**全球情報雷達（國際莊家 DraftKings/bet365 賠率對照、近 5 場真實戰績、傷停新聞）**＋**8 大量化模型融合**＋**Top-5 單注＆4 級多串過關推薦**＋**24/7 高頻自主模擬投注專家**。

## 自動維護機制 (GitHub Actions)
- **每 30 分鐘**：`.github/workflows/update-odds.yml` 自動執行 `scripts/update_odds.py`（並行抓取馬會最新 **11 玩法賠率**、歷史落飛水位、**47 國 ESPN 完場賽果**及 `data/match_intel.json` 賽前全球情報）及 `scripts/auto_expert.py`（24/7 模擬投注專家結合國際莊家賠率印證與近況自動高頻落注、結算、總結經驗並自我進化至 `data/expert_ledger.json`）。
- **每日 04:00 HKT**：`.github/workflows/update-team-db.yml` 自動執行 `scripts/update_team_db.py`，更新 `model_bundle.json` 球隊 Elo、近況戰績與攻防數據。

## 私隱說明
- 本倉庫僅包含純靜態前端程式碼與公開馬會／ESPN 數據。
- 使用者的 OpenRouter API Key、個人模擬投注帳本、8 模型回測紀錄與設定均只儲存於個人瀏覽器本機 `localStorage`（支援一鍵 JSON 匯出／還原備份），絕不回傳或公開。
