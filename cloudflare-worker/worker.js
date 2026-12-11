/**
 * ============================================================================
 * SIGNAL PRO SAAS — CLOUDFLARE WORKER (Edge Proxy + 24/7 Cron VIP Scanner)
 * ============================================================================
 * Features:
 *  1. Geo-Unblock Market Proxy: Binance Futures -> Binance Spot -> Bybit v5 -> OKX v5
 *     (normalized into identical Binance JSON schema so USA/UK users never hit 451 blocks)
 *  2. 24/7 Edge Cron Scanner (40-Coin Smart Batch Rotation): Scans 40 top USDT pairs
 *     in 4 rotating batches of 10 every 5 minutes (full 40-coin cycle every 20 mins)
 *     while staying safely under Cloudflare Free Plan's 50-subrequest limit.
 *  3. Sends BOTH READY and WAIT setups directly to Telegram & Supabase.
 *  4. Admin On-Demand Scan Endpoint: POST /api/scan-now (x-admin-secret header).
 */

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-admin-secret'
};

function jsonRes(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, CORS)
  });
}

/* ---------- Multi-Exchange Normalized Fetchers ---------- */
const BYBIT_IV = { '1m':'1', '5m':'5', '15m':'15', '1h':'60', '4h':'240', '1d':'D' };
const OKX_IV   = { '1m':'1m', '5m':'5m', '15m':'15m', '1h':'1H', '4h':'4H', '1d':'1D' };

function toOkxInst(sym) {
  const base = sym.replace(/^1000/, '').replace(/USDT$/, '');
  return `${base}-USDT-SWAP`;
}

async function fetchKlinesNormalized(symbol, interval, limit = 300, endTime = null, preferred = null) {
  const qs = `symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=${limit}${endTime ? '&endTime=' + endTime : ''}`;

  const tryBinance = async () => {
    for (const base of ['https://fapi.binance.com/fapi/v1/klines', 'https://api.binance.com/api/v3/klines']) {
      try {
        const r = await fetch(`${base}?${qs}`, { cf: { cacheTtl: 10 } });
        if (r.ok) {
          const j = await r.json();
          if (Array.isArray(j) && j.length > 20) return { source: 'binance', data: j };
        }
      } catch (e) {}
    }
    return null;
  };

  const tryBybit = async () => {
    try {
      const biv = BYBIT_IV[interval] || '60';
      const bu = `https://api.bybit.com/v5/market/kline?category=linear&symbol=${encodeURIComponent(symbol)}&interval=${biv}&limit=${Math.min(limit, 1000)}${endTime ? '&end=' + endTime : ''}`;
      const r = await fetch(bu);
      if (r.ok) {
        const j = await r.json();
        const list = j && j.result && j.result.list;
        if (Array.isArray(list) && list.length > 20) {
          const norm = list.slice().reverse().map(k => [
            +k[0], k[1], k[2], k[3], k[4], k[5], +k[0] + 60000, k[6] || '0', 0, '0', '0', '0'
          ]);
          return { source: 'bybit', data: norm };
        }
      }
    } catch (e) {}
    return null;
  };

  const tryOkx = async () => {
    try {
      const oiv = OKX_IV[interval] || '1H';
      const ou = `https://www.okx.com/api/v5/market/candles?instId=${encodeURIComponent(toOkxInst(symbol))}&bar=${oiv}&limit=${Math.min(limit, 300)}${endTime ? '&after=' + endTime : ''}`;
      const r = await fetch(ou);
      if (r.ok) {
        const j = await r.json();
        if (Array.isArray(j.data) && j.data.length > 20) {
          const norm = j.data.slice().reverse().map(k => [
            +k[0], k[1], k[2], k[3], k[4], k[5], +k[0] + 60000, k[7] || '0', 0, '0', '0', '0'
          ]);
          return { source: 'okx', data: norm };
        }
      }
    } catch (e) {}
    return null;
  };

  const order = preferred === 'bybit' ? [tryBybit, tryOkx, tryBinance]
              : preferred === 'okx'   ? [tryOkx, tryBybit, tryBinance]
              : [tryBinance, tryBybit, tryOkx];

  for (const fn of order) {
    const res = await fn();
    if (res) return res;
  }
  throw new Error('All exchanges unavailable for ' + symbol);
}

async function fetchTicker24hNormalized() {
  for (const u of ['https://fapi.binance.com/fapi/v1/ticker/24hr', 'https://api.binance.com/api/v3/ticker/24hr']) {
    try {
      const r = await fetch(u, { cf: { cacheTtl: 15 } });
      if (r.ok) { const j = await r.json(); if (Array.isArray(j) && j.length) return j; }
    } catch (e) {}
  }
  const r = await fetch('https://api.bybit.com/v5/market/tickers?category=linear');
  const j = await r.json();
  const list = (j && j.result && j.result.list) || [];
  return list.filter(x => /USDT$/.test(x.symbol)).map(x => ({
    symbol: x.symbol,
    lastPrice: x.lastPrice,
    priceChangePercent: String((+(x.price24hPcnt || 0) * 100).toFixed(2)),
    quoteVolume: x.turnover24h || '0'
  }));
}

async function fetchFundingNormalized(symbol) {
  try {
    const u = symbol ? `https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${encodeURIComponent(symbol)}` : 'https://fapi.binance.com/fapi/v1/premiumIndex';
    const r = await fetch(u, { cf: { cacheTtl: 20 } });
    if (r.ok) return await r.json();
  } catch (e) {}
  const r = await fetch(`https://api.bybit.com/v5/market/tickers?category=linear${symbol ? '&symbol=' + encodeURIComponent(symbol) : ''}`);
  const j = await r.json();
  const list = (j && j.result && j.result.list) || [];
  const mapped = list.map(x => ({ symbol: x.symbol, lastFundingRate: x.fundingRate || '0' }));
  return symbol ? (mapped[0] || { symbol, lastFundingRate: '0' }) : mapped;
}

async function fetchPriceNormalized(symbol) {
  for (const u of [`https://fapi.binance.com/fapi/v1/ticker/price?symbol=${symbol}`, `https://api.binance.com/api/v3/ticker/price?symbol=${symbol}`]) {
    try {
      const r = await fetch(u);
      if (r.ok) { const j = await r.json(); if (j && j.price) return j; }
    } catch (e) {}
  }
  const r = await fetch(`https://api.bybit.com/v5/market/tickers?category=linear&symbol=${encodeURIComponent(symbol)}`);
  const j = await r.json();
  const item = j && j.result && j.result.list && j.result.list[0];
  return { symbol, price: item ? item.lastPrice : null };
}

/* ---------- Core Signal Pro Analysis Engine (Server-Side Mirror) ---------- */
const sma = (a, n) => a.map((_, i) => i < n - 1 ? null : a.slice(i - n + 1, i + 1).reduce((x, y) => x + y, 0) / n);
const ema = (a, n) => { const k = 2 / (n + 1); let e = a[0]; return a.map((v, i) => i ? (e = v * k + e * (1 - k)) : e); };
const rsiA = a => {
  const n = 14, o = a.map(() => 50); if (a.length <= n) return o;
  let g = 0, l = 0; for (let i = 1; i <= n; i++) { const d = a[i] - a[i - 1]; d > 0 ? g += d : l -= d; }
  g /= n; l /= n; o[n] = l ? 100 - 100 / (1 + g / l) : 100;
  for (let i = n + 1; i < a.length; i++) {
    const d = a[i] - a[i - 1];
    g = (g * (n - 1) + Math.max(d, 0)) / n; l = (l * (n - 1) + Math.max(-d, 0)) / n;
    o[i] = l ? 100 - 100 / (1 + g / l) : 100;
  }
  return o;
};
const fmtP = v => v == null || !isFinite(v) ? '–' : Math.abs(v) < 1 ? v.toPrecision(5) : Math.abs(v) < 100 ? v.toFixed(4) : v.toFixed(2);

function adxCalc(C, p = 14) {
  const n = C.length; if (n < p * 3) return null;
  const tr = [], pd = [], md = [];
  for (let i = 1; i < n; i++) {
    const h = C[i].h, l = C[i].l, ph = C[i - 1].h, pl = C[i - 1].l, pc = C[i - 1].c, up = h - ph, dn = pl - l;
    tr.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
    pd.push(up > dn && up > 0 ? up : 0); md.push(dn > up && dn > 0 ? dn : 0);
  }
  const S = (a, k) => a.slice(0, k).reduce((x, y) => x + y, 0);
  let a = S(tr, p), b = S(pd, p), c = S(md, p); const dx = [];
  for (let i = p; i <= tr.length; i++) {
    if (i > p) { a = a - a / p + tr[i - 1]; b = b - b / p + pd[i - 1]; c = c - c / p + md[i - 1]; }
    const pi = a ? 100 * b / a : 0, mi = a ? 100 * c / a : 0;
    dx.push(pi + mi ? 100 * Math.abs(pi - mi) / (pi + mi) : 0);
  }
  if (dx.length < p) return null;
  let x = S(dx, p) / p; for (let i = p; i < dx.length; i++) x = (x * (p - 1) + dx[i]) / p;
  return x;
}

function swingsOf(C, k = 3, minAmp = 0) {
  const n = C.length, out = [];
  for (let i = Math.max(k, n - 220); i < n - k; i++) {
    const x = C[i]; let hi = true, lo = true;
    for (let j = 1; j <= k; j++) {
      if (!(x.h >= C[i - j].h && x.h > C[i + j].h)) hi = false;
      if (!(x.l <= C[i - j].l && x.l < C[i + j].l)) lo = false;
    }
    if (hi) out.push({ i, t: 'h', p: x.h });
    if (lo) out.push({ i, t: 'l', p: x.l });
  }
  out.sort((a, b) => a.i - b.i || (a.t === 'h' ? -1 : 1));
  const m = [];
  for (const s of out) {
    const L = m[m.length - 1];
    if (!L) { m.push(s); continue; }
    if (L.t === s.t) { if (s.t === 'h' ? s.p > L.p : s.p < L.p) m[m.length - 1] = s; }
    else if (Math.abs(s.p - L.p) >= minAmp) m.push(s);
  }
  return m;
}

function analyzeCandles(raw) {
  const C = raw.slice(0, -1).map(k => ({ t: +k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] }));
  const c = C.map(x => x.c), n = c.length, last = c[n - 1];
  const m7 = sma(c, 7), m25 = sma(c, 25), m99 = sma(c, 99), rs = rsiA(c), R = rs[n - 1];
  const e200 = n >= 200 ? ema(c, 200)[n - 1] : null;
  const e12 = ema(c, 12), e26 = ema(c, 26), mc = e12.map((v, i) => v - e26[i]), sg = ema(mc, 9), hist = mc[n - 1] - sg[n - 1];
  const s20 = c.slice(-20), mu = s20.reduce((x, y) => x + y, 0) / 20;
  const sd = Math.sqrt(s20.reduce((x, y) => x + (y - mu) ** 2, 0) / 20), bu = mu + 2 * sd, bl = mu - 2 * sd;
  const T = C.slice(-14).map((x, i, a) => { const pc = i ? a[i - 1].c : x.o; return Math.max(x.h - x.l, Math.abs(x.h - pc), Math.abs(x.l - pc)); });
  const atr = T.reduce((x, y) => x + y, 0) / T.length;
  const adx = adxCalc(C), SW = swingsOf(C, 3, 0.7 * atr);
  const H = SW.filter(s => s.t === 'h'), Lw = SW.filter(s => s.t === 'l');
  const ms = { trend: 'range', bos: null };
  if (H.length >= 2 && Lw.length >= 2) {
    const h1 = H[H.length - 2].p, h2 = H[H.length - 1].p, l1 = Lw[Lw.length - 2].p, l2 = Lw[Lw.length - 1].p;
    ms.trend = h2 > h1 && l2 > l1 ? 'up' : h2 < h1 && l2 < l1 ? 'down' : 'range';
    if (last > h2) ms.bos = 'bull'; else if (last < l2) ms.bos = 'bear';
  }
  let sc = 0;
  const mv = [m7[n - 1] > m25[n - 1] ? 1 : -1, last > m25[n - 1] ? 1 : -1];
  if (m99[n - 1] != null) mv.push(last > m99[n - 1] ? 1 : -1);
  sc += Math.round(mv.reduce((x, y) => x + y, 0) / mv.length * 2) || 0;
  sc += hist > 0 ? 1 : -1;
  if (!(adx != null && adx >= 25)) {
    if (R < 30) sc++; else if (R > 70) sc--;
    if (last <= bl) sc++; else if (last >= bu) sc--;
  }
  if (ms.trend === 'up') sc++; else if (ms.trend === 'down') sc--;
  if (ms.bos === 'bull') sc++; else if (ms.bos === 'bear') sc--;
  const sl2 = SW.filter(s => s.t === 'l' && s.p < last).map(s => s.p);
  const sh2 = SW.filter(s => s.t === 'h' && s.p > last).map(s => s.p);
  const sup = sl2.length ? Math.max(...sl2) : null, res = sh2.length ? Math.min(...sh2) : null;
  return { last, atr, R, e200, adx, ms, score: sc, sup, res };
}

function buildCloudPlan(a, mtfScores, fundingPct) {
  const sc = a.score, dir = sc >= 2 ? 'Long' : sc <= -2 ? 'Short' : null;
  if (!dir) return null;
  const L = dir === 'Long', d = L ? 1 : -1, lvl = L ? a.sup : a.res;
  const zA = lvl != null ? lvl : (L ? a.last - a.atr : a.last + a.atr);
  const zb = L ? zA + 0.5 * a.atr : zA - 0.5 * a.atr;
  const inZone = L ? a.last <= zb : a.last >= zb;
  const entry = inZone ? a.last : zb;
  let sl = lvl != null ? (L ? lvl - 0.3 * a.atr : lvl + 0.3 * a.atr) : entry - d * 1.5 * a.atr;
  sl = L ? Math.min(sl, entry - 0.8 * a.atr) : Math.max(sl, entry + 0.8 * a.atr);
  const risk = Math.abs(entry - sl), rp = risk / entry;
  const tp1 = entry + d * 1.5 * risk, tp2 = entry + d * 3.0 * risk;
  const lev = Math.max(1, Math.min(20, Math.floor(1 / (2 * rp + 0.005))));
  const checks = [];
  checks.push(Math.abs(sc) >= 2);
  checks.push(L ? a.R < (a.adx >= 25 ? 80 : 70) : a.R > (a.adx >= 25 ? 20 : 30));
  if (a.e200 != null) checks.push(L ? a.last > a.e200 : a.last < a.e200);
  if (mtfScores.length) checks.push(mtfScores.filter(s => L ? s > 0 : s < 0).length >= 2);
  if (a.adx != null) checks.push(a.adx >= 20);
  if (fundingPct != null) checks.push(L ? fundingPct <= 0.05 : fundingPct >= -0.05);
  checks.push((0.10 / (rp * 100)) <= 0.25);
  const bad = checks.filter(x => x === false).length;
  const status = bad >= 2 ? 'AVOID' : bad === 1 ? 'CAUTION' : inZone ? 'READY' : 'WAIT';
  return { dir, status, entry, sl, tp1, tp2, lev, score: sc, bad };
}

/* ---------- 24/7 Edge Cron Scanner (40 Coins Rotating Batches) ---------- */
const DEFAULT_40_PAIRS = [
  'BTCUSDT','ETHUSDT','SOLUSDT','BNBUSDT','XRPUSDT','DOGEUSDT','1000PEPEUSDT','ADAUSDT','SUIUSDT','AVAXUSDT',
  'LINKUSDT','WIFUSDT','TONUSDT','TRXUSDT','DOTUSDT','LTCUSDT','BCHUSDT','NEARUSDT','APTUSDT','OPUSDT',
  'ARBUSDT','INJUSDT','TIAUSDT','SEIUSDT','AAVEUSDT','UNIUSDT','FILUSDT','ATOMUSDT','ETCUSDT','HBARUSDT',
  'XLMUSDT','ALGOUSDT','VETUSDT','ICPUSDT','RENDERUSDT','FETUSDT','WLDUSDT','ONDOUSDT','ENAUSDT','TAOUSDT'
];

async function runCloudScan(env) {
  const tf = env.SCAN_TIMEFRAME || '1h';
  const allPairs = env.SCAN_PAIRS
    ? env.SCAN_PAIRS.split(/[,\s]+/).map(s => s.trim().toUpperCase()).filter(Boolean)
    : DEFAULT_40_PAIRS;

  // Smart Batch Rotation: 10 coins per 5-min run -> all 40 coins covered every 20 mins
  const batchSize = 10;
  const totalBatches = Math.max(1, Math.ceil(allPairs.length / batchSize));
  const batchIndex = Math.floor(Date.now() / 300000) % totalBatches;
  const pairs = allPairs.slice(batchIndex * batchSize, (batchIndex + 1) * batchSize);

  // Detect fastest non-blocked exchange once to save subrequests
  let preferred = null;
  let fundingArr = [];
  try {
    const fr = await fetch('https://fapi.binance.com/fapi/v1/premiumIndex', { cf: { cacheTtl: 20 } });
    if (fr.ok) {
      fundingArr = await fr.json();
      preferred = 'binance';
    }
  } catch (e) {}
  if (!preferred) {
    try {
      const br = await fetch('https://api.bybit.com/v5/market/tickers?category=linear');
      if (br.ok) {
        const bj = await br.json();
        const list = (bj && bj.result && bj.result.list) || [];
        fundingArr = list.map(x => ({ symbol: x.symbol, lastFundingRate: x.fundingRate || '0' }));
        preferred = 'bybit';
      }
    } catch (e) {}
  }

  const fundMap = {};
  if (Array.isArray(fundingArr)) fundingArr.forEach(x => { fundMap[x.symbol] = +(x.lastFundingRate || 0) * 100; });

  const hits = [];
  for (const sym of pairs) {
    try {
      const [k15, k1, k4] = await Promise.all([
        fetchKlinesNormalized(sym, '15m', 250, null, preferred),
        fetchKlinesNormalized(sym, '1h', 250, null, preferred),
        fetchKlinesNormalized(sym, '4h', 250, null, preferred)
      ]);
      if (k1 && k1.source) preferred = k1.source;
      const a15 = analyzeCandles(k15.data), a1 = analyzeCandles(k1.data), a4 = analyzeCandles(k4.data);
      const target = tf === '15m' ? a15 : tf === '4h' ? a4 : a1;
      const p = buildCloudPlan(target, [a15.score, a1.score, a4.score], fundMap[sym] ?? null);
      // Always include BOTH READY and WAIT setups
      if (p && (p.status === 'READY' || p.status === 'WAIT')) {
        const dedupKey = `sig:${sym}:${tf}:${p.dir}:${p.status}`;
        let already = false;
        if (env.SIGNALS_KV) already = !!(await env.SIGNALS_KV.get(dedupKey));
        if (!already) {
          if (env.SIGNALS_KV) await env.SIGNALS_KV.put(dedupKey, '1', { expirationTtl: 14400 }); // 4h cooldown
          hits.push({ symbol: sym, timeframe: tf, direction: p.dir, status: p.status, entry: p.entry, sl: p.sl, tp1: p.tp1, tp2: p.tp2, lev: p.lev, score: p.score });
        }
      }
    } catch (e) {}
  }

  // Broadcast to Telegram VIP Channel
  let sent = 0;
  if (hits.length && env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    const brand = env.BRAND_NAME || 'SIGNAL PRO';
    for (const h of hits.slice(0, 5)) {
      const em = h.direction === 'Long' ? '🟢' : '🔴';
      const stIcon = h.status === 'WAIT' ? '⏳ WAIT' : '✅ READY';
      const text = `${em} ${h.symbol} — ${h.direction.toUpperCase()} (${h.timeframe}) [${stIcon}]\n\n` +
        `📍 Entry: ${fmtP(h.entry)}\n🛑 Stop Loss: ${fmtP(h.sl)}\n🎯 TP1: ${fmtP(h.tp1)}\n🎯 TP2: ${fmtP(h.tp2)}\n` +
        `⚙️ Max Lev: ≤${h.lev}x (Isolated)\n📊 Score: ${h.score > 0 ? '+' : ''}${h.score}\n\n` +
        `⚠️ Educational analysis, not financial advice. Always use a Stop Loss.\n— ${brand} 24/7 Cloud`;
      const tr = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text })
      });
      if (tr.ok) sent++;
    }
  }

  // Save to Supabase `cloud_signals` table if configured
  if (hits.length && env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY) {
    await fetch(`${env.SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/cloud_signals`, {
      method: 'POST',
      headers: {
        'apikey': env.SUPABASE_SERVICE_ROLE_KEY,
        'Authorization': 'Bearer ' + env.SUPABASE_SERVICE_ROLE_KEY,
        'Content-Type': 'application/json',
        'Prefer': 'return=minimal'
      },
      body: JSON.stringify(hits)
    }).catch(() => {});
  }

  return {
    ok: true,
    waitEnabled: true,
    batch: `${batchIndex + 1}/${totalBatches}`,
    totalCoins: allPairs.length,
    scanned: pairs.length,
    scannedPairs: pairs,
    found: hits.length,
    sent,
    signals: hits,
    at: new Date().toISOString()
  };
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const url = new URL(request.url);
    const p = url.pathname;

    try {
      if (p === '/health') {
        return jsonRes({ ok: true, waitEnabled: true, service: 'Signal Pro SaaS Edge Proxy & 24/7 Scanner (40 Coins · READY+WAIT)', time: new Date().toISOString(), telegramConfigured: !!(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID), supabaseConfigured: !!(env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY) });
      }
      if (p === '/api/klines') {
        const sym = (url.searchParams.get('symbol') || 'BTCUSDT').toUpperCase();
        const iv = url.searchParams.get('interval') || '1h';
        const lim = Math.min(1000, +(url.searchParams.get('limit') || 300));
        const end = url.searchParams.get('endTime') || null;
        const res = await fetchKlinesNormalized(sym, iv, lim, end);
        return jsonRes(res.data);
      }
      if (p === '/api/ticker24h') return jsonRes(await fetchTicker24hNormalized());
      if (p === '/api/funding') return jsonRes(await fetchFundingNormalized(url.searchParams.get('symbol')));
      if (p === '/api/price') return jsonRes(await fetchPriceNormalized((url.searchParams.get('symbol') || 'BTCUSDT').toUpperCase()));
      if (p === '/api/exchangeInfo') {
        try {
          const r = await fetch('https://fapi.binance.com/fapi/v1/exchangeInfo', { cf: { cacheTtl: 3600 } });
          if (r.ok) return jsonRes(await r.json());
        } catch (e) {}
        const t = await fetchTicker24hNormalized();
        return jsonRes({ symbols: t.map(x => ({ symbol: x.symbol, quoteAsset: 'USDT', contractType: 'PERPETUAL', status: 'TRADING' })) });
      }
      if (p === '/api/oi') {
        const sym = (url.searchParams.get('symbol') || 'BTCUSDT').toUpperCase();
        try {
          const r = await fetch(`https://fapi.binance.com/futures/data/openInterestHist?symbol=${sym}&period=5m&limit=13`);
          if (r.ok) return jsonRes(await r.json());
        } catch (e) {}
        return jsonRes([]);
      }
      if (p === '/api/lsratio') {
        const sym = (url.searchParams.get('symbol') || 'BTCUSDT').toUpperCase();
        try {
          const r = await fetch(`https://fapi.binance.com/futures/data/globalLongShortAccountRatio?symbol=${sym}&period=5m&limit=1`);
          if (r.ok) return jsonRes(await r.json());
        } catch (e) {}
        return jsonRes([]);
      }
      if (p === '/api/scan-now' && request.method === 'POST') {
        const sec = (request.headers.get('x-admin-secret') || '').trim();
        const expected = (env.ADMIN_SECRET || '').trim();
        if (!expected || sec !== expected) {
          return jsonRes({
            ok: false,
            error: 'Unauthorized: invalid ADMIN_SECRET',
            debug: { sentLength: sec.length, expectedLength: expected.length }
          }, 401);
        }
        return jsonRes(await runCloudScan(env));
      }
      return jsonRes({ ok: false, error: 'Endpoint not found' }, 404);
    } catch (e) {
      return jsonRes({ ok: false, error: e.message || 'Proxy error' }, 502);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCloudScan(env));
  }
};
