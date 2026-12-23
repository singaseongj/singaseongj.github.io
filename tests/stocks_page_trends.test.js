// Tests for the trend figures of stocks.html: the small line under each index of 주요 지수
// (data/market-indexes.json) and 업종 흐름, the block under that table (data/market-trends.json).
// Two other parts of the page read these files: the notes of the pick lists give the date of the
// returns, and the FX ticker shows the index values. They are here with both orders of arrival.
//
// The page's main inline script is evaluated in a node:vm context with a small stand-in for
// document and fetch. No browser and no network, and nothing depends on the clock or the time zone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const template = readFileSync(new URL('../src/template.html', import.meta.url), 'utf8');
const mainScript = template.match(/<script>\s*(const translations[\s\S]*?)<\/script>/)[1];

// The few parts of a DOM element that the page's loaders use. `writes` counts how often its HTML was set.
class FakeElement {
  constructor(id) {
    Object.assign(this, { id, hidden: true, own: '', children: [], html: '', writes: 0 });
  }
  get textContent() {
    return this.own + this.children.map(child => (typeof child === 'string' ? child : child.textContent)).join('');
  }
  set textContent(value) {
    this.own = String(value);
    this.children = [];
  }
  get innerHTML() {
    return this.html;
  }
  set innerHTML(value) {
    this.html = value;
    this.writes += 1;
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes) {
    this.own = '';
    this.children = nodes;
  }
}

// respond(url) gives the body of a data file, or throws or returns null for a failed request.
function loadPage(respond = () => null) {
  const elements = new Map();
  const getElementById = id => {
    if (!elements.has(id)) elements.set(id, new FakeElement(id));
    return elements.get(id);
  };
  const requests = [];
  const fetch = async url => {
    requests.push(url);
    const body = respond(url);
    return { ok: body !== null, status: body === null ? 404 : 200, json: async () => JSON.parse(body) };
  };
  const quiet = { ...console, warn() {}, error() {} };
  const context = vm.createContext({ URL, console: quiet, fetch, document: { addEventListener() {}, getElementById, createElement: () => new FakeElement() } });
  vm.runInContext(mainScript, context);
  const run = (code, values = {}) => {
    context.args = values;
    return vm.runInContext(code, context);
  };
  return { run, element: getElementById, requests };
}

const textOf = html => html.replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

// ---------------------------------------------------------------------------
// 주요 지수
// ---------------------------------------------------------------------------

const KOSPI = { key: 'KOSPI', label: 'KOSPI', price: 5223.44, changePct: 0.97, unit: 'pt', stale: false };

test('an index with trend figures gets a small line: its 20-day change and its distance from the 52-week high', () => {
  const { run } = loadPage();
  const html = run('buildMarketIndexRow(args.item)', { item: { ...KOSPI, ret20: 10.94, fromHigh: -42.69 } });
  const rows = html.match(/<tr[\s\S]*?<\/tr>/g);
  assert.equal(rows.length, 2);
  // The index name is the header of both rows.
  assert.match(rows[0], /^<tr class="has-trend"><th scope="row" rowspan="2">KOSPI<\/th><td class="num">5,223\.44 <span class="index-unit">pt<\/span><\/td><td class="num"><span class="positive">\+0\.97%<\/span><\/td><\/tr>$/);
  assert.match(rows[1], /^<tr class="index-trend"><td colspan="2">/);
  assert.equal(textOf(rows[1]), '20일 +10.9% · 52주 최고가 대비 −42.7%');
});

test('an absent or unknown index figure is left out, and without both the row is the row of before', () => {
  const { run } = loadPage();
  const row = item => run('buildMarketIndexRow(args.item)', { item });
  const line = item => textOf(row(item).match(/<tr class="index-trend">[\s\S]*?<\/tr>/)?.[0] ?? '');
  assert.equal(line({ ...KOSPI, ret20: -1.12 }), '20일 −1.1%');
  assert.equal(line({ ...KOSPI, ret20: null, fromHigh: 0 }), '52주 최고가 대비 0.0%');
  const before = '<tr><th scope="row">KOSPI</th><td class="num">5,223.44 <span class="index-unit">pt</span></td><td class="num"><span class="positive">+0.97%</span></td></tr>';
  for (const fields of [{}, { ret20: null, fromHigh: null, high52: null, high52Date: null }, { ret20: '10.9', fromHigh: NaN }]) {
    assert.equal(row({ ...KOSPI, ...fields }), before);
  }
});

// ---------------------------------------------------------------------------
// 업종 흐름
// ---------------------------------------------------------------------------

const sectorList = (...pairs) => pairs.map(([name, ret20]) => ({ name, members: 5, ret20, ret60: 1 }));
const KOSPI_SECTORS = sectorList(['중공업', 27.6], ['복합기업', 24], ['건설', 22.7], ['금융', 8.6], ['커뮤니케이션서비스', 1.1], ['생활소비재', 0.6], ['헬스케어', -0.2]);
const trendsFile = markets => ({ lastUpdated: '2026-12-23T20:05:12+09:00', markets });
const market = (sectors, fields = {}) => ({ session: '2026-12-23', members: 199, measured: 198, up20: 132, medianRet20: 4.2, sectors, leaders: [], ...fields });

test('each market with data has one line: its session date, its 3 strongest and its 3 weakest sectors', () => {
  const { run } = loadPage();
  const line = (name, entry) => textOf(run('buildSectorLineHtml(args.name, args.entry)', { name, entry }));
  assert.equal(line('KOSPI', market(KOSPI_SECTORS)), 'KOSPI (12월 23일) 상위 중공업 +27.6%, 복합기업 +24.0%, 건설 +22.7% 하위 헬스케어 −0.2%, 생활소비재 +0.6%, 커뮤니케이션서비스 +1.1%');
  // The order comes from the figures, whatever the order of the file.
  assert.equal(line('KOSPI', market([...KOSPI_SECTORS].reverse())), line('KOSPI', market(KOSPI_SECTORS)));
  // Few sectors: none is listed twice.
  assert.equal(line('KOSPI', market(KOSPI_SECTORS.slice(0, 4))), 'KOSPI (12월 23일) 상위 중공업 +27.6%, 복합기업 +24.0%, 건설 +22.7% 하위 금융 +8.6%');
  assert.equal(line('KOSPI', market(KOSPI_SECTORS.slice(0, 2))), 'KOSPI (12월 23일) 상위 중공업 +27.6%, 복합기업 +24.0%');
});

test('US sector names are shown in Korean, and a name the page does not know stays as it is', () => {
  const { run } = loadPage();
  const entry = market(sectorList(['Communication Services', 8.9], ['Information Technology', 3.3], ['Space Mining', 3.2], ['Consumer Staples', -2.7]), { session: '2026-12-22' });
  assert.equal(textOf(run('buildSectorLineHtml(args.name, args.entry)', { name: 'S&P 500', entry })),
    'S&P 500 (12월 22일) 상위 커뮤니케이션 +8.9%, 정보기술 +3.3%, Space Mining +3.2% 하위 필수소비재 −2.7%');
});

test('a market that the last update could not measure says that its figures are earlier ones', () => {
  const { run } = loadPage();
  const line = fields => textOf(run('buildSectorLineHtml(args.name, args.entry)', { name: 'KOSPI', entry: market(KOSPI_SECTORS.slice(0, 1), fields) }));
  assert.equal(line({ stale: true, session: '2026-12-22' }), 'KOSPI (12월 22일, 이전 값) 상위 중공업 +27.6%');
  assert.equal(line({ stale: true, session: null }), 'KOSPI (이전 값) 상위 중공업 +27.6%');
  assert.equal(line({ stale: false }), 'KOSPI (12월 23일) 상위 중공업 +27.6%');
  // A date that is not a session date is left out, never guessed.
  for (const session of [undefined, 20261223, '20261223', '12/23']) assert.equal(line({ session }), 'KOSPI 상위 중공업 +27.6%');
});

test('sectors without a name or a figure are left out, and text from the file is escaped', () => {
  const { run } = loadPage();
  const build = entry => run('buildSectorLineHtml(args.name, args.entry)', { name: 'KOSPI', entry });
  const html = build(market([...sectorList(['<img src=x onerror=alert(1)>', 5], ['', 9], ['값 없음', null], ['글자', '7']), null, 'x', { ret20: 3 }]));
  assert.equal(textOf(html), 'KOSPI (12월 23일) 상위 <img src=x onerror=alert(1)> +5.0%');
  assert.doesNotMatch(html, /<img/);
  for (const entry of [null, undefined, 'x', [], {}, market([]), market('x'), market(sectorList(['금융', null]))]) assert.equal(build(entry), '', JSON.stringify(entry));
});

test('업종 흐름 is hidden until a valid file is loaded, lists the markets in page order, and is hidden again without data', async () => {
  // In the markup it is hidden, below the index table, with its Korean title.
  assert.match(template, /<\/table>[\s\S]*?<div id="sectorTrends" class="sector-trends" hidden>\s*<h3 id="sectorTrendsTitle" data-i18n="sectorTrends">업종 흐름 \(최근 20일\)<\/h3>[\s\S]*?<div id="marketUpdated"/);

  const file = trendsFile({
    'NASDAQ 100': market(sectorList(['Energy', 1])),
    KOSPI: market(KOSPI_SECTORS),
    KOSDAQ: market([]),
    NIKKEI: market(sectorList(['A', 1])),
  });
  const page = loadPage(url => (url.startsWith('data/market-trends.json?') ? JSON.stringify(file) : null));
  await page.run('loadSectorTrends()');
  assert.deepEqual(page.requests.map(url => url.split('?')[0]), ['data/market-trends.json']);
  assert.equal(page.element('sectorTrends').hidden, false);
  const items = page.element('sectorTrendsList').innerHTML.match(/<li>[\s\S]*?<\/li>/g).map(textOf);
  assert.deepEqual(items.map(text => text.split(' (')[0]), ['KOSPI', 'NASDAQ 100'], 'only markets with sectors, in page order');

  const bad = [
    null, // no file
    '{ not json',
    'null',
    '[]',
    JSON.stringify({ lastUpdated: 'x' }),
    JSON.stringify(trendsFile([])),
    JSON.stringify(trendsFile({ KOSPI: { sectors: 'x' } })),
  ];
  for (const body of bad) {
    const other = loadPage(() => body);
    other.element('sectorTrends').hidden = false;
    await other.run('loadSectorTrends()');
    assert.equal(other.element('sectorTrends').hidden, true, String(body));
    assert.equal(other.element('sectorTrendsList').innerHTML, '', String(body));
  }
});

// ---------------------------------------------------------------------------
// The date of the returns in the notes of the pick lists
// ---------------------------------------------------------------------------

const STAMP = '2026-12-23T21:01:05+09:00';
const NOW = Date.parse('2026-12-23T12:30:00Z');
const usPick = (name, priceAsOf = '2026-12-21T14:30:00.000Z') => ({ name, ticker: name, score: 95, currentPrice: 100, priceAsOf, price1yAgo: 90 });
const RECS = { scoreVersion: 2, lastUpdated: STAMP, 'S&P 500': { safe: [usPick('A'), usPick('B')], aggressive: [usPick('C'), usPick('D', '2026-12-23T12:00:00.000Z')] } };
const TRENDS = { lastUpdated: STAMP, markets: { 'S&P 500': market(sectorList(['Energy', 1]), { session: '2026-12-22' }) } };
const filesOf = files => url => {
  const body = files[url.split('?')[0]];
  return body === undefined ? null : JSON.stringify(body);
};
const dayNotes = page => [...page.element('recommendations').innerHTML.matchAll(/<p class="bucket-note price-day">([\s\S]*?)<\/p>/g)].map(match => textOf(match[1]));

test('the note of a list gives the date of the returns whichever file arrives first', async () => {
  const both = ['최근가격 기준일: 2026. 12. 21. · 등락률 기준일: 2026. 12. 22.'];
  for (const order of [['fetchRecs()', 'loadSectorTrends()'], ['loadSectorTrends()', 'fetchRecs()']]) {
    const page = loadPage(filesOf({ 'recommendations.json': RECS, 'data/market-trends.json': TRENDS }));
    page.run('Date.now = (value => () => value)(args.now)', { now: NOW });
    await page.run(order[0]);
    // The lists never wait for the other file.
    if (order[0] === 'fetchRecs()') assert.deepEqual(dayNotes(page), ['최근가격 기준일: 2026. 12. 21.']);
    await page.run(order[1]);
    assert.deepEqual(dayNotes(page), both, order.join(', '));
  }
});

test('the lists are written again only when the trends file changes one of their notes', async () => {
  for (const [trends, writes] of [[TRENDS, 2], [{ ...TRENDS, lastUpdated: '2026-12-23T15:01:05+09:00' }, 1], [undefined, 1]]) {
    const page = loadPage(filesOf({ 'recommendations.json': RECS, 'data/market-trends.json': trends }));
    page.run('Date.now = (value => () => value)(args.now)', { now: NOW });
    await page.run('fetchRecs()');
    await page.run('loadSectorTrends()');
    assert.equal(page.element('recommendations').writes, writes);
    assert.equal(dayNotes(page).length, 1);
  }
  // Nothing on screen, nothing to write.
  const page = loadPage(filesOf({ 'data/market-trends.json': TRENDS }));
  await page.run('loadSectorTrends()');
  assert.equal(page.element('recommendations').writes, 0);
});

test('after a failed load the lists are gone, and a later load shows the same lists again', async () => {
  const files = { 'recommendations.json': RECS };
  const page = loadPage(url => filesOf(files)(url));
  await page.run('fetchRecs()');
  const html = page.element('recommendations').innerHTML;
  assert.match(html, /S&amp;P 500 안전주/);
  delete files['recommendations.json'];
  await page.run('fetchRecs()');
  assert.equal(page.element('recommendations').innerHTML, '');
  files['recommendations.json'] = RECS;
  await page.run('fetchRecs()');
  assert.equal(page.element('recommendations').innerHTML, html);
});

// ---------------------------------------------------------------------------
// The FX ticker
// ---------------------------------------------------------------------------

const FX = {
  lastUpdated: '2026-12-23T13:50:42+09:00',
  items: [
    { label: '1 USD', from: 'USD', krw: 1338.88 },
    { label: 'S&P 500 (USD index)', from: 'SP500', krw: 7349.16 },
    { label: 'KOSPI (KR index)', from: 'kospi', krw: 5201.3 },
    { label: '1 GBP', from: 'GBP', krw: null },
  ],
};
const INDEXES = { lastUpdated: STAMP, items: [{ ...KOSPI, price: 5223.44 }, { key: 'S&P 500', label: 'S&P 500', price: 7318.07, stale: true }] };
const TIME = ' • 업데이트 2026-12-23 13:50:42 KST';
const ticker = page => page.element('fx-line').textContent;

test('the ticker shows the values of the index table, never the ones of the FX file, whichever file arrives first', async () => {
  const files = { 'stocks/fx_rates/fx_rates.json': FX, 'data/market-indexes.json': INDEXES };
  const full = `1 USD = 1,339원 • S&P 500 (USD index) = 7,318pt (이전 값) • KOSPI (KR index) = 5,223pt • 1 GBP = —${TIME}`;
  const page = loadPage(filesOf(files));
  await page.run('loadFxTicker()');
  assert.equal(ticker(page), `1 USD = 1,339원 • 1 GBP = —${TIME}`, 'without the table the indexes are left out');
  await page.run('loadMarketIndexes()');
  assert.equal(ticker(page), full);
  const other = loadPage(filesOf(files));
  await other.run('loadMarketIndexes()');
  assert.equal(ticker(other), '', 'the ticker waits for its own file');
  await other.run('loadFxTicker()');
  assert.equal(ticker(other), full);
  for (const value of ['7,349', '5,201']) assert.ok(!ticker(page).includes(value));
});

test('an index that the table does not have, or has without a value, is left out of the ticker', async () => {
  for (const items of [[], [{ ...KOSPI, price: null }], [{ key: 'KOSDAQ', price: 740 }, null, 'x']]) {
    const page = loadPage(filesOf({ 'stocks/fx_rates/fx_rates.json': FX, 'data/market-indexes.json': { items } }));
    await page.run('loadMarketIndexes()');
    await page.run('loadFxTicker()');
    assert.equal(ticker(page), `1 USD = 1,339원 • 1 GBP = —${TIME}`, JSON.stringify(items));
  }
  // The table fails on a refresh: its values leave the ticker too.
  const files = { 'stocks/fx_rates/fx_rates.json': FX, 'data/market-indexes.json': INDEXES };
  const page = loadPage(url => filesOf(files)(url));
  await page.run('loadMarketIndexes()');
  await page.run('loadFxTicker()');
  assert.match(ticker(page), /5,223pt/);
  delete files['data/market-indexes.json'];
  await page.run('loadMarketIndexes()');
  assert.equal(ticker(page), `1 USD = 1,339원 • 1 GBP = —${TIME}`);
});

test('the ticker says so when its file fails or has nothing to show', async () => {
  const page = loadPage(filesOf({ 'data/market-indexes.json': INDEXES }));
  await page.run('loadFxTicker()');
  assert.equal(ticker(page), '환율 데이터를 불러오지 못했습니다.');
  await page.run('loadMarketIndexes()');
  assert.equal(ticker(page), '환율 데이터를 불러오지 못했습니다.');
  const empty = loadPage(filesOf({ 'stocks/fx_rates/fx_rates.json': { items: FX.items.slice(1, 3) } }));
  await empty.run('loadFxTicker()');
  assert.equal(ticker(empty), '환율 데이터가 없습니다.');
});
