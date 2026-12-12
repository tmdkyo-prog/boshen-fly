#!/usr/bin/env python3
"""
BoshenFly Web — Daily Team Elo & Form/xG Database Updater
Runs daily via GitHub Actions to refresh team form, goals-for/against per game,
and calibrated Elo ratings in model_bundle.json using public ESPN football standings.
"""
import json
import urllib.request
from datetime import datetime, timezone, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BUNDLE_PATH = ROOT / "model_bundle.json"
HKT = timezone(timedelta(hours=8))

LEAGUES = [
    ("eng.1", 1720), ("esp.1", 1700), ("ger.1", 1680), ("ita.1", 1685),
    ("fra.1", 1630), ("eng.2", 1540), ("ned.1", 1560), ("por.1", 1570),
    ("tur.1", 1530), ("jpn.1", 1480), ("uefa.champions", 1740),
]


def fetch_json(url):
    req = urllib.request.Request(url, headers={
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        "Accept": "application/json",
    })
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.loads(r.read().decode("utf-8"))


def main():
    if not BUNDLE_PATH.exists():
        print("model_bundle.json not found, skipping.")
        return
    bundle = json.loads(BUNDLE_PATH.read_text(encoding="utf-8"))
    team_db = bundle.get("team_db") or {}

    # Build English lowercase -> existing Chinese keys map
    en_to_keys = {}
    for k, v in team_db.items():
        en = str(v.get("en") or "").strip().lower()
        if en:
            en_to_keys.setdefault(en, []).append(k)

    updated = 0
    for slug, base_elo in LEAGUES:
        try:
            url = f"https://site.api.espn.com/apis/v2/sports/soccer/{slug}/standings"
            js = fetch_json(url)
            entries = []
            for ch in (js.get("children") or []):
                entries.extend(((ch.get("standings") or {}).get("entries")) or [])
            if not entries:
                entries = ((js.get("standings") or {}).get("entries")) or []

            for e in entries:
                t = e.get("team") or {}
                names = [
                    str(t.get("displayName") or "").lower(),
                    str(t.get("shortDisplayName") or "").lower(),
                    str(t.get("name") or "").lower(),
                ]
                stats = {s.get("name"): s.get("value") for s in (e.get("stats") or []) if s.get("name")}
                gp = float(stats.get("gamesPlayed") or 0)
                if gp < 3:
                    continue
                gf = float(stats.get("pointsFor") or 0)
                ga = float(stats.get("pointsAgainst") or 0)
                pts = float(stats.get("points") or 0)
                ppg = pts / gp
                gf_pg = round(gf / gp, 2)
                ga_pg = round(ga / gp, 2)
                gd_pg = (gf - ga) / gp
                new_elo = int(round(base_elo + (ppg - 1.38) * 145 + gd_pg * 55))

                matched_keys = set()
                for n in names:
                    if not n:
                        continue
                    for en_key, zh_keys in en_to_keys.items():
                        if en_key == n or (len(en_key) >= 4 and (en_key in n or n in en_key)):
                            matched_keys.update(zh_keys)

                for zk in matched_keys:
                    rec = team_db[zk]
                    # Smooth 50/50 blend with existing rating to avoid sudden jumps
                    old_elo = float(rec.get("elo") or base_elo)
                    rec["elo"] = int(round(0.45 * old_elo + 0.55 * new_elo))
                    rec["xg5"] = round(0.4 * float(rec.get("xg5") or gf_pg) + 0.6 * gf_pg, 2)
                    rec["xga5"] = round(0.4 * float(rec.get("xga5") or ga_pg) + 0.6 * ga_pg, 2)
                    rec["form5"] = round(ppg, 2)
                    rec["src"] = f"ESPN-Auto ({slug})"
                    updated += 1
        except Exception as ex:
            print(f"Warn: league {slug} skipped ({ex})")

    bundle["updated_at_hkt"] = datetime.now(HKT).strftime("%Y-%m-%d %H:%M HKT")
    bundle["team_db"] = team_db
    BUNDLE_PATH.write_text(json.dumps(bundle, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"Daily team_db refresh complete: updated {updated} team entries.")


if __name__ == "__main__":
    main()
