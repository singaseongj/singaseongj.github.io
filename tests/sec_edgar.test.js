// Tests for src/data/secEdgar.js: which report and which figures count, the titles of the filings, and the requests.
// No network. tests/fixtures/sec_edgar.json holds real answers of data.sec.gov of 2026-12-24, cut down to the filings and
// the facts of the newest report that matter here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  filingUrl, parseTickers, readSecEdgar, revenueTag, secContact, secFilings, secResults,
} from '../src/data/secEdgar.js';
import { SEC as REAL, secAnswer, tickerList } from './helpers/reportServices.js';

const TODAY = '2026-12-24';
const NOW = Date.parse('2026-12-24T08:00:00Z');
const copy = value => structuredClone(value);
const results = (ticker, today = TODAY) => secResults(REAL[ticker].submissions, REAL[ticker].facts, today);
const millions = value => (value === null ? null : value / 1e6);

// --- Results of real companies -------------------------------------------------------------------

test('the results of NVIDIA have the shape of the page', () => {
  assert.deepEqual(results('NVDA'), {
    start: '2026-07-27', end: '2026-10-25', months: 3, currency: 'USD',
    revenue: 115844000000, revenueYearAgo: 57006000000,
    operatingIncome: null, operatingIncomeYearAgo: null,
    netIncome: 65287000000, netIncomeYearAgo: 31910000000,
    debtRatio: null,
    filed: '2026-12-09',
    url: 'https://www.sec.gov/Archives/edgar/data/1045810/000104581026000101/nvda-20261025.htm',
  });
});

test('real reports give the revenue and the net income that the companies published', () => {
  // ticker: [months, end, revenue, a year before, net income, a year before], in millions of dollars
  const expected = {
    AVGO: [12, '2026-11-01', 106531, 63887, 45466, 23126], // the annual report is the newest
    'BF.B': [3, '2026-10-31', 1015, 1036, 221, 224], // net sales, without 286 of excise tax
    OXY: [3, '2026-09-30', 6567, 5519, 1821, 842], // 512 less than its contracts, because of hedges
    WMT: [3, '2026-10-31', 188835, 179496, 4945, 6143], // with 2,078 of membership and other income
    ARM: [3, '2026-09-30', 1443, 1135, 130, 238], // a quarter that was reported in a 6-K
    MDLN: [3, '2026-09-26', 7856, 7115, 318, null], // last year's net income has another tag
  };
  for (const [ticker, [months, end, ...figures]] of Object.entries(expected)) {
    const result = results(ticker);
    assert.deepEqual([result.months, result.end], [months, end], ticker);
    assert.deepEqual([result.revenue, result.revenueYearAgo, result.netIncome, result.netIncomeYearAgo].map(millions), figures, ticker);
    assert.ok(result.url.startsWith('https://www.sec.gov/Archives/edgar/data/'), ticker);
  }
});

test('a revenue that is not certain is null, and the net income stays', () => {
  // Republic Services: 5,205 before sales between its divisions, and nothing in the report proves the published 4,559.
  assert.deepEqual([results('RSG').revenue, millions(results('RSG').netIncome)], [null, 591.562]);
  // Camden: 4.4 from contracts, but 381 of rents.
  assert.deepEqual([results('CPT').revenue, millions(results('CPT').netIncome)], [null, 900.391]);
  // Berkshire is an insurer.
  assert.deepEqual([results('BRK.B').revenue, results('BRK.B').revenueYearAgo, millions(results('BRK.B').netIncome)], [null, null, 22112]);
});

test('banks, brokers, insurers and investment companies have no revenue, a REIT and others do', () => {
  const { submissions, facts } = REAL.NVDA;
  const revenueOf = sic => secResults({ ...submissions, sic }, facts, TODAY).revenue;
  for (const sic of ['6021', '6000', '6199', '6211', '6282', '6311', '6331', '6411', '6770', '6799']) assert.equal(revenueOf(sic), null, sic);
  for (const sic of ['3674', '5912', '6500', '6512', '6798', '7389', '', null]) assert.equal(revenueOf(sic), 115844000000, String(sic));
});

test('a quarter has 12 to 14 weeks, and a year 52 or 53', () => {
  // A real report whose newest period begins on another day.
  const startOf = (ticker, from, start) => {
    const { submissions, facts } = copy(REAL[ticker]);
    for (const { units } of Object.values(facts.facts['us-gaap'])) for (const entry of units.USD ?? []) if (entry.start === from) entry.start = start;
    return secResults(submissions, facts, TODAY)?.start ?? null;
  };
  for (const start of ['2026-08-03', '2026-07-20']) assert.equal(startOf('NVDA', '2026-07-27', start), start); // 12 and 14 weeks
  for (const start of ['2026-07-06', '2026-08-24']) assert.equal(startOf('NVDA', '2026-07-27', start), null); // 16 and 9 weeks
  assert.equal(startOf('AVGO', '2025-11-03', '2025-10-27'), '2025-10-27'); // 53 weeks
  for (const start of ['2025-09-01', '2026-01-05']) assert.equal(startOf('AVGO', '2025-11-03', start), null); // 61 and 43 weeks
});

test('an old period does not stand in for the newest report', () => {
  // The facts of the Southern Company end with March, and its report for September is known.
  const { submissions, facts } = REAL.SO;
  assert.ok(facts.facts['us-gaap'].NetIncomeLoss.units.USD.some(({ end }) => end === '2026-03-31'));
  assert.equal(secResults(submissions, facts, '2026-08-15'), null);
});

test('figures in another currency are not shown as dollars', () => {
  assert.equal(results('ASML'), null); // euros only
  assert.ok(REAL.PDD.facts.facts['us-gaap'].NetIncomeLoss.units.USD.length);
  assert.equal(results('PDD'), null); // yuan, with dollars as a translation
});

test('a fact outside the reports is never used, also when it is the latest', () => {
  // The proxy statement of Medline has a net income of 1,157,000,000,000 dollars for 2025, two months after the annual report.
  const { submissions, facts } = copy(REAL.MDLN);
  const wrong = facts.facts['us-gaap'].NetIncomeLoss.units.USD.find(({ form }) => form === 'DEF 14A');
  assert.deepEqual([wrong.start, wrong.end, wrong.val], ['2025-01-01', '2025-12-31', 1157000000000]);
  // As it was in spring, with the annual report as the newest one.
  const { recent } = submissions.filings;
  const annual = recent.form.indexOf('10-K');
  for (const column of Object.values(recent)) column.splice(0, annual);
  const result = secResults(submissions, facts, '2026-05-01');
  assert.deepEqual([result.months, result.end, result.netIncome, result.filed], [12, '2025-12-31', 1159000000, '2026-02-25']);
});

test('results are shown for 200 days after a quarter and 460 days after a year', () => {
  assert.ok(results('NVDA', '2027-05-13'));
  assert.equal(results('NVDA', '2027-05-14'), null);
  assert.ok(results('AVGO', '2028-02-04'));
  assert.equal(results('AVGO', '2028-02-05'), null);
});

test('an amended report counts when it holds figures', () => {
  const { submissions, facts } = copy(REAL.NVDA);
  const { recent } = submissions.filings;
  const amended = { accessionNumber: '0001045810-26-000200', filingDate: '2026-12-20', reportDate: '2026-10-25', form: '10-Q/A', items: '', isXBRL: 1, primaryDocument: 'a.htm' };
  for (const [name, column] of Object.entries(recent)) column.unshift(amended[name]);
  assert.equal(secResults(submissions, facts, TODAY).netIncome, 65287000000); // without figures of its own
  for (const { units } of Object.values(facts.facts['us-gaap'])) {
    units.USD.push(...units.USD.filter(({ accn }) => accn === '0001045810-26-000101').map(entry => ({ ...entry, accn: amended.accessionNumber, val: entry.val - 1_000_000_000 })));
  }
  const result = secResults(submissions, facts, TODAY);
  assert.deepEqual([result.netIncome, result.netIncomeYearAgo, result.filed], [64287000000, 30910000000, '2026-12-20']);
  assert.match(result.url, /000104581026000200\/a\.htm$/);
});

test('the quarter of last year does not pass for the newest one', () => {
  // A report whose figures of this year are missing, or stand under a name that is not known.
  const { submissions, facts } = copy(REAL.NVDA);
  for (const { units } of Object.values(facts.facts['us-gaap'])) units.USD = units.USD.filter(({ end }) => end !== '2026-10-25');
  assert.ok(facts.facts['us-gaap'].NetIncomeLoss.units.USD.some(({ end }) => end === '2025-10-26'));
  assert.equal(secResults(submissions, facts, '2026-04-01'), null);
});

test('two different amounts for one figure in a report make it unknown', () => {
  const { submissions, facts } = copy(REAL.NVDA);
  const { USD } = facts.facts['us-gaap'].NetIncomeLoss.units;
  USD.push({ ...USD.find(({ accn, start }) => accn === '0001045810-26-000101' && start === '2026-07-27'), val: 1 });
  const result = secResults(submissions, facts, TODAY);
  assert.deepEqual([result.netIncome, result.netIncomeYearAgo, result.revenue], [null, null, 115844000000]);
});

test('broken answers give null', () => {
  const { submissions, facts } = REAL.NVDA;
  for (const odd of [null, {}, { facts: {} }, { facts: { 'us-gaap': {} } }, { facts: { 'us-gaap': { Revenues: null, NetIncomeLoss: { units: { USD: 'x' } } } } }]) {
    assert.equal(secResults(submissions, odd, TODAY), null);
  }
  for (const odd of [null, {}, { filings: {} }, { filings: { recent: { form: ['10-Q'] } } }]) {
    assert.equal(secResults(odd, facts, TODAY), null);
    assert.equal(secFilings(odd, TODAY), null);
  }
});

// --- The revenue of a whole company ---------------------------------------------------------------

const CONTRACTS = 'RevenueFromContractWithCustomerExcludingAssessedTax';
const WITH_TAX = 'RevenueFromContractWithCustomerIncludingAssessedTax';
const inMillions = values => Object.fromEntries(Object.entries(values).map(([tag, value]) => [tag, value * 1e6]));
const tagOf = values => revenueTag(inMillions(values));

test('a single amount is the revenue, unless the report has a larger one of another kind', () => {
  assert.equal(tagOf({ Revenues: 100 }), 'Revenues');
  assert.equal(tagOf({ [CONTRACTS]: 100, CostOfRevenue: 120, BusinessAcquisitionsProFormaRevenue: 130 }), CONTRACTS);
  assert.equal(tagOf({ [WITH_TAX]: 100 }), WITH_TAX);
  assert.equal(tagOf({ Revenues: 100, [CONTRACTS]: 100 }), 'Revenues');
  assert.equal(tagOf({ [CONTRACTS]: 4.4, OperatingLeaseLeaseIncome: 381 }), null);
  assert.equal(tagOf({ [CONTRACTS]: 1299.1, RegulatedOperatingRevenue: 1349.4 }), null);
  assert.equal(tagOf({ NetIncomeLoss: 5 }), null);
});

test('of different amounts the one counts that the accounts prove', () => {
  const differing = { Revenues: 5205, [CONTRACTS]: 4559 };
  assert.equal(tagOf(differing), null);
  // Cost and gross profit.
  assert.equal(tagOf({ ...differing, CostOfGoodsAndServicesSold: 2663, GrossProfit: 1896 }), CONTRACTS);
  // All expenses and the operating income, or the income before taxes.
  assert.equal(tagOf({ ...differing, CostsAndExpenses: 4300, OperatingIncomeLoss: 905 }), 'Revenues');
  assert.equal(tagOf({ ...differing, CostsAndExpenses: 4300, IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest: 259 }), CONTRACTS);
  // Cost, selling expenses and the operating income, as at Walmart.
  assert.equal(tagOf({ ...differing, CostOfRevenue: 4000, SellingGeneralAndAdministrativeExpense: 1000, OperatingIncomeLoss: 205 }), 'Revenues');
  // Contracts and the rest, which can be a loss.
  assert.equal(tagOf({ Revenues: 6567, [CONTRACTS]: 7079, RevenueNotFromContractWithCustomer: -512 }), 'Revenues');
  // Rounded to millions, a sum can be off by one.
  assert.equal(tagOf({ ...differing, CostsAndExpenses: 4300, OperatingIncomeLoss: 904 }), 'Revenues');
  assert.equal(tagOf({ ...differing, CostsAndExpenses: 4300, OperatingIncomeLoss: 895 }), null);
  // Two proofs for two amounts settle nothing.
  assert.equal(tagOf({ ...differing, CostsAndExpenses: 4300, OperatingIncomeLoss: 905, CostOfRevenue: 2663, GrossProfit: 1896 }), null);
});

// --- Filings --------------------------------------------------------------------------------------

test('the filings of real companies: a report or results first, at most two, newest first', () => {
  const shown = ticker => secFilings(REAL[ticker].submissions, TODAY).map(({ date, title }) => `${date} ${title}`);
  // NVIDIA also had three 8-K about its executives and a notice of a late report in these weeks.
  assert.deepEqual(shown('NVDA'), ['2026-12-09 분기 보고서(10-Q)', '2026-11-17 실적 발표(8-K)']);
  assert.deepEqual(shown('DIS'), ['2026-11-17 연간 보고서(10-K)', '2026-11-17 실적 발표(8-K)']);
  assert.deepEqual(shown('MDLN'), ['2026-11-18 중요 계약 체결(8-K)']);
  assert.deepEqual(shown('SYY')[0], '2026-12-16 상장폐지·상장기준 미달 통지 또는 상장 이전, 자산 인수·매각 완료 등(8-K)');
  assert.deepEqual(shown('ARM'), []); // a 6-K has no items
  assert.equal(secFilings(REAL.NVDA.submissions, TODAY)[1].url, 'https://www.sec.gov/Archives/edgar/data/1045810/000104581026000088/nvda-20261117.htm');
});

// Submissions with these filings: [form, date, items].
function submissionsWith(list) {
  const rows = list.map(([form, filingDate, items = ''], i) => ({
    accessionNumber: `0000000001-26-${String(i).padStart(6, '0')}`, filingDate, reportDate: '2026-09-30', form, items, isXBRL: 1, primaryDocument: `d${i}.htm`,
  }));
  return { cik: '0000000001', sic: '3674', tickers: ['ABC'], filings: { recent: Object.fromEntries(Object.keys(rows[0]).map(name => [name, rows.map(row => row[name])])) } };
}
const titles = list => secFilings(submissionsWith(list), TODAY).map(({ date, title }) => `${date} ${title}`);

test('only the chosen forms and items are shown, for 45 days', () => {
  assert.deepEqual(titles([
    ['4', '2026-12-23'], ['8-K', '2026-12-22', '7.01,9.01'], ['8-K/A', '2026-12-21', '5.02'], ['6-K', '2026-12-20'], ['10-K/A', '2026-12-19'],
    ['NT 10-Q', '2026-12-18'], ['424B5', '2026-12-17'], ['8-K', '2026-12-16', ''],
  ]), []);
  assert.deepEqual(titles([['10-Q', '2026-11-09']]), ['2026-11-09 분기 보고서(10-Q)']);
  assert.deepEqual(titles([['10-Q', '2026-11-08']]), []);
  assert.deepEqual(titles([['20-F', '2026-12-01'], ['40-F', '2026-12-02']]), ['2026-12-02 연간 보고서(40-F)', '2026-12-01 연간 보고서(20-F)']);
});

test('bankruptcy, delisting and withdrawn accounts are not pushed out by routine reports', () => {
  const routine = [['10-Q', '2026-12-10'], ['8-K', '2026-12-10', '2.02,9.01'], ['8-K', '2026-12-20', '5.02']];
  assert.deepEqual(titles(routine), ['2026-12-10 분기 보고서(10-Q)', '2026-12-10 실적 발표(8-K)']);
  assert.deepEqual(titles([...routine, ['8-K', '2026-11-20', '4.02']]), ['2026-12-10 분기 보고서(10-Q)', '2026-11-20 기존 재무제표를 신뢰할 수 없다는 통지(8-K)']);
  assert.match(titles([...routine, ['8-K', '2026-11-20', '1.03,9.01']])[1], /파산 또는 법정관리/);
});

test('a title names the weightiest two items, and one title of a day is shown once', () => {
  assert.deepEqual(titles([['8-K', '2026-12-01', '1.01,5.02,9.01']]), ['2026-12-01 중요 계약 체결, 임원·이사 선임·퇴임·보수(8-K)']);
  assert.deepEqual(titles([['8-K', '2026-12-01', '2.01,2.06,5.02']]), ['2026-12-01 중요한 자산 손상, 자산 인수·매각 완료 등(8-K)']);
  assert.deepEqual(titles([['8-K', '2026-12-01', '1.01'], ['8-K', '2026-12-01', '1.01'], ['8-K', '2026-11-30', '1.01']]), ['2026-12-01 중요 계약 체결(8-K)', '2026-11-30 중요 계약 체결(8-K)']);
});

test('the address of a filing leads to its document, or to its index', () => {
  const accessionNumber = '0001045810-26-000101';
  const folder = 'https://www.sec.gov/Archives/edgar/data/1045810/000104581026000101/';
  assert.equal(filingUrl('0001045810', { accessionNumber, primaryDocument: 'nvda-20261025.htm' }), `${folder}nvda-20261025.htm`);
  for (const primaryDocument of ['', undefined, '../x.htm', 'a b.htm', '"><script>', '/etc']) {
    assert.equal(filingUrl(1045810, { accessionNumber, primaryDocument }), `${folder}0001045810-26-000101-index.htm`);
  }
});

// --- Contact and company numbers ------------------------------------------------------------------

test('SEC_CONTACT has to look like an e-mail address', () => {
  assert.equal(secContact({ SEC_CONTACT: ' owner@example.com\n' }), 'owner@example.com');
  for (const SEC_CONTACT of [undefined, '', '  ', 'owner', 'owner@example', 'a b@example.com', 'x@example.com\r\nHost: y', '<x@example.com>', 'x@y@example.com']) {
    assert.equal(secContact({ SEC_CONTACT }), null, JSON.stringify(SEC_CONTACT));
  }
});

test('company numbers come from a complete list only', () => {
  assert.equal(parseTickers(tickerList())['BRK-B'], 1067983);
  for (const odd of [null, [], {}, { 0: { cik_str: 1, ticker: 'A' } }, 'x']) assert.equal(parseTickers(odd), null);
});

// --- The requests ---------------------------------------------------------------------------------

async function run(answers, { tickers = ['NVDA', 'BRK.B'], cache = null, spacingMs = 0, nowMs = NOW } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sec-'));
  const tickersFile = path.join(dir, 'cache', 'sec-tickers.json');
  const asked = [];
  const logs = [];
  const times = [];
  try {
    if (cache) {
      await mkdir(path.dirname(tickersFile), { recursive: true });
      await writeFile(tickersFile, JSON.stringify(cache));
    }
    const result = await readSecEdgar({
      tickers, contact: 'owner@example.com', today: TODAY, nowMs, tickersFile, spacingMs, log: line => logs.push(line),
      ask: async (url, options) => {
        await options.pace();
        times.push(performance.now());
        asked.push({ url, headers: options.headers });
        const answer = answers(url);
        if (answer instanceof Error) throw answer;
        return copy(answer);
      },
    });
    const stored = await readFile(tickersFile, 'utf8').then(JSON.parse, () => null);
    return { result, asked, logs, stored, times };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const failed = (host, status) => Object.assign(new Error(`${host}: HTTP ${status}`), { status });
test('readSecEdgar asks for both answers of a company, with the contact in the User-Agent', async () => {
  const { result, asked, logs, stored } = await run(secAnswer);
  assert.deepEqual(asked.map(({ url }) => url).sort(), [
    'https://data.sec.gov/api/xbrl/companyfacts/CIK0001045810.json', 'https://data.sec.gov/api/xbrl/companyfacts/CIK0001067983.json',
    'https://data.sec.gov/submissions/CIK0001045810.json', 'https://data.sec.gov/submissions/CIK0001067983.json',
    'https://www.sec.gov/files/company_tickers.json',
  ]);
  assert.ok(asked.every(({ headers }) => headers['User-Agent'] === 'singaseong-stocks owner@example.com'));
  assert.deepEqual(Object.keys(result).sort(), ['BRK.B', 'NVDA']);
  assert.equal(result.NVDA.results.netIncome, 65287000000);
  assert.equal(result['BRK.B'].filings.length, 2);
  assert.deepEqual(logs, ['[SEC] 2 companies, 2 with results, 4 filings']);
  assert.equal(stored.numbers.NVDA, 1045810);
  assert.ok(!JSON.stringify([result, logs, stored]).includes('owner@'));
});

test('the requests keep their distance', async () => {
  const { times } = await run(secAnswer, { spacingMs: 25 });
  for (let i = 1; i < times.length; i += 1) assert.ok(times[i] - times[i - 1] >= 20, `${times[i] - times[i - 1]} ms`);
});

test('the list of company numbers is kept for a week, and a day when a pick is missing', async () => {
  const day = 86_400_000;
  const cache = age => ({ version: 1, fetchedAt: new Date(NOW - age * day).toISOString(), numbers: { NVDA: 1045810, 'BRK-B': 1067983 } });
  const asksForList = async options => (await run(secAnswer, options)).asked.some(({ url }) => url.endsWith('company_tickers.json'));
  assert.equal(await asksForList({ cache: cache(6.9) }), false);
  assert.equal(await asksForList({ cache: cache(7.1) }), true);
  assert.equal(await asksForList({ cache: cache(0.9), tickers: ['CPT'] }), false);
  assert.equal(await asksForList({ cache: cache(1.1), tickers: ['CPT'] }), true);
  assert.equal(await asksForList({ cache: { ...cache(1), version: 0 } }), true);
  // An old list still serves when the SEC does not send a new one.
  for (const status of [0, 403]) {
    const old = await run(url => (url.endsWith('tickers.json') ? failed('www.sec.gov', status) : secAnswer(url)), { cache: cache(30) });
    assert.equal(old.result.NVDA.filings.length, 2, String(status));
  }
});

test('a company fails by itself, and what could not be asked is missing from the answer', async () => {
  const { result, logs } = await run(url => {
    if (url.includes('companyfacts/CIK0001067983')) return failed('data.sec.gov', 0);
    if (url.includes('companyfacts/CIK0000906345')) return failed('data.sec.gov', 404);
    return secAnswer(url);
  }, { tickers: ['NVDA', 'BRK.B', 'CPT', 'SYY', 'NEW'] });
  assert.ok(result.NVDA.results);
  assert.deepEqual([Object.keys(result['BRK.B']), result['BRK.B'].filings.length], [['filings'], 2]); // the figures were not answered
  assert.deepEqual(result.CPT, { filings: [], results: null }); // there are none
  assert.equal(result.SYY, undefined); // the real answer names no ticker
  assert.equal(result.NEW, undefined);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^\[SEC\] 5 companies, 1 with results, 4 filings; /);
  for (const part of ['no company number (NEW)', 'the answer is about another company (SYY)', 'data.sec.gov: HTTP 0 (BRK.B)']) assert.ok(logs[0].includes(part), logs[0]);
});

test('a list of company numbers or filings that is not complete is no answer', async () => {
  const short = await run(url => (url.endsWith('company_tickers.json') ? { 0: { cik_str: 1045810, ticker: 'NVDA', title: 'NVIDIA CORP' } } : secAnswer(url)));
  assert.deepEqual([short.result, short.stored], [{}, null]);
  assert.deepEqual(short.logs, ['[SEC] left out: the list of company numbers is not complete']);
  const { result, logs } = await run(url => { const answer = secAnswer(url); return url.includes('/submissions/CIK0001045810') ? { ...answer, filings: {} } : answer; });
  assert.deepEqual(Object.keys(result), ['BRK.B']);
  assert.match(logs[0], /; the answer has no filings \(NVDA\)$/);
});

test('after a refusal nothing more is asked', async () => {
  const first = await run(() => failed('www.sec.gov', 403));
  assert.deepEqual([first.result, first.asked.length], [{}, 1]);
  assert.match(first.logs[0], /^\[SEC\] left out: www\.sec\.gov: HTTP 403\. .*check SEC_CONTACT$/);
  const later = await run(url => (url.endsWith('tickers.json') ? tickerList() : failed('data.sec.gov', 429)), { tickers: ['NVDA', 'BRK.B', 'CPT', 'SYY'] });
  assert.deepEqual(later.result, {});
  assert.deepEqual(later.logs, ['[SEC] 4 companies, 0 with results, 0 filings; data.sec.gov: HTTP 429 (NVDA BRK.B CPT SYY)']);
  assert.ok(later.asked.length <= 4, `${later.asked.length} requests`); // the list and at most three that were under way
});

test('without US companies nothing is asked', async () => {
  const { asked, logs } = await run(secAnswer, { tickers: [] });
  assert.deepEqual([asked, logs], [[], []]);
});
