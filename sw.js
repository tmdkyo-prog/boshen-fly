const CACHE_NAME = 'boshen-fly-v5.2';
const BG_STATE_CACHE = 'boshen-bg-state-v1';
const BG_STATE_KEY = '/__boshen_bg_state.json';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== CACHE_NAME && k !== BG_STATE_CACHE)
          .map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Cache-first only for static images/icons
  if (/\.(png|jpg|jpeg|webp|svg|ico)$/i.test(url.pathname)) {
    event.respondWith(
      caches.match(req).then((cached) => cached || fetch(req).then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      }))
    );
    return;
  }

  // Network-first for HTML, JS, JSON, CSV so updates & settlement fixes ALWAYS take effect immediately
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});

/* ================= v5.0 TRUE BACKGROUND SYNC WHEN WINDOW IS CLOSED ================= */
async function readBgState() {
  try {
    const cache = await caches.open(BG_STATE_CACHE);
    const res = await cache.match(BG_STATE_KEY);
    return res ? await res.json() : {};
  } catch (_) {
    return {};
  }
}

async function writeBgState(obj) {
  try {
    const cache = await caches.open(BG_STATE_CACHE);
    await cache.put(BG_STATE_KEY, new Response(JSON.stringify(obj), {
      headers: { 'Content-Type': 'application/json' },
    }));
  } catch (_) {}
}

async function runBackgroundCheck(forceNotify = false) {
  try {
    const bust = '?t=' + Date.now();
    const [meta, exp] = await Promise.all([
      fetch('./data/meta.json' + bust, { cache: 'no-store' }).then((r) => r.ok ? r.json() : null).catch(() => null),
      fetch('./data/expert_ledger.json' + bust, { cache: 'no-store' }).then((r) => r.ok ? r.json() : null).catch(() => null),
    ]);
    if (!meta && !exp) return { ok: false };

    const prev = await readBgState();
    const bets = (exp && Array.isArray(exp.bets)) ? exp.bets : [];
    const settled = bets.filter((b) => b.status === 'SETTLED');
    const pending = bets.filter((b) => b.status === 'PENDING');
    const pendingStake = pending.reduce((s, b) => s + Number(b.stake || 0), 0);
    const equity = exp ? Math.round(Number(exp.cash || 0) + pendingStake) : 10000;
    const topBetId = bets[0] ? bets[0].betId : '';
    const settledCount = settled.length;
    const metaAt = (meta && meta.updated_at_hkt) || '';
    const liveCount = (meta && meta.live_count) || 0;
    const totalMatches = (meta && meta.total_matches) || 0;

    let notifTitle = '';
    let notifBody = '';

    if (prev.settledCount != null && settledCount > prev.settledCount && settled[0]) {
      const b = settled[0];
      const pnl = Number(b.profit || 0);
      notifTitle = `波神專家後台結算 (+${settledCount - prev.settledCount} 注)`;
      notifBody = `${b.home || b.formulaLabel} ${b.resultLabel || ''} (${pnl >= 0 ? '+' : ''}$${pnl}) · 專家總資產 HK$${equity.toLocaleString()}`;
    } else if (prev.topBetId && topBetId && topBetId !== prev.topBetId && bets[0]) {
      const nb = bets[0];
      notifTitle = '波神專家後台新落注！';
      notifBody = nb.betType === 'PARLAY'
        ? `多串 ${nb.formulaLabel}（注碼 $${nb.stake} · 滾雪球 EV +${nb.snowballEvPct || 0}%）`
        : `${nb.home} vs ${nb.away} · ${nb.sel} @ ${nb.odds}（$${nb.stake}）`;
    } else if (forceNotify) {
      notifTitle = '波神後台常駐運行正常';
      notifBody = `共 ${totalMatches} 場（${liveCount} 場走地）· 專家資產 HK$${equity.toLocaleString()}（${pending.length} 注進行中）`;
    }

    await writeBgState({
      lastCheckAt: new Date().toISOString(),
      metaAt,
      topBetId,
      settledCount,
      equity,
      liveCount,
      totalMatches,
    });

    if (notifTitle && self.registration && self.registration.showNotification) {
      await self.registration.showNotification(notifTitle, {
        body: notifBody,
        icon: './icons/icon-192.png',
        badge: './icons/icon-192.png',
        tag: 'boshen-bg-alert',
        renotify: true,
        data: { url: './index.html' },
      });
    }
    return { ok: true, equity, liveCount, totalMatches, settledCount, pendingCount: pending.length };
  } catch (_) {
    return { ok: false };
  }
}

self.addEventListener('periodicsync', (event) => {
  if (event.tag === 'boshen-bg-poll') {
    event.waitUntil(runBackgroundCheck(false));
  }
});

self.addEventListener('sync', (event) => {
  if (event.tag === 'boshen-bg-sync') {
    event.waitUntil(runBackgroundCheck(false));
  }
});

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'BG_TEST_NOTIFY') {
    event.waitUntil(runBackgroundCheck(true));
  } else if (data.type === 'BG_CHECK_SILENT') {
    event.waitUntil(runBackgroundCheck(false));
  }
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) return client.focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow('./index.html');
    })
  );
});
