import fs from 'fs/promises';
import path from 'path';
import { alignSeries, hasPricedBar } from './candleMetrics.js';

const FINNHUB = process.env.FINNHUB_API_KEY || '';
const TWELVE = process.env.TWELVEDATA_API_KEY || '';
const FMP = process.env.FMP_KEY || '';
const POLYGON = process.env.POLYGON_API_KEY || '';

const REQ_TIMEOUT_MS = Number(process.env.REQ_TIMEOUT_MS || 8000);
const CIRCUIT_MAX_ERRORS = Number(process.env.CIRCUIT_MAX_ERRORS || 8);
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_MS || 3600000);
const COOLOFF_MS = Number(process.env.COOLOFF_MS || 60000);

const CACHE_DIR = path.join('data','cache','candles');

const state = {
  finnhub:    { errors: 0, coolUntil: 0, count: 0, ok: 0, err: 0, '429': 0 },
  twelvedata: { errors: 0, coolUntil: 0, count: 0, ok: 0, err: 0, '429': 0 },
  fmp:        { errors: 0, coolUntil: 0, count: 0, ok: 0, err: 0, '429': 0 },
  yahoo:      { errors: 0, coolUntil: 0, count: 0, ok: 0, err: 0, '429': 0 },
  polygon:    { errors: 0, coolUntil: 0, count: 0, ok: 0, err: 0, '429': 0 },
  naver:      { errors: 0, coolUntil: 0, count: 0, ok: 0, err: 0, '429': 0 },
  google:     { errors: 0, coolUntil: 0, count: 0, ok: 0, err: 0, '429': 0 },
};

function toTwelveSymbol(sym){
  const m = String(sym).match(/^(\d{6})\.(K[QS])$/);
  return m ? `${m[1]}:${m[2]}` : sym;
}

async function writeAtomic(file, data){
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, file);
}

// The series as it is stored: the provider's answer plus the time it was fetched.
function cacheRecord(data){
  return JSON.stringify({ ...data, fetchedAt: new Date().toISOString() });
}

// An answer is stored only when it has at least one real close, so an empty or all-null
// answer never replaces a stored series.
function isUsableAnswer(data){
  return hasPricedBar(alignSeries(data));
}

// fresh: true never returns the stored file. The provider is asked, the answer is stored and
// returned, and a failure is thrown to the caller. It is for the few symbols whose figures are
// published as today's: a stored series can be days old, and its last bar can be an intraday
// price from an earlier run.
async function withCache(provider, symbol, ttl, fetcher, { fresh = false } = {}){
  const file = path.join(CACHE_DIR, provider, `${symbol}.json`);
  const fetchAndStore = async () => {
    const data = await fetcher();
    if (!isUsableAnswer(data)) throw new Error('no bar with a close');
    await writeAtomic(file, cacheRecord(data));
    return data;
  };
  if (fresh) return fetchAndStore();
  try {
    const stat = await fs.stat(file);
    const age = Date.now() - stat.mtimeMs;
    const txt = await fs.readFile(file, 'utf8');
    const data = JSON.parse(txt);
    if (age < ttl) return data;
    fetchAndStore().catch(e => {
      if (process.env.DEBUG_CACHE) console.warn('[cache] refresh failed:', e.message);
    });
    return data;
  } catch {
    return fetchAndStore();
  }
}

async function fetchJSON(url, { timeout=REQ_TIMEOUT_MS, retries=2 }={}){
  let lastErr;
  for (let i=0;i<=retries;i++){
    const controller = new AbortController();
    const timer = setTimeout(()=>controller.abort(), timeout);
    try {
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok){
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      return await res.json();
    } catch(e){
      clearTimeout(timer);
      lastErr = e;
      if (i < retries){
        // A 429 asks to slow down: wait seconds, not milliseconds, before the next try.
        const backoff = e.status === 429
          ? 1500 * Math.pow(2, i) + Math.random()*500
          : Math.pow(2,i)*200 + Math.random()*200;
        await new Promise(r=>setTimeout(r, backoff));
        continue;
      }
    }
  }
  throw lastErr;
}

// Epoch seconds of a "YYYY-MM-DD" date (midnight UTC), or null.
function dateToSeconds(value){
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ''));
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 1000 : null;
}

async function finnhubCandles(symbol){
  const to = Math.floor(Date.now()/1000);
  const from = to - 60*60*24*40;
  const url = `https://finnhub.io/api/v1/stock/candle?symbol=${encodeURIComponent(symbol)}&resolution=D&from=${from}&to=${to}&token=${FINNHUB}`;
  const j = await fetchJSON(url);
  if (j?.s !== 'ok') throw new Error('bad finnhub response');
  return { t: j.t, c: j.c, v: j.v };
}

async function twelveCandles(symbol){
  const tsym = toTwelveSymbol(symbol);
  const url = `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(tsym)}&interval=1day&outputsize=40&apikey=${TWELVE}`;
  const j = await fetchJSON(url);
  const data = j?.values;
  if (!Array.isArray(data)) throw new Error('bad twelve data');
  const t=[],c=[],v=[];
  for (let i=data.length-1;i>=0;i--){
    t.push(dateToSeconds(data[i].datetime));
    c.push(Number(data[i].close));
    v.push(data[i].volume === undefined || data[i].volume === null ? null : Number(data[i].volume));
  }
  return { t, c, v };
}

async function fmpCandles(symbol){
  const url = `https://financialmodelingprep.com/api/v3/historical-price-full/${encodeURIComponent(symbol)}?timeseries=40&apikey=${FMP}`;
  const j = await fetchJSON(url);
  const hist = j?.historical;
  if (!Array.isArray(hist) || hist.length===0) throw new Error('bad fmp');
  const slice = hist.slice(0,40).reverse();
  return {
    t: slice.map(d=>dateToSeconds(d.date)),
    c: slice.map(d=>Number(d.close)),
    v: slice.map(d=>(d.volume === undefined || d.volume === null ? null : Number(d.volume))),
  };
}

async function yahooCandles(symbol){
  // Two months is about 42 daily bars, in line with the 40 the other providers are asked for.
  // One month is 20 to 23 bars: too few for the 20-day figures once a bar without a close is dropped.
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=2mo&interval=1d`;
  const j = await fetchJSON(url);
  const res = j?.chart?.result?.[0];
  if (!res) throw new Error('bad yahoo');
  const close = res.indicators?.quote?.[0]?.close || [];
  const vol = res.indicators?.quote?.[0]?.volume || [];
  // The bar times and the exchange's UTC offset date each bar, and regularMarketTime is the
  // last trade: a suspended stock keeps getting placeholder bars after it.
  return {
    t: Array.isArray(res.timestamp) ? res.timestamp : null,
    c: close,
    v: vol,
    gmtoffset: res.meta?.gmtoffset,
    lastTradeTime: res.meta?.regularMarketTime,
  };
}

async function polygonCandles(symbol){
  const to = new Date();
  const from = new Date(Date.now() - 40*24*60*60*1000);
  const fmt = d => d.toISOString().slice(0,10);
  const url = `https://api.polygon.io/v2/aggs/ticker/${encodeURIComponent(symbol)}/range/1/day/${fmt(from)}/${fmt(to)}?adjusted=true&apiKey=${POLYGON}`;
  const j = await fetchJSON(url);
  if (!Array.isArray(j?.results)) throw new Error('bad polygon');
  return {
    t: j.results.map(r=>(Number.isFinite(r.t) ? Math.floor(r.t / 1000) : null)),
    c: j.results.map(r=>Number(r.c)),
    v: j.results.map(r=>(r.v === undefined || r.v === null ? null : Number(r.v))),
  };
}

async function naverCandles(symbol){
  const m = String(symbol).match(/^(\d{6})\.(K[QS])$/);
  if (!m) throw new Error('naver supports only KR');
  const sym = m[1];
  const url = `https://api.stock.naver.com/chart/domestic/item/${sym}?timeframe=day&count=40`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://stock.naver.com' }, signal: AbortSignal.timeout(REQ_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  const data = j?.data;
  if (!Array.isArray(data)) throw new Error('bad naver');
  const close = data.map(d=>Number(d.closePrice));
  const vol = data.map(d=>Number(d.tradeVolume||0));
  return { c: close, v: vol };
}

async function googleCandles(symbol){
  const url = `https://www.google.com/finance/quote/${encodeURIComponent(symbol)}?window=1M`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(REQ_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  const m = text.match(/"prices":(\[[^\]]+\])/);
  if (!m) throw new Error('bad google');
  const arr = JSON.parse(m[1]);
  const close = arr.map(p=>Number(p[1]));
  const vol = arr.map(p=>Number(p[2]||0));
  return { c: close, v: vol };
}

const adapters = {
  finnhub: finnhubCandles,
  twelvedata: twelveCandles,
  fmp: fmpCandles,
  yahoo: yahooCandles,
  polygon: polygonCandles,
  naver: naverCandles,
  google: googleCandles,
};

function hasKey(provider){
  if (provider === 'finnhub') return !!FINNHUB;
  if (provider === 'twelvedata') return !!TWELVE;
  if (provider === 'fmp') return !!FMP;
  if (provider === 'polygon') return !!POLYGON;
  // yahoo, naver and google do not require keys
  if (provider === 'yahoo') return true;
  if (provider === 'naver') return true;
  if (provider === 'google') return true;
  return false;
}

export async function getCandles(symbol, opts={}){
  const isKR = /\.K[QS]$/.test(symbol);
  const ORDER_US = (process.env.CANDLES_PROVIDER_ORDER_US || 'finnhub,yahoo,polygon,twelvedata,fmp,google,naver')
    .split(',').map(s=>s.trim()).filter(Boolean);
  const ORDER_KR = (process.env.CANDLES_PROVIDER_ORDER_KR || 'naver,yahoo,polygon,twelvedata,fmp,google,finnhub')
    .split(',').map(s=>s.trim()).filter(Boolean);
  const order = isKR ? ORDER_KR : ORDER_US;
  const attempts = [];
  const ttl = Number(opts.cacheTtlMs || CACHE_TTL_MS);
  const maxPer = Number.isFinite(opts.maxPerProvider) ? opts.maxPerProvider : Infinity;
  const cooloffMs = Number(opts.cooloffMs || COOLOFF_MS);
  for (const p of order){
    if (!hasKey(p)) continue;
    const s = state[p];
    if (Date.now() < s.coolUntil) continue;
    if (s.count >= maxPer) continue;
    attempts.push(p);
    try {
      const start = Date.now();
      const raw = await withCache(p, symbol, ttl, ()=>adapters[p](symbol), { fresh: opts.fresh === true });
      // Every bar keeps its place, with null for a missing close or volume, so a window of N
      // bars always spans N sessions (see alignSeries). A series with no real close is no answer.
      const data = alignSeries(raw);
      if (!hasPricedBar(data)) throw new Error('no bar with a close');
      s.count++;
      s.ok++;
      // Only failures in a row open the circuit: one answer resets the count.
      s.errors = 0;
      return { ...data, source: p, attempts, fetchMs: Date.now()-start };
    } catch(e){
      s.errors++;
      s.err++;
      if (e.status===429){ s['429']++; }
      if (e.status===429 || e.status===403 || s.errors >= CIRCUIT_MAX_ERRORS){
        s.coolUntil = Date.now() + cooloffMs;
        s.errors = 0;
      }
      continue;
    }
  }
  return null;
}

export const providerState = state;
