// Unit tests for the page build (src/build.js) and keyword snapshot (src/keywordCloud.js).
// Run with: node --test tests/build.test.js
// These tests never write stocks.html or the repository's keyword.json. The build
// runs only inside temporary copies of the project (see withSandbox), and a test
// checks that importing the build modules writes nothing.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, copyFile, mkdtemp, mkdir, readFile, rm, writeFile, access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { formatBuildDate, renderTemplate } from '../src/build.js';
import { buildKeywordSnapshot, writeKeywordSnapshot } from '../src/keywordCloud.js';

const TEMPLATE = fileURLToPath(new URL('../src/template.html', import.meta.url));
const DATE = '2026년 12월 10일';

test('renderTemplate replaces every {{CURRENT_DATE}} with the date', () => {
  const out = renderTemplate('<p>{{CURRENT_DATE}}</p><p>{{CURRENT_DATE}}</p>', { date: DATE });
  assert.equal(out, `<p>${DATE}</p><p>${DATE}</p>`);
});

test('renderTemplate inserts the date literally, without "$" pattern expansion', () => {
  assert.equal(renderTemplate('{{CURRENT_DATE}}', { date: '$& $1' }), '$& $1');
});

test('renderTemplate throws for an unknown placeholder and names it', () => {
  assert.throws(
    () => renderTemplate('{{CURRENT_DATE}} {{UNKNOWN_THING}}', { date: DATE }),
    /\{\{UNKNOWN_THING\}\}/
  );
});

test('renderTemplate throws for an unclosed "{{"', () => {
  assert.throws(() => renderTemplate('{{CURRENT_DATE}} {{ broken', { date: DATE }), /unclosed|unrendered/);
});

test('renderTemplate throws when {{CURRENT_DATE}} is missing', () => {
  assert.throws(() => renderTemplate('<p>no date here</p>', { date: DATE }), /missing the \{\{CURRENT_DATE\}\}/);
});

test('renderTemplate rejects an empty or non-string date', () => {
  assert.throws(() => renderTemplate('{{CURRENT_DATE}}', { date: '' }), TypeError);
  assert.throws(() => renderTemplate('{{CURRENT_DATE}}', {}), TypeError);
});

test('renderTemplate on the real src/template.html leaves no "{{" behind', async () => {
  const template = await readFile(TEMPLATE, 'utf8');
  const out = renderTemplate(template, { date: DATE });
  assert.equal(out.includes('{{'), false);
  assert.ok(out.includes(DATE), 'rendered page should contain the date');
});

test('formatBuildDate uses the Korean long date format in Seoul time', () => {
  // 2026-12-09 16:00 UTC is already 2026-12-10 01:00 in Seoul.
  assert.equal(formatBuildDate(new Date('2026-12-09T16:00:00Z')), '2026년 12월 10일');
});

test('buildKeywordSnapshot tolerates null tags and malformed entries', () => {
  assert.throws(() => buildKeywordSnapshot(null), /No Korean keywords/);
  const snapshot = buildKeywordSnapshot({
    keywords: [null, 'text', 42, { term: 'rates', term_ko: '금리' }],
    discovered_keywords: 'not-an-array',
  });
  assert.deepEqual(snapshot.keywords.map(entry => entry.term_ko), ['금리']);
});

test('buildKeywordSnapshot does not mutate its input', () => {
  const tags = {
    keywords: [{ term: 'semiconductor', term_ko: '반도체', score: 8, search: { ko: 'https://example.com/news' } }],
    translations: { rates: '금리' },
    discovered_keywords: [{ term: 'rates' }],
  };
  const before = JSON.stringify(tags);
  buildKeywordSnapshot(tags);
  assert.equal(JSON.stringify(tags), before);
});

test('buildKeywordSnapshot falls back to the default search URL for non-http links', () => {
  const snapshot = buildKeywordSnapshot({
    keywords: [{ term: 'energy', term_ko: '에너지', search: { ko: 'javascript:alert(1)' } }],
  });
  assert.match(snapshot.keywords[0].search.ko, /^https:\/\/www\.google\.com\/search\?/);
});

test('writeKeywordSnapshot writes keyword.json under the given root and leaves no temp file', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stocks-build-test-'));
  try {
    await mkdir(path.join(root, 'data'), { recursive: true });
    await writeFile(path.join(root, 'data', 'tags.json'), JSON.stringify({
      generatedAt: '2026-12-10T00:00:00Z',
      keywords: [{ term: 'rates', term_ko: '금리' }],
    }));
    const snapshot = await writeKeywordSnapshot(root);
    const written = JSON.parse(await readFile(path.join(root, 'keyword.json'), 'utf8'));
    assert.deepEqual(written, snapshot);
    assert.equal(written.generatedAt, '2026-12-10T00:00:00Z');
    await assert.rejects(access(path.join(root, 'keyword.json.tmp')), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('writeKeywordSnapshot reports unreadable tags.json with a clear message', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stocks-build-test-'));
  try {
    await mkdir(path.join(root, 'data'), { recursive: true });
    await writeFile(path.join(root, 'data', 'tags.json'), '{ not json');
    await assert.rejects(writeKeywordSnapshot(root), /Cannot read .*tags\.json/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Build exit codes and input contracts. src/build.js runs only in temporary copies.
// ---------------------------------------------------------------------------

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const REPO_STOCKS_HTML = path.join(REPO_ROOT, 'stocks.html');
const REPO_KEYWORD_JSON = path.join(REPO_ROOT, 'keyword.json');
const CHILD_TIMEOUT_MS = 120_000;

const STUB_TEMPLATE = '<!doctype html><html><body><p>{{CURRENT_DATE}}</p></body></html>\n';
const TAGS_FIXTURE = JSON.stringify({
  generatedAt: '2026-12-10T00:00:00Z',
  keywords: [{ term: 'rates', term_ko: '금리', score: 5 }],
});
const KEYWORD_FIXTURE = JSON.stringify({
  generatedAt: '2026-12-10T00:00:00Z',
  language: 'ko',
  source: 'data/tags.json',
  keywords: [{ term: 'rates', term_ko: '금리', weight: 5, search: { ko: 'https://example.com/news' } }],
});
const RECOMMENDATIONS_FIXTURE = {
  lastUpdated: '2026-12-10T05:01:09+09:00',
  KOSPI: {
    safe: [{ name: 'Alpha', ticker: 'A1', sector: 'Finance', score: 80 }, { name: 'Beta', ticker: 'B2' }, { name: 'Gamma', ticker: 'C3' }],
    aggressive: [{ name: 'Delta', ticker: 'D4' }, { name: 'Epsilon', ticker: 'E5' }, { name: 'Zeta', ticker: 'F6' }],
  },
};

// A market-indexes.json that satisfies the contract: four items in contract order.
function marketIndexesFixture() {
  const items = [
    ['KOSPI', '^KS11'],
    ['KOSDAQ', '^KQ11'],
    ['S&P 500', '^GSPC'],
    ['NASDAQ 100', '^NDX'],
  ].map(([key, symbol]) => ({
    key, label: key, symbol, price: null, prevClose: null, change: null, changePct: null,
    unit: 'pt', asOf: null, stale: false, source: 'none',
  }));
  Object.assign(items[0], {
    price: 2500, prevClose: 2490, change: 10, changePct: 0.4, asOf: '2026-12-10T15:30:00+09:00', source: 'yahoo',
  });
  return { lastUpdated: '2026-12-10T12:04:40+09:00', items };
}

// The fields that an index item may also have, as fetchMarketIndexes.js writes them from daily closes.
const INDEX_TREND_FIELDS = { ret20: 11.2, ret60: -24.19, high52: 9114.55, high52Date: '2026-06-22', fromHigh: -42.69 };

// A market-trends.json that satisfies the contract: two markets, the second one kept from an earlier run.
function marketTrendsFixture() {
  const market = (session, sectors) => ({
    session, members: 199, measured: 198, up20: 132, medianRet20: 4.2,
    sectors: sectors.map(([name, ret20]) => ({ name, members: 12, ret20, ret60: -3.1 })),
    leaders: [{ name: '삼성전자', ticker: '005930.KS', sector: '정보기술', score: 92, trend: 88, ret5: 1.2, ret20: 5.6, ret60: null, fromHigh: -50, per: 5.7, flags: [] }],
  });
  return {
    lastUpdated: '2026-12-23T20:05:12+09:00',
    markets: {
      KOSPI: market('2026-12-23', [['중공업', 18.2], ['금융', 4], ['화학', -2.5]]),
      'S&P 500': { ...market('2026-12-21', [['Energy', 3.2]]), stale: true },
    },
  };
}

// A market-rates.json that satisfies the contract: the US values are known, and of the Korean ones only two.
function marketRatesFixture() {
  const daily = (value, change, source) => ({ value, change, date: '2026-12-23', prevDate: '2026-12-22', source });
  return {
    lastUpdated: '2026-12-24T17:05:12+09:00',
    rates: {
      krBase: { value: 3.25, date: '2026-12-22', since: '2026-10-16', before: 3, source: 'ecos' },
      kr3y: null, kr10y: null, usdkrw: null,
      chipExports: { month: '2026-11', value: 765.8, yearAgo: 206.7, changePct: 270.49, source: 'ecos' },
      usTarget: { low: 4, high: 4.25, date: '2026-12-22', since: '2026-10-29', before: { low: 4.25, high: 4.5 }, source: 'nyfed' },
      us2y: daily(4.86, 0.01, 'treasury'), us10y: daily(5.03, null, 'treasury'),
    },
  };
}

// A company-facts.json that satisfies the contract: a Korean stock with everything, one whose designations could not
// be read, and a US stock.
function companyFactsFixture() {
  const results = (fields) => ({
    start: '2026-07-01', end: '2026-09-30', months: 3, currency: 'KRW', revenue: null, revenueYearAgo: null, operatingIncome: -3.2e9, operatingIncomeYearAgo: -5.1e9,
    netIncome: -2.9e9, netIncomeYearAgo: null, debtRatio: 62.4, filed: '2026-11-13', url: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261113000123', ...fields,
  });
  return {
    lastUpdated: '2026-12-24T17:05:12+09:00',
    marksDate: '2026-12-24',
    companies: {
      '140410.KQ': { marks: ['투자주의환기종목'], results: results(), filings: [{ date: '2026-12-22', title: '유상증자결정', url: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261222000456' }] },
      '028050.KS': { marks: null, results: null, filings: [] },
      NVDA: { marks: null, results: results({ currency: 'USD', debtRatio: null, url: 'https://www.sec.gov/Archives/edgar/data/1045810/x.htm' }), filings: null },
    },
  };
}

// Populate a temporary project with the build inputs, run fn(root), then remove it.
// The copy holds src/ (with a stub template), tools/ and package.json (ESM needs "type": "module").
// `files` maps a path under the root to its contents.
async function withSandbox(files, fn) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stocks-build-sandbox-'));
  try {
    await cp(path.join(REPO_ROOT, 'src'), path.join(root, 'src'), { recursive: true });
    await cp(path.join(REPO_ROOT, 'tools'), path.join(root, 'tools'), { recursive: true });
    await copyFile(path.join(REPO_ROOT, 'package.json'), path.join(root, 'package.json'));
    await writeFile(path.join(root, 'src', 'template.html'), STUB_TEMPLATE);
    for (const [rel, contents] of Object.entries(files)) {
      const file = path.join(root, rel);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, contents);
    }
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// Run `node src/build.js` inside the sandbox. OFFLINE is set or removed explicitly,
// so an OFFLINE value inherited from the test runner cannot change the result.
function runBuild(root, { offline = false } = {}) {
  const env = { ...process.env };
  delete env.OFFLINE;
  if (offline) env.OFFLINE = '1';
  const result = spawnSync(process.execPath, [path.join('src', 'build.js')], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: CHILD_TIMEOUT_MS,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, error: result.error };
}

test('build exits 1 when data/tags.json is missing and OFFLINE is not set', async () => {
  await withSandbox({ 'keyword.json': KEYWORD_FIXTURE }, async root => {
    const run = runBuild(root);
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /data\/tags\.json is missing/);
    await assert.rejects(access(path.join(root, 'stocks.html')), { code: 'ENOENT' });
  });
});

test('build with OFFLINE=1 exits 0 when data/tags.json is missing and keyword.json is valid', async () => {
  await withSandbox({ 'keyword.json': KEYWORD_FIXTURE }, async root => {
    const run = runBuild(root, { offline: true });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /data\/tags\.json is missing; OFFLINE=1/);
    assert.match(run.stdout, /\[build\] keyword\.json: reused - 1 keywords/);
    const html = await readFile(path.join(root, 'stocks.html'), 'utf8');
    assert.match(html, /<p>\d{4}년 \d{1,2}월 \d{1,2}일<\/p>/);
    assert.equal(await readFile(path.join(root, 'keyword.json'), 'utf8'), KEYWORD_FIXTURE);
  });
});

// With OFFLINE=1 and no tags, a keyword.json that does not validate must fail the build.
const OFFLINE_KEYWORD_FAILURES = {
  'keyword.json is missing': {},
  'keyword.json is not valid JSON': { 'keyword.json': '{ not json' },
  'keyword.json has no keywords': { 'keyword.json': JSON.stringify({ language: 'ko', keywords: [] }) },
  'keyword.json has the wrong language': {
    'keyword.json': JSON.stringify({ language: 'en', keywords: [{ term_ko: '금리' }] }),
  },
};
for (const [label, files] of Object.entries(OFFLINE_KEYWORD_FAILURES)) {
  test(`build with OFFLINE=1 exits 1 when data/tags.json is missing and ${label}`, async () => {
    await withSandbox(files, async root => {
      const run = runBuild(root, { offline: true });
      assert.equal(run.status, 1, run.stderr);
      assert.match(run.stderr, /cannot be reused/);
      assert.doesNotMatch(run.stdout, /keyword\.json: reused/);
      await assert.rejects(access(path.join(root, 'stocks.html')), { code: 'ENOENT' });
    });
  });
}

// Broken tags are fatal with or without OFFLINE=1, because OFFLINE only relaxes the missing-tags case.
const BROKEN_TAGS = {
  'is not valid JSON': '{ not json',
  'has no Korean keywords': JSON.stringify({ keywords: [{ term: 'rates' }] }),
};
for (const [label, tags] of Object.entries(BROKEN_TAGS)) {
  for (const offline of [false, true]) {
    test(`build exits 1 when data/tags.json ${label} (OFFLINE=${offline ? '1' : 'unset'})`, async () => {
      await withSandbox({ 'data/tags.json': tags, 'keyword.json': KEYWORD_FIXTURE }, async root => {
        const run = runBuild(root, { offline });
        assert.equal(run.status, 1, run.stderr);
        assert.match(run.stderr, /keyword\.json could not be generated from data\/tags\.json/);
        await assert.rejects(access(path.join(root, 'stocks.html')), { code: 'ENOENT' });
      });
    });
  }
}

test('build exits 0, regenerates keyword.json from data/tags.json, and reports valid sources', async () => {
  await withSandbox({
    'data/tags.json': TAGS_FIXTURE,
    'keyword.json': '{"stale": true}\n',
    'recommendations.json': JSON.stringify(RECOMMENDATIONS_FIXTURE),
    'data/market-indexes.json': JSON.stringify(marketIndexesFixture()),
  }, async root => {
    const run = runBuild(root);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /\[build\] keyword\.json: used - 1 keywords generated from data\/tags\.json/);
    assert.match(run.stdout, /\[build\] recommendations\.json: ok - 1 market\(s\), 6 item\(s\)/);
    assert.match(run.stdout, /\[build\] data\/market-indexes\.json: ok - 4 items/);
    const keyword = JSON.parse(await readFile(path.join(root, 'keyword.json'), 'utf8'));
    assert.equal(keyword.keywords[0].term_ko, '금리');
    assert.match(run.stdout, /Build complete/);
  });
});

test('build exits 0 and warns when recommendations.json or market-indexes.json breaks its contract', async () => {
  const indexes = marketIndexesFixture();
  indexes.items.reverse();
  await withSandbox({
    'data/tags.json': TAGS_FIXTURE,
    'recommendations.json': JSON.stringify({ KOSPI: { safe: [], aggressive: [] } }),
    'data/market-indexes.json': JSON.stringify(indexes),
  }, async root => {
    const run = runBuild(root);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /\[build\] warning: recommendations\.json: invalid - lastUpdated missing or not a string/);
    assert.match(run.stderr, /\[build\] warning: data\/market-indexes\.json: invalid - items\[0\]\.key must be "KOSPI"/);
    assert.match(run.stdout, /Build complete/);
  });
});

// The build log line of one data file, from a build whose only other input is data/tags.json.
// data is the file's contents (text, or a value written as JSON), or null for no file.
async function sourceLine(rel, data) {
  let result = '';
  const files = { 'data/tags.json': TAGS_FIXTURE };
  if (data !== null) files[rel] = typeof data === 'string' ? data : JSON.stringify(data);
  await withSandbox(files, async root => {
    const run = runBuild(root);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Build complete/);
    result = `${run.stdout}${run.stderr}`.split('\n').find(line => line.includes(`${rel}: `)) ?? '';
  });
  return result;
}

test('market-indexes.json may carry the 20-day, 60-day and 52-week-high fields, each with its type, and no other field', async () => {
  const withFields = (fields, count = 4) => {
    const indexes = marketIndexesFixture();
    indexes.items.slice(0, count).forEach(item => Object.assign(item, fields));
    return indexes;
  };
  const rel = 'data/market-indexes.json';
  assert.equal(await sourceLine(rel, withFields(INDEX_TREND_FIELDS)), '[build] data/market-indexes.json: ok - 4 items');
  // Unknown values are null, a file can hold them for some items only, and the older file has none of them.
  const unknown = Object.fromEntries(Object.keys(INDEX_TREND_FIELDS).map(field => [field, null]));
  assert.equal(await sourceLine(rel, withFields(unknown, 2)), '[build] data/market-indexes.json: ok - 4 items');
  const bad = await sourceLine(rel, withFields({ ret20: '11.2', high52Date: 'last June', fromHigh: '-3.5' }, 1));
  assert.ok(bad.startsWith('[build] warning: data/market-indexes.json: invalid - '), bad);
  assert.match(bad, /items\[0\]\.ret20 must be a finite number or null, got "11\.2"/);
  assert.match(bad, /items\[0\]\.high52Date must be a date string or null/);
  assert.match(bad, /items\[0\]\.fromHigh must be a finite number or null, got "-3\.5"/);
  assert.match(await sourceLine(rel, withFields({ ret120: 1 }, 1)), /items\[0\]\.ret120 is not a contract field/);
});

test('market-trends.json is optional: the build reports it when it is valid, and only warns when it is missing or breaks its contract', async () => {
  const rel = 'data/market-trends.json';
  assert.equal(await sourceLine(rel, marketTrendsFixture()), '[build] data/market-trends.json: ok - 2 market(s), 4 sector(s); stale: S&P 500');
  assert.equal(await sourceLine(rel, null), '[build] warning: data/market-trends.json: missing - file not found');
  const line = async (change) => {
    const trends = marketTrendsFixture();
    change(trends);
    return sourceLine(rel, trends);
  };
  const invalid = [
    ['{ not json', /invalid - not valid JSON/],
    [[], /invalid - expected a JSON object/],
    [{ lastUpdated: '2026-12-23T20:05:12+09:00', markets: {} }, /invalid - markets must be an object with at least one market/],
  ];
  for (const [data, expected] of invalid) assert.match(await sourceLine(rel, data), expected);
  assert.match(await line(trends => { delete trends.lastUpdated; }), /invalid - lastUpdated must parse as a date/);
  assert.match(await line(trends => { trends.markets.NIKKEI = {}; }), /invalid - markets\["NIKKEI"\] is not a market of the page/);
  assert.match(await line(trends => { trends.markets.KOSPI.session = '20261223'; }), /invalid - markets\["KOSPI"\]\.session must be a YYYY-MM-DD date/);
  assert.match(await line(trends => { trends.markets.KOSPI.sectors = {}; }), /invalid - markets\["KOSPI"\]\.sectors must be an array/);
  assert.match(await line(trends => { trends.markets.KOSPI.sectors[1].ret20 = '4.0'; }), /invalid - markets\["KOSPI"\]\.sectors\[1\]\.ret20 must be a finite number or null/);
  assert.match(await line(trends => { trends.markets.KOSPI.sectors[2].name = ' '; }), /invalid - markets\["KOSPI"\]\.sectors\[2\]\.name must be a non-empty string/);
  assert.match(await line(trends => { trends.markets.KOSPI.stale = 'yes'; }), /invalid - markets\["KOSPI"\]\.stale must be true or false/);
});

test('market-rates.json is optional: the build says what it knows, and only warns when it is missing or breaks its contract', async () => {
  const rel = 'data/market-rates.json';
  assert.equal(await sourceLine(rel, marketRatesFixture()), '[build] data/market-rates.json: ok - 5 of 8 values; not known: kr3y, kr10y, usdkrw');
  assert.equal(await sourceLine(rel, null), '[build] warning: data/market-rates.json: missing - file not found');
  const line = async (change) => {
    const file = marketRatesFixture();
    change(file.rates, file);
    return sourceLine(rel, file);
  };
  const shape = await line((rates, file) => { file.lastUpdated = 'today'; delete rates.kr3y; rates.kr10y = 3.66; });
  assert.match(shape, /^\[build\] warning: .*invalid - lastUpdated must parse as a date, got "today"; rates\.kr3y is missing; rates\.kr10y must be an object or null$/);
  const values = await line((rates) => { rates.krBase.value = '3.25'; rates.chipExports.month = '2026-13'; rates.usTarget.before = { low: 4.25 }; });
  assert.match(values, /rates\.krBase\.value must be a finite number, got "3\.25"; rates\.chipExports\.month must be a YYYY-MM month, got "2026-13"; rates\.usTarget\.before must be null or an object with low and high/);
  const fields = await line((rates) => { rates.us2y.date = '20261223'; delete rates.us10y.prevDate; rates.euribor = null; });
  assert.match(fields, /rates\.us2y\.date must be a YYYY-MM-DD date, got "20261223"; rates\.us10y\.prevDate is missing; rates\.euribor is not a contract key/);
  assert.match(await sourceLine(rel, { lastUpdated: '2026-12-24T17:05:12+09:00', rates: [] }), /invalid - rates must be an object/);
});

test('company-facts.json is optional: the build counts what it holds, and only warns when it is missing or breaks its contract', async () => {
  const rel = 'data/company-facts.json';
  assert.equal(await sourceLine(rel, companyFactsFixture()), '[build] data/company-facts.json: ok - 3 companies, 1 with an exchange warning (not known for 1), 2 with results, 1 with filings');
  assert.equal(await sourceLine(rel, null), '[build] warning: data/company-facts.json: missing - file not found');
  const line = async (change) => {
    const file = companyFactsFixture();
    change(file.companies, file);
    return sourceLine(rel, file);
  };
  assert.match(await line((companies, file) => { file.companies = {}; }), /^\[build\] warning: .*invalid - companies must be an object with at least one company$/);
  // A name that the page cannot explain, a warning without its day, and one for a US stock.
  assert.match(await line((companies) => { companies['140410.KQ'].marks = ['투자주의종목']; }), /companies\["140410\.KQ"\]\.marks has "투자주의종목", which is not a designation of the page/);
  assert.match(await line((companies, file) => { file.marksDate = null; }), /companies\["140410\.KQ"\]\.marks is known, but the file has no marksDate/);
  assert.match(await line((companies) => { companies.NVDA.marks = []; }), /companies\["NVDA"\]\.marks must be null for a US stock/);
  const results = await line((companies) => { Object.assign(companies['140410.KQ'].results, { months: 6, netIncome: '1', url: 'https://example.com/x' }); });
  assert.match(results, /\.results\.months must be 3 or 12, got 6; .*\.results\.netIncome must be a finite number or null, got "1"; .*\.results\.url must be a link to dart\.fss\.or\.kr or www\.sec\.gov/);
  const filings = await line((companies) => { companies['140410.KQ'].filings[0].title = ' '; companies['028050.KS'].filings = undefined; companies.NVDA.results = undefined; });
  assert.match(filings, /\.filings\[0\]\.title must be a non-empty string, got " "; companies\["028050\.KS"\]\.filings must be an array or null; companies\["NVDA"\]\.results must be an object or null/);
});

async function sha256OrNull(file) {
  try {
    return createHash('sha256').update(await readFile(file)).digest('hex');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

test('importing the build modules writes neither the repo stocks.html nor keyword.json', async () => {
  const before = [await sha256OrNull(REPO_STOCKS_HTML), await sha256OrNull(REPO_KEYWORD_JSON)];
  // A fresh process imports both modules and runs nothing else. An import with
  // side effects, or a main() that runs on import, would change one of the files.
  const imports = ['../src/build.js', '../src/keywordCloud.js']
    .map(rel => `await import(${JSON.stringify(new URL(rel, import.meta.url).href)});`)
    .join('\n');
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', imports], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: CHILD_TIMEOUT_MS,
  });
  assert.equal(result.status, 0, result.stderr);
  const after = [await sha256OrNull(REPO_STOCKS_HTML), await sha256OrNull(REPO_KEYWORD_JSON)];
  assert.deepEqual(after, before);
});
