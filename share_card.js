/* BoshenFly v2.2 — Offline HTML5 Canvas LuLu Piggy Comic Share Poster (PNG) Generator */
window.BoshenShareCard = (function () {
  const FONT = '"PingFang HK", "Noto Sans TC", "Microsoft JhengHei", -apple-system, sans-serif';

  function loadImg(src) {
    return new Promise((resolve) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => resolve(null);
      im.src = src;
    });
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  function wrapLines(ctx, text, maxW, maxLines = 3) {
    const chars = Array.from(String(text || ''));
    const lines = [];
    let cur = '';
    for (const ch of chars) {
      if (ch === '\n') { lines.push(cur); cur = ''; continue; }
      if (ctx.measureText(cur + ch).width > maxW && cur) {
        lines.push(cur);
        cur = ch;
        if (lines.length >= maxLines) break;
      } else {
        cur += ch;
      }
    }
    if (cur && lines.length < maxLines) lines.push(cur);
    return lines;
  }

  function drawCircleSticker(ctx, img, cx, cy, rad) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, rad, 0, Math.PI * 2);
    ctx.fillStyle = '#FFFFFF';
    ctx.fill();
    ctx.clip();
    if (img) ctx.drawImage(img, cx - rad, cy - rad, rad * 2, rad * 2);
    ctx.restore();
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, rad, 0, Math.PI * 2);
    ctx.lineWidth = 5;
    ctx.strokeStyle = '#6D2A1C';
    ctx.stroke();
    ctx.restore();
  }

  function drawPill(ctx, x, y, text, bg, fg, border = '#6D2A1C') {
    ctx.save();
    ctx.font = `800 20px ${FONT}`;
    const tw = ctx.measureText(text).width;
    const pw = tw + 26, ph = 34;
    roundRect(ctx, x, y, pw, ph, 17);
    ctx.fillStyle = bg;
    ctx.fill();
    if (border) { ctx.lineWidth = 2.5; ctx.strokeStyle = border; ctx.stroke(); }
    ctx.fillStyle = fg;
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x + 13, y + ph / 2 + 1);
    ctx.restore();
    return pw;
  }

  function drawStadiumBackdrop(ctx, W, H) {
    const bg = ctx.createLinearGradient(0, 0, 0, H);
    bg.addColorStop(0, '#AEE2FF');
    bg.addColorStop(0.32, '#E9F8FF');
    bg.addColorStop(0.86, '#FFFDF6');
    bg.addColorStop(1, '#DFF7D2');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    // Cute soft clouds
    ctx.fillStyle = 'rgba(255,255,255,0.72)';
    [[85, 70, 34], [120, 62, 42], [156, 72, 30], [620, 86, 32], [658, 76, 40], [696, 86, 28]].forEach(([x, y, r]) => {
      ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
    });

    // Bottom green stadium turf arc
    ctx.save();
    ctx.fillStyle = '#7ED947';
    ctx.beginPath();
    ctx.ellipse(W / 2, H + 42, W * 0.72, 118, 0, Math.PI, 0, false);
    ctx.fill();
    ctx.lineWidth = 4;
    ctx.strokeStyle = '#6D2A1C';
    ctx.stroke();
    ctx.restore();

    // Outer comic frame
    roundRect(ctx, 18, 18, W - 36, H - 36, 36);
    ctx.lineWidth = 5;
    ctx.strokeStyle = '#6D2A1C';
    ctx.stroke();
  }

  function drawHeader(ctx, W, mascotImg, subtitle) {
    // Header card
    roundRect(ctx, 42, 42, W - 84, 122, 28);
    ctx.fillStyle = '#FFFFFF';
    ctx.fill();
    ctx.lineWidth = 4;
    ctx.strokeStyle = '#6D2A1C';
    ctx.stroke();

    drawCircleSticker(ctx, mascotImg, 108, 103, 46);

    ctx.fillStyle = '#6D2A1C';
    ctx.font = `900 36px ${FONT}`;
    ctx.textBaseline = 'alphabetic';
    ctx.fillText('波神帶你飛', 174, 96);

    drawPill(ctx, 372, 66, '⚡ v3.5 戰情儀錶盤', '#FFC928', '#6D2A1C', '#6D2A1C');

    ctx.fillStyle = '#755C56';
    ctx.font = `700 21px ${FONT}`;
    ctx.fillText(subtitle, 174, 134);
  }

  function drawFooter(ctx, W, H, tsText) {
    ctx.fillStyle = '#FFFFFF';
    ctx.font = `900 20px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.fillText(`🐷 波神帶你飛 · HKJC 4大模型量化AI  |  ${tsText}`, W / 2, H - 36);
    ctx.textAlign = 'left';
  }

  async function renderFocusPoster(rec, altIdx = 0) {
    const W = 760;
    const p = rec.parlay;
    const curP = (p && p.available) ? ((p.alternatives || [p.best])[altIdx] || p.best) : null;
    const legH = curP ? (curP.legs.length * 76 + 150) : 138;
    const singleH = rec.single && rec.single.available ? 230 : 126;
    const H = 340 + singleH + legH + 92;

    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');

    const [heroImg, kickImg, refImg] = await Promise.all([
      loadImg('mascot.png'), loadImg('lulu_kick.png'), loadImg('lulu_referee.png')
    ]);

    drawStadiumBackdrop(ctx, W, H);
    drawHeader(ctx, W, heroImg, `🎯 今日重心推薦 · 掃描 ${rec.scannedMatches} 場未開賽`);

    // Verdict banner
    let y = 184;
    roundRect(ctx, 42, y, W - 84, 118, 24);
    const vGrad = ctx.createLinearGradient(42, y, W - 42, y + 118);
    vGrad.addColorStop(0, '#DDF4FF');
    vGrad.addColorStop(1, '#FFF6CC');
    ctx.fillStyle = vGrad;
    ctx.fill();
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = '#6D2A1C';
    ctx.stroke();

    const hasAny = (rec.single && rec.single.available) || (p && p.available);
    drawCircleSticker(ctx, hasAny ? kickImg : refImg, 102, y + 59, 40);
    ctx.fillStyle = '#6D2A1C';
    ctx.font = `900 24px ${FONT}`;
    const vtLines = wrapLines(ctx, rec.verdictTitle, W - 210, 2);
    vtLines.forEach((ln, i) => ctx.fillText(ln, 158, y + 48 + i * 30));
    ctx.fillStyle = '#6E4B42';
    ctx.font = `700 18px ${FONT}`;
    const vsLines = wrapLines(ctx, rec.verdictSub, W - 210, 1);
    ctx.fillText(vsLines[0] || '', 158, y + 102);

    y += 138;

    // Single Focus Ticket Card
    roundRect(ctx, 42, y, W - 84, singleH, 24);
    ctx.fillStyle = '#FFFFFF';
    ctx.fill();
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = '#6D2A1C';
    ctx.stroke();

    if (rec.single && rec.single.available) {
      const s = rec.single, m = s.match, c = s.cand;
      ctx.fillStyle = '#186BC0';
      ctx.font = `900 24px ${FONT}`;
      ctx.fillText('🎫 單注重心飛', 66, y + 42);
      drawPill(ctx, W - 310, y + 16, `EV +${c.ev}%`, '#FFE6ED', '#D43059', '#FFAEC4');
      drawPill(ctx, W - 180, y + 16, `抽水 ${s.vig}%`, '#E9FBE4', '#198241', '#9BE195');

      ctx.fillStyle = '#3B231E';
      ctx.font = `900 28px ${FONT}`;
      ctx.fillText(`${m.id} · ${m.home} vs ${m.away}`, 66, y + 92);

      roundRect(ctx, 66, y + 108, W - 132, 54, 16);
      ctx.fillStyle = '#EEF9FF';
      ctx.fill();
      ctx.fillStyle = '#186BC0';
      ctx.font = `900 24px ${FONT}`;
      ctx.fillText(`${c.sel}  @ ${c.odds}`, 84, y + 143);
      ctx.fillStyle = '#6D2A1C';
      ctx.font = `800 20px ${FONT}`;
      ctx.textAlign = 'right';
      ctx.fillText(`模型勝率 ${c.prob}%`, W - 84, y + 142);
      ctx.textAlign = 'left';

      ctx.fillStyle = '#6D2A1C';
      ctx.font = `800 21px ${FONT}`;
      ctx.fillText(`建議單注 HK$${s.recStake}  →  全贏派彩 HK$${s.potentialPayout}`, 66, y + 202);
    } else {
      drawCircleSticker(ctx, refImg, 102, y + 63, 38);
      ctx.fillStyle = '#9F5B00';
      ctx.font = `900 23px ${FONT}`;
      ctx.fillText('🎫 單注重心：暫無達標推薦（忍手觀望）', 158, y + 52);
      ctx.fillStyle = '#755C56';
      ctx.font = `700 18px ${FONT}`;
      wrapLines(ctx, rec.single.reason, W - 220, 2).forEach((ln, i) => ctx.fillText(ln, 158, y + 84 + i * 24));
    }

    y += singleH + 18;

    // Multi-Parlay Ticket Card
    roundRect(ctx, 42, y, W - 84, legH, 24);
    ctx.fillStyle = curP ? '#FFFFFF' : '#FFFBF0';
    ctx.fill();
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = '#6D2A1C';
    ctx.stroke();

    if (curP) {
      ctx.fillStyle = '#DF4268';
      ctx.font = `900 24px ${FONT}`;
      ctx.fillText(`🎀 多串滾雪球：${curP.formulaLabel} (${curP.totalLines}注)`, 66, y + 42);
      drawPill(ctx, W - 262, y + 16, `滾雪球 EV +${curP.snowballEvPct}%`, '#FFE6ED', '#D43059', '#FFAEC4');

      let ly = y + 68;
      curP.legs.forEach((l, idx) => {
        roundRect(ctx, 66, ly, W - 132, 64, 16);
        ctx.fillStyle = '#F6FBFF';
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = '#C6E6F9';
        ctx.stroke();

        ctx.fillStyle = '#3B231E';
        ctx.font = `800 20px ${FONT}`;
        ctx.fillText(`關${idx + 1} · ${l.frontEndId} ${l.home} vs ${l.away}`, 82, ly + 27);
        ctx.fillStyle = '#186BC0';
        ctx.font = `900 20px ${FONT}`;
        ctx.fillText(`${l.sel} @ ${l.odds}`, 82, ly + 53);

        ctx.textAlign = 'right';
        ctx.fillStyle = '#D43059';
        ctx.font = `900 19px ${FONT}`;
        ctx.fillText(`EV +${l.ev}% · 勝率 ${l.prob}%`, W - 82, ly + 42);
        ctx.textAlign = 'left';
        ly += 74;
      });

      ctx.fillStyle = '#6D2A1C';
      ctx.font = `900 21px ${FONT}`;
      ctx.fillText(`有派彩率 ${curP.hitAnyProbPct}% · 建議總額 HK$${curP.recTotal} → 最高派 HK$${curP.maxPayout}`, 66, ly + 36);
    } else {
      drawCircleSticker(ctx, refImg, 102, y + 69, 40);
      ctx.fillStyle = '#9F5B00';
      ctx.font = `900 23px ${FONT}`;
      ctx.fillText('🚫 多串過關：今日冇合適組合（絕不強推）', 158, y + 54);
      ctx.fillStyle = '#755C56';
      ctx.font = `700 18px ${FONT}`;
      wrapLines(ctx, p.reason, W - 220, 2).forEach((ln, i) => ctx.fillText(ln, 158, y + 88 + i * 25));
    }

    drawFooter(ctx, W, H, rec.generatedAt || '');
    return canvas.toDataURL('image/png');
  }

  async function renderBetPoster(bet) {
    const W = 760;
    const isParlay = bet.betType === 'PARLAY';
    const legs = isParlay ? (bet.legs || []) : [bet];
    const H = 430 + legs.length * 80 + 96;

    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');

    const [heroImg, kickImg, keepImg, refImg] = await Promise.all([
      loadImg('mascot.png'), loadImg('lulu_kick.png'), loadImg('lulu_keeper.png'), loadImg('lulu_referee.png')
    ]);

    drawStadiumBackdrop(ctx, W, H);
    drawHeader(ctx, W, heroImg, isParlay ? `🎀 馬會多串過關飛 · ${bet.formulaLabel} (${bet.totalLines}注)` : '🎫 馬會單場模擬投注飛');

    // Status banner
    let y = 186;
    const isWin = bet.status === 'SETTLED' && bet.profit > 0;
    const isLoss = bet.status === 'SETTLED' && bet.profit < 0;
    roundRect(ctx, 42, y, W - 84, 114, 24);
    ctx.fillStyle = isWin ? '#E7FCE1' : (isLoss ? '#FFF1F3' : '#FFF8DC');
    ctx.fill();
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = '#6D2A1C';
    ctx.stroke();

    const stImg = isWin ? kickImg : (isLoss ? refImg : keepImg);
    drawCircleSticker(ctx, stImg, 102, y + 57, 40);

    ctx.fillStyle = isWin ? '#198241' : (isLoss ? '#D43059' : '#9F5B00');
    ctx.font = `900 30px ${FONT}`;
    const headTxt = bet.status === 'PENDING'
      ? `⏳ ${bet.resultLabel || '進行中待開賽'}`
      : `${isWin ? '🎉' : '📊'} ${bet.resultLabel} (${bet.profit >= 0 ? '+' : ''}HK$${bet.profit})`;
    ctx.fillText(headTxt, 158, y + 54);

    ctx.fillStyle = '#5E4640';
    ctx.font = `800 21px ${FONT}`;
    const subTxt = bet.status === 'PENDING'
      ? `總投注 HK$${bet.stake}  →  全贏預計派彩 HK$${isParlay ? bet.potentialPayout : (bet.stake * bet.odds).toFixed(1)}`
      : `總投注 HK$${bet.stake}  →  實收派彩 HK$${bet.payout}  (${bet.settledBy || '已結算'})`;
    ctx.fillText(subTxt, 158, y + 92);

    y += 134;
    // Legs box
    const boxH = legs.length * 78 + 30;
    roundRect(ctx, 42, y, W - 84, boxH, 24);
    ctx.fillStyle = '#FFFFFF';
    ctx.fill();
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = '#6D2A1C';
    ctx.stroke();

    let ly = y + 18;
    legs.forEach((l, idx) => {
      roundRect(ctx, 64, ly, W - 128, 66, 16);
      ctx.fillStyle = '#F6FBFF';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#C6E6F9';
      ctx.stroke();

      ctx.fillStyle = '#3B231E';
      ctx.font = `800 21px ${FONT}`;
      ctx.fillText(`${isParlay ? '關' + (idx + 1) + ' · ' : ''}${l.frontEndId} ${l.home} vs ${l.away}`, 80, ly + 28);
      ctx.fillStyle = '#186BC0';
      ctx.font = `900 21px ${FONT}`;
      ctx.fillText(`${l.sel} @ ${l.odds}`, 80, ly + 55);

      ctx.textAlign = 'right';
      ctx.fillStyle = '#6D2A1C';
      ctx.font = `800 19px ${FONT}`;
      ctx.fillText(l.scoreStr ? `賽果 ${l.scoreStr} (${l.resultLabel})` : (l.kickoff ? l.kickoff.slice(5) : '待開賽'), W - 80, ly + 42);
      ctx.textAlign = 'left';
      ly += 76;
    });

    drawFooter(ctx, W, H, bet.placedAt || '');
    return canvas.toDataURL('image/png');
  }

  return { renderFocusPoster, renderBetPoster };
})();
