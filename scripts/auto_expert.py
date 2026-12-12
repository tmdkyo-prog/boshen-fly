#!/usr/bin/env python3
"""
BoshenFly v2.6 — 24/7 Autonomous Simulated Betting Expert (波神自主投注專家)
Runs automatically in GitHub Actions every 30 minutes right after update_odds.py:
  1. Settles pending expert bets from HKJC CSV & data/recent_results.json (exact HKJC rules)
  2. Analyzes performance by market / league / odds bucket / recent form
  3. Generates Cantonese experience reflections & self-evolves strategy parameters (Feedback Loop)
  4. Scans upcoming pre-match value opportunities & autonomously places disciplined Kelly bets
"""
import csv
import json
import math
import re
from datetime import datetime, timezone, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
LEDGER_PATH = DATA_DIR / "expert_ledger.json"
LIVE_CSV_PATH = DATA_DIR / "live_odds_latest.csv"
RESULTS_PATH = DATA_DIR / "recent_results.json"
BUNDLE_PATH = ROOT / "model_bundle.json"

HKT = timezone(timedelta(hours=8))
FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320]
MAX_GOALS = 8
HDC_MIN_TOTAL = 200

MARKET_LABELS = {
    "HAD": "主客和", "HDC": "讓球盤", "HIL": "入球大細",
    "FHA": "半場", "CHL": "角球", "HHA": "讓球主客和",
    "HLH": "主隊入球", "HLA": "客隊入球", "PARLAY": "多串過關",
}


def default_ledger(ts):
    return {
        "version": "2.6",
        "name": "波神自主投注專家 AI",
        "updatedAt": ts,
        "initialBankroll": 10000.0,
        "cash": 10000.0,
        "strategy": {
            "minEv": 2.5,
            "minProb": 40.0,
            "maxOdds": 3.6,
            "kellyScale": 1.0,
            "dailyCapPct": 15.0,
            "maxPending": 6,
            "preferMarkets": ["HDC", "HIL"],
            "avoidLeagues": [],
            "marketWeights": {"HAD": 1.0, "HDC": 1.1, "HIL": 1.05, "HHA": 1.0, "FHA": 0.95},
            "modeLabel": "穩健平衡模式",
        },
        "summaryText": "專家帳戶已啟動（初始本金 HK$10,000），正每 30 分鐘自動掃描馬會賽前盤口，嚴選低抽水正期望值 (+EV) 場次並於完場後自動結算復盤。",
        "lessons": [
            {
                "at": ts[:16].replace("T", " "),
                "type": "INIT",
                "title": "🚀 波神專家正式上線",
                "detail": "初始本金 HK$10,000，採用 1/4 凱利注碼紀律、每日上限 15%，優先揀選低抽水讓球盤 (HDC) 及入球大細 (HIL)，賽後自動按實戰 ROI 動態調整策略。",
            }
        ],
        "bets": [],
    }


def safe_float(v):
    if v is None:
        return None
    s = str(v).strip()
    if not s or s in ("-", "nan", "N/A"):
        return None
    try:
        n = float(s)
        return n if math.isfinite(n) and n > 0 else None
    except ValueError:
        return None


def parse_ah_line(v):
    if v is None:
        return None
    s = str(v).strip()
    if not s or s in ("(/)", "nan"):
        return None
    parts = []
    for x in s.split("/"):
        try:
            parts.append(float(x.strip()))
        except ValueError:
            pass
    return sum(parts) / len(parts) if parts else None


def calc_overround(odds):
    if not all(o and o > 1.0 for o in odds):
        return 0.0
    return (sum(1.0 / o for o in odds) - 1.0) * 100.0


def devig_shin(odds):
    inv = [1.0 / o for o in odds]
    s = sum(inv)
    if s <= 1.000001:
        return [x / s for x in inv]

    def f(z):
        tot = 0.0
        for q in inv:
            disc = max(0.0, z * z + 4.0 * (1.0 - z) * q * q / s)
            tot += (math.sqrt(disc) - z) / (2.0 * (1.0 - z))
        return tot - 1.0

    lo, hi = 1e-6, 0.49
    flo = f(lo)
    for _ in range(36):
        mid = 0.5 * (lo + hi)
        fm = f(mid)
        if (flo > 0 and fm > 0) or (flo < 0 and fm < 0):
            lo, flo = mid, fm
        else:
            hi = mid
    z = 0.5 * (lo + hi)
    p = [(math.sqrt(max(0.0, z * z + 4.0 * (1.0 - z) * q * q / s)) - z) / (2.0 * (1.0 - z)) for q in inv]
    ps = sum(p)
    return [x / ps for x in p]


def build_dc_matrix(lh, la, rho=-0.10):
    lh = max(0.2, min(5.0, lh))
    la = max(0.2, min(5.0, la))
    if lh + la > 3.0:
        rho *= max(0.2, 1.0 - (lh + la - 3.0) * 0.55)
    rho = max(max(-0.9 / max(1.0, lh * la), -0.18), min(0.10, rho))
    eh, ea = math.exp(-lh), math.exp(-la)
    ph = [eh * (lh ** i) / FACT[i] for i in range(MAX_GOALS + 1)]
    pa = [ea * (la ** i) / FACT[i] for i in range(MAX_GOALS + 1)]
    mat = []
    tot = 0.0
    for i in range(MAX_GOALS + 1):
        row = []
        for j in range(MAX_GOALS + 1):
            v = ph[i] * pa[j]
            if i == 0 and j == 0:
                v *= max(0.0, 1.0 - lh * la * rho)
            elif i == 0 and j == 1:
                v *= max(0.0, 1.0 + lh * rho)
            elif i == 1 and j == 0:
                v *= max(0.0, 1.0 + la * rho)
            elif i == 1 and j == 1:
                v *= max(0.0, 1.0 - rho)
            row.append(v)
            tot += v
        mat.append(row)
    return [[v / tot for v in r] for r in mat]


def dc_stats(mat, hil_line, hdc_line, hdc_h, hdc_a):
    p_h = p_d = p_a = p_o = p_u = 0.0
    for i in range(MAX_GOALS + 1):
        for j in range(MAX_GOALS + 1):
            p = mat[i][j]
            if i > j:
                p_h += p
            elif i == j:
                p_d += p
            else:
                p_a += p
            if i + j > hil_line + 1e-5:
                p_o += p
            elif i + j < hil_line - 1e-5:
                p_u += p
    ah = None
    if hdc_line is not None and hdc_h and hdc_a:
        frac = abs(hdc_line * 4) % 2
        lines = [hdc_line - 0.25, hdc_line + 0.25] if abs(frac - 1) < 1e-3 else [hdc_line]
        w = 1.0 / len(lines)
        ret_h = ret_a = cov_h = cov_a = 0.0
        for sl in lines:
            for i in range(MAX_GOALS + 1):
                for j in range(MAX_GOALS + 1):
                    diff = (i - j) + sl
                    p = mat[i][j]
                    if diff > 1e-5:
                        ret_h += w * p * hdc_h
                        cov_h += w * p
                    elif diff < -1e-5:
                        ret_a += w * p * hdc_a
                        cov_a += w * p
                    else:
                        ret_h += w * p
                        ret_a += w * p
                        cov_h += w * p * 0.5
                        cov_a += w * p * 0.5
        ah = {"pH": cov_h, "pA": cov_a, "evH": (ret_h - 1.0) * 100.0, "evA": (ret_a - 1.0) * 100.0}
    ou_den = max(1e-6, p_o + p_u)
    return {"probs": [p_h, p_d, p_a], "pOver": p_o / ou_den, "pUnder": p_u / ou_den, "ah": ah}


def fit_dc(shin, hil_line, hil_shin, hdc_line, hdc_shin, hdc_h, hdc_a, hp, ap):
    prior_h = max(0.45, min(3.4, 0.5 * (hp["xg5"] + ap["xga5"]) * 1.08))
    prior_a = max(0.40, min(3.0, 0.5 * (ap["xg5"] + hp["xga5"]) * 0.94))
    is_real = lambda s: bool(s) and ("Football-Data" in s or "ESPN-Auto" in s)
    pw = 0.08 if (is_real(hp.get("src")) and is_real(ap.get("src"))) else 0.02

    def loss(lh, la):
        st = dc_stats(build_dc_matrix(lh, la), hil_line, hdc_line, 1.9, 1.9)
        l1 = sum((st["probs"][k] - shin[k]) ** 2 for k in range(3))
        l2 = (st["pOver"] - hil_shin[0]) ** 2
        l3 = (st["ah"]["pH"] - hdc_shin[0]) ** 2 if (st["ah"] and hdc_shin) else 0.0
        lp = pw * ((lh - prior_h) ** 2 + (la - prior_a) ** 2)
        return 3.0 * l1 + 1.8 * l2 + 1.5 * l3 + lp

    lh, la = 1.45, 1.15
    best = loss(lh, la)
    step = 0.40
    for _ in range(40):
        improved = False
        for dh, da in ((step, 0), (-step, 0), (0, step), (0, -step), (step, -step), (-step, step), (step, step), (-step, -step)):
            nh = max(0.25, min(4.4, lh + dh))
            na = max(0.25, min(4.0, la + da))
            v = loss(nh, na)
            if v < best - 1e-8:
                best, lh, la, improved = v, nh, na, True
        if not improved:
            step *= 0.55
        if step < 0.005:
            break
    mat = build_dc_matrix(lh, la)
    st = dc_stats(mat, hil_line, hdc_line, hdc_h, hdc_a)
    st["lh"], st["la"], st["mat"] = lh, la, mat
    return st


def predict_elo(hp, ap):
    form_diff = hp["form5"] - ap["form5"]
    xg_diff = (hp["xg5"] - hp["xga5"]) - (ap["xg5"] - ap["xga5"])
    rest_diff = max(-7, min(7, hp.get("rest", 6) - ap.get("rest", 6)))
    eff = (hp["elo"] + 60 - ap["elo"]) + 28 * form_diff + 45 * xg_diff + 3 * rest_diff
    exp_h = 1.0 / (1.0 + 10 ** (-eff / 400.0))
    gap = abs(eff) / 400.0
    p_d = max(0.10, min(0.31, 0.285 * math.exp(-1.15 * (gap ** 1.6))))
    p_h = max(0.03, min(0.92 - p_d, exp_h - 0.5 * p_d))
    p_a = max(0.03, 1.0 - p_h - p_d)
    s = p_h + p_d + p_a
    return [p_h / s, p_d / s, p_a / s]


def norm_name(s):
    return re.sub(r"[^a-z0-9]", "", str(s or "").lower())


def team_match(a, b):
    na, nb = norm_name(a), norm_name(b)
    if not na or not nb:
        return False
    return na == nb or (len(na) >= 4 and len(nb) >= 4 and (na in nb or nb in na))


def eval_leg(bet, hg, ag):
    odds = float(bet["odds"])
    mt = bet["marketType"]
    side = bet["side"]
    line = float(bet.get("line") or 0.0)
    factor, code, label = 0.0, "LOSS", "全輸"

    if mt in ("HAD", "FHA"):
        won = (side == "H" and hg > ag) or (side == "D" and hg == ag) or (side == "A" and ag > hg)
        if won:
            factor, code, label = odds, "WIN", "全贏"
    elif mt == "HHA":
        diff = (hg + line) - ag
        won = (side == "H" and diff > 1e-5) or (side == "D" and abs(diff) <= 1e-5) or (side == "A" and diff < -1e-5)
        if won:
            factor, code, label = odds, "WIN", "全贏"
    elif mt in ("HIL", "CHL", "HLH", "HLA"):
        tot = hg if mt == "HLH" else (ag if mt == "HLA" else hg + ag)
        if abs(tot - line) < 1e-5:
            factor, code, label = 1.0, "PUSH", "走盤退本"
        elif (side == "OVER" and tot > line) or (side == "UNDER" and tot < line):
            factor, code, label = odds, "WIN", "全贏"
    elif mt == "HDC":
        frac = abs(line * 4) % 2
        sub_lines = [line - 0.25, line + 0.25] if abs(frac - 1) < 1e-3 else [line]
        w = 1.0 / len(sub_lines)
        f_sum = 0.0
        for sl in sub_lines:
            diff = (hg - ag) + sl
            if abs(diff) < 1e-5:
                f_sum += w * 1.0
            elif (side == "H" and diff > 0) or (side == "A" and diff < 0):
                f_sum += w * odds
        factor = f_sum
        if abs(factor - odds) < 1e-4:
            code, label = "WIN", "全贏"
        elif factor > 1.0001:
            code, label = "HALF_WIN", "贏半"
        elif abs(factor - 1.0) < 1e-4:
            code, label = "PUSH", "走盤"
        elif factor > 0.0001:
            code, label = "HALF_LOSS", "輸半"
        else:
            code, label = "LOSS", "全輸"
    return round(factor, 6), code, label


def build_bet_reflection(bet):
    mt_lbl = MARKET_LABELS.get(bet["marketType"], bet["marketType"])
    rc = bet["resultCode"]
    if rc in ("WIN", "HALF_WIN"):
        if float(bet.get("vig") or 12) <= 7.5:
            return f"低抽水{mt_lbl}順利打出，模型機率優勢兌現。"
        return f"{mt_lbl}（EV +{bet.get('ev', 0)}%）成功跑出，維持紀律。"
    if rc == "PUSH":
        return f"{mt_lbl}走盤保本，無損本金。"
    if float(bet.get("odds") or 0) >= 2.8:
        return f"高賠選項 ({bet['odds']}倍) 未能打出，波動較大，後續注意控制賠率上限。"
    return f"{mt_lbl}未能命中，納入盤口及聯賽樣本統計以優化下輪篩選。"


def settle_pending(ledger, csv_rows, recent_results, ts):
    by_id = {}
    for r in csv_rows:
        st_up = str(r.get("Status") or "").upper()
        if any(k in st_up for k in ("PRE", "FIRST", "SECOND", "HALF", "INPLAY", "LIVE")):
            continue
        sc = str(r.get("Score") or "").strip()
        m = re.match(r"^(\d+)\s*[-:]\s*(\d+)$", sc)
        if m and r.get("FrontEndID"):
            by_id[r["FrontEndID"]] = (int(m.group(1)), int(m.group(2)))

    settled_now = []
    for b in ledger["bets"]:
        if b.get("status") != "PENDING":
            continue
        hg = ag = None
        src = None
        if b["marketType"] != "FHA" and b["frontEndId"] in by_id:
            hg, ag = by_id[b["frontEndId"]]
            src = "馬會 CSV 自動結算"
        else:
            hit = next((ev for ev in recent_results if team_match(ev.get("home"), b.get("homeEn")) and team_match(ev.get("away"), b.get("awayEn"))), None)
            if hit:
                if b["marketType"] == "FHA":
                    if hit.get("htH") is not None and hit.get("htA") is not None:
                        hg, ag, src = int(hit["htH"]), int(hit["htA"]), "雲端半場賽果結算"
                else:
                    hg, ag, src = int(hit["hg"]), int(hit["ag"]), "雲端完場賽果結算"

        if hg is None or ag is None:
            continue

        factor, code, label = eval_leg(b, hg, ag)
        payout = round(b["stake"] * factor, 2)
        profit = round(payout - b["stake"], 2)
        b["status"] = "SETTLED"
        b["scoreStr"] = f"{hg}-{ag}" + ("半場" if b["marketType"] == "FHA" else "")
        b["payout"] = payout
        b["profit"] = profit
        b["resultCode"] = code
        b["resultLabel"] = label
        b["settledBy"] = src
        b["settledAt"] = ts[5:16].replace("T", " ")
        b["reflection"] = build_bet_reflection(b)
        ledger["cash"] = round(ledger["cash"] + payout, 2)
        settled_now.append(b)
    return settled_now


def reflect_and_evolve(ledger, settled_now, ts):
    settled = [b for b in ledger["bets"] if b.get("status") == "SETTLED"]
    if not settled:
        return

    strat = ledger["strategy"]
    tot_stake = sum(b["stake"] for b in settled)
    tot_profit = sum(b["profit"] for b in settled)
    roi = (tot_profit / tot_stake * 100.0) if tot_stake > 0 else 0.0
    wins = sum(1 for b in settled if b["resultCode"] in ("WIN", "HALF_WIN"))
    pushes = sum(1 for b in settled if b["resultCode"] == "PUSH")
    wr = (wins / max(1, len(settled) - pushes)) * 100.0

    # Breakdown by market & league & high odds
    by_m = {}
    by_l = {}
    high_odds = {"n": 0, "stake": 0.0, "profit": 0.0}
    for b in settled:
        mt = b["marketType"]
        by_m.setdefault(mt, {"n": 0, "w": 0, "p": 0, "stake": 0.0, "profit": 0.0})
        by_m[mt]["n"] += 1
        if b["resultCode"] in ("WIN", "HALF_WIN"):
            by_m[mt]["w"] += 1
        if b["resultCode"] == "PUSH":
            by_m[mt]["p"] += 1
        by_m[mt]["stake"] += b["stake"]
        by_m[mt]["profit"] += b["profit"]

        lg = b.get("tournament") or ""
        if lg:
            by_l.setdefault(lg, {"n": 0, "stake": 0.0, "profit": 0.0})
            by_l[lg]["n"] += 1
            by_l[lg]["stake"] += b["stake"]
            by_l[lg]["profit"] += b["profit"]

        if float(b.get("odds") or 0) >= 2.8:
            high_odds["n"] += 1
            high_odds["stake"] += b["stake"]
            high_odds["profit"] += b["profit"]

    # Self-evolving rules based on recent 8 bets
    recent = settled[:8]
    r_stake = sum(b["stake"] for b in recent)
    r_profit = sum(b["profit"] for b in recent)
    r_roi = (r_profit / r_stake * 100.0) if r_stake > 0 else 0.0

    changes = []
    if len(recent) >= 5 and r_roi <= -12.0:
        strat["minEv"] = min(4.2, round(strat.get("minEv", 2.5) + 0.4, 1))
        strat["kellyScale"] = max(0.60, round(strat.get("kellyScale", 1.0) - 0.15, 2))
        strat["modeLabel"] = "防守收緊模式"
        changes.append(f"近 {len(recent)} 注回報 {r_roi:.1f}%，已收緊 EV 門檻至 +{strat['minEv']}% 並將注碼縮至 {strat['kellyScale']}x")
    elif len(recent) >= 5 and r_roi >= 8.0:
        strat["minEv"] = max(2.2, round(strat.get("minEv", 2.5) - 0.2, 1))
        strat["kellyScale"] = min(1.15, round(strat.get("kellyScale", 1.0) + 0.1, 2))
        strat["modeLabel"] = "強勢順風模式"
        changes.append(f"近 {len(recent)} 注回報 +{r_roi:.1f}%，維持順風節奏（注碼 {strat['kellyScale']}x）")
    else:
        strat["modeLabel"] = "穩健平衡模式"

    # Market weights evolution
    mw = strat.get("marketWeights") or {}
    prefer = []
    for mt, g in by_m.items():
        if g["n"] >= 3 and g["stake"] > 0:
            m_roi = g["profit"] / g["stake"] * 100.0
            if m_roi >= 8.0:
                mw[mt] = 1.25
                prefer.append(mt)
            elif m_roi <= -15.0:
                mw[mt] = 0.65
                changes.append(f"{MARKET_LABELS.get(mt, mt)} 近期 ROI {m_roi:.1f}%，已降低選盤權重")
            else:
                mw[mt] = 1.0
    strat["marketWeights"] = mw
    if prefer:
        strat["preferMarkets"] = prefer

    # High odds cap evolution
    if high_odds["n"] >= 3 and high_odds["stake"] > 0 and (high_odds["profit"] / high_odds["stake"] * 100.0) <= -20.0:
        if strat.get("maxOdds", 3.6) > 2.9:
            strat["maxOdds"] = 2.9
            changes.append("高賠 (≥2.8) 實戰虧損，已自動收緊賠率上限至 2.90")

    # League cooling-off list
    avoid = [lg for lg, g in by_l.items() if g["n"] >= 4 and g["stake"] > 0 and (g["profit"] / g["stake"] * 100.0) <= -25.0]
    strat["avoidLeagues"] = avoid[:6]
    if avoid:
        changes.append(f"暫避連輸聯賽：{'、'.join(avoid[:3])}")

    # Build top-level summary
    best_m = max(by_m.items(), key=lambda kv: (kv[1]["profit"] / max(1, kv[1]["stake"])), default=(None, None))
    best_m_txt = f"強項盤口：{MARKET_LABELS.get(best_m[0], best_m[0])} ({best_m[1]['w']}/{best_m[1]['n']}勝)" if best_m[0] else ""
    ledger["summaryText"] = (
        f"累計已結算 {len(settled)} 注，勝率 {wr:.1f}%，總盈虧 {'+' if tot_profit >= 0 else ''}HK${tot_profit:.1f}（ROI {'+' if roi >= 0 else ''}{roi:.1f}%）。"
        f"目前處於【{strat['modeLabel']}】（EV ≥ +{strat['minEv']}%、賠率 ≤ {strat['maxOdds']}、注碼 {strat['kellyScale']}x）。{best_m_txt}"
    )

    if settled_now:
        pnl_now = sum(b["profit"] for b in settled_now)
        wins_now = sum(1 for b in settled_now if b["resultCode"] in ("WIN", "HALF_WIN"))
        detail = f"本次自動結算 {len(settled_now)} 注（中 {wins_now} 注，盈虧 {'+' if pnl_now >= 0 else ''}HK${pnl_now:.1f}）。" + (
            "策略反饋調整：" + "；".join(changes) + "。" if changes else "各項盤口表現平穩，維持現有凱利紀律。"
        )
        ledger["lessons"].insert(0, {
            "at": ts[:16].replace("T", " "),
            "type": "WIN" if pnl_now >= 0 else "ADJUST",
            "title": f"{'📈 順風復盤' if pnl_now >= 0 else '🛡️ 逆風檢討'} · 結算 {len(settled_now)} 注 ({'+' if pnl_now >= 0 else ''}${pnl_now:.0f})",
            "detail": detail,
        })
        ledger["lessons"] = ledger["lessons"][:30]


def scan_and_bet(ledger, csv_rows, team_db, now_hkt, ts):
    strat = ledger["strategy"]
    pending = [b for b in ledger["bets"] if b.get("status") == "PENDING"]
    if len(pending) >= int(strat.get("maxPending", 6)):
        return 0

    today_prefix = ts[:10]
    today_stake = sum(b["stake"] for b in ledger["bets"] if str(b.get("placedAt") or "").startswith(today_prefix))
    equity = ledger["cash"] + sum(b["stake"] for b in pending)
    daily_cap = max(200.0, equity * float(strat.get("dailyCapPct", 15.0)) / 100.0)
    if today_stake >= daily_cap:
        return 0

    existing_ids = {b["frontEndId"] for b in ledger["bets"] if b.get("status") == "PENDING" or str(b.get("placedAt") or "").startswith(today_prefix)}
    avoid_leagues = set(strat.get("avoidLeagues") or [])
    mw = strat.get("marketWeights") or {}

    picks = []
    for r in csv_rows:
        st_up = str(r.get("Status") or "PREEVENT").upper().strip()
        if st_up and "PRE" not in st_up:
            continue
        fid = r.get("FrontEndID") or r.get("MatchID")
        if not fid or fid in existing_ids:
            continue
        tour = r.get("Tournament") or ""
        if tour in avoid_leagues:
            continue

        # Only bet matches kicking off between 25 mins and 18 hours from now
        ko_raw = str(r.get("KickOffTime") or "")
        try:
            ko_dt = datetime.fromisoformat(ko_raw.replace("Z", "+00:00"))
            diff_hrs = (ko_dt - now_hkt).total_seconds() / 3600.0
            if diff_hrs < 0.4 or diff_hrs > 18.0:
                continue
        except Exception:
            continue

        had_h, had_d, had_a = safe_float(r.get("HAD_H")), safe_float(r.get("HAD_D")), safe_float(r.get("HAD_A"))
        if not (had_h and had_d and had_a):
            continue
        if min(had_h, had_d, had_a) <= 1.05 or max(had_h, had_d, had_a) >= 35:
            continue

        hp = team_db.get(r.get("HomeTeam")) or {"en": r.get("HomeTeam"), "elo": 1480, "form5": 1.35, "xg5": 1.35, "xga5": 1.35, "rest": 6, "src": "Market-Implied Prior"}
        ap = team_db.get(r.get("AwayTeam")) or {"en": r.get("AwayTeam"), "elo": 1480, "form5": 1.35, "xg5": 1.35, "xga5": 1.35, "rest": 6, "src": "Market-Implied Prior"}

        shin = devig_shin([had_h, had_d, had_a])
        had_vig = round(calc_overround([had_h, had_d, had_a]), 1)
        hdc_line = parse_ah_line(r.get("HDC_Line"))
        hdc_h, hdc_a = safe_float(r.get("HDC_H")), safe_float(r.get("HDC_A"))
        hdc_vig = round(calc_overround([hdc_h, hdc_a]), 1) if (hdc_line is not None and hdc_h and hdc_a) else 0.0
        hdc_shin = devig_shin([hdc_h, hdc_a]) if hdc_vig > 0 else None
        hil_line = safe_float(r.get("HIL_Line")) or 2.5
        hil_hi, hil_lo = safe_float(r.get("HIL_High")), safe_float(r.get("HIL_Low"))
        hil_vig = round(calc_overround([hil_hi, hil_lo]), 1) if (hil_hi and hil_lo) else 0.0
        hil_shin = devig_shin([hil_hi, hil_lo]) if hil_vig > 0 else [0.5, 0.5]

        dc = fit_dc(shin, hil_line, hil_shin, hdc_line, hdc_shin, hdc_h, hdc_a, hp, ap)
        elo_p = predict_elo(hp, ap)
        both_real = ("Market-Implied" not in str(hp.get("src") or "")) and ("Market-Implied" not in str(ap.get("src") or ""))
        w = [0.40, 0.36, 0.24] if both_real else [0.52, 0.40, 0.08]
        geo = [math.exp(w[0] * math.log(max(1e-4, shin[i])) + w[1] * math.log(max(1e-4, dc["probs"][i])) + w[2] * math.log(max(1e-4, elo_p[i]))) for i in range(3)]
        gs = sum(geo)
        ens = [x / gs for x in geo]

        cands = []
        # HAD
        for idx, (lbl, od, side) in enumerate((("主勝 HAD-H", had_h, "H"), ("和局 HAD-D", had_d, "D"), ("客勝 HAD-A", had_a, "A"))):
            pm = ens[idx]
            cands.append({"marketType": "HAD", "side": side, "line": 0.0, "sel": lbl, "odds": od, "prob": round(pm * 100, 1), "ev": round((pm * od - 1.0) * 100, 2), "vig": had_vig})
        # HDC
        if hdc_vig > 0 and dc.get("ah"):
            tilt = max(-0.025, min(0.025, (elo_p[0] - shin[0]) * 0.18)) if both_real else 0.0
            ph = max(0.05, min(0.95, dc["ah"]["pH"] + tilt))
            pa = 1.0 - ph
            s_h = f"HDC 主讓 ({hdc_line})" if hdc_line < 0 else f"HDC 主受讓 (+{hdc_line})"
            opp = -hdc_line
            s_a = f"HDC 客受讓 (+{opp})" if opp > 0 else f"HDC 客讓 ({opp})"
            cands.append({"marketType": "HDC", "side": "H", "line": hdc_line, "sel": s_h, "odds": hdc_h, "prob": round(ph * 100, 1), "ev": round(dc["ah"]["evH"] + tilt * 100, 2), "vig": hdc_vig})
            cands.append({"marketType": "HDC", "side": "A", "line": hdc_line, "sel": s_a, "odds": hdc_a, "prob": round(pa * 100, 1), "ev": round(dc["ah"]["evA"] - tilt * 100, 2), "vig": hdc_vig})
        # HIL
        if hil_vig > 0:
            po = dc["pOver"]
            pu = 1.0 - po
            cands.append({"marketType": "HIL", "side": "OVER", "line": hil_line, "sel": f"入球大 Over {hil_line}", "odds": hil_hi, "prob": round(po * 100, 1), "ev": round((po * hil_hi - 1.0) * 100, 2), "vig": hil_vig})
            cands.append({"marketType": "HIL", "side": "UNDER", "line": hil_line, "sel": f"入球細 Under {hil_line}", "odds": hil_lo, "prob": round(pu * 100, 1), "ev": round((pu * hil_lo - 1.0) * 100, 2), "vig": hil_vig})

        min_ev = float(strat.get("minEv", 2.5))
        min_prob = float(strat.get("minProb", 40.0))
        max_odds = float(strat.get("maxOdds", 3.6))

        best_c = None
        best_sc = -1e9
        for c in cands:
            if c["odds"] < 1.40 or c["odds"] > max_odds:
                continue
            if c["prob"] < min_prob or c["ev"] < min_ev or c["ev"] > 16.0:
                continue
            w_m = float(mw.get(c["marketType"], 1.0))
            vig_bonus = max(0.0, (13.0 - c["vig"]) * 0.12)
            sc = (c["ev"] * math.sqrt(c["prob"] / 100.0) + vig_bonus) * w_m
            if sc > best_sc:
                best_sc, best_c = sc, c

        if best_c:
            picks.append((best_sc, r, hp, ap, best_c))

    picks.sort(key=lambda x: x[0], reverse=True)
    placed = 0
    for sc, r, hp, ap, c in picks[:2]:
        if len(pending) + placed >= int(strat.get("maxPending", 6)):
            break
        p = c["prob"] / 100.0
        b_od = c["odds"] - 1.0
        raw_k = max(0.0, (p * b_od - (1.0 - p)) / max(0.01, b_od))
        k_pct = min(4.0, raw_k * 0.25 * 100.0 * float(strat.get("kellyScale", 1.0)))
        min_req = HDC_MIN_TOTAL if c["marketType"] == "HDC" else 10
        raw_stake = max(min_req, round((equity * max(0.8, k_pct) / 100.0) / 10.0) * 10)
        rem_cap = daily_cap - today_stake
        if raw_stake > ledger["cash"] or raw_stake > rem_cap:
            if min_req <= ledger["cash"] and min_req <= rem_cap:
                raw_stake = min_req
            else:
                continue

        bet = {
            "betId": f"EXP_{int(now_hkt.timestamp())}_{placed}",
            "placedAt": ts[:16].replace("T", " "),
            "frontEndId": r.get("FrontEndID") or r.get("MatchID"),
            "tournament": r.get("Tournament") or "",
            "kickoff": str(r.get("KickOffTime") or "")[:16].replace("T", " "),
            "home": r.get("HomeTeam") or "",
            "away": r.get("AwayTeam") or "",
            "homeEn": hp.get("en") or r.get("HomeTeam") or "",
            "awayEn": ap.get("en") or r.get("AwayTeam") or "",
            "marketType": c["marketType"],
            "side": c["side"],
            "line": c["line"],
            "sel": c["sel"],
            "odds": c["odds"],
            "prob": c["prob"],
            "ev": c["ev"],
            "vig": c["vig"],
            "stake": int(raw_stake),
            "reason": f"【{strat['modeLabel']}】模型勝率 {c['prob']}% · EV +{c['ev']}% · 抽水 {c['vig']}%",
            "status": "PENDING",
            "resultCode": None,
            "resultLabel": "待開賽 / 進行中",
            "scoreStr": None,
            "payout": 0.0,
            "profit": 0.0,
            "settledBy": None,
            "settledAt": None,
            "reflection": None,
        }
        ledger["cash"] = round(ledger["cash"] - bet["stake"], 2)
        ledger["bets"].insert(0, bet)
        today_stake += bet["stake"]
        placed += 1

    # Keep latest 120 bets in ledger
    ledger["bets"] = ledger["bets"][:120]
    return placed


def main():
    now_hkt = datetime.now(HKT)
    ts = now_hkt.strftime("%Y-%m-%dT%H:%M:%S+08:00")

    if LEDGER_PATH.exists():
        try:
            ledger = json.loads(LEDGER_PATH.read_text(encoding="utf-8"))
        except Exception:
            ledger = default_ledger(ts)
    else:
        ledger = default_ledger(ts)

    csv_rows = []
    if LIVE_CSV_PATH.exists():
        with LIVE_CSV_PATH.open("r", encoding="utf-8", newline="") as f:
            csv_rows = list(csv.DictReader(f))

    recent_results = []
    if RESULTS_PATH.exists():
        try:
            recent_results = (json.loads(RESULTS_PATH.read_text(encoding="utf-8")).get("results")) or []
        except Exception:
            recent_results = []

    team_db = {}
    if BUNDLE_PATH.exists():
        try:
            team_db = (json.loads(BUNDLE_PATH.read_text(encoding="utf-8")).get("team_db")) or {}
        except Exception:
            team_db = {}

    settled_now = settle_pending(ledger, csv_rows, recent_results, ts)
    reflect_and_evolve(ledger, settled_now, ts)
    placed_now = scan_and_bet(ledger, csv_rows, team_db, now_hkt, ts)

    ledger["updatedAt"] = ts
    LEDGER_PATH.write_text(json.dumps(ledger, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"AutoExpert done: settled {len(settled_now)}, placed {placed_now}, cash HK${ledger['cash']}")


if __name__ == "__main__":
    main()
