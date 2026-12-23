// Tests for src/data/naverStock.js: the parsers of Naver's stock answers, the shared client
// (limit, retries, budget) and the cache of figures and codes. No network: fetch is injected, the
// clock and the pauses are fake, and cache files live in a temporary directory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  budgetSetting, createNaverClient, exchangeClock, industryLabels, industryNames, naverBudgetMs, parseBars, parseIndustryNames,
  parseKrFigures, parseNumber, parseUsCode, parseUsFigures, parseWonAmount, readFundamentals, sessionOpen, stockBars, stockCode,
  stockFigures, writeFundamentals,
} from '../src/data/naverStock.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-23T11:30:00Z');

const answer = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, body: null });

// A client with a fake clock (it moves only while the client pauses) and a fetch that answers with
// handler(url, call number). It records every request and log line.
function setup(handler, options = {}) {
  let now = options.start ?? NOW;
  const calls = [];
  const logs = [];
  const client = createNaverClient({
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      return handler(String(url), calls.length);
    },
    now: () => now,
    sleep: async ms => { now += ms; },
    log: message => logs.push(message),
    budgetMs: 150_000,
    ...options,
  });
  return { client, calls, logs, pass: ms => { now += ms; } };
}

const emptyCache = () => ({ figures: {}, codes: {}, industries: null });

async function withTempDir(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'naver-stock-'));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// --- Parsers ------------------------------------------------------------------------------------

test('parseNumber reads one number with a sign, commas, decimals and a unit', () => {
  const cases = {
    '5.72배': 5.72, '-482.55배': -482.55, '31,809원': 31809, '-1,129원': -1129, '3.31%': 3.31, '+277,367': 277367,
    '-2,427,443': -2427443, '56,209.28': 56209.28, ' 0.32% ': 0.32, '0원': 0, '\u22125.1%': -5.1,
  };
  for (const [text, expected] of Object.entries(cases)) assert.equal(parseNumber(text), expected, text);
  assert.equal(parseNumber(4963321440280), 4963321440280);
});

test('parseNumber gives null, never zero, for everything that is not one number', () => {
  for (const value of ['N/A', '', ' ', '-', '배', '4조 7,860억', '1,97', '1 2', 'about 5', null, undefined, NaN, Infinity, {}, [], true]) {
    assert.equal(parseNumber(value), null, String(value));
  }
});

test('parseWonAmount reads 조 and 억 amounts, and nothing else', () => {
  assert.equal(parseWonAmount('1,065조 7,766억'), 1_065_776_600_000_000);
  assert.equal(parseWonAmount('954억'), 95_400_000_000);
  assert.equal(parseWonAmount('9,511억'), 951_100_000_000);
  assert.equal(parseWonAmount('1조'), 1_000_000_000_000);
  assert.equal(parseWonAmount('1조 4,776억원'), 1_477_600_000_000);
  for (const value of ['N/A', '', '0억', '123', '조', '1,06조', '3조 억', '-5조', null, undefined, 12]) {
    assert.equal(parseWonAmount(value), null, String(value));
  }
});

const total = values => Object.entries(values).map(([code, value]) => ({ code, value }));
const dealDay = (bizdate, foreign, institution, close) => ({ bizdate, foreignerPureBuyQuant: foreign, organPureBuyQuant: institution, closePrice: close });

test('parseKrFigures reads the figures, the target price, the industry and the buying days', () => {
  const figures = parseKrFigures({
    industryCode: '278',
    totalInfos: total({ marketValue: '1,065조 7,766억', per: '5.73배', eps: '31,809원', cnsPer: '4.03배', pbr: '1.96배', dividendYieldRatio: '3.31%' }),
    consensusInfo: { priceTargetMean: '460,000' },
    dealTrendInfos: [dealDay('20261221', '-1,806,888', '+3,037,842', '186,200'), dealDay('20261222', '-2,427,443', '+277,367', '177,600')],
  });
  assert.deepEqual(figures, {
    marketCap: 1_065_776_600_000_000, per: 5.73, eps: 31809, forwardPer: 4.03, pbr: 1.96, dividendYield: 3.31, target: 460000, industry: '278',
    flows: [
      { date: '20261222', foreign: -2427443, institution: 277367, close: 177600 },
      { date: '20261221', foreign: -1806888, institution: 3037842, close: 186200 },
    ],
  });
});

test('a loss-making company keeps its negative earnings, and what Naver marks N/A stays unknown', () => {
  const figures = parseKrFigures({
    industryCode: '286',
    totalInfos: total({ marketValue: '1조 550억', per: 'N/A', eps: '-1,129원', cnsPer: 'N/A', pbr: '51.71배', dividendYieldRatio: 'N/A' }),
    consensusInfo: null,
    dealTrendInfos: [dealDay('20261222', 'N/A', '+5', '92,600')],
  });
  assert.equal(figures.eps, -1129);
  assert.deepEqual([figures.per, figures.forwardPer, figures.dividendYield, figures.target], [null, null, null, null]);
  assert.deepEqual(figures.flows, [{ date: '20261222', foreign: null, institution: 5, close: 92600 }]);
});

test('missing fields are null, and an error answer has no figures at all', () => {
  const bare = parseKrFigures({ totalInfos: total({ marketValue: '954억' }) });
  assert.deepEqual(bare, { marketCap: 95_400_000_000, per: null, eps: null, forwardPer: null, pbr: null, dividendYield: null, target: null, industry: null, flows: [] });
  for (const json of [{ code: 'StockConflict', message: null }, null, undefined, [], {}, { totalInfos: [] }, 'text']) {
    assert.equal(parseKrFigures(json), null);
    assert.equal(parseUsFigures(json), null);
  }
});

test('parseUsFigures reads the full market value and the figures', () => {
  const dell = parseUsFigures({
    marketValueFullRaw: '217438132045',
    stockItemTotalInfos: total({ per: '14.07배', eps: '24.78', pbr: '-482.55배', dividendYieldRatio: '0.72%', marketValue: '2,174억 USD' }),
  });
  assert.deepEqual([dell.marketCap, dell.per, dell.eps, dell.pbr, dell.dividendYield], [217438132045, 14.07, 24.78, -482.55, 0.72]);
  const intel = parseUsFigures({ stockItemTotalInfos: total({ per: 'N/A', eps: '-1.84', pbr: '2.63배', dividendYieldRatio: 'N/A' }) });
  assert.deepEqual([intel.marketCap, intel.per, intel.eps, intel.dividendYield], [null, null, -1.84, null]);
  // Only Korean answers hold these.
  assert.deepEqual([intel.forwardPer, intel.target, intel.industry, intel.flows], [null, null, null, null]);
});

test('parseUsCode takes the US stock with exactly that symbol, also for a share class', () => {
  const items = [
    { code: 'WMTI', reutersCode: 'WMTI.K', nationCode: 'USA' },
    { code: 'WMT', reutersCode: 'WMT.X', nationCode: 'MEX' },
    { code: 'WMT', reutersCode: 'WMT.O', nationCode: 'USA' },
    { code: 'BRK A', reutersCode: 'BRKa', nationCode: 'USA' },
    { code: 'BRK B', reutersCode: 'BRKb', nationCode: 'USA' },
  ];
  assert.equal(parseUsCode({ items }, 'WMT'), 'WMT.O');
  assert.equal(parseUsCode({ items }, 'BRK.B'), 'BRKb');
  assert.equal(parseUsCode({ items }, 'BRK-B'), 'BRKb');
  for (const json of [{ items: [] }, {}, null, { items: [{ code: 'WM', reutersCode: 'WM', nationCode: 'USA' }] }]) assert.equal(parseUsCode(json, 'WMT'), null);
});

test('parseIndustryNames maps numbers to names', () => {
  assert.deepEqual(parseIndustryNames({ groups: [{ no: 278, name: '반도체와반도체장비' }, { no: 261, name: ' 제약 ' }, { no: null, name: 'x' }, { no: 5 }] }), { 278: '반도체와반도체장비', 261: '제약' });
  for (const json of [null, {}, { groups: [] }]) assert.equal(parseIndustryNames(json), null);
});

test('the industry names are shown with spaces, and the group without an industry is none', async () => {
  // The answer of /api/stocks/industry on 2026-12-23: all 79 groups, with their number and name.
  const names = parseIndustryNames(JSON.parse(await readFile(new URL('./fixtures/naver_industries.json', import.meta.url), 'utf8')));
  assert.equal(Object.keys(names).length, 79);
  const labels = industryLabels(names);
  assert.deepEqual([labels[278], labels[284], labels[262], labels[281], labels[285], labels[274]], [
    '반도체와 반도체장비', '우주항공과 국방', '생명과학도구 및 서비스', '건강관리장비와 용품', '방송과 엔터테인먼트', '섬유, 의류, 신발, 호화품',
  ]);
  assert.deepEqual(Object.keys(names).filter(number => !Object.hasOwn(labels, number)), ['25'], names[25]);
  for (const [number, label] of Object.entries(labels)) {
    assert.equal(label.replaceAll(' ', ''), names[number], 'only spaces are added');
    // 와, 과 and 및 between two words, and a comma, are followed by a space (생명과학 is one word).
    assert.doesNotMatch(label, /[가-힣]{2}(?:와|과(?!학)|및)[가-힣]{2}|,\S/, label);
  }
  assert.equal(new Set(Object.values(labels)).size, 78, 'two industries never share a name');
  // A name that is not in the list of today passes through.
  assert.deepEqual(industryLabels({ 900: '새업종', 901: '기타' }), { 900: '새업종' });
  assert.deepEqual(industryLabels({}), {});
});

test('exchangeClock gives the day and time at the exchange, with daylight saving time in New York', () => {
  assert.deepEqual(exchangeClock('KR', NOW), { day: '20261223', minutes: 20 * 60 + 30, offsetSeconds: 9 * 3600, closeMinutes: 930 });
  assert.deepEqual(exchangeClock('US', NOW), { day: '20261223', minutes: 6 * 60 + 30, offsetSeconds: -5 * 3600, closeMinutes: 960 });
  assert.deepEqual(exchangeClock('US', Date.parse('2026-07-02T02:00:00Z')), { day: '20260701', minutes: 22 * 60, offsetSeconds: -4 * 3600, closeMinutes: 960 });
});

test('a session opens at 09:00 in Seoul and at 09:30 in New York, on both sides of the clock changes', () => {
  assert.equal(sessionOpen('KR', '2026-12-23'), '2026-12-23T00:00:00.000Z');
  assert.equal(sessionOpen('KR', '2026-07-01'), '2026-07-01T00:00:00.000Z');
  // The clocks in New York changed on Sunday 2026-03-08 and on Sunday 2026-11-01.
  const opens = { '2026-12-22': '14:30', '2026-03-06': '14:30', '2026-03-09': '13:30', '2026-07-01': '13:30', '2026-10-30': '13:30', '2026-11-02': '14:30' };
  for (const [day, time] of Object.entries(opens)) assert.equal(sessionOpen('US', day), `${day}T${time}:00.000Z`);
});

test('parseBars dates each bar at noon of its session, and passes prices and volumes on as they came', () => {
  const rows = [
    { localDate: '20261222', closePrice: 341.54, accumulatedTradingVolume: 32543793 },
    { localDate: 'soon', closePrice: 1 },
    { localDate: '20261223', closePrice: null },
  ];
  const bars = parseBars(rows, 'US', NOW);
  assert.deepEqual(bars.c, [341.54, null]);
  assert.deepEqual(bars.v, [32543793, undefined]);
  assert.deepEqual(bars.t.map(t => new Date(t * 1000).toISOString()), ['2026-12-22T17:00:00.000Z', '2026-12-23T17:00:00.000Z']);
  assert.equal(bars.gmtoffset, -5 * 3600);
  assert.deepEqual(parseBars(rows.slice(0, 1), 'KR', NOW).t, [Date.parse('2026-12-22T03:00:00Z') / 1000]);
  for (const json of [[], null, {}, { code: 'StockConflict' }, [{}]]) assert.equal(parseBars(json, 'KR', NOW), null);
});

// --- Client -------------------------------------------------------------------------------------

test('never more than 10 requests run at a time, and every one is answered', async () => {
  let running = 0;
  let most = 0;
  const { client } = setup(async url => {
    running += 1;
    most = Math.max(most, running);
    await new Promise(resolve => setImmediate(resolve));
    running -= 1;
    return answer(200, { url });
  });
  const answers = await Promise.all(Array.from({ length: 45 }, (_, i) => client.getJson(`https://x/${i}`)));
  assert.equal(most, 10);
  assert.deepEqual(answers.map(json => json.url), Array.from({ length: 45 }, (_, i) => `https://x/${i}`));
  assert.deepEqual(client.stats, { requests: 45, answered: 45, failed: 0, skipped: 0 });
});

test('a request that fails is tried twice more after a pause, and then gives null', async () => {
  for (const failure of [() => answer(500), () => answer(429), () => { throw new TypeError('fetch failed'); }, () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('html'); } })]) {
    let pauses = 0;
    const { client, calls } = setup(failure, { sleep: async () => { pauses += 1; } });
    assert.equal(await client.getJson('https://x/'), null);
    assert.equal(calls.length, 3);
    assert.equal(pauses, 2);
    assert.equal(client.stats.failed, 1);
  }
  // A later try that works is an answer.
  const { client, calls } = setup((url, n) => (n < 3 ? answer(503) : answer(200, { ok: 1 })));
  assert.deepEqual(await client.getJson('https://x/'), { ok: 1 });
  assert.equal(calls.length, 3);
});

test('a final refusal is not repeated: an unknown stock is no failure, a blocked request is one', async () => {
  for (const [status, failed] of [[404, 0], [409, 0], [403, 1], [400, 1]]) {
    const { client, calls } = setup(() => answer(status, { code: 'StockConflict' }));
    assert.equal(await client.getJson('https://x/'), null);
    assert.equal(calls.length, 1, `HTTP ${status}`);
    assert.equal(client.stats.failed, failed, `HTTP ${status}`);
  }
});

test('a request that hangs is ended by the time limit', async () => {
  const client = createNaverClient({
    fetch: (url, { signal }) => new Promise((resolve, reject) => {
      // The timer keeps the process alive: the time limit's own timer does not.
      const alive = setTimeout(() => reject(new Error('not ended')), 5000);
      signal.addEventListener('abort', () => { clearTimeout(alive); reject(signal.reason); });
    }),
    sleep: async () => {}, log: () => {}, timeoutMs: 15, budgetMs: 60_000,
  });
  assert.equal(await client.getJson('https://x/'), null);
  assert.equal(client.stats.requests, 3);
});

test('once the time budget is used up nothing more is asked, and what is left is unknown', async () => {
  const { client, calls, logs, pass } = setup(() => { pass(400); return answer(200, {}); }, { budgetMs: 1000, concurrency: 1 });
  const answers = await Promise.all(Array.from({ length: 6 }, (_, i) => client.getJson(`https://x/${i}`)));
  assert.deepEqual(answers, [{}, {}, {}, null, null, null]);
  assert.equal(calls.length, 3);
  assert.equal(client.stats.skipped, 3);
  assert.deepEqual(logs, ['[NAVER] the budget of 1 s is used up; what is left counts as unknown']);
});

test('after many failures in a row a host is not asked again, and one answer resets the count', async () => {
  const down = setup(url => answer(url.includes('//codes/') ? 403 : 200, {}), { maxFailuresInARow: 4, concurrency: 1 });
  const ask = host => Promise.all(Array.from({ length: 9 }, () => down.client.getJson(`https://${host}/`)));
  assert.ok((await ask('codes')).every(value => value === null));
  assert.equal(down.calls.length, 4);
  assert.equal(down.client.stats.skipped, 5);
  // The other host is still asked: Korean bars do not need the search for US codes.
  assert.ok((await ask('charts')).every(value => value !== null));
  assert.deepEqual(down.logs, ['[NAVER] 4 requests to codes failed in a row; what is left counts as unknown']);
  const shaky = setup((url, n) => (n % 4 === 0 ? answer(200, {}) : answer(403)), { maxFailuresInARow: 4, concurrency: 1 });
  await Promise.all(Array.from({ length: 12 }, () => shaky.client.getJson('https://x/')));
  assert.equal(shaky.calls.length, 12);
  assert.deepEqual(shaky.logs, []);
});

test('the budget comes from NAVER_BUDGET_MS, with 150 seconds for a missing or invalid value', () => {
  assert.equal(naverBudgetMs({}), 150_000);
  for (const text of ['', ' ', 'abc', '-1']) assert.equal(naverBudgetMs({ NAVER_BUDGET_MS: text }), 150_000);
  assert.equal(naverBudgetMs({ NAVER_BUDGET_MS: '90000' }), 90_000);
  assert.equal(naverBudgetMs({ NAVER_BUDGET_MS: '0' }), 0);
  assert.equal(budgetSetting('PRICE_BUDGET_MS', 120_000, { NAVER_BUDGET_MS: '5' }), 120_000, 'another setting');
  assert.equal(budgetSetting('PRICE_BUDGET_MS', 120_000, { PRICE_BUDGET_MS: ' 45000 ' }), 45_000);
});

// --- Codes, figures and bars ----------------------------------------------------------------------

test('a Korean code needs no request, a US code is looked up once and kept', async () => {
  const cache = emptyCache();
  const { client, calls } = setup(() => answer(200, { items: [{ code: 'BRK B', reutersCode: 'BRKb', nationCode: 'USA' }] }));
  assert.equal(await stockCode(client, '005930.KS', cache), '005930');
  assert.equal(await stockCode(client, '247540.KQ', cache), '247540');
  assert.equal(calls.length, 0);
  assert.equal(await stockCode(client, 'BRK.B', cache), 'BRKb');
  assert.equal(calls[0].url, 'https://ac.stock.naver.com/ac?q=BRK%20B&target=stock');
  assert.equal(await stockCode(client, 'BRK.B', cache), 'BRKb');
  assert.equal(calls.length, 1);
  // A symbol that is not found is not stored, so it is asked again in the next run.
  assert.equal(await stockCode(client, 'ZZZZ', cache), null);
  assert.deepEqual(cache.codes, { 'BRK.B': 'BRKb' });
});

const krAnswer = (per, cap = '954억') => answer(200, { totalInfos: total({ marketValue: cap, per }) });
const stored = (age, per) => ({ fetchedAt: new Date(NOW - age).toISOString(), marketCap: 1e12, per });

test('stored figures are used for 20 hours, then asked for again', async () => {
  const cache = { ...emptyCache(), figures: { '005930.KS': stored(20 * HOUR - 1, 7) } };
  const { client, calls, pass } = setup(() => krAnswer('9.5배'));
  const young = await stockFigures(client, '005930.KS', '005930', cache);
  assert.equal(calls.length, 0);
  assert.equal(young.per, 7);
  assert.equal(young.fetchedAt, new Date(NOW - 20 * HOUR + 1).toISOString());
  pass(2);
  const renewed = await stockFigures(client, '005930.KS', '005930', cache);
  assert.equal(calls[0].url, 'https://m.stock.naver.com/api/stock/005930/integration');
  assert.equal(renewed.per, 9.5);
  assert.equal(renewed.fetchedAt, new Date(NOW + 2).toISOString());
  assert.equal(cache.figures['005930.KS'].per, 9.5);
});

test('when the request fails, stored figures stand in for 14 days with their own time, and then nothing does', async () => {
  for (const failing of [() => answer(500), () => answer(200, { code: 'StockConflict' }), () => answer(200, { totalInfos: [] })]) {
    const { client } = setup(failing);
    const cache = { ...emptyCache(), figures: { '005930.KS': stored(14 * DAY, 7), '000660.KS': stored(14 * DAY + 1, 4), '000270.KS': stored(-HOUR, 6) } };
    const old = await stockFigures(client, '005930.KS', '005930', cache);
    assert.equal(old.per, 7);
    assert.equal(old.fetchedAt, new Date(NOW - 14 * DAY).toISOString());
    assert.equal(old.pbr, null, 'a field that was not stored is unknown');
    assert.equal(await stockFigures(client, '000660.KS', '000660', cache), null, 'too old');
    assert.equal(await stockFigures(client, '000270.KS', '000270', cache), null, 'a time in the future is not trusted');
    assert.equal(await stockFigures(client, '035420.KS', '035420', cache), null, 'never stored');
  }
});

test('an answer without a market cap neither takes the place of stored figures nor is stored itself', async () => {
  const cache = { ...emptyCache(), figures: { '005930.KS': stored(21 * HOUR, 7) } };
  const { client, calls } = setup(() => krAnswer('N/A', 'N/A'));
  const kept = await stockFigures(client, '005930.KS', '005930', cache);
  assert.deepEqual([kept.per, kept.marketCap, kept.fetchedAt], [7, 1e12, new Date(NOW - 21 * HOUR).toISOString()]);
  const nothing = await stockFigures(client, '000660.KS', '000660', cache);
  assert.deepEqual([nothing.per, nothing.marketCap], [null, null]);
  assert.deepEqual(cache.figures, { '005930.KS': stored(21 * HOUR, 7) });
  // So the next run asks again, and does not take the bad answer for figures of today.
  await stockFigures(client, '005930.KS', '005930', cache);
  await stockFigures(client, '000660.KS', '000660', cache);
  assert.equal(calls.length, 4);
});

test('a failed request leaves the figures unknown and writes nothing into the cache', async () => {
  const cache = emptyCache();
  const { client } = setup(() => { throw new Error('offline'); });
  assert.equal(await stockFigures(client, 'AAPL', 'AAPL.O', cache), null);
  assert.equal(await stockFigures(client, 'NOPE', null, cache), null);
  assert.equal(await stockBars(client, 'AAPL', 'AAPL.O', cache, { startMs: NOW - DAY }), null);
  assert.equal(await stockBars(client, 'NOPE', null, cache, { startMs: NOW - DAY }), null);
  assert.deepEqual(await industryNames(client, cache), {});
  assert.deepEqual(cache, emptyCache());
});

test('US figures are asked for by their Naver code', async () => {
  const cache = emptyCache();
  const { client, calls } = setup(() => answer(200, { marketValueFullRaw: '5', stockItemTotalInfos: total({ per: '38.06배' }) }));
  assert.equal((await stockFigures(client, 'AAPL', 'AAPL.O', cache)).per, 38.06);
  assert.equal(calls[0].url, 'https://api.stock.naver.com/stock/AAPL.O/basic');
});

test('bars are asked for from the start day to a day ahead, every time', async () => {
  const { client, calls } = setup(() => answer(200, [{ localDate: '20261223', closePrice: 100, accumulatedTradingVolume: 5 }]));
  const startMs = Date.parse('2025-11-23T11:30:00Z');
  assert.deepEqual((await stockBars(client, '005930.KS', '005930', emptyCache(), { startMs })).c, [100]);
  await stockBars(client, '005930.KS', '005930', emptyCache(), { startMs });
  await stockBars(client, 'AAPL', 'AAPL.O', emptyCache(), { startMs });
  assert.deepEqual(calls.map(call => call.url), [
    'https://api.stock.naver.com/chart/domestic/item/005930/day?startDateTime=202511230000&endDateTime=202612240000',
    'https://api.stock.naver.com/chart/domestic/item/005930/day?startDateTime=202511230000&endDateTime=202612240000',
    'https://api.stock.naver.com/chart/foreign/item/AAPL.O/day?startDateTime=202511230000&endDateTime=202612240000',
  ]);
});

test('a stored code that Naver no longer knows is forgotten, but not when the request fails', async () => {
  const startMs = NOW - DAY;
  const cache = { ...emptyCache(), codes: { WMT: 'WMT', AAPL: 'AAPL.O' } };
  assert.equal(await stockBars(setup(() => answer(500)).client, 'AAPL', 'AAPL.O', cache, { startMs }), null);
  assert.equal(await stockBars(setup(() => answer(200, [])).client, 'WMT', 'WMT', cache, { startMs }), null);
  assert.deepEqual(cache.codes, { AAPL: 'AAPL.O' });
  // The next run looks it up again.
  const { client } = setup(() => answer(200, { items: [{ code: 'WMT', reutersCode: 'WMT.O', nationCode: 'USA' }] }));
  assert.equal(await stockCode(client, 'WMT', cache), 'WMT.O');
});

test('industry names are asked for again after 20 hours, and old ones stand in for a failed request', async () => {
  const cache = { ...emptyCache(), industries: { fetchedAt: new Date(NOW - 40 * DAY).toISOString(), names: { 278: '반도체와반도체장비' } } };
  const down = setup(() => answer(503));
  assert.deepEqual(await industryNames(down.client, cache), { 278: '반도체와 반도체장비' });
  assert.deepEqual(cache.industries.names, { 278: '반도체와반도체장비' }, 'the cache holds what Naver sent');
  const up = setup(() => answer(200, { groups: [{ no: 261, name: '제약' }, { no: 284, name: '우주항공과국방' }] }));
  assert.deepEqual(await industryNames(up.client, cache), { 261: '제약', 284: '우주항공과 국방' });
  assert.deepEqual(await industryNames(up.client, cache), { 261: '제약', 284: '우주항공과 국방' });
  assert.equal(up.calls.length, 1);
});

test('the cache file is written whole, read back, and rid of figures that are too old to be used', () => withTempDir(async dir => {
  const file = path.join(dir, 'data', 'cache', 'fundamentals.json');
  const cache = { figures: { A: stored(HOUR, 7), B: stored(15 * DAY, 8) }, codes: { AAPL: 'AAPL.O' }, industries: { fetchedAt: new Date(NOW).toISOString(), names: { 261: '제약' } } };
  await writeFundamentals(cache, { file, now: NOW });
  assert.deepEqual(await readdir(path.dirname(file)), ['fundamentals.json']);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).version, 1);
  assert.deepEqual(await readFundamentals(file), { ...cache, figures: { A: cache.figures.A } });
}));

test('a missing, broken or differently versioned cache file starts empty', () => withTempDir(async dir => {
  const file = path.join(dir, 'fundamentals.json');
  assert.deepEqual(await readFundamentals(file), emptyCache());
  for (const text of ['not json {', '[]', 'null', JSON.stringify({ version: 2, figures: { A: 1 }, codes: { A: 'A' } }), JSON.stringify({ version: 1, figures: [], codes: null, industries: 5 })]) {
    await writeFile(file, text);
    assert.deepEqual(await readFundamentals(file), emptyCache(), text);
  }
}));
