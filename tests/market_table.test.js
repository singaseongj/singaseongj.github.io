// Tests for src/data/marketTable.js: the figures of a stock from its daily bars and its valuation
// answer, the table of a market, and the market trends. No network: the bars are built here, and the
// client gets a fake fetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { alignSeries } from '../src/data/candleMetrics.js';
import { createNaverClient, parseBars } from '../src/data/naverStock.js';
import { MARKETS, barFigures, buildMarketTables, buyingFlow, earningsYield, loadMembers, marketTrends, memberRow, windowStart } from '../src/data/marketTable.js';
import { MARKET_RULES, scoreMembers } from '../src/scoring/attractiveness.js';

const near = (actual, expected, label = '') => assert.ok(Math.abs(actual - expected) < 1e-9, `${label}: ${actual} against ${expected}`);
const DAY = 86_400_000;
// 20:30 in Seoul and 06:30 in New York: the session of 12-23 is over in Seoul and not begun in New York.
const NOW = Date.parse('2026-12-23T11:30:00Z');

// Bars as Naver sends them, one per calendar day and ending on lastDay.
function chart(closes, { volumes = closes.map(() => 1000), lastDay = '2026-12-23' } = {}) {
  const end = Date.parse(`${lastDay}T00:00:00Z`);
  return closes.map((closePrice, i) => ({
    localDate: new Date(end - (closes.length - 1 - i) * DAY).toISOString().slice(0, 10).replaceAll('-', ''),
    closePrice,
    accumulatedTradingVolume: volumes[i],
  }));
}
const figuresOf = (closes, options = {}, { now = NOW, country = 'KR' } = {}) => barFigures(alignSeries(parseBars(chart(closes, options), country, now)), { now, country });
const flat = (count, price = 100) => Array(count).fill(price);

// --- Figures from bars -------------------------------------------------------------------------------

test('the returns compare the last close with the close 5, 20 and 60 sessions earlier', () => {
  const closes = flat(270, 100);
  closes[269] = 120; // the last close
  closes[264] = 80;
  closes[249] = 60;
  closes[209] = 150;
  closes[100] = 200; // the highest close of the last 250 sessions
  closes[5] = 500; // higher, but 264 sessions ago
  const figures = figuresOf(closes);
  near(figures.ret5, 50, 'ret5');
  near(figures.ret20, 100, 'ret20');
  near(figures.ret60, -20, 'ret60');
  near(figures.fromHigh, -40, 'fromHigh');
  assert.deepEqual([figures.close, figures.day, figures.sessions, figures.unknownReason], [120, '2026-12-23', 270, null]);
});

test('vol60 is the deviation of the last 60 daily log returns, annualised', () => {
  // Log returns of +2 % and -2 % in turn: mean 0, deviation 2 %. The jump 61 returns ago is outside.
  const closes = [50];
  for (let i = 0; i < 80; i += 1) closes.push(i === 0 ? 100 : closes.at(-1) * Math.exp(i % 2 ? 0.02 : -0.02));
  near(figuresOf(closes).vol60, 2 * Math.sqrt(252));
  near(figuresOf(flat(80)).vol60, 0, 'no movement');
});

test('vol20 is the same figure of the last 20 returns alone', () => {
  // A takeover: moves of 2 % a day, a jump of 30 %, then 20 sessions that move by 0.1 % in turn.
  const closes = [100];
  for (let i = 1; i <= 70; i += 1) closes.push(closes.at(-1) * Math.exp(i % 2 ? 0.02 : -0.02));
  closes.push(closes.at(-1) * 1.3);
  for (let i = 1; i <= 20; i += 1) closes.push(closes.at(-1) * Math.exp(i % 2 ? 0.001 : -0.001));
  const figures = figuresOf(closes);
  near(figures.vol20, 0.1 * Math.sqrt(252), 'after the jump');
  assert.ok(figures.vol60 > 50, 'the jump is among the last 60 returns');
  // One session earlier the jump is still among the last 20 returns.
  assert.ok(figuresOf(closes.slice(0, -1)).vol20 > 90);
  // 21 closes are enough for it, unlike vol60.
  assert.deepEqual([figuresOf(flat(21)).vol20, figuresOf(flat(21)).vol60], [0, null]);
});

test('surge compares the trading value of the last 5 sessions with that of the last 60', () => {
  const volumes = [...Array(200).fill(9999), ...Array(55).fill(100), ...Array(5).fill(400)];
  near(figuresOf(flat(260), { volumes }).surge, 400 / ((55 * 100 + 5 * 400) / 60));
});

test('the running session counts for the returns, but its half day of volume is no session', () => {
  const closes = [...flat(100), 110];
  const volumes = [...Array(95).fill(100), 300, 300, 300, 300, 300, 1];
  const at = time => figuresOf(closes, { volumes }, { now: Date.parse(time) });
  const during = at('2026-12-23T03:00:00Z'); // 12:00 in Seoul
  near(during.ret5, 10, 'ret5 while the session runs');
  const closedValue = 30_000; // 300 shares at 100 won on each of the five sessions before
  near(during.surge, closedValue / ((55 * 10_000 + 5 * closedValue) / 60), 'surge without today');
  // Half an hour after the close the day is complete, and its volume of 1 counts.
  const after = at('2026-12-23T07:00:00Z'); // 16:00 in Seoul
  near(after.surge, ((4 * closedValue + 110) / 5) / ((54 * 10_000 + 5 * closedValue + 110) / 60), 'surge with today');
  assert.equal(at('2026-12-23T06:59:00Z').surge, during.surge);
  // The same bar in New York belongs to a session that has not opened.
  const us = barFigures(alignSeries(parseBars(chart([...flat(100), 110], { volumes }), 'US', NOW)), { now: NOW, country: 'US' });
  near(us.surge, during.surge, 'New York before the open');
});

test('today\'s bar before the first trade is left out', () => {
  const before = Date.parse('2026-12-22T23:30:00Z'); // 08:30 in Seoul on 12-23
  const closes = [...flat(99), 90, 120];
  const real = figuresOf(closes, { lastDay: '2026-12-22' }, { now: before });
  for (const [today, volume] of [[120, 0], [null, null]]) {
    const placeholder = figuresOf([...closes, today], { volumes: [...Array(101).fill(1000), volume] }, { now: before });
    assert.deepEqual(placeholder, real);
    assert.equal(placeholder.day, '2026-12-22');
  }
  // A day without a single trade that is over is not today's bar, and stays.
  const idle = figuresOf([...closes, 120], { volumes: [...Array(101).fill(1000), 0], lastDay: '2026-12-22' }, { now: before });
  assert.equal(idle.ret5, 20);
});

test('a new listing has the figures its bars are enough for', () => {
  const short = figuresOf(flat(20));
  assert.deepEqual([short.ret5, short.ret20, short.sessions], [null, null, null]);
  assert.equal(short.unknownReason, 'a close of the last 21 sessions is missing');
  const young = figuresOf(flat(40));
  assert.deepEqual([young.ret20, young.ret60, young.vol60, young.sessions], [0, null, null, 40]);
  assert.notEqual(young.surge, null, '40 sessions are enough for a usual trading value');
  assert.equal(figuresOf(flat(39)).surge, null);
  assert.equal(figuresOf(flat(41)).vol60, 0, '40 returns');
  assert.equal(figuresOf(flat(60)).ret60, null);
  assert.equal(figuresOf(flat(61)).ret60, 0);
});

test('bars that are not current, or miss a recent close, give no figure at all', () => {
  const unknown = { close: null, day: null, sessions: null, ret5: null, ret20: null, ret60: null, fromHigh: null, vol20: null, vol60: null, surge: null };
  const check = (figures, reason) => assert.deepEqual(figures, { ...unknown, unknownReason: reason });
  check(barFigures(null, { now: NOW, country: 'KR' }), 'no bars');
  check(figuresOf(flat(270), { lastDay: '2026-12-10' }), 'the last bar is from 2026-12-10');
  check(figuresOf(flat(270), { volumes: [...Array(265).fill(10), 0, 0, 0, 0, 0], lastDay: '2026-12-22' }), 'no trading in the last 5 bars');
  const gap = flat(270);
  gap[260] = null;
  check(figuresOf(gap), 'a close of the last 21 sessions is missing');
});

test('an older missing close costs only the figures that need it', () => {
  const closes = flat(270);
  closes[209] = null; // the close 60 sessions ago
  closes[230] = 0;
  const figures = figuresOf(closes);
  assert.deepEqual([figures.ret20, figures.ret60, figures.vol60, figures.sessions], [0, null, 0, 268]);
  assert.equal(figures.fromHigh, null, 'the close that is missing could be the highest of the year');
  // 250 sessions count for the high: the one of closes[20] is the first of them.
  for (const [missing, fromHigh] of [[20, null], [19, 0]]) {
    const older = flat(270);
    older[missing] = null;
    assert.deepEqual([figuresOf(older).fromHigh, figuresOf(older).ret60], [fromHigh, 0], `closes[${missing}]`);
  }
});

test('the bar window starts 13 months back', () => {
  assert.equal(new Date(windowStart(NOW)).toISOString(), '2025-11-23T11:30:00.000Z');
});

// --- Valuation figures ---------------------------------------------------------------------------------

test('the earnings yield is negative for a loss and unknown without earnings', () => {
  near(earningsYield({ eps: 8.97, per: 38.06 }, 341.54), 8.97 / 341.54);
  near(earningsYield({ eps: -1129, per: null }, 94200), -1129 / 94200);
  near(earningsYield({ eps: null, per: 20 }, 100), 0.05);
  assert.equal(earningsYield({ eps: null, per: null }, 100), null);
  assert.equal(earningsYield({}, 100), null);
  assert.equal(earningsYield({ eps: 5, per: null }, null), null, 'no price');
});

test('earnings in another currency or per another share class are not taken for a bargain', () => {
  // PDD: 62.56 yuan per share at a price of 89.33 dollars, and a PER of 9.57.
  near(earningsYield({ eps: 62.56, per: 9.57 }, 89.33), 1 / 9.57);
  // Berkshire B: the earnings of the class A share, with a PER computed from them.
  assert.equal(earningsYield({ eps: 56209.28, per: 0.01 }, 584.17), null);
  // The price moved since the PER was computed: the earnings and today's price count.
  near(earningsYield({ eps: 10, per: 10 }, 140), 10 / 140);
});

const buyingDays = (count = 5, last = '20261222') => Array.from({ length: count }, (_, i) => ({
  date: String(Number(last) - i), foreign: 100 * (i + 1), institution: -40, close: 1000,
}));

test('the buying flow adds five days of net buying at each day\'s close, over the market cap', () => {
  near(buyingFlow({ flows: buyingDays(7), marketCap: 1e8 }, '2026-12-23'), ((100 + 200 + 300 + 400 + 500) - 5 * 40) * 1000 / 1e8);
});

test('the buying flow is unknown with a missing day or value, without a size, and when it is old', () => {
  const flow = (change, lastDay = '2026-12-23') => buyingFlow({ flows: buyingDays(), marketCap: 1e8, ...change }, lastDay);
  assert.notEqual(flow({}), null);
  assert.equal(flow({ flows: buyingDays(4) }), null);
  assert.equal(flow({ flows: null }), null);
  assert.equal(flow({ marketCap: null }), null);
  for (const field of ['foreign', 'institution', 'close']) {
    assert.equal(flow({ flows: buyingDays().map((row, i) => (i === 3 ? { ...row, [field]: null } : row)) }), null, field);
  }
  assert.notEqual(flow({}, '2026-12-29'), null, 'seven days old');
  assert.equal(flow({}, '2026-12-30'), null, 'older than a week');
  assert.equal(flow({}, null), null);
});

const BARS = { close: 200, day: '2026-12-23', sessions: 270, ret5: 1, ret20: 2, ret60: 3, fromHigh: -4, vol20: 25, vol60: 30, surge: 1.5, unknownReason: null };
const FIGURES = { fetchedAt: '2026-12-23T00:00:00.000Z', marketCap: 5e12, per: 10, eps: 20, forwardPer: 8, pbr: 0.9, dividendYield: 2.5, target: 250, industry: '278', flows: buyingDays() };

test('a member row holds the figures of its bars and its answer', () => {
  const row = memberRow({ symbol: '005930.KS', name: '삼성전자', sector: '정보기술' }, { country: 'KR', bars: BARS, figures: FIGURES, industries: { 278: '반도체와 반도체장비' }, attention: { naverPopularity: 0.1, googleNewsCount: 12 } });
  assert.deepEqual([row.ticker, row.name, row.sector], ['005930.KS', '삼성전자', '반도체와 반도체장비']);
  assert.deepEqual([row.close, row.ret20, row.marketCap, row.per, row.forwardPer, row.pbr, row.dividendYield], [200, 2, 5e12, 10, 8, 0.9, 2.5]);
  near(row.earningsYield, 0.1);
  assert.equal(row.loss, false);
  near(row.targetUpside, 25);
  assert.ok(row.flow > 0);
  assert.deepEqual([row.naverPopularity, row.googleNewsCount], [0.1, 12]);
});

test('a failed request leaves every figure unknown: nothing becomes a zero', () => {
  const row = memberRow({ symbol: '005930.KS', name: '삼성전자', sector: null }, { country: 'KR', bars: BARS, figures: null });
  for (const field of ['sector', 'figuresAt', 'marketCap', 'earningsYield', 'loss', 'per', 'forwardPer', 'pbr', 'dividendYield', 'targetUpside', 'flow', 'naverPopularity', 'googleNewsCount']) {
    assert.equal(row[field], null, field);
  }
  const [scored] = scoreMembers([row], MARKET_RULES.KOSPI);
  assert.equal(scored.value, null);
  assert.notEqual(scored.score, null, 'the other components still give a score');
});

test('a multiple of a loss or of negative equity is unknown, and so is a dividend that is not given', () => {
  const row = memberRow({ symbol: 'DELL', name: 'Dell', sector: 'Information Technology' }, { country: 'US', bars: BARS, figures: { ...FIGURES, per: null, eps: -3, forwardPer: -7, pbr: -482.55, dividendYield: null } });
  assert.deepEqual([row.per, row.forwardPer, row.pbr, row.dividendYield], [null, null, null, null]);
  near(row.earningsYield, -0.015);
  // The PER of a fault in the earnings is not shown either.
  assert.equal(memberRow({ symbol: 'BRK.B', name: 'Berkshire' }, { country: 'US', bars: { ...BARS, close: 584 }, figures: { ...FIGURES, per: 0.01, eps: 56209.28 } }).per, null);
});

test('a loss is told apart from unknown earnings, whatever the currency or share class of the figure', () => {
  const lossOf = figures => memberRow({ symbol: 'X', name: 'X' }, { country: 'US', bars: BARS, figures: { ...FIGURES, ...figures } }).loss;
  assert.equal(lossOf({ eps: -1129, per: null }), true);
  assert.equal(lossOf({ eps: 0, per: null }), false);
  assert.equal(lossOf({ eps: null, per: 9.2 }), false, 'a PER above 0 needs earnings');
  assert.equal(lossOf({ eps: null, per: null }), null);
  assert.equal(lossOf({ eps: null, per: -4 }), null);
  // Berkshire B with the earnings of a class A share: too large to use, but no loss.
  assert.equal(lossOf({ eps: 56209.28, per: 0.01 }), false);
});

test('searches and buying by foreigners are used for Korean members only', () => {
  const row = memberRow({ symbol: 'AAPL', name: 'Apple', sector: 'Information Technology' }, { country: 'US', bars: BARS, figures: FIGURES, attention: { naverPopularity: 0.9, googleNewsCount: 7 } });
  assert.deepEqual([row.naverPopularity, row.flow, row.googleNewsCount], [null, null, null]);
});

test('the sector of a Korean stock is its industry at Naver, and the label of the member list only without one', () => {
  const sectorOf = (sector, extra = {}) => memberRow({ symbol: 'X', name: 'X', sector }, { country: 'KR', bars: BARS, figures: FIGURES, industries: { 278: '반도체와 반도체장비' }, ...extra }).sector;
  // Two stocks of one industry get one label, also when the member list has a sector for one of them only.
  assert.equal(sectorOf('정보기술'), '반도체와 반도체장비');
  assert.equal(sectorOf(null), '반도체와 반도체장비');
  for (const unknown of [{ industries: {} }, { figures: null }, { figures: { ...FIGURES, industry: null } }, { figures: { ...FIGURES, industry: '999' } }]) {
    assert.equal(sectorOf(' 정보기술 ', unknown), '정보기술', JSON.stringify(unknown));
    assert.equal(sectorOf(null, unknown), null);
  }
  assert.equal(sectorOf(' ', { industries: {} }), null);
});

test('the sector of a US stock is the one of its member list, then of the S&P 500 list', () => {
  const sectorOf = (sector, country, extra = {}) => memberRow({ symbol: 'X', name: 'X', sector }, { country, bars: BARS, figures: FIGURES, industries: { 278: '반도체와 반도체장비' }, ...extra }).sector;
  assert.equal(sectorOf('Utilities', 'US', { gicsSector: 'Energy' }), 'Utilities');
  assert.equal(sectorOf(null, 'US', { gicsSector: 'Energy' }), 'Energy');
  assert.equal(sectorOf(null, 'US'), null, 'a US company has no Naver industry name');
  // One name for one sector, whichever list a member comes from.
  assert.equal(sectorOf('Technology', 'US'), 'Information Technology');
  assert.equal(sectorOf('Telecommunications', 'US'), 'Communication Services');
  assert.equal(sectorOf('Health Care', 'US'), 'Health Care');
});

// --- Tables -----------------------------------------------------------------------------------------------

test('loadMembers reads the four lists, and an unreadable list gives no members', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'members-'));
  const warn = console.warn;
  const warnings = [];
  console.warn = message => warnings.push(message);
  try {
    await writeFile(path.join(dir, 'kospi200.json'), JSON.stringify([{ symbol: '005930.KS', name: '삼성전자', sector: '정보기술' }, { symbol: '', name: 'x' }, null, { name: 'y' }]));
    await writeFile(path.join(dir, 'kosdaq100.json'), '{ broken');
    await writeFile(path.join(dir, 'sp500.json'), '{}');
    const members = await loadMembers(dir);
    assert.deepEqual(members, { KOSPI: [{ symbol: '005930.KS', name: '삼성전자', sector: '정보기술' }], KOSDAQ: [], 'NASDAQ 100': [], 'S&P 500': [] });
    assert.equal(warnings.length, 2);
  } finally {
    console.warn = warn;
    await rm(dir, { recursive: true, force: true });
  }
});

const total = values => Object.entries(values).map(([code, value]) => ({ code, value }));
const emptyCache = () => ({ figures: {}, codes: {}, industries: null });

test('buildMarketTables fills the rows, and keeps failures unknown', async () => {
  const members = {
    KOSPI: [{ symbol: '005930.KS', name: '삼성전자', sector: '정보기술' }, { symbol: '000660.KS', name: 'SK하이닉스', sector: '정보기술' }],
    KOSDAQ: [],
    'NASDAQ 100': [{ symbol: 'AAPL', name: 'Apple', sector: 'Technology' }],
    'S&P 500': [{ symbol: 'AAPL', name: 'Apple', sector: 'Information Technology' }, { symbol: 'ZZZZ', name: 'Unknown', sector: 'Energy' }],
  };
  const json = {
    '/chart/domestic/item/005930/': chart(flat(100, 50)),
    '/chart/foreign/item/AAPL.O/': chart(flat(100, 300), { lastDay: '2026-12-22' }),
    '/api/stock/005930/integration': { industryCode: 278, totalInfos: total({ marketValue: '1,065조', per: '5.73배', eps: '10원' }), dealTrendInfos: [] },
    '/api/stock/000660/integration': { totalInfos: total({ marketValue: '838조' }) },
    '/stock/AAPL.O/basic': { marketValueFullRaw: '4963321440280', stockItemTotalInfos: total({ per: '38.06배' }) },
    '/api/stocks/industry': { groups: [{ no: 278, name: '반도체와반도체장비' }] },
    'q=AAPL&': { items: [{ code: 'AAPL', reutersCode: 'AAPL.O', nationCode: 'USA' }] },
    'q=ZZZZ&': { items: [] },
  };
  const urls = [];
  const client = createNaverClient({
    fetch: async url => {
      urls.push(url);
      const key = Object.keys(json).find(part => url.includes(part));
      return key ? { ok: true, status: 200, json: async () => json[key] } : { ok: false, status: 500 };
    },
    now: () => NOW, sleep: async () => {}, log: () => {}, budgetMs: 60_000,
  });
  const lines = [];
  const cache = emptyCache();
  const tables = await buildMarketTables(members, { client, cache, attentionOf: (market, { symbol }) => ({ naverPopularity: symbol === '005930.KS' ? 0.2 : null }), log: line => lines.push(line) });

  assert.deepEqual(Object.keys(tables), Object.keys(MARKETS));
  const [samsung, hynix] = tables.KOSPI;
  assert.deepEqual([samsung.close, samsung.ret20, samsung.marketCap, samsung.per, samsung.sector, samsung.naverPopularity], [50, 0, 1.065e15, 5.73, '반도체와 반도체장비', 0.2]);
  assert.deepEqual([hynix.close, hynix.ret20, hynix.vol60, hynix.marketCap, hynix.unknownReason], [null, null, null, 8.38e14, 'no bars'], 'the bars failed, the figures did not');
  assert.equal(hynix.sector, '정보기술', 'Naver gave no industry');
  assert.equal(tables['NASDAQ 100'][0].sector, 'Information Technology');
  assert.equal(tables['NASDAQ 100'][0].close, 300);
  assert.deepEqual([tables['S&P 500'][0].close, tables['S&P 500'][0].marketCap], [300, 4963321440280], 'known from the NASDAQ 100');
  const unknown = tables['S&P 500'][1];
  assert.deepEqual([unknown.ticker, unknown.close, unknown.marketCap, unknown.sector], ['ZZZZ', null, null, 'Energy']);
  assert.deepEqual(tables.KOSDAQ, []);
  assert.equal(urls.length - new Set(urls).size, 2, 'only the failed bars were asked for again');
  assert.deepEqual(Object.keys(cache.figures).sort(), ['000660.KS', '005930.KS', 'AAPL']);
  assert.match(lines[0], /KOSPI: 2 members, 1 measured, 2 with a market cap; unknown: 000660\.KS \(no bars\)/);
});

// Five members per market. Two of the S&P 500 (N1, N2) are in the NASDAQ 100 as well.
const fiveOf = (from, suffix) => Array.from({ length: 5 }, (_, i) => ({ symbol: `${from + i}.${suffix}`, name: `회사 ${from + i}`, sector: null }));
const usStock = symbol => ({ symbol, name: symbol, sector: 'Energy' });
const FIVE_EACH = {
  KOSPI: fiveOf(100001, 'KS'),
  KOSDAQ: fiveOf(200001, 'KQ'),
  'NASDAQ 100': ['N1', 'N2', 'N3', 'N4', 'N5'].map(usStock),
  'S&P 500': ['N1', 'N2', 'S1', 'S2', 'S3'].map(usStock),
};

// Builds the tables from a Naver that knows every stock and takes `msPerAnswer` of a fake clock for each
// answer. `asked` lists its requests in order, each as [market, what was asked for, stock].
async function measured(members, { msPerAnswer = 0, budgetMs = 60_000 } = {}) {
  let now = NOW;
  const asked = [];
  const marketOf = code => (/^1/.test(code) ? 'KOSPI' : /^2/.test(code) ? 'KOSDAQ' : /^N/.test(code) ? 'NASDAQ 100' : 'S&P 500');
  const client = createNaverClient({
    fetch: async address => {
      now += msPerAnswer;
      const url = new URL(address);
      const [, code] = /\/(?:item|stock)\/([^/]+)\//.exec(url.pathname) ?? [];
      const ask = (stock, what) => asked.push([marketOf(stock), what, stock.replace('.O', '')]);
      const answer = body => ({ ok: true, status: 200, json: async () => body });
      if (url.pathname.startsWith('/chart/')) {
        ask(code, 'bars');
        return answer(chart(flat(100, 50)));
      }
      if (url.pathname.endsWith('/integration')) {
        ask(code, 'figures');
        return answer({ industryCode: 278, totalInfos: total({ marketValue: '1조' }), dealTrendInfos: [] });
      }
      if (url.pathname.endsWith('/basic')) {
        ask(code, 'figures');
        return answer({ marketValueFullRaw: '5', stockItemTotalInfos: total({ per: '9배' }) });
      }
      if (url.hostname === 'ac.stock.naver.com') {
        const symbol = url.searchParams.get('q');
        ask(symbol, 'code');
        return answer({ items: [{ code: symbol, reutersCode: `${symbol}.O`, nationCode: 'USA' }] });
      }
      return answer({ groups: [{ no: 278, name: '반도체와반도체장비' }] });
    },
    now: () => now, sleep: async () => {}, log: () => {}, budgetMs, concurrency: 1,
  });
  const cache = emptyCache();
  const tables = await buildMarketTables(members, { client, cache, log: () => {} });
  return { tables, asked, cache };
}

test('the markets are measured one after the other, each stock once: codes, bars, figures', async () => {
  const { asked, tables } = await measured(FIVE_EACH);
  const steps = asked.map(([market, what]) => `${market} ${what}`).filter((step, i, all) => step !== all[i - 1]);
  assert.deepEqual(steps, [
    'KOSPI bars', 'KOSPI figures', 'KOSDAQ bars', 'KOSDAQ figures',
    'NASDAQ 100 code', 'NASDAQ 100 bars', 'NASDAQ 100 figures', 'S&P 500 code', 'S&P 500 bars', 'S&P 500 figures',
  ]);
  assert.equal(new Set(asked.map(String)).size, asked.length, 'nothing is asked for twice');
  assert.equal(asked.length, 2 * 5 * 2 + 3 * (5 + 3));
  for (const [market, rows] of Object.entries(tables)) {
    assert.ok(rows.length === 5 && rows.every(row => row.close === 50 && row.marketCap !== null), market);
  }
});

test('when Naver is slow, the first markets are complete and only the last ones are not', async () => {
  // One request a second. KOSPI needs 11 with the industry names, KOSDAQ 10, the NASDAQ 100 15, the S&P 500 9.
  const complete = async budgetMs => {
    const { tables } = await measured(FIVE_EACH, { msPerAnswer: 1000, budgetMs });
    return Object.entries(tables).filter(([, rows]) => rows.every(row => row.ret20 !== null && row.marketCap !== null)).map(([market]) => market);
  };
  assert.deepEqual(await complete(11_000), ['KOSPI']);
  assert.deepEqual(await complete(20_000), ['KOSPI']);
  assert.deepEqual(await complete(21_000), ['KOSPI', 'KOSDAQ']);
  assert.deepEqual(await complete(36_000), ['KOSPI', 'KOSDAQ', 'NASDAQ 100']);
  assert.deepEqual(await complete(45_000), ['KOSPI', 'KOSDAQ', 'NASDAQ 100', 'S&P 500']);
  // The codes that were found are kept, so the next run needs fewer requests.
  const { cache } = await measured(FIVE_EACH, { msPerAnswer: 1000, budgetMs: 30_000 });
  assert.deepEqual(Object.keys(cache.codes), ['N1', 'N2', 'N3', 'N4', 'N5']);
});

// --- Market trends -------------------------------------------------------------------------------------------

const trendRow = (ticker, fields) => ({ ticker, name: ticker, sector: '건설', day: '2026-12-23', ret5: 1.234, ret20: 0, ret60: 0, fromHigh: -1.005, per: 9.2, score: 90, trend: 0.5, flags: [], ...fields });

test('the trends of a market count its risers and rank its sectors and leaders', () => {
  const rows = [
    trendRow('A', { ret20: 10.126, ret60: -3, trend: 0.7 }), trendRow('B', { ret20: 2, ret60: 5, trend: 0.9, flags: ['hot'] }), trendRow('C', { ret20: -4, ret60: null, trend: null, score: null }),
    ...['D', 'E', 'F'].map((ticker, i) => trendRow(ticker, { sector: '금융', ret20: 20 + i, ret60: 1, day: '2026-12-22', trend: 0.1 * i })),
    trendRow('G', { sector: '에너지', ret20: 50 }), trendRow('H', { sector: null, ret20: null, day: null, trend: null, score: null }),
  ];
  const trends = marketTrends(rows, { nameOf: row => `Company ${row.ticker}` });
  assert.deepEqual([trends.session, trends.members, trends.measured, trends.up20], ['2026-12-23', 8, 7, 6]);
  assert.equal(trends.medianRet20, 20);
  assert.deepEqual(trends.sectors, [{ name: '금융', members: 3, ret20: 21, ret60: 1 }, { name: '건설', members: 3, ret20: 2, ret60: 1 }]);
  assert.deepEqual(trends.leaders.map(leader => leader.ticker), ['B', 'A', 'G', 'F', 'E', 'D']);
  assert.deepEqual(trends.leaders[0], { name: 'Company B', ticker: 'B', sector: '건설', score: 90, trend: 90, ret5: 1.23, ret20: 2, ret60: 5, fromHigh: -1, per: 9.2, flags: ['hot'] });
});

test('a stock that stands still at a takeover price is no leader', () => {
  const rows = Array.from({ length: 5 }, (_, i) => ({ ...BARS, ticker: `T${i}`, name: `T${i}`, sector: null, ret60: 10 * i, vol20: i === 4 ? 4.99 : 25 }));
  const { leaders, measured: count } = marketTrends(scoreMembers(rows, MARKET_RULES['S&P 500']));
  assert.deepEqual(leaders.map(leader => leader.ticker), ['T3', 'T2', 'T1', 'T0'], 'T4 rose most and has moved by less than 5 % a year since');
  assert.equal(count, 5, 'its return still counts for the market');
});

test('the leaders are at most 20, one per company, best first', () => {
  const rows = Array.from({ length: 30 }, (_, i) => trendRow(`T${i}`, { trend: 1 - i / 100 }));
  const { leaders } = marketTrends([trendRow('T0B', { trend: 0.995 }), ...rows], { companyKey: row => row.ticker.replace(/B$/, '') });
  assert.equal(leaders.length, 20);
  assert.deepEqual(leaders.slice(0, 2).map(leader => leader.ticker), ['T0', 'T1']);
  assert.ok(!leaders.some(leader => leader.ticker === 'T0B'));
});

test('a market without any measured member has empty trends, not zeros', () => {
  assert.deepEqual(marketTrends([trendRow('A', { ret20: null, day: null, trend: null })]), { session: null, members: 1, measured: 0, up20: 0, medianRet20: null, sectors: [], leaders: [] });
});
