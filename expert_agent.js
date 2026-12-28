/* BoshenFly v2.7 — Autonomous Simulated Betting Expert (6-Model + Single/Parlay AI)
 * Syncs with 24/7 Cloud Expert (data/expert_ledger.json) + supports instant on-demand
 * scanning, smart Single vs Multi-Parlay (2x1 / 3x1 / 3x4) decision, leg-by-leg HKJC settlement,
 * dual-track self-evolving feedback loop, and OpenRouter AI debrief.
 */
window.BoshenExpert = (function () {
  const E = window.HKJCEngine;
  const S = window.HKJCSimBet;
  const LOCAL_FILE = 'expert_ledger_v1.json';
  const HDC_MIN = 200;

  const MARKET_LABELS = {
    HAD: '主客和', HDC: '讓球盤', HIL: '入球大細',
    FHA: '半場', FHL: '半場大細', CHL: '角球', HHA: '讓球主客和',
    HLH: '主隊入球', HLA: '客隊入球', PARLAY: '多串過關',
  };

  const PARLAY_FORMULAS = {
    2: [{ code: '2x1', label: '2串1', ks: [2], desc: '1注 (2關全過)' }],
    3: [
      { code: '3x1', label: '3串1', ks: [3], desc: '1注 (3關全過)' },
      { code: '3x4', label: '3串4', ks: [2, 3], desc: '4注 (防斷1關)' },
    ],
  };

  function nowTs() {
    const d = new Date(), p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function defaultLedger() {
    const t = nowTs();
    return {
      version: '4.0',
      name: '波神自主投注專家 AI v4.0 (8大模型·全球情報·高頻單/多串)',
      updatedAt: t,
      initialBankroll: 10000,
      cash: 10000,
      strategy: {
        minEv: 1.8,
        minProb: 38.0,
        maxOdds: 3.8,
        kellyScale: 1.0,
        parlayMinEv: 3.8,
        parlayMinHitProb: 22.0,
        parlayScale: 1.0,
        dailyCapPct: 25.0,
        maxPending: 12,
        maxPendingParlays: 4,
        maxSinglesPerCycle: 3,
        maxParlaysPerCycle: 2,
        preferMarkets: ['HDC', 'HIL', 'FHL'],
        avoidLeagues: [],
        marketWeights: { HAD: 1.0, HDC: 1.12, HIL: 1.06, HHA: 1.02, FHA: 0.96, FHL: 1.04, HLH: 1.0, HLA: 1.0 },
        modeLabel: '⚖️ 積極平衡模式',
        profileKey: 'BALANCED',
      },
      summaryText: '專家已升級至 v4.0（8 大量化模型＋全球國際莊家＆近5場情報＋高頻單注／多串雙軌），每 30 分鐘雲端自動巡盤，亦可隨時一鍵「🔎 搜查最新情報並巡盤」即場出擊！',
      lessons: [{
        at: t,
        type: 'INIT',
        title: '🚀 波神專家 v4.0 升級（全球情報雷達＋11玩法＋高頻雙軌）',
        detail: '接入國際莊家賠率印證（DraftKings/bet365）、近5場真實戰績及傷停新聞掃描，擴充至 9 大可結算玩法（含半場大細 FHL），並提升落注頻率（每輪最多 3 單注＋2 多串）。',
      }],
      bets: [],
      aiReview: null,
    };
  }

  function ensureDefaults(obj) {
    const def = defaultLedger();
    if (!obj.strategy) obj.strategy = { ...def.strategy };
    if (String(obj.version || '0') < '4.0') {
      obj.strategy.minEv = Math.min(Number(obj.strategy.minEv || 2.5), 1.8);
      obj.strategy.minProb = Math.min(Number(obj.strategy.minProb || 40), 38);
      obj.strategy.maxOdds = Math.max(Number(obj.strategy.maxOdds || 3.6), 3.8);
      obj.strategy.parlayMinEv = Math.min(Number(obj.strategy.parlayMinEv || 5.0), 3.8);
      obj.strategy.parlayMinHitProb = Math.min(Number(obj.strategy.parlayMinHitProb || 25), 22);
      obj.strategy.dailyCapPct = Math.max(Number(obj.strategy.dailyCapPct || 15), 25);
      obj.strategy.maxPending = Math.max(Number(obj.strategy.maxPending || 6), 12);
      obj.strategy.maxPendingParlays = Math.max(Number(obj.strategy.maxPendingParlays || 2), 4);
      obj.strategy.maxSinglesPerCycle = 3;
      obj.strategy.maxParlaysPerCycle = 2;
      obj.version = '4.0';
    }
    for (const [k, v] of Object.entries(def.strategy)) {
      if (obj.strategy[k] === undefined) obj.strategy[k] = v;
    }
    return obj;
  }

  function setCustomBankroll(newBankroll, resetHistory = false) {
    const val = Math.max(500, Math.round(Number(newBankroll || 10000) / 10) * 10);
    const ledger = loadLedger();
    if (resetHistory) {
      const fresh = defaultLedger();
      fresh.initialBankroll = val;
      fresh.cash = val;
      saveLedger(fresh);
      return fresh;
    }
    const diff = val - Number(ledger.initialBankroll || 10000);
    ledger.initialBankroll = val;
    ledger.cash = Math.max(0, +(Number(ledger.cash || 0) + diff).toFixed(2));
    ledger.updatedAt = nowTs();
    saveLedger(ledger);
    return ledger;
  }

  function loadLedger() {
    try {
      const raw = E.readFile(LOCAL_FILE);
      if (raw) {
        const obj = JSON.parse(raw);
        if (obj && typeof obj.cash === 'number' && Array.isArray(obj.bets)) return ensureDefaults(obj);
      }
    } catch (_) {}
    return defaultLedger();
  }

  function saveLedger(ledger) {
    E.saveFile(LOCAL_FILE, JSON.stringify(ledger));
  }

  function hydrateFromCloud(cloudLedger, force = false) {
    if (!cloudLedger || typeof cloudLedger.cash !== 'number' || !Array.isArray(cloudLedger.bets)) {
      return loadLedger();
    }
    const local = loadLedger();
    const cloudHasMore = (cloudLedger.bets.length > local.bets.length) ||
      (String(cloudLedger.updatedAt || '') > String(local.updatedAt || '') && local.bets.length === 0);
    if (force || cloudHasMore) {
      const merged = ensureDefaults({ ...cloudLedger, aiReview: local.aiReview || cloudLedger.aiReview || null });
      saveLedger(merged);
      return merged;
    }
    return local;
  }

  function resetLedger() {
    const fresh = defaultLedger();
    saveLedger(fresh);
    return fresh;
  }

  function combos(arr, k) {
    const out = [];
    function rec(start, cur) {
      if (cur.length === k) { out.push(cur.slice()); return; }
      for (let i = start; i <= arr.length - (k - cur.length); i++) {
        cur.push(arr[i]); rec(i + 1, cur); cur.pop();
      }
    }
    rec(0, []);
    return out;
  }

  function getStats(ledger) {
    const st = ledger || loadLedger();
    const pending = st.bets.filter((b) => b.status === 'PENDING');
    const settled = st.bets.filter((b) => b.status === 'SETTLED');
    const pendingStake = pending.reduce((a, b) => a + Number(b.stake || 0), 0);
    const settledStake = settled.reduce((a, b) => a + Number(b.stake || 0), 0);
    const netProfit = settled.reduce((a, b) => a + Number(b.profit || 0), 0);
    const equity = +(st.cash + pendingStake).toFixed(2);
    const roiPct = settledStake > 0 ? +((netProfit / settledStake) * 100).toFixed(1) : 0;
    const wins = settled.filter((b) => b.resultCode === 'WIN' || b.resultCode === 'HALF_WIN').length;
    const pushes = settled.filter((b) => b.resultCode === 'PUSH').length;
    const valid = settled.length - pushes;
    const winRatePct = valid > 0 ? +((wins / valid) * 100).toFixed(1) : 0;

    const singles = settled.filter((b) => b.betType !== 'PARLAY');
    const parlays = settled.filter((b) => b.betType === 'PARLAY');
    const sStake = singles.reduce((a, b) => a + b.stake, 0);
    const sProfit = singles.reduce((a, b) => a + b.profit, 0);
    const pStake = parlays.reduce((a, b) => a + b.stake, 0);
    const pProfit = parlays.reduce((a, b) => a + b.profit, 0);

    const settledAsc = settled.slice().reverse();
    let run = Number(st.initialBankroll || 10000);
    const equityCurve = [{ label: '起始', y: +run.toFixed(1) }];
    const byMarketMap = {};
    settledAsc.forEach((b, idx) => {
      run += Number(b.profit || 0);
      equityCurve.push({ label: '#' + (idx + 1), y: +run.toFixed(1) });
      const mkKey = b.betType === 'PARLAY' ? 'PARLAY' : (b.marketType || 'HAD');
      const mk = MARKET_LABELS[mkKey] || mkKey;
      if (!byMarketMap[mk]) byMarketMap[mk] = { key: mk, count: 0, wins: 0, pushes: 0, stake: 0, profit: 0 };
      const g = byMarketMap[mk];
      g.count++;
      if (b.resultCode === 'WIN' || b.resultCode === 'HALF_WIN') g.wins++;
      if (b.resultCode === 'PUSH') g.pushes++;
      g.stake += Number(b.stake || 0);
      g.profit += Number(b.profit || 0);
    });
    const byMarket = Object.values(byMarketMap).map((g) => ({
      ...g,
      profit: +g.profit.toFixed(1),
      winRate: (g.count - g.pushes) > 0 ? +((g.wins / (g.count - g.pushes)) * 100).toFixed(1) : 0,
      roi: g.stake > 0 ? +((g.profit / g.stake) * 100).toFixed(1) : 0,
    }));

    const clvs = [];
    for (const b of st.bets) {
      if (b.betType === 'PARLAY' && Array.isArray(b.legs)) {
        b.legs.forEach((l) => { if (typeof l.clvPct === 'number') clvs.push(l.clvPct); });
      } else if (typeof b.clvPct === 'number') {
        clvs.push(b.clvPct);
      }
    }
    const avgClvPct = clvs.length ? +(clvs.reduce((a, x) => a + x, 0) / clvs.length).toFixed(2) : null;
    const beatClvPct = clvs.length ? +((clvs.filter((x) => x > 0).length / clvs.length) * 100).toFixed(1) : null;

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
      singleStats: { count: singles.length, profit: +sProfit.toFixed(1), roi: sStake > 0 ? +((sProfit / sStake) * 100).toFixed(1) : 0 },
      parlayStats: { count: parlays.length, profit: +pProfit.toFixed(1), roi: pStake > 0 ? +((pProfit / pStake) * 100).toFixed(1) : 0 },
      clv: { count: clvs.length, avgClvPct, beatClvPct },
      equityCurve,
      byMarket,
    };
  }

  const ZH_ALIASES = {
    '曼聯': ['manchester united', 'man utd'], '曼城': ['manchester city'], '熱刺': ['tottenham hotspur', 'tottenham'],
    '水晶宮': ['crystal palace'], '阿仙奴': ['arsenal'], '車路士': ['chelsea'], '利物浦': ['liverpool'],
    '紐卡素': ['newcastle united', 'newcastle'], '韋斯咸': ['west ham united', 'west ham'],
    '狼隊': ['wolverhampton wanderers', 'wolves'], '白禮頓': ['brighton hove albion', 'brighton'],
    '諾定咸森林': ['nottingham forest'], '阿士東維拉': ['aston villa'], '般尼茅夫': ['bournemouth'],
    '愛華頓': ['everton'], '富咸': ['fulham'], '賓福特': ['brentford'], '李斯特城': ['leicester city'],
    '修咸頓': ['southampton'], '葉士域治': ['ipswich town'], '列斯聯': ['leeds united'],
    '維京': ['viking'], '咸卡': ['hamarkameratene', 'hamkam'], '波杜基林特': ['bodoglimt', 'bodo glimt'],
    '薩普斯堡': ['sarpsborg'], '洛辛堡': ['rosenborg'], '莫迪': ['molde'], '白蘭恩': ['brann'],
    '特林素': ['tromso'], '費德列斯達': ['fredrikstad'], '華拉倫加': ['valerenga'],
    '辛迪夫佐特': ['sandefjord'], '利尼史特朗': ['lillestrom'], '基斯迪辛特': ['kristiansund'],
    '拿玻里': ['napoli'], 'AC米蘭': ['ac milan', 'milan'], '國際米蘭': ['inter milan', 'internazionale'],
    '祖雲達斯': ['juventus'], '羅馬': ['roma'], '拉素': ['lazio'], '阿特蘭大': ['atalanta'],
    '皇家馬德里': ['real madrid'], '巴塞隆拿': ['barcelona'], '馬德里體育會': ['atletico madrid'],
    '拜仁慕尼黑': ['bayern munich'], '多蒙特': ['borussia dortmund', 'dortmund'], '利華古遜': ['bayer leverkusen'],
    '巴黎聖日耳門': ['paris saint germain', 'psg'],
  };

  function normName(s) {
    return String(s || '')
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/\butd\b/g, 'united')
      .replace(/\bst\b/g, 'saint')
      .replace(/\b(fc|fk|bk|sc|cf|ac|sk|ik|afc|if|sv|vfl|tsg|rb|08|04|05|1899)\b/g, ' ')
      .replace(/[^a-z0-9]/g, '');
  }

  function teamMatch(espnName, targetEn, targetZh) {
    const ne = normName(espnName);
    if (!ne) return false;
    const cands = [];
    if (targetEn) cands.push(normName(targetEn));
    if (targetZh && ZH_ALIASES[targetZh]) {
      ZH_ALIASES[targetZh].forEach((a) => cands.push(normName(a)));
    }
    for (const nc of cands) {
      if (!nc) continue;
      if (ne === nc) return true;
      if (ne.length >= 4 && nc.length >= 4 && (ne.includes(nc) || nc.includes(ne))) return true;
    }
    return false;
  }

  function buildBetReflection(b) {
    if (b.betType === 'PARLAY') {
      if (b.resultCode === 'WIN') return `多串 ${b.formulaLabel} 成功過關盈利 (+$${b.profit})，滾雪球複利奏效。`;
      if (b.resultCode === 'HALF_LOSS') return `${b.formulaLabel} 防斷關機制發揮作用收回部分派彩 ($${b.payout})。`;
      return `多串 ${b.formulaLabel} 斷關失利，納入多串 ROI 追蹤以動態調整門檻。`;
    }
    const mt = MARKET_LABELS[b.marketType] || b.marketType;
    if (b.resultCode === 'WIN' || b.resultCode === 'HALF_WIN') {
      return (b.vig || 12) <= 7.5
        ? `低抽水${mt}順利打出，6 模型機率優勢成功兌現。`
        : `${mt}（EV +${b.ev}%）成功跑出，維持凱利紀律。`;
    }
    if (b.resultCode === 'PUSH') return `${mt}走盤退本，零損耗。`;
    if (Number(b.odds || 0) >= 2.8) return `高賠 (${b.odds}倍) 未打出，波動較高，後續留意賠率上限控制。`;
    return `${mt}未能命中，已記錄至盤口／聯賽統計以優化下輪選盤。`;
  }

  function evalParlayTicket(ledger, bet, srcLabel) {
    const legs = bet.legs || [];
    const doneLegs = legs.filter((l) => l.status === 'SETTLED').length;
    bet.resultLabel = `過關進行中 (${doneLegs}/${legs.length})`;

    let allDead = true;
    let totalPay = 0;
    let winLines = 0;
    for (const k of (bet.ks || [legs.length])) {
      for (const grp of combos(legs, k)) {
        const hasLoss = grp.some((l) => l.status === 'SETTLED' && Number(l.factor || 0) === 0);
        if (!hasLoss) allDead = false;
        if (grp.every((l) => l.status === 'SETTLED')) {
          const pay = Number(bet.unitStake) * grp.reduce((m, l) => m * Number(l.factor || 0), 1);
          totalPay += pay;
          if (pay > 0.01) winLines++;
        }
      }
    }
    if (doneLegs < legs.length && !allDead) return false;

    totalPay = +totalPay.toFixed(2);
    const profit = +(totalPay - Number(bet.stake)).toFixed(2);
    bet.status = 'SETTLED';
    bet.payout = totalPay;
    bet.profit = profit;
    if (profit > 0.05) { bet.resultCode = 'WIN'; bet.resultLabel = `過關中派 (${winLines}/${bet.totalLines}條)`; }
    else if (Math.abs(profit) <= 0.05) { bet.resultCode = 'PUSH'; bet.resultLabel = '打和退本'; }
    else if (totalPay > 0.05) { bet.resultCode = 'HALF_LOSS'; bet.resultLabel = `部分過關 (${winLines}/${bet.totalLines}條)`; }
    else { bet.resultCode = 'LOSS'; bet.resultLabel = '過關未能命中'; }
    bet.settledBy = srcLabel;
    bet.settledAt = nowTs().slice(5);
    bet.reflection = buildBetReflection(bet);
    ledger.cash = +(ledger.cash + totalPay).toFixed(2);
    return true;
  }

  function lookupScore(item, byId, recentResults) {
    const isHt = item.marketType === 'FHA' || item.marketType === 'FHL';
    if (!isHt && byId[item.frontEndId]) {
      return { hg: byId[item.frontEndId][0], ag: byId[item.frontEndId][1], src: '馬會 CSV' };
    }
    if (Array.isArray(recentResults)) {
      const hit = recentResults.find((ev) =>
        (ev.frontEndId && ev.frontEndId === item.frontEndId) ||
        (teamMatch(ev.home, item.homeEn, item.home) && teamMatch(ev.away, item.awayEn, item.away))
      );
      if (hit) {
        const srcPrefix = hit.slug === 'grok_ai' ? 'Grok 實時查賽果' : '雲端';
        if (isHt) {
          if (hit.htH != null && hit.htA != null) return { hg: hit.htH, ag: hit.htA, src: `${srcPrefix}半場賽果` };
        } else {
          return { hg: hit.hg, ag: hit.ag, src: `${srcPrefix}完場賽果` };
        }
      }
    }
    return null;
  }

  function settlePending(ledger, csvRows, recentResults) {
    const byId = {};
    for (const r of (csvRows || [])) {
      const stUp = String(r.Status || '').toUpperCase();
      if (['PRE', 'FIRST', 'SECOND', 'HALF', 'INPLAY', 'LIVE'].some((k) => stUp.includes(k))) continue;
      const m = String(r.Score || '').trim().match(/^(\d+)\s*[-:]\s*(\d+)$/);
      if (m && r.FrontEndID) byId[r.FrontEndID] = [parseInt(m[1], 10), parseInt(m[2], 10)];
    }

    const settledNow = [];
    const ts = nowTs();
    for (const b of ledger.bets) {
      if (b.status !== 'PENDING') continue;
      if (b.betType === 'PARLAY') {
        let changed = false, lastSrc = '雲端賽果';
        for (const leg of (b.legs || [])) {
          if (leg.status === 'SETTLED') continue;
          const sc = lookupScore(leg, byId, recentResults);
          if (!sc) continue;
          const res = S.evaluateLegResult(leg, sc.hg, sc.ag);
          leg.status = 'SETTLED';
          leg.scoreStr = `${sc.hg}-${sc.ag}${(leg.marketType === 'FHA' || leg.marketType === 'FHL') ? '半場' : ''}`;
          leg.factor = res.factor; leg.resultCode = res.code; leg.resultLabel = res.label; leg.settledBy = sc.src;
          lastSrc = sc.src; changed = true;
        }
        if (changed && evalParlayTicket(ledger, b, lastSrc + '自動結算')) settledNow.push(b);
        continue;
      }

      const sc = lookupScore(b, byId, recentResults);
      if (!sc) continue;
      const res = S.evaluateLegResult(b, sc.hg, sc.ag);
      const payout = +(b.stake * res.factor).toFixed(2);
      const profit = +(payout - b.stake).toFixed(2);
      b.status = 'SETTLED';
      b.scoreStr = `${sc.hg}-${sc.ag}${(b.marketType === 'FHA' || b.marketType === 'FHL') ? '半場' : ''}`;
      b.payout = payout;
      b.profit = profit;
      b.resultCode = res.code;
      b.resultLabel = res.label;
      b.settledBy = sc.src + '自動結算';
      b.settledAt = ts.slice(5);
      b.reflection = buildBetReflection(b);
      ledger.cash = +(ledger.cash + payout).toFixed(2);
      settledNow.push(b);
    }
    return settledNow;
  }

  function reflectAndEvolve(ledger, settledNow) {
    const settled = ledger.bets.filter((b) => b.status === 'SETTLED');
    if (!settled.length) return;
    const strat = ledger.strategy;
    const totStake = settled.reduce((a, b) => a + b.stake, 0);
    const totProfit = settled.reduce((a, b) => a + b.profit, 0);
    const roi = totStake > 0 ? (totProfit / totStake) * 100 : 0;
    const wins = settled.filter((b) => b.resultCode === 'WIN' || b.resultCode === 'HALF_WIN').length;
    const pushes = settled.filter((b) => b.resultCode === 'PUSH').length;
    const wr = (wins / Math.max(1, settled.length - pushes)) * 100;

    const singles = settled.filter((b) => b.betType !== 'PARLAY');
    const parlays = settled.filter((b) => b.betType === 'PARLAY');
    const sStake = singles.reduce((a, b) => a + b.stake, 0);
    const sProfit = singles.reduce((a, b) => a + b.profit, 0);
    const sRoi = sStake > 0 ? (sProfit / sStake) * 100 : 0;
    const pStake = parlays.reduce((a, b) => a + b.stake, 0);
    const pProfit = parlays.reduce((a, b) => a + b.profit, 0);
    const pRoi = pStake > 0 ? (pProfit / pStake) * 100 : 0;

    const byM = {}, byL = {};
    let hiN = 0, hiStake = 0, hiProfit = 0;
    for (const b of singles) {
      const mt = b.marketType;
      if (!byM[mt]) byM[mt] = { n: 0, w: 0, stake: 0, profit: 0 };
      byM[mt].n++;
      if (b.resultCode === 'WIN' || b.resultCode === 'HALF_WIN') byM[mt].w++;
      byM[mt].stake += b.stake;
      byM[mt].profit += b.profit;
      if (b.tournament) {
        if (!byL[b.tournament]) byL[b.tournament] = { n: 0, stake: 0, profit: 0 };
        byL[b.tournament].n++; byL[b.tournament].stake += b.stake; byL[b.tournament].profit += b.profit;
      }
      if (Number(b.odds || 0) >= 2.8) { hiN++; hiStake += b.stake; hiProfit += b.profit; }
    }

    const recent = settled.slice(0, 8);
    const rStake = recent.reduce((a, b) => a + b.stake, 0);
    const rProfit = recent.reduce((a, b) => a + b.profit, 0);
    const rRoi = rStake > 0 ? (rProfit / rStake) * 100 : 0;

    const changes = [];
    if (recent.length >= 5 && rRoi <= -12) {
      strat.minEv = Math.min(4.2, +(Number(strat.minEv || 2.5) + 0.4).toFixed(1));
      strat.kellyScale = Math.max(0.60, +(Number(strat.kellyScale || 1.0) - 0.15).toFixed(2));
      strat.modeLabel = '防守收緊模式';
      changes.push(`近 ${recent.length} 注回報 ${rRoi.toFixed(1)}%，收緊 EV 門檻至 +${strat.minEv}% 並縮注至 ${strat.kellyScale}x`);
    } else if (recent.length >= 5 && rRoi >= 8) {
      strat.minEv = Math.max(2.2, +(Number(strat.minEv || 2.5) - 0.2).toFixed(1));
      strat.kellyScale = Math.min(1.15, +(Number(strat.kellyScale || 1.0) + 0.1).toFixed(2));
      strat.modeLabel = '強勢順風模式';
      changes.push(`近 ${recent.length} 注回報 +${rRoi.toFixed(1)}%，維持順風節奏 (${strat.kellyScale}x)`);
    } else {
      strat.modeLabel = '穩健平衡模式';
    }

    if (parlays.length >= 3) {
      if (pRoi <= -20) {
        strat.parlayMinEv = Math.min(9.0, +(Number(strat.parlayMinEv || 5.0) + 1.0).toFixed(1));
        strat.parlayScale = Math.max(0.50, +(Number(strat.parlayScale || 1.0) - 0.20).toFixed(2));
        changes.push(`多串近期 ROI ${pRoi.toFixed(1)}%，收緊多串門檻至 EV ≥ +${strat.parlayMinEv}%`);
      } else if (pRoi >= 12) {
        strat.parlayMinEv = Math.max(4.5, +(Number(strat.parlayMinEv || 5.0) - 0.5).toFixed(1));
        strat.parlayScale = Math.min(1.15, +(Number(strat.parlayScale || 1.0) + 0.10).toFixed(2));
        changes.push(`多串 ROI +${pRoi.toFixed(1)}%，保持滾雪球出擊`);
      }
    }

    const mw = strat.marketWeights || {};
    const prefer = [];
    for (const [mt, g] of Object.entries(byM)) {
      if (g.n >= 3 && g.stake > 0) {
        const mRoi = (g.profit / g.stake) * 100;
        if (mRoi >= 8) { mw[mt] = 1.25; prefer.push(mt); }
        else if (mRoi <= -15) { mw[mt] = 0.65; changes.push(`${MARKET_LABELS[mt] || mt} 近期 ROI ${mRoi.toFixed(1)}%，已降權`); }
        else mw[mt] = 1.0;
      }
    }
    strat.marketWeights = mw;
    if (prefer.length) strat.preferMarkets = prefer;

    if (hiN >= 3 && hiStake > 0 && (hiProfit / hiStake) * 100 <= -20 && strat.maxOdds > 2.9) {
      strat.maxOdds = 2.9;
      changes.push('高賠 (≥2.8) 虧損偏大，收緊賠率上限至 2.90');
    }

    const avoid = Object.entries(byL)
      .filter(([, g]) => g.n >= 4 && g.stake > 0 && (g.profit / g.stake) * 100 <= -25)
      .map(([lg]) => lg);
    strat.avoidLeagues = avoid.slice(0, 6);

    ledger.summaryText =
      `累計已結算 ${settled.length} 注，勝率 ${wr.toFixed(1)}%，總盈虧 ${totProfit >= 0 ? '+' : ''}HK$${totProfit.toFixed(1)}（ROI ${roi >= 0 ? '+' : ''}${roi.toFixed(1)}%）。` +
      `單注 ${singles.length}注 (ROI ${sRoi >= 0 ? '+' : ''}${sRoi.toFixed(1)}%)｜多串 ${parlays.length}注 (ROI ${pRoi >= 0 ? '+' : ''}${pRoi.toFixed(1)}%)。目前【${strat.modeLabel}】。`;

    if (settledNow.length) {
      const pnl = settledNow.reduce((a, b) => a + b.profit, 0);
      const wNow = settledNow.filter((b) => b.resultCode === 'WIN' || b.resultCode === 'HALF_WIN').length;
      ledger.lessons.unshift({
        at: nowTs(),
        type: pnl >= 0 ? 'WIN' : 'ADJUST',
        title: `${pnl >= 0 ? '📈 順風復盤' : '🛡️ 逆風檢討'} · 結算 ${settledNow.length} 注 (${pnl >= 0 ? '+' : ''}$${pnl.toFixed(0)})`,
        detail: `本次結算 ${settledNow.length} 注（中 ${wNow} 注，盈虧 ${pnl >= 0 ? '+' : ''}HK$${pnl.toFixed(1)}）。` +
          (changes.length ? '策略反饋調整：' + changes.join('；') + '。' : '單注及多串均在預期波動內，維持紀律。'),
      });
      ledger.lessons = ledger.lessons.slice(0, 30);
    }
  }

  function evalBestParlay(pool, strat, equity, cash, remCap) {
    if (pool.length < 2) return null;
    const topPool = pool.slice(0, 3);
    let bestOpt = null, bestSc = -1e9;

    for (let n = 2; n <= topPool.length; n++) {
      const sub = topPool.slice(0, n);
      const legs = sub.map(({ m, c }) => ({
        frontEndId: m.id,
        tournament: m.tournament,
        kickoff: m.kickoff,
        home: m.home,
        away: m.away,
        homeEn: (m.hp && m.hp.en) || m.home,
        awayEn: (m.ap && m.ap.en) || m.away,
        marketType: c.marketType,
        side: c.side,
        line: Number(c.line || 0),
        sel: c.sel,
        odds: Number(c.odds),
        prob: Number(c.prob),
        ev: Number(c.ev),
        vig: Number(c.marketVig || 10),
        status: 'PENDING',
        scoreStr: null,
        factor: null,
        resultCode: null,
        resultLabel: '待完場',
        settledBy: null,
      }));
      const hasHdc = legs.some((l) => l.marketType === 'HDC');
      const pArr = legs.map((l) => Math.max(0.05, Math.min(0.95, l.prob / 100)));
      const mArr = legs.map((l, i) => (1 + l.ev / 100) / pArr[i]);

      for (const f of (PARLAY_FORMULAS[n] || [])) {
        const allCombos = f.ks.flatMap((k) => combos(legs.map((_, i) => i), k));
        const totalLines = allCombos.length;
        const minUnit = hasHdc ? Math.max(10, Math.ceil(HDC_MIN / totalLines / 10) * 10) : 10;
        const minTotal = minUnit * totalLines;
        if (minTotal > cash || minTotal > remCap) continue;

        let expRatio = 0, hitAny = 0, kellyG = 0;
        for (let mask = 0; mask < (1 << n); mask++) {
          let pm = 1;
          for (let i = 0; i < n; i++) pm *= (mask & (1 << i)) ? pArr[i] : (1 - pArr[i]);
          let sumM = 0;
          for (const grp of allCombos) {
            let prod = 1;
            for (const idx of grp) {
              if (mask & (1 << idx)) prod *= mArr[idx];
              else { prod = 0; break; }
            }
            sumM += prod;
          }
          const rMult = sumM / totalLines;
          expRatio += pm * rMult;
          if (rMult > 0.0001) hitAny += pm;
          kellyG += pm * Math.log(Math.max(0.01, 1 + 0.04 * (rMult - 1)));
        }

        const snowEv = +((expRatio - 1) * 100).toFixed(2);
        const hitPct = +(hitAny * 100).toFixed(1);
        if (snowEv < Number(strat.parlayMinEv || 5.0) || hitPct < Number(strat.parlayMinHitProb || 25.0)) continue;

        const sc = kellyG * 12000 + 0.14 * snowEv + 0.05 * hitPct;
        if (sc > bestSc) {
          const targetTot = Math.max(minTotal, Math.round((equity * 0.018 * Number(strat.parlayScale || 1.0)) / 10) * 10);
          let unit = Math.max(minUnit, Math.round((targetTot / totalLines) / 10) * 10);
          while (unit * totalLines > Math.min(cash, remCap) && unit > minUnit) unit -= 10;
          const stake = unit * totalLines;
          if (stake > Math.min(cash, remCap)) continue;
          const potPay = allCombos.reduce((s, grp) => s + unit * grp.reduce((m, idx) => m * legs[idx].odds, 1), 0);
          bestSc = sc;
          bestOpt = {
            formulaCode: f.code, formulaLabel: f.label, formulaDesc: f.desc, ks: f.ks,
            totalLines, unitStake: unit, stake, hasHdc,
            potentialPayout: +potPay.toFixed(1), snowballEvPct: snowEv, hitAnyProbPct: hitPct, legs,
          };
        }
      }
    }
    return bestOpt;
  }

  const LEAGUE_TO_ESPN = {
    '歐洲聯賽冠軍盃': 'uefa.champions', '歐霸盃': 'uefa.europa', '歐洲協會聯賽': 'uefa.europa.conf',
    '世界盃歐洲區外圍賽': 'fifa.worldq.uefa', '歐洲國家盃外圍賽': 'fifa.worldq.uefa',
    '英格蘭超級聯賽': 'eng.1', '英格蘭冠軍聯賽': 'eng.2', '英格蘭甲組聯賽': 'eng.3', '英格蘭乙組聯賽': 'eng.4',
    '英格蘭足總盃': 'eng.fa', '英格蘭聯賽盃': 'eng.league_cup', '英格蘭聯賽錦標': 'eng.trophy', '英格蘭錦標賽': 'eng.trophy',
    '西班牙甲組聯賽': 'esp.1', '西班牙乙組聯賽': 'esp.2', '西班牙盃': 'esp.copa_del_rey',
    '德國甲組聯賽': 'ger.1', '德國乙組聯賽': 'ger.2', '德國盃': 'ger.dfb_pokal',
    '意大利甲組聯賽': 'ita.1', '意大利乙組聯賽': 'ita.2', '意大利盃': 'ita.coppa_italia',
    '法國甲組聯賽': 'fra.1', '法國乙組聯賽': 'fra.2', '法國盃': 'fra.coupe_de_france',
    '荷蘭甲組聯賽': 'ned.1', '葡萄牙超級聯賽': 'por.1', '土耳其超級聯賽': 'tur.1', '蘇格蘭超級聯賽': 'sco.1',
    '挪威超級聯賽': 'nor.1', '瑞典超級聯賽': 'swe.1', '丹麥超級聯賽': 'den.1', '比利時甲組聯賽': 'bel.1',
    '奧地利甲組聯賽': 'aut.1', '瑞士超級聯賽': 'sui.1', '希臘超級聯賽': 'gre.1', '捷克甲組聯賽': 'cze.1', '羅馬尼亞甲組聯賽': 'rou.1',
    '日本職業聯賽': 'jpn.1', '中國超級聯賽': 'chn.1', '澳洲職業聯賽': 'aus.1', '沙特職業聯賽': 'ksa.1',
    '亞冠精英盃': 'afc.champions', '亞洲聯賽冠軍盃': 'afc.champions',
    '美國職業聯賽': 'usa.1', '墨西哥超級聯賽': 'mex.1', '巴西甲組聯賽': 'bra.1', '阿根廷甲組聯賽': 'arg.1',
    '南美自由盃': 'conmebol.libertadores', '中北美洲冠軍盃': 'concacaf.champions',
  };

  function parseKickoffMs(ko) {
    if (!ko) return NaN;
    const s = String(ko).trim().replace(' ', 'T');
    return Date.parse(s.includes('+') || s.endsWith('Z') ? s : (s.length === 16 ? s + ':00+08:00' : s + '+08:00'));
  }

  async function settleFromEspnLive(ledger) {
    const overdue = [];
    const nowMs = Date.now();
    for (const b of ledger.bets) {
      if (b.status !== 'PENDING') continue;
      if (b.betType === 'PARLAY') {
        for (const leg of (b.legs || [])) {
          if (leg.status === 'PENDING') {
            const ko = parseKickoffMs(leg.kickoff);
            if (!isFinite(ko) || nowMs >= ko + 100 * 60000) overdue.push({ bet: b, leg });
          }
        }
      } else {
        const ko = parseKickoffMs(b.kickoff);
        if (!isFinite(ko) || nowMs >= ko + 100 * 60000) overdue.push({ bet: b, leg: null });
      }
    }
    if (!overdue.length) return [];

    const queries = new Map();
    for (const { bet, leg } of overdue) {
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
    if (!queries.size) return [];

    const espnResults = [];
    for (const { slug, ymd } of queries.values()) {
      const url = `https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/scoreboard?dates=${ymd}`;
      const res = await E.nativeHttp('GET', url, {});
      if (!res.ok) continue;
      try {
        const js = JSON.parse(res.body);
        for (const ev of (js.events || [])) {
          const comp = ev.competitions && ev.competitions[0];
          if (!comp || !(comp.status && comp.status.type && comp.status.type.completed)) continue;
          const hc = (comp.competitors || []).find((c) => c.homeAway === 'home');
          const ac = (comp.competitors || []).find((c) => c.homeAway === 'away');
          if (!hc || !ac) continue;
          const hg = parseInt(hc.score, 10), ag = parseInt(ac.score, 10);
          if (!isFinite(hg) || !isFinite(ag)) continue;
          let htH = null, htA = null;
          if (hc.linescores && hc.linescores[0] && ac.linescores && ac.linescores[0]) {
            htH = parseInt(hc.linescores[0].value, 10);
            htA = parseInt(ac.linescores[0].value, 10);
          }
          espnResults.push({
            home: hc.team && (hc.team.displayName || hc.team.shortDisplayName),
            away: ac.team && (ac.team.displayName || ac.team.shortDisplayName),
            hg, ag, htH: isFinite(htH) ? htH : null, htA: isFinite(htA) ? htA : null,
          });
        }
      } catch (_) {}
    }
    let settledFromEspn = [];
    if (espnResults.length) {
      settledFromEspn = settlePending(ledger, [], espnResults);
    }

    // Step 3: v5.2 Grok Live Web/X Result Lookup for any remaining overdue Expert bets/legs (non-ESPN leagues!)
    const stillOverdue = [];
    for (const b of ledger.bets) {
      if (b.status !== 'PENDING') continue;
      if (b.betType === 'PARLAY') {
        for (const leg of (b.legs || [])) {
          if (leg.status === 'PENDING') {
            const ko = parseKickoffMs(leg.kickoff);
            if (!isFinite(ko) || nowMs >= ko + 105 * 60000) stillOverdue.push(leg);
          }
        }
      } else {
        const ko = parseKickoffMs(b.kickoff);
        if (!isFinite(ko) || nowMs >= ko + 105 * 60000) stillOverdue.push(b);
      }
    }
    if (stillOverdue.length && E.lookupScoresWithGrok && E.getAiProviderConfig && E.getAiProviderConfig().xaiKey) {
      try {
        const grokResults = await E.lookupScoresWithGrok(stillOverdue);
        if (grokResults && grokResults.length) {
          const settledGrok = settlePending(ledger, [], grokResults);
          if (settledGrok.length) settledFromEspn = settledFromEspn.concat(settledGrok);
        }
      } catch (_) {}
    }
    return settledFromEspn;
  }

  function setRiskProfile(profileKey) {
    const ledger = loadLedger();
    const st = ledger.strategy;
    if (profileKey === 'CONSERVATIVE') {
      st.minEv = 2.8; st.minProb = 44; st.maxOdds = 3.0; st.kellyScale = 0.75;
      st.parlayMinEv = 5.5; st.parlayMinHitProb = 28; st.parlayScale = 0.75;
      st.dailyCapPct = 18; st.maxPending = 8; st.maxPendingParlays = 2;
      st.maxSinglesPerCycle = 1; st.maxParlaysPerCycle = 1;
      st.modeLabel = '🛡️ 保守穩健模式';
    } else if (profileKey === 'AGGRESSIVE') {
      st.minEv = 1.0; st.minProb = 35; st.maxOdds = 4.3; st.kellyScale = 1.25;
      st.parlayMinEv = 2.8; st.parlayMinHitProb = 20; st.parlayScale = 1.2;
      st.dailyCapPct = 35; st.maxPending = 16; st.maxPendingParlays = 5;
      st.maxSinglesPerCycle = 4; st.maxParlaysPerCycle = 3;
      st.modeLabel = '🚀 高頻進取模式';
    } else {
      st.minEv = 1.8; st.minProb = 38; st.maxOdds = 3.8; st.kellyScale = 1.0;
      st.parlayMinEv = 3.8; st.parlayMinHitProb = 22; st.parlayScale = 1.0;
      st.dailyCapPct = 25; st.maxPending = 12; st.maxPendingParlays = 4;
      st.maxSinglesPerCycle = 3; st.maxParlaysPerCycle = 2;
      st.modeLabel = '⚖️ 積極平衡模式';
    }
    st.profileKey = profileKey;
    ledger.updatedAt = nowTs();
    saveLedger(ledger);
    return ledger;
  }

  function updateClvFromCsv(ledger, csvRows) {
    if (!Array.isArray(csvRows) || !csvRows.length) return;
    const byId = {};
    for (const r of csvRows) {
      if (String(r.Status || 'PREEVENT').toUpperCase().includes('PRE') && r.FrontEndID) byId[r.FrontEndID] = r;
    }
    const f = (v) => { const n = parseFloat(v); return isFinite(n) && n > 1 ? n : null; };
    const getOdd = (r, mt, side) => {
      if (mt === 'HAD') return side === 'H' ? f(r.HAD_H) : (side === 'D' ? f(r.HAD_D) : f(r.HAD_A));
      if (mt === 'HDC') return side === 'H' ? f(r.HDC_H) : f(r.HDC_A);
      if (mt === 'HIL') return side === 'OVER' ? f(r.HIL_High) : f(r.HIL_Low);
      if (mt === 'FHA') return side === 'H' ? f(r.FHA_H) : (side === 'D' ? f(r.FHA_D) : f(r.FHA_A));
      if (mt === 'FHL') return side === 'OVER' ? f(r.FHL_High) : f(r.FHL_Low);
      if (mt === 'HHA') return side === 'H' ? f(r.HHA_H) : (side === 'D' ? f(r.HHA_D) : f(r.HHA_A));
      if (mt === 'HLH') return side === 'OVER' ? f(r.HLH_High) : f(r.HLH_Low);
      if (mt === 'HLA') return side === 'OVER' ? f(r.HLA_High) : f(r.HLA_Low);
      return null;
    };
    const apply = (item) => {
      const r = byId[item.frontEndId];
      if (!r) return;
      const closeOd = getOdd(r, item.marketType, item.side);
      const placed = Number(item.odds || 0);
      if (closeOd && placed > 1) {
        item.closingOdds = closeOd;
        item.clvPct = +(((placed / closeOd) - 1) * 100).toFixed(2);
      }
    };
    for (const b of ledger.bets) {
      if (b.betType === 'PARLAY') (b.legs || []).forEach(apply);
      else apply(b);
    }
  }

  async function autoSettleOnly(csvRows, recentResults) {
    const ledger = loadLedger();
    updateClvFromCsv(ledger, csvRows);
    if (!ledger.bets.some((b) => b.status === 'PENDING')) { saveLedger(ledger); return { ledger, settledCount: 0 }; }
    let settledNow = settlePending(ledger, csvRows, recentResults);
    const espnSettled = await settleFromEspnLive(ledger);
    if (espnSettled.length) settledNow = settledNow.concat(espnSettled);
    if (settledNow.length > 0) {
      reflectAndEvolve(ledger, settledNow);
      ledger.updatedAt = nowTs();
    }
    saveLedger(ledger);
    return { ledger, settledCount: settledNow.length };
  }

  async function runAutoCycle(matches, csvRows, recentResults) {
    const ledger = loadLedger();
    let settledNow = settlePending(ledger, csvRows, recentResults);
    const espnSettled = await settleFromEspnLive(ledger);
    if (espnSettled.length) settledNow = settledNow.concat(espnSettled);
    reflectAndEvolve(ledger, settledNow);

    const strat = ledger.strategy;
    const pending = ledger.bets.filter((b) => b.status === 'PENDING');
    const todayPrefix = nowTs().slice(0, 10);
    let todayStake = ledger.bets
      .filter((b) => String(b.placedAt || '').startsWith(todayPrefix))
      .reduce((a, b) => a + Number(b.stake || 0), 0);
    const equity = ledger.cash + pending.reduce((a, b) => a + Number(b.stake || 0), 0);
    const dailyCap = Math.max(200, (equity * Number(strat.dailyCapPct || 15)) / 100);

    const existingIds = new Set();
    for (const b of ledger.bets) {
      if (b.status === 'PENDING' || String(b.placedAt || '').startsWith(todayPrefix)) {
        if (b.betType === 'PARLAY') (b.legs || []).forEach((l) => existingIds.add(l.frontEndId));
        else existingIds.add(b.frontEndId);
      }
    }
    const avoidLeagues = new Set(strat.avoidLeagues || []);
    const mw = strat.marketWeights || {};
    const nowMs = Date.now();

    const singlePicks = [];
    const parlayPool = [];
    const SETTLEABLE = new Set(['HAD', 'HDC', 'HIL', 'FHA', 'FHL', 'HHA', 'HLH', 'HLA']);
    for (const m of (matches || [])) {
      if (existingIds.has(m.id) || avoidLeagues.has(m.tournament)) continue;
      // Strict future-kickoff guard: never bet on matches already kicked off or within 15 mins!
      const koMs = parseKickoffMs(m.kickoff);
      if (isFinite(koMs) && koMs < nowMs + 15 * 60000) continue;
      const pool = (m.allCandidates || m.candidates || []).filter((c) => c && SETTLEABLE.has(c.marketType) && c.eligible !== false);
      const intel = m.intel || {};
      const intl = intel.intlOdds || null;
      const l5 = intel.lastFive || null;
      const riskFlags = intel.riskFlags || [];
      let bestS = null, bestSSc = -1e9, bestSNote = '';
      let bestP = null, bestPSc = -1e9;
      for (const c of pool) {
        // Steam Trap Filter: skip bets where sharp money is heavily moving against our side
        let steamBoost = 1.0;
        if (c.marketType === 'HAD' || c.marketType === 'HDC') {
          if (c.side === 'H' && (m.deltaH || 0) <= -2.0) continue;
          if (c.side === 'A' && (m.deltaA || 0) <= -2.0) continue;
          if ((c.side === 'H' && (m.deltaH || 0) >= 1.2) || (c.side === 'A' && (m.deltaA || 0) >= 1.2)) steamBoost = 1.12;
        }
        // v4.0 Global Sharp Odds & Form Intel Confirmation
        let intlBoost = 1.0;
        const noteBits = [];
        if (intl) {
          let ip = null;
          if (c.marketType === 'HAD') ip = c.side === 'H' ? intl.pH : (c.side === 'D' ? intl.pD : intl.pA);
          else if (c.marketType === 'HIL' && intl.ouLine != null && Math.abs(intl.ouLine - c.line) < 0.05) ip = c.side === 'OVER' ? intl.pOver : intl.pUnder;
          if (ip && ip * c.odds >= 1.015) {
            intlBoost = 1.15;
            noteBits.push(`🌍 ${intl.provider || '國際莊'}印證`);
          }
        }
        if (l5 && l5.homeStr && l5.awayStr) noteBits.push(`近5場 ${l5.homeStr} vs ${l5.awayStr}`);
        if (riskFlags.length) {
          if (intlBoost === 1.0) intlBoost *= 0.94;
          noteBits.push(`⚠️ 情報(${riskFlags.slice(0, 2).join(',')})`);
        }
        const wM = Number(mw[c.marketType] || 1.0);
        const vigBonus = Math.max(0, (13 - (c.marketVig || 10)) * 0.12);
        const uncFactor = 1 - 0.25 * Number(m.uncertainty || 0);
        const sc = (c.ev * Math.sqrt(c.prob / 100) + vigBonus) * wM * steamBoost * intlBoost * uncFactor;
        if (c.odds >= 1.38 && c.odds <= Number(strat.maxOdds || 3.8) && c.prob >= Number(strat.minProb || 38) && c.ev >= Number(strat.minEv || 1.8) && c.ev <= 16.0) {
          if (sc > bestSSc) { bestSSc = sc; bestS = c; bestSNote = noteBits.join(' · '); }
        }
        if (c.odds >= 1.38 && c.odds <= Math.min(3.40, Number(strat.maxOdds || 3.8)) && c.prob >= 42 && c.ev >= Math.max(1.4, Number(strat.minEv || 1.8) - 0.3) && c.ev <= 16.0 && (m.consensus || 60) >= 52) {
          if (sc > bestPSc) { bestPSc = sc; bestP = c; }
        }
      }
      if (bestS) singlePicks.push({ sc: bestSSc, m, c: bestS, intelNote: bestSNote });
      if (bestP) parlayPool.push({ sc: bestPSc, m, c: bestP });
    }

    singlePicks.sort((a, b) => b.sc - a.sc);
    parlayPool.sort((a, b) => b.sc - a.sc);

    let placedSingles = 0, placedParlays = 0;
    const pickedSingleIds = new Set();
    const maxPending = Number(strat.maxPending || 12);
    const maxSinglesCycle = Number(strat.maxSinglesPerCycle || 3);

    // Track A: Top Singles (up to maxSinglesCycle per run)
    let sIdx = 0;
    for (const { m, c, intelNote } of singlePicks.slice(0, maxSinglesCycle)) {
      if (pending.length + placedSingles >= maxPending) break;
      const minReq = c.marketType === 'HDC' ? HDC_MIN : 10;
      const kPct = Math.min(4.0, Math.max(0.8, Number(c.kelly || 1.0) * Number(strat.kellyScale || 1.0)));
      let stake = Math.max(minReq, Math.round(((equity * kPct) / 100) / 10) * 10);
      const remCap = dailyCap - todayStake;
      if (stake > ledger.cash || stake > remCap) {
        if (minReq <= ledger.cash && minReq <= remCap) stake = minReq;
        else continue;
      }
      sIdx++;
      ledger.bets.unshift({
        betId: 'EXP_' + Date.now() + '_S' + sIdx,
        betType: 'SINGLE',
        placedAt: nowTs(),
        frontEndId: m.id, tournament: m.tournament, kickoff: m.kickoff,
        home: m.home, away: m.away,
        homeEn: (m.hp && m.hp.en) || m.home, awayEn: (m.ap && m.ap.en) || m.away,
        marketType: c.marketType, side: c.side, line: Number(c.line || 0),
        sel: c.sel, odds: Number(c.odds), prob: Number(c.prob), ev: Number(c.ev), vig: Number(c.marketVig || 10),
        stake,
        intelNote: intelNote || '',
        reason: `【單注重心·8模型 ${m.agree}/8】勝率 ${c.prob}% · EV +${c.ev}% · 抽水 ${c.marketVig || 10}%` + (intelNote ? ` · ${intelNote}` : ''),
        status: 'PENDING', resultCode: null, resultLabel: '待開賽 / 進行中',
        scoreStr: null, payout: 0, profit: 0, settledBy: null, settledAt: null, reflection: null,
      });
      ledger.cash = +(ledger.cash - stake).toFixed(2);
      todayStake += stake;
      pickedSingleIds.add(m.id);
      placedSingles++;
    }

    // Track B: Anti-Overlap Dynamic Multi-Parlays (up to maxParlaysCycle per run)
    const parlayPoolClean = parlayPool.filter((x) => !pickedSingleIds.has(x.m.id));
    const maxParlaysCycle = Number(strat.maxParlaysPerCycle || 2);
    const usedParlayFids = new Set();
    for (let pIdx = 0; pIdx < maxParlaysCycle; pIdx++) {
      const pendParlays = ledger.bets.filter((b) => b.status === 'PENDING' && b.betType === 'PARLAY').length;
      if (pendParlays >= Number(strat.maxPendingParlays || 4) || (pending.length + placedSingles + placedParlays) >= maxPending) break;
      const subPool = parlayPoolClean.filter((x) => !usedParlayFids.has(x.m.id));
      if (subPool.length < 2) break;
      const pOpt = evalBestParlay(subPool, strat, equity, ledger.cash, dailyCap - todayStake);
      if (!pOpt) break;
      ledger.bets.unshift({
        betId: 'EXPP_' + Date.now() + '_' + (pIdx + 1),
        betType: 'PARLAY',
        placedAt: nowTs(),
        ...pOpt,
        reason: `【多串滾雪球·${pOpt.formulaLabel}】${pOpt.legs.length}場獨立+EV合體，滾雪球 EV +${pOpt.snowballEvPct}% · 有派彩率 ${pOpt.hitAnyProbPct}%`,
        status: 'PENDING', resultCode: null, resultLabel: `過關進行中 (0/${pOpt.legs.length})`,
        payout: 0, profit: 0, settledBy: null, settledAt: null, reflection: null,
      });
      ledger.cash = +(ledger.cash - pOpt.stake).toFixed(2);
      todayStake += pOpt.stake;
      pOpt.legs.forEach((l) => usedParlayFids.add(l.frontEndId));
      placedParlays++;
    }

    const totalPlaced = placedSingles + placedParlays;
    if (totalPlaced > 0) {
      const modeDesc = placedParlays > 0 && placedSingles > 0
        ? `單注 ${placedSingles} 場 ＋ 多串 ${placedParlays} 條`
        : (placedParlays > 0 ? `多串 ${placedParlays} 條` : `單注 ${placedSingles} 場（今日未見達標多串，寧缺毋濫）`);
      ledger.lessons.unshift({
        at: nowTs(),
        type: 'BET',
        title: `🎯 專家巡盤出擊 · ${modeDesc}`,
        detail: `經 8 大量化模型＋全球情報雷達掃描，按【${strat.modeLabel}】決定出擊：${modeDesc}。`,
      });
      ledger.lessons = ledger.lessons.slice(0, 30);
    }

    ledger.bets = ledger.bets.slice(0, 180);
    ledger.updatedAt = nowTs();
    saveLedger(ledger);
    return { ledger, settledCount: settledNow.length, placedCount: totalPlaced, placedSingles, placedParlays };
  }

  // v4.0 On-demand live ESPN intel search for top upcoming matches before running Expert cycle
  async function fetchLiveIntelForTopMatches(matches, maxCount = 6) {
    const nowMs = Date.now();
    const targets = (matches || [])
      .filter((m) => {
        if (m.intel && m.intel.intlOdds) return false;
        const koMs = parseKickoffMs(m.kickoff);
        return !isFinite(koMs) || koMs > nowMs + 15 * 60000;
      })
      .sort((a, b) => (b.bestBet ? b.bestBet.ev : -99) - (a.bestBet ? a.bestBet.ev : -99))
      .slice(0, maxCount);

    let enriched = 0;
    await Promise.all(targets.map(async (m) => {
      try {
        const res = await E.fetchMatchInjuryIntel(m);
        if (res && res.ok && res.found) {
          m.intel = {
            frontEndId: m.id,
            lastFive: res.lastFive || null,
            intlOdds: res.intlOdds || null,
            injuries: res.injuries || [],
            news: res.headlines || [],
            riskFlags: (res.injuries && res.injuries.length) ? ['injury_list'] : [],
          };
          enriched++;
        }
      } catch (_) {}
    }));
    return enriched;
  }

  function manualSettleExpertBet(betId, hg, ag, legIdx = null) {
    const ledger = loadLedger();
    const b = ledger.bets.find((x) => x.betId === betId && x.status === 'PENDING');
    if (!b) throw new Error('找不到未結算嘅專家注單');
    const h = parseInt(hg, 10), a = parseInt(ag, 10);
    if (!isFinite(h) || !isFinite(a) || h < 0 || a < 0) throw new Error('請輸入有效比數');

    if (b.betType === 'PARLAY') {
      const leg = (b.legs || [])[legIdx];
      if (!leg) throw new Error('找不到指定關口');
      const res = S.evaluateLegResult(leg, h, a);
      leg.status = 'SETTLED'; leg.scoreStr = `${h}-${a}`;
      leg.factor = res.factor; leg.resultCode = res.code; leg.resultLabel = res.label; leg.settledBy = '手動錄入';
      const settledWhole = evalParlayTicket(ledger, b, '手動錄入賽果');
      if (settledWhole) reflectAndEvolve(ledger, [b]);
      ledger.updatedAt = nowTs();
      saveLedger(ledger);
      return { ledger, bet: b, leg, settledWhole };
    }

    const res = S.evaluateLegResult(b, h, a);
    const payout = +(b.stake * res.factor).toFixed(2);
    const profit = +(payout - b.stake).toFixed(2);
    b.status = 'SETTLED'; b.scoreStr = `${h}-${a}`;
    b.payout = payout; b.profit = profit;
    b.resultCode = res.code; b.resultLabel = res.label;
    b.settledBy = '手動錄入賽果'; b.settledAt = nowTs().slice(5);
    b.reflection = buildBetReflection(b);
    ledger.cash = +(ledger.cash + payout).toFixed(2);
    reflectAndEvolve(ledger, [b]);
    ledger.updatedAt = nowTs();
    saveLedger(ledger);
    return { ledger, bet: b, settledWhole: true };
  }

  async function generateAiDebrief(apiKey) {
    if (!E.hasAnyAiKey || (!E.hasAnyAiKey() && !apiKey)) {
      return { ok: false, error: '請先到「⚙️ 系統設定」貼上 Grok (xAI) 或 OpenRouter API Key。' };
    }
    const ledger = loadLedger();
    const st = getStats(ledger);
    const recentBets = ledger.bets.slice(0, 12).map((b) => (b.betType === 'PARLAY'
      ? { type: 'PARLAY', formula: b.formulaLabel, legs: b.legs.length, stake: b.stake, status: b.status, result: b.resultLabel, profit: b.profit }
      : { type: 'SINGLE', match: `${b.home} vs ${b.away}`, league: b.tournament, sel: b.sel, odds: b.odds, ev: b.ev, stake: b.stake, status: b.status, result: b.resultLabel, profit: b.profit }
    ));

    const prompt =
      '你是香港賽馬會足球量化首席風控官，請針對「波神自主投注專家 (8大模型·全球情報·單注/多串雙軌)」嘅實戰帳本做深度復盤總結，用香港繁體中文只輸出純JSON物件（不要markdown）：\n' +
      'JSON 必須包含 4 個字串欄位：\n' +
      '1. headline (12-22字復盤標題)\n' +
      '2. strengths (40-75字單注／多串／盤口抽水亮點)\n' +
      '3. weaknesses (40-75字主要失分點或倉位風險提醒)\n' +
      '4. next_action (40-75字下一階段具體調整建議，講明單注定多串為主)\n' +
      '專家帳本數據：\n' + JSON.stringify({ stats: { equity: st.equity, netProfit: st.netProfit, roiPct: st.roiPct, winRatePct: st.winRatePct, singleStats: st.singleStats, parlayStats: st.parlayStats }, strategy: ledger.strategy, byMarket: st.byMarket, recentBets });

    const aiRes = await E.callPreferredAi(prompt, {
      orKey: apiKey,
      maxTokens: 1200,
      temperature: 0.25,
      liveSearch: false,
      title: 'BoshenFly Expert Debrief v5.1',
    });
    if (!aiRes.ok) return { ok: false, error: aiRes.error };
    try {
      const txt = aiRes.text || '';
      const a = txt.indexOf('{'), b = txt.lastIndexOf('}');
      const parsed = JSON.parse(txt.slice(a, b + 1));
      if (parsed && parsed.headline && parsed.next_action) {
        ledger.aiReview = { ...parsed, model: aiRes.model, at: nowTs() };
        saveLedger(ledger);
        return { ok: true, data: ledger.aiReview };
      }
      return { ok: false, error: 'AI 回傳格式不完整' };
    } catch (_) {
      return { ok: false, error: '解析 AI 復盤報告失敗' };
    }
  }

  return {
    loadLedger, saveLedger, hydrateFromCloud, resetLedger, setCustomBankroll, setRiskProfile,
    getStats, autoSettleOnly, runAutoCycle, fetchLiveIntelForTopMatches, manualSettleExpertBet, generateAiDebrief,
  };
})();
