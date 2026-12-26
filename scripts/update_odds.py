#!/usr/bin/env python3
"""
BoshenFly Web — Automated HKJC Live Odds & Steam History Updater
Runs on GitHub Actions every 30 minutes (or on-demand) to scrape live HKJC GraphQL odds
and publish static zero-CORS data files for GitHub Pages.
"""
import csv
import gzip
import io
import json
import os
import re
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
DATA_DIR.mkdir(parents=True, exist_ok=True)

HKT = timezone(timedelta(hours=8))
GRAPHQL_URL = "https://info.cld.hkjc.com/graphql/base/"
BATCH_1 = ["HAD", "HDC", "HIL", "HHA"]
BATCH_2 = ["FHA", "CHL", "HLH", "HLA"]
BATCH_3 = ["FHL", "FTS", "OOE"]

# Exact whitelisted HKJC GraphQL query (do not alter whitespace/fields)
MATCH_LIST_QUERY = """query matchList($startIndex: Int, $endIndex: Int,$startDate: String, $endDate: String, $matchIds: [String], $tournIds: [String], $fbOddsTypes: [FBOddsType]!, $fbOddsTypesM: [FBOddsType]!, $inplayOnly: Boolean, $featuredMatchesOnly: Boolean, $frontEndIds: [String], $earlySettlementOnly: Boolean, $showAllMatch: Boolean) {
    matches(startIndex: $startIndex,endIndex: $endIndex, startDate: $startDate, endDate: $endDate, matchIds: $matchIds, tournIds: $tournIds, fbOddsTypes: $fbOddsTypesM, inplayOnly: $inplayOnly, featuredMatchesOnly: $featuredMatchesOnly, frontEndIds: $frontEndIds, earlySettlementOnly: $earlySettlementOnly, showAllMatch: $showAllMatch) {
      id
      frontEndId
      matchDate
      kickOffTime
      status
      updateAt
      sequence
      esIndicatorEnabled
      homeTeam { id name_en name_ch }
      awayTeam { id name_en name_ch }
      tournament { id frontEndId nameProfileId isInteractiveServiceAvailable code name_en name_ch }
      isInteractiveServiceAvailable
      inplayDelay
      venue { code name_en name_ch }
      tvChannels { code name_en name_ch }
      liveEvents { id code }
      featureStartTime
      featureMatchSequence
      poolInfo { normalPools inplayPools sellingPools ntsInfo entInfo definedPools }
      runningResult { homeScore awayScore corner homeCorner awayCorner }
      runningResultExtra { homeScore awayScore corner homeCorner awayCorner }
      adminOperation { remark { typ } }
      foPools(fbOddsTypes: $fbOddsTypes) {
        id
        status
        oddsType
        instNo
        inplay
        name_ch
        name_en
        updateAt
        expectedSuspendDateTime
        lines {
          lineId
          status
          condition
          main
          combinations {
            combId
            str
            status
            offerEarlySettlement
            currentOdds
            selections { selId str name_ch name_en }
          }
        }
      }
    }
  }"""

CSV_HEADER = [
    "FrontEndID", "MatchID", "Tournament", "HomeTeam", "AwayTeam", "KickOffTime",
    "Status", "Score", "Corner",
    "HAD_H", "HAD_D", "HAD_A",
    "FHA_H", "FHA_D", "FHA_A",
    "HDC_Line", "HDC_H", "HDC_A",
    "HIL_Line", "HIL_High", "HIL_Low",
    "CHL_Line", "CHL_High", "CHL_Low",
    "HLH_Line", "HLH_High", "HLH_Low",
    "HLA_Line", "HLA_High", "HLA_Low",
    "HHA_Line", "HHA_H", "HHA_D", "HHA_A",
    "FHL_Line", "FHL_High", "FHL_Low",
    "FTS_H", "FTS_A", "FTS_N",
    "OOE_O", "OOE_E",
    "UpdatedAt",
]


def post_graphql(odds_types):
    payload = json.dumps({
        "operationName": "matchList",
        "query": MATCH_LIST_QUERY,
        "variables": {
            "startDate": None, "endDate": None, "startIndex": None, "endIndex": None,
            "matchIds": None, "tournIds": None,
            "fbOddsTypes": odds_types, "fbOddsTypesM": odds_types,
            "inplayOnly": False, "featuredMatchesOnly": False,
            "frontEndIds": None, "earlySettlementOnly": False, "showAllMatch": True,
        },
    }).encode("utf-8")
    req = urllib.request.Request(
        GRAPHQL_URL,
        data=payload,
        headers={
            "Origin": "https://bet.hkjc.com",
            "Referer": "https://bet.hkjc.com/",
            "User-Agent": "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/124.0.0.0 Mobile Safari/537.36",
            "Content-Type": "application/json; charset=UTF-8",
            "Accept-Encoding": "gzip",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=25) as r:
        raw = r.read()
        if raw[:2] == b"\x1f\x8b":
            raw = gzip.decompress(raw)
        js = json.loads(raw.decode("utf-8"))
        if js.get("errors"):
            raise RuntimeError(f"HKJC GraphQL error: {js['errors'][0].get('message')}")
        return (js.get("data") or {}).get("matches") or []


def extract_pools(fo_pools):
    pools = {}
    for fp in (fo_pools or []):
        ot = fp.get("oddsType")
        lines = fp.get("lines") or []
        if not ot or not lines:
            continue
        main_line = next((l for l in lines if l.get("main") is True or str(l.get("main")).lower() == "true"), lines[0])
        odds = {}
        for c in (main_line.get("combinations") or []):
            s = c.get("str")
            v = c.get("currentOdds")
            if s and v not in (None, ""):
                try:
                    odds[s] = float(v)
                except ValueError:
                    pass
        pools[ot] = {
            "status": fp.get("status") or "",
            "inplay": bool(fp.get("inplay")),
            "condition": main_line.get("condition") or "",
            "odds": odds,
        }
    return pools


def is_live(m):
    st = str(m.get("status") or "").upper()
    if st == "PREEVENT":
        return False
    if any(k in st for k in ("FIRSTHALF", "HALFTIME", "SECONDHALF", "INPLAY", "RUNNING", "LIVE", "EXTRA", "PENALTY")):
        return True
    rr = m.get("runningResult") or {}
    return rr.get("homeScore") is not None


def fmt_score(rr):
    if not rr or rr.get("homeScore") is None or rr.get("awayScore") is None:
        return ""
    return f"{rr['homeScore']}-{rr['awayScore']}"


def fmt_corner(rr):
    if not rr or rr.get("corner") is None:
        return ""
    if rr.get("homeCorner") is not None and rr.get("awayCorner") is not None:
        return f"{rr['homeCorner']}-{rr['awayCorner']} ({rr['corner']})"
    return str(rr["corner"])


def pv(pools, code, key):
    p = pools.get(code) or {}
    o = p.get("odds") or {}
    return "" if o.get(key) is None else str(o[key])


def pc(pools, code):
    p = pools.get(code) or {}
    return str(p.get("condition") or "")


def match_to_row(m, ts):
    p = m.get("pools") or {}
    rr = m.get("runningResult")
    return [
        m.get("frontEndId") or m.get("id") or "",
        m.get("id") or "",
        (m.get("tournament") or {}).get("name_ch") or (m.get("tournament") or {}).get("name_en") or "",
        (m.get("homeTeam") or {}).get("name_ch") or (m.get("homeTeam") or {}).get("name_en") or "",
        (m.get("awayTeam") or {}).get("name_ch") or (m.get("awayTeam") or {}).get("name_en") or "",
        m.get("kickOffTime") or "",
        m.get("status") or "PREEVENT",
        fmt_score(rr),
        fmt_corner(rr),
        pv(p, "HAD", "H"), pv(p, "HAD", "D"), pv(p, "HAD", "A"),
        pv(p, "FHA", "H"), pv(p, "FHA", "D"), pv(p, "FHA", "A"),
        pc(p, "HDC"), pv(p, "HDC", "H"), pv(p, "HDC", "A"),
        pc(p, "HIL"), pv(p, "HIL", "H"), pv(p, "HIL", "L"),
        pc(p, "CHL"), pv(p, "CHL", "H"), pv(p, "CHL", "L"),
        pc(p, "HLH"), pv(p, "HLH", "H"), pv(p, "HLH", "L"),
        pc(p, "HLA"), pv(p, "HLA", "H"), pv(p, "HLA", "L"),
        pc(p, "HHA"), pv(p, "HHA", "H"), pv(p, "HHA", "D"), pv(p, "HHA", "A"),
        pc(p, "FHL"), pv(p, "FHL", "H"), pv(p, "FHL", "L"),
        pv(p, "FTS", "H"), pv(p, "FTS", "A"), pv(p, "FTS", "N"),
        pv(p, "OOE", "O"), pv(p, "OOE", "E"),
        ts,
    ]


def main():
    now_hkt = datetime.now(HKT)
    ts = now_hkt.strftime("%Y-%m-%dT%H:%M:%S+08:00")
    print(f"[{ts}] Fetching live HKJC odds...")

    # Load previous snapshot so web scraper cards show up/down odds arrows & we can capture finished live scores
    prev_pools_by_id = {}
    prev_matches_by_id = {}
    snap_path = DATA_DIR / "scraper_snapshot.json"
    if snap_path.exists():
        try:
            old = json.loads(snap_path.read_text(encoding="utf-8"))
            for om in old.get("matches") or []:
                if om.get("id"):
                    prev_matches_by_id[om["id"]] = om
                    if om.get("pools"):
                        prev_pools_by_id[om["id"]] = om["pools"]
        except Exception:
            pass

    b1 = post_graphql(BATCH_1)
    b2 = post_graphql(BATCH_2)
    try:
        b3 = post_graphql(BATCH_3)
    except Exception as e:
        print(f"Batch 3 (FHL/FTS/OOE) skipped: {e}")
        b3 = []
    by_id = {}
    for batch in (b1, b2, b3):
        for raw in batch:
            mid = raw.get("id")
            if not mid:
                continue
            pools = extract_pools(raw.get("foPools"))
            if mid not in by_id:
                by_id[mid] = {
                    "id": mid,
                    "frontEndId": raw.get("frontEndId") or mid,
                    "kickOffTime": raw.get("kickOffTime") or "",
                    "status": raw.get("status") or "PREEVENT",
                    "homeTeam": raw.get("homeTeam") or {},
                    "awayTeam": raw.get("awayTeam") or {},
                    "tournament": raw.get("tournament") or {},
                    "runningResult": raw.get("runningResult"),
                    "pools": pools,
                    "prevPools": prev_pools_by_id.get(mid),
                    "updatedAt": ts,
                }
            else:
                by_id[mid]["pools"].update(pools)
                if not by_id[mid].get("runningResult") and raw.get("runningResult"):
                    by_id[mid]["runningResult"] = raw.get("runningResult")

    matches = list(by_id.values())
    matches.sort(key=lambda m: (0 if is_live(m) else 1, m.get("kickOffTime") or "", m.get("frontEndId") or ""))

    # 1. Write data/live_odds_latest.csv
    live_csv_path = DATA_DIR / "live_odds_latest.csv"
    with live_csv_path.open("w", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(CSV_HEADER)
        for m in matches:
            w.writerow(match_to_row(m, ts))

    # 2. Append PREEVENT rows to rolling 48h data/odds_history.csv (for Steam Radar: HAD + HDC + HIL)
    hist_path = DATA_DIR / "odds_history.csv"
    cutoff = (now_hkt - timedelta(hours=48)).strftime("%Y-%m-%dT%H:%M:%S")
    existing_rows = []
    last_sig_by_fb = {}
    def _row_sig(r):
        # Track HAD (9,10,11) + HDC (15,16,17) + HIL (18,19,20)
        return (r[9], r[10], r[11], r[15], r[16], r[17], r[18], r[19], r[20])

    if hist_path.exists():
        try:
            with hist_path.open("r", encoding="utf-8", newline="") as f:
                rdr = csv.reader(f)
                hdr = next(rdr, None)
                old_len = len(CSV_HEADER) - 8
                for row in rdr:
                    if len(row) == old_len:
                        row = row[:-1] + [""] * 8 + [row[-1]]
                    if len(row) >= len(CSV_HEADER):
                        row = row[:len(CSV_HEADER)]
                        row_ts = row[-1]
                        if row_ts >= cutoff:
                            existing_rows.append(row)
                            last_sig_by_fb[row[0]] = _row_sig(row)
        except Exception:
            existing_rows = []

    added_hist = 0
    for m in matches:
        if is_live(m) or str(m.get("status") or "").upper() != "PREEVENT":
            continue
        row = match_to_row(m, ts)
        if not (row[9] and row[10] and row[11]):
            continue
        sig = _row_sig(row)
        if last_sig_by_fb.get(row[0]) != sig:
            existing_rows.append(row)
            last_sig_by_fb[row[0]] = sig
            added_hist += 1

    # Cap history at last 8000 rows to keep web page lightning fast
    if len(existing_rows) > 8000:
        existing_rows = existing_rows[-8000:]

    with hist_path.open("w", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(CSV_HEADER)
        w.writerows(existing_rows)

    # 3. Write data/scraper_snapshot.json & data/meta.json
    live_cnt = sum(1 for m in matches if is_live(m))
    pre_cnt = len(matches) - live_cnt
    snap_path.write_text(json.dumps({
        "lastPollTime": ts,
        "totalMatches": len(matches),
        "liveCount": live_cnt,
        "preCount": pre_cnt,
        "matches": matches,
    }, ensure_ascii=False), encoding="utf-8")

    # 4. Refresh cloud recent completed results (last 48h across 47 ESPN leagues) + capture finished HKJC live scores + pre-match intel
    results_count, upcoming_espn = update_recent_results(now_hkt, ts, prev_matches_by_id, by_id)
    intel_count = update_match_intel(now_hkt, ts, matches, upcoming_espn)

    (DATA_DIR / "meta.json").write_text(json.dumps({
        "updated_at_hkt": ts,
        "updated_label": now_hkt.strftime("%m-%d %H:%M HKT"),
        "total_matches": len(matches),
        "live_count": live_cnt,
        "pre_count": pre_cnt,
        "history_rows": len(existing_rows),
        "history_added": added_hist,
        "recent_results": results_count,
        "intel_count": intel_count,
        "pools_count": 11,
        "espn_leagues": len(RESULT_LEAGUES),
    }, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"Done! {len(matches)} matches ({live_cnt} live, {pre_cnt} pre-match), +{added_hist} steam history rows, {results_count} recent results, {intel_count} match intel.")


RESULT_LEAGUES = [
    # Major European & UEFA
    "uefa.champions", "uefa.europa", "uefa.europa.conf", "fifa.worldq.uefa",
    "eng.1", "eng.2", "eng.3", "eng.4", "eng.fa", "eng.league_cup", "eng.trophy",
    "esp.1", "esp.2", "esp.copa_del_rey",
    "ger.1", "ger.2", "ger.dfb_pokal",
    "ita.1", "ita.2", "ita.coppa_italia",
    "fra.1", "fra.2", "fra.coupe_de_france",
    # Secondary European
    "ned.1", "por.1", "tur.1", "sco.1", "bel.1",
    "nor.1", "swe.1", "den.1", "aut.1", "sui.1",
    "gre.1", "cze.1", "rou.1",
    # Asia, Oceania & Americas
    "jpn.1", "chn.1", "aus.1", "ksa.1", "afc.champions",
    "usa.1", "mex.1", "bra.1", "arg.1",
    "conmebol.libertadores", "concacaf.champions",
]

_ESPN_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36",
    "Accept": "application/json",
}


def _fetch_json(url, timeout=8):
    req = urllib.request.Request(url, headers=_ESPN_HEADERS)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def _norm_en_team(s):
    t = str(s or "").lower()
    t = re.sub(r"\b(fc|cf|sc|ac|afc|fk|sk|bk|ik|if|sv|vfl|vfb|tsv|rb|rc|cd|ud|sd|ca|club|de|la|el|los|las|real|athletic|atletico|sporting|united|city|rovers|wanderers|albion|hotspur|town|county|calcio|as|ss|us|ogc|osc|aj|psg)\b", " ", t)
    t = re.sub(r"[^a-z0-9]+", "", t)
    return t


def _team_pair_match(h1, a1, h2, a2):
    nh1, na1, nh2, na2 = _norm_en_team(h1), _norm_en_team(a1), _norm_en_team(h2), _norm_en_team(a2)
    if not (nh1 and na1 and nh2 and na2):
        return False
    hm = (nh1 == nh2) or (len(nh1) >= 4 and nh1 in nh2) or (len(nh2) >= 4 and nh2 in nh1)
    am = (na1 == na2) or (len(na1) >= 4 and na1 in na2) or (len(na2) >= 4 and na2 in na1)
    return hm and am


def _american_to_dec(val):
    if val is None or val == "":
        return None
    try:
        s = str(val).strip().upper()
        if s in ("EVEN", "EV"):
            return 2.0
        n = float(s)
        if n == 0:
            return None
        if abs(n) < 50 and n > 1.0:
            # Already decimal
            return round(n, 3)
        if n > 0:
            return round(1.0 + n / 100.0, 3)
        return round(1.0 + 100.0 / abs(n), 3)
    except Exception:
        return None


def _fetch_espn_scoreboard(slug, ymd):
    url = f"https://site.api.espn.com/apis/site/v2/sports/soccer/{slug}/scoreboard?dates={ymd}"
    try:
        return slug, ymd, _fetch_json(url, timeout=7)
    except Exception:
        return slug, ymd, None


def update_recent_results(now_hkt, ts, prev_matches_by_id=None, cur_by_id=None):
    res_path = DATA_DIR / "recent_results.json"
    by_key = {}
    cutoff_date = (now_hkt - timedelta(days=3)).strftime("%Y%m%d")
    if res_path.exists():
        try:
            old = json.loads(res_path.read_text(encoding="utf-8"))
            for item in old.get("results") or []:
                if str(item.get("ymd") or "") >= cutoff_date and item.get("key"):
                    by_key[item["key"]] = item
        except Exception:
            pass

    # Capture any HKJC live match (SECONDHALF/FULLTIME/COMPLETED) that just finished and dropped off active list
    if prev_matches_by_id and cur_by_id is not None:
        today_ymd = now_hkt.strftime("%Y%m%d")
        for mid, om in prev_matches_by_id.items():
            if mid in cur_by_id:
                continue
            st_up = str(om.get("status") or "").upper()
            rr = om.get("runningResult") or {}
            if rr.get("homeScore") is None or rr.get("awayScore") is None:
                continue
            if any(k in st_up for k in ("SECONDHALF", "FULLTIME", "COMPLETED", "DEFINED", "EXTRA", "PENALTY")):
                fid = om.get("frontEndId") or mid
                h_en = (om.get("homeTeam") or {}).get("name_en") or (om.get("homeTeam") or {}).get("name_ch") or ""
                a_en = (om.get("awayTeam") or {}).get("name_en") or (om.get("awayTeam") or {}).get("name_ch") or ""
                key = f"hkjc|{fid}"
                by_key[key] = {
                    "key": key,
                    "frontEndId": fid,
                    "slug": "hkjc",
                    "ymd": today_ymd,
                    "home": h_en,
                    "away": a_en,
                    "hg": int(rr["homeScore"]),
                    "ag": int(rr["awayScore"]),
                    "htH": None,
                    "htA": None,
                    "hc": rr.get("homeCorner"),
                    "ac": rr.get("awayCorner"),
                }

    dates = [
        (now_hkt - timedelta(days=1)).strftime("%Y%m%d"),
        now_hkt.strftime("%Y%m%d"),
        (now_hkt + timedelta(days=1)).strftime("%Y%m%d"),
    ]
    upcoming_espn = []
    seen_ev_ids = set()

    tasks = [(slug, ymd) for slug in RESULT_LEAGUES for ymd in dates]
    with ThreadPoolExecutor(max_workers=14) as ex:
        futs = [ex.submit(_fetch_espn_scoreboard, s, y) for (s, y) in tasks]
        for fut in as_completed(futs):
            slug, ymd, js = fut.result()
            if not js:
                continue
            for ev in (js.get("events") or []):
                comp = (ev.get("competitions") or [None])[0]
                if not comp:
                    continue
                comps = comp.get("competitors") or []
                hc = next((c for c in comps if c.get("homeAway") == "home"), None)
                ac = next((c for c in comps if c.get("homeAway") == "away"), None)
                if not hc or not ac:
                    continue
                h_name = (hc.get("team") or {}).get("displayName") or (hc.get("team") or {}).get("shortDisplayName") or ""
                a_name = (ac.get("team") or {}).get("displayName") or (ac.get("team") or {}).get("shortDisplayName") or ""
                st_type = (comp.get("status") or {}).get("type") or {}
                if st_type.get("completed"):
                    try:
                        hg = int(hc.get("score"))
                        ag = int(ac.get("score"))
                    except (TypeError, ValueError):
                        continue
                    ht_h = ht_a = None
                    try:
                        hls = hc.get("linescores") or []
                        als = ac.get("linescores") or []
                        if hls and als:
                            ht_h = int(float(hls[0].get("value")))
                            ht_a = int(float(als[0].get("value")))
                    except Exception:
                        ht_h = ht_a = None
                    key = f"{slug}|{ymd}|{h_name}|{a_name}"
                    by_key[key] = {
                        "key": key,
                        "slug": slug,
                        "ymd": ymd,
                        "home": h_name,
                        "away": a_name,
                        "hg": hg,
                        "ag": ag,
                        "htH": ht_h,
                        "htA": ht_a,
                    }
                else:
                    ev_id = str(ev.get("id") or "")
                    if ev_id and ev_id not in seen_ev_ids and str(st_type.get("state") or "") == "pre":
                        seen_ev_ids.add(ev_id)
                        upcoming_espn.append({
                            "eventId": ev_id,
                            "slug": slug,
                            "ymd": ymd,
                            "home": h_name,
                            "away": a_name,
                        })

    items = sorted(by_key.values(), key=lambda x: (x.get("ymd") or "", x.get("slug") or ""), reverse=True)[:500]
    res_path.write_text(json.dumps({
        "updated_at_hkt": ts,
        "count": len(items),
        "results": items,
    }, ensure_ascii=False), encoding="utf-8")
    return len(items), upcoming_espn


RISK_KW = [
    "injured", "injury", "ruled out", "sidelined", "doubt", "doubtful", "suspended",
    "suspension", "red card", "ban", "miss", "hamstring", "knee", "ankle", "surgery", "blow"
]


def _parse_last_five(l5_list, home_en, away_en):
    if not isinstance(l5_list, list) or len(l5_list) < 2:
        return None
    out = {}
    for entry in l5_list[:2]:
        t_name = ((entry.get("team") or {}).get("displayName")) or ""
        evs = entry.get("events") or []
        seq = []
        gf_tot = ga_tot = o25 = btts = cnt = 0
        for e in evs[:5]:
            res = str(e.get("gameResult") or "").upper()
            if res in ("W", "D", "L"):
                seq.append(res)
            sc = str(e.get("score") or "")
            m_sc = re.match(r"^\s*(\d+)\s*[-:]\s*(\d+)", sc)
            if m_sc:
                s1, s2 = int(m_sc.group(1)), int(m_sc.group(2))
                # Determine team goals vs opponent goals using atVs or result
                at_vs = str(e.get("atVs") or "")
                # ESPN score is usually home-away; infer gf/ga safely using W/L if needed
                if res == "W":
                    gf, ga = max(s1, s2), min(s1, s2)
                elif res == "L":
                    gf, ga = min(s1, s2), max(s1, s2)
                else:
                    gf, ga = s1, s2
                gf_tot += gf
                ga_tot += ga
                if gf + ga >= 3:
                    o25 += 1
                if gf > 0 and ga > 0:
                    btts += 1
                cnt += 1
        rec = {
            "team": t_name,
            "str": "".join(seq),
            "n": cnt,
            "avgGf": round(gf_tot / cnt, 2) if cnt else None,
            "avgGa": round(ga_tot / cnt, 2) if cnt else None,
            "o25Rate": round(o25 / cnt, 2) if cnt else None,
            "bttsRate": round(btts / cnt, 2) if cnt else None,
        }
        nh, na, nt = _norm_en_team(home_en), _norm_en_team(away_en), _norm_en_team(t_name)
        if "home" not in out and (nt == nh or (len(nh) >= 4 and nh in nt) or (len(nt) >= 4 and nt in nh)):
            out["home"] = rec
        elif "away" not in out and (nt == na or (len(na) >= 4 and na in nt) or (len(nt) >= 4 and nt in na)):
            out["away"] = rec
        elif "home" not in out:
            out["home"] = rec
        else:
            out["away"] = rec
    if not out.get("home") or not out.get("away"):
        return None
    h, a = out["home"], out["away"]
    o25_avg = None
    if h.get("o25Rate") is not None and a.get("o25Rate") is not None:
        o25_avg = round((h["o25Rate"] + a["o25Rate"]) / 2.0, 2)
    return {
        "homeStr": h["str"],
        "awayStr": a["str"],
        "homeAvgGf": h["avgGf"],
        "homeAvgGa": h["avgGa"],
        "awayAvgGf": a["avgGf"],
        "awayAvgGa": a["avgGa"],
        "over25Rate": o25_avg,
    }


def _parse_intl_odds(odds_list):
    if not isinstance(odds_list, list) or not odds_list:
        return None
    chosen = None
    for o in odds_list:
        prov = str((o.get("provider") or {}).get("name") or "")
        if "draftkings" in prov.lower() or "bet365" in prov.lower() or "pinnacle" in prov.lower():
            chosen = o
            break
    if not chosen:
        chosen = odds_list[0]
    prov_name = str((chosen.get("provider") or {}).get("name") or "International")
    h_dec = _american_to_dec((chosen.get("homeTeamOdds") or {}).get("moneyLine"))
    a_dec = _american_to_dec((chosen.get("awayTeamOdds") or {}).get("moneyLine"))
    d_dec = _american_to_dec((chosen.get("drawOdds") or {}).get("moneyLine"))
    ou_line = chosen.get("overUnder")
    over_dec = _american_to_dec(chosen.get("overOdds"))
    under_dec = _american_to_dec(chosen.get("underOdds"))
    res = {"provider": prov_name}
    if h_dec and d_dec and a_dec and h_dec > 1 and d_dec > 1 and a_dec > 1:
        ih, id_, ia = 1.0 / h_dec, 1.0 / d_dec, 1.0 / a_dec
        tot = ih + id_ + ia
        res.update({
            "h": h_dec, "d": d_dec, "a": a_dec,
            "pH": round(ih / tot, 4),
            "pD": round(id_ / tot, 4),
            "pA": round(ia / tot, 4),
            "overround": round((tot - 1.0) * 100.0, 2),
        })
    if ou_line is not None and over_dec and under_dec and over_dec > 1 and under_dec > 1:
        io_, iu_ = 1.0 / over_dec, 1.0 / under_dec
        tot_ou = io_ + iu_
        res.update({
            "ouLine": float(ou_line),
            "overDec": over_dec,
            "underDec": under_dec,
            "pOver": round(io_ / tot_ou, 4),
            "pUnder": round(iu_ / tot_ou, 4),
        })
    return res if ("h" in res or "ouLine" in res) else None


def _fetch_one_intel(pair):
    m, ev = pair
    fid = m.get("frontEndId") or m.get("id")
    h_en = (m.get("homeTeam") or {}).get("name_en") or ""
    a_en = (m.get("awayTeam") or {}).get("name_en") or ""
    url = f"https://site.api.espn.com/apis/site/v2/sports/soccer/{ev['slug']}/summary?event={ev['eventId']}"
    try:
        js = _fetch_json(url, timeout=6)
    except Exception:
        return None
    l5 = _parse_last_five(js.get("lastFiveGames"), h_en, a_en)
    intl = _parse_intl_odds(js.get("odds"))
    injuries = []
    for team_inj in (js.get("injuries") or []):
        t_lbl = ((team_inj.get("team") or {}).get("displayName")) or ""
        for item in (team_inj.get("injuries") or [])[:3]:
            ath = ((item.get("athlete") or {}).get("displayName")) or ""
            st = item.get("status") or item.get("shortComment") or ""
            if ath:
                injuries.append(f"{t_lbl}: {ath} ({st})" if st else f"{t_lbl}: {ath}")
    news = []
    risk_flags = []
    for art in ((js.get("news") or {}).get("articles") or [])[:3]:
        hl = str(art.get("headline") or "").strip()
        if hl:
            news.append(hl)
            hl_l = hl.lower()
            for kw in RISK_KW:
                if kw in hl_l and kw not in risk_flags:
                    risk_flags.append(kw)
    if injuries and "injury_list" not in risk_flags:
        risk_flags.append("injury_list")
    if not (l5 or intl or injuries or news):
        return None
    return {
        "frontEndId": fid,
        "eventId": ev["eventId"],
        "slug": ev["slug"],
        "homeEn": h_en,
        "awayEn": a_en,
        "lastFive": l5,
        "intlOdds": intl,
        "injuries": injuries[:6],
        "news": news[:2],
        "riskFlags": risk_flags[:4],
    }


def update_match_intel(now_hkt, ts, matches, upcoming_espn):
    intel_path = DATA_DIR / "match_intel.json"
    pre_matches = [m for m in matches if not is_live(m) and str(m.get("status") or "").upper() == "PREEVENT"]
    matched_pairs = []
    for m in pre_matches:
        h_en = (m.get("homeTeam") or {}).get("name_en") or ""
        a_en = (m.get("awayTeam") or {}).get("name_en") or ""
        if not (h_en and a_en):
            continue
        for ev in upcoming_espn:
            if _team_pair_match(h_en, a_en, ev["home"], ev["away"]):
                matched_pairs.append((m, ev))
                break
        if len(matched_pairs) >= 35:
            break

    by_fid = {}
    if matched_pairs:
        with ThreadPoolExecutor(max_workers=10) as ex:
            futs = [ex.submit(_fetch_one_intel, p) for p in matched_pairs]
            for fut in as_completed(futs):
                rec = fut.result()
                if rec and rec.get("frontEndId"):
                    by_fid[rec["frontEndId"]] = rec

    intel_path.write_text(json.dumps({
        "updated_at_hkt": ts,
        "count": len(by_fid),
        "byFrontEndId": by_fid,
    }, ensure_ascii=False), encoding="utf-8")
    return len(by_fid)


if __name__ == "__main__":
    main()
