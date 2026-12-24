// Offline tests for fetchMarketRates.js and src/data/marketRates.js. fetch is replaced, the clock and the environment
// are given, and every file goes to a temp directory. The answers of the sources are cut from real ones, see
// tests/fixtures/market_rates/README.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { entryFor, writeMarketRates } from '../fetchMarketRates.js';
import {
  LIMITS, RATES, dailyEntry, ecosUrl, monthlyEntry, parseEcos, parseNewYorkFed, parseTreasury, readRates, seriesUpTo, steppedEntry,
} from '../src/data/marketRates.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'fetchMarketRates.js');
const FIXTURES = path.join(ROOT, 'tests', 'fixtures', 'market_rates');
const fixture = name => readFileSync(path.join(FIXTURES, name), 'utf8');

const KEYS = ['krBase', 'kr3y', 'kr10y', 'usdkrw', 'chipExports', 'usTarget', 'us2y', 'us10y'];
const KOREAN = KEYS.slice(0, 5);
const KEY = 'K'.repeat(20);
// When the newest rows of the fixtures were the newest ones: Thursday, 16:28 in Seoul and 02:28 in New York.
const NOW = Date.parse('2026-12-24T07:28:00Z');
// Worked out by hand from the fixtures.
const EXPECTED = {
  krBase: { value: 3.25, date: '2026-12-22', since: '2026-11-26', before: 3, source: 'ecos' },
  kr3y: { value: 3.463, change: -0.012, date: '2026-12-23', prevDate: '2026-12-22', source: 'ecos' },
  kr10y: { value: 3.66, change: 0.009, date: '2026-12-23', prevDate: '2026-12-22', source: 'ecos' },
  usdkrw: { value: 1338.9, change: -0.4, date: '2026-12-23', prevDate: '2026-12-22', source: 'ecos' },
  chipExports: { month: '2026-11', value: 765.87, yearAgo: 206.7, changePct: 270.52, source: 'ecos' },
  usTarget: { low: 4, high: 4.25, date: '2026-12-22', since: '2026-12-10', before: { low: 3.75, high: 4 }, source: 'nyfed' },
  us2y: { value: 4.86, change: 0.01, date: '2026-12-23', prevDate: '2026-12-22', source: 'treasury' },
  us10y: { value: 5.03, change: 0.01, date: '2026-12-23', prevDate: '2026-12-22', source: 'treasury' },
};

const ecosKeyOf = url => KOREAN.find(key => url.endsWith(`/${RATES[key].item}`));
const treasuryYearOf = url => /\/daily-treasury-rates\.csv\/(\d{4})\/all\?/.exec(url)?.[1];

// The answer of the fixtures to an address: a text, or the HTTP status of a refusal.
function fromFixtures(url) {
  if (url.startsWith('https://ecos.bok.or.kr/')) return fixture(`${ecosKeyOf(url)}.ecos.json`);
  if (url.startsWith('https://markets.newyorkfed.org/')) return fixture('effr.nyfed.json');
  const year = treasuryYearOf(url);
  return ['2025', '2026'].includes(year) ? fixture(`${year}.treasury.csv`) : 404;
}

// The three services. `route` can answer an address in place of the fixtures with a text, a status or an Error.
function services(route = () => undefined) {
  const asked = [];
  const clients = new Set();
  const fetchImpl = async (url, { headers }) => {
    asked.push(url);
    clients.add(headers['User-Agent']);
    const answer = route(url) ?? fromFixtures(url);
    if (answer instanceof Error) throw answer;
    return typeof answer === 'number' ? new Response('refused', { status: answer }) : new Response(answer);
  };
  return { asked, clients, fetchImpl };
}

// What readRates gives at a time, with a key and without waiting between two tries.
const FAST = { timeoutMs: 5000, tries: 2, waitMs: 1 };
const read = (now, route, env = { ECOS_API_KEY: KEY }) =>
  readRates({ env, now: typeof now === 'string' ? Date.parse(now) : now, fetchImpl: services(route).fetchImpl, limits: FAST });

// The series of a Korean fixture up to a day, and its entry.
const ecosSeries = (key, today) => seriesUpTo(today, parseEcos(JSON.parse(fixture(`${key}.ecos.json`)), RATES[key]));
const ecosEntry = (key, today) => RATES[key].entryOf(ecosSeries(key, today));
const fedEntry = today => steppedEntry(seriesUpTo(today, parseNewYorkFed(JSON.parse(fixture('effr.nyfed.json')))));

async function tempFile(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'market-rates-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'market-rates.json');
}

// One run of the script on a file: what it wrote, and the lines it logged.
async function run(file, { now = NOW, route, env = { ECOS_API_KEY: KEY } } = {}) {
  const lines = [];
  const { asked, fetchImpl } = services(route);
  const payload = await writeMarketRates({ env: { ...env, MARKET_RATES_OUT: file }, now, fetchImpl, limits: FAST, log: line => lines.push(line) });
  return { payload, lines, asked };
}

test('the saved answers give the eight entries of the file', async t => {
  const file = await tempFile(t);
  const { payload, lines } = await run(file);
  assert.deepEqual(payload, { lastUpdated: '2026-12-24T16:28:00+09:00', rates: EXPECTED });
  assert.deepEqual(Object.keys(payload.rates), KEYS);
  for (const key of KEYS) assert.deepEqual(Object.keys(payload.rates[key]), RATES[key].fields, key);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), payload);
  assert.deepEqual(lines, [
    'Bank of Korea: krBase 3.25 (2026-12-22), kr3y 3.463 (2026-12-23), kr10y 3.66 (2026-12-23), usdkrw 1338.9 (2026-12-23), chipExports 765.87 (2026-11)',
    'US Treasury: us2y 4.86 (2026-12-23), us10y 5.03 (2026-12-23)',
    'New York Fed: usTarget 4 to 4.25 (2026-12-22)',
    `Wrote 8 of 8 values to ${file}`,
  ]);
});

test('the codes of the ECOS items belong to the names they stand for', () => {
  const names = { krBase: '한국은행 기준금리', kr3y: '국고채(3년)', kr10y: '국고채(10년)', usdkrw: '원/달러(종가 15:30)', chipExports: '반도체' };
  for (const [key, name] of Object.entries(names)) {
    const rows = JSON.parse(fixture(`${key}.ecos.json`)).StatisticSearch.row;
    assert.ok(rows.every(row => row.ITEM_NAME1 === name && row.STAT_CODE === RATES[key].table && row.ITEM_CODE1 === RATES[key].item), key);
  }
});

// ---------- The key of the Bank of Korea ----------

test('without a key the Bank of Korea is not asked and its values are null', async t => {
  for (const env of [{}, { ECOS_API_KEY: '' }, { ECOS_API_KEY: ' \n' }]) {
    const { payload, lines, asked } = await run(await tempFile(t), { env });
    assert.deepEqual(asked.map(url => new URL(url).host).sort(), ['home.treasury.gov', 'markets.newyorkfed.org']);
    assert.deepEqual(payload.rates, { ...EXPECTED, ...Object.fromEntries(KOREAN.map(key => [key, null])) });
    assert.equal(lines[0], 'Bank of Korea: krBase, kr3y, kr10y, usdkrw, chipExports not read (ECOS_API_KEY is not set)');
  }
});

test('the addresses: the trimmed key, the days up to today in Seoul and the item for ECOS, and the year in New York for the Treasury', async () => {
  const { asked, clients, fetchImpl } = services();
  // The last evening of the year in New York is the new year in Seoul.
  await readRates({ env: { ECOS_API_KEY: ` ${KEY}/?\n` }, now: Date.parse('2027-01-01T01:00:00Z'), fetchImpl, limits: FAST });
  const start = `https://ecos.bok.or.kr/api/StatisticSearch/${KEY}%2F%3F/json/kr/1`;
  assert.deepEqual(asked.filter(url => url.includes('ecos')), [
    `${start}/1000/722Y001/D/20240407/20270101/0101000`,
    `${start}/31/817Y002/D/20261202/20270101/010200000`,
    `${start}/31/817Y002/D/20261202/20270101/010210000`,
    `${start}/31/731Y003/D/20261202/20270101/0000003`,
    `${start}/18/403Y001/M/202508/202701/3091AA`,
  ]);
  assert.deepEqual(asked.filter(url => !url.includes('ecos')), [
    'https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv/2026/all'
      + '?type=daily_treasury_yield_curve&field_tdr_date_value=2026&page&_format=csv',
    'https://markets.newyorkfed.org/api/rates/unsecured/effr/last/750.json',
  ]);
  assert.deepEqual([...clients], ['Mozilla/5.0 (compatible; data-check)']);
});

test('ECOS is asked for a row for every day or month of an item and for no more, so that a limit cannot cost all five items', async () => {
  for (let day = Date.parse('2027-12-01'); day <= Date.parse('2028-03-31'); day += 86_400_000) {
    const today = new Date(day).toISOString().slice(0, 10);
    for (const key of KOREAN) {
      const [, rows, from, to] = /\/json\/kr\/1\/(\d+)\/\w+\/[DM]\/(\d+)\/(\d+)\//.exec(ecosUrl(KEY, RATES[key], today));
      const months = text => text.slice(0, 4) * 12 + Number(text.slice(4));
      const days = text => Date.parse(text.replace(/(....)(..)(..)/, '$1-$2-$3')) / 86_400_000;
      const count = to.length === 6 ? months(to) - months(from) + 1 : days(to) - days(from) + 1;
      assert.equal(Number(rows), count, `${key} on ${today}`);
    }
  }
  // ECOS refuses by the number in the address, however few rows there are.
  const limit = most => url => {
    const rows = /\/json\/kr\/1\/(\d+)\//.exec(url)?.[1];
    return rows > most ? JSON.stringify({ RESULT: { CODE: 'ERROR-301', MESSAGE: 'text' } }) : undefined;
  };
  const { rates, lines } = await read(NOW, limit(100));
  assert.deepEqual(rates, { ...EXPECTED, krBase: null });
  assert.match(lines[0], /, krBase not read \(ERROR-301\)$/);
});

test('no key and no address gets into a log line, an error or the file, whatever goes wrong', async t => {
  const withKey = text => JSON.stringify({ RESULT: { CODE: text, MESSAGE: `${KEY} is wrong` } });
  const failures = [
    url => new TypeError(`fetch failed for ${url}`),
    url => Object.assign(new Error(`timeout of ${url}`), { name: 'TimeoutError' }),
    () => 500,
    url => `<html>${url}</html>`,
    () => withKey('INFO-100'),
    () => withKey(KEY),
    () => withKey(`ERROR-500 ${KEY}`),
    () => withKey(`${KEY} ERROR-500`),
    () => JSON.stringify({ StatisticSearch: { list_total_count: KEY, row: [{ TIME: KEY, DATA_VALUE: KEY, STAT_CODE: KEY }] } }),
  ];
  for (const failure of failures) {
    const file = await tempFile(t);
    const { lines } = await run(file, { route: url => (url.includes('ecos') ? failure(url) : undefined) });
    const text = `${lines.join('\n')}${await readFile(file, 'utf8')}`;
    assert.ok(!text.includes(KEY) && !text.includes('https://'), text);
    assert.match(lines[0], /^Bank of Korea: krBase, kr3y, kr10y, usdkrw, chipExports not read \(.+\)$/);
  }
});

test('a refusal of ECOS is told by its code, and an edited answer that is cut, of another item or without a date is not used', () => {
  const parse = json => parseEcos(json, RATES.kr3y);
  assert.throws(() => parse(JSON.parse(fixture('refused.ecos.json'))), { message: 'ECOS_API_KEY was refused, INFO-100' });
  assert.throws(() => parse({ RESULT: { CODE: 'ERROR-301', MESSAGE: 'text' } }), { message: 'ERROR-301' });
  for (const json of [null, [], {}, { RESULT: null }, { StatisticSearch: { row: 'x' } }]) {
    assert.throws(() => parse(json), { message: 'the answer has no rows' });
  }
  assert.deepEqual(parse(JSON.parse(fixture('none.ecos.json'))), []);

  // The oldest rows come first, so the newest one is what a cut answer lacks.
  const cut = JSON.parse(fixture('kr3y.ecos.json'));
  cut.StatisticSearch.row.pop();
  assert.throws(() => parse(cut), { message: 'only 7 of 8 rows came' });
  assert.throws(() => parse(JSON.parse(fixture('kr10y.ecos.json'))), { message: 'the rows are of another item' });
  assert.throws(() => parseEcos(JSON.parse(fixture('kr3y.ecos.json')), { ...RATES.kr3y, table: '722Y001' }), { message: 'the rows are of another item' });
  const undated = JSON.parse(fixture('kr3y.ecos.json'));
  undated.StatisticSearch.row[2].TIME = '202609';
  assert.throws(() => seriesUpTo('2026-12-24', parse(undated)), { message: 'a row has no date' });
});

// ---------- Weekends, holidays and the new year ----------

test('on a weekend or a holiday the value keeps its day, and the change is to the trading day before it', async () => {
  // Friday 12-18 on the Sunday after it, and Monday 12-21 against that Friday.
  assert.deepEqual(ecosEntry('kr3y', '2026-12-20'), { value: 3.543, change: 0.033, date: '2026-12-18', prevDate: '2026-12-17' });
  assert.deepEqual(ecosEntry('usdkrw', '2026-12-21'), { value: 1332.4, change: -5.7, date: '2026-12-21', prevDate: '2026-12-18' });
  // The bond market was closed from 09-24 to 09-27 for Chuseok.
  assert.deepEqual(ecosEntry('kr3y', '2026-09-27'), { value: 4.006, change: -0.034, date: '2026-09-23', prevDate: '2026-09-22' });
  assert.deepEqual(ecosEntry('kr3y', '2026-09-28'), { value: 4.119, change: 0.113, date: '2026-09-28', prevDate: '2026-09-23' });
  // The won had no closing price on the last day of 2025.
  assert.deepEqual(ecosEntry('usdkrw', '2026-01-02'), { value: 1441.8, change: 2.8, date: '2026-01-02', prevDate: '2025-12-30' });
  const { rates } = await read('2026-12-21T23:00:00Z', url => (treasuryYearOf(url) ? 503 : undefined));
  assert.deepEqual(rates.usdkrw, { value: 1339.3, change: 6.9, date: '2026-12-22', prevDate: '2026-12-21', source: 'ecos' }); // 08:00 in Seoul
  assert.deepEqual(rates.usTarget, { ...EXPECTED.usTarget, date: '2026-12-21' });
});

// The Treasury at a time in the first days of 2026: the file of the year is `file`, a text or a status.
const newYear = (now, file) => read(now, url => (treasuryYearOf(url) === '2026' ? file : undefined), {});
const [HEADER, ...LINES] = fixture('2026.treasury.csv').trim().split('\n');
const until = last => [HEADER, ...LINES.slice(LINES.findIndex(line => line.startsWith(last)))].join('\n');

test('edited copies: in the first days of January the file of the year before gives the days that the new one lacks', async () => {
  const lastOfYear = [
    { value: 3.47, change: 0.02, date: '2025-12-31', prevDate: '2025-12-30', source: 'treasury' },
    { value: 4.18, change: 0.04, date: '2025-12-31', prevDate: '2025-12-30', source: 'treasury' },
  ];
  // The new file is not there yet, is empty, or has only its header.
  for (const file of [404, '', '\n', HEADER, `${HEADER}\r\n`]) {
    const { rates, lines } = await newYear('2026-01-01T15:00:00Z', file);
    assert.deepEqual([rates.us2y, rates.us10y], lastOfYear, JSON.stringify(file));
    assert.equal(lines[1], 'US Treasury: us2y 3.47 (2025-12-31), us10y 4.18 (2025-12-31)');
  }
  // Its first day is compared with the last one of the old file, and its second day with the first.
  const { rates: first } = await newYear('2026-01-02T23:00:00Z', until('01/02'));
  assert.deepEqual(first.us2y, { value: 3.47, change: 0, date: '2026-01-02', prevDate: '2025-12-31', source: 'treasury' });
  assert.deepEqual(first.us10y, { value: 4.19, change: 0.01, date: '2026-01-02', prevDate: '2025-12-31', source: 'treasury' });
  const { rates: second } = await newYear('2026-01-05T23:00:00Z', until('01/05'));
  assert.deepEqual(second.us10y, { value: 4.17, change: -0.02, date: '2026-01-05', prevDate: '2026-01-02', source: 'treasury' });
});

test('the old Treasury file is asked for from January 1 to 10 in New York only', async () => {
  const yearsAt = async now => {
    const { asked, fetchImpl } = services();
    await readRates({ env: {}, now: Date.parse(now), fetchImpl, limits: FAST });
    return asked.map(treasuryYearOf).filter(Boolean).sort();
  };
  assert.deepEqual(await yearsAt('2026-01-01T04:59:00Z'), ['2025']); // 23:59 on December 31
  assert.deepEqual(await yearsAt('2026-01-01T05:00:00Z'), ['2025', '2026']);
  assert.deepEqual(await yearsAt('2026-01-11T04:59:00Z'), ['2025', '2026']);
  assert.deepEqual(await yearsAt('2026-01-11T05:00:00Z'), ['2026']);
});

test('edited copies: when one of the two files fails in January, the stored values stay instead of an older or a half-known one', async t => {
  const file = await tempFile(t);
  const now = Date.parse('2026-01-05T23:00:00Z');
  const { payload: before } = await run(file, { now, env: {}, route: url => (treasuryYearOf(url) === '2026' ? until('01/05') : undefined) });
  assert.deepEqual(before.rates.us2y, { value: 3.46, change: -0.01, date: '2026-01-05', prevDate: '2026-01-02', source: 'treasury' });
  for (const failed of ['2025', '2026']) {
    const { payload, lines } = await run(file, { now, env: {}, route: url => (treasuryYearOf(url) === failed ? 503 : undefined) });
    assert.deepEqual(payload.rates.us2y, before.rates.us2y);
    assert.equal(lines[1], 'US Treasury: us2y, us10y not read (home.treasury.gov: HTTP 503)');
    assert.equal(lines[3], `Wrote 2 of 8 values to ${file}, kept from the last file: us2y, us10y`);
  }
  // The new file cannot be found any more: the last day of the old one does not replace what is stored.
  const { payload } = await run(file, { now, env: {}, route: url => (treasuryYearOf(url) === '2026' ? 404 : undefined) });
  assert.deepEqual(payload.rates.us2y, before.rates.us2y);
  // Outside January a missing file is a failure.
  assert.equal((await read(NOW, url => (treasuryYearOf(url) ? 404 : undefined))).rates.us2y, null);
});

// ---------- Days without a value ----------

const treasuryEntry = (text, key, today = '2026-12-24') =>
  dailyEntry(seriesUpTo(today, parseTreasury(text).map(day => ({ time: day.time, value: day[key] }))));

test('a holiday that the Treasury lists without any value is no trading day', () => {
  const text = fixture('2010.treasury.csv');
  assert.match(text, /^10\/11\/2010,+$/m);
  assert.deepEqual(treasuryEntry(text, 'us2y', '2010-10-12'), { value: 0.37, change: 0.02, date: '2010-10-12', prevDate: '2010-10-08' });
  assert.deepEqual(treasuryEntry(text, 'us10y', '2010-10-11'), { value: 2.41, change: 0, date: '2010-10-08', prevDate: '2010-10-07' });
});

test('edited copies: a day that lacks one value is passed over, and nothing is compared across it', () => {
  const blank = (text, day, column) => text.split('\n').map(line => {
    const cells = line.split(',');
    if (cells[0] === day) cells[column] = '';
    return cells.join(',');
  }).join('\n');
  const text = fixture('2026.treasury.csv');
  const newest = blank(text, '12/23/2026', 8);
  assert.deepEqual(treasuryEntry(newest, 'us2y'), { value: 4.85, change: -0.01, date: '2026-12-22', prevDate: '2026-12-21' });
  assert.deepEqual(treasuryEntry(newest, 'us10y'), { value: 5.03, change: 0.01, date: '2026-12-23', prevDate: '2026-12-22' });
  const before = blank(text, '12/22/2026', 8);
  assert.deepEqual(treasuryEntry(before, 'us2y'), { value: 4.86, change: null, date: '2026-12-23', prevDate: null });

  const ecos = JSON.parse(fixture('usdkrw.ecos.json'));
  for (const value of ['', null, undefined, '-', 'N/A', '1,339.3', 'NaN', '1339.3.1', true, [1339.3]]) {
    ecos.StatisticSearch.row.at(-2).DATA_VALUE = value;
    assert.deepEqual(dailyEntry(seriesUpTo('2026-12-24', parseEcos(ecos, RATES.usdkrw))),
      { value: 1338.9, change: null, date: '2026-12-23', prevDate: null }, JSON.stringify(value));
  }
});

test('edited copies: a single row from each source gives the values, and null for what needs a second row', async () => {
  const newestRow = url => {
    const answer = fromFixtures(url);
    if (treasuryYearOf(url)) return answer.split('\n').slice(0, 2).join('\n'); // the header and the first line
    const { refRates, StatisticSearch } = JSON.parse(answer);
    return JSON.stringify(refRates ? { refRates: refRates.slice(0, 1) }
      : { StatisticSearch: { list_total_count: 1, row: StatisticSearch.row.slice(-1) } });
  };
  const { rates } = await read(NOW, newestRow);
  const compared = { krBase: ['since', 'before'], usTarget: ['since', 'before'], chipExports: ['yearAgo', 'changePct'] };
  for (const key of KEYS) {
    const unknown = (compared[key] ?? ['change', 'prevDate']).map(field => [field, null]);
    assert.deepEqual(rates[key], { ...EXPECTED[key], ...Object.fromEntries(unknown) }, key);
  }
});

test('edited copies: a source without a row for the days asked for has no value, and the log says so', async () => {
  const { rates, lines } = await read(NOW, url => {
    if (url.endsWith('/3091AA')) return fixture('none.ecos.json');
    if (url.includes('newyorkfed')) return '{"refRates":[]}';
    return treasuryYearOf(url) ? HEADER : undefined;
  });
  assert.deepEqual(rates, { ...EXPECTED, chipExports: null, usTarget: null, us2y: null, us10y: null });
  assert.match(lines[0], /, chipExports not read \(no value\)$/);
  assert.deepEqual(lines.slice(1), ['US Treasury: us2y, us10y not read (no value)', 'New York Fed: usTarget not read (no value)']);
});

test('edited copies: the Treasury columns are found by their names, and a line that does not fit the header has no values', () => {
  const text = fixture('2026.treasury.csv');
  // Another column before the yields, as the "1.5 Month" of February 2025 was.
  const wider = text.split('\n').map((line, i) => (line ? line.replace(',', i === 0 ? ',"1 Wk",' : ',9.99,') : line)).join('\n');
  assert.deepEqual(treasuryEntry(wider, 'us2y'), treasuryEntry(text, 'us2y'));
  assert.deepEqual(treasuryEntry(wider, 'us10y'), treasuryEntry(text, 'us10y'));
  const shifted = text.replace('12/23/2026,', '12/23/2026,9.99,');
  assert.equal(treasuryEntry(shifted, 'us2y').date, '2026-12-22');
  const renamed = text.replace('"2 Yr"', '"2 Year"');
  assert.equal(treasuryEntry(renamed, 'us2y'), null);
  assert.deepEqual(treasuryEntry(renamed, 'us10y'), treasuryEntry(text, 'us10y'));
  assert.throws(() => parseTreasury('<!doctype html><html></html>'), { message: 'the file has no column Date' });
  assert.throws(() => treasuryEntry(text.replace('12/22/2026', '2026-12-22 '), 'us2y'), { message: 'a row has no date' });
});

test('a series is sorted, ends today, and holds no value for a day with two different ones', () => {
  const day = (time, value) => ({ time, value });
  assert.deepEqual(seriesUpTo('2026-12-24', [day('2026-12-25', 1), day('2026-12-24', 2), day('2026-12-22', 3)]), [day('2026-12-22', 3), day('2026-12-24', 2)]);
  assert.deepEqual(seriesUpTo('2026-12-24', [day('2026-12-23', 2), day('2026-12-23', 2)]), [day('2026-12-23', 2)]);
  assert.deepEqual(seriesUpTo('2026-12-24', [day('2026-12-23', 2), day('2026-12-23', 3), day('2026-12-23', 2)]), [day('2026-12-23', null)]);
  for (const time of [undefined, null, '', '2026', '2026-02-30', '2026-13-01', '2026-12-23T09:00', '20261223', 20261223, ['2026-12-23']]) {
    assert.throws(() => seriesUpTo('2026-12-24', [day('2026-12-23', 2), day(time, 1)]), { message: 'a row has no date' }, String(time));
  }
});

// ---------- Base rates ----------

test('a rate that changed today is the present one since today', () => {
  assert.deepEqual(ecosEntry('krBase', '2026-11-26'), { value: 3.25, date: '2026-11-26', since: '2026-11-26', before: 3 });
  assert.deepEqual(fedEntry('2026-12-10'), { low: 4, high: 4.25, date: '2026-12-10', since: '2026-12-10', before: { low: 3.75, high: 4 } });
  // A day earlier the rate before it still holds, since the change before that.
  assert.deepEqual(fedEntry('2026-12-09'), { low: 3.75, high: 4, date: '2026-12-09', since: '2026-09-17', before: { low: 3.5, high: 3.75 } });
});

test('the start of a rate is unknown when the series does not reach back to another one', () => {
  assert.deepEqual(ecosEntry('krBase', '2026-11-25'), { value: 3, date: '2026-11-25', since: null, before: null });
  assert.deepEqual(fedEntry('2026-09-16'), { low: 3.5, high: 3.75, date: '2026-09-16', since: null, before: null });
  const rates = values => values.map((value, i) => ({ time: `2026-12-0${i + 1}`, value }));
  assert.equal(steppedEntry([]), null);
  assert.equal(steppedEntry(rates([null, null])), null);
  // A day without a value right after the old rate could have been the first one of the new rate. Later it does not matter.
  assert.deepEqual(steppedEntry(rates([3, null, 3.25])), { value: 3.25, date: '2026-12-03', since: null, before: null });
  assert.deepEqual(steppedEntry(rates([3, 3.25, null, 3.25, null])), { value: 3.25, date: '2026-12-04', since: '2026-12-02', before: 3 });
  // A rate of 0 is a rate, and a rate that comes back counts from its last change.
  assert.deepEqual(steppedEntry(rates([0.25, 0, 0])), { value: 0, date: '2026-12-03', since: '2026-12-02', before: 0.25 });
  assert.deepEqual(steppedEntry(rates([3, 3.25, 3])), { value: 3, date: '2026-12-03', since: '2026-12-03', before: 3.25 });
});

// ---------- Months ----------

test('edited copies: the newest month that is out counts, and a month that is not over has no figure', () => {
  // Before the middle of December the month of November is not out yet.
  const early = JSON.parse(fixture('chipExports.ecos.json'));
  early.StatisticSearch.row.pop();
  early.StatisticSearch.list_total_count -= 1;
  const entry = json => monthlyEntry(seriesUpTo('2026-12-10', parseEcos(json, RATES.chipExports)));
  assert.deepEqual(entry(early), { month: '2026-10', value: 685.81, yearAgo: 188.28, changePct: 264.25 });
  // A row that is there without a value, with 0, or for the running month does not change that.
  for (const [TIME, DATA_VALUE] of [['202611', ''], ['202611', null], ['202611', '0'], ['202612', '800'], ['202701', '800']]) {
    const json = structuredClone(early);
    json.StatisticSearch.row.push({ ...json.StatisticSearch.row[0], TIME, DATA_VALUE });
    assert.deepEqual(entry(json), entry(early), `${TIME} ${DATA_VALUE}`);
  }
});

test('the change of a month is unknown without the same month a year before', () => {
  const months = [['2025-10', 188.28], ['2025-11', null], ['2026-11', 765.87]].map(([time, value]) => ({ time, value }));
  assert.deepEqual(monthlyEntry(months), { month: '2026-11', value: 765.87, yearAgo: null, changePct: null });
  assert.deepEqual(monthlyEntry(months.slice(2)), { month: '2026-11', value: 765.87, yearAgo: null, changePct: null });
  assert.deepEqual(monthlyEntry([{ time: '2025-01', value: 200 }, { time: '2026-01', value: 150 }]), { month: '2026-01', value: 150, yearAgo: 200, changePct: -25 });
  assert.equal(monthlyEntry([]), null);
});

test('the months asked for reach back to the year before the oldest month that is still shown', () => {
  for (let day = Date.parse('2026-01-01'); day <= Date.parse('2028-12-31'); day += 86_400_000) {
    const today = new Date(day).toISOString().slice(0, 10);
    const from = /\/M\/(\d{4})(\d{2})\//.exec(ecosUrl(KEY, RATES.chipExports, today)).slice(1).join('-');
    const oldest = new Date(day - 100 * 86_400_000).toISOString().slice(0, 7); // a month that ended at most 100 days ago
    assert.ok(from <= `${oldest.slice(0, 4) - 1}${oldest.slice(4)}`, `${today}: ${from} for ${oldest}`);
  }
});

// ---------- What cannot be true ----------

test('edited copies: a value that cannot be true is unknown', () => {
  const withNewest = (key, value) => {
    const json = JSON.parse(fixture(`${key}.ecos.json`));
    json.StatisticSearch.row.at(-1).DATA_VALUE = value;
    return RATES[key].entryOf(seriesUpTo('2026-12-24', parseEcos(json, RATES[key])));
  };
  for (const [key, impossible, possible] of [
    ['kr3y', ['40.1', '-5.1', '34630'], ['40', '-5', '0', '-0.034']],
    ['usdkrw', ['299.9', '5000.1', '0', '-1338.9'], ['300', '5000']],
  ]) {
    for (const value of impossible) assert.equal(withNewest(key, value).date, '2026-12-22', `${key} ${value}`);
    for (const value of possible) assert.equal(withNewest(key, value).value, Number(value), `${key} ${value}`);
  }
  for (const value of ['0', '-1']) assert.equal(withNewest('chipExports', value).month, '2026-10');

  const range = (from, to) => steppedEntry(seriesUpTo('2026-12-24', parseNewYorkFed({ refRates: [
    { effectiveDate: '2026-12-23', targetRateFrom: from, targetRateTo: to },
    { effectiveDate: '2026-12-22', targetRateFrom: 4, targetRateTo: 4.25 },
  ] }))).date;
  assert.equal(range(4, 4.25), '2026-12-23');
  assert.equal(range(0, 0.25), '2026-12-23');
  for (const [from, to] of [[4.25, 4], [4, null], [0, null], [undefined, 4.25], [4, 425], ['', '']]) assert.equal(range(from, to), '2026-12-22', `${from} ${to}`);
  for (const json of [null, {}, { refRates: 'x' }]) assert.throws(() => parseNewYorkFed(json), { message: 'the answer has no refRates' });
});

test('a day that has not come is refused, by the calendar of the country it belongs to', async () => {
  // 09:00 on December 23 in Seoul is 19:00 on December 22 in New York: the row of the 23rd is there for Korea only.
  const { rates } = await read('2026-12-23T00:00:00Z');
  assert.equal(rates.kr3y.date, '2026-12-23');
  assert.equal(rates.us2y.date, '2026-12-22');
  // 23:59 on December 22 in Seoul.
  assert.equal((await read('2026-12-22T14:59:00Z')).rates.kr3y.date, '2026-12-22');
});

// ---------- The stored file ----------

test('the newer of the read and the stored entry is taken, and the read one for the same day', () => {
  const { us2y, chipExports, usTarget } = EXPECTED;
  const older = { ...us2y, value: 4.7, date: '2026-12-21', prevDate: '2026-12-18' };
  assert.deepEqual(entryFor('us2y', older, us2y, NOW), us2y);
  assert.deepEqual(entryFor('us2y', us2y, older, NOW), us2y);
  assert.deepEqual(entryFor('us2y', { ...us2y, value: 4.87 }, us2y, NOW), { ...us2y, value: 4.87 });
  assert.deepEqual(entryFor('us2y', null, us2y, NOW), us2y);
  assert.equal(entryFor('us2y', null, undefined, NOW), null);
  const october = { ...chipExports, month: '2026-10', value: 685.81 };
  assert.deepEqual(entryFor('chipExports', october, chipExports, NOW), chipExports);
  assert.deepEqual(entryFor('usTarget', { ...usTarget, date: '2026-12-21' }, usTarget, NOW), usTarget);
});

test('no entry is shown for more than 14 days, or 100 days after the end of its month', () => {
  const at = (key, entry, time) => [entryFor(key, null, entry, Date.parse(time)), entryFor(key, entry, null, Date.parse(time))];
  // The day ends at midnight in New York, which is 05:00 UTC, or in Seoul, which is 15:00 UTC.
  assert.deepEqual(at('us2y', EXPECTED.us2y, '2027-01-07T04:59:00Z'), [EXPECTED.us2y, EXPECTED.us2y]);
  assert.deepEqual(at('us2y', EXPECTED.us2y, '2027-01-07T05:00:00Z'), [null, null]);
  assert.deepEqual(at('krBase', EXPECTED.krBase, '2027-01-05T14:59:00Z'), [EXPECTED.krBase, EXPECTED.krBase]);
  assert.deepEqual(at('krBase', EXPECTED.krBase, '2027-01-05T15:00:00Z'), [null, null]);
  assert.deepEqual(at('chipExports', EXPECTED.chipExports, '2027-03-10T14:59:00Z'), [EXPECTED.chipExports, EXPECTED.chipExports]);
  assert.deepEqual(at('chipExports', EXPECTED.chipExports, '2027-03-10T15:00:00Z'), [null, null]);
});

test('a stored entry that this script could not have written holds nothing back', () => {
  const read2y = { ...EXPECTED.us2y, date: '2026-12-22', prevDate: '2026-12-21' };
  const tomorrow = { ...EXPECTED.us2y, date: '2026-12-25' };
  for (const stored of ['x', 5, [], {}, EXPECTED.krBase, EXPECTED.chipExports, tomorrow, { ...tomorrow, date: '2027-12-23' }]) {
    assert.deepEqual(entryFor('us2y', read2y, stored, NOW), read2y, JSON.stringify(stored));
    assert.equal(entryFor('us2y', null, stored, NOW), null, JSON.stringify(stored));
  }
  const wrong = {
    us2y: { value: ['4.86', null, 486], change: ['x', undefined], date: ['today', '2026-11', null], prevDate: [5, '2026-11'], source: ['ecos', 'sample'] },
    krBase: { value: [null, 41], date: ['2026-02-30'], since: ['x', 0, '2026-11'], before: ['3', 300, { low: 3, high: 3.25 }] },
    usTarget: { low: [null, -6], high: ['4.25'], before: [4, {}, { low: 3.75 }, { low: 3.75, high: 400 }] },
    chipExports: { month: ['2026-12', '2026-11-30', 'November'], value: [0], yearAgo: [0, '206.7'], changePct: ['x', undefined] },
  };
  // Early in December, when a month in place of a day would not be too old.
  const now = Date.parse('2026-12-05T00:00:00Z');
  for (const [key, fields] of Object.entries(wrong)) {
    const entry = 'date' in EXPECTED[key] ? { ...EXPECTED[key], date: '2026-12-03' } : EXPECTED[key];
    assert.deepEqual(entryFor(key, null, entry, now), entry);
    for (const [field, value] of Object.entries(fields).flatMap(([name, values]) => values.map(value => [name, value]))) {
      assert.equal(entryFor(key, null, { ...entry, [field]: value }, now), null, `${key}.${field} ${JSON.stringify(value)}`);
    }
  }
  // What can be unknown may be null, and only the known fields are taken over.
  const bare = { ...EXPECTED.usTarget, since: null, before: null };
  assert.deepEqual(entryFor('usTarget', null, bare, NOW), bare);
  assert.deepEqual(entryFor('us2y', null, { ...EXPECTED.us2y, note: 'x' }, NOW), EXPECTED.us2y);
});

// ---------- A run ----------

test('each source fails on its own, and so does each item of the Bank of Korea', async t => {
  const cases = [
    ['markets.newyorkfed.org', ['usTarget'], 2, 'New York Fed: usTarget not read (markets.newyorkfed.org: HTTP 503)'],
    ['home.treasury.gov', ['us2y', 'us10y'], 1, 'US Treasury: us2y, us10y not read (home.treasury.gov: HTTP 503)'],
    ['ecos.bok.or.kr', KOREAN, 0, 'Bank of Korea: krBase, kr3y, kr10y, usdkrw, chipExports not read (ecos.bok.or.kr: HTTP 503)'],
    ['/010200000', ['kr3y'], 0, 'Bank of Korea: krBase 3.25 (2026-12-22), kr10y 3.66 (2026-12-23), usdkrw 1338.9 (2026-12-23), chipExports 765.87 (2026-11), kr3y not read (ecos.bok.or.kr: HTTP 503)'],
  ];
  for (const [part, lost, line, text] of cases) {
    const route = url => (url.includes(part) ? 503 : undefined);
    const empty = await run(await tempFile(t), { route });
    assert.deepEqual(empty.payload.rates, { ...EXPECTED, ...Object.fromEntries(lost.map(key => [key, null])) });
    assert.equal(empty.lines[line], text);

    // With a stored file the values of the failed source stay with their own days.
    const file = await tempFile(t);
    await run(file);
    const later = await run(file, { route, now: NOW + 6 * 3_600_000 });
    assert.deepEqual(later.payload, { lastUpdated: '2026-12-24T22:28:00+09:00', rates: EXPECTED });
    assert.equal(later.lines[3], `Wrote 8 of 8 values to ${file}, kept from the last file: ${lost.join(', ')}`);
  }
});

test('when nothing can be read the stored values stay until they are too old, and the file stays as it is when none is left', async t => {
  const file = await tempFile(t);
  const offline = () => new TypeError('fetch failed');
  assert.equal((await run(file, { route: offline })).payload, null);
  assert.deepEqual(await readdir(path.dirname(file)), []); // no file, and no half-written one

  await run(file);
  const dayAfter = await run(file, { route: offline, now: NOW + 86_400_000, env: {} });
  assert.deepEqual(dayAfter.payload.rates, EXPECTED);
  // On January 6 the values of 12-23 are 14 days old and still shown, and those of 12-22 are not. Later the month is left.
  const { payload: january } = await run(file, { route: offline, now: Date.parse('2027-01-06T06:00:00Z') });
  assert.deepEqual(january.rates, { ...EXPECTED, krBase: null, usTarget: null });
  const { payload: february } = await run(file, { route: offline, now: Date.parse('2027-02-01T00:00:00Z') });
  assert.deepEqual(february.rates, { ...Object.fromEntries(KEYS.map(key => [key, null])), chipExports: EXPECTED.chipExports });
  const stored = await readFile(file, 'utf8');
  // After 100 days even the month is too old.
  const { payload, lines } = await run(file, { route: offline, now: Date.parse('2027-03-11T00:00:00Z') });
  assert.equal(payload, null);
  assert.equal(lines[3], `No value is known, so ${file} stays as it is`);
  assert.equal(await readFile(file, 'utf8'), stored);
  assert.deepEqual(await readdir(path.dirname(file)), ['market-rates.json']);
});

test('without MARKET_RATES_OUT the file is data/market-rates.json', async () => {
  // In 2099 nothing that is stored or read is recent, so nothing is written.
  const lines = [];
  const payload = await writeMarketRates({ env: {}, now: Date.parse('2099-06-01'), fetchImpl: services().fetchImpl, limits: FAST, log: line => lines.push(line) });
  assert.equal(payload, null);
  assert.equal(lines.at(-1), `No value is known, so ${path.join(ROOT, 'data', 'market-rates.json')} stays as it is`);
});

test('a stored file that cannot be read is replaced', async t => {
  const file = await tempFile(t);
  for (const text of ['', '{"rates":', 'null', '[]', '{"rates":null}', '{"rates":{"us2y":7}}']) {
    await writeFile(file, text);
    assert.deepEqual((await run(file)).payload.rates, EXPECTED, text);
  }
});

test('all requests are made at the same time, and the longest one leaves the run well under a minute', async () => {
  let open = 0;
  let most = 0;
  const keepAlive = setInterval(() => {}, 1000); // the timer of an AbortSignal does not keep the process running
  const fetchImpl = (url, { signal }) => new Promise((resolve, reject) => {
    open += 1;
    most = Math.max(most, open);
    signal.addEventListener('abort', () => {
      open -= 1;
      reject(signal.reason);
    });
  });
  try {
    const { rates, lines } = await readRates({ env: { ECOS_API_KEY: KEY }, now: Date.parse('2026-01-05T12:00:00Z'), fetchImpl, limits: { timeoutMs: 50, tries: 2, waitMs: 1 } });
    assert.ok(Object.values(rates).every(entry => entry === null));
    assert.equal(most, 8); // five items, two files of the Treasury in January, and the New York Fed
    assert.equal(lines[1], 'US Treasury: us2y, us10y not read (home.treasury.gov: timeout)');
  } finally {
    clearInterval(keepAlive);
  }
  const { timeoutMs, tries, waitMs } = LIMITS;
  const pauses = Array.from({ length: tries - 1 }, (_, i) => waitMs * 2 ** i).reduce((sum, ms) => sum + ms, 0);
  assert.ok(tries * timeoutMs + pauses < 40_000);
});

// ---------- The script as a process ----------

const daysAgo = days => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

// Starts Node with these arguments. No request leaves the process: fetch is replaced by the function whose source is
// `fetchSource` before anything else runs.
const start = (file, { args = [SCRIPT], fetchSource = 'async () => { throw new Error("offline"); }' } = {}) => new Promise(resolve => {
  const preload = `data:text/javascript,${encodeURIComponent(`globalThis.fetch = ${fetchSource};`)}`;
  execFile(process.execPath, ['--import', preload, ...args], {
    env: { PATH: process.env.PATH, MARKET_RATES_OUT: file, ECOS_API_KEY: KEY }, timeout: 60_000,
  }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, output: stdout + stderr }));
});

test('importing the script asks nothing, prints nothing and writes nothing', async t => {
  const file = await tempFile(t);
  const args = ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(SCRIPT).href)});`];
  assert.deepEqual(await start(file, { args }), { code: 0, output: '' });
  assert.deepEqual(await readdir(path.dirname(file)), []);
});

test('an error that ends the script is shown without the key, and the exit code is 1', async t => {
  const folder = path.dirname(await tempFile(t)); // a folder is where the file should go, so it cannot be written
  const [year, month, day] = daysAgo(2).split('-');
  const { code, output } = await start(folder, { fetchSource: `async url => {
    if (url.includes('treasury')) return new Response('Date,"2 Yr"\\n${month}/${day}/${year},4.86');
    throw new TypeError('Failed to parse URL from ' + url);
  }` });
  assert.equal(code, 1, output);
  assert.match(output, /^US Treasury: us2y 4\.86 /m);
  assert.match(output, /EISDIR/);
  assert.ok(!output.includes(KEY) && !output.includes('https://'), output);
});

test('the script exits with 0 when a value is known, and with 1 and an untouched file when none is', async t => {
  const entry = age => ({ value: 4.86, change: 0.01, date: daysAgo(age), prevDate: daysAgo(age + 1), source: 'treasury' });
  const [missing, old, recent] = await Promise.all([null, { rates: { us2y: entry(20) } }, { rates: { us2y: entry(3) } }].map(async stored => {
    const file = await tempFile(t);
    if (stored) await writeFile(file, JSON.stringify(stored));
    return { file, stored, ...await start(file) };
  }));
  assert.equal(missing.code, 1, missing.output);
  assert.deepEqual(await readdir(path.dirname(missing.file)), []);
  assert.ok(!missing.output.includes(KEY));
  assert.equal(old.code, 1, old.output);
  assert.equal(await readFile(old.file, 'utf8'), JSON.stringify(old.stored));
  assert.equal(recent.code, 0, recent.output);
  assert.deepEqual(JSON.parse(await readFile(recent.file, 'utf8')).rates, { ...Object.fromEntries(KEYS.map(key => [key, null])), ...recent.stored.rates });
});
