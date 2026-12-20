// tools/updateIndexMaps.mjs
// Builds src/maps.indexes.json (index members with names and sectors) from the lists
// in data/indexes, which tools/updateDataIndexes.mjs refreshes in the step before.
import fs from 'fs/promises';
import { execFile } from 'node:child_process';

const OFFLINE = process.env.OFFLINE === '1' || process.env.NO_NET === '1';
const INDEX_PATH = 'src/maps.indexes.json';
const DATA_INDEX_DIR = 'data/indexes';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123 Safari/537.36';

function execFileText(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      resolve(stdout);
    });
  });
}

async function curlText(url) {
  // -L follow redirects, -s silent, -f fail on HTTP error, -A user-agent
  return execFileText('curl', ['-L', '-s', '-f', '-A', UA, url]);
}

async function netText(url) {
  if (OFFLINE) return null;

  // Try built-in fetch first (Node 18+), then curl fallback
  try {
    // Some environments disallow setting User-Agent; omit if it errors
    const r = await fetch(url, { headers: { 'user-agent': UA } });
    if (r.ok) return await r.text();
  } catch { /* ignore and try curl */ }

  try {
    const txt = await curlText(url);
    if (txt) return txt;
  } catch { /* ignore */ }

  return null;
}

const canonUS = s => s.toUpperCase().replace('/', '.').replace('-', '.');

function uniqBySymbol(arr){
  const seen = new Set();
  const out = [];
  for (const r of arr) {
    const k = (r.symbol || '').toUpperCase();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(r);
  }
  return out.sort((a,b)=>a.symbol.localeCompare(b.symbol));
}

async function readDataIndex(name) {
  const candidates = [
    `${DATA_INDEX_DIR}/${name}.json`,
    `${DATA_INDEX_DIR}/${name}.offline.json`,
  ];
  for (const file of candidates) {
    try {
      const raw = JSON.parse(await fs.readFile(file, 'utf8'));
      if (!Array.isArray(raw)) continue;
      return raw.map(item => {
        if (typeof item === 'string') return { symbol: canonUS(item), name: canonUS(item), sector: null };
        return {
          symbol: canonUS(item.symbol || item.ticker || ''),
          name: item.name || item.symbol || item.ticker || '',
          sector: item.sector || null,
          marketCap: typeof item.marketCap === 'number' ? item.marketCap : null,
        };
      }).filter(row => row.symbol);
    } catch {}
  }
  return [];
}

function parseCap(str){
  if (!str) return null;
  const m = str.replace(/,/g,'').match(/([\d.]+)\s*([TBMK])\s+[A-Z]{3}/i);
  if (!m) return null;
  const mult = { K:1e3, M:1e6, B:1e9, T:1e12 }[m[2].toUpperCase()] || 1;
  return Math.round(parseFloat(m[1]) * mult);
}

function exchangesFor(sym){
  if (sym.endsWith('.KS')) return ['KRX'];
  if (sym.endsWith('.KQ')) return ['KOSDAQ'];
  return ['NASDAQ','NYSE','NYSEARCA','NYSEAMERICAN'];
}

async function fetchCap(sym){
  const exs = exchangesFor(sym);
  const base = sym.replace(/\.KS$|\.KQ$/,'');
  for (const ex of exs){
    const html = await netText(`https://www.google.com/finance/quote/${base}:${ex}`);
    if (!html) continue;
    const m = html.match(/Market cap<\/div><div[^>]*>.*?<\/div><\/span><div[^>]*>([^<]+)/);
    if (m) return parseCap(m[1]);
  }
  return null;
}

async function fetchMarketCaps(symbols, limit=5){
  const caps = {};
  const queue = symbols.slice();
  const workers = Array(limit).fill(0).map(async () => {
    while(queue.length){
      const sym = queue.shift();
      caps[sym] = await fetchCap(sym);
    }
  });
  await Promise.all(workers);
  return caps;
}

async function main() {
  // Load existing file (for fallback if fetch fails)
  let current = { sp500: [], nasdaq100: [], kospi200: [], kosdaq100: [], nasdaqTrader: [], generatedAt: null };
  try { current = JSON.parse(await fs.readFile(INDEX_PATH, 'utf8')); } catch {}

  const dataIndexes = {
    sp500: await readDataIndex('sp500'),
    nasdaq100: await readDataIndex('nasdaq100'),
    kospi200: await readDataIndex('kospi200'),
    kosdaq100: await readDataIndex('kosdaq100'),
    nasdaqTrader: await readDataIndex('nasdaq-trader'),
  };

  // data/indexes is refreshed by tools/updateDataIndexes.mjs, which runs just before
  // this step and keeps a stored list when its source cannot be read. Its lists are
  // used as they are; a list that is missing or too short keeps the current map's rows.
  let sp500 = dataIndexes.sp500;
  let nasdaq100 = dataIndexes.nasdaq100;
  let kospi200 = dataIndexes.kospi200;
  let kosdaq100 = dataIndexes.kosdaq100;
  let nasdaqTrader = dataIndexes.nasdaqTrader;

  if (sp500.length < 350) { console.log('[indexes] keep current S&P500 (data/indexes has', sp500.length, 'rows)'); sp500 = current.sp500 || []; }
  if (nasdaq100.length < 70) { console.log('[indexes] keep current Nasdaq100 (data/indexes has', nasdaq100.length, 'rows)'); nasdaq100 = current.nasdaq100 || []; }
  if (nasdaqTrader.length < 1000) { console.log('[indexes] keep current NasdaqTrader (data/indexes has', nasdaqTrader.length, 'rows)'); nasdaqTrader = current.nasdaqTrader || []; }
  if (kospi200.length < 150) { console.log('[indexes] keep current KOSPI200 (data/indexes has', kospi200.length, 'rows)'); kospi200 = current.kospi200 || []; }
  if (kosdaq100.length < 80) { console.log('[indexes] keep current KOSDAQ100 (data/indexes has', kosdaq100.length, 'rows)'); kosdaq100 = current.kosdaq100 || []; }

  const NAME_OVERRIDES = {
    LULU: { nameShort: 'Lululemon' },
    ODFL: { nameShort: 'Old Dominion Freight Line' },
    ON: { nameShort: 'Onsemi' },
    ORLY: { nameShort: "O'Reilly Automotive" }
  };

  const applyOverrides = list => list.map(r => ({ ...r, ...(NAME_OVERRIDES[r.symbol] || {}) }));

  sp500     = uniqBySymbol(applyOverrides(sp500));
  nasdaq100 = uniqBySymbol(applyOverrides(nasdaq100));
  kospi200  = uniqBySymbol(applyOverrides(kospi200));
  kosdaq100 = uniqBySymbol(applyOverrides(kosdaq100));
  nasdaqTrader = uniqBySymbol(applyOverrides(nasdaqTrader));

  const allSymbols = Array.from(new Set([
    ...sp500,
    ...nasdaq100,
    ...kospi200,
    ...kosdaq100,
  ].map(r => r.symbol)));

  const caps = OFFLINE ? {} : await fetchMarketCaps(allSymbols);
  const oldCaps = new Map();
  for (const key of ['sp500','nasdaq100','kospi200','kosdaq100','nasdaqTrader']) {
    for (const r of current[key] || []) {
      if (typeof r.marketCap === 'number') oldCaps.set(r.symbol, r.marketCap);
    }
  }

  function attachCaps(list){
    for (const r of list) {
      const mc = caps[r.symbol] ?? null;
      const prev = oldCaps.get(r.symbol);
      if (prev != null && mc != null && prev !== mc) {
        console.log(`[cap] ${r.symbol}: ${prev} -> ${mc}`);
      }
      r.marketCap = mc;
    }
  }

  attachCaps(sp500);
  attachCaps(nasdaq100);
  attachCaps(kospi200);
  attachCaps(kosdaq100);
  // Nasdaq Trader carries the broad listing directory. Avoid thousands of
  // Google Finance lookups here; quote enrichment can fill pricing later.
  nasdaqTrader = nasdaqTrader.map(r => ({ ...r, marketCap: oldCaps.get(r.symbol) ?? null }));

  const next = {
    sp500,
    nasdaq100,
    kospi200,
    kosdaq100,
    nasdaqTrader,
    generatedAt: new Date().toISOString(),
  };

  await fs.mkdir('src', { recursive: true });
  await fs.writeFile(INDEX_PATH, JSON.stringify(next, null, 2));
  console.log('[indexes] updated',
    `(S&P500=${sp500.length}, N100=${nasdaq100.length}, K200=${kospi200.length}, KQ100=${kosdaq100.length}, NasdaqTrader=${nasdaqTrader.length})`,
    OFFLINE ? '[OFFLINE mode]' : ''
  );
}

// Non-fatal on error (so CI doesn’t break hard)
main().catch(e => { console.warn('[indexes] non-fatal:', e.message); process.exit(0); });
