// Offline tests for src/data/indexSources.js and tools/updateDataIndexes.mjs: the
// parsers of the index member sources, the rules that decide whether a refreshed
// list replaces the stored one, and the tool's run without network.
//
// The fixtures in tests/fixtures/index_sources are trimmed copies of the real
// pages (see the README there): whole rows were removed, nothing was edited.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  KOSPI200_SECTORS,
  buildLists,
  changedShare,
  chooseList,
  constituentSymbols,
  fillSectors,
  keepIndexMembers,
  largestNaverMembers,
  listStatus,
  parseKoreanWiki,
  parseNasdaq100,
  parseNasdaqTrader,
  parseSp500,
  readNaverPage,
  readNaverPages,
  readSp500,
  sectorsFrom,
  uniqBySymbol,
} from '../src/data/indexSources.js';

const execFileP = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = path.join(REPO_ROOT, 'tests', 'fixtures', 'index_sources');
const fixture = name => readFileSync(path.join(FIXTURES, name), 'utf8');
const records = name => JSON.parse(fixture(name));
const symbols = rows => rows.map(row => row.symbol);

// ---------------------------------------------------------------------------
// Wikipedia tables
// ---------------------------------------------------------------------------

test('parseSp500 reads symbol, name and GICS sector by header, with dotted share classes', () => {
  const rows = parseSp500(fixture('sp500.wikipedia.html'));
  assert.deepEqual(symbols(rows), ['MMM', 'A', 'GOOGL', 'GOOG', 'BRK.B', 'BF.B', 'FOXA', 'FOX', 'IBM', 'OKE']);
  const bySymbol = Object.fromEntries(rows.map(row => [row.symbol, row]));
  assert.deepEqual(bySymbol['BRK.B'], { symbol: 'BRK.B', name: 'Berkshire Hathaway', sector: 'Financials' });
  assert.deepEqual(bySymbol.A, { symbol: 'A', name: 'Agilent Technologies', sector: 'Health Care' });
  // The share class is dropped, so both classes carry the company name.
  assert.equal(bySymbol.GOOGL.name, 'Alphabet Inc.');
  assert.equal(bySymbol.GOOG.name, 'Alphabet Inc.');
  assert.equal(bySymbol.FOXA.name, 'Fox Corporation');
  assert.equal(bySymbol.IBM.sector, 'Information Technology');
});

test('parseNasdaq100 finds the ICB column although its header carries a footnote', () => {
  const rows = parseNasdaq100(fixture('nasdaq100.wikipedia.html'));
  assert.deepEqual(symbols(rows), ['ADBE', 'GOOGL', 'GOOG', 'AAPL', 'ALAB', 'HONA', 'MRNA']);
  assert.deepEqual(rows.find(row => row.symbol === 'MRNA'), { symbol: 'MRNA', name: 'Moderna', sector: 'Health Care' });
  assert.equal(rows.find(row => row.symbol === 'HONA').sector, 'Industrials');
});

test('the Wikipedia parsers return nothing for a page without the member table', () => {
  const page = '<html><body><table class="wikitable"><tr><th>Year</th><th>Close</th></tr><tr><td>2025</td><td>1</td></tr></table></body></html>';
  assert.deepEqual(parseSp500(page), []);
  assert.deepEqual(parseNasdaq100(page), []);
  assert.deepEqual(parseSp500(null), []);
  assert.deepEqual(parseKoreanWiki('', '.KS'), []);
});

test('the Wikipedia parsers find the table by its headers when the columns move', () => {
  const moved = `<table class="wikitable"><tr><th>GICS Sector</th><th>Security</th><th>Symbol</th></tr>
    <tr><td>Energy</td><td>Oneok</td><td>OKE</td></tr></table>`;
  assert.deepEqual(parseSp500(moved), [{ symbol: 'OKE', name: 'Oneok', sector: 'Energy' }]);
});

test('parseKoreanWiki keeps six-digit codes and only the sector names of the KOSPI 200 sector indexes', () => {
  const rows = parseKoreanWiki(fixture('kospi200.ko.wikipedia.html'), '.KS');
  // 0126Z0 is not a six-digit code, so its row is left out.
  assert.deepEqual(symbols(rows), ['282330.KS', '000210.KS', '005930.KS', '111770.KS', '139480.KS', '139480.KS', '006110.KS']);
  assert.equal(rows.find(row => row.name === '삼성전자').sector, '정보기술');
  // The page gives "소재/ 알루미늄 제련/정련 및 합금 제조업" here: a description, not a sector.
  assert.equal(rows.find(row => row.symbol === '006110.KS').sector, null);
  for (const row of rows) assert.ok(row.sector === null || KOSPI200_SECTORS.has(row.sector), row.sector);
});

// ---------------------------------------------------------------------------
// Naver member lists
// ---------------------------------------------------------------------------

test('readNaverPage keeps common stocks of the matching exchange and reports codes that are not six digits', () => {
  const page = readNaverPage(fixture('kpi200.naver.json'), '.KS');
  assert.equal(page.ok, true);
  assert.deepEqual(symbols(page.rows), ['005930.KS', '000660.KS', '402340.KS', '373220.KS', '111770.KS']);
  assert.deepEqual(page.rows[0], { symbol: '005930.KS', name: '삼성전자', sector: null, marketValue: 10394683 });
  assert.deepEqual(page.skipped, [{ code: '0126Z0', name: '삼성에피스홀딩스', marketValue: 88708 }]);
  // Read as KOSDAQ, the KOSPI page gives no member.
  assert.deepEqual(readNaverPage(fixture('kpi200.naver.json'), '.KQ').rows, []);
});

test('readNaverPage on edited records: ETFs and malformed rows are left out, and a broken page is not ok', () => {
  const edited = records('kosdaq.naver.json');
  edited[1] = { ...edited[1], stockEndType: 'etf' };
  edited[2] = null;
  edited[3] = { ...edited[3], itemCode: '' };
  const page = readNaverPage(JSON.stringify(edited), '.KQ');
  assert.deepEqual(symbols(page.rows), ['196170.KQ', '036930.KQ', '000250.KQ', '950260.KQ']);
  assert.equal(readNaverPage('<html>blocked</html>', '.KQ').ok, false);
  assert.equal(readNaverPage('{"error":"x"}', '.KQ').ok, false);
});

test('readNaverPage drops the "(Reg.S)" listing marker from a name', () => {
  const rows = readNaverPage(fixture('kosdaq.naver.json'), '.KQ').rows;
  assert.equal(rows.find(row => row.symbol === '950260.KQ').name, '인제니아테라퓨틱스');
});

test('largestNaverMembers takes the first members in market value order across pages', () => {
  const all = records('kosdaq.naver.json');
  const pages = [JSON.stringify(all.slice(0, 3)), JSON.stringify(all.slice(3))];
  assert.deepEqual(symbols(largestNaverMembers(pages, '.KQ', 5)), ['196170.KQ', '247540.KQ', '277810.KQ', '086520.KQ', '036930.KQ']);
  // Seven six-digit members can be read, so a list of eight cannot be made.
  assert.equal(largestNaverMembers(pages, '.KQ', 7).length, 7);
  assert.deepEqual(largestNaverMembers(pages, '.KQ', 8), []);
});

test('largestNaverMembers gives nothing when the order is broken or a page in the middle is missing', () => {
  const all = records('kosdaq.naver.json');
  const swapped = [all[1], all[0], ...all.slice(2)];
  assert.deepEqual(largestNaverMembers([JSON.stringify(swapped)], '.KQ', 5), []);
  const noValue = all.map((row, i) => (i === 2 ? { ...row, marketValue: 'N/A' } : row));
  assert.deepEqual(largestNaverMembers([JSON.stringify(noValue)], '.KQ', 5), []);
  // Reading stops at the missing page, so the members after it are not joined to the ones before.
  const read = readNaverPages([JSON.stringify(all.slice(0, 3)), null, JSON.stringify(all.slice(3))], '.KQ');
  assert.deepEqual(symbols(read.rows), ['196170.KQ', '247540.KQ', '277810.KQ']);
  assert.deepEqual(largestNaverMembers([JSON.stringify(all.slice(0, 3)), '[]', JSON.stringify(all.slice(3))], '.KQ', 5), []);
});

// ---------------------------------------------------------------------------
// Nasdaq Trader directory
// ---------------------------------------------------------------------------

test('parseNasdaqTrader keeps listed common stocks and drops the share wording from names', () => {
  const text = [
    'Symbol|Security Name|Market Category|Test Issue|Financial Status|Round Lot Size|ETF|NextShares',
    'NUE|Nucor Corporation Common Stock|Q|N|N|100|N|N',
    'FOXA|Fox Corporation - Class A Common Stock|Q|N|N|100|N|N',
    'OKE|ONEOK, Inc. Common Stock|Q|N|N|100|N|N',
    'BRK/B|Berkshire Hathaway Inc. Class B Common Stock|Q|N|N|100|N|N',
    'XTIA|XTI Aerospace, Inc. Common Stock  - Common Stock|S|N|N|100|N|N',
    'RLI|RLI Corp. Common Stock (DE)|Q|N|N|100|N|N',
    'GRN|Green Dot Corporation Class A Common Stock, $0.001 par value|Q|N|N|100|N|N',
    'IRM|Iron Mountain Incorporated (Delaware)Common Stock REIT|Q|N|N|100|N|N',
    'ZZZT|Test Company Common Stock|Q|Y|N|100|N|N',
    'QQQ|Invesco QQQ Trust, Series 1|G|N|N|100|Y|N',
    'ABCDW|ABC Corp Warrants|G|N|N|100|N|N',
    'ABCD|ABC Corp|G|N|N|100|N',
    'File Creation Time: 1219202619:00|||||||',
  ].join('\r\n');
  assert.deepEqual(parseNasdaqTrader(text), [
    { symbol: 'NUE', name: 'Nucor Corporation', sector: null },
    { symbol: 'FOXA', name: 'Fox Corporation', sector: null },
    { symbol: 'OKE', name: 'ONEOK, Inc.', sector: null },
    { symbol: 'BRK.B', name: 'Berkshire Hathaway Inc.', sector: null },
    { symbol: 'XTIA', name: 'XTI Aerospace, Inc.', sector: null },
    { symbol: 'RLI', name: 'RLI Corp.', sector: null },
    { symbol: 'GRN', name: 'Green Dot Corporation', sector: null },
    { symbol: 'IRM', name: 'Iron Mountain Incorporated (Delaware)', sector: null },
  ]);
  assert.deepEqual(parseNasdaqTrader('not a directory'), []);
  assert.deepEqual(parseNasdaqTrader(null), []);
});

// ---------------------------------------------------------------------------
// Sectors, symbols and membership
// ---------------------------------------------------------------------------

test('fillSectors takes a sector only from a row with the same code and the same name', () => {
  const naver = readNaverPage(fixture('kpi200.naver.json'), '.KS').rows;
  const wiki = parseKoreanWiki(fixture('kospi200.ko.wikipedia.html'), '.KS');
  const filled = Object.fromEntries(fillSectors(naver, wiki).map(row => [row.symbol, row.sector]));
  assert.equal(filled['005930.KS'], '정보기술');
  // Wikipedia pairs 111770 with 에이피알, Naver with 영원무역: no sector is taken.
  assert.equal(filled['111770.KS'], null);
  // A row that has a sector keeps it.
  assert.deepEqual(fillSectors([{ symbol: 'X.KS', name: 'x', sector: '금융' }], [{ symbol: 'X.KS', name: 'x', sector: '건설' }])[0].sector, '금융');
});

test('sectorsFrom gives a NASDAQ 100 member the sector of the same symbol in the S&P 500 list', () => {
  const sp = parseSp500(fixture('sp500.wikipedia.html'));
  const ndx = sectorsFrom(parseNasdaq100(fixture('nasdaq100.wikipedia.html')), sp);
  assert.equal(ndx.find(row => row.symbol === 'GOOGL').sector, 'Communication Services');
  // Not in the S&P 500 fixture: the ICB sector stays.
  assert.equal(ndx.find(row => row.symbol === 'ALAB').sector, 'Technology');
});

test('uniqBySymbol and constituentSymbols remove repeats and sort by symbol', () => {
  assert.deepEqual(uniqBySymbol([{ symbol: 'brk-b', name: ' Berkshire ' }, { symbol: 'BRK.B', name: 'Other' }, { symbol: 'A' }]), [
    { symbol: 'A', name: 'A', sector: null },
    { symbol: 'BRK.B', name: 'Berkshire', sector: null },
  ]);
  assert.deepEqual(constituentSymbols([{ symbol: 'MSFT' }, { symbol: 'brk/b' }, { symbol: 'MSFT' }, {}]), ['BRK.B', 'MSFT']);
});

test('keepIndexMembers drops names whose symbol is not a member, unless the member list is too short to trust', () => {
  const members = new Map(Array.from({ length: 60 }, (_, i) => [`S${i}`, `Company ${i}`]));
  members.set('NVDA', 'NVIDIA');
  const toSymbol = name => ({ NVIDIA: 'NVDA', 'Electronic Arts': 'EA' })[name] || (/^[A-Z0-9]+$/.test(name) ? name : null);
  assert.deepEqual(keepIndexMembers(['NVIDIA', 'S1', 'EA', 'Electronic Arts', 'Unknown Co'], members, toSymbol), {
    kept: ['NVIDIA', 'S1'],
    dropped: ['EA', 'Electronic Arts', 'Unknown Co'],
  });
  assert.deepEqual(keepIndexMembers(['EA'], new Map([['NVDA', 'NVIDIA']]), toSymbol), { kept: ['EA'], dropped: [] });
  assert.deepEqual(keepIndexMembers(undefined, members, toSymbol), { kept: [], dropped: [] });
});

// ---------------------------------------------------------------------------
// Replacing a stored list
// ---------------------------------------------------------------------------

const rowsOf = count => Array.from({ length: count }, (_, i) => ({ symbol: `T${String(i).padStart(3, '0')}`, name: `Company ${i}`, sector: null }));

test('chooseList replaces the stored list with a fresh one of plausible size and few changes', () => {
  const stored = rowsOf(100);
  const fresh = [...rowsOf(95), ...rowsOf(105).slice(100)];
  const limits = { min: 95, max: 110 };
  const choice = chooseList('nasdaq100', fresh, stored, { limits });
  assert.equal(choice.refreshed, true);
  assert.equal(choice.problem, null);
  assert.equal(choice.rows.length, 100);
  // 5 added and 5 removed out of 105 symbols in either list.
  assert.equal(changedShare(choice.rows, stored), 10 / 105);
});

test('changedShare counts removed symbols as well as added ones', () => {
  assert.equal(changedShare(rowsOf(60), rowsOf(100)), 0.4);
  assert.equal(changedShare(rowsOf(100), rowsOf(60)), 0.4);
  assert.equal(changedShare(rowsOf(10), rowsOf(10)), 0);
  assert.equal(changedShare([], []), 0);
});

test('chooseList keeps the stored list when the fresh one is too short, too long or changes too much', () => {
  const stored = rowsOf(100);
  const limits = { min: 95, max: 110 };
  assert.match(chooseList('nasdaq100', rowsOf(0), stored, { limits }).problem, /read 0 rows, expected at least 95/);
  assert.match(chooseList('nasdaq100', rowsOf(120), stored, { limits }).problem, /read 120 rows, expected at most 110/);
  const replaced = rowsOf(200).slice(70, 170);
  const kept = chooseList('nasdaq100', replaced, stored, { limits });
  assert.equal(kept.refreshed, false);
  assert.equal(kept.rows, stored);
  assert.match(kept.problem, /82% of the list would change at once/);
  // A partial list is no update either: 2,250 of 5,475 directory rows missing.
  const partial = chooseList('nasdaq-trader', rowsOf(3225), rowsOf(5475));
  assert.equal(partial.refreshed, false);
  assert.match(partial.problem, /41% of the list would change at once/);
  // A source that could not be read completely keeps the stored list, with the reason.
  const unread = chooseList('nasdaq100', rowsOf(100), stored, { limits, unreadable: '3 rows of the member table could not be read' });
  assert.deepEqual([unread.refreshed, unread.rows, unread.problem], [false, stored, '3 rows of the member table could not be read']);
  // After a check by hand the change can be accepted for one run.
  assert.equal(chooseList('nasdaq100', replaced, stored, { limits, maxChangedShare: Infinity }).refreshed, true);
  // A stored list that is too short to be complete is no baseline for the change check.
  assert.equal(chooseList('nasdaq100', replaced, rowsOf(60), { limits }).refreshed, true);
  assert.match(chooseList('unknown', rowsOf(10), stored).problem, /no size limits/);
});

test('listStatus keeps the last refresh time when the stored list was kept', () => {
  const first = listStatus(null, { refreshed: true, rows: rowsOf(3), problem: null, source: 'm.stock.naver.com', now: Date.UTC(2026, 11, 20) });
  assert.deepEqual(first, { refreshedAt: '2026-12-20T00:00:00.000Z', checkedAt: '2026-12-20T00:00:00.000Z', count: 3, source: 'm.stock.naver.com', problem: null });
  const later = listStatus(first, { refreshed: false, rows: rowsOf(3), problem: 'read 0 rows, expected at least 190', source: 'm.stock.naver.com', now: Date.UTC(2026, 11, 21) });
  assert.equal(later.refreshedAt, '2026-12-20T00:00:00.000Z');
  assert.equal(later.checkedAt, '2026-12-21T00:00:00.000Z');
  assert.equal(later.problem, 'read 0 rows, expected at least 190');
});

test('readSp500 counts a member row it cannot read, and buildLists then keeps the stored list', () => {
  const page = fixture('sp500.wikipedia.html');
  assert.equal(readSp500(page).skipped, 0);
  // Edited: one cell of the GOOGL row spans two rows, as an editor might merge share classes.
  const merged = page.replace(/(<tr[^>]*>\s*<td[^>]*>(?:<a[^>]*>)?GOOGL(?:<\/a>)?<\/td>(?:\s*<td[^>]*>[\s\S]*?<\/td>){6})\s*<td/, '$1<td rowspan="2"');
  assert.notEqual(merged, page, 'the edit must apply');
  const read = readSp500(merged);
  assert.equal(read.skipped, 1);
  assert.ok(!read.rows.some(row => row.symbol === 'GOOGL'));
  const stored = parseSp500(page);
  const { lists } = buildLists({ sp500: [merged] }, { sp500: stored }, { limits: { sp500: { min: 5, max: 20 } } });
  assert.equal(lists.sp500.refreshed, false);
  assert.equal(lists.sp500.rows, stored);
  assert.equal(lists.sp500.problem, '1 rows of the member table could not be read');
});

test('buildLists keeps the Nasdaq Trader list when one of its two files is missing, and names a KOSDAQ read problem', () => {
  const directory = ['Symbol|Security Name|Market Category|Test Issue|Financial Status|Round Lot Size|ETF|NextShares', 'NUE|Nucor Corporation Common Stock|Q|N|N|100|N|N'].join('\n');
  const stored = { 'nasdaq-trader': [{ symbol: 'AAPL', name: 'Apple Inc.', sector: null }] };
  const limits = { 'nasdaq-trader': { min: 1, max: Infinity }, kosdaq100: { min: 5, max: 5 } };
  const half = buildLists({ nasdaqTrader: [directory, null] }, stored, { limits });
  assert.equal(half.lists['nasdaq-trader'].refreshed, false);
  assert.equal(half.lists['nasdaq-trader'].problem, 'one of the Nasdaq Trader directory files could not be read');
  const both = buildLists({ nasdaqTrader: [directory, directory] }, stored, { limits, maxChangedShare: Infinity });
  assert.equal(both.lists['nasdaq-trader'].refreshed, true);

  const all = records('kosdaq.naver.json');
  const short = buildLists({ kosdaq100Naver: [JSON.stringify(all.slice(0, 3))] }, {}, { limits, kosdaqSize: 5 });
  assert.equal(short.lists.kosdaq100.problem, 'read 3 KOSDAQ members from Naver, need 5');
  const unordered = buildLists({ kosdaq100Naver: [JSON.stringify([all[1], all[0], ...all.slice(2)])] }, {}, { limits, kosdaqSize: 5 });
  assert.equal(unordered.lists.kosdaq100.problem, 'the Naver KOSDAQ list is not in market value order, or a market value is missing');
});

test('buildLists combines the fixtures: shared US sectors, Korean sectors by code and name, and the left-out codes', () => {
  const texts = {
    sp500: [fixture('sp500.wikipedia.html')],
    nasdaq100: [fixture('nasdaq100.wikipedia.html')],
    nasdaqTrader: [null, null],
    kospi200Naver: [fixture('kpi200.naver.json'), '[]'],
    kospi200Wiki: [fixture('kospi200.ko.wikipedia.html')],
    kosdaq100Naver: [fixture('kosdaq.naver.json')],
  };
  const limits = { sp500: { min: 5, max: 20 }, nasdaq100: { min: 5, max: 20 }, 'nasdaq-trader': { min: 1, max: Infinity }, kospi200: { min: 5, max: 5 }, kosdaq100: { min: 5, max: 5 } };
  const stored = { kosdaq100: [{ symbol: '196170.KQ', name: '알테오젠', sector: '헬스케어' }, { symbol: '086520.KQ', name: '에코프로(old)', sector: '소재' }] };
  const { lists, skipped } = buildLists(texts, stored, { limits, kosdaqSize: 5 });

  assert.equal(lists.sp500.refreshed, true);
  assert.equal(lists.nasdaq100.rows.find(row => row.symbol === 'GOOGL').sector, 'Communication Services');
  assert.equal(lists['nasdaq-trader'].refreshed, false);
  assert.equal(lists.kospi200.refreshed, true);
  assert.deepEqual(lists.kospi200.rows.map(row => [row.symbol, row.sector]), [
    ['000660.KS', null], ['005930.KS', '정보기술'], ['111770.KS', null], ['373220.KS', null], ['402340.KS', null],
  ]);
  assert.deepEqual(lists.kosdaq100.rows.map(row => [row.symbol, row.sector]), [
    ['036930.KQ', null], ['086520.KQ', null], ['196170.KQ', '헬스케어'], ['247540.KQ', null], ['277810.KQ', null],
  ]);
  // 0126Z0 is a KOSPI 200 member. 0009K0 is too small for the five largest KOSDAQ members, so it is not reported.
  assert.deepEqual(skipped.map(row => row.code), ['0126Z0']);
});

// ---------------------------------------------------------------------------
// The tool without network
// ---------------------------------------------------------------------------

test('updateDataIndexes.mjs with OFFLINE=1 keeps every stored list, records why, and writes the US symbol files', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'index-sources-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const indexes = path.join(dir, 'indexes');
  const constituents = path.join(dir, 'constituents');
  await mkdir(indexes, { recursive: true });
  const stored = {
    sp500: parseSp500(fixture('sp500.wikipedia.html')),
    nasdaq100: parseNasdaq100(fixture('nasdaq100.wikipedia.html')),
    'nasdaq-trader': [{ symbol: 'NUE', name: 'Nucor Corporation', sector: null }],
    kospi200: [{ symbol: '005930.KS', name: '삼성전자', sector: '정보기술' }],
    kosdaq100: [{ symbol: '196170.KQ', name: '알테오젠', sector: '헬스케어' }],
  };
  for (const [name, rows] of Object.entries(stored)) await writeFile(path.join(indexes, `${name}.json`), JSON.stringify(rows));
  await writeFile(path.join(indexes, 'status.json'), JSON.stringify({ sp500: { refreshedAt: '2026-12-01T00:00:00.000Z' } }));

  const { stdout, stderr } = await execFileP(process.execPath, [path.join(REPO_ROOT, 'tools', 'updateDataIndexes.mjs')], {
    cwd: dir,
    env: { ...process.env, OFFLINE: '1', GITHUB_ACTIONS: '', DATA_INDEX_DIR: indexes, INDEX_CONSTITUENTS_DIR: constituents },
    timeout: 60_000,
  });
  assert.match(stdout, /kept .*sp500\.json \(10\)/);
  assert.match(stderr, /sp500: read 0 rows, expected at least 480; kept the stored list \(10 rows\)/);

  for (const [name, rows] of Object.entries(stored)) {
    assert.deepEqual(JSON.parse(await readFile(path.join(indexes, `${name}.json`), 'utf8')), rows, name);
  }
  const status = JSON.parse(await readFile(path.join(indexes, 'status.json'), 'utf8'));
  assert.deepEqual(Object.keys(status), ['sp500', 'nasdaq100', 'nasdaq-trader', 'kospi200', 'kosdaq100']);
  assert.equal(status.sp500.refreshedAt, '2026-12-01T00:00:00.000Z');
  assert.equal(status.kospi200.refreshedAt, null);
  assert.equal(status.kosdaq100.problem, 'read 0 KOSDAQ members from Naver, need 100');
  assert.deepEqual(JSON.parse(await readFile(path.join(constituents, 'sp500.json'), 'utf8')), ['A', 'BF.B', 'BRK.B', 'FOX', 'FOXA', 'GOOG', 'GOOGL', 'IBM', 'MMM', 'OKE']);
  assert.deepEqual(JSON.parse(await readFile(path.join(constituents, 'nasdaq100.json'), 'utf8')), ['AAPL', 'ADBE', 'ALAB', 'GOOG', 'GOOGL', 'HONA', 'MRNA']);
});
