/* ============================================================================
   BoshenFly v2.3 — Integrated HKJC Live Odds Scraper Engine
   Direct HKJC GraphQL Client + History Tracker + CSV Exporter + GDrive Sync
   100% Compatible with Android WebView & Chrome Extension MV3 (zero external deps)
   ============================================================================ */
(function (global) {
  'use strict';

  const GRAPHQL_URL = 'https://info.cld.hkjc.com/graphql/base/';
  const BATCH_1 = ['HAD', 'HDC', 'HIL', 'HHA'];
  const BATCH_2 = ['FHA', 'CHL', 'HLH', 'HLA'];
  const BATCH_3 = ['FHL', 'FTS', 'OOE'];

  // Exact whitelisted HKJC GraphQL query (do not alter whitespace/fields)
  const MATCH_LIST_QUERY = `query matchList($startIndex: Int, $endIndex: Int,$startDate: String, $endDate: String, $matchIds: [String], $tournIds: [String], $fbOddsTypes: [FBOddsType]!, $fbOddsTypesM: [FBOddsType]!, $inplayOnly: Boolean, $featuredMatchesOnly: Boolean, $frontEndIds: [String], $earlySettlementOnly: Boolean, $showAllMatch: Boolean) {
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
  }`;

  const HISTORY_FILE = 'hkjc_scraper_history_v1.json';
  const CACHE_FILE = 'hkjc_scraper_latest_v1.json';

  let STATE = {
    lastPollTime: null,
    lastError: null,
    snapshotsSaved: 0,
    matches: [],
    prevPoolsByMatch: {},
    lastSignature: {},
  };

  let HISTORY_MAP = null;

  function E() { return global.HKJCEngine; }

  function loadHistoryMap() {
    if (HISTORY_MAP) return HISTORY_MAP;
    try {
      const raw = E() && E().readFile ? E().readFile(HISTORY_FILE) : '';
      HISTORY_MAP = raw ? JSON.parse(raw) : {};
    } catch (_) {
      HISTORY_MAP = {};
    }
    return HISTORY_MAP;
  }

  function persistHistoryMap() {
    try {
      const map = loadHistoryMap();
      // Keep at most 160 matches and 50 snapshots per match to stay compact
      const keys = Object.keys(map);
      if (keys.length > 160) {
        keys.sort((a, b) => {
          const la = map[a] && map[a].length ? map[a][map[a].length - 1].ts : '';
          const lb = map[b] && map[b].length ? map[b][map[b].length - 1].ts : '';
          return lb.localeCompare(la);
        });
        for (const k of keys.slice(160)) delete map[k];
      }
      if (E() && E().saveFile) E().saveFile(HISTORY_FILE, JSON.stringify(map));
    } catch (_) {}
  }

  function loadCachedState() {
    try {
      const raw = E() && E().readFile ? E().readFile(CACHE_FILE) : '';
      if (!raw) return STATE;
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.matches)) {
        STATE.matches = parsed.matches;
        STATE.lastPollTime = parsed.lastPollTime || null;
        STATE.snapshotsSaved = parsed.snapshotsSaved || 0;
        for (const m of STATE.matches) {
          if (m.id && m.pools) STATE.prevPoolsByMatch[m.id] = m.pools;
        }
      }
    } catch (_) {}
    return STATE;
  }

  function isoNowHkt() {
    const d = new Date();
    const hkt = new Date(d.getTime() + (8 * 60 + d.getTimezoneOffset()) * 60000);
    const p = (n) => String(n).padStart(2, '0');
    return `${hkt.getFullYear()}-${p(hkt.getMonth() + 1)}-${p(hkt.getDate())}T${p(hkt.getHours())}:${p(hkt.getMinutes())}:${p(hkt.getSeconds())}+08:00`;
  }

  function isLiveMatch(m) {
    if (!m) return false;
    const st = String(m.status || '').toUpperCase();
    if (st === 'PREEVENT') return false;
    if (['FIRSTHALF', 'HALFTIME', 'SECONDHALF', 'INPLAY', 'RUNNING', 'LIVE', 'EXTRA', 'PENALTY'].some((k) => st.includes(k))) return true;
    return !!(m.runningResult && m.runningResult.homeScore != null);
  }

  function liveStatusLabel(m) {
    const st = String((m && m.status) || '').toUpperCase();
    if (st === 'FIRSTHALF') return '上半場';
    if (st === 'HALFTIME') return '半場';
    if (st === 'SECONDHALF') return '下半場';
    if (st.includes('EXTRA')) return '加時';
    if (st.includes('PENALTY')) return '十二碼';
    if (st === 'PREEVENT') return '賽前';
    if (st === 'DEFINED' || st === 'COMPLETED' || st === 'FULLTIME' || st === 'FT') return '完場';
    return isLiveMatch(m) ? '即場中' : (st || '賽前');
  }

  async function postGraphql(oddsTypes) {
    const payload = {
      operationName: 'matchList',
      query: MATCH_LIST_QUERY,
      variables: {
        startDate: null,
        endDate: null,
        startIndex: null,
        endIndex: null,
        matchIds: null,
        tournIds: null,
        fbOddsTypes: oddsTypes,
        fbOddsTypesM: oddsTypes,
        inplayOnly: false,
        featuredMatchesOnly: false,
        frontEndIds: null,
        earlySettlementOnly: false,
        showAllMatch: true,
      },
    };
    const isAndroid = Boolean(global.AndroidBridge && global.AndroidBridge.httpRequestAsync);
    const headers = isAndroid
      ? {
          'Origin': 'https://bet.hkjc.com',
          'Referer': 'https://bet.hkjc.com/',
          'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/124.0.0.0 Mobile Safari/537.36',
          'Content-Type': 'application/json; charset=UTF-8',
          'Accept-Encoding': 'gzip',
        }
      : { 'Content-Type': 'application/json; charset=UTF-8' };

    const res = await E().nativeHttp('POST', GRAPHQL_URL, headers, JSON.stringify(payload));
    if (!res.ok) {
      throw new Error(res.status ? `馬會 API HTTP ${res.status}` : (res.error || '馬會連線失敗'));
    }
    const js = JSON.parse(res.body);
    if (js.errors && js.errors.length) {
      throw new Error('馬會 GraphQL: ' + (js.errors[0].message || '查詢錯誤'));
    }
    return (js.data && js.data.matches) ? js.data.matches : [];
  }

  function extractPoolsFromMatch(foPools) {
    const pools = {};
    for (const fp of (foPools || [])) {
      const ot = fp.oddsType;
      if (!ot) continue;
      const lines = fp.lines || [];
      if (!lines.length) continue;
      const mainLine = lines.find((l) => l.main === true || String(l.main) === 'true') || lines[0];
      const odds = {};
      for (const c of (mainLine.combinations || [])) {
        if (c.str && c.currentOdds != null && c.currentOdds !== '') {
          const v = parseFloat(c.currentOdds);
          if (!isNaN(v)) odds[c.str] = v;
        }
      }
      pools[ot] = {
        status: fp.status || '',
        inplay: Boolean(fp.inplay),
        condition: mainLine.condition || '',
        odds,
      };
    }
    return pools;
  }

  function buildSignature(pools, rr) {
    const parts = [];
    for (const k of ['HAD', 'FHA', 'HDC', 'HIL', 'CHL', 'HLH', 'HLA', 'HHA', 'FHL', 'FTS', 'OOE']) {
      const p = pools[k];
      if (!p || !p.odds) continue;
      const oStr = Object.keys(p.odds).sort().map((ok) => `${ok}=${p.odds[ok]}`).join(':');
      parts.push(`${k}:${p.condition || ''}:${oStr}`);
    }
    if (rr && rr.homeScore != null) parts.push(`S=${rr.homeScore}-${rr.awayScore}`);
    if (rr && rr.corner != null) parts.push(`C=${rr.homeCorner ?? ''}-${rr.awayCorner ?? ''}:${rr.corner}`);
    return parts.join('|');
  }

  function formatCornerStr(rr) {
    if (!rr || rr.corner == null) return '';
    if (rr.homeCorner != null && rr.awayCorner != null) {
      return `${rr.homeCorner}-${rr.awayCorner} (${rr.corner})`;
    }
    return String(rr.corner);
  }

  function formatScoreStr(rr) {
    if (!rr || rr.homeScore == null || rr.awayScore == null) return '';
    return `${rr.homeScore}-${rr.awayScore}`;
  }

  async function pollLiveOdds() {
    const ts = isoNowHkt();
    const [b1, b2, b3] = await Promise.all([
      postGraphql(BATCH_1),
      postGraphql(BATCH_2),
      postGraphql(BATCH_3).catch(() => []),
    ]);
    const byId = new Map();

    const ingestBatch = (arr) => {
      for (const raw of arr) {
        if (!raw || !raw.id) continue;
        const pools = extractPoolsFromMatch(raw.foPools);
        if (!byId.has(raw.id)) {
          byId.set(raw.id, {
            id: raw.id,
            frontEndId: raw.frontEndId || raw.id,
            kickOffTime: raw.kickOffTime || '',
            status: raw.status || 'PREEVENT',
            homeTeam: raw.homeTeam || {},
            awayTeam: raw.awayTeam || {},
            tournament: raw.tournament || {},
            runningResult: raw.runningResult || null,
            pools,
            updatedAt: ts,
          });
        } else {
          const cur = byId.get(raw.id);
          Object.assign(cur.pools, pools);
          if (!cur.runningResult && raw.runningResult) cur.runningResult = raw.runningResult;
        }
      }
    };
    ingestBatch(b1);
    ingestBatch(b2);
    ingestBatch(b3);

    const histMap = loadHistoryMap();
    const nextMatches = [];
    let savedCnt = 0;

    for (const m of byId.values()) {
      const prevPools = STATE.prevPoolsByMatch[m.id] || null;
      m.prevPools = prevPools;
      STATE.prevPoolsByMatch[m.id] = m.pools;

      const sig = buildSignature(m.pools, m.runningResult);
      if (sig && STATE.lastSignature[m.id] !== sig) {
        STATE.lastSignature[m.id] = sig;
        if (!histMap[m.id]) histMap[m.id] = [];
        histMap[m.id].push({
          ts,
          kickOffTime: m.kickOffTime,
          inplay: isLiveMatch(m),
          status: m.status,
          score: formatScoreStr(m.runningResult),
          corner: formatCornerStr(m.runningResult),
          pools: m.pools,
        });
        if (histMap[m.id].length > 50) histMap[m.id] = histMap[m.id].slice(-50);
        savedCnt++;
      }
      nextMatches.push(m);
    }

    // Sort: live first, then by kickOffTime ascending, then frontEndId
    nextMatches.sort((a, b) => {
      const la = isLiveMatch(a) ? 0 : 1;
      const lb = isLiveMatch(b) ? 0 : 1;
      if (la !== lb) return la - lb;
      const ka = String(a.kickOffTime || '');
      const kb = String(b.kickOffTime || '');
      if (ka !== kb) return ka.localeCompare(kb);
      return String(a.frontEndId || '').localeCompare(String(b.frontEndId || ''));
    });

    STATE.matches = nextMatches;
    STATE.lastPollTime = ts;
    STATE.lastError = null;
    STATE.snapshotsSaved += savedCnt;

    if (savedCnt > 0) persistHistoryMap();
    try {
      if (E() && E().saveFile) {
        E().saveFile(CACHE_FILE, JSON.stringify({
          lastPollTime: STATE.lastPollTime,
          snapshotsSaved: STATE.snapshotsSaved,
          matches: STATE.matches,
        }));
      }
    } catch (_) {}

    return {
      ok: true,
      matches: STATE.matches,
      lastPollTime: STATE.lastPollTime,
      savedCnt,
      liveCsv: buildLiveCsv(STATE.matches),
      historyCsv: buildCombinedHistoryCsv(STATE.matches),
    };
  }

  function csvEsc(v) {
    if (v == null) return '';
    const s = String(v);
    if (s.includes(',') || s.includes('"') || s.includes('\n')) {
      return '"' + s.replace(/"/g, '""') + '"';
    }
    return s;
  }

  function poolVal(pools, code, key) {
    const p = pools && pools[code];
    if (!p || !p.odds || p.odds[key] == null) return '';
    return String(p.odds[key]);
  }
  function poolCond(pools, code) {
    const p = pools && pools[code];
    return (p && p.condition) ? String(p.condition) : '';
  }

  function buildLiveCsv(matches, filterIds = null) {
    const header = 'FrontEndID,MatchID,Tournament,HomeTeam,AwayTeam,KickOffTime,Status,Score,Corner,HAD_H,HAD_D,HAD_A,FHA_H,FHA_D,FHA_A,HDC_Line,HDC_H,HDC_A,HIL_Line,HIL_High,HIL_Low,CHL_Line,CHL_High,CHL_Low,HLH_Line,HLH_High,HLH_Low,HLA_Line,HLA_High,HLA_Low,HHA_Line,HHA_H,HHA_D,HHA_A,FHL_Line,FHL_High,FHL_Low,FTS_H,FTS_A,FTS_N,OOE_O,OOE_E,UpdatedAt';
    const idSet = filterIds && filterIds.length ? new Set(filterIds) : null;
    const lines = [header];

    for (const m of (matches || STATE.matches || [])) {
      if (idSet && !idSet.has(m.id) && !idSet.has(m.frontEndId)) continue;
      const p = m.pools || {};
      const row = [
        m.frontEndId || m.id,
        m.id,
        (m.tournament && (m.tournament.name_ch || m.tournament.name_en)) || '',
        (m.homeTeam && (m.homeTeam.name_ch || m.homeTeam.name_en)) || '',
        (m.awayTeam && (m.awayTeam.name_ch || m.awayTeam.name_en)) || '',
        m.kickOffTime || '',
        m.status || 'PREEVENT',
        formatScoreStr(m.runningResult),
        formatCornerStr(m.runningResult),
        poolVal(p, 'HAD', 'H'), poolVal(p, 'HAD', 'D'), poolVal(p, 'HAD', 'A'),
        poolVal(p, 'FHA', 'H'), poolVal(p, 'FHA', 'D'), poolVal(p, 'FHA', 'A'),
        poolCond(p, 'HDC'), poolVal(p, 'HDC', 'H'), poolVal(p, 'HDC', 'A'),
        poolCond(p, 'HIL'), poolVal(p, 'HIL', 'H'), poolVal(p, 'HIL', 'L'),
        poolCond(p, 'CHL'), poolVal(p, 'CHL', 'H'), poolVal(p, 'CHL', 'L'),
        poolCond(p, 'HLH'), poolVal(p, 'HLH', 'H'), poolVal(p, 'HLH', 'L'),
        poolCond(p, 'HLA'), poolVal(p, 'HLA', 'H'), poolVal(p, 'HLA', 'L'),
        poolCond(p, 'HHA'), poolVal(p, 'HHA', 'H'), poolVal(p, 'HHA', 'D'), poolVal(p, 'HHA', 'A'),
        poolCond(p, 'FHL'), poolVal(p, 'FHL', 'H'), poolVal(p, 'FHL', 'L'),
        poolVal(p, 'FTS', 'H'), poolVal(p, 'FTS', 'A'), poolVal(p, 'FTS', 'N'),
        poolVal(p, 'OOE', 'O'), poolVal(p, 'OOE', 'E'),
        m.updatedAt || STATE.lastPollTime || '',
      ];
      lines.push(row.map(csvEsc).join(','));
    }
    return lines.join('\n');
  }

  function buildMatchHistoryCsv(matchId) {
    const header = 'Timestamp,MatchID,KickOffTime,Status,Score,Corner,HAD_H,HAD_D,HAD_A,FHA_H,FHA_D,FHA_A,HDC_Line,HDC_H,HDC_A,HIL_Line,HIL_High,HIL_Low,CHL_Line,CHL_High,CHL_Low,HLH_Line,HLH_High,HLH_Low,HLA_Line,HLA_High,HLA_Low,HHA_Line,HHA_H,HHA_D,HHA_A,FHL_Line,FHL_High,FHL_Low,FTS_H,FTS_A,FTS_N,OOE_O,OOE_E';
    const recs = getMatchHistory(matchId);
    const lines = [header];
    for (const r of recs) {
      const p = r.pools || {};
      const row = [
        r.ts || '', matchId, r.kickOffTime || '', r.inplay ? 'INPLAY' : 'PRE',
        r.score || '', r.corner || '',
        poolVal(p, 'HAD', 'H'), poolVal(p, 'HAD', 'D'), poolVal(p, 'HAD', 'A'),
        poolVal(p, 'FHA', 'H'), poolVal(p, 'FHA', 'D'), poolVal(p, 'FHA', 'A'),
        poolCond(p, 'HDC'), poolVal(p, 'HDC', 'H'), poolVal(p, 'HDC', 'A'),
        poolCond(p, 'HIL'), poolVal(p, 'HIL', 'H'), poolVal(p, 'HIL', 'L'),
        poolCond(p, 'CHL'), poolVal(p, 'CHL', 'H'), poolVal(p, 'CHL', 'L'),
        poolCond(p, 'HLH'), poolVal(p, 'HLH', 'H'), poolVal(p, 'HLH', 'L'),
        poolCond(p, 'HLA'), poolVal(p, 'HLA', 'H'), poolVal(p, 'HLA', 'L'),
        poolCond(p, 'HHA'), poolVal(p, 'HHA', 'H'), poolVal(p, 'HHA', 'D'), poolVal(p, 'HHA', 'A'),
        poolCond(p, 'FHL'), poolVal(p, 'FHL', 'H'), poolVal(p, 'FHL', 'L'),
        poolVal(p, 'FTS', 'H'), poolVal(p, 'FTS', 'A'), poolVal(p, 'FTS', 'N'),
        poolVal(p, 'OOE', 'O'), poolVal(p, 'OOE', 'E'),
      ];
      lines.push(row.map(csvEsc).join(','));
    }
    return lines.join('\n');
  }

  // Feed BoshenFly engine.js Steam Radar directly from scraper's accumulated PREEVENT snapshots
  function buildCombinedHistoryCsv(matches) {
    const header = 'FrontEndID,MatchID,Tournament,HomeTeam,AwayTeam,KickOffTime,Status,Score,Corner,HAD_H,HAD_D,HAD_A,FHA_H,FHA_D,FHA_A,HDC_Line,HDC_H,HDC_A,HIL_Line,HIL_High,HIL_Low,CHL_Line,CHL_High,CHL_Low,HLH_Line,HLH_High,HLH_Low,HLA_Line,HLA_High,HLA_Low,HHA_Line,HHA_H,HHA_D,HHA_A,FHL_Line,FHL_High,FHL_Low,FTS_H,FTS_A,FTS_N,OOE_O,OOE_E,UpdatedAt';
    const histMap = loadHistoryMap();
    const lines = [header];
    for (const m of (matches || STATE.matches || [])) {
      const recs = histMap[m.id] || [];
      for (const r of recs) {
        if (r.inplay) continue;
        const p = r.pools || {};
        const row = [
          m.frontEndId || m.id, m.id,
          (m.tournament && (m.tournament.name_ch || m.tournament.name_en)) || '',
          (m.homeTeam && (m.homeTeam.name_ch || m.homeTeam.name_en)) || '',
          (m.awayTeam && (m.awayTeam.name_ch || m.awayTeam.name_en)) || '',
          r.kickOffTime || m.kickOffTime || '',
          'PREEVENT', r.score || '', r.corner || '',
          poolVal(p, 'HAD', 'H'), poolVal(p, 'HAD', 'D'), poolVal(p, 'HAD', 'A'),
          poolVal(p, 'FHA', 'H'), poolVal(p, 'FHA', 'D'), poolVal(p, 'FHA', 'A'),
          poolCond(p, 'HDC'), poolVal(p, 'HDC', 'H'), poolVal(p, 'HDC', 'A'),
          poolCond(p, 'HIL'), poolVal(p, 'HIL', 'H'), poolVal(p, 'HIL', 'L'),
          poolCond(p, 'CHL'), poolVal(p, 'CHL', 'H'), poolVal(p, 'CHL', 'L'),
          poolCond(p, 'HLH'), poolVal(p, 'HLH', 'H'), poolVal(p, 'HLH', 'L'),
          poolCond(p, 'HLA'), poolVal(p, 'HLA', 'H'), poolVal(p, 'HLA', 'L'),
          poolCond(p, 'HHA'), poolVal(p, 'HHA', 'H'), poolVal(p, 'HHA', 'D'), poolVal(p, 'HHA', 'A'),
          poolCond(p, 'FHL'), poolVal(p, 'FHL', 'H'), poolVal(p, 'FHL', 'L'),
          poolVal(p, 'FTS', 'H'), poolVal(p, 'FTS', 'A'), poolVal(p, 'FTS', 'N'),
          poolVal(p, 'OOE', 'O'), poolVal(p, 'OOE', 'E'),
          r.ts || '',
        ];
        lines.push(row.map(csvEsc).join(','));
      }
    }
    return lines.length > 1 ? lines.join('\n') : '';
  }

  function getMatchHistory(matchId) {
    const map = loadHistoryMap();
    if (map[matchId] && map[matchId].length) return map[matchId];
    // Also check by frontEndId if caller passed frontEndId
    const m = (STATE.matches || []).find((x) => x.id === matchId || x.frontEndId === matchId);
    if (m && map[m.id] && map[m.id].length) return map[m.id];
    if (m && map[m.frontEndId] && map[m.frontEndId].length) return map[m.frontEndId];
    return [];
  }

  // Hydrate 8-pool scraper history directly from cloud data/odds_history.csv (fixes Web PWA charts!)
  function ingestHistoryCsv(csvText) {
    if (!csvText || !E() || !E().parseCsv) return 0;
    const rows = E().parseCsv(csvText, false);
    if (!rows.length) return 0;
    const map = loadHistoryMap();
    const num = (v) => { const n = parseFloat(v); return isFinite(n) && n > 1 ? n : null; };
    const mkPool = (cond, pairs) => {
      const odds = {};
      for (const [k, raw] of pairs) {
        const v = num(raw);
        if (v != null) odds[k] = v;
      }
      return Object.keys(odds).length ? { status: 'OPEN', inplay: false, condition: cond || '', odds } : null;
    };

    const grouped = {};
    for (const r of rows) {
      const mid = r.MatchID || r.FrontEndID;
      if (!mid) continue;
      const pools = {};
      const pHAD = mkPool('', [['H', r.HAD_H], ['D', r.HAD_D], ['A', r.HAD_A]]);
      const pFHA = mkPool('', [['H', r.FHA_H], ['D', r.FHA_D], ['A', r.FHA_A]]);
      const pHDC = mkPool(r.HDC_Line, [['H', r.HDC_H], ['A', r.HDC_A]]);
      const pHIL = mkPool(r.HIL_Line, [['H', r.HIL_High], ['L', r.HIL_Low]]);
      const pCHL = mkPool(r.CHL_Line, [['H', r.CHL_High], ['L', r.CHL_Low]]);
      const pHLH = mkPool(r.HLH_Line, [['H', r.HLH_High], ['L', r.HLH_Low]]);
      const pHLA = mkPool(r.HLA_Line, [['H', r.HLA_High], ['L', r.HLA_Low]]);
      const pHHA = mkPool(r.HHA_Line, [['H', r.HHA_H], ['D', r.HHA_D], ['A', r.HHA_A]]);
      const pFHL = mkPool(r.FHL_Line, [['H', r.FHL_High], ['L', r.FHL_Low]]);
      const pFTS = mkPool('', [['H', r.FTS_H], ['A', r.FTS_A], ['N', r.FTS_N]]);
      const pOOE = mkPool('', [['O', r.OOE_O], ['E', r.OOE_E]]);
      if (pHAD) pools.HAD = pHAD;
      if (pFHA) pools.FHA = pFHA;
      if (pHDC) pools.HDC = pHDC;
      if (pHIL) pools.HIL = pHIL;
      if (pCHL) pools.CHL = pCHL;
      if (pHLH) pools.HLH = pHLH;
      if (pHLA) pools.HLA = pHLA;
      if (pHHA) pools.HHA = pHHA;
      if (pFHL) pools.FHL = pFHL;
      if (pFTS) pools.FTS = pFTS;
      if (pOOE) pools.OOE = pOOE;
      if (!Object.keys(pools).length) continue;

      const ts = r.UpdatedAt || r.Timestamp || '';
      if (!grouped[mid]) grouped[mid] = [];
      grouped[mid].push({
        ts,
        kickOffTime: r.KickOffTime || '',
        inplay: String(r.Status || '').toUpperCase() !== 'PREEVENT',
        status: r.Status || 'PREEVENT',
        score: r.Score || '',
        corner: r.Corner || '',
        pools,
      });
    }

    let count = 0;
    for (const [mid, arr] of Object.entries(grouped)) {
      arr.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
      map[mid] = arr.slice(-50);
      count += map[mid].length;
    }
    HISTORY_MAP = map;
    return count;
  }

  async function postToAppsScript(url, secret, fileName, content) {
    if (!url) throw new Error('未設定 Google Apps Script 上傳網址');
    const res = await E().nativeHttp('POST', url, {
      'Content-Type': 'application/json; charset=UTF-8',
    }, JSON.stringify({
      secret: secret || 'lulu8888',
      fileName,
      content,
    }));
    if (!res.ok) throw new Error(res.status ? `HTTP ${res.status}` : (res.error || '上傳失敗'));
    try {
      const js = JSON.parse(res.body);
      if (js && js.ok === false) throw new Error(js.error || 'Apps Script 回傳錯誤');
    } catch (e) {
      if (e.message && e.message.includes('Apps Script')) throw e;
    }
    return true;
  }

  async function syncToGDrive(url, secret, selectedIds = []) {
    const u = (url || '').trim();
    if (!u) return { ok: false, message: '未設定 Google Apps Script 上傳網址' };
    if (!STATE.matches.length) return { ok: false, message: '尚未抓取任何賽事賠率，請先按「直連馬會抓賠」' };
    const sec = (secret || 'lulu8888').trim();
    try {
      const allCsv = buildLiveCsv(STATE.matches);
      await postToAppsScript(u, sec, 'live_odds_latest.csv', allCsv);
      let msg = `已同步 live_odds_latest.csv (${STATE.matches.length} 場)`;
      if (selectedIds && selectedIds.length) {
        const selCsv = buildLiveCsv(STATE.matches, selectedIds);
        await postToAppsScript(u, sec, 'selected_odds_latest.csv', selCsv);
        msg += ` + 已選 ${selectedIds.length} 場`;
      }
      const d = new Date();
      const tStr = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
      if (E() && E().setPref) E().setPref('scraper_gd_last_sync', tStr);
      return { ok: true, lastSync: tStr, message: msg };
    } catch (e) {
      return { ok: false, message: e.message || String(e) };
    }
  }

  // Zero-dependency offline SVG multi-line chart for all 11 pools (MV3 CSP safe)
  function renderPoolChartSvg(records, poolCode) {
    const seriesDef = {
      HAD: [['H', '主', '#10B981'], ['D', '和', '#F59E0B'], ['A', '客', '#F43F5E']],
      FHA: [['H', '半主', '#10B981'], ['D', '半和', '#F59E0B'], ['A', '半客', '#F43F5E']],
      HDC: [['H', '讓主', '#10B981'], ['A', '讓客', '#F43F5E']],
      HIL: [['H', '大', '#10B981'], ['L', '細', '#F43F5E']],
      CHL: [['H', '角大', '#10B981'], ['L', '角細', '#F43F5E']],
      HLH: [['H', '主大', '#10B981'], ['L', '主細', '#F43F5E']],
      HLA: [['H', '客大', '#10B981'], ['L', '客細', '#F43F5E']],
      HHA: [['H', '讓主', '#10B981'], ['D', '讓和', '#F59E0B'], ['A', '讓客', '#F43F5E']],
      FHL: [['H', '半大', '#10B981'], ['L', '半細', '#F43F5E']],
      FTS: [['H', '主先', '#10B981'], ['A', '客先', '#F43F5E'], ['N', '無球', '#F59E0B']],
      OOE: [['O', '單', '#10B981'], ['E', '雙', '#3B82F6']],
    }[poolCode] || [['H', '主', '#10B981'], ['A', '客', '#F43F5E']];

    const pts = (records || []).filter((r) => r.pools && r.pools[poolCode] && r.pools[poolCode].odds);
    if (pts.length < 2) {
      return '<div style="text-align:center;padding:28px 10px;font-size:12px;color:var(--muted);font-weight:700;">📡 目前只有 ' + pts.length + ' 筆快照，多按幾次「更新抓賠」或開啟定時抓賠後即會畫出完整走勢圖！</div>';
    }

    const vals = [];
    for (const r of pts) {
      for (const [k] of seriesDef) {
        const v = r.pools[poolCode].odds[k];
        if (v != null && !isNaN(v)) vals.push(Number(v));
      }
    }
    if (!vals.length) return '<div style="text-align:center;padding:20px;font-size:12px;color:var(--muted);">此玩法暫無賠率數據</div>';

    const minV = Math.min(...vals);
    const maxV = Math.max(...vals);
    const span = Math.max(0.15, maxV - minV);
    const yMin = Math.max(1.0, minV - span * 0.12);
    const yMax = maxV + span * 0.12;

    const W = 340, H = 155, padL = 34, padR = 12, padT = 14, padB = 24;
    const xAt = (i) => padL + (i / Math.max(1, pts.length - 1)) * (W - padL - padR);
    const yAt = (v) => padT + (1 - (v - yMin) / (yMax - yMin)) * (H - padT - padB);

    let grid = '';
    for (let i = 0; i <= 3; i++) {
      const v = yMin + (i / 3) * (yMax - yMin);
      const y = yAt(v).toFixed(1);
      grid += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="rgba(148,163,184,0.22)" stroke-width="1"/>`;
      grid += `<text x="${padL - 4}" y="${Number(y) + 3}" text-anchor="end" font-size="9" fill="#94A3B8" font-weight="700">${v.toFixed(2)}</text>`;
    }

    let paths = '';
    for (const [k, _lbl, color] of seriesDef) {
      const coords = [];
      pts.forEach((r, idx) => {
        const v = r.pools[poolCode].odds[k];
        if (v != null && !isNaN(v)) coords.push(`${xAt(idx).toFixed(1)},${yAt(Number(v)).toFixed(1)}`);
      });
      if (coords.length >= 2) {
        paths += `<polyline fill="none" stroke="${color}" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round" points="${coords.join(' ')}"/>`;
        const last = coords[coords.length - 1].split(',');
        paths += `<circle cx="${last[0]}" cy="${last[1]}" r="3.5" fill="${color}" stroke="#0F172A" stroke-width="1.4"/>`;
      }
    }

    const t0 = String(pts[0].ts || '').slice(11, 16);
    const t1 = String(pts[pts.length - 1].ts || '').slice(11, 16);
    const legend = seriesDef.map(([, lbl, c]) => `<span style="display:inline-flex;align-items:center;gap:4px;font-size:11px;font-weight:700;"><span style="width:10px;height:4px;border-radius:2px;background:${c};display:inline-block;"></span>${lbl}</span>`).join('');

    return `
      <div style="display:flex;justify-content:center;gap:12px;margin-bottom:6px;">${legend}</div>
      <svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;display:block;background:var(--surface,#0B1120);border:1px solid var(--border,#1E293B);border-radius:10px;">
        ${grid}
        ${paths}
        <text x="${padL}" y="${H - 6}" font-size="9" fill="#94A3B8" font-weight="700">${t0}</text>
        <text x="${W - padR}" y="${H - 6}" text-anchor="end" font-size="9" fill="#94A3B8" font-weight="700">${t1} (${pts.length}筆)</text>
      </svg>`;
  }

  function getState() {
    if (!STATE.matches.length) loadCachedState();
    return STATE;
  }

  global.HKJCScraper = {
    pollLiveOdds,
    getState,
    loadCachedState,
    getMatchHistory,
    ingestHistoryCsv,
    buildLiveCsv,
    buildMatchHistoryCsv,
    buildCombinedHistoryCsv,
    syncToGDrive,
    isLiveMatch,
    liveStatusLabel,
    renderPoolChartSvg,
  };
})(typeof window !== 'undefined' ? window : globalThis);
