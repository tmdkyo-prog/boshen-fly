/* HKJC Football AI — Full On-Device 4-Model Prediction & OpenRouter Free Engine */
window.HKJCEngine = (function () {
  const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
  const MAX_GOALS = 8;
  const KELLY_FRAC = 0.25;
  const MAX_KELLY_PCT = 5.0;
  const MIN_EV_PCT = 2.0;
  const MIN_EDGE_PCT = 1.5;

  const LEAGUE_ELO = {
    '歐洲聯賽冠軍盃': 1730, '英格蘭超級聯賽': 1680, '西班牙甲組聯賽': 1640,
    '德國甲組聯賽': 1630, '意大利甲組聯賽': 1630, '法國甲組聯賽': 1590,
    '歐霸盃': 1610, '葡萄牙超級聯賽': 1510, '荷蘭甲組聯賽': 1500,
    '土耳其超級聯賽': 1490, '英格蘭冠軍聯賽': 1480, '亞冠精英盃': 1480,
    '日本職業聯賽': 1450, '日本天皇盃': 1440, '女子西班牙甲組聯賽': 1420,
    '南韓職業聯賽': 1420, '亞冠2': 1380, '埃及超級聯賽': 1350,
    '荷蘭乙組聯賽': 1330, '英格蘭聯賽錦標': 1280
  };

  function b64DecodeUtf8(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder('utf-8').decode(bytes);
  }

  // Native HTTP bridge with Promise wrapper (works on Android WebView + browser fetch fallback)
  const pendingHttp = {};
  let httpSeq = 0;
  window.onNativeHttpResult = function (reqId, b64Json) {
    const cb = pendingHttp[reqId];
    if (!cb) return;
    delete pendingHttp[reqId];
    try {
      cb.resolve(JSON.parse(b64DecodeUtf8(b64Json)));
    } catch (e) {
      cb.resolve({ ok: false, status: 0, error: String(e) });
    }
  };

  function nativeHttp(method, url, headers = {}, body = null) {
    if (window.AndroidBridge && window.AndroidBridge.httpRequestAsync) {
      return new Promise((resolve) => {
        const reqId = 'r_' + (++httpSeq) + '_' + Date.now();
        pendingHttp[reqId] = { resolve };
        window.AndroidBridge.httpRequestAsync(reqId, method, url, JSON.stringify(headers), body || '');
      });
    }
    // Browser fallback
    const opts = { method, headers };
    if (body && (method === 'POST' || method === 'PUT')) opts.body = body;
    return fetch(url, opts)
      .then(async (r) => ({ ok: r.ok, status: r.status, body: await r.text() }))
      .catch((e) => ({ ok: false, status: 0, error: String(e) }));
  }

  function getPref(k, def = '') {
    if (window.AndroidBridge && window.AndroidBridge.getPref) return window.AndroidBridge.getPref(k, def);
    try { const v = localStorage.getItem('hkjc_' + k); return v !== null ? v : def; } catch (_) { return def; }
  }

  function setPref(k, v) {
    if (window.AndroidBridge && window.AndroidBridge.setPref) { window.AndroidBridge.setPref(k, String(v)); return; }
    try { localStorage.setItem('hkjc_' + k, String(v)); } catch (_) {}
  }

  function saveFile(name, text) {
    if (window.AndroidBridge && window.AndroidBridge.saveFile) { window.AndroidBridge.saveFile(name, text); return; }
    try { localStorage.setItem('hkjc_file_' + name, text); } catch (_) {}
  }

  function readFile(name) {
    if (window.AndroidBridge && window.AndroidBridge.readFile) return window.AndroidBridge.readFile(name) || '';
    try { return localStorage.getItem('hkjc_file_' + name) || ''; } catch (_) { return ''; }
  }

  async function readBundledAsset(name) {
    if (window.AndroidBridge && window.AndroidBridge.readAsset) {
      const txt = window.AndroidBridge.readAsset(name);
      if (txt) return txt;
    }
    try {
      const r = await fetch(name);
      if (r.ok) return await r.text();
    } catch (_) {}
    return '';
  }

  // CSV Parser supporting BOM and quoted values
  function parseCsv(text, requireTeams = true) {
    if (!text) return [];
    const clean = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const lines = [];
    let row = [], cur = '', inQ = false;
    for (let i = 0; i < clean.length; i++) {
      const ch = clean[i];
      if (inQ) {
        if (ch === '"') {
          if (clean[i + 1] === '"') { cur += '"'; i++; } else inQ = false;
        } else cur += ch;
      } else {
        if (ch === '"') inQ = true;
        else if (ch === ',') { row.push(cur); cur = ''; }
        else if (ch === '\n') { row.push(cur); if (row.length > 1) lines.push(row); row = []; cur = ''; }
        else cur += ch;
      }
    }
    if (cur.length || row.length) { row.push(cur); if (row.length > 1) lines.push(row); }
    if (lines.length < 2) return [];
    const header = lines[0].map((h) => h.trim());
    const out = [];
    for (let i = 1; i < lines.length; i++) {
      const obj = {};
      for (let j = 0; j < header.length; j++) obj[header[j]] = (lines[i][j] || '').trim();
      if (!requireTeams || (obj.HomeTeam && obj.AwayTeam)) out.push(obj);
    }
    return out;
  }

  function safeFloat(v) {
    if (v === null || v === undefined) return null;
    const s = String(v).trim();
    if (!s || s === 'nan' || s === '-' || s === 'N/A') return null;
    const n = parseFloat(s);
    return isFinite(n) && n > 0 ? n : null;
  }

  function parseAhLine(v) {
    if (v === null || v === undefined) return null;
    const s = String(v).trim();
    if (!s || s === '(/)' || s === 'nan') return null;
    const parts = s.split('/').map((x) => parseFloat(x.trim())).filter((n) => isFinite(n));
    if (!parts.length) return null;
    return parts.reduce((a, b) => a + b, 0) / parts.length;
  }

  function calcOverround(odds) {
    if (!odds.every((o) => o && o > 1)) return 0;
    return (odds.reduce((s, o) => s + 1 / o, 0) - 1) * 100;
  }

  // Exact Shin (1991/1993) de-vigging via bisection
  function devigShin(odds) {
    const inv = odds.map((o) => 1 / o);
    const s = inv.reduce((a, b) => a + b, 0);
    if (s <= 1.000001) return inv.map((x) => x / s);
    const f = (z) => {
      let sum = 0;
      for (let i = 0; i < inv.length; i++) {
        const disc = Math.max(0, z * z + 4 * (1 - z) * inv[i] * inv[i] / s);
        sum += (Math.sqrt(disc) - z) / (2 * (1 - z));
      }
      return sum - 1;
    };
    let lo = 1e-6, hi = 0.49;
    let flo = f(lo);
    for (let it = 0; it < 36; it++) {
      const mid = 0.5 * (lo + hi);
      const fm = f(mid);
      if ((flo > 0 && fm > 0) || (flo < 0 && fm < 0)) { lo = mid; flo = fm; }
      else hi = mid;
    }
    const z = 0.5 * (lo + hi);
    const p = inv.map((q) => {
      const disc = Math.max(0, z * z + 4 * (1 - z) * q * q / s);
      return (Math.sqrt(disc) - z) / (2 * (1 - z));
    });
    const ps = p.reduce((a, b) => a + b, 0);
    return p.map((x) => x / ps);
  }

  // Dixon-Coles 9x9 matrix
  function buildDcMatrix(lh, la, rho = -0.10) {
    lh = Math.max(0.2, Math.min(5.0, lh));
    la = Math.max(0.2, Math.min(5.0, la));
    const totLam = lh + la;
    if (totLam > 3.0) {
      const decay = Math.max(0.2, 1.0 - (totLam - 3.0) * 0.55);
      rho = rho * decay;
    }
    const maxNeg = -1 / Math.max(1, lh * la);
    rho = Math.max(Math.max(maxNeg * 0.9, -0.18), Math.min(0.10, rho));
    const ph = [], pa = [];
    const eh = Math.exp(-lh), ea = Math.exp(-la);
    for (let i = 0; i <= MAX_GOALS; i++) {
      ph.push(eh * Math.pow(lh, i) / FACT[i]);
      pa.push(ea * Math.pow(la, i) / FACT[i]);
    }
    const mat = [];
    let tot = 0;
    for (let i = 0; i <= MAX_GOALS; i++) {
      const r = [];
      for (let j = 0; j <= MAX_GOALS; j++) {
        let v = ph[i] * pa[j];
        if (i === 0 && j === 0) v *= Math.max(0, 1 - lh * la * rho);
        else if (i === 0 && j === 1) v *= Math.max(0, 1 + lh * rho);
        else if (i === 1 && j === 0) v *= Math.max(0, 1 + la * rho);
        else if (i === 1 && j === 1) v *= Math.max(0, 1 - rho);
        r.push(v);
        tot += v;
      }
      mat.push(r);
    }
    for (let i = 0; i <= MAX_GOALS; i++) for (let j = 0; j <= MAX_GOALS; j++) mat[i][j] /= tot;
    return mat;
  }

  function dcStatsFromMat(mat, hilLine, hdcLine, hdcH, hdcA) {
    let pH = 0, pD = 0, pA = 0, pOver = 0, pUnder = 0, btts = 0;
    const scores = [];
    for (let i = 0; i <= MAX_GOALS; i++) {
      for (let j = 0; j <= MAX_GOALS; j++) {
        const p = mat[i][j];
        if (i > j) pH += p; else if (i === j) pD += p; else pA += p;
        if (i + j > hilLine + 1e-5) pOver += p;
        else if (i + j < hilLine - 1e-5) pUnder += p;
        if (i > 0 && j > 0) btts += p;
        scores.push([i + '-' + j, p]);
      }
    }
    scores.sort((a, b) => b[1] - a[1]);
    let ah = null;
    if (hdcLine !== null && hdcH && hdcA) {
      const frac = Math.abs(hdcLine * 4) % 2;
      const lines = Math.abs(frac - 1) < 1e-3 ? [hdcLine - 0.25, hdcLine + 0.25] : [hdcLine];
      let retH = 0, retA = 0, covH = 0, covA = 0;
      const w = 1 / lines.length;
      for (const sl of lines) {
        for (let i = 0; i <= MAX_GOALS; i++) {
          for (let j = 0; j <= MAX_GOALS; j++) {
            const diff = (i - j) + sl, p = mat[i][j];
            if (diff > 1e-5) { retH += w * p * hdcH; covH += w * p; }
            else if (diff < -1e-5) { retA += w * p * hdcA; covA += w * p; }
            else { retH += w * p; retA += w * p; covH += w * p * 0.5; covA += w * p * 0.5; }
          }
        }
      }
      ah = { pH: covH, pA: covA, evH: (retH - 1) * 100, evA: (retA - 1) * 100 };
    }
    const ouDen = Math.max(1e-6, pOver + pUnder);
    return {
      probs: [pH, pD, pA],
      pOver: pOver / ouDen,
      pUnder: pUnder / ouDen,
      btts,
      topScores: scores.slice(0, 3).map(([s, p]) => [s, +(p * 100).toFixed(1)]),
      ah
    };
  }

  function fitDixonColes(shin, hilLine, hilShin, hdcLine, hdcShin, hdcH, hdcA, hp, ap) {
    const priorH = Math.max(0.45, Math.min(3.4, 0.5 * (hp.xg5 + ap.xga5) * 1.08));
    const priorA = Math.max(0.40, Math.min(3.0, 0.5 * (ap.xg5 + hp.xga5) * 0.94));
    const isRealSrc = (s) => Boolean(s) && (s.includes('Football-Data') || s.includes('ESPN-Auto'));
    const hasRealXg = isRealSrc(hp.src) && isRealSrc(ap.src);
    const pw = hasRealXg ? 0.08 : 0.02;

    const loss = (lh, la) => {
      const mat = buildDcMatrix(lh, la, -0.10);
      const st = dcStatsFromMat(mat, hilLine, hdcLine, 1.9, 1.9);
      const l1 = Math.pow(st.probs[0] - shin[0], 2) + Math.pow(st.probs[1] - shin[1], 2) + Math.pow(st.probs[2] - shin[2], 2);
      const l2 = Math.pow(st.pOver - hilShin[0], 2);
      const l3 = (st.ah && hdcShin) ? Math.pow(st.ah.pH - hdcShin[0], 2) : 0;
      const lp = pw * (Math.pow(lh - priorH, 2) + Math.pow(la - priorA, 2));
      return 3.0 * l1 + 1.8 * l2 + 1.5 * l3 + lp;
    };

    let lh = 1.45, la = 1.15;
    let best = loss(lh, la);
    let step = 0.40;
    for (let it = 0; it < 45; it++) {
      let improved = false;
      for (const [dh, da] of [[step, 0], [-step, 0], [0, step], [0, -step], [step, -step], [-step, step], [step, step], [-step, -step]]) {
        const nh = Math.max(0.25, Math.min(4.4, lh + dh));
        const na = Math.max(0.25, Math.min(4.0, la + da));
        const v = loss(nh, na);
        if (v < best - 1e-8) { best = v; lh = nh; la = na; improved = true; }
      }
      if (!improved) step *= 0.55;
      if (step < 0.004) break;
    }
    const mat = buildDcMatrix(lh, la, -0.10);
    const st = dcStatsFromMat(mat, hilLine, hdcLine, hdcH, hdcA);
    return {
      lh: +lh.toFixed(2), la: +la.toFixed(2),
      totalGoals: +(lh + la).toFixed(2),
      probs: st.probs, pOver: st.pOver, pUnder: st.pUnder,
      btts: st.btts, topScores: st.topScores, ah: st.ah
    };
  }

  function predictEloFormXg(hp, ap) {
    const formDiff = hp.form5 - ap.form5;
    const xgDiff = (hp.xg5 - hp.xga5) - (ap.xg5 - ap.xga5);
    const restDiff = Math.max(-7, Math.min(7, (hp.rest || 6) - (ap.rest || 6)));
    const eff = (hp.elo + 60 - ap.elo) + 28 * formDiff + 45 * xgDiff + 3 * restDiff;
    const expH = 1 / (1 + Math.pow(10, -eff / 400));
    const gap = Math.abs(eff) / 400;
    const pD = Math.max(0.10, Math.min(0.31, 0.285 * Math.exp(-1.15 * Math.pow(gap, 1.6))));
    const pH = Math.max(0.03, Math.min(0.92 - pD, expH - 0.5 * pD));
    const pA = Math.max(0.03, 1 - pH - pD);
    const s = pH + pD + pA;
    return [pH / s, pD / s, pA / s];
  }

  function predictCalibratedML(weights, shin, hilLine, hilShin, hdcLine, hp, ap) {
    if (!weights || !weights.coef) return shin.slice();
    const ouP = hilLine === 2.5 ? hilShin[0] : (hilLine > 2.5 ? Math.min(0.85, hilShin[0] + 0.15) : Math.max(0.20, hilShin[0] - 0.15));
    const ahL = hdcLine !== null ? hdcLine : (0.45 - shin[0]) * 2.5;
    const xgDiff = (hp.xg5 - hp.xga5) - (ap.xg5 - ap.xga5);
    const x = [
      shin[0], shin[1], shin[2], ouP, ahL,
      hp.elo - ap.elo, hp.form5, ap.form5, hp.form5 - ap.form5,
      hp.xg5, hp.xga5, ap.xg5, ap.xga5, xgDiff, (hp.rest || 6) - (ap.rest || 6)
    ];
    const xs = x.map((v, i) => (v - weights.mean[i]) / (weights.scale[i] || 1));
    const logits = [0, 1, 2].map((c) => {
      let s = weights.intercept[c];
      for (let i = 0; i < xs.length; i++) s += weights.coef[c][i] * xs[i];
      return s;
    });
    const m = Math.max(...logits);
    const ex = logits.map((v) => Math.exp(v - m));
    const es = ex.reduce((a, b) => a + b, 0);
    return ex.map((v) => v / es);
  }

  // Model 5: Cross-Market Low-Vig AH/OU Skellam Inverse Model (derives 1X2 purely from sharp HDC + HIL)
  function predictAhOuSkellam(shin, hdcLine, hdcShin, hilLine, hilShin) {
    if (hdcLine === null || !hdcShin) return shin.slice();
    // Solve implied total goals from HIL line & Over prob
    const totalG = Math.max(1.35, Math.min(4.6, hilLine + (hilShin[0] - 0.5) * 1.15));
    // Solve implied goal difference (Home - Away) from HDC line & Home cover prob
    // Note: hdcLine < 0 means Home gives goals, so expected diff ~ -hdcLine + oddsTilt
    const diffG = Math.max(-2.6, Math.min(2.6, -hdcLine + (hdcShin[0] - 0.5) * 0.85));
    const muH = Math.max(0.30, Math.min(3.8, (totalG + diffG) / 2));
    const muA = Math.max(0.30, Math.min(3.8, (totalG - diffG) / 2));
    const mat = buildDcMatrix(muH, muA, -0.09);
    let pH = 0, pD = 0, pA = 0;
    for (let i = 0; i <= MAX_GOALS; i++) {
      for (let j = 0; j <= MAX_GOALS; j++) {
        if (i > j) pH += mat[i][j];
        else if (i === j) pD += mat[i][j];
        else pA += mat[i][j];
      }
    }
    const s = Math.max(1e-6, pH + pD + pA);
    return [pH / s, pD / s, pA / s];
  }

  // Model 6: Bayesian Smart-Money Steam & Attack/Defense Mismatch Momentum Model
  function predictSteamMomentum(shin, deltaH, deltaA, hp, ap, bothReal) {
    const eps = 1e-4;
    const steamShiftH = Math.max(-0.22, Math.min(0.22, (deltaH || 0) * 0.045));
    const steamShiftA = Math.max(-0.22, Math.min(0.22, (deltaA || 0) * 0.045));
    let mismatchH = 0, mismatchA = 0;
    if (bothReal) {
      const attEdgeH = (hp.xg5 - 1.35) + (ap.xga5 - 1.35);
      const attEdgeA = (ap.xg5 - 1.35) + (hp.xga5 - 1.35);
      const restEdge = Math.max(-4, Math.min(4, (hp.rest || 6) - (ap.rest || 6))) * 0.015;
      mismatchH = Math.max(-0.18, Math.min(0.18, (attEdgeH - attEdgeA) * 0.12 + restEdge));
      mismatchA = -mismatchH;
    }
    const raw = [
      Math.max(eps, shin[0]) * Math.exp(steamShiftH + mismatchH),
      Math.max(eps, shin[1]) * Math.exp(-0.25 * Math.abs(steamShiftH - steamShiftA)),
      Math.max(eps, shin[2]) * Math.exp(steamShiftA + mismatchA),
    ];
    const s = raw[0] + raw[1] + raw[2];
    return [raw[0] / s, raw[1] / s, raw[2] / s];
  }

  // Model 7: Negative Binomial (Overdispersed Fat-Tail) Goal Distribution Model
  // Captures blowout/chaotic match variance that standard Poisson underestimates
  function nbPmf(lam, alpha) {
    const r = 1 / Math.max(0.02, alpha);
    const p = r / (r + lam);
    const out = [Math.pow(p, r)];
    for (let k = 1; k <= MAX_GOALS; k++) {
      out.push(out[k - 1] * ((r + k - 1) / k) * (1 - p));
    }
    const s = out.reduce((a, b) => a + b, 0);
    return out.map((x) => x / Math.max(1e-9, s));
  }

  function predictNegBin(lh, la, eloGap) {
    // Higher overdispersion for high-tempo matches or large Elo mismatches
    const alpha = Math.min(0.32, 0.10 + Math.max(0, (lh + la - 2.4) * 0.04) + Math.min(0.08, Math.abs(eloGap || 0) / 3000));
    const ph = nbPmf(Math.max(0.25, lh), alpha);
    const pa = nbPmf(Math.max(0.25, la), alpha);
    let pH = 0, pD = 0, pA = 0;
    for (let i = 0; i <= MAX_GOALS; i++) {
      for (let j = 0; j <= MAX_GOALS; j++) {
        const pr = ph[i] * pa[j];
        if (i > j) pH += pr;
        else if (i === j) pD += pr;
        else pA += pr;
      }
    }
    const s = Math.max(1e-6, pH + pD + pA);
    return [pH / s, pD / s, pA / s];
  }

  // Model 8: Cross-Pool Structural Model (infers 1X2 strength from HKJC HHA + FHA pools)
  function predictCrossPool(shin, hhaLine, hhaH, hhaD, hhaA, fhaH, fhaD, fhaA) {
    let pH = shin[0], pD = shin[1], pA = shin[2];
    let weightSum = 1.0;

    // Signal A: HHA (European Handicap -1 or +1) structural margin signal
    if (hhaLine !== null && hhaH && hhaD && hhaA && Math.abs(hhaLine) === 1) {
      const hs = devigShin([hhaH, hhaD, hhaA]);
      if (hhaLine === -1) {
        // Home -1: Home Win = HHA-H (win by 2+) + HHA-D (win by 1)
        const implH = Math.min(0.92, hs[0] + hs[1]);
        const rem = Math.max(0.08, 1 - implH);
        const daRatio = shin[1] / Math.max(0.05, shin[1] + shin[2]);
        pH += 0.9 * implH;
        pD += 0.9 * rem * daRatio;
        pA += 0.9 * rem * (1 - daRatio);
        weightSum += 0.9;
      } else if (hhaLine === 1) {
        // Home +1: Away Win = HHA-A (away win by 2+) + HHA-D (away win by 1)
        const implA = Math.min(0.92, hs[2] + hs[1]);
        const rem = Math.max(0.08, 1 - implA);
        const hdRatio = shin[0] / Math.max(0.05, shin[0] + shin[1]);
        pA += 0.9 * implA;
        pH += 0.9 * rem * hdRatio;
        pD += 0.9 * rem * (1 - hdRatio);
        weightSum += 0.9;
      }
    }

    // Signal B: FHA (Half-Time 1X2) early-dominance structural signal
    if (fhaH && fhaD && fhaA) {
      const fs = devigShin([fhaH, fhaD, fhaA]);
      // Map HT dominance to FT tilt: higher HT H/(H+A) edge shifts FT probabilities
      const htEdge = (fs[0] - fs[2]) * 0.35;
      const ftH = Math.max(0.04, Math.min(0.90, shin[0] + htEdge * 0.22));
      const ftA = Math.max(0.04, Math.min(0.90, shin[2] - htEdge * 0.22));
      const ftD = Math.max(0.08, 1 - ftH - ftA);
      const fsSum = ftH + ftD + ftA;
      pH += 0.55 * (ftH / fsSum);
      pD += 0.55 * (ftD / fsSum);
      pA += 0.55 * (ftA / fsSum);
      weightSum += 0.55;
    }

    const out = [pH / weightSum, pD / weightSum, pA / weightSum];
    const s = out[0] + out[1] + out[2];
    return [out[0] / s, out[1] / s, out[2] / s];
  }

  function kellyPct(p, o) {
    if (!o || o <= 1 || p <= 0) return 0;
    const b = o - 1;
    const k = (p * b - (1 - p)) / b;
    if (k <= 0) return 0;
    return +Math.min(MAX_KELLY_PCT, k * KELLY_FRAC * 100).toFixed(2);
  }

  function ahLabel(line, side) {
    if (Math.abs(line) < 1e-6) return side === 'H' ? '主平手 (0)' : '客平手 (0)';
    const sign = line > 0 ? '+' : '';
    if (side === 'H') return line < 0 ? `主讓球 (${line})` : `主受讓 (${sign}${line})`;
    const opp = -line, os = opp > 0 ? '+' : '';
    return opp > 0 ? `客受讓 (${os}${opp})` : `客讓球 (${opp})`;
  }

  function builtinCommentary(m) {
    const hp = m.hp, ap = m.ap, bb = m.bestBet;
    const eloDiff = Math.round(hp.elo - ap.elo);
    const xgEdge = +(((hp.xg5 - hp.xga5) - (ap.xg5 - ap.xga5)).toFixed(2));
    const goalTxt = `預期入球 主${m.dc.lh} : 客${m.dc.la}（共 ${m.dc.totalGoals} 球）`;
    let tac = '';
    if (hp.src === 'Market-Implied Prior' && ap.src === 'Market-Implied Prior') {
      tac = `此聯賽缺獨立xG樣本，主要依馬會盤口推算；${goalTxt}。`;
    } else {
      const et = eloDiff > 25 ? `主隊Elo領先${eloDiff}分` : (eloDiff < -25 ? `客隊Elo領先${-eloDiff}分` : '雙方Elo接近');
      const xt = xgEdge > 0.35 ? `主淨xG佔優+${xgEdge}` : (xgEdge < -0.35 ? `客淨xG佔優+${Math.abs(xgEdge)}` : '攻守xG均勢');
      tac = `${et}，${xt}；近況(${hp.form_str} vs ${ap.form_str})，${goalTxt}。`;
    }
    let oddsLogic = '';
    if (m.directionConflict && m.conflictNote) {
      oddsLogic = `${m.conflictNote}；${bb.sel} @ ${bb.odds} 呈 ${bb.ev >= 0 ? '+' : ''}${bb.ev}% 期望值。`;
    } else if (m.isValue && bb) {
      const vNote = m.hdcVig > 0 ? `HDC抽水(${m.hdcVig}%)遠低於HAD(${m.hadVig}%)` : `結構上較HAD(${m.hadVig}%)更佳`;
      oddsLogic = `${bb.sel} @ ${bb.odds} 呈 +${bb.ev}% 正期望值（模型勝率${bb.prob}% > 隱含${bb.imp}%），${vNote}。`;
    } else if (Math.abs(m.fundDiffH) >= 8) {
      oddsLogic = `Elo/xG基本面與市場出現 ${Math.abs(m.fundDiffH).toFixed(1)}% 偏差（數據更撐${m.fundDiffH > 0 ? '主勝' : '客隊'}），早盤：${m.steam}。`;
    } else {
      oddsLogic = `4大模型共識度 ${m.consensus}%，馬會盤口與泊松分佈吻合；${m.bestVigMarket} 抽水最低。`;
    }
    const risk = m.directionConflict
      ? `⚠️ 屬逆盤／分歧場次（共識${m.consensus}%），切忌盲追主客和，建議嚴守讓球/大細凱利注碼。`
      : (m.intel && m.intel.riskFlags && m.intel.riskFlags.length
        ? `⚠️ 情報雷達偵測到傷停／新聞訊號 (${m.intel.riskFlags.slice(0, 2).join(', ')})，落注前請先閱情報明細。`
        : (m.consensus < 72
          ? `模型意見分歧（共識${m.consensus}%），建議小注或觀望。`
          : (m.steam !== '平穩' ? `留意早盤異動（${m.steam}），臨場睇正選名單。` : `提防次熱波膽 ${m.dc.topScores[1]?.[0] || '1-1'} (${m.dc.topScores[1]?.[1] || ''}%），嚴守凱利注碼。`)));
    const verdict = m.isValue && bb ? `${bb.sel} (EV+${bb.ev}%)` : (m.tier === 'S' || m.tier === 'A' ? `${m.primary} (${m.tier}級首選)` : `${m.lean} (小注)`);
    return { tactical_summary: tac, odds_logic: oddsLogic, risk_warning: risk, ai_verdict: verdict, source: 'builtin_quant' };
  }

  function buildOverview(matches) {
    const vals = matches.filter((m) => m.isValue).sort((a, b) => b.bestBet.ev - a.bestBet.ev);
    const sCnt = matches.filter((m) => m.tier === 'S').length;
    const avgHad = (matches.reduce((s, m) => s + m.hadVig, 0) / Math.max(1, matches.length)).toFixed(1);
    const hdcs = matches.filter((m) => m.hdcVig > 0);
    const avgHdc = hdcs.length ? (hdcs.reduce((s, m) => s + m.hdcVig, 0) / hdcs.length).toFixed(1) : '-';
    const topStr = vals.slice(0, 3).map((m) => `${m.home}vs${m.away}(${m.bestBet.sel} +${m.bestBet.ev}%)`).join('、');
    return `今日分析 ${matches.length} 場馬會賽事，找到 ${vals.length} 場正期望值（+EV）機會及 ${sCnt} 場 S 級高共識主導盤。馬會讓球盤平均抽水 ${avgHdc}%，比主客和 ${avgHad}% 省近一半。` + (topStr ? `焦點價值盤：${topStr}。` : '');
  }

  function americanToDec(val) {
    if (val === null || val === undefined || val === '') return null;
    const s = String(val).trim().toUpperCase();
    if (s === 'EVEN' || s === 'EV') return 2.0;
    const n = parseFloat(s);
    if (!isFinite(n) || n === 0) return null;
    if (Math.abs(n) < 50 && n > 1.0) return +n.toFixed(3);
    return n > 0 ? +(1 + n / 100).toFixed(3) : +(1 + 100 / Math.abs(n)).toFixed(3);
  }

  function analyzeAll(rows, earlyRows, bundle, aiOverlay, matchIntelMap) {
    const earlyMap = {};
    (earlyRows || []).forEach((r) => {
      const k = r.MatchID || r.FrontEndID;
      if (k) earlyMap[k] = r;
    });
    const intelByFid = (matchIntelMap && matchIntelMap.byFrontEndId) ? matchIntelMap.byFrontEndId : (matchIntelMap || {});
    const teamDb = (bundle && bundle.team_db) || {};
    const weights = (bundle && bundle.model_weights) || null;
    const matches = [];

    for (const r of rows) {
      // 1. Strict Pre-Match Gate: exclude IN-PLAY (走地波), finished, cancelled, or scored matches from pre-match 4-model AI
      const stUp = String(r.Status || 'PREEVENT').toUpperCase().trim();
      const hasScore = Boolean(r.Score && String(r.Score).trim() && String(r.Score).trim() !== '-');
      if (hasScore) continue;
      if (stUp && !stUp.includes('PRE') && stUp !== 'OPEN' && stUp !== 'SELLING') continue;

      const hadH = safeFloat(r.HAD_H), hadD = safeFloat(r.HAD_D), hadA = safeFloat(r.HAD_A);
      if (!hadH || !hadD || !hadA) continue;
      // Extra guard: extreme in-play blowout odds (e.g. 1.01 or 70.0) are never valid pre-match lines
      if (Math.min(hadH, hadD, hadA) <= 1.04 || Math.max(hadH, hadD, hadA) >= 35) continue;

      const tour = r.Tournament || '';
      const baseElo = LEAGUE_ELO[tour] || 1450;
      const hp = teamDb[r.HomeTeam] || { en: r.HomeTeam, elo: baseElo, form5: 1.35, xg5: 1.35, xga5: 1.35, rest: 7, form_str: 'N/A', src: 'Market-Implied Prior' };
      const ap = teamDb[r.AwayTeam] || { en: r.AwayTeam, elo: baseElo, form5: 1.35, xg5: 1.35, xga5: 1.35, rest: 7, form_str: 'N/A', src: 'Market-Implied Prior' };
      const fid = r.FrontEndID || r.MatchID;
      const intel = intelByFid[fid] || null;
      // Enrich missing form strings with live ESPN lastFive if available
      if (intel && intel.lastFive) {
        if ((!hp.form_str || hp.form_str === 'N/A') && intel.lastFive.homeStr) hp.form_str = intel.lastFive.homeStr;
        if ((!ap.form_str || ap.form_str === 'N/A') && intel.lastFive.awayStr) ap.form_str = intel.lastFive.awayStr;
      }

      const shin = devigShin([hadH, hadD, hadA]);
      const hadVig = +calcOverround([hadH, hadD, hadA]).toFixed(1);
      const hdcLine = parseAhLine(r.HDC_Line);
      const hdcH = safeFloat(r.HDC_H), hdcA = safeFloat(r.HDC_A);
      const hdcVig = (hdcLine !== null && hdcH && hdcA) ? +calcOverround([hdcH, hdcA]).toFixed(1) : 0;
      const hdcShin = hdcVig > 0 ? devigShin([hdcH, hdcA]) : null;
      const hilLine = safeFloat(r.HIL_Line) || 2.5;
      const hilHi = safeFloat(r.HIL_High), hilLo = safeFloat(r.HIL_Low);
      const hilVig = (hilHi && hilLo) ? +calcOverround([hilHi, hilLo]).toFixed(1) : 0;
      const hilShin = hilVig > 0 ? devigShin([hilHi, hilLo]) : [0.5, 0.5];

      const vigs = [['主客和 HAD', hadVig]];
      if (hdcVig > 0) vigs.push(['讓球盤 HDC', hdcVig]);
      if (hilVig > 0) vigs.push(['入球大細 HIL', hilVig]);
      vigs.sort((a, b) => a[1] - b[1]);
      const bestVigMarket = `${vigs[0][0]} (${vigs[0][1]}%)`;

      // Early vs Current movement
      let steam = '平穩', earlyHad = null, deltaH = 0, deltaA = 0;
      const er = earlyMap[r.MatchID || r.FrontEndID];
      if (er) {
        const eh = safeFloat(er.HAD_H), ed = safeFloat(er.HAD_D), ea = safeFloat(er.HAD_A);
        if (eh && ed && ea) {
          earlyHad = [eh, ed, ea];
          const eshin = devigShin([eh, ed, ea]);
          deltaH = +((shin[0] - eshin[0]) * 100).toFixed(2);
          deltaA = +((shin[2] - eshin[2]) * 100).toFixed(2);
          if (deltaH >= 1.5) steam = `主勝熱錢落飛 (+${deltaH.toFixed(1)}%)`;
          else if (deltaA >= 1.5) steam = `客勝熱錢落飛 (+${deltaA.toFixed(1)}%)`;
          else if (deltaH <= -1.5) steam = `主勝升水走資 (${deltaH.toFixed(1)}%)`;
          else if (Math.abs(deltaH) >= 0.4 || Math.abs(deltaA) >= 0.4) {
            steam = hadH < eh ? `主微跌 (${eh}→${hadH})` : (hadA < ea ? `客微跌 (${ea}→${hadA})` : '微調');
          }
        }
      }

      const dc = fitDixonColes(shin, hilLine, hilShin, hdcLine, hdcShin, hdcH, hdcA, hp, ap);
      const eloP = predictEloFormXg(hp, ap);
      const mlP = predictCalibratedML(weights, shin, hilLine, hilShin, hdcLine, hp, ap);
      const skellamP = predictAhOuSkellam(shin, hdcLine, hdcShin, hilLine, hilShin);

      const bothReal = hp.src !== 'Market-Implied Prior' && ap.src !== 'Market-Implied Prior';
      const anyReal = hp.src !== 'Market-Implied Prior' || ap.src !== 'Market-Implied Prior';
      const steamP = predictSteamMomentum(shin, deltaH, deltaA, hp, ap, bothReal);
      const negbinP = predictNegBin(dc.lh, dc.la, hp.elo - ap.elo);
      const crosspoolP = predictCrossPool(
        shin, parseAhLine(r.HHA_Line), safeFloat(r.HHA_H), safeFloat(r.HHA_D), safeFloat(r.HHA_A),
        safeFloat(r.FHA_H), safeFloat(r.FHA_D), safeFloat(r.FHA_A)
      );
      const w = getEffectiveWeights(anyReal, bothReal);

      // 2. 8-Model Log-Odds / Geometric Probability Pooling + Bayesian Market-Anchor Shrinkage
      const eps = 1e-4;
      const mods = [shin, dc.probs, eloP, mlP, skellamP, steamP, negbinP, crosspoolP];
      const geoRaw = [0, 1, 2].map((i) => Math.exp(
        mods.reduce((acc, m, k) => acc + w[k] * Math.log(Math.max(eps, m[i])), 0)
      ));
      const geoSum = geoRaw.reduce((a, b) => a + b, 0);
      let ens = geoRaw.map((x) => x / geoSum);

      // Anchor shrinkage: tighter when league lacks independent xG/Elo data
      const maxRelDev = bothReal ? 0.20 : (anyReal ? 0.14 : 0.08);
      const maxAbsDev = bothReal ? 0.085 : (anyReal ? 0.055 : 0.032);
      ens = [0, 1, 2].map((i) => {
        const s = shin[i];
        const lo = Math.max(0.005, Math.max(s * (1 - maxRelDev), s - maxAbsDev));
        const hi = Math.min(0.98, Math.min(s * (1 + maxRelDev), s + maxAbsDev));
        return Math.max(lo, Math.min(hi, ens[i]));
      });
      // v4.0 International Sharp Bookmaker Calibration (DraftKings / bet365 fair probabilities)
      const intl = intel && intel.intlOdds;
      if (intl && intl.pH && intl.pD && intl.pA) {
        const intlArr = [intl.pH, intl.pD, intl.pA];
        ens = [0, 1, 2].map((i) => 0.88 * ens[i] + 0.12 * intlArr[i]);
      }
      const esum = ens.reduce((a, b) => a + b, 0);
      ens = ens.map((x) => x / esum);

      const order = [0, 1, 2].sort((a, b) => ens[b] - ens[a]);
      const topIdx = order[0], secIdx = order[1];
      const topP = ens[topIdx];
      const agree = mods.filter((m) => m.indexOf(Math.max(...m)) === topIdx).length;
      const meanT = mods.reduce((s, m) => s + m[topIdx], 0) / mods.length;
      const stdT = Math.sqrt(mods.reduce((s, m) => s + Math.pow(m[topIdx] - meanT, 2), 0) / mods.length);
      const uncertainty = +Math.min(1, stdT / 0.18).toFixed(2);
      const consensus = +Math.max(0, Math.min(100, (agree / mods.length) * 70 + (1 - Math.min(stdT, 0.25) / 0.25) * 30)).toFixed(1);

      const names1x2 = ['主勝', '和局', '客勝'];
      const primary = names1x2[topIdx];
      let lean = primary;
      if (ens[topIdx] - ens[secIdx] < 0.07) {
        const dcMap = { '01': '主/和 (1X)', '10': '主/和 (1X)', '02': '主/客 (12)', '20': '主/客 (12)', '12': '和/客 (X2)', '21': '和/客 (X2)' };
        lean = `${primary} (雙選 ${dcMap['' + topIdx + secIdx]})`;
      }

      // 3. Institutional Value-Bet Eligibility Gate & Risk-Adjusted Quality Score
      const scoreCand = (c) => {
        let eligible = true;
        let rejectReason = '';
        const maxOdds = c.side === 'D' ? 3.80 : 4.50;
        const minProb = c.side === 'D' ? 30.0 : 34.0;
        const relRatio = c.imp > 0 ? (c.prob / c.imp) : 99;

        if (c.odds < 1.35 || c.odds > maxOdds) {
          eligible = false; rejectReason = `賠率超出穩健區間 (1.35~${maxOdds})`;
        } else if (c.prob < minProb) {
          eligible = false; rejectReason = `模型勝率過低 (<${minProb}%)`;
        } else if (c.ev > 18.0 || relRatio > 1.25) {
          eligible = false; rejectReason = '偏離市場過大（疑似資訊差／陣容異動）';
        } else if (c.marketType === 'HAD' && topIdx === 0 && topP >= 0.45 && c.side === 'A') {
          eligible = false; rejectReason = '與主勝方向矛盾（禁推冷門客勝）';
        } else if (c.marketType === 'HAD' && topIdx === 2 && topP >= 0.45 && c.side === 'H') {
          eligible = false; rejectReason = '與客勝方向矛盾（禁推冷門主勝）';
        }

        c.eligible = eligible;
        c.rejectReason = rejectReason;
        // Apply Uncertainty Kelly Haircut: high model dispersion shrinks Kelly stake by up to 40%
        if (c.kelly > 0 && uncertainty > 0) {
          c.kelly = +(c.kelly * (1 - 0.40 * uncertainty)).toFixed(2);
        }
        // Risk-adjusted ranking: rewards Kelly log-growth, reasonable EV, high hit rate, low vig
        c.qualityScore = +(
          (eligible ? 100 : -100) +
          (c.kelly || 0) * 2.2 +
          Math.max(-20, Math.min(c.ev, 14)) * 0.55 +
          (c.prob >= 48 ? 2.5 : (c.prob >= 40 ? 1.0 : 0)) -
          (c.marketVig || 0) * 0.15
        ).toFixed(2);
        return c;
      };

      // Candidates across HAD, HDC, HIL (main 90m markets)
      const cands = [];
      [['主勝 HAD-H', hadH, 0, 'H'], ['和局 HAD-D', hadD, 1, 'D'], ['客勝 HAD-A', hadA, 2, 'A']].forEach(([sel, od, idx, side]) => {
        const pm = ens[idx], pr = 1 / od;
        cands.push(scoreCand({ market: '主客和', marketType: 'HAD', side, line: 0, sel, odds: od, marketVig: hadVig, prob: +(pm * 100).toFixed(1), imp: +(pr * 100).toFixed(1), ev: +((pm * od - 1) * 100).toFixed(2), edge: +((pm - pr) * 100).toFixed(2), kelly: kellyPct(pm, od) }));
      });

      if (hdcLine !== null && hdcH && hdcA && dc.ah) {
        const tilt = anyReal ? Math.max(-0.025, Math.min(0.025, (eloP[0] - shin[0]) * 0.18)) : 0;
        const pAhH = Math.max(0.05, Math.min(0.95, dc.ah.pH + tilt));
        const pAhA = 1 - pAhH;
        cands.push(scoreCand({ market: '讓球盤', marketType: 'HDC', side: 'H', line: hdcLine, sel: 'HDC ' + ahLabel(hdcLine, 'H'), odds: hdcH, marketVig: hdcVig, prob: +(pAhH * 100).toFixed(1), imp: +(100 / hdcH).toFixed(1), ev: +(dc.ah.evH + tilt * 100).toFixed(2), edge: +((pAhH - 1 / hdcH) * 100).toFixed(2), kelly: kellyPct(pAhH, hdcH) }));
        cands.push(scoreCand({ market: '讓球盤', marketType: 'HDC', side: 'A', line: hdcLine, sel: 'HDC ' + ahLabel(hdcLine, 'A'), odds: hdcA, marketVig: hdcVig, prob: +(pAhA * 100).toFixed(1), imp: +(100 / hdcA).toFixed(1), ev: +(dc.ah.evA - tilt * 100).toFixed(2), edge: +((pAhA - 1 / hdcA) * 100).toFixed(2), kelly: kellyPct(pAhA, hdcA) }));
      }

      if (hilHi && hilLo) {
        let pO = dc.pOver;
        if (bothReal) {
          const shift = Math.max(-0.02, Math.min(0.02, ((hp.xg5 + ap.xg5) - dc.totalGoals) * 0.04));
          pO = Math.max(0.05, Math.min(0.95, pO + shift));
        }
        // v4.0 International O/U & Last-5 real goal trend alignment
        if (intl && intl.ouLine != null && Math.abs(intl.ouLine - hilLine) < 0.05 && intl.pOver) {
          pO = Math.max(0.05, Math.min(0.95, 0.82 * pO + 0.18 * intl.pOver));
        }
        if (intel && intel.lastFive && intel.lastFive.homeAvgGf != null && intel.lastFive.awayAvgGf != null) {
          const l5Tot = 0.5 * ((intel.lastFive.homeAvgGf + intel.lastFive.awayAvgGa) + (intel.lastFive.awayAvgGf + intel.lastFive.homeAvgGa));
          const l5Shift = Math.max(-0.025, Math.min(0.025, (l5Tot - dc.totalGoals) * 0.03));
          pO = Math.max(0.05, Math.min(0.95, pO + l5Shift));
        }
        const pU = 1 - pO;
        cands.push(scoreCand({ market: '入球大細', marketType: 'HIL', side: 'OVER', line: hilLine, sel: `入球大 Over ${hilLine}`, odds: hilHi, marketVig: hilVig, prob: +(pO * 100).toFixed(1), imp: +(100 / hilHi).toFixed(1), ev: +((pO * hilHi - 1) * 100).toFixed(2), edge: +((pO - 1 / hilHi) * 100).toFixed(2), kelly: kellyPct(pO, hilHi) }));
        cands.push(scoreCand({ market: '入球大細', marketType: 'HIL', side: 'UNDER', line: hilLine, sel: `入球細 Under ${hilLine}`, odds: hilLo, marketVig: hilVig, prob: +(pU * 100).toFixed(1), imp: +(100 / hilLo).toFixed(1), ev: +((pU * hilLo - 1) * 100).toFixed(2), edge: +((pU - 1 / hilLo) * 100).toFixed(2), kelly: kellyPct(pU, hilLo) }));
      }

      // v2.0 Extra HKJC Markets: FHA (半場主客和) & CHL (角球大細) + v4.0 FHL (半場入球大細) & FTS (第一隊入球)
      const htMat = buildDcMatrix(dc.lh * 0.44, dc.la * 0.44, -0.14);
      const fhaCands = [];
      const fhaH = safeFloat(r.FHA_H), fhaD = safeFloat(r.FHA_D), fhaA = safeFloat(r.FHA_A);
      const fhaVig = (fhaH && fhaD && fhaA) ? +calcOverround([fhaH, fhaD, fhaA]).toFixed(1) : 0;
      if (fhaVig > 0) {
        const fhaShin = devigShin([fhaH, fhaD, fhaA]);
        const htSt = dcStatsFromMat(htMat, 1.5, null, null, null);
        // Geometric blend for FHA too (avoid longshot inflation)
        const fhaGeo = [0, 1, 2].map((i) => Math.exp(0.62 * Math.log(Math.max(eps, fhaShin[i])) + 0.38 * Math.log(Math.max(eps, htSt.probs[i]))));
        const fSum = fhaGeo.reduce((a, b) => a + b, 0);
        const fP = fhaGeo.map((x) => x / fSum);
        [['半場主勝 FHA-H', fhaH, 0, 'H'], ['半場和局 FHA-D', fhaD, 1, 'D'], ['半場客勝 FHA-A', fhaA, 2, 'A']].forEach(([sel, od, idx, side]) => {
          const pm = fP[idx], pr = 1 / od;
          fhaCands.push(scoreCand({ market: '半場主客和', marketType: 'FHA', side, line: 0, sel, odds: od, marketVig: fhaVig, prob: +(pm * 100).toFixed(1), imp: +(pr * 100).toFixed(1), ev: +((pm * od - 1) * 100).toFixed(2), edge: +((pm - pr) * 100).toFixed(2), kelly: kellyPct(pm, od) }));
        });
      }

      const fhlCands = [];
      const fhlLine = parseAhLine(r.FHL_Line);
      const fhlHi = safeFloat(r.FHL_High), fhlLo = safeFloat(r.FHL_Low);
      const fhlVig = (fhlLine !== null && fhlHi && fhlLo) ? +calcOverround([fhlHi, fhlLo]).toFixed(1) : 0;
      if (fhlVig > 0) {
        const fhlShin = devigShin([fhlHi, fhlLo]);
        const frac = Math.abs(fhlLine * 4) % 2;
        const subLines = Math.abs(frac - 1) < 1e-3 ? [fhlLine - 0.25, fhlLine + 0.25] : [fhlLine];
        let pO = 0, pU = 0;
        const wSub = 1 / subLines.length;
        for (const sl of subLines) {
          for (let i = 0; i <= MAX_GOALS; i++) {
            for (let j = 0; j <= MAX_GOALS; j++) {
              const tot = i + j;
              if (tot > sl + 1e-5) pO += wSub * htMat[i][j];
              else if (tot < sl - 1e-5) pU += wSub * htMat[i][j];
            }
          }
        }
        const dcFhlO = pO / Math.max(1e-6, pO + pU);
        const blendFhlO = Math.max(0.08, Math.min(0.92, 0.58 * fhlShin[0] + 0.42 * dcFhlO));
        const blendFhlU = 1 - blendFhlO;
        const fhlLbl = r.FHL_Line || String(fhlLine);
        fhlCands.push(scoreCand({ market: '半場大細', marketType: 'FHL', side: 'OVER', line: fhlLine, lineRaw: fhlLbl, sel: `半場大 Over ${fhlLbl}`, odds: fhlHi, marketVig: fhlVig, prob: +(blendFhlO * 100).toFixed(1), imp: +(100 / fhlHi).toFixed(1), ev: +((blendFhlO * fhlHi - 1) * 100).toFixed(2), edge: +((blendFhlO - 1 / fhlHi) * 100).toFixed(2), kelly: kellyPct(blendFhlO, fhlHi) }));
        fhlCands.push(scoreCand({ market: '半場大細', marketType: 'FHL', side: 'UNDER', line: fhlLine, lineRaw: fhlLbl, sel: `半場細 Under ${fhlLbl}`, odds: fhlLo, marketVig: fhlVig, prob: +(blendFhlU * 100).toFixed(1), imp: +(100 / fhlLo).toFixed(1), ev: +((blendFhlU * fhlLo - 1) * 100).toFixed(2), edge: +((blendFhlU - 1 / fhlLo) * 100).toFixed(2), kelly: kellyPct(blendFhlU, fhlLo) }));
      }

      const chlCands = [];
      const chlLine = safeFloat(r.CHL_Line);
      const chlHi = safeFloat(r.CHL_High), chlLo = safeFloat(r.CHL_Low);
      const chlVig = (chlLine && chlHi && chlLo) ? +calcOverround([chlHi, chlLo]).toFixed(1) : 0;
      let expectedCorners = null;
      if (chlVig > 0) {
        const chlShin = devigShin([chlHi, chlLo]);
        const attTempo = bothReal ? ((hp.xg5 + ap.xg5 + dc.totalGoals) / 2) : dc.totalGoals;
        const closeFactor = 1 - Math.abs(ens[0] - ens[2]);
        expectedCorners = +(7.2 + attTempo * 0.92 + closeFactor * 0.65).toFixed(1);
        const cornerShift = Math.max(-0.045, Math.min(0.045, (expectedCorners - chlLine) * 0.025));
        const pChlO = Math.max(0.15, Math.min(0.85, chlShin[0] + cornerShift));
        const pChlU = 1 - pChlO;
        chlCands.push(scoreCand({ market: '角球大細', marketType: 'CHL', side: 'OVER', line: chlLine, sel: `角球大 Over ${chlLine}`, odds: chlHi, marketVig: chlVig, prob: +(pChlO * 100).toFixed(1), imp: +(100 / chlHi).toFixed(1), ev: +((pChlO * chlHi - 1) * 100).toFixed(2), edge: +((pChlO - 1 / chlHi) * 100).toFixed(2), kelly: kellyPct(pChlO, chlHi) }));
        chlCands.push(scoreCand({ market: '角球大細', marketType: 'CHL', side: 'UNDER', line: chlLine, sel: `角球細 Under ${chlLine}`, odds: chlLo, marketVig: chlVig, prob: +(pChlU * 100).toFixed(1), imp: +(100 / chlLo).toFixed(1), ev: +((pChlU * chlLo - 1) * 100).toFixed(2), edge: +((pChlU - 1 / chlLo) * 100).toFixed(2), kelly: kellyPct(pChlU, chlLo) }));
      }

      // v2.5 Extra HKJC Markets: HHA (讓球主客和), HLH (主隊入球大細), HLA (客隊入球大細)
      const dcMat = buildDcMatrix(dc.lh, dc.la, -0.10);
      const hhaCands = [];
      const hhaLine = parseAhLine(r.HHA_Line);
      const hhaH = safeFloat(r.HHA_H), hhaD = safeFloat(r.HHA_D), hhaA = safeFloat(r.HHA_A);
      const hhaVig = (hhaLine !== null && hhaH && hhaD && hhaA) ? +calcOverround([hhaH, hhaD, hhaA]).toFixed(1) : 0;
      if (hhaVig > 0) {
        const hhaShin = devigShin([hhaH, hhaD, hhaA]);
        let pHH = 0, pHD = 0, pHA = 0;
        for (let i = 0; i <= MAX_GOALS; i++) {
          for (let j = 0; j <= MAX_GOALS; j++) {
            const d = (i + hhaLine) - j;
            if (d > 1e-5) pHH += dcMat[i][j];
            else if (Math.abs(d) <= 1e-5) pHD += dcMat[i][j];
            else pHA += dcMat[i][j];
          }
        }
        const dcHha = [pHH, pHD, pHA];
        const hhaGeo = [0, 1, 2].map((i) => Math.exp(0.60 * Math.log(Math.max(eps, hhaShin[i])) + 0.40 * Math.log(Math.max(eps, dcHha[i]))));
        const hhaSum = hhaGeo.reduce((a, b) => a + b, 0);
        const hhaP = hhaGeo.map((x) => x / hhaSum);
        const hhaHomeTag = hhaLine > 0 ? `+${hhaLine}` : `${hhaLine}`;
        const hhaAwayVal = -hhaLine;
        const hhaAwayTag = hhaAwayVal > 0 ? `+${hhaAwayVal}` : `${hhaAwayVal}`;
        [
          [`讓球主勝 HHA-H (${hhaHomeTag})`, hhaH, 0, 'H'],
          [`讓球和局 HHA-D (主${hhaHomeTag}/客${hhaAwayTag})`, hhaD, 1, 'D'],
          [`讓球客勝 HHA-A (${hhaAwayTag})`, hhaA, 2, 'A'],
        ].forEach(([sel, od, idx, side]) => {
          const pm = hhaP[idx], pr = 1 / od;
          hhaCands.push(scoreCand({ market: '讓球主客和', marketType: 'HHA', side, line: hhaLine, sel, odds: od, marketVig: hhaVig, prob: +(pm * 100).toFixed(1), imp: +(pr * 100).toFixed(1), ev: +((pm * od - 1) * 100).toFixed(2), edge: +((pm - pr) * 100).toFixed(2), kelly: kellyPct(pm, od) }));
        });
      }

      const hlhCands = [];
      const hlhLine = safeFloat(r.HLH_Line);
      const hlhHi = safeFloat(r.HLH_High), hlhLo = safeFloat(r.HLH_Low);
      const hlhVig = (hlhLine !== null && hlhHi && hlhLo) ? +calcOverround([hlhHi, hlhLo]).toFixed(1) : 0;
      if (hlhVig > 0) {
        const hlhShin = devigShin([hlhHi, hlhLo]);
        let pO = 0, pU = 0;
        for (let i = 0; i <= MAX_GOALS; i++) {
          let rowP = 0;
          for (let j = 0; j <= MAX_GOALS; j++) rowP += dcMat[i][j];
          if (i > hlhLine + 1e-5) pO += rowP;
          else if (i < hlhLine - 1e-5) pU += rowP;
        }
        const dcO = pO / Math.max(1e-6, pO + pU);
        const blendO = Math.max(0.08, Math.min(0.92, 0.60 * hlhShin[0] + 0.40 * dcO));
        const blendU = 1 - blendO;
        hlhCands.push(scoreCand({ market: '主隊入球', marketType: 'HLH', side: 'OVER', line: hlhLine, sel: `主隊大 Over ${hlhLine}`, odds: hlhHi, marketVig: hlhVig, prob: +(blendO * 100).toFixed(1), imp: +(100 / hlhHi).toFixed(1), ev: +((blendO * hlhHi - 1) * 100).toFixed(2), edge: +((blendO - 1 / hlhHi) * 100).toFixed(2), kelly: kellyPct(blendO, hlhHi) }));
        hlhCands.push(scoreCand({ market: '主隊入球', marketType: 'HLH', side: 'UNDER', line: hlhLine, sel: `主隊細 Under ${hlhLine}`, odds: hlhLo, marketVig: hlhVig, prob: +(blendU * 100).toFixed(1), imp: +(100 / hlhLo).toFixed(1), ev: +((blendU * hlhLo - 1) * 100).toFixed(2), edge: +((blendU - 1 / hlhLo) * 100).toFixed(2), kelly: kellyPct(blendU, hlhLo) }));
      }

      const hlaCands = [];
      const hlaLine = safeFloat(r.HLA_Line);
      const hlaHi = safeFloat(r.HLA_High), hlaLo = safeFloat(r.HLA_Low);
      const hlaVig = (hlaLine !== null && hlaHi && hlaLo) ? +calcOverround([hlaHi, hlaLo]).toFixed(1) : 0;
      if (hlaVig > 0) {
        const hlaShin = devigShin([hlaHi, hlaLo]);
        let pO = 0, pU = 0;
        for (let j = 0; j <= MAX_GOALS; j++) {
          let colP = 0;
          for (let i = 0; i <= MAX_GOALS; i++) colP += dcMat[i][j];
          if (j > hlaLine + 1e-5) pO += colP;
          else if (j < hlaLine - 1e-5) pU += colP;
        }
        const dcO = pO / Math.max(1e-6, pO + pU);
        const blendO = Math.max(0.08, Math.min(0.92, 0.60 * hlaShin[0] + 0.40 * dcO));
        const blendU = 1 - blendO;
        hlaCands.push(scoreCand({ market: '客隊入球', marketType: 'HLA', side: 'OVER', line: hlaLine, sel: `客隊大 Over ${hlaLine}`, odds: hlaHi, marketVig: hlaVig, prob: +(blendO * 100).toFixed(1), imp: +(100 / hlaHi).toFixed(1), ev: +((blendO * hlaHi - 1) * 100).toFixed(2), edge: +((blendO - 1 / hlaHi) * 100).toFixed(2), kelly: kellyPct(blendO, hlaHi) }));
        hlaCands.push(scoreCand({ market: '客隊入球', marketType: 'HLA', side: 'UNDER', line: hlaLine, sel: `客隊細 Under ${hlaLine}`, odds: hlaLo, marketVig: hlaVig, prob: +(blendU * 100).toFixed(1), imp: +(100 / hlaLo).toFixed(1), ev: +((blendU * hlaLo - 1) * 100).toFixed(2), edge: +((blendU - 1 / hlaLo) * 100).toFixed(2), kelly: kellyPct(blendU, hlaLo) }));
      }

      // v4.0 Extra HKJC Market: FTS (第一隊入球)
      const ftsCands = [];
      const ftsH = safeFloat(r.FTS_H), ftsA = safeFloat(r.FTS_A), ftsN = safeFloat(r.FTS_N);
      const ftsVig = (ftsH && ftsA && ftsN) ? +calcOverround([ftsH, ftsA, ftsN]).toFixed(1) : 0;
      if (ftsVig > 0) {
        const ftsShin = devigShin([ftsH, ftsA, ftsN]);
        const p00 = Math.max(0.01, Math.min(0.45, dcMat[0][0]));
        const lamTot = Math.max(0.1, dc.lh + dc.la);
        const dcFts = [(1 - p00) * (dc.lh / lamTot), (1 - p00) * (dc.la / lamTot), p00];
        const ftsGeo = [0, 1, 2].map((i) => Math.exp(0.62 * Math.log(Math.max(eps, ftsShin[i])) + 0.38 * Math.log(Math.max(eps, dcFts[i]))));
        const ftsSum = ftsGeo.reduce((a, b) => a + b, 0);
        const ftsP = ftsGeo.map((x) => x / ftsSum);
        [['首隊入球 主隊 FTS-H', ftsH, 0, 'H'], ['首隊入球 客隊 FTS-A', ftsA, 1, 'A'], ['首隊入球 無入球 FTS-N', ftsN, 2, 'N']].forEach(([sel, od, idx, side]) => {
          const pm = ftsP[idx], pr = 1 / od;
          ftsCands.push(scoreCand({ market: '第一隊入球', marketType: 'FTS', side, line: 0, sel, odds: od, marketVig: ftsVig, prob: +(pm * 100).toFixed(1), imp: +(pr * 100).toFixed(1), ev: +((pm * od - 1) * 100).toFixed(2), edge: +((pm - pr) * 100).toFixed(2), kelly: kellyPct(pm, od) }));
        });
      }

      // Rank by risk-adjusted qualityScore (eligible steady bets ALWAYS beat disqualified longshots)
      cands.sort((a, b) => b.qualityScore - a.qualityScore);
      const teamGoalCands = [...hlhCands, ...hlaCands].sort((a, b) => b.qualityScore - a.qualityScore);
      const allCands = [...cands, ...fhaCands, ...fhlCands, ...chlCands, ...hhaCands, ...teamGoalCands, ...ftsCands].sort((a, b) => b.qualityScore - a.qualityScore);
      const bestBet = cands[0];
      const isValue = Boolean(bestBet && bestBet.eligible && bestBet.ev >= MIN_EV_PCT && bestBet.edge >= MIN_EDGE_PCT && bestBet.ev <= 18.0);

      const fundDiffH = +((eloP[0] - shin[0]) * 100).toFixed(1);

      // Direction consistency check between primary 1X2 and bestBet (e.g. Home 44.7% vs HDC Away +0.75)
      let directionConflict = false;
      let conflictNote = '';
      if (bestBet && bestBet.eligible) {
        const s = bestBet.sel || '';
        const betAway = s.includes('客受讓') || s.includes('客讓球') || s.includes('HAD-A');
        const betHome = s.includes('主讓球') || s.includes('主受讓') || s.includes('HAD-H');
        if (topIdx === 0 && betAway) {
          directionConflict = true;
          conflictNote = `主勝 ${Math.round(topP * 100)}% 但讓盤偏深，模型看好「贏波輸盤／客受讓值博」`;
          lean = `主微佔優 (${Math.round(topP * 100)}%) · 讓盤過深`;
        } else if (topIdx === 2 && betHome) {
          directionConflict = true;
          conflictNote = `客勝 ${Math.round(topP * 100)}% 但讓盤偏深，模型看好「主受讓值博」`;
          lean = `客微佔優 (${Math.round(topP * 100)}%) · 讓盤過深`;
        }
      }
      if (!directionConflict && topP < 0.50 && Math.abs(fundDiffH) >= 15) {
        conflictNote = `市場與基本面分歧達 ${Math.abs(fundDiffH).toFixed(1)}%（${fundDiffH > 0 ? '數據撐主' : '數據撐客'}）`;
      }

      let tier = 'C';
      if (topP >= 0.65 && consensus >= 82) tier = 'S';
      else if ((topP >= 0.54 && consensus >= 72) || (isValue && bestBet.ev >= 4.0 && consensus >= 68)) tier = 'A';
      else if (topP >= 0.44 && consensus >= 60) tier = 'B';

      const mObj = {
        id: r.FrontEndID || r.MatchID,
        matchId: r.MatchID || r.FrontEndID,
        status: stUp || 'PREEVENT',
        tournament: tour,
        home: r.HomeTeam,
        away: r.AwayTeam,
        kickoff: (r.KickOffTime || '').slice(0, 16).replace('T', ' '),
        had: [hadH, hadD, hadA],
        hadVig, hdcLine, hdcVig, hilLine, hilVig, fhaVig, fhlLine, fhlVig, ftsVig, chlLine, chlVig, hhaLine, hhaVig, hlhLine, hlaLine, expectedCorners, bestVigMarket,
        earlyHad, deltaH, deltaA, steam,
        hp, ap, intel,
        models: {
          shin: shin.map((x) => +(x * 100).toFixed(1)),
          dc: dc.probs.map((x) => +(x * 100).toFixed(1)),
          elo: eloP.map((x) => +(x * 100).toFixed(1)),
          ml: mlP.map((x) => +(x * 100).toFixed(1)),
          skellam: skellamP.map((x) => +(x * 100).toFixed(1)),
          steam: steamP.map((x) => +(x * 100).toFixed(1)),
          negbin: negbinP.map((x) => +(x * 100).toFixed(1)),
          crosspool: crosspoolP.map((x) => +(x * 100).toFixed(1)),
          ens: ens.map((x) => +(x * 100).toFixed(1)),
        },
        dc, primary, lean, tier, consensus, agree, uncertainty, isValue,
        directionConflict, conflictNote,
        bestBet, candidates: cands.slice(0, 5), fhaCandidates: fhaCands, fhlCandidates: fhlCands, ftsCandidates: ftsCands, chlCandidates: chlCands, hhaCandidates: hhaCands, teamGoalCandidates: teamGoalCands, allCandidates: allCands,
        fundDiffH,
      };
      const extAi = aiOverlay && aiOverlay[mObj.id];
      mObj.ai = extAi || builtinCommentary(mObj);
      matches.push(mObj);
    }
    return matches;
  }

  // OpenRouter Free API with strict quota & cache guard
  function getQuotaState() {
    const today = new Date().toISOString().slice(0, 10);
    try {
      const s = JSON.parse(getPref('or_quota', '{}'));
      if (s.date === today) return s;
    } catch (_) {}
    return { date: today, used: 0, limit: 50, safeCap: 40 };
  }

  function incQuota() {
    const s = getQuotaState();
    s.used = (s.used || 0) + 1;
    setPref('or_quota', JSON.stringify(s));
    return s;
  }

  async function checkOpenRouterQuota(apiKey) {
    if (!apiKey) return null;
    const res = await nativeHttp('GET', 'https://openrouter.ai/api/v1/key', { Authorization: 'Bearer ' + apiKey });
    if (res.ok) {
      try {
        const d = JSON.parse(res.body).data;
        if (d && d.free_model_daily_requests) {
          const s = getQuotaState();
          s.used = d.free_model_daily_requests.used;
          s.limit = d.free_model_daily_requests.limit;
          setPref('or_quota', JSON.stringify(s));
          return d.free_model_daily_requests;
        }
      } catch (_) {}
    }
    return null;
  }

  function extractJson(txt) {
    let s = (txt || '').trim();
    const m = s.match(/```(?:json)?\s*(\{[\s\S]*\})\s*```/);
    if (m) s = m[1];
    else {
      const a = s.indexOf('{'), b = s.lastIndexOf('}');
      if (a >= 0 && b > a) s = s.slice(a, b + 1);
    }
    return JSON.parse(s);
  }

  /* ==================== v5.1 GROK (xAI) + OPENROUTER UNIFIED AI LAYER ==================== */
  const LOCAL_XAI_PROXY = 'http://127.0.0.1:18923/xai/v1';

  function getAiProviderConfig() {
    const provider = getPref('ai_provider', 'auto'); // auto | grok | openrouter
    const xaiKey = getPref('xai_key', '').trim();
    const xaiModel = getPref('xai_model', 'grok-4-fast').trim() || 'grok-4-fast';
    const xaiLiveSearch = getPref('xai_live_search', 'true') === 'true';
    const xaiBaseUrl = getPref('xai_base_url', '').trim().replace(/\/+$/, '');
    const orKey = getPref('openrouter_key', '').trim();
    const orModel = getPref('openrouter_model', '').trim();
    return { provider, xaiKey, xaiModel, xaiLiveSearch, xaiBaseUrl, orKey, orModel };
  }

  function hasAnyAiKey() {
    const c = getAiProviderConfig();
    return Boolean(c.xaiKey || c.orKey);
  }

  function extractGrokText(js) {
    if (!js || typeof js !== 'object') return '';
    // Responses API format
    if (typeof js.output_text === 'string' && js.output_text.trim()) return js.output_text.trim();
    if (Array.isArray(js.output)) {
      const parts = [];
      for (const item of js.output) {
        if (Array.isArray(item.content)) {
          for (const seg of item.content) {
            if (typeof seg.text === 'string' && seg.text.trim()) parts.push(seg.text);
          }
        }
      }
      if (parts.length) return parts.join('\n').trim();
    }
    // Chat Completions format
    const msg = (js.choices && js.choices[0] && js.choices[0].message) || {};
    return ((msg.content && String(msg.content).trim()) ? msg.content : (msg.reasoning || '')).trim();
  }

  async function xaiRequestWithCorsFallback(pathSuffix, method, apiKey, bodyObj) {
    const cfg = getAiProviderConfig();
    const primaryBase = cfg.xaiBaseUrl || 'https://api.x.ai/v1';
    const bases = [primaryBase];
    if (!cfg.xaiBaseUrl && typeof window !== 'undefined' && !window.AndroidBridge) {
      bases.push(LOCAL_XAI_PROXY);
    }
    let lastRes = { ok: false, status: 0, error: '無法連線 xAI' };
    for (let i = 0; i < bases.length; i++) {
      const url = bases[i] + pathSuffix;
      const headers = { 'Authorization': 'Bearer ' + apiKey };
      if (method === 'POST') headers['Content-Type'] = 'application/json';
      const res = await nativeHttp(method, url, headers, bodyObj ? JSON.stringify(bodyObj) : null);
      if (res.ok) return { ...res, viaProxy: bases[i] === LOCAL_XAI_PROXY };
      lastRes = res;
      // Only try local tray proxy if direct browser request hit CORS / network block (status 0)
      if (res.status && res.status >= 400) break;
    }
    return lastRes;
  }

  async function testGrokConnection(overrideKey = '', overrideBase = '') {
    const cfg = getAiProviderConfig();
    const key = (overrideKey || cfg.xaiKey || '').trim();
    if (!key) return { ok: false, error: '請先輸入 xAI Grok API Key (xai-...)' };
    if (overrideBase) setPref('xai_base_url', overrideBase.trim().replace(/\/+$/, ''));
    const res = await xaiRequestWithCorsFallback('/models', 'GET', key, null);
    if (!res.ok) {
      const hint = !res.status
        ? '瀏覽器直連 api.x.ai 受 CORS 阻擋。請先雙擊「desktop\\啟動波神後台常駐.bat」（內置 127.0.0.1 無 CORS 轉發通道）或填寫自訂 Proxy URL。'
        : `HTTP ${res.status}（請檢查 API Key 是否有效及帳戶有無餘額）`;
      return { ok: false, error: hint };
    }
    try {
      const js = JSON.parse(res.body || '{}');
      const models = (js.data || []).map((m) => m.id).filter(Boolean).sort();
      return {
        ok: true,
        models,
        viaProxy: Boolean(res.viaProxy),
        note: `連線成功（${res.viaProxy ? '經本機托盤無CORS代理' : '直連 xAI'}），共偵測到 ${models.length} 個可用模型！`,
      };
    } catch (_) {
      return { ok: false, error: '無法解析 xAI 模型清單' };
    }
  }

  async function callGrokCompletion(prompt, opts = {}) {
    const cfg = getAiProviderConfig();
    const key = (opts.xaiKey || cfg.xaiKey || '').trim();
    if (!key) return { ok: false, error: '未設定 Grok (xAI) API Key' };
    const model = opts.model || cfg.xaiModel || 'grok-4-fast';
    const useLiveSearch = opts.liveSearch !== undefined ? Boolean(opts.liveSearch) : cfg.xaiLiveSearch;
    const maxTokens = opts.maxTokens || 2000;
    const temp = opts.temperature !== undefined ? opts.temperature : 0.22;

    // 1. Try modern /v1/responses with native web_search + x_search when liveSearch enabled
    if (useLiveSearch) {
      const respBody = {
        model,
        input: [
          { role: 'system', content: '你是香港賽馬會(HKJC)專業足球量化分析師「波神」，熟悉賠率抽水與即時球隊傷停情報。務必只回傳要求格式的純 JSON，不要加上額外解說。' },
          { role: 'user', content: prompt },
        ],
        tools: [{ type: 'web_search' }, { type: 'x_search' }],
        temperature: temp,
      };
      const r1 = await xaiRequestWithCorsFallback('/responses', 'POST', key, respBody);
      if (r1.ok) {
        try {
          const js = JSON.parse(r1.body);
          const txt = extractGrokText(js);
          if (txt) {
            return { ok: true, text: txt, model: `Grok (${js.model || model}·實時搜查)`, viaProxy: r1.viaProxy };
          }
        } catch (_) {}
      }
      // If status is 0 (CORS/network), fail fast with clear guidance rather than retrying another CORS-blocked endpoint
      if (!r1.status) {
        return { ok: false, error: '瀏覽器直連 Grok 受 CORS 限制：請先執行「啟動波神後台常駐.bat」（內置本機轉發）或設定自訂 Proxy。' };
      }
    }

    // 2. Standard OpenAI-compatible /v1/chat/completions (fast & universal across all Grok models)
    const chatBody = {
      model,
      messages: [
        { role: 'system', content: '你是香港賽馬會(HKJC)專業足球量化分析師「波神」。務必只輸出純 JSON 物件，不要加 markdown 或多餘文字。' },
        { role: 'user', content: prompt },
      ],
      temperature: temp,
      max_tokens: maxTokens,
    };
    const r2 = await xaiRequestWithCorsFallback('/chat/completions', 'POST', key, chatBody);
    if (!r2.ok) {
      let detail = r2.status ? `HTTP ${r2.status}` : '瀏覽器 CORS 攔截（請啟動本機 Windows 托盤常駐器自動轉發）';
      try {
        const ej = JSON.parse(r2.body || '{}');
        const em = (ej.error && (ej.error.message || ej.error)) || '';
        if (em) detail += ` (${String(em).slice(0, 90)})`;
      } catch (_) {}
      return { ok: false, error: 'Grok API 錯誤：' + detail };
    }
    try {
      const js = JSON.parse(r2.body);
      const txt = extractGrokText(js);
      if (!txt) return { ok: false, error: 'Grok 回傳空白' };
      return { ok: true, text: txt, model: `Grok (${js.model || model})`, viaProxy: r2.viaProxy };
    } catch (_) {
      return { ok: false, error: '解析 Grok 回應失敗' };
    }
  }

  async function lookupScoresWithGrok(overdueItems) {
    const cfg = getAiProviderConfig();
    if (!cfg.xaiKey || !Array.isArray(overdueItems) || !overdueItems.length) return [];
    const unique = [];
    const seen = new Set();
    for (const it of overdueItems) {
      const k = it.frontEndId || `${it.home}|${it.away}`;
      if (seen.has(k)) continue;
      seen.add(k);
      unique.push({
        frontEndId: it.frontEndId || '',
        tournament: it.tournament || '',
        kickoff: it.kickoff || '',
        home: it.home || '',
        away: it.away || '',
        homeEn: it.homeEn || it.home || '',
        awayEn: it.awayEn || it.away || '',
        needCorners: it.marketType === 'CHL',
        needHalfTime: it.marketType === 'FHA' || it.marketType === 'FHL',
      });
      if (unique.length >= 8) break;
    }
    if (!unique.length) return [];

    const prompt =
      '你是專業足球賽果核對系統（嚴格跟隨香港賽馬會 HKJC 規則：只計 90 分鐘法定時間及補時比數，不計加時或十二碼）。\n' +
      '請使用實時網頁與 X 搜尋以下已開波超過 105 分鐘賽事的官方完場比數。\n' +
      '嚴格規則：\n' +
      '1. 只有從可靠體育來源（Flashscore/Sofascore/ESPN/HKJC/官方球隊）100% 確認已完場（Full Time）才設 finished: true；如未完場、延期或未能確認，務必設 finished: false，嚴禁猜測！\n' +
      '2. 只輸出純 JSON 物件（不要 markdown），格式：\n' +
      '{"results":[{"frontEndId":"...","homeEn":"...","awayEn":"...","finished":true,"hg":2,"ag":1,"htH":1,"htA":0,"hc":null,"ac":null}]}\n' +
      '待查賽事：\n' + JSON.stringify(unique);

    const gRes = await callGrokCompletion(prompt, {
      liveSearch: true,
      temperature: 0.05,
      maxTokens: 1200,
    });
    if (!gRes.ok || !gRes.text) return [];
    try {
      const parsed = extractJson(gRes.text);
      const out = [];
      for (const rec of (parsed.results || [])) {
        if (!rec || !rec.finished) continue;
        const hg = parseInt(rec.hg, 10), ag = parseInt(rec.ag, 10);
        if (!isFinite(hg) || !isFinite(ag) || hg < 0 || ag < 0 || hg > 25 || ag > 25) continue;
        const htH = rec.htH != null && isFinite(parseInt(rec.htH, 10)) ? parseInt(rec.htH, 10) : null;
        const htA = rec.htA != null && isFinite(parseInt(rec.htA, 10)) ? parseInt(rec.htA, 10) : null;
        const hc = rec.hc != null && isFinite(parseInt(rec.hc, 10)) ? parseInt(rec.hc, 10) : null;
        const ac = rec.ac != null && isFinite(parseInt(rec.ac, 10)) ? parseInt(rec.ac, 10) : null;
        const orig = unique.find((u) => (rec.frontEndId && u.frontEndId === rec.frontEndId)) || {};
        out.push({
          frontEndId: String(rec.frontEndId || orig.frontEndId || ''),
          slug: 'grok_ai',
          home: rec.homeEn || orig.homeEn || orig.home || '',
          away: rec.awayEn || orig.awayEn || orig.away || '',
          hg, ag, htH, htA, hc, ac,
        });
      }
      return out;
    } catch (_) {
      return [];
    }
  }

  async function callOpenRouterCompletion(prompt, opts = {}) {
    const cfg = getAiProviderConfig();
    const apiKey = (opts.orKey || cfg.orKey || '').trim();
    if (!apiKey) return { ok: false, error: '未設定 OpenRouter API Key' };
    if (getQuotaState().used >= 40) return { ok: false, error: '今日 OpenRouter 免費額度已達上限 (40/50)' };
    const customModel = cfg.orModel;
    const attempts = [
      ...(customModel ? [{ model: customModel, models: [customModel, 'nvidia/nemotron-3.5-lightning:free'] }] : []),
      { model: 'nvidia/nemotron-3.5-lightning:free', models: ['nvidia/nemotron-3.5-lightning:free', 'nvidia/nemotron-3-ultra-550b-a55b:free', 'google/gemma-4-26b-a4b-it:free'] },
      { model: 'nvidia/nemotron-3-ultra-550b-a55b:free', models: ['nvidia/nemotron-3-ultra-550b-a55b:free', 'google/gemma-4-31b-it:free'] },
    ];
    let lastErr = '節點繁忙';
    for (const ac of attempts) {
      if (getQuotaState().used >= 40) break;
      incQuota();
      const res = await nativeHttp('POST', 'https://openrouter.ai/api/v1/chat/completions', {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + apiKey,
        'HTTP-Referer': 'https://boshen-fly.app',
        'X-Title': opts.title || 'BoshenFly AI v5.1',
      }, JSON.stringify({
        model: ac.model,
        models: ac.models,
        messages: [{ role: 'user', content: prompt }],
        temperature: opts.temperature !== undefined ? opts.temperature : 0.22,
        max_tokens: opts.maxTokens || 2000,
        reasoning: { effort: 'none' },
      }));
      if (!res.ok) {
        let detail = res.status ? `HTTP ${res.status}` : (res.error || '網路錯誤');
        try {
          const ej = JSON.parse(res.body || '{}');
          const em = (ej.error && (ej.error.message || ej.error.metadata?.raw)) || '';
          if (em) detail += ` (${String(em).slice(0, 80)})`;
        } catch (_) {}
        lastErr = detail;
        continue;
      }
      try {
        const js = JSON.parse(res.body);
        const msg = (js.choices && js.choices[0] && js.choices[0].message) || {};
        const txt = ((msg.content && String(msg.content).trim()) ? msg.content : (msg.reasoning || '')).trim();
        if (txt) return { ok: true, text: txt, model: js.model || ac.model };
        lastErr = '回傳空白';
      } catch (_) {
        lastErr = 'JSON解析異常';
      }
    }
    return { ok: false, error: `OpenRouter 暫時未能回應 (${lastErr})` };
  }

  async function callPreferredAi(prompt, opts = {}) {
    const cfg = getAiProviderConfig();
    const tryGrok = (cfg.provider === 'grok' || (cfg.provider === 'auto' && Boolean(cfg.xaiKey))) && Boolean(cfg.xaiKey);
    const tryOr = (cfg.provider === 'openrouter' || (cfg.provider === 'auto' && Boolean(opts.orKey || cfg.orKey))) && Boolean(opts.orKey || cfg.orKey);

    let grokErr = '';
    if (tryGrok) {
      const gRes = await callGrokCompletion(prompt, opts);
      if (gRes.ok) return gRes;
      grokErr = gRes.error || 'Grok 暫時無回應';
      if (cfg.provider === 'grok') return gRes;
    }
    if (tryOr) {
      const oRes = await callOpenRouterCompletion(prompt, opts);
      if (oRes.ok) return oRes;
      return { ok: false, error: grokErr ? `${grokErr}；OpenRouter 備援亦失敗 (${oRes.error})` : oRes.error };
    }
    return { ok: false, error: grokErr || '未設定 Grok (xAI) 或 OpenRouter API Key，請先到「⚙️ 系統設定」填寫。' };
  }

  async function runOpenRouterAnalysis(matches, csvName, apiKey, forceRefresh = false) {
    const defaultOv = buildOverview(matches);
    const cfg = getAiProviderConfig();
    const effectiveOrKey = (apiKey || cfg.orKey || '').trim();
    if (!cfg.xaiKey && !effectiveOrKey) {
      return { status: 'builtin', overview: defaultOv, matches: {}, model: '內置量化引擎 (未填 Key)' };
    }

    // Select top 6 pre-event focus matches -> 1 single request!
    const preMatches = matches.filter((m) => !m.status || String(m.status).includes('PRE'));
    const pool = preMatches.length ? preMatches : matches;
    const focus = [...pool].sort((a, b) => {
      const sa = (a.isValue ? 100 + a.bestBet.ev : 0) + (a.tier === 'S' ? 60 : a.tier === 'A' ? 40 : 0);
      const sb = (b.isValue ? 100 + b.bestBet.ev : 0) + (b.tier === 'S' ? 60 : b.tier === 'A' ? 40 : 0);
      return sb - sa;
    }).slice(0, 6);

    const ids = focus.map((m) => m.id);
    const todayTag = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const providerTag = (cfg.provider === 'grok' || (cfg.provider === 'auto' && cfg.xaiKey)) ? 'grok' : 'or';
    const cacheKey = 'ai_cache_v5_' + providerTag + '_' + todayTag + '_' + ids.join('_');

    if (!forceRefresh) {
      const cachedTxt = readFile(cacheKey);
      if (cachedTxt) {
        try {
          const c = JSON.parse(cachedTxt);
          if (c && c.matches && Object.keys(c.matches).length > 0) {
            return { ...c, status: 'cached' };
          }
        } catch (_) {}
      }
    }

    const compact = focus.map((m) => ({
      id: m.id, league: m.tournament, match: `${m.home} vs ${m.away}`,
      had: m.had, hdc: m.hdcLine, hil: m.hilLine,
      ens: m.models.ens, elo: `${m.hp.elo}:${m.ap.elo}`,
      xg: `${m.hp.xg5}/${m.hp.xga5} vs ${m.ap.xg5}/${m.ap.xga5}`,
      best: `${m.bestBet.sel} @ ${m.bestBet.odds} (EV ${m.bestBet.ev}%)`,
      steam: m.steam,
      intl: m.intel && m.intel.intlOdds ? m.intel.intlOdds : null,
      l5: m.intel && m.intel.lastFive ? m.intel.lastFive : null,
    }));

    const prompt =
      '你是香港賽馬會(HKJC)專業足球量化分析師。請用香港繁體中文（港式波經風格）只輸出純JSON物件，不要markdown或額外解釋：\n' +
      `JSON必須包含 daily_overview (70-110字全日盤路總評) 及 matches (key為 ${JSON.stringify(ids)}，每場含 tactical_summary, odds_logic, risk_warning, ai_verdict)。嚴禁照抄範例字眼。\n` +
      '賽事數據：\n' + JSON.stringify(compact);

    const aiRes = await callPreferredAi(prompt, {
      orKey: effectiveOrKey,
      maxTokens: 2600,
      temperature: 0.2,
      liveSearch: cfg.xaiLiveSearch,
      title: 'BoshenFly Daily AI v5.1',
    });
    if (!aiRes.ok) {
      return { status: 'fallback', overview: defaultOv, matches: {}, model: `內置量化引擎 (${aiRes.error})` };
    }
    try {
      const parsed = extractJson(aiRes.text);
      const validSet = new Set(ids);
      const outMap = {};
      let cnt = 0;
      for (const [fid, info] of Object.entries(parsed.matches || {})) {
        if (validSet.has(fid) && info && info.tactical_summary && info.tactical_summary.length >= 6) {
          outMap[fid] = { ...info, source: aiRes.model };
          cnt++;
        }
      }
      if (cnt > 0) {
        const ov = (parsed.daily_overview && parsed.daily_overview.length >= 18) ? parsed.daily_overview : defaultOv;
        const result = { status: 'ok', overview: ov, matches: outMap, model: aiRes.model };
        saveFile(cacheKey, JSON.stringify(result));
        return result;
      }
      return { status: 'fallback', overview: defaultOv, matches: {}, model: '內置量化引擎 (JSON欄位不足)' };
    } catch (_) {
      return { status: 'fallback', overview: defaultOv, matches: {}, model: '內置量化引擎 (JSON解析異常)' };
    }
  }

  /* ==================== v2.0 ODDS MOVEMENT TIMELINE ==================== */
  function getTimelineKey() {
    return 'odds_timeline_' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '.json';
  }

  function recordOddsTimeline(rows, earlyRows) {
    if (!Array.isArray(rows) || !rows.length) return {};
    const key = getTimelineKey();
    let db = {};
    try { db = JSON.parse(readFile(key) || '{}'); } catch (_) { db = {}; }

    const pushRow = (r, labelOverride) => {
      const id = r.FrontEndID || r.MatchID;
      const h = safeFloat(r.HAD_H), d = safeFloat(r.HAD_D), a = safeFloat(r.HAD_A);
      if (!id || !h || !d || !a) return;
      const ts = labelOverride || String(r.UpdatedAt || '').slice(11, 16) || new Date().toTimeString().slice(0, 5);
      if (!Array.isArray(db[id])) db[id] = [];
      const arr = db[id];
      const last = arr[arr.length - 1];
      if (!last || last.t !== ts || last.h !== h || last.a !== a) {
        arr.push({ t: ts, h, d, a });
        if (arr.length > 16) arr.shift();
      }
    };

    if (Array.isArray(earlyRows) && earlyRows.length) {
      for (const er of earlyRows) pushRow(er, String(er.UpdatedAt || '').slice(11, 16) || '早盤');
    }
    for (const r of rows) pushRow(r, null);
    saveFile(key, JSON.stringify(db));
    return db;
  }

  function getMatchTimeline(matchId) {
    try {
      const db = JSON.parse(readFile(getTimelineKey()) || '{}');
      return Array.isArray(db[matchId]) ? db[matchId] : [];
    } catch (_) {
      return [];
    }
  }

  /* ==================== v2.0 SELF-CALIBRATING BACKTEST ENGINE ==================== */
  const BACKTEST_FILE = 'model_backtest_v2.json';

  const MODEL_KEYS = ['shin', 'dc', 'elo', 'ml', 'skellam', 'steam', 'negbin', 'crosspool', 'ens'];

  function loadBacktest() {
    try {
      const raw = readFile(BACKTEST_FILE);
      if (raw) {
        const b = JSON.parse(raw);
        if (b && b.pending && b.stats) {
          for (const k of MODEL_KEYS) {
            if (!b.stats[k]) b.stats[k] = { n: 0, brier: 0, hits: 0 };
          }
          return b;
        }
      }
    } catch (_) {}
    const stats = {};
    for (const k of MODEL_KEYS) stats[k] = { n: 0, brier: 0, hits: 0 };
    return { pending: {}, evaluatedIds: {}, stats };
  }

  function recordPredictionsForBacktest(matches) {
    const bt = loadBacktest();
    for (const m of (matches || [])) {
      if (!m.id || bt.evaluatedIds[m.id]) continue;
      if (String(m.status || 'PREEVENT').includes('PRE')) {
        bt.pending[m.id] = {
          home: m.home, away: m.away,
          homeEn: (m.hp && m.hp.en) || m.home,
          awayEn: (m.ap && m.ap.en) || m.away,
          kickoff: m.kickoff || '',
          shin: m.models.shin.map((x) => x / 100),
          dc: m.models.dc.map((x) => x / 100),
          elo: m.models.elo.map((x) => x / 100),
          ml: m.models.ml.map((x) => x / 100),
          skellam: (m.models.skellam || m.models.shin).map((x) => x / 100),
          steam: (m.models.steam || m.models.shin).map((x) => x / 100),
          negbin: (m.models.negbin || m.models.dc).map((x) => x / 100),
          crosspool: (m.models.crosspool || m.models.shin).map((x) => x / 100),
          ens: m.models.ens.map((x) => x / 100),
        };
      }
    }
    saveFile(BACKTEST_FILE, JSON.stringify(bt));
  }

  function applyBacktestScore(bt, id, hg, ag) {
    const pred = bt.pending[id];
    if (!pred || bt.evaluatedIds[id]) return false;
    const actual = hg > ag ? 0 : (hg === ag ? 1 : 2);
    const y = [actual === 0 ? 1 : 0, actual === 1 ? 1 : 0, actual === 2 ? 1 : 0];
    for (const k of MODEL_KEYS) {
      const p = pred[k];
      if (!p) continue;
      if (!bt.stats[k]) bt.stats[k] = { n: 0, brier: 0, hits: 0 };
      const bs = Math.pow(p[0] - y[0], 2) + Math.pow(p[1] - y[1], 2) + Math.pow(p[2] - y[2], 2);
      const pick = p.indexOf(Math.max(...p));
      bt.stats[k].n += 1;
      bt.stats[k].brier += bs;
      if (pick === actual) bt.stats[k].hits += 1;
    }
    bt.evaluatedIds[id] = `${hg}-${ag}`;
    delete bt.pending[id];
    return true;
  }

  function evaluateBacktestFromCsv(rows) {
    const bt = loadBacktest();
    let updated = 0;
    for (const r of (rows || [])) {
      const id = r.FrontEndID || r.MatchID;
      if (!id || !bt.pending[id] || bt.evaluatedIds[id]) continue;
      const scMatch = String(r.Score || '').trim().match(/^(\d+)\s*[-:]\s*(\d+)$/);
      const stUp = String(r.Status || '').toUpperCase();
      if (!scMatch || stUp.includes('PRE') || stUp.includes('FIRST') || stUp.includes('SECOND') || stUp.includes('LIVE')) continue;
      const hg = parseInt(scMatch[1], 10), ag = parseInt(scMatch[2], 10);
      if (applyBacktestScore(bt, id, hg, ag)) updated++;
    }
    if (updated > 0) saveFile(BACKTEST_FILE, JSON.stringify(bt));
    return { updated, stats: getBacktestStats(bt) };
  }

  function evaluateBacktestFromResults(recentResults) {
    if (!Array.isArray(recentResults) || !recentResults.length) return { updated: 0, stats: getBacktestStats() };
    const bt = loadBacktest();
    const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const tMatch = (a, b) => {
      const na = norm(a), nb = norm(b);
      if (!na || !nb) return false;
      return na === nb || (na.length >= 4 && nb.length >= 4 && (na.includes(nb) || nb.includes(na)));
    };
    let updated = 0;
    for (const [id, pred] of Object.entries(bt.pending || {})) {
      if (bt.evaluatedIds[id] || !pred.homeEn || !pred.awayEn) continue;
      const hit = recentResults.find((ev) => tMatch(ev.home, pred.homeEn) && tMatch(ev.away, pred.awayEn));
      if (hit && isFinite(hit.hg) && isFinite(hit.ag)) {
        if (applyBacktestScore(bt, id, hit.hg, hit.ag)) updated++;
      }
    }
    if (updated > 0) saveFile(BACKTEST_FILE, JSON.stringify(bt));
    return { updated, stats: getBacktestStats(bt) };
  }

  function getBacktestStats(btObj) {
    const bt = btObj || loadBacktest();
    const out = {};
    for (const k of MODEL_KEYS) {
      const s = bt.stats[k] || { n: 0, brier: 0, hits: 0 };
      out[k] = {
        n: s.n,
        brier: s.n > 0 ? +(s.brier / s.n).toFixed(4) : null,
        acc: s.n > 0 ? +((s.hits / s.n) * 100).toFixed(1) : null,
      };
    }
    out.pendingCount = Object.keys(bt.pending || {}).length;
    return out;
  }

  function getEffectiveWeights(anyReal, bothReal) {
    // 8-Model Weights: [shin, dc, elo, ml, skellam, steam, negbin, crosspool]
    const base = !anyReal
      ? [0.24, 0.18, 0.03, 0.11, 0.15, 0.08, 0.09, 0.12]
      : (!bothReal ? [0.20, 0.16, 0.08, 0.13, 0.14, 0.09, 0.09, 0.11] : [0.16, 0.16, 0.12, 0.14, 0.13, 0.10, 0.09, 0.10]);
    if (getPref('auto_calibrate', 'true') !== 'true') return base;
    const st = getBacktestStats();
    // Gently adapt ensemble weights once >= 12 real post-match results are logged
    if (!st.shin || st.shin.n < 12) return base;
    const keys = ['shin', 'dc', 'elo', 'ml', 'skellam', 'steam', 'negbin', 'crosspool'];
    const invBriers = keys.map((k) => 1 / Math.max(0.25, (st[k] && st[k].brier) || 0.60));
    const sumInv = invBriers.reduce((a, b) => a + b, 0);
    const learned = invBriers.map((v) => v / sumInv);
    // 75% prior + 25% learned empirical accuracy
    const blended = base.map((b, i) => 0.75 * b + 0.25 * learned[i]);
    const s = blended.reduce((a, b) => a + b, 0);
    return blended.map((x) => x / s);
  }

  /* ==================== v4.0 LIVE ESPN INJURY / INTL ODDS / LAST-5 INTEL ==================== */
  const ESPN_SLUGS = {
    '歐洲聯賽冠軍盃': 'uefa.champions', '歐霸盃': 'uefa.europa', '歐洲協會聯賽': 'uefa.europa.conf',
    '歐洲國家盃外圍賽': 'fifa.worldq.uefa', '世界盃歐洲區外圍賽': 'fifa.worldq.uefa',
    '英格蘭超級聯賽': 'eng.1', '英格蘭冠軍聯賽': 'eng.2', '英格蘭甲組聯賽': 'eng.3', '英格蘭乙組聯賽': 'eng.4',
    '英格蘭足總盃': 'eng.fa', '英格蘭聯賽盃': 'eng.league_cup', '英格蘭錦標賽': 'eng.trophy',
    '西班牙甲組聯賽': 'esp.1', '西班牙乙組聯賽': 'esp.2', '西班牙盃': 'esp.copa_del_rey',
    '德國甲組聯賽': 'ger.1', '德國乙組聯賽': 'ger.2', '德國盃': 'ger.dfb_pokal',
    '意大利甲組聯賽': 'ita.1', '意大利乙組聯賽': 'ita.2', '意大利盃': 'ita.coppa_italia',
    '法國甲組聯賽': 'fra.1', '法國乙組聯賽': 'fra.2', '法國盃': 'fra.coupe_de_france',
    '荷蘭甲組聯賽': 'ned.1', '葡萄牙超級聯賽': 'por.1', '土耳其超級聯賽': 'tur.1',
    '蘇格蘭超級聯賽': 'sco.1', '比利時甲組聯賽': 'bel.1', '挪威超級聯賽': 'nor.1',
    '瑞典超級聯賽': 'swe.1', '丹麥超級聯賽': 'den.1', '奧地利甲組聯賽': 'aut.1',
    '瑞士超級聯賽': 'sui.1', '希臘超級聯賽': 'gre.1', '捷克甲組聯賽': 'cze.1', '羅馬尼亞甲組聯賽': 'rou.1',
    '亞冠精英盃': 'afc.champions', '亞洲聯賽冠軍盃': 'afc.champions',
    '日本職業聯賽': 'jpn.1', '中國超級聯賽': 'chn.1', '澳洲職業聯賽': 'aus.1', '沙特職業聯賽': 'ksa.1',
    '美國職業聯賽': 'usa.1', '墨西哥超級聯賽': 'mex.1', '巴西甲組聯賽': 'bra.1', '阿根廷甲組聯賽': 'arg.1',
    '南美自由盃': 'conmebol.libertadores', '中北美洲冠軍盃': 'concacaf.champions',
  };

  async function fetchMatchInjuryIntel(match) {
    const slug = ESPN_SLUGS[match.tournament];
    if (!slug) return { ok: false, note: '此聯賽暫無 ESPN 公開情報源，建議臨場留意馬會賠率異動。' };
    const dMatch = String(match.kickoff || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
    const ymd = dMatch ? (dMatch[1] + dMatch[2] + dMatch[3]) : '';
    const url = `https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/scoreboard${ymd ? '?dates=' + ymd : ''}`;
    const res = await nativeHttp('GET', url, {});
    if (!res.ok) return { ok: false, note: '無法連線 ESPN 賽前情報，請檢查網路。' };
    try {
      const js = JSON.parse(res.body);
      const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const hEn = norm((match.hp && match.hp.en) || match.home);
      const aEn = norm((match.ap && match.ap.en) || match.away);
      const ev = (js.events || []).find((e) => {
        const txt = norm(e.name || e.shortName || '');
        return (hEn.length >= 4 && txt.includes(hEn)) || (aEn.length >= 4 && txt.includes(aEn));
      });
      if (!ev) return { ok: true, found: false, note: 'ESPN 暫未釋出本場臨場傷停／正選名單（通常於開波前 60 分鐘公布）。' };
      const sumRes = await nativeHttp('GET', `https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/summary?event=${ev.id}`, {});
      const items = [];
      let venue = '';
      if (sumRes.ok) {
        const sj = JSON.parse(sumRes.body);
        venue = (sj.gameInfo && sj.gameInfo.venue && sj.gameInfo.venue.fullName) || '';
        for (const teamInj of (sj.injuries || [])) {
          const tName = (teamInj.team && teamInj.team.displayName) || '';
          for (const inj of (teamInj.injuries || []).slice(0, 4)) {
            const pName = (inj.athlete && inj.athlete.displayName) || '球員';
            const st = inj.status || '疑傷';
            items.push(`${tName}: ${pName} (${st})`);
          }
        }
        const headlines = (sj.news && sj.news.articles || []).slice(0, 2).map((a) => a.headline).filter(Boolean);

        // Extract international sharp odds (DraftKings / bet365)
        let intlOdds = null;
        const oddsArr = Array.isArray(sj.odds) ? sj.odds : [];
        if (oddsArr.length) {
          const chosen = oddsArr.find((o) => /draftkings|bet365|pinnacle/i.test((o.provider && o.provider.name) || '')) || oddsArr[0];
          const hDec = americanToDec(chosen.homeTeamOdds && chosen.homeTeamOdds.moneyLine);
          const dDec = americanToDec(chosen.drawOdds && chosen.drawOdds.moneyLine);
          const aDec = americanToDec(chosen.awayTeamOdds && chosen.awayTeamOdds.moneyLine);
          const ouLine = chosen.overUnder != null ? Number(chosen.overUnder) : null;
          const overDec = americanToDec(chosen.overOdds);
          const underDec = americanToDec(chosen.underOdds);
          intlOdds = { provider: (chosen.provider && chosen.provider.name) || 'International' };
          if (hDec && dDec && aDec) {
            const tot = 1 / hDec + 1 / dDec + 1 / aDec;
            Object.assign(intlOdds, { h: hDec, d: dDec, a: aDec, pH: +(1 / hDec / tot).toFixed(4), pD: +(1 / dDec / tot).toFixed(4), pA: +(1 / aDec / tot).toFixed(4), overround: +((tot - 1) * 100).toFixed(2) });
          }
          if (ouLine != null && overDec && underDec) {
            const totOu = 1 / overDec + 1 / underDec;
            Object.assign(intlOdds, { ouLine, overDec, underDec, pOver: +(1 / overDec / totOu).toFixed(4), pUnder: +(1 / underDec / totOu).toFixed(4) });
          }
          if (!intlOdds.h && intlOdds.ouLine == null) intlOdds = null;
        }

        // Extract lastFiveGames form & goals
        let lastFive = null;
        if (Array.isArray(sj.lastFiveGames) && sj.lastFiveGames.length >= 2) {
          const parseL5 = (entry) => {
            const seq = [];
            let gf = 0, ga = 0, cnt = 0;
            for (const e of (entry.events || []).slice(0, 5)) {
              const r = String(e.gameResult || '').toUpperCase();
              if (r === 'W' || r === 'D' || r === 'L') seq.push(r);
              const mSc = String(e.score || '').match(/^\s*(\d+)\s*[-:]\s*(\d+)/);
              if (mSc) {
                const s1 = +mSc[1], s2 = +mSc[2];
                if (r === 'W') { gf += Math.max(s1, s2); ga += Math.min(s1, s2); }
                else if (r === 'L') { gf += Math.min(s1, s2); ga += Math.max(s1, s2); }
                else { gf += s1; ga += s2; }
                cnt++;
              }
            }
            return { team: (entry.team && entry.team.displayName) || '', str: seq.join(''), avgGf: cnt ? +(gf / cnt).toFixed(2) : null, avgGa: cnt ? +(ga / cnt).toFixed(2) : null };
          };
          const a1 = parseL5(sj.lastFiveGames[0]);
          const a2 = parseL5(sj.lastFiveGames[1]);
          const isFirstHome = norm(a1.team).includes(hEn) || hEn.includes(norm(a1.team));
          const hf = isFirstHome ? a1 : a2;
          const af = isFirstHome ? a2 : a1;
          lastFive = { homeStr: hf.str, awayStr: af.str, homeAvgGf: hf.avgGf, homeAvgGa: hf.avgGa, awayAvgGf: af.avgGf, awayAvgGa: af.avgGa };
        }

        return {
          ok: true, found: true, venue,
          injuries: items,
          headlines,
          intlOdds,
          lastFive,
          note: items.length
            ? `偵測到 ${items.length} 條傷停名單，已同步國際莊家賠率與近5場真實戰績！`
            : '已成功拉取 ESPN 國際莊家賠率、近5場戰績及新聞情報，暫無重大新增傷停報告。'
        };
      }
      return { ok: true, found: true, injuries: [], headlines: [], note: `已找到賽事 ${ev.shortName || ev.name}，暫未有公開傷停明細。` };
    } catch (_) {
      return { ok: false, note: '解析 ESPN 傷停情報時發生錯誤。' };
    }
  }

  /* ==================== v2.2 STEAM RADAR (ODDS HISTORY INGESTION) ==================== */
  function ingestOddsHistoryCsv(historyCsvText) {
    if (!historyCsvText) return { earlyRows: [], timelineCount: 0, matchCount: 0 };
    const rows = parseCsv(historyCsvText, false);
    if (!rows.length) return { earlyRows: [], timelineCount: 0, matchCount: 0 };

    const grouped = {};
    for (const r of rows) {
      const stUp = String(r.Status || 'PREEVENT').toUpperCase();
      if (stUp && !stUp.includes('PRE')) continue; // Strictly pre-match smart money only!
      const id = r.FrontEndID || r.MatchID;
      const h = safeFloat(r.HAD_H), d = safeFloat(r.HAD_D), a = safeFloat(r.HAD_A);
      if (!id || !h || !d || !a) continue;
      const tsFull = String(r.Timestamp || r.UpdatedAt || '');
      const tShort = tsFull.length >= 16 ? tsFull.slice(11, 16) : (tsFull || '早盤');
      if (!grouped[id]) grouped[id] = [];
      grouped[id].push({
        tsFull, t: tShort, h, d, a,
        hdcLine: r.HDC_Line || '', hdcH: safeFloat(r.HDC_H), hdcA: safeFloat(r.HDC_A),
        hilLine: r.HIL_Line || '', hilHi: safeFloat(r.HIL_High), hilLo: safeFloat(r.HIL_Low),
        rawRow: r,
      });
    }

    const key = getTimelineKey();
    let db = {};
    try { db = JSON.parse(readFile(key) || '{}'); } catch (_) { db = {}; }

    const earlyRows = [];
    let totalPts = 0;
    for (const [id, arr] of Object.entries(grouped)) {
      arr.sort((x, y) => x.tsFull.localeCompare(y.tsFull));
      // Deduplicate unchanged consecutive HAD/HDC/HIL quotes
      const dedup = [];
      for (const pt of arr) {
        const last = dedup[dedup.length - 1];
        if (!last || last.h !== pt.h || last.d !== pt.d || last.a !== pt.a ||
            last.hdcLine !== pt.hdcLine || last.hdcH !== pt.hdcH ||
            last.hilLine !== pt.hilLine || last.hilHi !== pt.hilHi) {
          dedup.push({
            t: pt.t, h: pt.h, d: pt.d, a: pt.a,
            hdcLine: pt.hdcLine, hdcH: pt.hdcH, hdcA: pt.hdcA,
            hilLine: pt.hilLine, hilHi: pt.hilHi, hilLo: pt.hilLo,
          });
        }
      }
      if (dedup.length) {
        // Keep earliest point + up to 23 most recent change points
        const trimmed = dedup.length > 24 ? [dedup[0], ...dedup.slice(-23)] : dedup;
        db[id] = trimmed;
        totalPts += trimmed.length;
        const first = arr[0];
        earlyRows.push({
          MatchID: first.rawRow.MatchID || id,
          FrontEndID: id,
          HAD_H: first.h, HAD_D: first.d, HAD_A: first.a,
          HIL_High: first.hilHi || '',
          UpdatedAt: first.tsFull,
        });
      }
    }
    saveFile(key, JSON.stringify(db));
    return { earlyRows, timelineCount: totalPts, matchCount: earlyRows.length };
  }

  function buildSteamRadar(matches) {
    let db = {};
    try { db = JSON.parse(readFile(getTimelineKey()) || '{}'); } catch (_) { db = {}; }

    const hotDrops = [];
    const driftAlarms = [];
    const ahOuMoves = [];

    for (const m of (matches || [])) {
      const stUp = String(m.status || 'PREEVENT').toUpperCase();
      if (stUp && !stUp.includes('PRE')) continue;
      const pts = Array.isArray(db[m.id]) ? db[m.id] : [];
      if (pts.length < 2) continue;

      const open = pts[0];
      const curr = pts[pts.length - 1];
      const sOpen = devigShin([open.h, open.d, open.a]);
      const sCurr = devigShin([curr.h, curr.d, curr.a]);
      const dH = +((sCurr[0] - sOpen[0]) * 100).toFixed(2);
      const dA = +((sCurr[2] - sOpen[2]) * 100).toFixed(2);

      // Hot sharp money drops (>= +1.5% Shin probability surge)
      if (dH >= 1.5 || dA >= 1.5) {
        const isHome = dH >= dA;
        hotDrops.push({
          match: m,
          side: isHome ? 'H' : 'A',
          sideLabel: isHome ? `🔥 主勝落飛 (${m.home})` : `🔥 客勝落飛 (${m.away})`,
          openOdds: isHome ? open.h : open.a,
          currOdds: isHome ? curr.h : curr.a,
          deltaProb: isHome ? dH : dA,
          snapshots: pts.length,
          openTime: open.t,
          currTime: curr.t,
          points: pts.map((p) => ({ label: p.t, y: isHome ? p.h : p.a })),
        });
      }

      // Favorite drifting UP alarm (sub-2.15 favorite losing >= 1.5% market share)
      if (open.h <= 2.15 && dH <= -1.5) {
        driftAlarms.push({
          match: m,
          side: 'H',
          sideLabel: `🟨 主大熱升水走資 (${m.home})`,
          openOdds: open.h, currOdds: curr.h, deltaProb: dH,
          snapshots: pts.length, openTime: open.t, currTime: curr.t,
          points: pts.map((p) => ({ label: p.t, y: p.h })),
        });
      } else if (open.a <= 2.15 && dA <= -1.5) {
        driftAlarms.push({
          match: m,
          side: 'A',
          sideLabel: `🟨 客大熱升水走資 (${m.away})`,
          openOdds: open.a, currOdds: curr.a, deltaProb: dA,
          snapshots: pts.length, openTime: open.t, currTime: curr.t,
          points: pts.map((p) => ({ label: p.t, y: p.a })),
        });
      }

      // HDC (Asian Handicap) line shift or sharp odds drop
      const hdcPts = pts.filter((p) => p.hdcH && p.hdcA);
      if (hdcPts.length >= 2) {
        const oHdc = hdcPts[0], cHdc = hdcPts[hdcPts.length - 1];
        const lineChanged = oHdc.hdcLine && cHdc.hdcLine && oHdc.hdcLine !== cHdc.hdcLine;
        const dropH = +(oHdc.hdcH - cHdc.hdcH).toFixed(2);
        const dropA = +(oHdc.hdcA - cHdc.hdcA).toFixed(2);
        if (lineChanged || dropH >= 0.08 || dropA >= 0.08) {
          const isH = lineChanged ? (parseAhLine(cHdc.hdcLine) < parseAhLine(oHdc.hdcLine)) : (dropH >= dropA);
          ahOuMoves.push({
            match: m,
            market: 'HDC',
            sideLabel: lineChanged
              ? `🎯 讓球變盤 [${oHdc.hdcLine} → ${cHdc.hdcLine}]`
              : (isH ? `🎯 讓球主急跌 (${m.home} ${cHdc.hdcLine})` : `🎯 讓球客急跌 (${m.away} ${cHdc.hdcLine})`),
            openOdds: isH ? oHdc.hdcH : oHdc.hdcA,
            currOdds: isH ? cHdc.hdcH : cHdc.hdcA,
            deltaProb: lineChanged ? 3.5 : +(Math.max(dropH, dropA) * 20).toFixed(1),
            snapshots: hdcPts.length,
            openTime: oHdc.t,
            currTime: cHdc.t,
            points: hdcPts.map((p) => ({ label: p.t, y: isH ? p.hdcH : p.hdcA })),
          });
        }
      }

      // HIL (Over/Under) line shift or sharp odds drop
      const hilPts = pts.filter((p) => p.hilHi && p.hilLo);
      if (hilPts.length >= 2) {
        const oHil = hilPts[0], cHil = hilPts[hilPts.length - 1];
        const lineChanged = oHil.hilLine && cHil.hilLine && oHil.hilLine !== cHil.hilLine;
        const dropO = +(oHil.hilHi - cHil.hilHi).toFixed(2);
        const dropU = +(oHil.hilLo - cHil.hilLo).toFixed(2);
        if (lineChanged || dropO >= 0.08 || dropU >= 0.08) {
          const isO = lineChanged ? (parseFloat(cHil.hilLine) > parseFloat(oHil.hilLine)) : (dropO >= dropU);
          ahOuMoves.push({
            match: m,
            market: 'HIL',
            sideLabel: lineChanged
              ? `⚽ 大細變盤 [${oHil.hilLine} → ${cHil.hilLine}]`
              : (isO ? `⚽ 入球大急跌 (Over ${cHil.hilLine})` : `⚽ 入球細急跌 (Under ${cHil.hilLine})`),
            openOdds: isO ? oHil.hilHi : oHil.hilLo,
            currOdds: isO ? cHil.hilHi : cHil.hilLo,
            deltaProb: lineChanged ? 3.2 : +(Math.max(dropO, dropU) * 20).toFixed(1),
            snapshots: hilPts.length,
            openTime: oHil.t,
            currTime: cHil.t,
            points: hilPts.map((p) => ({ label: p.t, y: isO ? p.hilHi : p.hilLo })),
          });
        }
      }
    }

    hotDrops.sort((a, b) => b.deltaProb - a.deltaProb);
    driftAlarms.sort((a, b) => a.deltaProb - b.deltaProb);
    ahOuMoves.sort((a, b) => b.deltaProb - a.deltaProb);
    return {
      hotDrops: hotDrops.slice(0, 12),
      driftAlarms: driftAlarms.slice(0, 8),
      ahOuMoves: ahOuMoves.slice(0, 12),
      trackedMatches: Object.keys(db).length,
    };
  }

  /* ==================== v2.2 SINGLE-MATCH "問波神" DEEP AI BREAKDOWN ==================== */
  function singleAiCacheKey(matchId) {
    const todayTag = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    return 'or_single_v1_' + todayTag + '_' + String(matchId || '').replace(/[^a-zA-Z0-9_-]/g, '_');
  }

  function getCachedSingleAi(matchId) {
    try {
      const raw = readFile(singleAiCacheKey(matchId));
      if (raw) {
        const obj = JSON.parse(raw);
        if (obj && obj.tactical_deep) return obj;
      }
    } catch (_) {}
    return null;
  }

  async function askBoshenSingleMatch(match, apiKey, forceRefresh = false, customQuestion = '') {
    const cfg = getAiProviderConfig();
    if (!cfg.xaiKey && !(apiKey || cfg.orKey)) {
      return { ok: false, error: '未設定 Grok (xAI) 或 OpenRouter API Key，請先到「⚙️ 系統設定」貼上 Key。' };
    }
    const qClean = String(customQuestion || '').trim();
    if (!forceRefresh && !qClean) {
      const cached = getCachedSingleAi(match.id);
      if (cached) return { ok: true, cached: true, data: cached };
    }

    const tl = getMatchTimeline(match.id);
    const tlSummary = tl.length >= 2
      ? `${tl[0].t} 主${tl[0].h}/客${tl[0].a} → ${tl[tl.length - 1].t} 主${tl[tl.length - 1].h}/客${tl[tl.length - 1].a} (${tl.length}筆快照)`
      : match.steam;

    const payload = {
      id: match.id, league: match.tournament, match: `${match.home} vs ${match.away}`, kickoff: match.kickoff,
      had: match.had, hdc_line: match.hdcLine, hil_line: match.hilLine, chl_line: match.chlLine,
      models_1x2: match.models, consensus: match.consensus, tier: match.tier,
      home_stats: { elo: match.hp.elo, form: match.hp.form_str, xg: match.hp.xg5, xga: match.hp.xga5 },
      away_stats: { elo: match.ap.elo, form: match.ap.form_str, xg: match.ap.xg5, xga: match.ap.xga5 },
      expected_goals: { home: match.dc.lh, away: match.dc.la, total: match.dc.totalGoals, top_scores: match.dc.topScores },
      expected_corners: match.expectedCorners,
      odds_timeline: tlSummary,
      intl_odds: match.intel && match.intel.intlOdds ? match.intel.intlOdds : null,
      last_five_real: match.intel && match.intel.lastFive ? match.intel.lastFive : null,
      news_injuries: match.intel ? { injuries: match.intel.injuries || [], news: match.intel.news || [], riskFlags: match.intel.riskFlags || [] } : null,
      top_ev_markets: (match.allCandidates || match.candidates || []).slice(0, 8).map((c) => `${c.sel} @ ${c.odds} (勝率${c.prob}%, EV ${c.ev}%, 水${c.marketVig}%)`),
    };

    const extraQPrompt = qClean ? `\n用戶特別追問：「${qClean}」（請在 bet_plan 或 tactical_deep 中正面、具體回答此問題！）\n` : '';
    const prompt =
      '你是香港賽馬會(HKJC)頂尖足球量化專家「波神」。請用香港繁體中文（生動地道港式波經風格）針對呢一場賽事做深度單場拆局，只輸出純JSON物件，不要markdown：\n' +
      'JSON 必須包含 6 個字串欄位：\n' +
      '1. headline (12-22字精闢標題)\n' +
      '2. tactical_deep (60-95字基本面、Elo/xG與戰術風格深度拆解)\n' +
      '3. steam_read (40-70字馬會盤口抽水結構與早盤落飛/走資資金解讀)\n' +
      '4. score_view (35-55字預期入球、波膽及角球/半場走勢看法)\n' +
      '5. bet_plan (40-65字最抵實戰投注策略，講明主盤/副選及注碼心法)\n' +
      '6. avoid_warning (25-45字最應該避開嘅陷阱盤口或臨場風險)\n' +
      extraQPrompt +
      '賽事完整數據：\n' + JSON.stringify(payload);

    const aiRes = await callPreferredAi(prompt, {
      orKey: apiKey,
      maxTokens: 1800,
      temperature: 0.25,
      liveSearch: cfg.xaiLiveSearch,
      title: 'BoshenFly Ask-Boshen v5.1',
    });
    if (!aiRes.ok) return { ok: false, error: aiRes.error };
    try {
      const parsed = extractJson(aiRes.text);
      if (parsed && parsed.tactical_deep && parsed.bet_plan) {
        const out = { ...parsed, model: aiRes.model, at: new Date().toTimeString().slice(0, 5) };
        saveFile(singleAiCacheKey(match.id), JSON.stringify(out));
        return { ok: true, cached: false, data: out };
      }
      return { ok: false, error: 'AI 回傳 JSON 欄位不足' };
    } catch (_) {
      return { ok: false, error: '解析 AI 拆局報告失敗' };
    }
  }

  // Smart Google Drive URL resolver (Apps Script JSON OR direct Drive share link OR raw CSV)
  async function pullFromDriveUrl(rawUrl) {
    let url = (rawUrl || '').trim();
    if (!url) throw new Error('未設定 Google Drive 網址');

    const fileMatch = url.match(/drive\.google\.com\/file\/d\/([^\/\?]+)/);
    if (fileMatch) {
      url = `https://drive.google.com/uc?export=download&id=${fileMatch[1]}`;
    }

    const res = await nativeHttp('GET', url, {});
    if (!res.ok) throw new Error(`HTTP ${res.status || '網路錯誤'}`);
    const body = (res.body || '').trim();

    if (body.startsWith('{')) {
      const js = JSON.parse(body);
      if (js.error) throw new Error(js.error);
      if (!js.latest_csv) throw new Error('JSON 缺少 latest_csv');
      return {
        latestName: js.latest_name || 'live_odds_latest.csv',
        latestCsv: js.latest_csv,
        earlyName: js.early_name || null,
        earlyCsv: js.early_csv || null,
        historyName: js.history_name || null,
        historyCsv: js.history_csv || null,
      };
    }

    if (body.includes('HomeTeam') && body.includes('HAD_H')) {
      return {
        latestName: 'drive_' + new Date().toISOString().slice(0, 10) + '.csv',
        latestCsv: body,
        earlyName: null,
        earlyCsv: null,
        historyName: null,
        historyCsv: null,
      };
    }
    throw new Error('回傳內容非馬會 CSV（請確認連結權限或 Apps Script 設定）');
  }

  /* ==================== v2.8 LIVE IN-PLAY (走地) AI ANALYSIS ENGINE ==================== */
  function analyzeInPlayMatch(scrMatch, bundle) {
    if (!scrMatch) return null;
    const p = scrMatch.pools || {};
    const rr = scrMatch.runningResult || {};
    const curH = rr.homeScore != null ? Number(rr.homeScore) : 0;
    const curA = rr.awayScore != null ? Number(rr.awayScore) : 0;
    const curG = curH + curA;
    const cH = rr.homeCorner != null ? Number(rr.homeCorner) : null;
    const cA = rr.awayCorner != null ? Number(rr.awayCorner) : null;
    const cTot = rr.corner != null ? Number(rr.corner) : (cH != null && cA != null ? cH + cA : null);

    const stUp = String(scrMatch.status || '').toUpperCase();
    const koMs = Date.parse(String(scrMatch.kickOffTime || ''));
    const refMs = Date.parse(String(scrMatch.updatedAt || '')) || Date.now();
    const rawElapsed = isFinite(koMs) ? Math.max(1, Math.round((refMs - koMs) / 60000)) : 45;

    let minute = 45, phaseLabel = '即場中';
    if (stUp === 'HALFTIME' || stUp === 'FIRSTHALFCOMPLETED') {
      minute = 45; phaseLabel = '半場休息 (45\')';
    } else if (stUp.includes('FIRSTHALF')) {
      minute = Math.max(5, Math.min(44, rawElapsed));
      phaseLabel = `上半場 (~${minute}')`;
    } else if (stUp.includes('SECONDHALF')) {
      minute = Math.max(48, Math.min(86, rawElapsed - 15));
      phaseLabel = `下半場 (~${minute}')`;
    } else if (stUp.includes('EXTRA')) {
      minute = 100; phaseLabel = '加時賽';
    } else {
      minute = Math.max(10, Math.min(85, rawElapsed > 55 ? rawElapsed - 15 : rawElapsed));
      phaseLabel = `即場中 (~${minute}')`;
    }

    const remMins = Math.max(4, 90 - minute);
    const remFrac = remMins / 90;

    const home = (scrMatch.homeTeam && (scrMatch.homeTeam.name_ch || scrMatch.homeTeam.name_en)) || '';
    const away = (scrMatch.awayTeam && (scrMatch.awayTeam.name_ch || scrMatch.awayTeam.name_en)) || '';
    const tour = (scrMatch.tournament && (scrMatch.tournament.name_ch || scrMatch.tournament.name_en)) || '';
    const teamDb = (bundle && bundle.team_db) || {};
    const baseElo = LEAGUE_ELO[tour] || 1450;
    const hp = teamDb[home] || { en: home, elo: baseElo, form5: 1.35, xg5: 1.35, xga5: 1.35, rest: 6, form_str: 'N/A', src: 'Market-Implied Prior' };
    const ap = teamDb[away] || { en: away, elo: baseElo, form5: 1.35, xg5: 1.35, xga5: 1.35, rest: 6, form_str: 'N/A', src: 'Market-Implied Prior' };

    // Base remaining-time xG from team strength + game script + corner pressure
    let baseH = Math.max(0.55, Math.min(2.8, 0.5 * (hp.xg5 + ap.xga5) * 1.06));
    let baseA = Math.max(0.45, Math.min(2.5, 0.5 * (ap.xg5 + hp.xga5) * 0.94));
    const scoreDiff = curH - curA;
    if (scoreDiff === 1) { baseA *= 1.18; baseH *= 1.05; }
    else if (scoreDiff === -1) { baseH *= 1.18; baseA *= 1.05; }
    else if (scoreDiff >= 2) { baseH *= 0.90; baseA *= 1.10; }
    else if (scoreDiff <= -2) { baseA *= 0.90; baseH *= 1.10; }

    let pressureNote = '';
    if (cH != null && cA != null && (cH + cA) >= 4) {
      const cDiff = cH - cA;
      if (cDiff >= 4) {
        baseH *= 1.16;
        pressureNote = `🚩 主隊角球大幅壓制 (${cH}-${cA})，進攻攻勢明顯佔優`;
      } else if (cDiff <= -4) {
        baseA *= 1.16;
        pressureNote = `🚩 客隊角球大幅壓制 (${cH}-${cA})，${scoreDiff > 0 ? '落後反撲攻勢極猛！' : '客隊反客為主施壓！'}`;
      }
    }

    const remLh = +(Math.max(0.08, Math.min(2.5, baseH * remFrac))).toFixed(2);
    const remLa = +(Math.max(0.08, Math.min(2.5, baseA * remFrac))).toFixed(2);
    const mat = buildDcMatrix(remLh, remLa, -0.08);

    // Project final 90m probabilities & Top-3 final scores
    let pH = 0, pD = 0, pA = 0;
    const scoreProbs = [];
    for (let di = 0; di <= MAX_GOALS; di++) {
      for (let dj = 0; dj <= MAX_GOALS; dj++) {
        const pr = mat[di][dj];
        const fh = curH + di, fa = curA + dj;
        if (fh > fa) pH += pr;
        else if (fh === fa) pD += pr;
        else pA += pr;
        scoreProbs.push([`${fh}-${fa}`, pr]);
      }
    }
    scoreProbs.sort((a, b) => b[1] - a[1]);
    const topScores = scoreProbs.slice(0, 3).map(([s, pr]) => [s, +(pr * 100).toFixed(1)]);

    // Blend with live HAD Shin market (65% live market / 35% remaining-time Poisson)
    const hadO = p.HAD && p.HAD.odds;
    const hadH = hadO && safeFloat(hadO.H), hadD = hadO && safeFloat(hadO.D), hadA = hadO && safeFloat(hadO.A);
    const hadVig = (hadH && hadD && hadA) ? +calcOverround([hadH, hadD, hadA]).toFixed(1) : 0;
    const dcProbs = [pH, pD, pA];
    let liveProbs = dcProbs;
    if (hadVig > 0) {
      const sh = devigShin([hadH, hadD, hadA]);
      const raw = [0, 1, 2].map((i) => 0.65 * sh[i] + 0.35 * dcProbs[i]);
      const sm = raw[0] + raw[1] + raw[2];
      liveProbs = raw.map((x) => x / sm);
    }

    const cands = [];
    const pushLive = (market, marketType, sel, odds, prob, vig) => {
      if (!odds || odds <= 1.02) return;
      const imp = 1 / odds;
      const ev = (prob * odds - 1) * 100;
      cands.push({
        market, marketType, sel, odds, marketVig: vig,
        prob: +(prob * 100).toFixed(1),
        imp: +(imp * 100).toFixed(1),
        ev: +ev.toFixed(2),
        kelly: kellyPct(prob, odds),
      });
    };

    if (hadVig > 0) {
      pushLive('即場主客和', 'HAD', '主勝 HAD-H', hadH, liveProbs[0], hadVig);
      pushLive('即場主客和', 'HAD', '和局 HAD-D', hadD, liveProbs[1], hadVig);
      pushLive('即場主客和', 'HAD', '客勝 HAD-A', hadA, liveProbs[2], hadVig);
    }

    // Live HIL (Over/Under)
    const hilO = p.HIL && p.HIL.odds;
    const hilLine = p.HIL && safeFloat(p.HIL.condition);
    const hilHi = hilO && safeFloat(hilO.H), hilLo = hilO && safeFloat(hilO.L);
    const hilVig = (hilLine && hilHi && hilLo) ? +calcOverround([hilHi, hilLo]).toFixed(1) : 0;
    if (hilVig > 0) {
      let po = 0, pu = 0;
      for (let di = 0; di <= MAX_GOALS; di++) {
        for (let dj = 0; dj <= MAX_GOALS; dj++) {
          const tot = curG + di + dj;
          if (tot > hilLine + 1e-5) po += mat[di][dj];
          else if (tot < hilLine - 1e-5) pu += mat[di][dj];
        }
      }
      const dcO = po / Math.max(1e-6, po + pu);
      const sh = devigShin([hilHi, hilLo]);
      const bO = 0.62 * sh[0] + 0.38 * dcO;
      pushLive('即場入球大細', 'HIL', `入球大 Over ${hilLine}`, hilHi, bO, hilVig);
      pushLive('即場入球大細', 'HIL', `入球細 Under ${hilLine}`, hilLo, 1 - bO, hilVig);
    }

    // Live HDC (Asian Handicap — HKJC evaluates on Full-Time 90m Score + HDC_Line)
    const hdcO = p.HDC && p.HDC.odds;
    const hdcLine = p.HDC && parseAhLine(p.HDC.condition);
    const hdcH = hdcO && safeFloat(hdcO.H), hdcA = hdcO && safeFloat(hdcO.A);
    const hdcVig = (hdcLine !== null && hdcH && hdcA) ? +calcOverround([hdcH, hdcA]).toFixed(1) : 0;
    if (hdcVig > 0) {
      const sh = devigShin([hdcH, hdcA]);
      const frac = Math.abs(hdcLine * 4) % 2;
      const subLines = Math.abs(frac - 1) < 1e-3 ? [hdcLine - 0.25, hdcLine + 0.25] : [hdcLine];
      let covH = 0;
      const w = 1 / subLines.length;
      for (const sl of subLines) {
        for (let di = 0; di <= MAX_GOALS; di++) {
          for (let dj = 0; dj <= MAX_GOALS; dj++) {
            const diff = ((curH + di) - (curA + dj)) + sl;
            if (diff > 1e-5) covH += w * mat[di][dj];
            else if (Math.abs(diff) <= 1e-5) covH += w * mat[di][dj] * 0.5;
          }
        }
      }
      // Guard against stale line right after a goal: cap DC shift within +-0.08 of live market
      const bH = Math.max(sh[0] - 0.08, Math.min(sh[0] + 0.08, 0.65 * sh[0] + 0.35 * covH));
      pushLive('即場讓球盤', 'HDC', 'HDC ' + ahLabel(hdcLine, 'H'), hdcH, bH, hdcVig);
      pushLive('即場讓球盤', 'HDC', 'HDC ' + ahLabel(hdcLine, 'A'), hdcA, 1 - bH, hdcVig);
    }

    // Live CHL (Corners Over/Under)
    const chlO = p.CHL && p.CHL.odds;
    const chlLine = p.CHL && safeFloat(p.CHL.condition);
    const chlHi = chlO && safeFloat(chlO.H), chlLo = chlO && safeFloat(chlO.L);
    const chlVig = (chlLine && chlHi && chlLo) ? +calcOverround([chlHi, chlLo]).toFixed(1) : 0;
    let projCorners = null;
    if (chlVig > 0) {
      const curC = cTot != null ? cTot : Math.round((minute / 90) * 9.5);
      const pacePer90 = minute >= 15 ? (curC / minute) * 90 : 9.8;
      const blendedPace = 0.55 * pacePer90 + 0.45 * 9.8;
      projCorners = +(curC + blendedPace * remFrac * (Math.abs(scoreDiff) === 1 ? 1.12 : 0.96)).toFixed(1);
      const sh = devigShin([chlHi, chlLo]);
      const shift = Math.max(-0.06, Math.min(0.06, (projCorners - chlLine) * 0.035));
      const bO = Math.max(0.12, Math.min(0.88, sh[0] + shift));
      pushLive('即場角球大細', 'CHL', `角球大 Over ${chlLine}`, chlHi, bO, chlVig);
      pushLive('即場角球大細', 'CHL', `角球細 Under ${chlLine}`, chlLo, 1 - bO, chlVig);
    }

    cands.sort((a, b) => b.ev - a.ev);
    const bestLive = cands[0] || null;
    const summary = `現時 ${phaseLabel} 比數 ${curH}-${curA}${cTot != null ? `（角球 ${cH ?? '?'}-${cA ?? '?'}，共 ${cTot} 個）` : ''}。` +
      `剩餘約 ${remMins} 分鐘預期再入球 主${remLh} : 客${remLa}（合共再入 ${(remLh + remLa).toFixed(2)} 球），最熱完場波膽 ${topScores.map((s) => `${s[0]}(${s[1]}%)`).join(' / ')}。` +
      (pressureNote ? ` ${pressureNote}。` : '');

    const tip = bestLive && bestLive.ev >= 1.5
      ? `即場值博焦點：${bestLive.sel} @ ${bestLive.odds}（模型估勝率 ${bestLive.prob}% vs 隱含 ${bestLive.imp}%，EV +${bestLive.ev}%，抽水 ${bestLive.marketVig}%）。`
      : '即場馬會盤口貼近實時泊松分佈，暫未見大幅錯價，建議等臨場水位再回落先出手。';

    return {
      id: scrMatch.frontEndId || scrMatch.id,
      matchId: scrMatch.id,
      tournament: tour,
      home, away,
      phaseLabel, minute, remMins,
      curH, curA, cH, cA, cTot, projCorners,
      remLh, remLa,
      probs: liveProbs.map((x) => +(x * 100).toFixed(1)),
      topScores,
      pressureNote,
      summary, tip,
      candidates: cands,
      bestLive,
      pools: p,
      updatedAt: scrMatch.updatedAt || '',
    };
  }

  async function askBoshenInPlay(liveObj, apiKey, customQuestion = '') {
    const cfg = getAiProviderConfig();
    if (!cfg.xaiKey && !(apiKey || cfg.orKey)) {
      return { ok: false, error: '未設定 Grok (xAI) 或 OpenRouter API Key，請先到「⚙️ 系統設定」貼上 Key。' };
    }
    const qClean = String(customQuestion || '').trim();
    const payload = {
      match: `${liveObj.home} vs ${liveObj.away}`,
      league: liveObj.tournament,
      phase: liveObj.phaseLabel,
      score: `${liveObj.curH}-${liveObj.curA}`,
      corners: liveObj.cTot != null ? `${liveObj.cH ?? '?'}-${liveObj.cA ?? '?'} (共${liveObj.cTot})` : 'N/A',
      remaining_mins: liveObj.remMins,
      remaining_xg: { home: liveObj.remLh, away: liveObj.remLa },
      live_1x2_prob: liveObj.probs,
      top_final_scores: liveObj.topScores,
      projected_corners: liveObj.projCorners,
      pressure: liveObj.pressureNote,
      live_markets: (liveObj.candidates || []).slice(0, 8).map((c) => `${c.sel} @ ${c.odds} (勝率${c.prob}%, EV ${c.ev}%)`),
    };
    const qPart = qClean ? `\n用戶即場追問：「${qClean}」（請直接針對此問題給予明確建議！）\n` : '';
    const prompt =
      '你是香港賽馬會(HKJC)頂尖「走地波」實時量化專家「波神」。請用香港繁體中文（地道爽快港式波經風格）針對呢場進行中賽事做即場拆局，只輸出純JSON物件（不要markdown）：\n' +
      'JSON 必須包含 4 個字串欄位：\n' +
      '1. headline (12-22字即場局勢標題)\n' +
      '2. momentum_read (45-80字現時比數、角球壓制、節奏與反撲/守和局勢拆解)\n' +
      '3. live_bet_plan (45-80字最抵走地落注策略，講明追邊個盤口/大細/角球定忍手)\n' +
      '4. trap_warning (25-45字走地最易中伏嘅陷阱盤口或尾段風險)\n' +
      qPart +
      '即場數據：\n' + JSON.stringify(payload);

    const aiRes = await callPreferredAi(prompt, {
      orKey: apiKey,
      maxTokens: 1200,
      temperature: 0.25,
      liveSearch: false,
      title: 'BoshenFly Live In-Play AI v5.1',
    });
    if (!aiRes.ok) return { ok: false, error: aiRes.error };
    try {
      const parsed = extractJson(aiRes.text);
      if (parsed && parsed.momentum_read && parsed.live_bet_plan) {
        return { ok: true, data: { ...parsed, model: aiRes.model, at: new Date().toTimeString().slice(0, 5) } };
      }
      return { ok: false, error: 'AI 回傳格式不完整' };
    } catch (_) {
      return { ok: false, error: '解析即場 AI 報告失敗' };
    }
  }

  return {
    b64DecodeUtf8, getPref, setPref, saveFile, readFile, readBundledAsset, nativeHttp,
    getAiProviderConfig, hasAnyAiKey, testGrokConnection, callGrokCompletion, callPreferredAi, lookupScoresWithGrok,
    parseCsv, analyzeAll, analyzeInPlayMatch, askBoshenInPlay, buildOverview, getQuotaState, checkOpenRouterQuota,
    runOpenRouterAnalysis, pullFromDriveUrl,
    recordOddsTimeline, getMatchTimeline, ingestOddsHistoryCsv, buildSteamRadar,
    recordPredictionsForBacktest, evaluateBacktestFromCsv, evaluateBacktestFromResults, getBacktestStats, getEffectiveWeights,
    fetchMatchInjuryIntel, getCachedSingleAi, askBoshenSingleMatch,
  };
})();
