// Runs fetchStockInfo.js as the publish job does, in a child process with a temporary working
// directory and a stand-in for fetch, and checks the two files it writes. No request leaves the
// machine: an address the stand-in does not know fails, and the child gets no key from the
// environment. The member lists and the pool metrics are the ones of the repository.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateRecommendations } from '../tools/validate-recs.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MARKETS = ['KOSPI', 'KOSDAQ', 'S&P 500', 'NASDAQ 100'];

// Loaded into the child before the script. Each stock gets 270 bars that end yesterday, and figures,
// all derived from its code, so every run gives the same picks.
function standIn() {
  const DAY = 86_400_000;
  const seedOf = text => [...text].reduce((h, ch) => (Math.imul(h, 31) + ch.charCodeAt(0)) >>> 0, 7);
  const share = (seed, step) => ((seed >>> step) % 1000) / 1000;
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const total = values => Object.entries(values).map(([code, value]) => ({ code, value }));
  const stamp = ms => new Date(ms).toISOString().slice(0, 10).replaceAll('-', '');
  const seconds = ms => Math.floor(ms / 1000);

  globalThis.fetch = async address => {
    const url = new URL(String(address));
    const code = decodeURIComponent(url.pathname.split('/').at(-2) ?? '');
    const seed = seedOf(code);
    if (url.hostname.endsWith('naver.com') && process.env.STAND_IN_NAVER === 'down') return json({}, 403);
    if (url.hostname === 'ac.stock.naver.com') {
      const query = url.searchParams.get('q');
      return json({ items: [{ code: query, reutersCode: `${query.replace(' ', '')}.O`, nationCode: 'USA' }] });
    }
    if (url.pathname.startsWith('/chart/')) {
      const drift = (share(seed, 3) - 0.5) / 100;
      const swing = 0.005 + share(seed, 7) / 40;
      return json(Array.from({ length: 270 }, (_, i) => ({
        localDate: stamp(Date.now() - (270 - i) * DAY),
        closePrice: 1000 * Math.exp(drift * i + (i % 2 ? swing : -swing)),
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
      return json({ quoteResponse: { result: url.searchParams.get('symbols').split(',').map(symbol => ({ symbol, regularMarketPrice: 123 })) } });
    }
    if (url.pathname.startsWith('/v8/finance/chart/')) {
      if (url.searchParams.get('range')) return json({}, 404); // no bars for the returns of single picks
      return json({ chart: { result: [{ timestamp: [seconds(Date.now() - 365 * DAY)], indicators: { quote: [{ close: [77] }] } }] } });
    }
    if (url.hostname === 'www.google.com') return json({}, 404); // the bar reader's last resort
    console.log(`UNEXPECTED REQUEST ${url}`);
    throw new Error('this address is not known to the stand-in');
  };
}

function run(files = {}, env = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'stock-info-run-'));
  try {
    mkdirSync(path.join(dir, 'data'));
    for (const [name, content] of Object.entries(files)) writeFileSync(path.join(dir, name), JSON.stringify(content));
    const child = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(`(${standIn})();`)}`, path.join(ROOT, 'fetchStockInfo.js'), '--force'], {
      cwd: dir, encoding: 'utf8', timeout: 120_000,
      // With this budget only the first single pick is asked for its own bars, which saves seconds.
      env: { PATH: process.env.PATH, FRESH_BARS_BUDGET_MS: '1', ...env },
    });
    const read = name => (existsSync(path.join(dir, name)) ? JSON.parse(readFileSync(path.join(dir, name), 'utf8')) : null);
    assert.equal(child.status, 0, child.stderr);
    assert.doesNotMatch(child.stdout, /UNEXPECTED REQUEST/);
    assert.deepEqual([...readdirSync(dir), ...readdirSync(path.join(dir, 'data'))].filter(name => name.endsWith('.tmp')), [], 'no half-written file is left');
    return { recommendations: read('recommendations.json'), trends: read('data/market-trends.json'), fundamentals: read('data/cache/fundamentals.json'), log: child.stdout + child.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a run writes ranked lists with prices, the market trends and the stored figures', () => {
  const { recommendations, trends, fundamentals, log } = run();
  assert.deepEqual(validateRecommendations(recommendations).errors, []);
  assert.equal(recommendations.scoreVersion, 2);
  for (const market of MARKETS) {
    const picks = [...recommendations[market].safe, ...recommendations[market].aggressive];
    assert.equal(picks.length, 10, market);
    assert.equal(new Set(picks.map(item => item.ticker)).size, 10, market);
    for (const item of picks) {
      assert.ok(Number.isInteger(item.score) && item.factors && item.figures && Array.isArray(item.flags), item.ticker);
      assert.deepEqual([item.currentPrice, item.price1yAgo], [123, 77], item.ticker);
    }
    assert.equal(trends.markets[market].measured, trends.markets[market].members, market);
    assert.equal(trends.markets[market].leaders.length, 20, market);
    assert.equal(Object.hasOwn(trends.markets[market], 'stale'), false, market);
  }
  assert.equal(trends.lastUpdated, recommendations.lastUpdated);
  assert.ok(Object.keys(fundamentals.figures).length > 700 && fundamentals.codes.AAPL === 'AAPL.O');
  assert.match(log, /\[SUCCESS\]/);
});

const previousItem = ticker => ({ name: `이전 ${ticker}`, sector: '이전 업종', ticker, searchUrl: 'https://search/', score: 95, ret5: 11, ret20: 22, factors: { trend: 90, value: 90, stability: 90, attention: 90 }, figures: { per: 5 }, flags: ['hot'], currentPrice: 5, priceAsOf: '2020-01-01T00:00:00.000Z' });

test('when Naver does not answer, every market keeps its picks with fresh prices and without old figures', () => {
  const previous = { scoreVersion: 2, lastUpdated: '2026-12-22T20:30:00+09:00', ...Object.fromEntries(MARKETS.map((market, i) => [market, { safe: [previousItem(`90000${i}.KS`)], aggressive: [previousItem(`90001${i}.KS`)] }])) };
  const lastTrends = { lastUpdated: '2026-12-22T20:30:00+09:00', markets: { KOSPI: { session: '2026-12-22', measured: 199 } } };
  const { recommendations, trends, log } = run({ 'recommendations.json': previous, 'data/market-trends.json': lastTrends }, { STAND_IN_NAVER: 'down' });
  assert.deepEqual(validateRecommendations(recommendations).errors, []);
  for (const market of MARKETS) {
    for (const list of ['safe', 'aggressive']) {
      const [item] = recommendations[market][list];
      assert.equal(item.ticker, previous[market][list][0].ticker);
      assert.deepEqual([item.score, item.factors, item.figures, item.flags, item.ret5, item.ret20], [null, null, null, [], null, null]);
      assert.equal(item.currentPrice, 123, 'the price is of this run');
    }
  }
  assert.deepEqual(trends.markets, { KOSPI: { session: '2026-12-22', measured: 199, stale: true } });
  assert.match(log, /30 requests to api\.stock\.naver\.com failed in a row; what is left counts as unknown/);
  assert.match(log, /S&P 500: only 0 of \d+ members have current bars; the previous picks are kept without a score/);
});

test('without Naver and without a previous file the picks come from the pools, without a score', () => {
  const pool = tickers => tickers.map(ticker => ({ name: `풀 ${ticker}`, ticker }));
  const pools = Object.fromEntries(MARKETS.map((market, i) => [market, { safe: pool([`90010${i}.KS`, `90011${i}.KS`]), aggressive: pool([`90012${i}.KS`]) }]));
  const { recommendations, trends } = run({ 'pools.json': pools }, { STAND_IN_NAVER: 'down' });
  assert.deepEqual(validateRecommendations(recommendations).errors, []);
  for (const market of MARKETS) {
    assert.deepEqual([recommendations[market].safe.length, recommendations[market].aggressive.length], [2, 1], market);
    assert.ok([...recommendations[market].safe, ...recommendations[market].aggressive].every(item => item.score === null && item.currentPrice === 123));
  }
  assert.deepEqual(trends.markets, {});
});
