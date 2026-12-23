// Runs fetchStockInfo.js as the publish job does, in a child process with a temporary working
// directory and a stand-in for fetch, and checks the two files it writes, also when Naver or Yahoo
// fails. No request leaves the machine: an address the stand-in does not know fails, and the child
// gets no key from the environment. The member lists and the pool metrics are the ones of the
// repository.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateRecommendations } from '../tools/validate-recs.js';
import { PICK_FIELD_NAMES, readerContractViolations } from './helpers/readerContract.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MARKETS = ['KOSPI', 'KOSDAQ', 'S&P 500', 'NASDAQ 100'];

const seedOf = text => [...text].reduce((h, ch) => (Math.imul(h, 31) + ch.charCodeAt(0)) >>> 0, 7);

// The close of the stock with this Naver code on day i of its 270 bars, the last of which is of yesterday.
function closeOn(code, i) {
  const share = step => ((seedOf(code) >>> step) % 1000) / 1000;
  const swing = 0.005 + share(7) / 40;
  return 1000 * Math.exp((share(3) - 0.5) / 100 * i + (i % 2 ? swing : -swing));
}

// Loaded into the child before the script. The bars and figures of a stock are derived from its code,
// so every run gives the same picks. STAND_IN_NAVER and STAND_IN_YAHOO say how a host fails.
function standIn() {
  const DAY = 86_400_000;
  let yahooBars = 0; // chart requests to Yahoo so far
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const total = values => Object.entries(values).map(([code, value]) => ({ code, value }));
  const stamp = ms => new Date(ms).toISOString().slice(0, 10).replaceAll('-', '');
  const seconds = ms => Math.floor(ms / 1000);

  globalThis.fetch = async (address, { signal } = {}) => {
    const url = new URL(String(address));
    const code = decodeURIComponent(url.pathname.split('/').at(-2) ?? '');
    const seed = seedOf(code);
    const { STAND_IN_NAVER: naver, STAND_IN_YAHOO: yahoo } = process.env;
    if (url.hostname.endsWith('naver.com') && naver === 'down') return json({}, 403);
    // The host of the Korean figures refuses. The bars of all markets and the US figures come from another one.
    if (url.hostname === 'm.stock.naver.com' && naver === 'no Korean figures') return json({}, 403);
    // An answer that no reader expects: every field of its bars throws. The run ends with an exception.
    if (url.pathname.startsWith('/chart/') && naver === 'broken') return { ok: true, status: 200, json: async () => [new Proxy({}, { get() { throw new Error('unreadable bar'); } })] };
    if (url.hostname.endsWith('yahoo.com') && yahoo === 'down') return json({}, 403);
    // Six bars of a year ago arrive, and then nothing any more. Quotes never do.
    if (url.hostname.endsWith('yahoo.com') && yahoo === 'hanging' && (!url.pathname.startsWith('/v8/') || (yahooBars += 1) > 6)) {
      return new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); });
    }
    if (url.hostname === 'ac.stock.naver.com') {
      const query = url.searchParams.get('q');
      return json({ items: [{ code: query, reutersCode: `${query.replace(' ', '')}.O`, nationCode: 'USA' }] });
    }
    if (url.pathname.startsWith('/chart/')) {
      return json(Array.from({ length: 270 }, (_, i) => ({
        localDate: stamp(Date.now() - (270 - i) * DAY),
        closePrice: closeOn(code, i),
        accumulatedTradingVolume: 1000 + (i > 264 ? seed % 3000 : 0),
      })));
    }
    if (url.pathname.endsWith('/integration')) {
      return json({ industryCode: 270 + seed % 20, totalInfos: total({ marketValue: `${1 + seed % 900}조`, per: `${5 + seed % 40}배`, eps: '40원', pbr: '1.5배' }), dealTrendInfos: [] });
    }
    if (url.pathname.endsWith('/basic')) {
      return json({ marketValueFullRaw: String((1 + seed % 900) * 1e9), stockItemTotalInfos: total({ per: '20배', eps: '50', pbr: '2배' }) });
    }
    if (url.pathname === '/api/stocks/industry') {
      return json({ groups: Array.from({ length: 20 }, (_, i) => ({ no: 270 + i, name: i === 8 ? '반도체와반도체장비' : `업종${i}` })) });
    }
    if (url.pathname === '/v7/finance/quote') {
      if (yahoo === 'late') return json({}, 401);
      return json({ quoteResponse: { result: url.searchParams.get('symbols').split(',').map(symbol => ({ symbol, regularMarketPrice: 123 })) } });
    }
    if (url.pathname.startsWith('/v8/finance/chart/')) {
      if (url.searchParams.get('range')) return json({}, 404); // no bars for the returns of single picks
      // Without quotes the newest bar is asked for, and "late" gives one that is ten days old.
      const recent = Number(url.searchParams.get('period2')) > seconds(Date.now());
      const [day, close] = recent ? [Date.now() - 10 * DAY, 55] : [Date.now() - 365 * DAY, 77];
      return json({ chart: { result: [{ timestamp: [seconds(day)], indicators: { quote: [{ close: [close] }] } }] } });
    }
    if (url.hostname === 'www.google.com') return json({}, 404); // the bar reader's last resort
    console.log(`UNEXPECTED REQUEST ${url}`);
    throw new Error('this address is not known to the stand-in');
  };
}

const picksOf = (file, market) => ['safe', 'aggressive'].flatMap(list => file[market]?.[list] ?? []);

function run(files = {}, env = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'stock-info-run-'));
  try {
    mkdirSync(path.join(dir, 'data'));
    for (const [name, content] of Object.entries(files)) writeFileSync(path.join(dir, name), JSON.stringify(content));
    const preload = `const seedOf = ${seedOf};\n${closeOn}\n(${standIn})();`;
    const child = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, path.join(ROOT, 'fetchStockInfo.js'), '--force'], {
      cwd: dir, encoding: 'utf8', timeout: 120_000,
      // With this budget only the first single pick is asked for its own bars, which saves seconds.
      env: { PATH: process.env.PATH, FRESH_BARS_BUDGET_MS: '1', ...env },
    });
    const read = name => (existsSync(path.join(dir, name)) ? JSON.parse(readFileSync(path.join(dir, name), 'utf8')) : null);
    assert.equal(child.status, 0, child.stderr);
    assert.doesNotMatch(child.stdout, /UNEXPECTED REQUEST/);
    assert.deepEqual([...readdirSync(dir), ...readdirSync(path.join(dir, 'data'))].filter(name => name.endsWith('.tmp')), [], 'no half-written file is left');
    const recommendations = read('recommendations.json');
    // Whatever failed: the file is valid, other programs can read it, and no pick lacks a field.
    assert.deepEqual(validateRecommendations(recommendations).errors, []);
    assert.deepEqual(readerContractViolations(recommendations), []);
    for (const item of MARKETS.flatMap(market => picksOf(recommendations, market))) assert.deepEqual(Object.keys(item).sort(), [...PICK_FIELD_NAMES].sort(), item.ticker);
    return { recommendations, trends: read('data/market-trends.json'), fundamentals: read('data/cache/fundamentals.json'), log: child.stdout + child.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a run writes ranked lists with prices, the market trends and the stored figures', () => {
  const { recommendations, trends, fundamentals, log } = run();
  assert.equal(recommendations.scoreVersion, 2);
  for (const market of MARKETS) {
    const picks = picksOf(recommendations, market);
    assert.equal(picks.length, 10, market);
    assert.equal(new Set(picks.map(item => item.ticker)).size, 10, market);
    for (const item of picks) {
      assert.ok(Number.isInteger(item.score) && item.factors && item.figures && Array.isArray(item.flags), item.ticker);
      assert.equal(item.figures.loss, false, item.ticker);
      assert.deepEqual([item.currentPrice, item.price1yAgo], [123, 77], item.ticker);
      assert.ok(Date.parse(item.priceAsOf) > Date.parse(recommendations.lastUpdated) - 120_000, 'a quote is of this run');
    }
    assert.equal(trends.markets[market].measured, trends.markets[market].members, market);
    assert.equal(trends.markets[market].leaders.length, 20, market);
    assert.equal(Object.hasOwn(trends.markets[market], 'stale'), false, market);
  }
  // Every Korean stock has its industry at Naver, also those with a label in the member list.
  const korean = ['KOSPI', 'KOSDAQ'].flatMap(market => trends.markets[market].sectors.map(sector => sector.name));
  assert.ok(korean.includes('반도체와 반도체장비') && korean.every(name => /^업종\d+$|^반도체와 반도체장비$/.test(name)), korean.join());
  assert.equal(trends.lastUpdated, recommendations.lastUpdated);
  assert.ok(Object.keys(fundamentals.figures).length > 700 && fundamentals.codes.AAPL === 'AAPL.O');
  assert.match(log, /\[SUCCESS\]/);
});

// --- Yahoo fails: the prices ---------------------------------------------------------------------------------

// Every pick shows the last of its bars, dated like a daily bar of yesterday's session.
function assertLastCloses(recommendations) {
  const yesterday = new Date(Date.parse(recommendations.lastUpdated) - 86_400_000).toISOString().slice(0, 10);
  for (const market of MARKETS) {
    const isKorean = market.startsWith('KOS');
    const picks = picksOf(recommendations, market);
    assert.equal(picks.length, 10, market);
    for (const item of picks) {
      assert.equal(item.currentPrice, closeOn(isKorean ? item.ticker.slice(0, 6) : `${item.ticker.replace('.', '')}.O`, 269), item.ticker);
      assert.match(item.priceAsOf, isKorean ? /^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/ : /^\d{4}-\d{2}-\d{2}T1[34]:30:00\.000Z$/, item.ticker);
      assert.ok(Math.abs(Date.parse(item.priceAsOf.slice(0, 10)) - Date.parse(yesterday)) <= 86_400_000, `${item.priceAsOf} against ${yesterday}`);
      assert.equal(item.priceCurrency, isKorean ? 'KRW' : 'USD');
      assert.ok(item.score !== null, 'the lists do not depend on Yahoo');
    }
  }
}

test('when Yahoo refuses every request, the picks show the last close of their bars', () => {
  const { recommendations, log } = run({}, { STAND_IN_YAHOO: 'down' });
  assertLastCloses(recommendations);
  for (const market of MARKETS) assert.ok(picksOf(recommendations, market).every(item => item.price1yAgo === null && item.price1yDate === null), 'the price of a year ago is unknown');
  assert.match(log, /\[PRICE\] no newer price found for \d+ picks/);
});

test('when Yahoo hangs, the price step ends with its budget and the file is still written', () => {
  // Without the budget these lookups take many minutes, and the child would be stopped.
  const { recommendations, log } = run({}, { STAND_IN_YAHOO: 'hanging', PRICE_BUDGET_MS: '5000', REQ_TIMEOUT_MS: '300' });
  assertLastCloses(recommendations);
  // What arrived in time is used.
  const yearAgo = new Map(MARKETS.flatMap(market => picksOf(recommendations, market)).map(item => [item.ticker, item.price1yAgo]));
  assert.equal([...yearAgo.values()].filter(price => price === 77).length, 6);
  assert.ok([...yearAgo.values()].every(price => price === 77 || price === null));
  assert.match(log, /\[PRICE\] the budget of 5 s is used up; the lookups that are left are skipped/);
});

test('a price that is older than the bars gives way to their last close', () => {
  const { recommendations } = run({}, { STAND_IN_YAHOO: 'late' });
  assertLastCloses(recommendations);
  for (const market of MARKETS) assert.ok(picksOf(recommendations, market).every(item => item.price1yAgo === 77));
});

// --- Naver fails: the picks ----------------------------------------------------------------------------------

const previousItem = ticker => ({ name: `이전 ${ticker}`, sector: '이전 업종', ticker, searchUrl: 'https://search/', score: 95, ret5: 11, ret20: 22, factors: { trend: 90, value: 90, stability: 90, attention: 90 }, figures: { per: 5 }, flags: ['hot'], currentPrice: 5, priceAsOf: '2020-01-01T00:00:00.000Z' });
const previousFile = (markets = MARKETS) => ({
  scoreVersion: 2,
  lastUpdated: '2026-12-22T20:30:00+09:00',
  ...Object.fromEntries(markets.map((market, i) => [market, {
    safe: Array.from({ length: 5 }, (_, k) => previousItem(`90${i}00${k}.${market === 'KOSDAQ' ? 'KQ' : 'KS'}`)),
    aggressive: Array.from({ length: 5 }, (_, k) => previousItem(`90${i}10${k}.${market === 'KOSDAQ' ? 'KQ' : 'KS'}`)),
  }])),
});
const LAST_TRENDS = { lastUpdated: '2026-12-22T20:30:00+09:00', markets: { KOSPI: { session: '2026-12-22', measured: 199 } } };
const pool = tickers => tickers.map(ticker => ({ name: `풀 ${ticker}`, ticker }));
const POOLS = Object.fromEntries(MARKETS.map((market, i) => [market, { safe: pool([`80010${i}.KS`, `80011${i}.KS`]), aggressive: pool([`80012${i}.KS`]) }]));

function assertKeptPicks(recommendations, previous) {
  for (const market of MARKETS) {
    for (const list of ['safe', 'aggressive']) {
      const tickers = items => items.map(item => item.ticker).sort();
      assert.deepEqual(tickers(recommendations[market][list]), tickers(previous[market][list]), `${market} ${list}`);
      for (const item of recommendations[market][list]) {
        assert.deepEqual([item.score, item.factors, item.figures, item.flags, item.ret5, item.ret20], [null, null, null, [], null, null]);
        assert.deepEqual([item.currentPrice, item.price1yAgo], [123, 77], 'the prices are of this run');
        assert.equal(item.searchUrl, 'https://search/');
      }
    }
  }
}

test('when Naver does not answer, every market keeps its picks with fresh prices and without old figures', () => {
  const previous = previousFile();
  const { recommendations, trends, log } = run({ 'recommendations.json': previous, 'data/market-trends.json': LAST_TRENDS, 'pools.json': POOLS }, { STAND_IN_NAVER: 'down' });
  assertKeptPicks(recommendations, previous);
  // The time of the lists, not of the run: the page, the watchdog and other readers can tell that the picks are not new.
  assert.equal(recommendations.lastUpdated, previous.lastUpdated);
  assert.deepEqual([trends.lastUpdated, trends.markets], [previous.lastUpdated, { KOSPI: { session: '2026-12-22', measured: 199, stale: true } }]);
  assert.match(log, /30 requests to api\.stock\.naver\.com failed in a row; what is left counts as unknown/);
  assert.match(log, /S&P 500: only 0 of \d+ members have current bars; the previous picks are kept without a score/);
});

test('when only the US markets can be ranked, the file keeps its time, because the Korean lists are old', () => {
  const previous = previousFile();
  const { recommendations, trends } = run({ 'recommendations.json': previous, 'data/market-trends.json': LAST_TRENDS, 'pools.json': POOLS }, { STAND_IN_NAVER: 'no Korean figures' });
  for (const market of ['KOSPI', 'KOSDAQ']) {
    assert.deepEqual(picksOf(recommendations, market).map(item => item.ticker).sort(), picksOf(previous, market).map(item => item.ticker).sort(), market);
    assert.ok(picksOf(recommendations, market).every(item => item.score === null), market);
  }
  for (const market of ['S&P 500', 'NASDAQ 100']) assert.ok(picksOf(recommendations, market).every(item => item.score >= 80), market);
  assert.deepEqual([recommendations.lastUpdated, trends.lastUpdated], [previous.lastUpdated, previous.lastUpdated]);
  assert.deepEqual([trends.markets.KOSPI.stale, trends.markets['S&P 500'].stale], [true, undefined]);
  assert.equal(recommendations.scoreVersion, 2);
});

test('picks that an earlier formula chose do not become picks of these rules by a run that ranks nothing', () => {
  const { scoreVersion, ...previous } = previousFile();
  assert.equal(scoreVersion, 2);
  const { recommendations } = run({ 'recommendations.json': previous, 'pools.json': POOLS }, { STAND_IN_NAVER: 'down' });
  assertKeptPicks(recommendations, previous);
  assert.equal(Object.hasOwn(recommendations, 'scoreVersion'), false);
});

test('when the run itself fails, every market keeps its picks too: no other names are drawn from the pools', () => {
  const previous = previousFile();
  const { recommendations, trends, log } = run({ 'recommendations.json': previous, 'data/market-trends.json': LAST_TRENDS, 'pools.json': POOLS }, { STAND_IN_NAVER: 'broken' });
  assert.match(log, /\[FETCH ERROR\]: unreadable bar/);
  assert.match(log, /\[FALLBACK\] Nothing could be ranked: the previous picks stay, without a score/);
  assertKeptPicks(recommendations, previous);
  assert.equal(recommendations.lastUpdated, previous.lastUpdated);
  assert.equal(recommendations.scoreVersion, 2, 'the next run holds on to the picks as it would have done');
  assert.deepEqual(trends.markets, { KOSPI: { session: '2026-12-22', measured: 199, stale: true } });
});

test('only the markets without earlier picks take some from the pools, without a score', () => {
  for (const STAND_IN_NAVER of ['down', 'broken']) {
    // The previous file has picks for KOSPI only, which stay.
    const { KOSPI } = previousFile(['KOSPI']);
    const { recommendations, trends } = run({ 'recommendations.json': { KOSPI, lastUpdated: '2026-12-22T20:30:00+09:00' }, 'pools.json': POOLS }, { STAND_IN_NAVER });
    assert.deepEqual(picksOf(recommendations, 'KOSPI').map(item => item.ticker).sort(), [...KOSPI.safe, ...KOSPI.aggressive].map(item => item.ticker).sort());
    for (const market of MARKETS.slice(1)) {
      assert.deepEqual([recommendations[market].safe.length, recommendations[market].aggressive.length], [2, 1], market);
      assert.ok(picksOf(recommendations, market).every(item => item.ticker.startsWith('800') && item.score === null && item.currentPrice === 123 && item.searchUrl === null));
    }
    assert.deepEqual(trends.markets, {});
  }
});
