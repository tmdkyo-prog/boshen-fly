/* BoshenFly v2.6 — Autonomous Simulated Betting Expert (波神自主投注專家)
 * Syncs with 24/7 Cloud Expert (data/expert_ledger.json) + supports instant on-demand
 * scanning, betting, exact HKJC settlement, self-evolving feedback loop, and OpenRouter AI debrief.
 */
window.BoshenExpert = (function () {
  const E = window.HKJCEngine;
  const S = window.HKJCSimBet;
  const LOCAL_FILE = 'expert_ledger_v1.json';
  const HDC_MIN = 200;

  const MARKET_LABELS = {
    HAD: '主客和', HDC: '讓球盤', HIL: '入球大細',
    FHA: '半場', CHL: '角球', HHA: '讓球主客和',
    HLH: '主隊入球', HLA: '客隊入球', PARLAY: '多串過關',
  };

  function nowTs() {
    const d = new Date(), p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function defaultLedger() {
    const t = nowTs();
    return {
      version: '2.6',
      name: '波神自主投注專家 AI',
      updatedAt: t,
      initialBankroll: 10000,
      cash: 10000,
      strategy: {
        minEv: 2.5,
        minProb: 40.0,
        maxOdds: 3.6,
        kellyScale: 1.0,
        dailyCapPct: 15.0,
        maxPending: 6,
        preferMarkets: ['HDC', 'HIL'],
        avoidLeagues: [],
        marketWeights: { HAD: 1.0, HDC: 1.1, HIL: 1.05, HHA: 1.0, FHA: 0.95 },
        modeLabel: '穩健平衡模式',
      },
      summaryText: '專家帳戶已啟動（初始本金 HK$10,000），可每 30 分鐘雲端自動巡盤，亦可隨時手動觸發即場揀波落注、自動結算同經驗復盤！',
      lessons: [{
        at: t,
        type: 'INIT',
        title: '🚀 波神自主投注專家正式上線',
        detail: '初始本金 HK$10,000，採用 1/4 凱利注碼紀律、每日上限 15%，優先揀選低抽水讓球盤 (HDC) 及入球大細 (HIL)，賽後自動按實戰 ROI 動態調整策略。',
      }],
      bets: [],
      aiReview: null,
    };
  }

  function loadLedger() {
    try {
      const raw = E.readFile(LOCAL_FILE);
      if (raw) {
        const obj = JSON.parse(raw);
        if (obj && typeof obj.cash === 'number' && Array.isArray(obj.bets)) return obj;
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
      const merged = { ...cloudLedger, aiReview: local.aiReview || cloudLedger.aiReview || null };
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

    // Equity curve & market breakdown
    const settledAsc = settled.slice().reverse();
    let run = Number(st.initialBankroll || 10000);
    const equityCurve = [{ label: '起始', y: +run.toFixed(1) }];
    const byMarketMap = {};
    settledAsc.forEach((b, idx) => {
      run += Number(b.profit || 0);
      equityCurve.push({ label: '#' + (idx + 1), y: +run.toFixed(1) });
      const mk = MARKET_LABELS[b.marketType] || b.marketType;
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
      equityCurve,
      byMarket,
    };
  }

  function normName(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  function teamMatch(a, b) {
    const na = normName(a), nb = normName(b);
    if (!na || !nb) return false;
    return na === nb || (na.length >= 4 && nb.length >= 4 && (na.includes(nb) || nb.includes(na)));
  }

  function buildBetReflection(b) {
    const mt = MARKET_LABELS[b.marketType] || b.marketType;
    if (b.resultCode === 'WIN' || b.resultCode === 'HALF_WIN') {
      return (b.vig || 12) <= 7.5
        ? `低抽水${mt}順利打出，模型機率優勢成功兌現。`
        : `${mt}（EV +${b.ev}%）成功跑出，維持凱利紀律。`;
    }
    if (b.resultCode === 'PUSH') return `${mt}走盤退本，零損耗。`;
    if (Number(b.odds || 0) >= 2.8) return `高賠 (${b.odds}倍) 未打出，波動較高，後續留意賠率上限控制。`;
    return `${mt}未能命中，已記錄至盤口／聯賽統計以優化下輪選盤。`;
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
      let hg = null, ag = null, src = null;
      if (b.marketType !== 'FHA' && byId[b.frontEndId]) {
        [hg, ag] = byId[b.frontEndId];
        src = '馬會 CSV 自動結算';
      } else if (Array.isArray(recentResults)) {
        const hit = recentResults.find((ev) => teamMatch(ev.home, b.homeEn) && teamMatch(ev.away, b.awayEn));
        if (hit) {
          if (b.marketType === 'FHA') {
            if (hit.htH != null && hit.htA != null) { hg = hit.htH; ag = hit.htA; src = '雲端半場賽果結算'; }
          } else {
            hg = hit.hg; ag = hit.ag; src = '雲端完場賽果結算';
          }
        }
      }
      if (hg == null || ag == null) continue;

      const res = S.evaluateLegResult(b, hg, ag);
      const payout = +(b.stake * res.factor).toFixed(2);
      const profit = +(payout - b.stake).toFixed(2);
      b.status = 'SETTLED';
      b.scoreStr = `${hg}-${ag}${b.marketType === 'FHA' ? '半場' : ''}`;
      b.payout = payout;
      b.profit = profit;
      b.resultCode = res.code;
      b.resultLabel = res.label;
      b.settledBy = src;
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

    const byM = {}, byL = {};
    let hiN = 0, hiStake = 0, hiProfit = 0;
    for (const b of settled) {
      const mt = b.marketType;
      if (!byM[mt]) byM[mt] = { n: 0, w: 0, stake: 0, profit: 0 };
      byM[mt].n++;
      if (b.resultCode === 'WIN' || b.resultCode === 'HALF_WIN') byM[mt].w++;
      byM[mt].stake += b.stake;
      byM[mt].profit += b.profit;

      if (b.tournament) {
        if (!byL[b.tournament]) byL[b.tournament] = { n: 0, stake: 0, profit: 0 };
        byL[b.tournament].n++;
        byL[b.tournament].stake += b.stake;
        byL[b.tournament].profit += b.profit;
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
      changes.push(`近 ${recent.length} 注回報 +${rRoi.toFixed(1)}%，保持順風節奏 (${strat.kellyScale}x)`);
    } else {
      strat.modeLabel = '穩健平衡模式';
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
      changes.push('高賠選項 (≥2.8) 虧損偏大，已自動收緊賠率上限至 2.90');
    }

    const avoid = Object.entries(byL)
      .filter(([, g]) => g.n >= 4 && g.stake > 0 && (g.profit / g.stake) * 100 <= -25)
      .map(([lg]) => lg);
    strat.avoidLeagues = avoid.slice(0, 6);
    if (avoid.length) changes.push(`暫避弱勢聯賽：${avoid.slice(0, 3).join('、')}`);

    ledger.summaryText =
      `累計已結算 ${settled.length} 注，勝率 ${wr.toFixed(1)}%，總盈虧 ${totProfit >= 0 ? '+' : ''}HK$${totProfit.toFixed(1)}（ROI ${roi >= 0 ? '+' : ''}${roi.toFixed(1)}%）。` +
      `目前處於【${strat.modeLabel}】（EV ≥ +${strat.minEv}%、賠率 ≤ ${strat.maxOdds}、注碼 ${strat.kellyScale}x）。`;

    if (settledNow.length) {
      const pnl = settledNow.reduce((a, b) => a + b.profit, 0);
      const wNow = settledNow.filter((b) => b.resultCode === 'WIN' || b.resultCode === 'HALF_WIN').length;
      ledger.lessons.unshift({
        at: nowTs(),
        type: pnl >= 0 ? 'WIN' : 'ADJUST',
        title: `${pnl >= 0 ? '📈 順風復盤' : '🛡️ 逆風檢討'} · 結算 ${settledNow.length} 注 (${pnl >= 0 ? '+' : ''}$${pnl.toFixed(0)})`,
        detail: `本次結算 ${settledNow.length} 注（中 ${wNow} 注，盈虧 ${pnl >= 0 ? '+' : ''}HK$${pnl.toFixed(1)}）。` +
          (changes.length ? '策略反饋調整：' + changes.join('；') + '。' : '各盤口表現平穩，維持現有紀律。'),
      });
      ledger.lessons = ledger.lessons.slice(0, 30);
    }
  }

  function runAutoCycle(matches, csvRows, recentResults, maxNewBets = 3) {
    const ledger = loadLedger();
    const settledNow = settlePending(ledger, csvRows, recentResults);
    reflectAndEvolve(ledger, settledNow);

    const strat = ledger.strategy;
    const pending = ledger.bets.filter((b) => b.status === 'PENDING');
    const todayPrefix = nowTs().slice(0, 10);
    let todayStake = ledger.bets
      .filter((b) => String(b.placedAt || '').startsWith(todayPrefix))
      .reduce((a, b) => a + Number(b.stake || 0), 0);
    const equity = ledger.cash + pending.reduce((a, b) => a + Number(b.stake || 0), 0);
    const dailyCap = Math.max(200, (equity * Number(strat.dailyCapPct || 15)) / 100);
    const existingIds = new Set(ledger.bets.filter((b) => b.status === 'PENDING' || String(b.placedAt || '').startsWith(todayPrefix)).map((b) => b.frontEndId));
    const avoidLeagues = new Set(strat.avoidLeagues || []);
    const mw = strat.marketWeights || {};

    const picks = [];
    for (const m of (matches || [])) {
      if (existingIds.has(m.id) || avoidLeagues.has(m.tournament)) continue;
      const pool = (m.allCandidates || m.candidates || []).filter((c) =>
        c && c.eligible !== false &&
        c.odds >= 1.40 && c.odds <= Number(strat.maxOdds || 3.6) &&
        c.prob >= Number(strat.minProb || 40) &&
        c.ev >= Number(strat.minEv || 2.5) && c.ev <= 16.0
      );
      let bestC = null, bestSc = -1e9;
      for (const c of pool) {
        const wM = Number(mw[c.marketType] || 1.0);
        const vigBonus = Math.max(0, (13 - (c.marketVig || 10)) * 0.12);
        const sc = (c.ev * Math.sqrt(c.prob / 100) + vigBonus) * wM;
        if (sc > bestSc) { bestSc = sc; bestC = c; }
      }
      if (bestC) picks.push({ sc: bestSc, m, c: bestC });
    }

    picks.sort((a, b) => b.sc - a.sc);
    let placedNow = 0;
    for (const { m, c } of picks.slice(0, maxNewBets)) {
      if (pending.length + placedNow >= Number(strat.maxPending || 6)) break;
      const minReq = c.marketType === 'HDC' ? HDC_MIN : 10;
      const kPct = Math.min(4.0, Math.max(0.8, Number(c.kelly || 1.0) * Number(strat.kellyScale || 1.0)));
      let stake = Math.max(minReq, Math.round(((equity * kPct) / 100) / 10) * 10);
      const remCap = dailyCap - todayStake;
      if (stake > ledger.cash || stake > remCap) {
        if (minReq <= ledger.cash && minReq <= remCap) stake = minReq;
        else continue;
      }

      ledger.bets.unshift({
        betId: 'EXP_' + Date.now() + '_' + placedNow,
        placedAt: nowTs(),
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
        stake,
        reason: `【${strat.modeLabel}】模型勝率 ${c.prob}% · EV +${c.ev}% · 抽水 ${c.marketVig || 10}%`,
        status: 'PENDING',
        resultCode: null,
        resultLabel: '待開賽 / 進行中',
        scoreStr: null,
        payout: 0,
        profit: 0,
        settledBy: null,
        settledAt: null,
        reflection: null,
      });
      ledger.cash = +(ledger.cash - stake).toFixed(2);
      todayStake += stake;
      placedNow++;
    }

    if (placedNow > 0) {
      ledger.lessons.unshift({
        at: nowTs(),
        type: 'BET',
        title: `🎯 專家巡盤出擊 · 自動落注 ${placedNow} 場`,
        detail: `按目前【${strat.modeLabel}】（EV ≥ +${strat.minEv}%、賠率 ≤ ${strat.maxOdds}）嚴選 ${placedNow} 場低抽水價值盤，總投入 HK$${ledger.bets.slice(0, placedNow).reduce((a, b) => a + b.stake, 0).toLocaleString()}。`,
      });
      ledger.lessons = ledger.lessons.slice(0, 30);
    }

    ledger.bets = ledger.bets.slice(0, 120);
    ledger.updatedAt = nowTs();
    saveLedger(ledger);
    return { ledger, settledCount: settledNow.length, placedCount: placedNow };
  }

  function manualSettleExpertBet(betId, hg, ag) {
    const ledger = loadLedger();
    const b = ledger.bets.find((x) => x.betId === betId && x.status === 'PENDING');
    if (!b) throw new Error('找不到未結算嘅專家注單');
    const h = parseInt(hg, 10), a = parseInt(ag, 10);
    if (!isFinite(h) || !isFinite(a) || h < 0 || a < 0) throw new Error('請輸入有效比數');
    const res = S.evaluateLegResult(b, h, a);
    const payout = +(b.stake * res.factor).toFixed(2);
    const profit = +(payout - b.stake).toFixed(2);
    b.status = 'SETTLED';
    b.scoreStr = `${h}-${a}`;
    b.payout = payout;
    b.profit = profit;
    b.resultCode = res.code;
    b.resultLabel = res.label;
    b.settledBy = '手動錄入賽果';
    b.settledAt = nowTs().slice(5);
    b.reflection = buildBetReflection(b);
    ledger.cash = +(ledger.cash + payout).toFixed(2);
    reflectAndEvolve(ledger, [b]);
    ledger.updatedAt = nowTs();
    saveLedger(ledger);
    return { ledger, bet: b };
  }

  async function generateAiDebrief(apiKey) {
    if (!apiKey) return { ok: false, error: '請先到「⚙️ 設定」貼上 OpenRouter 免費 API Key。' };
    if (E.getQuotaState().used >= 40) return { ok: false, error: '今日免費 AI 安全額度已達上限 (40/50)。' };
    const ledger = loadLedger();
    const st = getStats(ledger);
    const recentBets = ledger.bets.slice(0, 12).map((b) => ({
      match: `${b.home} vs ${b.away}`,
      league: b.tournament,
      sel: b.sel,
      odds: b.odds,
      ev: b.ev,
      stake: b.stake,
      status: b.status,
      result: b.resultLabel,
      profit: b.profit,
    }));

    const prompt =
      '你是香港賽馬會足球量化首席風控官，請針對「波神自主投注專家」嘅實戰帳本做深度復盤總結，用香港繁體中文只輸出純JSON物件（不要markdown）：\n' +
      'JSON 必須包含 4 個字串欄位：\n' +
      '1. headline (12-22字復盤標題)\n' +
      '2. strengths (40-75字做得最好嘅盤口、抽水或紀律亮點)\n' +
      '3. weaknesses (40-75字主要失分點、風險隱患或未結算倉位提醒)\n' +
      '4. next_action (40-75字下一階段具體調整建議，例如 EV 門檻、注碼或主打盤口)\n' +
      '專家帳本數據：\n' + JSON.stringify({ stats: { equity: st.equity, netProfit: st.netProfit, roiPct: st.roiPct, winRatePct: st.winRatePct, settledCount: st.settledCount, pendingCount: st.pendingCount }, strategy: ledger.strategy, byMarket: st.byMarket, recentBets });

    const customModel = E.getPref('openrouter_model', '').trim();
    const model = customModel || 'nvidia/nemotron-3.5-lightning:free';
    const res = await E.nativeHttp('POST', 'https://openrouter.ai/api/v1/chat/completions', {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + apiKey,
      'HTTP-Referer': 'https://boshen-fly.app',
      'X-Title': 'BoshenFly Expert Debrief v2.6',
    }, JSON.stringify({
      model,
      models: [model, 'nvidia/nemotron-3-ultra-550b-a55b:free', 'google/gemma-4-26b-a4b-it:free'],
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.25,
      max_tokens: 1200,
      reasoning: { effort: 'none' },
    }));

    if (!res.ok) return { ok: false, error: `OpenRouter 暫時未能回應 (HTTP ${res.status || '網路錯誤'})` };
    try {
      const js = JSON.parse(res.body);
      const msg = (js.choices && js.choices[0] && js.choices[0].message) || {};
      const txt = (msg.content && String(msg.content).trim()) ? msg.content : (msg.reasoning || '');
      const a = txt.indexOf('{'), b = txt.lastIndexOf('}');
      const parsed = JSON.parse(txt.slice(a, b + 1));
      if (parsed && parsed.headline && parsed.next_action) {
        ledger.aiReview = { ...parsed, model: js.model || model, at: nowTs() };
        saveLedger(ledger);
        return { ok: true, data: ledger.aiReview };
      }
      return { ok: false, error: 'AI 回傳格式不完整' };
    } catch (_) {
      return { ok: false, error: '解析 AI 復盤報告失敗' };
    }
  }

  return {
    loadLedger, saveLedger, hydrateFromCloud, resetLedger,
    getStats, runAutoCycle, manualSettleExpertBet, generateAiDebrief,
  };
})();
