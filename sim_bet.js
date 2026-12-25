/* HKJC Simulated Betting & Multi-Parlay (All-Up) Auto-Settlement Engine
 * Rules:
 *  - Single HAD / HIL: min HK$10 ($10 multiples)
 *  - Single HDC (讓球盤): min HK$200 ($10 multiples)
 *  - Parlay / Multi-All-Up (2~8關, e.g. 2x1, 2x3, 3x1, 3x3, 3x4, 3x7, 4x1, 4x4, 4x5, 4x6, 4x11, 4x15...):
 *      * $10 unit multiples; if any leg is HDC, total stake must be >= HK$200
 *      * Exact HKJC quarter-line Asian Handicap factor propagation:
 *        WIN -> odds | HALF_WIN -> 1 + (odds - 1)/2 | PUSH -> 1.0 | HALF_LOSS -> 0.5 | LOSS -> 0
 *  - Auto-settlement from HKJC CSV Score + ESPN Live Scoreboard + Manual score input
 */
window.HKJCSimBet = (function () {
  const E = window.HKJCEngine;
  const STATE_FILE = 'sim_bet_state_v1.json';
  const HDC_MIN_TOTAL = 200;

  const LEAGUE_TO_ESPN = {
    '歐洲聯賽冠軍盃': 'uefa.champions',
    '歐霸盃': 'uefa.europa',
    '歐洲協會聯賽': 'uefa.europa.conf',
    '英格蘭超級聯賽': 'eng.1',
    '英格蘭冠軍聯賽': 'eng.2',
    '英格蘭甲組聯賽': 'eng.3',
    '英格蘭乙組聯賽': 'eng.4',
    '英格蘭聯賽錦標': 'eng.trophy',
    '英格蘭足總盃': 'eng.fa',
    '英格蘭聯賽盃': 'eng.league_cup',
    '西班牙甲組聯賽': 'esp.1',
    '西班牙乙組聯賽': 'esp.2',
    '女子西班牙甲組聯賽': 'esp.w.1',
    '德國甲組聯賽': 'ger.1',
    '德國乙組聯賽': 'ger.2',
    '意大利甲組聯賽': 'ita.1',
    '意大利乙組聯賽': 'ita.2',
    '法國甲組聯賽': 'fra.1',
    '法國乙組聯賽': 'fra.2',
    '荷蘭甲組聯賽': 'ned.1',
    '荷蘭乙組聯賽': 'ned.2',
    '葡萄牙超級聯賽': 'por.1',
    '土耳其超級聯賽': 'tur.1',
    '亞冠精英盃': 'afc.champions',
    '日本職業聯賽': 'jpn.1',
    '日本天皇盃': 'jpn.1',
    '澳洲職業聯賽': 'aus.1',
    '埃及超級聯賽': 'egy.1',
    '蘇格蘭超級聯賽': 'sco.1',
    '挪威超級聯賽': 'nor.1',
    '瑞典超級聯賽': 'swe.1',
    '丹麥超級聯賽': 'den.1',
    '比利時甲組聯賽': 'bel.1',
    '奧地利甲組聯賽': 'aut.1',
    '瑞士超級聯賽': 'sui.1',
    '沙特職業聯賽': 'ksa.1',
    '美國職業聯賽': 'usa.1',
    '南韓職業聯賽': 'kor.1',
  };

  // Standard HKJC All-Up Formulas (code -> combination sizes k[])
  const PARLAY_FORMULAS = {
    2: [
      { code: '2x1', label: '2串1', ks: [2], desc: '1注 (2關全過)' },
      { code: '2x3', label: '2串3', ks: [1, 2], desc: '3注 (2單+1雙)' },
    ],
    3: [
      { code: '3x1', label: '3串1', ks: [3], desc: '1注 (3關全過)' },
      { code: '3x3', label: '3串3', ks: [2], desc: '3注 (3條2串1)' },
      { code: '3x4', label: '3串4', ks: [2, 3], desc: '4注 (3雙+1三)' },
      { code: '3x7', label: '3串7', ks: [1, 2, 3], desc: '7注 (全餐)' },
    ],
    4: [
      { code: '4x1', label: '4串1', ks: [4], desc: '1注 (4關全過)' },
      { code: '4x4', label: '4串4', ks: [3], desc: '4注 (4條3串1)' },
      { code: '4x5', label: '4串5', ks: [3, 4], desc: '5注 (4三+1四)' },
      { code: '4x6', label: '4串6', ks: [2], desc: '6注 (6條2串1)' },
      { code: '4x11', label: '4串11', ks: [2, 3, 4], desc: '11注 (6雙+4三+1四)' },
      { code: '4x15', label: '4串15', ks: [1, 2, 3, 4], desc: '15注 (全餐)' },
    ],
    5: [
      { code: '5x1', label: '5串1', ks: [5], desc: '1注 (5關全過)' },
      { code: '5x5', label: '5串5', ks: [4], desc: '5注 (5條4串1)' },
      { code: '5x6', label: '5串6', ks: [4, 5], desc: '6注 (5四+1五)' },
      { code: '5x10', label: '5串10', ks: [2], desc: '10注 (10條2串1)' },
      { code: '5x16', label: '5串16', ks: [3, 4, 5], desc: '16注 (三+四+五)' },
      { code: '5x26', label: '5串26', ks: [2, 3, 4, 5], desc: '26注 (二至五串)' },
      { code: '5x31', label: '5串31', ks: [1, 2, 3, 4, 5], desc: '31注 (全餐)' },
    ],
    6: [
      { code: '6x1', label: '6串1', ks: [6], desc: '1注 (6關全過)' },
      { code: '6x6', label: '6串6', ks: [5], desc: '6注 (6條5串1)' },
      { code: '6x7', label: '6串7', ks: [5, 6], desc: '7注 (6五+1六)' },
      { code: '6x15', label: '6串15', ks: [2], desc: '15注 (15條2串1)' },
      { code: '6x22', label: '6串22', ks: [4, 5, 6], desc: '22注 (四+五+六)' },
      { code: '6x57', label: '6串57', ks: [2, 3, 4, 5, 6], desc: '57注 (二至六串)' },
    ],
    7: [
      { code: '7x1', label: '7串1', ks: [7], desc: '1注 (7關全過)' },
      { code: '7x7', label: '7串7', ks: [6], desc: '7注 (7條6串1)' },
      { code: '7x8', label: '7串8', ks: [6, 7], desc: '8注 (7六+1七)' },
      { code: '7x29', label: '7串29', ks: [5, 6, 7], desc: '29注 (五+六+七)' },
    ],
    8: [
      { code: '8x1', label: '8串1', ks: [8], desc: '1注 (8關全過)' },
      { code: '8x8', label: '8串8', ks: [7], desc: '8注 (8條7串1)' },
      { code: '8x9', label: '8串9', ks: [7, 8], desc: '9注 (8七+1八)' },
      { code: '8x37', label: '8串37', ks: [6, 7, 8], desc: '37注 (六+七+八)' },
    ],
  };

  function nCr(n, r) {
    if (r < 0 || r > n) return 0;
    if (r === 0 || r === n) return 1;
    let res = 1;
    for (let i = 1; i <= Math.min(r, n - r); i++) res = (res * (n - i + 1)) / i;
    return Math.round(res);
  }

  function getParlayFormulas(numLegs) {
    const raw = PARLAY_FORMULAS[numLegs] || [];
    return raw.map((f) => {
      const lines = f.ks.reduce((s, k) => s + nCr(numLegs, k), 0);
      return { ...f, lines };
    });
  }

  function combinations(arr, k) {
    const out = [];
    function rec(start, cur) {
      if (cur.length === k) { out.push(cur.slice()); return; }
      for (let i = start; i <= arr.length - (k - cur.length); i++) {
        cur.push(arr[i]);
        rec(i + 1, cur);
        cur.pop();
      }
    }
    rec(0, []);
    return out;
  }

  function calcParlayPotentialPayout(legs, ks, unitStake) {
    let total = 0;
    for (const k of ks) {
      const combos = combinations(legs, k);
      for (const grp of combos) {
        const mult = grp.reduce((m, l) => m * Number(l.odds || 1), 1);
        total += unitStake * mult;
      }
    }
    return +total.toFixed(1);
  }

  function minSingleStake(marketType) {
    return marketType === 'HDC' ? HDC_MIN_TOTAL : 10;
  }

  function minParlayUnitStake(legs, totalLines) {
    const hasHdc = legs.some((l) => l.marketType === 'HDC');
    if (!hasHdc) return 10;
    const raw = Math.ceil(HDC_MIN_TOTAL / Math.max(1, totalLines) / 10) * 10;
    return Math.max(10, raw);
  }

  function defaultState() {
    return {
      initialBankroll: 10000,
      cash: 10000,
      bets: [],
      lastAutoSettleAt: null,
    };
  }

  function loadState() {
    try {
      const raw = E.readFile(STATE_FILE);
      if (raw) {
        const s = JSON.parse(raw);
        if (s && typeof s.cash === 'number' && Array.isArray(s.bets)) return s;
      }
    } catch (_) {}
    return defaultState();
  }

  function saveState(state) {
    E.saveFile(STATE_FILE, JSON.stringify(state));
  }

  function suggestedStake(state, kellyPct, marketType) {
    const minReq = minSingleStake(marketType);
    const base = Math.max(state.cash, state.initialBankroll);
    const pct = Math.max(0.5, Math.min(5.0, Number(kellyPct || 1.0)));
    const raw = (base * pct) / 100;
    const snapped = Math.max(minReq, Math.round(raw / 10) * 10);
    const maxAffordable = Math.floor(state.cash / 10) * 10;
    if (maxAffordable < minReq) return minReq;
    return Math.min(snapped, maxAffordable);
  }

  function setCustomBankroll(newBankroll, resetHistory) {
    const val = Math.max(200, Math.round(Number(newBankroll || 10000) / 10) * 10);
    const st = loadState();
    if (resetHistory) {
      const fresh = { initialBankroll: val, cash: val, bets: [], lastAutoSettleAt: null };
      saveState(fresh);
      return fresh;
    }
    const diff = val - st.initialBankroll;
    st.initialBankroll = val;
    st.cash = Math.max(0, +(st.cash + diff).toFixed(2));
    saveState(st);
    return st;
  }

  function nowTs() {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  }

  function shortTs() {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  }

  // Place a single simulated HKJC bet (HAD/HIL min $10; HDC min $200; $10 multiples)
  function placeBet(match, cand, stakeAmount) {
    const st = loadState();
    const stake = Math.floor(Number(stakeAmount || 0));
    const minReq = minSingleStake(cand.marketType);
    if (!isFinite(stake) || stake < minReq) {
      throw new Error(cand.marketType === 'HDC'
        ? `馬會讓球盤（HDC）總投注額起步 HK$${HDC_MIN_TOTAL}`
        : '馬會每注最低投注額為 HK$10');
    }
    if (stake % 10 !== 0) throw new Error('馬會投注額必須為 HK$10 的倍數');
    if (stake > st.cash + 1e-6) throw new Error(`可用餘額不足（現有 HK$${st.cash.toFixed(0)}）`);

    const bet = {
      betId: 'SIM_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
      betType: 'SINGLE',
      placedAt: nowTs(),
      frontEndId: match.id,
      tournament: match.tournament,
      kickoff: match.kickoff,
      home: match.home,
      away: match.away,
      homeEn: (match.hp && match.hp.en) || match.home,
      awayEn: (match.ap && match.ap.en) || match.away,
      market: cand.market,
      marketType: cand.marketType,
      side: cand.side,
      line: Number(cand.line || 0),
      sel: cand.sel,
      odds: Number(cand.odds),
      placedOdds: Number(cand.odds),
      closingOdds: null,
      clvPct: null,
      tier: match.tier || 'B',
      ev: Number(cand.ev || 0),
      kelly: Number(cand.kelly || 0),
      stake,
      status: 'PENDING',
      resultCode: null,
      resultLabel: '待開賽 / 未完場',
      scoreStr: null,
      payout: 0,
      profit: 0,
      settledBy: null,
      settledAt: null,
      note: '',
    };

    st.cash = +(st.cash - stake).toFixed(2);
    st.bets.unshift(bet);
    saveState(st);
    return { state: st, bet };
  }

  // Place a manual custom bet (for logging external real HKJC bets or custom tickets)
  function placeManualBet(opts) {
    const st = loadState();
    const home = String(opts.home || '').trim();
    const away = String(opts.away || '').trim();
    const marketType = String(opts.marketType || 'HAD').toUpperCase();
    const side = String(opts.side || 'H').toUpperCase();
    const line = Number(opts.line || 0);
    const odds = Number(opts.odds || 0);
    const stake = Math.floor(Number(opts.stake || 0));
    if (!home || !away) throw new Error('請輸入主隊及客隊名稱');
    if (!isFinite(odds) || odds <= 1.01) throw new Error('請輸入有效賠率 (> 1.01)');
    const minReq = minSingleStake(marketType);
    if (!isFinite(stake) || stake < minReq) throw new Error(marketType === 'HDC' ? `讓球盤起步 HK$${HDC_MIN_TOTAL}` : '最低投注額 HK$10');
    if (stake % 10 !== 0) throw new Error('投注額必須為 HK$10 的倍數');
    if (stake > st.cash + 1e-6) throw new Error(`可用餘額不足（現有 HK$${st.cash.toFixed(0)}）`);

    const mNames = { HAD: '主客和', HDC: '讓球盤', HIL: '入球大細', FHA: '半場', CHL: '角球', HHA: '讓球主客和', HLH: '主隊入球', HLA: '客隊入球' };
    const sel = String(opts.sel || '').trim() || `${mNames[marketType] || marketType} ${side}${line ? ' ' + line : ''}`;
    const bet = {
      betId: 'MAN_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
      betType: 'SINGLE',
      placedAt: nowTs(),
      frontEndId: String(opts.frontEndId || 'MANUAL').trim() || 'MANUAL',
      tournament: String(opts.tournament || '自訂實戰記帳').trim() || '自訂實戰記帳',
      kickoff: String(opts.kickoff || nowTs()).trim(),
      home, away, homeEn: home, awayEn: away,
      market: mNames[marketType] || marketType,
      marketType, side, line, sel,
      odds: +odds.toFixed(2),
      placedOdds: +odds.toFixed(2),
      closingOdds: null, clvPct: null,
      tier: 'M', ev: 0, kelly: 0,
      stake,
      status: 'PENDING',
      resultCode: null,
      resultLabel: '待結算',
      scoreStr: null,
      payout: 0, profit: 0,
      settledBy: null, settledAt: null,
      note: String(opts.note || '').trim(),
    };
    st.cash = +(st.cash - stake).toFixed(2);
    st.bets.unshift(bet);
    saveState(st);
    return { state: st, bet };
  }

  function updateBetNote(betId, noteText) {
    const st = loadState();
    const b = st.bets.find((x) => x.betId === betId);
    if (!b) return st;
    b.note = String(noteText || '').trim();
    saveState(st);
    return st;
  }

  function exportLedgerCsv(state) {
    const st = state || loadState();
    const esc = (v) => {
      const s = String(v == null ? '' : v);
      return (s.includes(',') || s.includes('"') || s.includes('\n')) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const header = 'BetID,Type,PlacedAt,FrontEndID,Tournament,Match,Selection,Odds,Stake,Status,Score,Result,Payout,Profit,CLV_Pct,EV_Pct,Note';
    const lines = [header];
    for (const b of st.bets) {
      const matchStr = b.betType === 'PARLAY'
        ? (b.legs || []).map((l) => `${l.home}vs${l.away}`).join(' + ')
        : `${b.home} vs ${b.away}`;
      const selStr = b.betType === 'PARLAY'
        ? `${b.formulaLabel} (${b.totalLines}注): ` + (b.legs || []).map((l) => `${l.sel}@${l.odds}`).join(' | ')
        : b.sel;
      lines.push([
        b.betId, b.betType || 'SINGLE', b.placedAt || '', b.frontEndId || b.formulaCode || '',
        b.tournament || '', matchStr, selStr, b.betType === 'PARLAY' ? '' : b.odds,
        b.stake, b.status, b.scoreStr || '', b.resultLabel || '', b.payout || 0, b.profit || 0,
        b.clvPct != null ? b.clvPct : '', b.ev != null ? b.ev : '', b.note || '',
      ].map(esc).join(','));
    }
    return lines.join('\n');
  }

  // Place a Multi-Parlay (All-Up) HKJC bet
  function placeParlayBet(basketLegs, formulaCode, unitStakeAmount) {
    const st = loadState();
    if (!Array.isArray(basketLegs) || basketLegs.length < 2 || basketLegs.length > 8) {
      throw new Error('多串過關需選擇 2 至 8 場不同賽事');
    }
    const formulas = getParlayFormulas(basketLegs.length);
    const formula = formulas.find((f) => f.code === formulaCode) || formulas[0];
    if (!formula) throw new Error('無效的過關組合');

    const unitStake = Math.floor(Number(unitStakeAmount || 0));
    if (!isFinite(unitStake) || unitStake < 10) throw new Error('每注金額最低 HK$10');
    if (unitStake % 10 !== 0) throw new Error('每注金額必須為 HK$10 的倍數');

    const totalLines = formula.lines;
    const totalStake = unitStake * totalLines;
    const hasHdc = basketLegs.some((l) => l.marketType === 'HDC');
    if (hasHdc && totalStake < HDC_MIN_TOTAL) {
      const reqUnit = minParlayUnitStake(basketLegs, totalLines);
      throw new Error(`含讓球盤（HDC）總投注額起步 HK$${HDC_MIN_TOTAL}（此組合每注最少 $${reqUnit}）`);
    }
    if (totalStake > st.cash + 1e-6) {
      throw new Error(`可用餘額不足（需 HK$${totalStake}，現有 HK$${st.cash.toFixed(0)}）`);
    }

    const legs = basketLegs.map((l) => ({
      frontEndId: l.frontEndId,
      tournament: l.tournament,
      kickoff: l.kickoff,
      home: l.home,
      away: l.away,
      homeEn: l.homeEn || l.home,
      awayEn: l.awayEn || l.away,
      market: l.market,
      marketType: l.marketType,
      side: l.side,
      line: Number(l.line || 0),
      sel: l.sel,
      odds: Number(l.odds),
      placedOdds: Number(l.odds),
      closingOdds: null,
      clvPct: null,
      ev: Number(l.ev || 0),
      status: 'PENDING',
      scoreStr: null,
      factor: null,
      resultCode: null,
      resultLabel: '待完場',
      settledBy: null,
    }));

    const potentialPayout = calcParlayPotentialPayout(legs, formula.ks, unitStake);
    const bet = {
      betId: 'PAR_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
      betType: 'PARLAY',
      placedAt: nowTs(),
      formulaCode: formula.code,
      formulaLabel: formula.label,
      formulaDesc: formula.desc,
      ks: formula.ks,
      totalLines,
      unitStake,
      stake: totalStake,
      hasHdc,
      potentialPayout,
      legs,
      status: 'PENDING',
      resultCode: null,
      resultLabel: `過關進行中 (0/${legs.length})`,
      payout: 0,
      profit: 0,
      settledBy: null,
      settledAt: null,
    };

    st.cash = +(st.cash - totalStake).toFixed(2);
    st.bets.unshift(bet);
    saveState(st);
    return { state: st, bet };
  }

  function cancelPendingBet(betId) {
    const st = loadState();
    const idx = st.bets.findIndex((b) => b.betId === betId && b.status === 'PENDING');
    if (idx < 0) return st;
    const bet = st.bets[idx];
    st.cash = +(st.cash + bet.stake).toFixed(2);
    st.bets.splice(idx, 1);
    saveState(st);
    return st;
  }

  /**
   * Exact HKJC Leg Evaluation (HAD / HDC / HIL / FHA / CHL):
   * Returns { factor, code, label } where payout = stake * factor
   */
  function evaluateLegResult(leg, hg, ag) {
    const odds = Number(leg.odds);
    let factor = 0;
    let code = 'LOSS';
    let label = '全輸';

    if (leg.marketType === 'HAD' || leg.marketType === 'FHA') {
      const won = (leg.side === 'H' && hg > ag) || (leg.side === 'D' && hg === ag) || (leg.side === 'A' && ag > hg);
      if (won) { factor = odds; code = 'WIN'; label = '全贏'; }
    } else if (leg.marketType === 'HHA') {
      const diff = (hg + Number(leg.line || 0)) - ag;
      const won = (leg.side === 'H' && diff > 1e-5) || (leg.side === 'D' && Math.abs(diff) <= 1e-5) || (leg.side === 'A' && diff < -1e-5);
      if (won) { factor = odds; code = 'WIN'; label = '全贏'; }
    } else if (leg.marketType === 'HIL' || leg.marketType === 'CHL' || leg.marketType === 'HLH' || leg.marketType === 'HLA') {
      const tot = leg.marketType === 'HLH' ? hg : (leg.marketType === 'HLA' ? ag : (hg + ag));
      const line = Number(leg.line);
      if (Math.abs(tot - line) < 1e-5) {
        factor = 1.0; code = 'PUSH'; label = '走盤退本';
      } else if ((leg.side === 'OVER' && tot > line) || (leg.side === 'UNDER' && tot < line)) {
        factor = odds; code = 'WIN'; label = '全贏';
      }
    } else if (leg.marketType === 'HDC') {
      const line = Number(leg.line);
      const frac = Math.abs(line * 4) % 2;
      const subLines = Math.abs(frac - 1) < 1e-3 ? [line - 0.25, line + 0.25] : [line];
      const w = 1 / subLines.length;
      let fSum = 0;
      for (const sl of subLines) {
        const diff = (hg - ag) + sl;
        if (Math.abs(diff) < 1e-5) fSum += w * 1.0;
        else if ((leg.side === 'H' && diff > 0) || (leg.side === 'A' && diff < 0)) fSum += w * odds;
      }
      factor = fSum;
      if (Math.abs(factor - odds) < 1e-4) { code = 'WIN'; label = '全贏'; }
      else if (factor > 1.0001) { code = 'HALF_WIN'; label = '贏半'; }
      else if (Math.abs(factor - 1.0) < 1e-4) { code = 'PUSH'; label = '走盤'; }
      else if (factor > 0.0001) { code = 'HALF_LOSS'; label = '輸半'; }
      else { code = 'LOSS'; label = '全輸'; }
    }
    return { factor: +factor.toFixed(6), code, label };
  }

  function calculateHkjcPayout(bet, hg, ag) {
    const stake = Number(bet.stake);
    const res = evaluateLegResult(bet, hg, ag);
    const payout = +(stake * res.factor).toFixed(2);
    const profit = +(payout - stake).toFixed(2);
    return { payout, profit, code: res.code, label: res.label };
  }

  function applyScoreToSingleBet(st, bet, hg, ag, sourceLabel) {
    if (bet.status !== 'PENDING') return false;
    const res = calculateHkjcPayout(bet, hg, ag);
    bet.status = 'SETTLED';
    bet.scoreStr = `${hg}-${ag}`;
    bet.payout = res.payout;
    bet.profit = res.profit;
    bet.resultCode = res.code;
    bet.resultLabel = res.label;
    bet.settledBy = sourceLabel;
    bet.settledAt = shortTs();
    st.cash = +(st.cash + res.payout).toFixed(2);
    return true;
  }

  function evaluateParlaySettlement(st, bet, sourceLabel) {
    if (bet.status !== 'PENDING' || bet.betType !== 'PARLAY') return false;
    const doneLegs = bet.legs.filter((l) => l.status === 'SETTLED').length;
    bet.resultLabel = `過關進行中 (${doneLegs}/${bet.legs.length})`;

    // Check if ALL legs are settled OR every combination line is already dead (has a LOSS leg)
    let allCombosDead = true;
    let totalPayout = 0;
    let winningLines = 0;
    for (const k of bet.ks) {
      const combos = combinations(bet.legs, k);
      for (const grp of combos) {
        const hasLoss = grp.some((l) => l.status === 'SETTLED' && l.factor === 0);
        if (!hasLoss) allCombosDead = false;
        if (grp.every((l) => l.status === 'SETTLED')) {
          const linePay = bet.unitStake * grp.reduce((m, l) => m * Number(l.factor || 0), 1);
          totalPayout += linePay;
          if (linePay > 0.01) winningLines++;
        }
      }
    }

    if (doneLegs < bet.legs.length && !allCombosDead) return false;

    totalPayout = +totalPayout.toFixed(2);
    const profit = +(totalPayout - bet.stake).toFixed(2);
    bet.status = 'SETTLED';
    bet.payout = totalPayout;
    bet.profit = profit;
    if (profit > 0.05) { bet.resultCode = 'WIN'; bet.resultLabel = `過關中派 (${winningLines}/${bet.totalLines}條)`; }
    else if (Math.abs(profit) <= 0.05) { bet.resultCode = 'PUSH'; bet.resultLabel = '打和退本'; }
    else if (totalPayout > 0.05) { bet.resultCode = 'HALF_LOSS'; bet.resultLabel = `部分過關 (${winningLines}/${bet.totalLines}條)`; }
    else { bet.resultCode = 'LOSS'; bet.resultLabel = '過關未能命中'; }
    bet.settledBy = sourceLabel;
    bet.settledAt = shortTs();
    st.cash = +(st.cash + totalPayout).toFixed(2);
    return true;
  }

  function settleBetManual(betId, hg, ag, legIdx = null) {
    const st = loadState();
    const bet = st.bets.find((b) => b.betId === betId && b.status === 'PENDING');
    if (!bet) throw new Error('找不到未結算注單');
    const h = parseInt(hg, 10), a = parseInt(ag, 10);
    if (!isFinite(h) || !isFinite(a) || h < 0 || a < 0) throw new Error('請輸入有效 90 分鐘比數');

    if (bet.betType === 'PARLAY') {
      const leg = bet.legs[legIdx];
      if (!leg) throw new Error('找不到指定關口');
      const res = evaluateLegResult(leg, h, a);
      leg.status = 'SETTLED';
      leg.scoreStr = `${h}-${a}`;
      leg.factor = res.factor;
      leg.resultCode = res.code;
      leg.resultLabel = res.label;
      leg.settledBy = '手動輸入';
      const settledWhole = evaluateParlaySettlement(st, bet, '手動輸入賽果');
      saveState(st);
      return { state: st, bet, leg, settledWhole };
    }

    applyScoreToSingleBet(st, bet, h, a, '手動輸入賽果');
    saveState(st);
    return { state: st, bet, settledWhole: true };
  }

  function parseScoreStr(scoreStr) {
    if (!scoreStr) return null;
    const m = String(scoreStr).trim().match(/^(\d+)\s*[-:]\s*(\d+)$/);
    if (!m) return null;
    return [parseInt(m[1], 10), parseInt(m[2], 10)];
  }

  const ZH_ALIASES = {
    '曼聯': ['manchester united'], '曼城': ['manchester city'], '熱刺': ['tottenham hotspur', 'tottenham'],
    '水晶宮': ['crystal palace'], '阿仙奴': ['arsenal'], '車路士': ['chelsea'], '利物浦': ['liverpool'],
    '紐卡素': ['newcastle united'], '韋斯咸': ['west ham united'], '狼隊': ['wolverhampton'],
    '白禮頓': ['brighton'], '諾定咸森林': ['nottingham forest'], '阿士東維拉': ['aston villa'],
    '維京': ['viking'], '咸卡': ['hamarkameratene', 'hamkam'], '波杜基林特': ['bodoglimt'],
    '薩普斯堡': ['sarpsborg'], '洛辛堡': ['rosenborg'], '莫迪': ['molde'], '白蘭恩': ['brann'],
  };

  function normName(s) {
    return String(s || '')
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/\butd\b/g, 'united')
      .replace(/\bst\b/g, 'saint')
      .replace(/\b(fc|fk|bk|sc|cf|ac|sk|ik|afc|if|sv|08|04|05)\b/g, ' ')
      .replace(/[^a-z0-9]/g, '');
  }

  function teamMatch(espnName, targetEn, targetZh) {
    const ne = normName(espnName);
    if (!ne) return false;
    const cands = [];
    if (targetEn) cands.push(normName(targetEn));
    if (targetZh && ZH_ALIASES[targetZh]) ZH_ALIASES[targetZh].forEach((a) => cands.push(normName(a)));
    for (const nc of cands) {
      if (!nc) continue;
      if (ne === nc) return true;
      if (ne.length >= 4 && nc.length >= 4 && (ne.includes(nc) || nc.includes(ne))) return true;
    }
    return false;
  }

  function collectPendingMatchItems(st) {
    const items = [];
    for (const bet of st.bets) {
      if (bet.status !== 'PENDING') continue;
      if (bet.betType === 'PARLAY') {
        bet.legs.forEach((leg) => {
          if (leg.status === 'PENDING') items.push({ bet, leg });
        });
      } else {
        items.push({ bet, leg: null });
      }
    }
    return items;
  }

  /**
   * Auto-settle pending single & parlay bets using:
   * 1. Completed match scores inside latest HKJC CSV
   * 2. Live ESPN Scoreboard API
   */
  async function autoSettlePendingBets(csvRows, recentResults = []) {
    const st = loadState();
    const pendingItems = collectPendingMatchItems(st);
    if (!pendingItems.length) return { state: st, settledCount: 0, settledBets: [] };

    const settledBetIds = new Set();

    // Step 1: HKJC CSV final scores & corners
    const parseCornerStr = (s) => {
      if (!s) return null;
      const m = String(s).match(/(\d+)\s*[-:]\s*(\d+)/);
      return m ? [parseInt(m[1], 10), parseInt(m[2], 10)] : null;
    };
    if (Array.isArray(csvRows) && csvRows.length) {
      const byId = {}, byTeams = {};
      for (const r of csvRows) {
        const sc = parseScoreStr(r.Score);
        const cr = parseCornerStr(r.Corner);
        const statusUp = String(r.Status || '').toUpperCase();
        const isLiveOrPre = statusUp.includes('PRE') || statusUp.includes('FIRST') || statusUp.includes('SECOND') || statusUp.includes('HALF') || statusUp.includes('INPLAY') || statusUp.includes('LIVE');
        if (sc && !isLiveOrPre) {
          const rec = { sc, cr };
          if (r.FrontEndID) byId[r.FrontEndID] = rec;
          if (r.HomeTeam && r.AwayTeam) byTeams[r.HomeTeam + '|' + r.AwayTeam] = rec;
        }
      }
      for (const { bet, leg } of pendingItems) {
        if (bet.status !== 'PENDING') continue;
        const target = leg || bet;
        if (leg && leg.status !== 'PENDING') continue;
        if (target.marketType === 'FHA') continue; // Half-time requires HT score
        const rec = byId[target.frontEndId] || byTeams[target.home + '|' + target.away];
        if (!rec) continue;
        const vals = target.marketType === 'CHL' ? rec.cr : rec.sc;
        if (!vals) continue;
        const lblSuffix = target.marketType === 'CHL' ? '角球' : '';
        if (leg) {
          const res = evaluateLegResult(leg, vals[0], vals[1]);
          leg.status = 'SETTLED'; leg.scoreStr = `${vals[0]}-${vals[1]}${lblSuffix}`;
          leg.factor = res.factor; leg.resultCode = res.code; leg.resultLabel = res.label; leg.settledBy = '馬會 CSV';
          if (evaluateParlaySettlement(st, bet, '馬會 CSV 自動結算')) settledBetIds.add(bet.betId);
        } else {
          applyScoreToSingleBet(st, bet, vals[0], vals[1], '馬會 CSV 自動結算');
          if (lblSuffix) bet.scoreStr += lblSuffix;
          settledBetIds.add(bet.betId);
        }
      }
    }

    // Step 1.5: Cloud recent_results.json (fast zero-CORS settlement, includes HKJC frontEndId & half-time FHA!)
    if (Array.isArray(recentResults) && recentResults.length) {
      const cloudItems = collectPendingMatchItems(st);
      for (const { bet, leg } of cloudItems) {
        if (bet.status !== 'PENDING') continue;
        const target = leg || bet;
        if (leg && leg.status !== 'PENDING') continue;
        const hit = recentResults.find((ev) =>
          (ev.frontEndId && ev.frontEndId === target.frontEndId) ||
          (teamMatch(ev.home, target.homeEn, target.home) && teamMatch(ev.away, target.awayEn, target.away))
        );
        if (!hit) continue;
        const isFha = target.marketType === 'FHA';
        const isChl = target.marketType === 'CHL';
        const gH = isFha ? hit.htH : (isChl ? hit.hc : hit.hg);
        const gA = isFha ? hit.htA : (isChl ? hit.ac : hit.ag);
        if (gH == null || gA == null || !isFinite(gH) || !isFinite(gA)) continue;
        const suffix = isFha ? '半場' : (isChl ? '角球' : '');
        if (leg) {
          const res = evaluateLegResult(leg, gH, gA);
          leg.status = 'SETTLED'; leg.scoreStr = `${gH}-${gA}${suffix}`;
          leg.factor = res.factor; leg.resultCode = res.code; leg.resultLabel = res.label; leg.settledBy = '雲端賽果';
          if (evaluateParlaySettlement(st, bet, '雲端賽果自動結算')) settledBetIds.add(bet.betId);
        } else {
          applyScoreToSingleBet(st, bet, gH, gA, '雲端賽果自動結算');
          if (suffix) bet.scoreStr += suffix;
          settledBetIds.add(bet.betId);
        }
      }
    }

    // Step 2: Live ESPN Scoreboard lookup for remaining pending 90m goal/result items
    const stillItems = collectPendingMatchItems(st).filter(({ bet, leg }) => {
      const mt = (leg || bet).marketType;
      return mt !== 'FHA' && mt !== 'CHL';
    });
    if (stillItems.length) {
      const queries = new Map();
      for (const { bet, leg } of stillItems) {
        const target = leg || bet;
        const slug = LEAGUE_TO_ESPN[target.tournament];
        if (!slug) continue;
        const dMatch = String(target.kickoff || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
        if (!dMatch) continue;
        const baseDt = new Date(Date.UTC(+dMatch[1], +dMatch[2] - 1, +dMatch[3]));
        for (const offset of [-1, 0]) {
          const dt = new Date(baseDt.getTime() + offset * 86400000);
          const ymd = dt.toISOString().slice(0, 10).replace(/-/g, '');
          queries.set(`${slug}|${ymd}`, { slug, ymd });
        }
      }

      const espnCompleted = [];
      for (const { slug, ymd } of queries.values()) {
        const url = `https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/scoreboard?dates=${ymd}`;
        const res = await E.nativeHttp('GET', url, {});
        if (!res.ok) continue;
        try {
          const js = JSON.parse(res.body);
          for (const ev of (js.events || [])) {
            const comp = ev.competitions && ev.competitions[0];
            if (!comp) continue;
            const completed = Boolean(comp.status && comp.status.type && comp.status.type.completed);
            if (!completed) continue;
            const homeC = (comp.competitors || []).find((c) => c.homeAway === 'home');
            const awayC = (comp.competitors || []).find((c) => c.homeAway === 'away');
            if (!homeC || !awayC) continue;
            const hg = parseInt(homeC.score, 10);
            const ag = parseInt(awayC.score, 10);
            if (isFinite(hg) && isFinite(ag)) {
              espnCompleted.push({
                home: homeC.team && (homeC.team.displayName || homeC.team.shortDisplayName),
                away: awayC.team && (awayC.team.displayName || awayC.team.shortDisplayName),
                hg, ag,
              });
            }
          }
        } catch (_) {}
      }

      for (const { bet, leg } of stillItems) {
        if (bet.status !== 'PENDING') continue;
        const target = leg || bet;
        if (leg && leg.status !== 'PENDING') continue;
        const hit = espnCompleted.find((ev) => teamMatch(ev.home, target.homeEn, target.home) && teamMatch(ev.away, target.awayEn, target.away));
        if (!hit) continue;
        if (leg) {
          const res = evaluateLegResult(leg, hit.hg, hit.ag);
          leg.status = 'SETTLED'; leg.scoreStr = `${hit.hg}-${hit.ag}`;
          leg.factor = res.factor; leg.resultCode = res.code; leg.resultLabel = res.label; leg.settledBy = 'ESPN 實時';
          if (evaluateParlaySettlement(st, bet, 'ESPN 實時自動結算')) settledBetIds.add(bet.betId);
        } else {
          applyScoreToSingleBet(st, bet, hit.hg, hit.ag, 'ESPN 實時賽果自動結算');
          settledBetIds.add(bet.betId);
        }
      }
    }

    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    st.lastAutoSettleAt = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    saveState(st);
    const settledBets = st.bets.filter((b) => settledBetIds.has(b.betId));
    return { state: st, settledCount: settledBets.length, settledBets };
  }

  function getSummary(state) {
    const st = state || loadState();
    const pending = st.bets.filter((b) => b.status === 'PENDING');
    const settled = st.bets.filter((b) => b.status === 'SETTLED');
    const pendingStake = pending.reduce((s, b) => s + b.stake, 0);
    const settledStake = settled.reduce((s, b) => s + b.stake, 0);
    const netProfit = settled.reduce((s, b) => s + b.profit, 0);
    const equity = +(st.cash + pendingStake).toFixed(2);
    const roiPct = settledStake > 0 ? +((netProfit / settledStake) * 100).toFixed(1) : 0;
    const wins = settled.filter((b) => b.resultCode === 'WIN' || b.resultCode === 'HALF_WIN').length;
    const pushes = settled.filter((b) => b.resultCode === 'PUSH').length;
    const validForWr = settled.length - pushes;
    const winRatePct = validForWr > 0 ? +((wins / validForWr) * 100).toFixed(1) : 0;
    return {
      initialBankroll: st.initialBankroll,
      cash: +st.cash.toFixed(2),
      pendingStake: +pendingStake.toFixed(2),
      equity,
      netProfit: +netProfit.toFixed(2),
      roiPct,
      winRatePct,
      pendingCount: pending.length,
      settledCount: settled.length,
      lastAutoSettleAt: st.lastAutoSettleAt,
    };
  }

  /**
   * Daily Focus Ticket Optimizer ("今日重心推薦"):
   * Dynamically recommends:
   *  - Track A: Best Single Ticket (if any match meets strict EV >= +2.5%, prob >= 38%, consensus >= 60%)
   *  - Track B: Best Multi-Parlay (All-Up) Ticket evaluated across 2..4 legs & HKJC formulas
   *             using HKJC vig structure + exact 2^n Snowball EV + Kelly log-growth + hit probability.
   *             NEVER forces a parlay if <2 independent +EV legs qualify (explicitly returns available=false).
   */
  function recommendDailyBestTickets(matches, state) {
    const st = state || loadState();
    const preMatches = (matches || []).filter((m) => {
      const s = String(m.status || 'PREEVENT').toUpperCase();
      return !s || s.includes('PRE');
    });

    const avgHadVig = preMatches.length
      ? +(preMatches.reduce((a, m) => a + (m.hadVig || 13), 0) / preMatches.length).toFixed(1)
      : 13.0;

    // Collect best single candidate & best parlay-eligible leg per match (max 1 leg per match!)
    const singlePool = [];
    const parlayPool = [];

    for (const m of preMatches) {
      const cands = (m.candidates || []).filter((c) => c && c.eligible !== false && isFinite(c.ev) && isFinite(c.odds) && c.odds >= 1.35 && c.odds <= 4.50 && c.ev <= 18.0);
      if (!cands.length) continue;

      // Best single candidate in this match
      let bestS = null, bestSScore = -1e9;
      let bestP = null, bestPScore = -1e9;

      for (const c of cands) {
        const vig = Number(c.marketVig || (c.marketType === 'HDC' ? m.hdcVig : c.marketType === 'HIL' ? m.hilVig : m.hadVig) || 10);
        const vigEff = 1 + Math.max(0, (13.5 - vig) * 0.018);
        const consFactor = Math.max(0.5, (m.consensus || 60) / 100);

        if (c.ev >= 2.5 && c.ev <= 18.0 && c.edge >= 1.5 && c.prob >= 38 && c.odds <= 4.20 && (m.consensus || 0) >= 60) {
          const score = c.ev * Math.sqrt(c.prob / 100) * consFactor * vigEff;
          if (score > bestSScore) {
            bestSScore = score;
            bestS = { match: m, cand: c, vig, vigSaved: +(Math.max(0, (m.hadVig || avgHadVig) - vig)).toFixed(1), score };
          }
        }

        if (c.ev >= 2.0 && c.ev <= 18.0 && c.edge >= 1.2 && c.prob >= 42 && c.odds >= 1.40 && c.odds <= 3.60 && (m.consensus || 0) >= 60) {
          const score = c.ev * Math.sqrt(c.prob / 100) * consFactor * vigEff;
          if (score > bestPScore) {
            bestPScore = score;
            bestP = { match: m, cand: c, vig, vigSaved: +(Math.max(0, (m.hadVig || avgHadVig) - vig)).toFixed(1), score };
          }
        }
      }

      if (bestS) singlePool.push(bestS);
      if (bestP) parlayPool.push(bestP);
    }

    singlePool.sort((a, b) => b.score - a.score);
    parlayPool.sort((a, b) => b.score - a.score);

    // ---- Track A: Best Single Ticket ----
    let single;
    if (singlePool.length > 0) {
      const top = singlePool[0];
      const m = top.match, c = top.cand;
      const minReq = minSingleStake(c.marketType);
      const recStake = suggestedStake(st, c.kelly || 1.2, c.marketType);
      const why = [];
      if (top.vigSaved >= 3.0) why.push(`${c.market}抽水僅 ${top.vig}%（比主客和省 ${top.vigSaved}%）`);
      else why.push(`${c.market}抽水 ${top.vig}%`);
      why.push(`模型勝率 ${c.prob}% 跑贏隱含 ${c.imp}%（EV +${c.ev}%）`);
      if (m.directionConflict) why.push('屬讓盤過深逆盤值博');
      else if (m.consensus >= 75) why.push(`4模型共識 ${m.consensus}%`);

      single = {
        available: true,
        match: m,
        cand: c,
        candIdx: Math.max(0, (m.candidates || []).findIndex((x) => x.sel === c.sel)),
        vig: top.vig,
        vigSaved: top.vigSaved,
        minStake: minReq,
        recStake,
        potentialPayout: +(recStake * c.odds).toFixed(1),
        reasons: why,
      };
    } else {
      single = {
        available: false,
        reason: '今日馬會盤口抽水偏高或貼近真實機率，暫未有場次達到單注重心門檻（EV ≥ +2.5% 且勝率 ≥ 38%），建議忍手觀望！',
      };
    }

    // ---- Track B: Dynamic Snowball Multi-Parlay Optimizer ----
    let parlay;
    if (parlayPool.length < 2) {
      parlay = {
        available: false,
        poolCount: parlayPool.length,
        reason: parlayPool.length === 1
          ? `今日僅得 1 場（${parlayPool[0].match.home} vs ${parlayPool[0].match.away}）達到正期望值過關標準（EV ≥ +2% 且勝率 ≥ 42%），強行搭馬會高抽水負 EV 場次只會拖低期望值，故【今日冇合適多串過關】！`
          : '今日暫無場次達到多串關口標準（EV ≥ +2%、勝率 ≥ 42%、賠率 ≥ 1.40），切忌為串而串硬搭負 EV 盤口，故【今日冇合適多串過關】！',
      };
    } else {
      const topLegsPool = parlayPool.slice(0, 4);
      const evaluated = [];

      for (let n = 2; n <= topLegsPool.length; n++) {
        const subset = topLegsPool.slice(0, n);
        const legObjs = subset.map(({ match: m, cand: c, vig }) => ({
          frontEndId: m.id,
          tournament: m.tournament,
          kickoff: m.kickoff,
          home: m.home,
          away: m.away,
          homeEn: (m.hp && m.hp.en) || m.home,
          awayEn: (m.ap && m.ap.en) || m.away,
          market: c.market,
          marketType: c.marketType,
          side: c.side,
          line: Number(c.line || 0),
          sel: c.sel,
          odds: Number(c.odds),
          prob: Number(c.prob),
          ev: Number(c.ev),
          vig,
        }));

        const hasHdc = legObjs.some((l) => l.marketType === 'HDC');
        const avgVig = +(legObjs.reduce((s, l) => s + l.vig, 0) / n).toFixed(1);
        const vigSaved = +(Math.max(0, avgHadVig - avgVig)).toFixed(1);

        // Evaluate pure multi-leg All-Up formulas (exclude single-containing x3/x7/x15 so multi-parlay stays true parlay)
        const forms = getParlayFormulas(n).filter((f) => !f.ks.includes(1));

        for (const f of forms) {
          const combosByK = f.ks.map((k) => combinations(legObjs.map((_, i) => i), k));
          const allCombos = combosByK.flat();
          const totalLines = allCombos.length;
          const minUnit = minParlayUnitStake(legObjs, totalLines);
          const minTotal = minUnit * totalLines;

          // Exact 2^n outcome enumeration preserving exact Dixon-Coles EV on every leg
          const pArr = legObjs.map((l) => Math.max(0.05, Math.min(0.95, l.prob / 100)));
          const mArr = legObjs.map((l, i) => (1 + l.ev / 100) / pArr[i]);

          let expRatio = 0;
          let profitProb = 0;
          let hitAnyProb = 0;
          let allWinProb = 1;
          let kellyGrowth = 0;
          const fFrac = 0.04;

          for (let i = 0; i < n; i++) allWinProb *= pArr[i];

          const totalMasks = 1 << n;
          for (let mask = 0; mask < totalMasks; mask++) {
            let probMask = 1;
            for (let i = 0; i < n; i++) {
              probMask *= ((mask & (1 << i)) ? pArr[i] : (1 - pArr[i]));
            }
            let sumMult = 0;
            for (const grp of allCombos) {
              let prod = 1;
              for (const idx of grp) {
                if (mask & (1 << idx)) prod *= mArr[idx];
                else { prod = 0; break; }
              }
              sumMult += prod;
            }
            const r = sumMult / totalLines;
            expRatio += probMask * r;
            if (r > 1.0001) profitProb += probMask;
            if (r > 0.0001) hitAnyProb += probMask;
            kellyGrowth += probMask * Math.log(Math.max(0.01, 1 + fFrac * (r - 1)));
          }

          const snowballEvPct = +((expRatio - 1) * 100).toFixed(2);
          const profitProbPct = +(profitProb * 100).toFixed(1);
          const hitAnyProbPct = +(hitAnyProb * 100).toFixed(1);
          const allWinProbPct = +(allWinProb * 100).toFixed(1);

          // Recommended unit stake: ~1.5%..2.5% of bankroll split across lines, snapped to $10 and >= minUnit
          const targetTotal = Math.max(minTotal, Math.round((Math.max(st.cash, st.initialBankroll) * 0.02) / 10) * 10);
          let recUnit = Math.max(minUnit, Math.round((targetTotal / totalLines) / 10) * 10);
          if (recUnit * totalLines > st.cash && st.cash >= minTotal) {
            recUnit = Math.max(minUnit, Math.floor((st.cash / totalLines) / 10) * 10);
          }
          const recTotal = recUnit * totalLines;
          const maxPayout = calcParlayPotentialPayout(legObjs, f.ks, recUnit);

          // Quality gate: must genuinely beat single compounding (>= +4% EV) and have realistic hit chance (>= 20%)
          if (snowballEvPct < 4.0 || hitAnyProbPct < 20.0) continue;

          // Risk-adjusted Snowball Score: balances geometric Kelly growth, compounded EV, hit stability, and low vig
          const optScore = (kellyGrowth * 12000) + (0.14 * snowballEvPct) + (0.045 * hitAnyProbPct) + (0.03 * profitProbPct) + (vigSaved * 0.08);

          evaluated.push({
            n,
            legs: legObjs,
            formulaCode: f.code,
            formulaLabel: f.label,
            formulaDesc: f.desc,
            ks: f.ks,
            totalLines,
            hasHdc,
            avgVig,
            vigSaved,
            minUnit,
            minTotal,
            recUnit,
            recTotal,
            maxPayout,
            snowballEvPct,
            profitProbPct,
            hitAnyProbPct,
            allWinProbPct,
            kellyGrowth,
            optScore,
          });
        }
      }

      evaluated.sort((a, b) => b.optScore - a.optScore);
      if (!evaluated.length) {
        parlay = {
          available: false,
          poolCount: parlayPool.length,
          reason: `雖有 ${parlayPool.length} 場輕微正 EV，但串關後滾雪球期望值或中派機率未達穩健門檻（EV ≥ +4% 且有派彩機率 ≥ 20%），寧缺毋濫，建議只買單注！`,
        };
      } else {
        const best = evaluated[0];
        // Pick up to 3 distinct formula alternatives for transparent comparison
        const alts = [best];
        for (const item of evaluated.slice(1)) {
          if (alts.length >= 3) break;
          if (!alts.some((x) => x.formulaCode === item.formulaCode)) alts.push(item);
        }
        const why = [];
        if (best.ks.length > 1 || best.ks[0] < best.n) {
          why.push(`動態揀選「${best.formulaLabel}」防斷 1 關（有派彩機率達 ${best.hitAnyProbPct}%，比硬博 ${best.n}串1 更穩健）`);
        } else {
          why.push(`各關命中率夠高，直博「${best.formulaLabel}」將滾雪球期望值放到最大（+${best.snowballEvPct}%）`);
        }
        why.push(`平均盤口抽水僅 ${best.avgVig}%${best.vigSaved >= 2 ? `（比全買主客和慳 ${best.vigSaved}% 抽水）` : ''}`);
        if (best.hasHdc) why.push(`含讓球盤自動配合 HK$${HDC_MIN_TOTAL} 起步（建議每注 $${best.recUnit} × ${best.totalLines}注 = $${best.recTotal}）`);

        parlay = {
          available: true,
          poolCount: parlayPool.length,
          best,
          alternatives: alts,
          reasons: why,
        };
      }
    }

    // ---- Track C: Overall Verdict ----
    let verdict = 'NONE';
    let verdictTitle = '🟨 今日忍手觀望（暫無達標重心飛）';
    let verdictSub = '馬會盤口抽水偏高或未見明顯價值錯價，寧缺毋濫保本金！';
    if (single.available && parlay.available) {
      if (parlay.best.snowballEvPct >= single.cand.ev * 1.45 && parlay.best.hitAnyProbPct >= 32) {
        verdict = 'BOTH_PARLAY_TOP';
        verdictTitle = `🏆 首選多串滾雪球：${parlay.best.formulaLabel}（EV +${parlay.best.snowballEvPct}%）`;
        verdictSub = `今日有 ${parlay.poolCount} 場獨立正 EV 價值盤，低抽水串關滾雪球回報明顯跑贏單注；亦附最穩健單注重心供分注！`;
      } else {
        verdict = 'BOTH_SINGLE_TOP';
        verdictTitle = `🏆 首選單注重心：${single.match.home} ${single.cand.sel}（EV +${single.cand.ev}%）`;
        verdictSub = `單注勝率與凱利穩定度最高，亦可搭配下方「${parlay.best.formulaLabel}」小注博滾雪球！`;
      }
    } else if (single.available) {
      verdict = 'SINGLE_ONLY';
      verdictTitle = `🎯 今日宜買單注：${single.match.home} ${single.cand.sel}（暫無合適多串）`;
      verdictSub = '只有 1 場達標重心，不強行湊數組過關，單場出擊最抵！';
    } else if (parlay.available) {
      verdict = 'PARLAY_ONLY';
      verdictTitle = `🎀 今日重心多串：${parlay.best.formulaLabel}（EV +${parlay.best.snowballEvPct}%）`;
      verdictSub = '多場低抽水正 EV 組合後產生滾雪球複利優勢！';
    }

    return {
      generatedAt: nowTs(),
      scannedMatches: preMatches.length,
      avgHadVig,
      verdict,
      verdictTitle,
      verdictSub,
      single,
      parlay,
    };
  }

  /* ==================== v2.0 CLV, RISK DISCIPLINE & ANALYTICS ==================== */
  function lookupRowOdds(r, marketType, side) {
    const f = (v) => { const n = parseFloat(v); return isFinite(n) && n > 1 ? n : null; };
    if (marketType === 'HAD') return side === 'H' ? f(r.HAD_H) : side === 'D' ? f(r.HAD_D) : f(r.HAD_A);
    if (marketType === 'HDC') return side === 'H' ? f(r.HDC_H) : f(r.HDC_A);
    if (marketType === 'HIL') return side === 'OVER' ? f(r.HIL_High) : f(r.HIL_Low);
    if (marketType === 'FHA') return side === 'H' ? f(r.FHA_H) : side === 'D' ? f(r.FHA_D) : f(r.FHA_A);
    if (marketType === 'CHL') return side === 'OVER' ? f(r.CHL_High) : f(r.CHL_Low);
    if (marketType === 'HHA') return side === 'H' ? f(r.HHA_H) : side === 'D' ? f(r.HHA_D) : f(r.HHA_A);
    if (marketType === 'HLH') return side === 'OVER' ? f(r.HLH_High) : f(r.HLH_Low);
    if (marketType === 'HLA') return side === 'OVER' ? f(r.HLA_High) : f(r.HLA_Low);
    return null;
  }

  function updateClvFromCsv(csvRows) {
    if (!Array.isArray(csvRows) || !csvRows.length) return 0;
    const st = loadState();
    const rowById = {};
    for (const r of csvRows) {
      const stUp = String(r.Status || '').toUpperCase();
      if (stUp.includes('PRE') || !stUp) {
        if (r.FrontEndID) rowById[r.FrontEndID] = r;
      }
    }
    let updated = 0;
    const applyClv = (item) => {
      const r = rowById[item.frontEndId];
      if (!r) return;
      const closeOd = lookupRowOdds(r, item.marketType, item.side);
      const placed = Number(item.placedOdds || item.odds);
      if (closeOd && placed > 1) {
        item.closingOdds = closeOd;
        item.clvPct = +(((placed / closeOd) - 1) * 100).toFixed(2);
        updated++;
      }
    };
    for (const b of st.bets) {
      if (b.betType === 'PARLAY' && Array.isArray(b.legs)) b.legs.forEach(applyClv);
      else applyClv(b);
    }
    if (updated > 0) saveState(st);
    return updated;
  }

  function checkRiskAlerts(proposedMatchIds, proposedStake, state) {
    const st = state || loadState();
    const sum = getSummary(st);
    const todayPrefix = nowTs().slice(0, 10);
    const dailyCapPct = Number(E.getPref('daily_cap_pct', '15')) || 15;
    const dailyCapAmt = Math.max(200, Math.round((sum.equity * dailyCapPct) / 100));
    const todayStake = st.bets
      .filter((b) => String(b.placedAt || '').startsWith(todayPrefix))
      .reduce((s, b) => s + Number(b.stake || 0), 0);

    const warnings = [];
    if (todayStake + Number(proposedStake || 0) > dailyCapAmt) {
      warnings.push(`今日累計注碼將達 HK$${todayStake + Number(proposedStake || 0)}，超過你設定的每日紀律上限 ${dailyCapPct}% (HK$${dailyCapAmt})`);
    }

    // Check overlapping bankers across active pending bets
    const pendingCounts = {};
    for (const b of st.bets) {
      if (b.status !== 'PENDING') continue;
      if (b.betType === 'PARLAY' && Array.isArray(b.legs)) {
        b.legs.forEach((l) => { pendingCounts[l.frontEndId] = (pendingCounts[l.frontEndId] || 0) + 1; });
      } else if (b.frontEndId) {
        pendingCounts[b.frontEndId] = (pendingCounts[b.frontEndId] || 0) + 1;
      }
    }
    const overlaps = (proposedMatchIds || []).filter((id) => (pendingCounts[id] || 0) >= 2);
    if (overlaps.length) {
      warnings.push(`重疊膽警示：${overlaps.join('、')} 已出現於 ≥2 張進行中注單，提防一場爆冷連環中伏！`);
    }
    return { warnings, todayStake, dailyCapAmt, dailyCapPct };
  }

  function getAnalytics(state) {
    const st = state || loadState();
    const sum = getSummary(st);
    const settledAsc = st.bets.filter((b) => b.status === 'SETTLED').slice().reverse();

    // Equity Curve points + Max Drawdown + Streak
    let running = st.initialBankroll;
    let peak = running;
    let maxDdAmt = 0;
    let maxDdPct = 0;
    const equityCurve = [{ label: '起始', equity: +running.toFixed(1) }];
    settledAsc.forEach((b, idx) => {
      running += Number(b.profit || 0);
      if (running > peak) peak = running;
      const ddAmt = peak - running;
      const ddPct = peak > 0 ? (ddAmt / peak) * 100 : 0;
      if (ddAmt > maxDdAmt) maxDdAmt = ddAmt;
      if (ddPct > maxDdPct) maxDdPct = ddPct;
      equityCurve.push({ label: '#' + (idx + 1), equity: +running.toFixed(1) });
    });

    // Current win/loss streak (ignoring pushes)
    let streakCount = 0;
    let streakType = null;
    for (let i = settledAsc.length - 1; i >= 0; i--) {
      const rc = settledAsc[i].resultCode;
      if (rc === 'PUSH') continue;
      const isW = rc === 'WIN' || rc === 'HALF_WIN';
      if (streakType === null) { streakType = isW ? 'W' : 'L'; streakCount = 1; }
      else if ((isW && streakType === 'W') || (!isW && streakType === 'L')) streakCount++;
      else break;
    }
    const streakLabel = streakCount > 0 ? (streakType === 'W' ? `🔥 ${streakCount} 連勝` : `🧊 ${streakCount} 連負`) : '暫無';

    // Breakdown by Market Type, AI Tier, League & Daily P&L
    const byMarketMap = {};
    const byTierMap = {};
    const byLeagueMap = {};
    const dailyMap = {};
    let oddsSum = 0, oddsCnt = 0, expectedProfit = 0;
    let winCount = 0, pushCount = 0, lossCount = 0;
    const bump = (map, key, b) => {
      if (!map[key]) map[key] = { key, count: 0, wins: 0, pushes: 0, stake: 0, profit: 0 };
      const g = map[key];
      g.count += 1;
      if (b.resultCode === 'WIN' || b.resultCode === 'HALF_WIN') g.wins += 1;
      if (b.resultCode === 'PUSH') g.pushes += 1;
      g.stake += Number(b.stake || 0);
      g.profit += Number(b.profit || 0);
    };
    const mLabels = { HAD: '主客和', HDC: '讓球盤', HIL: '入球大細', FHA: '半場', CHL: '角球', HHA: '讓球主客和', HLH: '主隊入球', HLA: '客隊入球', PARLAY: '多串過關' };
    for (const b of settledAsc) {
      const mk = b.betType === 'PARLAY' ? 'PARLAY' : (b.marketType || 'HAD');
      bump(byMarketMap, mLabels[mk] || mk, b);
      if (b.betType !== 'PARLAY' && b.tier) bump(byTierMap, b.tier + '級', b);
      if (b.betType !== 'PARLAY' && b.tournament) bump(byLeagueMap, b.tournament, b);

      const dayKey = String(b.settledAt || b.placedAt || '').slice(0, 5) || '今日';
      if (!dailyMap[dayKey]) dailyMap[dayKey] = { date: dayKey, profit: 0, count: 0 };
      dailyMap[dayKey].profit = +(dailyMap[dayKey].profit + Number(b.profit || 0)).toFixed(1);
      dailyMap[dayKey].count += 1;

      if (b.resultCode === 'WIN' || b.resultCode === 'HALF_WIN') winCount++;
      else if (b.resultCode === 'PUSH') pushCount++;
      else lossCount++;

      if (b.betType !== 'PARLAY' && b.odds > 1) { oddsSum += Number(b.odds); oddsCnt++; }
      if (typeof b.ev === 'number' && isFinite(b.ev)) expectedProfit += Number(b.stake || 0) * (b.ev / 100);
    }
    const finalize = (map) => Object.values(map).map((g) => {
      const valid = g.count - g.pushes;
      return {
        ...g,
        profit: +g.profit.toFixed(1),
        winRate: valid > 0 ? +((g.wins / valid) * 100).toFixed(1) : 0,
        roi: g.stake > 0 ? +((g.profit / g.stake) * 100).toFixed(1) : 0,
      };
    });
    const byLeague = finalize(byLeagueMap).sort((a, b) => b.count - a.count || b.profit - a.profit).slice(0, 8);
    const dailyPnl = Object.values(dailyMap).slice(-14);
    const avgOdds = oddsCnt > 0 ? +(oddsSum / oddsCnt).toFixed(2) : null;
    const avgStake = settledAsc.length > 0 ? +(settledAsc.reduce((s, b) => s + Number(b.stake || 0), 0) / settledAsc.length).toFixed(0) : null;

    // CLV stats across all tracked bets/legs
    const clvs = [];
    for (const b of st.bets) {
      if (b.betType === 'PARLAY' && Array.isArray(b.legs)) {
        b.legs.forEach((l) => { if (typeof l.clvPct === 'number') clvs.push(l.clvPct); });
      } else if (typeof b.clvPct === 'number') {
        clvs.push(b.clvPct);
      }
    }
    const avgClvPct = clvs.length ? +(clvs.reduce((a, x) => a + x, 0) / clvs.length).toFixed(2) : null;
    const beatRatePct = clvs.length ? +((clvs.filter((x) => x > 0).length / clvs.length) * 100).toFixed(1) : null;

    const risk = checkRiskAlerts([], 0, st);
    return {
      equityCurve,
      dailyPnl,
      maxDrawdownAmt: +maxDdAmt.toFixed(1),
      maxDrawdownPct: +maxDdPct.toFixed(1),
      streakLabel,
      avgOdds,
      avgStake,
      expectedProfit: +expectedProfit.toFixed(1),
      winCount, pushCount, lossCount,
      byMarket: finalize(byMarketMap),
      byLeague,
      byTier: finalize(byTierMap).sort((a, b) => a.key.localeCompare(b.key)),
      clv: { trackedCount: clvs.length, avgClvPct, beatRatePct },
      todayStake: risk.todayStake,
      dailyCapAmt: risk.dailyCapAmt,
      dailyCapPct: risk.dailyCapPct,
      summary: sum,
    };
  }

  function exportBackupJson() {
    const simState = loadState();
    let backtest = null;
    try { backtest = JSON.parse(E.readFile('model_backtest_v2.json') || 'null'); } catch (_) {}
    const prefs = {
      daily_cap_pct: E.getPref('daily_cap_pct', '15'),
      auto_calibrate: E.getPref('auto_calibrate', 'true'),
      openrouter_model: E.getPref('openrouter_model', ''),
      scraper_watchlist: E.getPref('scraper_watchlist', ''),
    };
    return JSON.stringify({
      app: 'BoshenFly',
      version: '2.5',
      exportedAt: nowTs(),
      simState,
      backtest,
      prefs,
    }, null, 2);
  }

  function importBackupJson(jsonText) {
    const obj = JSON.parse(jsonText);
    if (!obj || obj.app !== 'BoshenFly' || !obj.simState || !Array.isArray(obj.simState.bets)) {
      throw new Error('備份檔格式不正確（非波神帶你飛 JSON 備份）');
    }
    saveState(obj.simState);
    if (obj.backtest && obj.backtest.stats) {
      E.saveFile('model_backtest_v2.json', JSON.stringify(obj.backtest));
    }
    if (obj.prefs && typeof obj.prefs === 'object') {
      for (const [k, v] of Object.entries(obj.prefs)) {
        if (v !== undefined && v !== null) E.setPref(k, String(v));
      }
    }
    return { betsCount: obj.simState.bets.length, equity: getSummary(obj.simState).equity };
  }

  return {
    HDC_MIN_TOTAL,
    loadState, saveState, suggestedStake, minSingleStake, minParlayUnitStake,
    getParlayFormulas, calcParlayPotentialPayout,
    setCustomBankroll, placeBet, placeManualBet, placeParlayBet, cancelPendingBet, updateBetNote, exportLedgerCsv,
    evaluateLegResult, calculateHkjcPayout, settleBetManual, autoSettlePendingBets, getSummary,
    recommendDailyBestTickets, updateClvFromCsv, checkRiskAlerts, getAnalytics,
    exportBackupJson, importBackupJson,
  };
})();
