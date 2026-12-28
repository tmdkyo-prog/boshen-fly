#!/usr/bin/env python3
"""
BoshenFly v2.7 — 24/7 Autonomous Simulated Betting Expert (6-Model + Single/Parlay AI)
Runs automatically in GitHub Actions every 30 minutes right after update_odds.py:
  1. Settles pending SINGLE & MULTI-PARLAY (All-Up) bets leg-by-leg from HKJC CSV & recent_results.json
  2. Tracks Single vs Parlay ROI, market ROI, league ROI & odds buckets; self-evolves strategy rules
  3. Runs 6-Model Ensemble (Shin, Dixon-Coles, Elo+xG, ML, AH/OU Skellam, Steam Momentum)
  4. Dynamically decides when to play SINGLE vs MULTI-PARLAY (2x1 / 3x1 / 3x4) via exact 2^n Snowball EV
"""
import csv
import itertools
import json
import math
import os
import re
import urllib.request
from datetime import datetime, timezone, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
LEDGER_PATH = DATA_DIR / "expert_ledger.json"
LIVE_CSV_PATH = DATA_DIR / "live_odds_latest.csv"
RESULTS_PATH = DATA_DIR / "recent_results.json"
INTEL_PATH = DATA_DIR / "match_intel.json"
BUNDLE_PATH = ROOT / "model_bundle.json"

HKT = timezone(timedelta(hours=8))
FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320]
MAX_GOALS = 8
HDC_MIN_TOTAL = 200

MARKET_LABELS = {
    "HAD": "主客和", "HDC": "讓球盤", "HIL": "入球大細",
    "FHA": "半場", "FHL": "半場大細", "CHL": "角球", "HHA": "讓球主客和",
    "HLH": "主隊入球", "HLA": "客隊入球", "PARLAY": "多串過關",
}

PARLAY_FORMULAS = {
    2: [{"code": "2x1", "label": "2串1", "ks": [2], "desc": "1注 (2關全過)"}],
    3: [
        {"code": "3x1", "label": "3串1", "ks": [3], "desc": "1注 (3關全過)"},
        {"code": "3x4", "label": "3串4", "ks": [2, 3], "desc": "4注 (防斷1關)"},
    ],
}


def default_ledger(ts):
    return {
        "version": "4.0",
        "name": "波神自主投注專家 AI v4.0 (8大模型·全球情報·高頻單/多串)",
        "updatedAt": ts,
        "initialBankroll": 10000.0,
        "cash": 10000.0,
        "strategy": {
            "minEv": 1.8,
            "minProb": 38.0,
            "maxOdds": 3.8,
            "kellyScale": 1.0,
            "parlayMinEv": 3.8,
            "parlayMinHitProb": 22.0,
            "parlayScale": 1.0,
            "dailyCapPct": 25.0,
            "maxPending": 12,
            "maxPendingParlays": 4,
            "maxSinglesPerCycle": 3,
            "maxParlaysPerCycle": 2,
            "preferMarkets": ["HDC", "HIL", "FHL"],
            "avoidLeagues": [],
            "marketWeights": {"HAD": 1.0, "HDC": 1.12, "HIL": 1.06, "HHA": 1.02, "FHA": 0.96, "FHL": 1.04, "HLH": 1.0, "HLA": 1.0},
            "modeLabel": "積極平衡模式",
        },
        "summaryText": "專家帳戶已升級至 v4.0（8 大量化模型＋全球國際莊家＆近5場情報＋高頻單注/多串雙軌），每 30 分鐘自動掃描馬會 11 大玩法與 47 國聯賽賽果、自動結算並持續進化。",
        "lessons": [
            {
                "at": ts[:16].replace("T", " "),
                "type": "INIT",
                "title": "🚀 波神專家 v4.0 升級（全球情報雷達＋11玩法＋高頻雙軌）",
                "detail": "接入國際莊家賠率印證（DraftKings/bet365）、近5場真實戰績及傷停新聞掃描，擴充至 9 大可結算玩法（含半場大細 FHL），並提升巡盤落注頻率（每輪最多 3 單注＋2 多串）。",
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


def predict_ml(weights, shin, hil_line, hil_shin, hdc_line, hp, ap):
    if not weights or not weights.get("coef"):
        return list(shin)
    ou_p = hil_shin[0] if hil_line == 2.5 else (min(0.85, hil_shin[0] + 0.15) if hil_line > 2.5 else max(0.20, hil_shin[0] - 0.15))
    ah_l = hdc_line if hdc_line is not None else (0.45 - shin[0]) * 2.5
    xg_diff = (hp["xg5"] - hp["xga5"]) - (ap["xg5"] - ap["xga5"])
    x = [
        shin[0], shin[1], shin[2], ou_p, ah_l,
        hp["elo"] - ap["elo"], hp["form5"], ap["form5"], hp["form5"] - ap["form5"],
        hp["xg5"], hp["xga5"], ap["xg5"], ap["xga5"], xg_diff, hp.get("rest", 6) - ap.get("rest", 6),
    ]
    xs = [(x[i] - weights["mean"][i]) / (weights["scale"][i] or 1.0) for i in range(len(x))]
    logits = [weights["intercept"][c] + sum(weights["coef"][c][i] * xs[i] for i in range(len(xs))) for c in range(3)]
    m = max(logits)
    ex = [math.exp(v - m) for v in logits]
    es = sum(ex)
    return [v / es for v in ex]


def predict_ah_ou_skellam(shin, hdc_line, hdc_shin, hil_line, hil_shin):
    if hdc_line is None or not hdc_shin:
        return list(shin)
    total_g = max(1.35, min(4.6, hil_line + (hil_shin[0] - 0.5) * 1.15))
    diff_g = max(-2.6, min(2.6, -hdc_line + (hdc_shin[0] - 0.5) * 0.85))
    mu_h = max(0.30, min(3.8, (total_g + diff_g) / 2.0))
    mu_a = max(0.30, min(3.8, (total_g - diff_g) / 2.0))
    mat = build_dc_matrix(mu_h, mu_a, -0.09)
    p_h = p_d = p_a = 0.0
    for i in range(MAX_GOALS + 1):
        for j in range(MAX_GOALS + 1):
            if i > j:
                p_h += mat[i][j]
            elif i == j:
                p_d += mat[i][j]
            else:
                p_a += mat[i][j]
    s = max(1e-6, p_h + p_d + p_a)
    return [p_h / s, p_d / s, p_a / s]


def predict_steam_momentum(shin, delta_h, delta_a, hp, ap, both_real):
    s_h = max(-0.22, min(0.22, (delta_h or 0.0) * 0.045))
    s_a = max(-0.22, min(0.22, (delta_a or 0.0) * 0.045))
    mismatch_h = 0.0
    if both_real:
        att_h = (hp["xg5"] - 1.35) + (ap["xga5"] - 1.35)
        att_a = (ap["xg5"] - 1.35) + (hp["xga5"] - 1.35)
        rest_e = max(-4, min(4, hp.get("rest", 6) - ap.get("rest", 6))) * 0.015
        mismatch_h = max(-0.18, min(0.18, (att_h - att_a) * 0.12 + rest_e))
    raw = [
        max(1e-4, shin[0]) * math.exp(s_h + mismatch_h),
        max(1e-4, shin[1]) * math.exp(-0.25 * abs(s_h - s_a)),
        max(1e-4, shin[2]) * math.exp(s_a - mismatch_h),
    ]
    s = sum(raw)
    return [v / s for v in raw]


def nb_pmf(lam, alpha):
    r = 1.0 / max(0.02, alpha)
    p = r / (r + lam)
    out = [p ** r]
    for k in range(1, MAX_GOALS + 1):
        out.append(out[-1] * ((r + k - 1.0) / k) * (1.0 - p))
    s = max(1e-9, sum(out))
    return [x / s for x in out]


def predict_negbin(lh, la, elo_gap):
    alpha = min(0.32, 0.10 + max(0.0, (lh + la - 2.4) * 0.04) + min(0.08, abs(elo_gap) / 3000.0))
    ph = nb_pmf(max(0.25, lh), alpha)
    pa = nb_pmf(max(0.25, la), alpha)
    p_h = p_d = p_a = 0.0
    for i in range(MAX_GOALS + 1):
        for j in range(MAX_GOALS + 1):
            pr = ph[i] * pa[j]
            if i > j:
                p_h += pr
            elif i == j:
                p_d += pr
            else:
                p_a += pr
    s = max(1e-6, p_h + p_d + p_a)
    return [p_h / s, p_d / s, p_a / s]


def predict_crosspool(shin, hha_line, hha_h, hha_d, hha_a, fha_h, fha_d, fha_a):
    p_h, p_d, p_a, w_sum = shin[0], shin[1], shin[2], 1.0
    if hha_line is not None and hha_h and hha_d and hha_a and abs(hha_line) == 1.0:
        hs = devig_shin([hha_h, hha_d, hha_a])
        if hha_line == -1.0:
            impl_h = min(0.92, hs[0] + hs[1])
            rem = max(0.08, 1.0 - impl_h)
            da_r = shin[1] / max(0.05, shin[1] + shin[2])
            p_h += 0.9 * impl_h
            p_d += 0.9 * rem * da_r
            p_a += 0.9 * rem * (1.0 - da_r)
            w_sum += 0.9
        elif hha_line == 1.0:
            impl_a = min(0.92, hs[2] + hs[1])
            rem = max(0.08, 1.0 - impl_a)
            hd_r = shin[0] / max(0.05, shin[0] + shin[1])
            p_a += 0.9 * impl_a
            p_h += 0.9 * rem * hd_r
            p_d += 0.9 * rem * (1.0 - hd_r)
            w_sum += 0.9
    if fha_h and fha_d and fha_a:
        fs = devig_shin([fha_h, fha_d, fha_a])
        ht_edge = (fs[0] - fs[2]) * 0.35
        ft_h = max(0.04, min(0.90, shin[0] + ht_edge * 0.22))
        ft_a = max(0.04, min(0.90, shin[2] - ht_edge * 0.22))
        ft_d = max(0.08, 1.0 - ft_h - ft_a)
        fs_s = ft_h + ft_d + ft_a
        p_h += 0.55 * (ft_h / fs_s)
        p_d += 0.55 * (ft_d / fs_s)
        p_a += 0.55 * (ft_a / fs_s)
        w_sum += 0.55
    out = [p_h / w_sum, p_d / w_sum, p_a / w_sum]
    s = sum(out)
    return [v / s for v in out]


def load_early_steam_map():
    hist_path = DATA_DIR / "odds_history.csv"
    early = {}
    if not hist_path.exists():
        return early
    try:
        with hist_path.open("r", encoding="utf-8", newline="") as f:
            for r in csv.DictReader(f):
                if "PRE" not in str(r.get("Status") or "PREEVENT").upper():
                    continue
                fid = r.get("FrontEndID") or r.get("MatchID")
                if fid and fid not in early:
                    eh, ed, ea = safe_float(r.get("HAD_H")), safe_float(r.get("HAD_D")), safe_float(r.get("HAD_A"))
                    if eh and ed and ea:
                        early[fid] = devig_shin([eh, ed, ea])
    except Exception:
        pass
    return early


def update_clv(ledger, csv_rows):
    by_id = {}
    for r in csv_rows:
        if "PRE" in str(r.get("Status") or "PREEVENT").upper() and r.get("FrontEndID"):
            by_id[r["FrontEndID"]] = r

    def _lookup_odd(r, mt, side):
        if mt == "HAD":
            return safe_float(r.get("HAD_H" if side == "H" else ("HAD_D" if side == "D" else "HAD_A")))
        if mt == "HDC":
            return safe_float(r.get("HDC_H" if side == "H" else "HDC_A"))
        if mt == "HIL":
            return safe_float(r.get("HIL_High" if side == "OVER" else "HIL_Low"))
        if mt == "FHA":
            return safe_float(r.get("FHA_H" if side == "H" else ("FHA_D" if side == "D" else "FHA_A")))
        if mt == "FHL":
            return safe_float(r.get("FHL_High" if side == "OVER" else "FHL_Low"))
        if mt == "HHA":
            return safe_float(r.get("HHA_H" if side == "H" else ("HHA_D" if side == "D" else "HHA_A")))
        if mt == "HLH":
            return safe_float(r.get("HLH_High" if side == "OVER" else "HLH_Low"))
        if mt == "HLA":
            return safe_float(r.get("HLA_High" if side == "OVER" else "HLA_Low"))
        return None

    def _apply(item):
        r = by_id.get(item.get("frontEndId"))
        if not r:
            return
        close_od = _lookup_odd(r, item.get("marketType"), item.get("side"))
        placed = float(item.get("odds") or 0)
        if close_od and close_od > 1.0 and placed > 1.0:
            item["closingOdds"] = close_od
            item["clvPct"] = round(((placed / close_od) - 1.0) * 100.0, 2)

    for b in ledger.get("bets") or []:
        if b.get("betType") == "PARLAY":
            for leg in b.get("legs") or []:
                _apply(leg)
        else:
            _apply(b)


ZH_ALIASES = {
    "曼聯": ["manchester united"], "曼城": ["manchester city"], "熱刺": ["tottenham hotspur", "tottenham"],
    "水晶宮": ["crystal palace"], "阿仙奴": ["arsenal"], "車路士": ["chelsea"], "利物浦": ["liverpool"],
    "紐卡素": ["newcastle united"], "韋斯咸": ["west ham united"], "狼隊": ["wolverhampton"],
    "白禮頓": ["brighton"], "諾定咸森林": ["nottingham forest"], "阿士東維拉": ["aston villa"],
    "維京": ["viking"], "咸卡": ["hamarkameratene", "hamkam"], "波杜基林特": ["bodoglimt"],
    "薩普斯堡": ["sarpsborg"], "洛辛堡": ["rosenborg"], "莫迪": ["molde"], "白蘭恩": ["brann"],
}


def norm_name(s):
    txt = str(s or "").lower()
    txt = re.sub(r"\butd\b", "united", txt)
    txt = re.sub(r"\bst\b", "saint", txt)
    txt = re.sub(r"\b(fc|fk|bk|sc|cf|ac|sk|ik|afc|if|sv|08|04|05)\b", " ", txt)
    return re.sub(r"[^a-z0-9]", "", txt)


def team_match(espn_name, target_en, target_zh=""):
    ne = norm_name(espn_name)
    if not ne:
        return False
    cands = []
    if target_en:
        cands.append(norm_name(target_en))
    if target_zh and target_zh in ZH_ALIASES:
        cands.extend(norm_name(a) for a in ZH_ALIASES[target_zh])
    for nc in cands:
        if not nc:
            continue
        if ne == nc or (len(ne) >= 4 and len(nc) >= 4 and (ne in nc or nc in ne)):
            return True
    return False


def eval_leg(leg, hg, ag):
    odds = float(leg["odds"])
    mt = leg["marketType"]
    side = leg["side"]
    line = float(leg.get("line") or 0.0)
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
    elif mt in ("HIL", "FHL", "CHL", "HLH", "HLA"):
        tot = hg if mt == "HLH" else (ag if mt == "HLA" else hg + ag)
        frac = abs(line * 4) % 2
        if abs(frac - 1) < 1e-3:
            sub_lines = [line - 0.25, line + 0.25]
            f_sum = 0.0
            for sl in sub_lines:
                if abs(tot - sl) < 1e-5:
                    f_sum += 0.5 * 1.0
                elif (side == "OVER" and tot > sl) or (side == "UNDER" and tot < sl):
                    f_sum += 0.5 * odds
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
        elif abs(tot - line) < 1e-5:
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
    if bet.get("betType") == "PARLAY":
        rc = bet["resultCode"]
        if rc == "WIN":
            return f"多串 {bet.get('formulaLabel')} 成功過關盈利 (+${bet['profit']:.0f})，滾雪球複利奏效。"
        if rc == "HALF_LOSS":
            return f"{bet.get('formulaLabel')} 防斷關機制發揮作用收回部分派彩 (${bet['payout']:.0f})。"
        return f"多串 {bet.get('formulaLabel')} 斷關失利，納入多串 ROI 追蹤以動態校準過關門檻。"
    mt_lbl = MARKET_LABELS.get(bet["marketType"], bet["marketType"])
    rc = bet["resultCode"]
    if rc in ("WIN", "HALF_WIN"):
        if float(bet.get("vig") or 12) <= 7.5:
            return f"低抽水{mt_lbl}順利打出，6 模型機率優勢兌現。"
        return f"{mt_lbl}（EV +{bet.get('ev', 0)}%）成功跑出，維持紀律。"
    if rc == "PUSH":
        return f"{mt_lbl}走盤保本，無損本金。"
    if float(bet.get("odds") or 0) >= 2.8:
        return f"高賠選項 ({bet['odds']}倍) 未能打出，波動較大，後續注意賠率上限。"
    return f"{mt_lbl}未能命中，納入盤口及聯賽統計以優化下輪篩選。"


def _parse_kickoff_dt(ko_str):
    if not ko_str:
        return None
    s = str(ko_str).strip().replace(" ", "T")
    if "+" not in s and not s.endswith("Z"):
        s = (s + ":00+08:00") if len(s) == 16 else (s + "+08:00")
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00"))
    except Exception:
        return None


def grok_lookup_overdue_results(ledger, now_hkt):
    """Use xAI Grok (web_search + x_search) to find official 90m/HT scores for overdue unsettled matches."""
    xai_key = os.environ.get("XAI_API_KEY", "").strip()
    if not xai_key:
        return []
    xai_model = os.environ.get("XAI_MODEL", "").strip() or "grok-4-fast"

    overdue_by_fid = {}
    for b in ledger.get("bets") or []:
        if b.get("status") != "PENDING":
            continue
        items = (b.get("legs") or []) if b.get("betType") == "PARLAY" else [b]
        for it in items:
            if it.get("status") == "SETTLED":
                continue
            ko_dt = _parse_kickoff_dt(it.get("kickoff"))
            if ko_dt and (now_hkt - ko_dt).total_seconds() < 108 * 60:
                continue
            fid = it.get("frontEndId") or f"{it.get('home')}|{it.get('away')}"
            if fid not in overdue_by_fid:
                overdue_by_fid[fid] = {
                    "frontEndId": it.get("frontEndId") or "",
                    "tournament": it.get("tournament") or "",
                    "kickoff": it.get("kickoff") or "",
                    "home": it.get("home") or "",
                    "away": it.get("away") or "",
                    "homeEn": it.get("homeEn") or it.get("home") or "",
                    "awayEn": it.get("awayEn") or it.get("away") or "",
                }
            if len(overdue_by_fid) >= 10:
                break

    if not overdue_by_fid:
        return []

    query_list = list(overdue_by_fid.values())
    prompt = (
        "你是專業足球賽果核對系統（依香港賽馬會 HKJC 規則：只計 90 分鐘法定時間及補時比數，不計加時或十二碼）。\n"
        "請用實時網頁與 X 搜尋以下已開賽超過 110 分鐘賽事的官方完場比數。\n"
        "嚴格規則：\n"
        "1. 只有從可靠體育來源（Flashscore/Sofascore/ESPN/HKJC/官方球隊）100% 確認已完場（Full Time）才設 finished: true；如未完場、延期、腰斬或找不到確切比數，務必設 finished: false，切勿猜測！\n"
        "2. 只輸出純 JSON 物件（不要 markdown），格式：\n"
        '{"results":[{"frontEndId":"...","homeEn":"...","awayEn":"...","finished":true,"hg":2,"ag":1,"htH":1,"htA":0,"hc":null,"ac":null}]}\n'
        "待查賽事：\n" + json.dumps(query_list, ensure_ascii=False)
    )
    payload = json.dumps({
        "model": xai_model,
        "input": [{"role": "user", "content": prompt}],
        "tools": [{"type": "web_search"}, {"type": "x_search"}],
        "temperature": 0.05,
    }).encode("utf-8")

    try:
        req = urllib.request.Request(
            "https://api.x.ai/v1/responses",
            data=payload,
            headers={"Authorization": f"Bearer {xai_key}", "Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=28) as resp:
            js = json.loads(resp.read().decode("utf-8"))
        txt = js.get("output_text") or ""
        if not txt and isinstance(js.get("output"), list):
            txt = "\n".join(
                seg.get("text", "")
                for item in js["output"]
                for seg in (item.get("content") or [])
                if isinstance(seg, dict)
            )
        a, b = txt.find("{"), txt.rfind("}")
        if a < 0 or b <= a:
            return []
        parsed = json.loads(txt[a:b + 1])
        out = []
        ymd = now_hkt.strftime("%Y%m%d")
        for rec in (parsed.get("results") or []):
            if not rec.get("finished"):
                continue
            try:
                hg = int(rec["hg"])
                ag = int(rec["ag"])
            except (KeyError, TypeError, ValueError):
                continue
            if hg < 0 or ag < 0 or hg > 25 or ag > 25:
                continue
            fid = str(rec.get("frontEndId") or "")
            orig = overdue_by_fid.get(fid) or {}
            ht_h = int(rec["htH"]) if rec.get("htH") is not None and str(rec["htH"]).isdigit() else None
            ht_a = int(rec["htA"]) if rec.get("htA") is not None and str(rec["htA"]).isdigit() else None
            hc = int(rec["hc"]) if rec.get("hc") is not None and str(rec["hc"]).isdigit() else None
            ac = int(rec["ac"]) if rec.get("ac") is not None and str(rec["ac"]).isdigit() else None
            h_name = rec.get("homeEn") or orig.get("homeEn") or orig.get("home") or ""
            a_name = rec.get("awayEn") or orig.get("awayEn") or orig.get("away") or ""
            out.append({
                "key": f"grok|{fid or (h_name + '|' + a_name)}",
                "frontEndId": fid,
                "slug": "grok_ai",
                "ymd": ymd,
                "home": h_name,
                "away": a_name,
                "hg": hg,
                "ag": ag,
                "htH": ht_h,
                "htA": ht_a,
                "hc": hc,
                "ac": ac,
            })
        return out
    except Exception as e:
        print(f"Grok overdue score lookup skipped: {e}")
        return []


def lookup_score(item, by_id, recent_results):
    is_ht = item["marketType"] in ("FHA", "FHL")
    if not is_ht and item.get("frontEndId") in by_id:
        hg, ag = by_id[item["frontEndId"]]
        return hg, ag, "馬會 CSV"
    hit = next((ev for ev in recent_results if (ev.get("frontEndId") and ev.get("frontEndId") == item.get("frontEndId")) or (team_match(ev.get("home"), item.get("homeEn"), item.get("home")) and team_match(ev.get("away"), item.get("awayEn"), item.get("away")))), None)
    if hit:
        src_prefix = "Grok 實時查賽果" if hit.get("slug") == "grok_ai" else "雲端"
        if is_ht:
            if hit.get("htH") is not None and hit.get("htA") is not None:
                return int(hit["htH"]), int(hit["htA"]), f"{src_prefix}半場賽果"
        else:
            return int(hit["hg"]), int(hit["ag"]), f"{src_prefix}完場賽果"
    return None, None, None


def eval_parlay_ticket(ledger, bet, src_label, ts):
    legs = bet.get("legs") or []
    done_legs = sum(1 for l in legs if l.get("status") == "SETTLED")
    bet["resultLabel"] = f"過關進行中 ({done_legs}/{len(legs)})"

    all_combos_dead = True
    total_payout = 0.0
    win_lines = 0
    for k in bet.get("ks") or [len(legs)]:
        for grp in itertools.combinations(legs, k):
            has_loss = any(l.get("status") == "SETTLED" and float(l.get("factor") or 0) == 0.0 for l in grp)
            if not has_loss:
                all_combos_dead = False
            if all(l.get("status") == "SETTLED" for l in grp):
                prod = 1.0
                for l in grp:
                    prod *= float(l.get("factor") or 0.0)
                line_pay = float(bet["unitStake"]) * prod
                total_payout += line_pay
                if line_pay > 0.01:
                    win_lines += 1

    if done_legs < len(legs) and not all_combos_dead:
        return False

    total_payout = round(total_payout, 2)
    profit = round(total_payout - float(bet["stake"]), 2)
    bet["status"] = "SETTLED"
    bet["payout"] = total_payout
    bet["profit"] = profit
    if profit > 0.05:
        bet["resultCode"] = "WIN"
        bet["resultLabel"] = f"過關中派 ({win_lines}/{bet['totalLines']}條)"
    elif abs(profit) <= 0.05:
        bet["resultCode"] = "PUSH"
        bet["resultLabel"] = "打和退本"
    elif total_payout > 0.05:
        bet["resultCode"] = "HALF_LOSS"
        bet["resultLabel"] = f"部分過關 ({win_lines}/{bet['totalLines']}條)"
    else:
        bet["resultCode"] = "LOSS"
        bet["resultLabel"] = "過關未能命中"
    bet["settledBy"] = src_label
    bet["settledAt"] = ts[5:16].replace("T", " ")
    bet["reflection"] = build_bet_reflection(bet)
    ledger["cash"] = round(ledger["cash"] + total_payout, 2)
    return True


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
        if b.get("betType") == "PARLAY":
            changed = False
            last_src = "雲端賽果"
            for leg in b.get("legs") or []:
                if leg.get("status") == "SETTLED":
                    continue
                hg, ag, src = lookup_score(leg, by_id, recent_results)
                if hg is None:
                    continue
                factor, code, label = eval_leg(leg, hg, ag)
                leg["status"] = "SETTLED"
                leg["scoreStr"] = f"{hg}-{ag}" + ("半場" if leg["marketType"] in ("FHA", "FHL") else "")
                leg["factor"] = factor
                leg["resultCode"] = code
                leg["resultLabel"] = label
                leg["settledBy"] = src
                last_src = src
                changed = True
            if changed and eval_parlay_ticket(ledger, b, last_src + "自動結算", ts):
                settled_now.append(b)
            continue

        hg, ag, src = lookup_score(b, by_id, recent_results)
        if hg is None:
            continue
        factor, code, label = eval_leg(b, hg, ag)
        payout = round(b["stake"] * factor, 2)
        profit = round(payout - b["stake"], 2)
        b["status"] = "SETTLED"
        b["scoreStr"] = f"{hg}-{ag}" + ("半場" if b["marketType"] in ("FHA", "FHL") else "")
        b["payout"] = payout
        b["profit"] = profit
        b["resultCode"] = code
        b["resultLabel"] = label
        b["settledBy"] = src + "自動結算"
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

    # Separate Single vs Parlay performance
    singles = [b for b in settled if b.get("betType") != "PARLAY"]
    parlays = [b for b in settled if b.get("betType") == "PARLAY"]
    s_stake = sum(b["stake"] for b in singles)
    s_profit = sum(b["profit"] for b in singles)
    s_roi = (s_profit / s_stake * 100.0) if s_stake > 0 else 0.0
    p_stake = sum(b["stake"] for b in parlays)
    p_profit = sum(b["profit"] for b in parlays)
    p_roi = (p_profit / p_stake * 100.0) if p_stake > 0 else 0.0

    by_m = {}
    by_l = {}
    high_odds = {"n": 0, "stake": 0.0, "profit": 0.0}
    for b in singles:
        mt = b["marketType"]
        by_m.setdefault(mt, {"n": 0, "w": 0, "stake": 0.0, "profit": 0.0})
        by_m[mt]["n"] += 1
        if b["resultCode"] in ("WIN", "HALF_WIN"):
            by_m[mt]["w"] += 1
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

    recent = settled[:8]
    r_stake = sum(b["stake"] for b in recent)
    r_profit = sum(b["profit"] for b in recent)
    r_roi = (r_profit / r_stake * 100.0) if r_stake > 0 else 0.0

    changes = []
    if len(recent) >= 5 and r_roi <= -12.0:
        strat["minEv"] = min(4.2, round(strat.get("minEv", 2.5) + 0.4, 1))
        strat["kellyScale"] = max(0.60, round(strat.get("kellyScale", 1.0) - 0.15, 2))
        strat["modeLabel"] = "防守收緊模式"
        changes.append(f"近 {len(recent)} 注回報 {r_roi:.1f}%，收緊單注 EV 門檻至 +{strat['minEv']}% 並縮注至 {strat['kellyScale']}x")
    elif len(recent) >= 5 and r_roi >= 8.0:
        strat["minEv"] = max(2.2, round(strat.get("minEv", 2.5) - 0.2, 1))
        strat["kellyScale"] = min(1.15, round(strat.get("kellyScale", 1.0) + 0.1, 2))
        strat["modeLabel"] = "強勢順風模式"
        changes.append(f"近 {len(recent)} 注回報 +{r_roi:.1f}%，維持順風節奏 ({strat['kellyScale']}x)")
    else:
        strat["modeLabel"] = "穩健平衡模式"

    # Parlay track feedback evolution
    if len(parlays) >= 3:
        if p_roi <= -20.0:
            strat["parlayMinEv"] = min(9.0, round(strat.get("parlayMinEv", 5.0) + 1.0, 1))
            strat["parlayScale"] = max(0.50, round(strat.get("parlayScale", 1.0) - 0.20, 2))
            changes.append(f"多串近期 ROI {p_roi:.1f}%，已提高多串門檻至 EV ≥ +{strat['parlayMinEv']}% 並縮減多串注碼至 {strat['parlayScale']}x")
        elif p_roi >= 12.0:
            strat["parlayMinEv"] = max(4.5, round(strat.get("parlayMinEv", 5.0) - 0.5, 1))
            strat["parlayScale"] = min(1.15, round(strat.get("parlayScale", 1.0) + 0.10, 2))
            changes.append(f"多串實戰表現出色 (ROI +{p_roi:.1f}%)，維持滾雪球出擊")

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
                changes.append(f"{MARKET_LABELS.get(mt, mt)} 近期 ROI {m_roi:.1f}%，已降權")
            else:
                mw[mt] = 1.0
    strat["marketWeights"] = mw
    if prefer:
        strat["preferMarkets"] = prefer

    if high_odds["n"] >= 3 and high_odds["stake"] > 0 and (high_odds["profit"] / high_odds["stake"] * 100.0) <= -20.0:
        if strat.get("maxOdds", 3.6) > 2.9:
            strat["maxOdds"] = 2.9
            changes.append("高賠 (≥2.8) 實戰虧損，已收緊賠率上限至 2.90")

    avoid = [lg for lg, g in by_l.items() if g["n"] >= 4 and g["stake"] > 0 and (g["profit"] / g["stake"] * 100.0) <= -25.0]
    strat["avoidLeagues"] = avoid[:6]

    track_txt = f"單注 {len(singles)}注 (ROI {s_roi:+.1f}%)｜多串 {len(parlays)}注 (ROI {p_roi:+.1f}%)"
    ledger["summaryText"] = (
        f"累計已結算 {len(settled)} 注，勝率 {wr:.1f}%，總盈虧 {'+' if tot_profit >= 0 else ''}HK${tot_profit:.1f}（ROI {roi:+.1f}%）。"
        f"{track_txt}。目前處於【{strat['modeLabel']}】。"
    )

    if settled_now:
        pnl_now = sum(b["profit"] for b in settled_now)
        wins_now = sum(1 for b in settled_now if b["resultCode"] in ("WIN", "HALF_WIN"))
        detail = f"本次自動結算 {len(settled_now)} 注（中 {wins_now} 注，盈虧 {'+' if pnl_now >= 0 else ''}HK${pnl_now:.1f}）。" + (
            "策略反饋調整：" + "；".join(changes) + "。" if changes else "單注及多串均在預期波動內，維持紀律。"
        )
        ledger["lessons"].insert(0, {
            "at": ts[:16].replace("T", " "),
            "type": "WIN" if pnl_now >= 0 else "ADJUST",
            "title": f"{'📈 順風復盤' if pnl_now >= 0 else '🛡️ 逆風檢討'} · 結算 {len(settled_now)} 注 ({'+' if pnl_now >= 0 else ''}${pnl_now:.0f})",
            "detail": detail,
        })
        ledger["lessons"] = ledger["lessons"][:30]


def eval_best_parlay(pool_items, strat, equity, cash, rem_cap):
    if len(pool_items) < 2:
        return None
    top_pool = pool_items[:3]
    best_opt = None
    best_score = -1e9

    for n in range(2, len(top_pool) + 1):
        sub = top_pool[:n]
        legs = [{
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
            "status": "PENDING",
            "scoreStr": None,
            "factor": None,
            "resultCode": None,
            "resultLabel": "待完場",
            "settledBy": None,
        } for _, r, hp, ap, c in sub]

        has_hdc = any(l["marketType"] == "HDC" for l in legs)
        p_arr = [max(0.05, min(0.95, l["prob"] / 100.0)) for l in legs]
        m_arr = [(1.0 + l["ev"] / 100.0) / p_arr[i] for i, l in enumerate(legs)]

        for f in PARLAY_FORMULAS.get(n, []):
            all_combos = []
            for k in f["ks"]:
                all_combos.extend(list(itertools.combinations(range(n), k)))
            total_lines = len(all_combos)
            min_unit = max(10, int(math.ceil(HDC_MIN_TOTAL / total_lines / 10.0) * 10)) if has_hdc else 10
            min_total = min_unit * total_lines
            if min_total > cash or min_total > rem_cap:
                continue

            exp_ratio = 0.0
            hit_any = 0.0
            kelly_g = 0.0
            for mask in range(1 << n):
                pm = 1.0
                for i in range(n):
                    pm *= p_arr[i] if (mask & (1 << i)) else (1.0 - p_arr[i])
                sum_m = 0.0
                for grp in all_combos:
                    prod = 1.0
                    for idx in grp:
                        if mask & (1 << idx):
                            prod *= m_arr[idx]
                        else:
                            prod = 0.0
                            break
                    sum_m += prod
                r_mult = sum_m / total_lines
                exp_ratio += pm * r_mult
                if r_mult > 0.0001:
                    hit_any += pm
                kelly_g += pm * math.log(max(0.01, 1.0 + 0.04 * (r_mult - 1.0)))

            snow_ev = round((exp_ratio - 1.0) * 100.0, 2)
            hit_pct = round(hit_any * 100.0, 1)
            if snow_ev < float(strat.get("parlayMinEv", 5.0)) or hit_pct < float(strat.get("parlayMinHitProb", 25.0)):
                continue

            opt_sc = kelly_g * 12000.0 + 0.14 * snow_ev + 0.05 * hit_pct
            if opt_sc > best_score:
                target_tot = max(min_total, round((equity * 0.018 * float(strat.get("parlayScale", 1.0))) / 10.0) * 10)
                unit = max(min_unit, int(round((target_tot / total_lines) / 10.0) * 10))
                while unit * total_lines > min(cash, rem_cap) and unit > min_unit:
                    unit -= 10
                total_stake = unit * total_lines
                if total_stake > min(cash, rem_cap):
                    continue
                pot_pay = 0.0
                for grp in all_combos:
                    prod = 1.0
                    for idx in grp:
                        prod *= legs[idx]["odds"]
                    pot_pay += unit * prod
                best_score = opt_sc
                best_opt = {
                    "formulaCode": f["code"],
                    "formulaLabel": f["label"],
                    "formulaDesc": f["desc"],
                    "ks": f["ks"],
                    "totalLines": total_lines,
                    "unitStake": unit,
                    "stake": total_stake,
                    "hasHdc": has_hdc,
                    "potentialPayout": round(pot_pay, 1),
                    "snowballEvPct": snow_ev,
                    "hitAnyProbPct": hit_pct,
                    "legs": legs,
                }
    return best_opt


def scan_and_bet(ledger, csv_rows, team_db, weights, now_hkt, ts, intel_map=None):
    strat = ledger["strategy"]
    intel_map = intel_map or {}
    pending = [b for b in ledger["bets"] if b.get("status") == "PENDING"]
    max_pending = int(strat.get("maxPending", 12))
    if len(pending) >= max_pending:
        return 0

    today_prefix = ts[:10]
    today_stake = sum(b["stake"] for b in ledger["bets"] if str(b.get("placedAt") or "").startswith(today_prefix))
    equity = ledger["cash"] + sum(b["stake"] for b in pending)
    daily_cap = max(300.0, equity * float(strat.get("dailyCapPct", 25.0)) / 100.0)
    if today_stake >= daily_cap:
        return 0

    existing_ids = set()
    for b in ledger["bets"]:
        if b.get("status") == "PENDING" or str(b.get("placedAt") or "").startswith(today_prefix):
            if b.get("betType") == "PARLAY":
                for l in b.get("legs") or []:
                    existing_ids.add(l.get("frontEndId"))
            else:
                existing_ids.add(b.get("frontEndId"))

    avoid_leagues = set(strat.get("avoidLeagues") or [])
    mw = strat.get("marketWeights") or {}

    single_picks = []
    parlay_pool = []
    early_steam = load_early_steam_map()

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

        ko_raw = str(r.get("KickOffTime") or "")
        try:
            ko_dt = datetime.fromisoformat(ko_raw.replace("Z", "+00:00"))
            diff_hrs = (ko_dt - now_hkt).total_seconds() / 3600.0
            if diff_hrs < 0.3 or diff_hrs > 36.0:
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
        intel = intel_map.get(fid) or {}
        intl = intel.get("intlOdds") or {}
        l5 = intel.get("lastFive") or {}
        risk_flags = intel.get("riskFlags") or []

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

        eshin = early_steam.get(fid)
        delta_h = round((shin[0] - eshin[0]) * 100.0, 2) if eshin else 0.0
        delta_a = round((shin[2] - eshin[2]) * 100.0, 2) if eshin else 0.0

        # 8-Model Quant Ensemble
        dc = fit_dc(shin, hil_line, hil_shin, hdc_line, hdc_shin, hdc_h, hdc_a, hp, ap)
        elo_p = predict_elo(hp, ap)
        ml_p = predict_ml(weights, shin, hil_line, hil_shin, hdc_line, hp, ap)
        skellam_p = predict_ah_ou_skellam(shin, hdc_line, hdc_shin, hil_line, hil_shin)
        both_real = ("Market-Implied" not in str(hp.get("src") or "")) and ("Market-Implied" not in str(ap.get("src") or ""))
        steam_p = predict_steam_momentum(shin, delta_h, delta_a, hp, ap, both_real)
        negbin_p = predict_negbin(dc["lh"], dc["la"], hp["elo"] - ap["elo"])
        crosspool_p = predict_crosspool(
            shin, parse_ah_line(r.get("HHA_Line")), safe_float(r.get("HHA_H")), safe_float(r.get("HHA_D")), safe_float(r.get("HHA_A")),
            safe_float(r.get("FHA_H")), safe_float(r.get("FHA_D")), safe_float(r.get("FHA_A")),
        )

        w = [0.16, 0.16, 0.12, 0.14, 0.13, 0.10, 0.09, 0.10] if both_real else [0.24, 0.18, 0.03, 0.11, 0.15, 0.08, 0.09, 0.12]
        mods = [shin, dc["probs"], elo_p, ml_p, skellam_p, steam_p, negbin_p, crosspool_p]
        geo = [math.exp(sum(w[k] * math.log(max(1e-4, mods[k][i])) for k in range(8))) for i in range(3)]
        gs = sum(geo)
        ens = [x / gs for x in geo]
        # v4.0 International Sharp Bookmaker Calibration (DraftKings / bet365)
        if intl.get("pH") and intl.get("pD") and intl.get("pA"):
            i_arr = [float(intl["pH"]), float(intl["pD"]), float(intl["pA"])]
            ens = [0.88 * ens[i] + 0.12 * i_arr[i] for i in range(3)]
            es = sum(ens)
            ens = [x / es for x in ens]

        top_idx = max(range(3), key=lambda i: ens[i])
        agree = sum(1 for m in mods if max(range(3), key=lambda i: m[i]) == top_idx)
        mean_t = sum(m[top_idx] for m in mods) / 8.0
        std_t = math.sqrt(sum((m[top_idx] - mean_t) ** 2 for m in mods) / 8.0)
        uncertainty = min(1.0, std_t / 0.18)
        consensus = round((agree / 8.0) * 100.0, 1)

        cands = []
        for idx, (lbl, od, side) in enumerate((("主勝 HAD-H", had_h, "H"), ("和局 HAD-D", had_d, "D"), ("客勝 HAD-A", had_a, "A"))):
            pm = ens[idx]
            cands.append({"marketType": "HAD", "side": side, "line": 0.0, "sel": lbl, "odds": od, "prob": round(pm * 100, 1), "ev": round((pm * od - 1.0) * 100, 2), "vig": had_vig})
        if hdc_vig > 0 and dc.get("ah"):
            tilt = max(-0.025, min(0.025, (elo_p[0] - shin[0]) * 0.18)) if both_real else 0.0
            ph = max(0.05, min(0.95, dc["ah"]["pH"] + tilt))
            pa = 1.0 - ph
            if abs(hdc_line) < 1e-6:
                s_h, s_a = "HDC 主平手 (0)", "HDC 客平手 (0)"
            else:
                s_h = f"HDC 主讓 ({hdc_line})" if hdc_line < 0 else f"HDC 主受讓 (+{hdc_line})"
                opp = -hdc_line
                s_a = f"HDC 客受讓 (+{opp})" if opp > 0 else f"HDC 客讓 ({opp})"
            cands.append({"marketType": "HDC", "side": "H", "line": hdc_line, "sel": s_h, "odds": hdc_h, "prob": round(ph * 100, 1), "ev": round(dc["ah"]["evH"] + tilt * 100, 2), "vig": hdc_vig})
            cands.append({"marketType": "HDC", "side": "A", "line": hdc_line, "sel": s_a, "odds": hdc_a, "prob": round(pa * 100, 1), "ev": round(dc["ah"]["evA"] - tilt * 100, 2), "vig": hdc_vig})
        if hil_vig > 0:
            po = dc["pOver"]
            if intl.get("ouLine") is not None and abs(float(intl["ouLine"]) - hil_line) < 0.05 and intl.get("pOver"):
                po = max(0.05, min(0.95, 0.82 * po + 0.18 * float(intl["pOver"])))
            if l5.get("homeAvgGf") is not None and l5.get("awayAvgGf") is not None:
                l5_tot = 0.5 * ((l5["homeAvgGf"] + (l5.get("awayAvgGa") or 1.2)) + (l5["awayAvgGf"] + (l5.get("homeAvgGa") or 1.2)))
                po = max(0.05, min(0.95, po + max(-0.025, min(0.025, (l5_tot - (dc["lh"] + dc["la"])) * 0.03))))
            pu = 1.0 - po
            cands.append({"marketType": "HIL", "side": "OVER", "line": hil_line, "sel": f"入球大 Over {hil_line}", "odds": hil_hi, "prob": round(po * 100, 1), "ev": round((po * hil_hi - 1.0) * 100, 2), "vig": hil_vig})
            cands.append({"marketType": "HIL", "side": "UNDER", "line": hil_line, "sel": f"入球細 Under {hil_line}", "odds": hil_lo, "prob": round(pu * 100, 1), "ev": round((pu * hil_lo - 1.0) * 100, 2), "vig": hil_vig})

        # v4.0 Expanded Markets: HHA, FHA, FHL, HLH, HLA
        dc_mat = dc["mat"]
        hha_line = parse_ah_line(r.get("HHA_Line"))
        hha_h, hha_d, hha_a = safe_float(r.get("HHA_H")), safe_float(r.get("HHA_D")), safe_float(r.get("HHA_A"))
        hha_vig = round(calc_overround([hha_h, hha_d, hha_a]), 1) if (hha_line is not None and hha_h and hha_d and hha_a) else 0.0
        if hha_vig > 0:
            hs = devig_shin([hha_h, hha_d, hha_a])
            phh = phd = pha = 0.0
            for i in range(MAX_GOALS + 1):
                for j in range(MAX_GOALS + 1):
                    d = (i + hha_line) - j
                    if d > 1e-5:
                        phh += dc_mat[i][j]
                    elif abs(d) <= 1e-5:
                        phd += dc_mat[i][j]
                    else:
                        pha += dc_mat[i][j]
            hha_g = [math.exp(0.60 * math.log(max(1e-4, hs[k])) + 0.40 * math.log(max(1e-4, [phh, phd, pha][k]))) for k in range(3)]
            hha_s = sum(hha_g)
            hha_p = [x / hha_s for x in hha_g]
            htag_h = f"+{int(hha_line) if float(hha_line).is_integer() else hha_line}" if hha_line > 0 else f"{int(hha_line) if float(hha_line).is_integer() else hha_line}"
            hha_away = -hha_line
            htag_a = f"+{int(hha_away) if float(hha_away).is_integer() else hha_away}" if hha_away > 0 else f"{int(hha_away) if float(hha_away).is_integer() else hha_away}"
            for idx, (lbl, od, side) in enumerate(((f"讓球主勝 HHA-H ({htag_h})", hha_h, "H"), (f"讓球和局 HHA-D (主{htag_h}/客{htag_a})", hha_d, "D"), (f"讓球客勝 HHA-A ({htag_a})", hha_a, "A"))):
                pm = hha_p[idx]
                cands.append({"marketType": "HHA", "side": side, "line": hha_line, "sel": lbl, "odds": od, "prob": round(pm * 100, 1), "ev": round((pm * od - 1.0) * 100, 2), "vig": hha_vig})

        ht_mat = build_dc_matrix(dc["lh"] * 0.44, dc["la"] * 0.44, -0.14)
        fha_h, fha_d, fha_a = safe_float(r.get("FHA_H")), safe_float(r.get("FHA_D")), safe_float(r.get("FHA_A"))
        fha_vig = round(calc_overround([fha_h, fha_d, fha_a]), 1) if (fha_h and fha_d and fha_a) else 0.0
        if fha_vig > 0:
            fs = devig_shin([fha_h, fha_d, fha_a])
            ht_st = dc_stats(ht_mat, 1.5, None, None, None)
            fg = [math.exp(0.62 * math.log(max(1e-4, fs[k])) + 0.38 * math.log(max(1e-4, ht_st["probs"][k]))) for k in range(3)]
            fsum = sum(fg)
            fp = [x / fsum for x in fg]
            for idx, (lbl, od, side) in enumerate((("半場主勝 FHA-H", fha_h, "H"), ("半場和局 FHA-D", fha_d, "D"), ("半場客勝 FHA-A", fha_a, "A"))):
                pm = fp[idx]
                cands.append({"marketType": "FHA", "side": side, "line": 0.0, "sel": lbl, "odds": od, "prob": round(pm * 100, 1), "ev": round((pm * od - 1.0) * 100, 2), "vig": fha_vig})

        fhl_line = parse_ah_line(r.get("FHL_Line"))
        fhl_hi, fhl_lo = safe_float(r.get("FHL_High")), safe_float(r.get("FHL_Low"))
        fhl_vig = round(calc_overround([fhl_hi, fhl_lo]), 1) if (fhl_line is not None and fhl_hi and fhl_lo) else 0.0
        if fhl_vig > 0:
            fhl_sh = devig_shin([fhl_hi, fhl_lo])
            frac = abs(fhl_line * 4) % 2
            sub_l = [fhl_line - 0.25, fhl_line + 0.25] if abs(frac - 1) < 1e-3 else [fhl_line]
            po = pu = 0.0
            for sl in sub_l:
                for i in range(MAX_GOALS + 1):
                    for j in range(MAX_GOALS + 1):
                        if i + j > sl + 1e-5:
                            po += ht_mat[i][j] / len(sub_l)
                        elif i + j < sl - 1e-5:
                            pu += ht_mat[i][j] / len(sub_l)
            dc_o = po / max(1e-6, po + pu)
            bo = max(0.08, min(0.92, 0.58 * fhl_sh[0] + 0.42 * dc_o))
            fhl_lbl = r.get("FHL_Line") or str(fhl_line)
            cands.append({"marketType": "FHL", "side": "OVER", "line": fhl_line, "sel": f"半場大 Over {fhl_lbl}", "odds": fhl_hi, "prob": round(bo * 100, 1), "ev": round((bo * fhl_hi - 1.0) * 100, 2), "vig": fhl_vig})
            cands.append({"marketType": "FHL", "side": "UNDER", "line": fhl_line, "sel": f"半場細 Under {fhl_lbl}", "odds": fhl_lo, "prob": round((1 - bo) * 100, 1), "ev": round(((1 - bo) * fhl_lo - 1.0) * 100, 2), "vig": fhl_vig})

        hlh_line = safe_float(r.get("HLH_Line"))
        hlh_hi, hlh_lo = safe_float(r.get("HLH_High")), safe_float(r.get("HLH_Low"))
        if hlh_line is not None and hlh_hi and hlh_lo:
            hlh_vig = round(calc_overround([hlh_hi, hlh_lo]), 1)
            hlh_sh = devig_shin([hlh_hi, hlh_lo])
            po = sum(sum(dc_mat[i]) for i in range(MAX_GOALS + 1) if i > hlh_line + 1e-5)
            pu = sum(sum(dc_mat[i]) for i in range(MAX_GOALS + 1) if i < hlh_line - 1e-5)
            bo = max(0.08, min(0.92, 0.60 * hlh_sh[0] + 0.40 * (po / max(1e-6, po + pu))))
            cands.append({"marketType": "HLH", "side": "OVER", "line": hlh_line, "sel": f"主隊大 Over {hlh_line}", "odds": hlh_hi, "prob": round(bo * 100, 1), "ev": round((bo * hlh_hi - 1.0) * 100, 2), "vig": hlh_vig})
            cands.append({"marketType": "HLH", "side": "UNDER", "line": hlh_line, "sel": f"主隊細 Under {hlh_line}", "odds": hlh_lo, "prob": round((1 - bo) * 100, 1), "ev": round(((1 - bo) * hlh_lo - 1.0) * 100, 2), "vig": hlh_vig})

        hla_line = safe_float(r.get("HLA_Line"))
        hla_hi, hla_lo = safe_float(r.get("HLA_High")), safe_float(r.get("HLA_Low"))
        if hla_line is not None and hla_hi and hla_lo:
            hla_vig = round(calc_overround([hla_hi, hla_lo]), 1)
            hla_sh = devig_shin([hla_hi, hla_lo])
            po = sum(sum(dc_mat[i][j] for i in range(MAX_GOALS + 1)) for j in range(MAX_GOALS + 1) if j > hla_line + 1e-5)
            pu = sum(sum(dc_mat[i][j] for i in range(MAX_GOALS + 1)) for j in range(MAX_GOALS + 1) if j < hla_line - 1e-5)
            bo = max(0.08, min(0.92, 0.60 * hla_sh[0] + 0.40 * (po / max(1e-6, po + pu))))
            cands.append({"marketType": "HLA", "side": "OVER", "line": hla_line, "sel": f"客隊大 Over {hla_line}", "odds": hla_hi, "prob": round(bo * 100, 1), "ev": round((bo * hla_hi - 1.0) * 100, 2), "vig": hla_vig})
            cands.append({"marketType": "HLA", "side": "UNDER", "line": hla_line, "sel": f"客隊細 Under {hla_line}", "odds": hla_lo, "prob": round((1 - bo) * 100, 1), "ev": round(((1 - bo) * hla_lo - 1.0) * 100, 2), "vig": hla_vig})

        min_ev = float(strat.get("minEv", 1.8))
        min_prob = float(strat.get("minProb", 38.0))
        max_odds = float(strat.get("maxOdds", 3.8))

        best_s = best_p = None
        best_s_sc = best_p_sc = -1e9
        best_s_note = ""
        for c in cands:
            # Steam Trap Filter: skip bets where sharp money is heavily drifting AGAINST our side (>= 2.0%)
            steam_boost = 1.0
            if c["marketType"] in ("HAD", "HDC"):
                if c["side"] == "H" and delta_h <= -2.0:
                    continue
                if c["side"] == "A" and delta_a <= -2.0:
                    continue
                if (c["side"] == "H" and delta_h >= 1.2) or (c["side"] == "A" and delta_a >= 1.2):
                    steam_boost = 1.12
            # v4.0 Global Sharp Odds & Form Intel Confirmation
            intl_boost = 1.0
            note_bits = []
            if intl:
                ip = None
                if c["marketType"] == "HAD":
                    ip = intl.get("pH" if c["side"] == "H" else ("pD" if c["side"] == "D" else "pA"))
                elif c["marketType"] == "HIL" and intl.get("ouLine") is not None and abs(float(intl["ouLine"]) - c["line"]) < 0.05:
                    ip = intl.get("pOver" if c["side"] == "OVER" else "pUnder")
                if ip and float(ip) * c["odds"] >= 1.015:
                    intl_boost = 1.15
                    note_bits.append(f"🌍 {intl.get('provider', '國際莊')}印證")
            if l5.get("homeStr") and l5.get("awayStr"):
                note_bits.append(f"近5場 {l5['homeStr']} vs {l5['awayStr']}")
            if risk_flags:
                if intl_boost == 1.0:
                    intl_boost *= 0.94
                note_bits.append(f"⚠️ 情報留意({','.join(risk_flags[:2])})")

            w_m = float(mw.get(c["marketType"], 1.0))
            vig_bonus = max(0.0, (13.0 - c["vig"]) * 0.12)
            sc = (c["ev"] * math.sqrt(c["prob"] / 100.0) + vig_bonus) * w_m * steam_boost * intl_boost * (1.0 - 0.25 * uncertainty)
            if 1.38 <= c["odds"] <= max_odds and c["prob"] >= min_prob and min_ev <= c["ev"] <= 16.0:
                if sc > best_s_sc:
                    best_s_sc, best_s, best_s_note = sc, c, " · ".join(note_bits)
            if 1.38 <= c["odds"] <= min(3.40, max_odds) and c["prob"] >= 42.0 and max(1.4, min_ev - 0.3) <= c["ev"] <= 16.0 and consensus >= 50.0:
                if sc > best_p_sc:
                    best_p_sc, best_p = sc, c

        if best_s:
            single_picks.append((best_s_sc, r, hp, ap, best_s, agree, uncertainty, best_s_note))
        if best_p:
            parlay_pool.append((best_p_sc, r, hp, ap, best_p))

    single_picks.sort(key=lambda x: x[0], reverse=True)
    parlay_pool.sort(key=lambda x: x[0], reverse=True)

    placed = 0
    picked_single_ids = set()
    max_singles_cycle = int(strat.get("maxSinglesPerCycle", 3))
    xai_key = os.environ.get("XAI_API_KEY", "").strip()
    xai_model = os.environ.get("XAI_MODEL", "").strip() or "grok-4-fast"

    def _grok_risk_audit(match_label, sel_label, odds_val):
        if not xai_key:
            return None
        prompt = (
            f"你是專業足球風控師。請針對即將開賽的「{match_label}」（擬投注：{sel_label} @ {odds_val}），"
            "利用實時 X 及網頁資訊快速檢查有沒有最新重大傷停、主力停賽或大幅輪換。"
            '只輸出純 JSON：{"verdict":"SAFE"|"CAUTION"|"AVOID","note":"25字內廣東話摘要"}。'
        )
        payload = json.dumps({
            "model": xai_model,
            "input": [{"role": "user", "content": prompt}],
            "tools": [{"type": "web_search"}, {"type": "x_search"}],
            "temperature": 0.15,
        }).encode("utf-8")
        try:
            req = urllib.request.Request(
                "https://api.x.ai/v1/responses",
                data=payload,
                headers={"Authorization": f"Bearer {xai_key}", "Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=16) as resp:
                js = json.loads(resp.read().decode("utf-8"))
            txt = js.get("output_text") or ""
            if not txt and isinstance(js.get("output"), list):
                txt = "\n".join(
                    seg.get("text", "")
                    for item in js["output"]
                    for seg in (item.get("content") or [])
                    if isinstance(seg, dict)
                )
            a, b = txt.find("{"), txt.rfind("}")
            if a >= 0 and b > a:
                parsed = json.loads(txt[a:b + 1])
                v = str(parsed.get("verdict") or "SAFE").upper()
                if v in ("SAFE", "CAUTION", "AVOID"):
                    return {"verdict": v, "note": str(parsed.get("note") or "")[:60]}
        except Exception:
            return None
        return None

    # Track A: Place up to max_singles_cycle Single bets per cycle
    for idx_s, (sc, r, hp, ap, c, agree, unc, intel_note) in enumerate(single_picks[:max_singles_cycle]):
        if len(pending) + placed >= max_pending:
            break
        grok_audit = None
        if xai_key and idx_s < 2:
            m_lbl = f"{r.get('HomeTeam') or ''} ({hp.get('en') or ''}) vs {r.get('AwayTeam') or ''} ({ap.get('en') or ''})"
            grok_audit = _grok_risk_audit(m_lbl, c["sel"], c["odds"])
            if grok_audit and grok_audit["verdict"] == "AVOID":
                ledger["lessons"].insert(0, {
                    "at": ts[:16].replace("T", " "),
                    "type": "ADJUST",
                    "title": f"🛑 Grok 實時避雷 · 跳過 {r.get('HomeTeam')} vs {r.get('AwayTeam')}",
                    "detail": f"Grok 查得臨場高風險（{grok_audit['note']}），已自動取消落注 {c['sel']}。",
                })
                ledger["lessons"] = ledger["lessons"][:30]
                continue
        p = c["prob"] / 100.0
        b_od = c["odds"] - 1.0
        raw_k = max(0.0, (p * b_od - (1.0 - p)) / max(0.01, b_od))
        k_scale = float(strat.get("kellyScale", 1.0)) * (0.75 if (grok_audit and grok_audit["verdict"] == "CAUTION") else 1.0)
        k_pct = min(4.0, raw_k * 0.25 * 100.0 * k_scale * (1.0 - 0.35 * unc))
        min_req = HDC_MIN_TOTAL if c["marketType"] == "HDC" else 10
        raw_stake = max(min_req, round((equity * max(0.8, k_pct) / 100.0) / 10.0) * 10)
        rem_cap = daily_cap - today_stake
        if raw_stake > ledger["cash"] or raw_stake > rem_cap:
            if min_req <= ledger["cash"] and min_req <= rem_cap:
                raw_stake = min_req
            else:
                continue
        if grok_audit and grok_audit.get("note"):
            g_tag = f"⚡ Grok核查({grok_audit['verdict']}): {grok_audit['note']}"
            intel_note = f"{intel_note} · {g_tag}" if intel_note else g_tag

        fid_s = r.get("FrontEndID") or r.get("MatchID")
        bet = {
            "betId": f"EXP_{int(now_hkt.timestamp())}_S{idx_s + 1}",
            "betType": "SINGLE",
            "placedAt": ts[:16].replace("T", " "),
            "frontEndId": fid_s,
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
            "intelNote": intel_note,
            "reason": f"【單注重心·8模型 {agree}/8】勝率 {c['prob']}% · EV +{c['ev']}% · 抽水 {c['vig']}%" + (f" · {intel_note}" if intel_note else ""),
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
        picked_single_ids.add(fid_s)
        placed += 1

    # Track B: Anti-Overlap Smart Multi-Parlays (up to maxParlaysPerCycle per run)
    parlay_pool_clean = [x for x in parlay_pool if (x[1].get("FrontEndID") or x[1].get("MatchID")) not in picked_single_ids]
    max_parlays_cycle = int(strat.get("maxParlaysPerCycle", 2))
    used_parlay_fids = set()
    for idx_p in range(max_parlays_cycle):
        pending_parlays = sum(1 for b in ledger["bets"] if b.get("status") == "PENDING" and b.get("betType") == "PARLAY")
        if pending_parlays >= int(strat.get("maxPendingParlays", 4)) or (len(pending) + placed) >= max_pending:
            break
        sub_pool = [x for x in parlay_pool_clean if (x[1].get("FrontEndID") or x[1].get("MatchID")) not in used_parlay_fids]
        if len(sub_pool) < 2:
            break
        rem_cap = daily_cap - today_stake
        parlay_opt = eval_best_parlay(sub_pool, strat, equity, ledger["cash"], rem_cap)
        if not parlay_opt:
            break
        p_bet = {
            "betId": f"EXPP_{int(now_hkt.timestamp())}_{idx_p + 1}",
            "betType": "PARLAY",
            "placedAt": ts[:16].replace("T", " "),
            "formulaCode": parlay_opt["formulaCode"],
            "formulaLabel": parlay_opt["formulaLabel"],
            "formulaDesc": parlay_opt["formulaDesc"],
            "ks": parlay_opt["ks"],
            "totalLines": parlay_opt["totalLines"],
            "unitStake": parlay_opt["unitStake"],
            "stake": parlay_opt["stake"],
            "hasHdc": parlay_opt["hasHdc"],
            "potentialPayout": parlay_opt["potentialPayout"],
            "snowballEvPct": parlay_opt["snowballEvPct"],
            "hitAnyProbPct": parlay_opt["hitAnyProbPct"],
            "legs": parlay_opt["legs"],
            "reason": f"【多串滾雪球·{parlay_opt['formulaLabel']}】{len(parlay_opt['legs'])}場獨立+EV合體，滾雪球 EV +{parlay_opt['snowballEvPct']}% · 有派彩率 {parlay_opt['hitAnyProbPct']}%",
            "status": "PENDING",
            "resultCode": None,
            "resultLabel": f"過關進行中 (0/{len(parlay_opt['legs'])})",
            "payout": 0.0,
            "profit": 0.0,
            "settledBy": None,
            "settledAt": None,
            "reflection": None,
        }
        ledger["cash"] = round(ledger["cash"] - p_bet["stake"], 2)
        ledger["bets"].insert(0, p_bet)
        today_stake += p_bet["stake"]
        for l in parlay_opt["legs"]:
            used_parlay_fids.add(l["frontEndId"])
        placed += 1

    ledger["bets"] = ledger["bets"][:180]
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

    # Upgrade legacy ledgers cleanly to v4.0 active cadence defaults
    st_def = default_ledger(ts)["strategy"]
    strat = ledger.setdefault("strategy", {})
    if str(ledger.get("version") or "0") < "4.0":
        strat["minEv"] = min(float(strat.get("minEv", 2.5)), 1.8)
        strat["minProb"] = min(float(strat.get("minProb", 40.0)), 38.0)
        strat["maxOdds"] = max(float(strat.get("maxOdds", 3.6)), 3.8)
        strat["parlayMinEv"] = min(float(strat.get("parlayMinEv", 5.0)), 3.8)
        strat["parlayMinHitProb"] = min(float(strat.get("parlayMinHitProb", 25.0)), 22.0)
        strat["dailyCapPct"] = max(float(strat.get("dailyCapPct", 15.0)), 25.0)
        strat["maxPending"] = max(int(strat.get("maxPending", 6)), 12)
        strat["maxPendingParlays"] = max(int(strat.get("maxPendingParlays", 2)), 4)
        strat["maxSinglesPerCycle"] = 3
        strat["maxParlaysPerCycle"] = 2
    for k, v in st_def.items():
        strat.setdefault(k, v)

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

    intel_map = {}
    if INTEL_PATH.exists():
        try:
            intel_map = (json.loads(INTEL_PATH.read_text(encoding="utf-8")).get("byFrontEndId")) or {}
        except Exception:
            intel_map = {}

    team_db = {}
    weights = None
    if BUNDLE_PATH.exists():
        try:
            bnd = json.loads(BUNDLE_PATH.read_text(encoding="utf-8"))
            team_db = bnd.get("team_db") or {}
            weights = bnd.get("model_weights")
        except Exception:
            pass

    update_clv(ledger, csv_rows)
    settled_now = settle_pending(ledger, csv_rows, recent_results, ts)

    # v5.2 Grok Live Web/X Result Lookup for any remaining overdue unsettled bets (e.g. non-ESPN leagues!)
    grok_found = grok_lookup_overdue_results(ledger, now_hkt)
    if grok_found:
        existing_keys = {ev.get("key") for ev in recent_results if ev.get("key")}
        added_shared = False
        for gf in grok_found:
            if gf["key"] not in existing_keys:
                recent_results.insert(0, gf)
                existing_keys.add(gf["key"])
                added_shared = True
        if added_shared:
            try:
                RESULTS_PATH.write_text(json.dumps({
                    "updated_at_hkt": ts,
                    "count": len(recent_results[:500]),
                    "results": recent_results[:500],
                }, ensure_ascii=False), encoding="utf-8")
            except Exception:
                pass
        settled_grok = settle_pending(ledger, csv_rows, recent_results, ts)
        if settled_grok:
            settled_now.extend(settled_grok)

    reflect_and_evolve(ledger, settled_now, ts)
    placed_now = scan_and_bet(ledger, csv_rows, team_db, weights, now_hkt, ts, intel_map)

    ledger["version"] = "5.2"
    ledger["name"] = "波神自主投注專家 AI v5.2 (8大模型·Grok實時查賽果＆傷停)"
    ledger["updatedAt"] = ts
    LEDGER_PATH.write_text(json.dumps(ledger, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"AutoExpert v5.2 done: settled {len(settled_now)} (grok_scores={len(grok_found)}), placed {placed_now}, intel {len(intel_map)}, cash HK${ledger['cash']}")


if __name__ == "__main__":
    main()
