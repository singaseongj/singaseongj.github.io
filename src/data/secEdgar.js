// src/data/secEdgar.js
// Results and filings of US companies from the SEC (EDGAR), for fetchCompanyFacts.js.
//
//   company numbers (CIK)  https://www.sec.gov/files/company_tickers.json
//   filings                https://data.sec.gov/submissions/CIK{10 digits}.json
//   reported figures       https://data.sec.gov/api/xbrl/companyfacts/CIK{10 digits}.json
//
// There is no key, but the SEC wants a contact address in the User-Agent (SEC_CONTACT). Without one nothing is asked.
//
// Results: the figures come from one report only, the newest one of the filings list. Its accession number picks them
// out of the company facts, together with the ones it gives for the same period a year before. So both are on the same
// footing, and an old period is never passed off as the newest. The facts of 517 companies of the S&P 500 and the
// NASDAQ 100 on 2026-12-24 showed why:
//   - For 32 of them, most of them utilities and REITs, the facts lack the newest report. Those of the Southern
//     Company ended in March. The results are null then.
//   - Proxy statements hold facts too. Medline's gives a net income of 1,157,000,000,000 dollars, a thousand times
//     too much.
//   - PDD reports in yuan and adds a convenience translation into dollars for the last year only. It, ASML (euros) and
//     three companies that report under IFRS have no results here.
import path from 'node:path';
import {
  chooseFilings, companyNumbers, daysBetween, describeProblems, isDay, isInWindow, isShownResult, mapLimit,
} from './companyReports.js';

const TICKERS_URL = 'https://www.sec.gov/files/company_tickers.json';
export const SEC_TICKERS_FILE = path.join('data', 'cache', 'sec-tickers.json');
// Filings are shown for this many days.
export const SEC_WINDOW_DAYS = 45;
// The SEC allows 10 requests a second. These are at most 5, also when a timer is a little early.
const MAX_AT_A_TIME = 3;
const REQUEST_SPACING_MS = 220;
// A list with fewer companies is not complete: there are about 10,000.
const MIN_TICKERS = 3000;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The contact address in SEC_CONTACT, or null when it does not look like an e-mail address. */
export function secContact(env = process.env) {
  const contact = String(env?.SEC_CONTACT ?? '').trim();
  return /^[\w.%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(contact) ? contact : null;
}

// The SEC writes a share class with a hyphen: BRK.B is BRK-B there.
const secTicker = ticker => ticker.toUpperCase().replaceAll('.', '-');

// ---------- Company numbers ----------

/** Company numbers by ticker from company_tickers.json, or null when it is not a complete list. */
export function parseTickers(json) {
  if (!isObject(json)) return null;
  const ciks = Object.fromEntries(Object.values(json)
    .filter(entry => typeof entry?.ticker === 'string' && entry.ticker && Number.isInteger(entry.cik_str) && entry.cik_str > 0)
    .map(entry => [entry.ticker.toUpperCase(), entry.cik_str]));
  return Object.keys(ciks).length >= MIN_TICKERS ? ciks : null;
}

// ---------- Filings ----------

/** The recent filings in an answer of submissions as a list of objects, newest first, or null when it is not one. */
export function filingsOf(submissions) {
  const recent = submissions?.filings?.recent;
  const names = ['accessionNumber', 'filingDate', 'reportDate', 'form', 'items', 'isXBRL', 'primaryDocument'];
  if (!isObject(recent) || !names.every(name => Array.isArray(recent[name]) && recent[name].length === recent.form.length)) return null;
  return recent.form
    .map((form, i) => Object.fromEntries(names.map(name => [name, recent[name][i]])))
    .filter(filing => /^\d{10}-\d{2}-\d{6}$/.test(filing.accessionNumber) && isDay(filing.filingDate));
}

/** The address of the main document of a filing, or of its index page when the document has no plain name. */
export function filingUrl(cik, { accessionNumber, primaryDocument }) {
  const folder = `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accessionNumber.replaceAll('-', '')}`;
  const isPlain = typeof primaryDocument === 'string' && /^[\w-][\w./-]*$/.test(primaryDocument) && !primaryDocument.includes('..');
  return `${folder}/${isPlain ? primaryDocument : `${accessionNumber}-index.htm`}`;
}

const REPORT_TITLES = Object.freeze({
  '10-Q': '분기 보고서', '10-K': '연간 보고서', '20-F': '연간 보고서', '40-F': '연간 보고서',
});

// The items of an 8-K that are shown, after the SEC's own names for them. An item covers several events, and the filing
// does not say which one it is: 5.02 can be a new director or a pay plan, 3.01 a missed listing rule or a move to another
// exchange. So the title names them all. The first of two items in a filing is the one that stands first here.
const ITEMS = Object.freeze([
  ['2.02', '실적 발표'],
  ['1.03', '파산 또는 법정관리'],
  ['4.02', '기존 재무제표를 신뢰할 수 없다는 통지'],
  ['3.01', '상장폐지·상장기준 미달 통지 또는 상장 이전'],
  ['5.01', '지배권 변동'],
  ['2.06', '중요한 자산 손상'],
  ['2.05', '사업 철수·처분 비용'],
  ['1.05', '중대한 사이버보안 사고'],
  ['4.01', '회계감사인 변경'],
  ['1.02', '중요 계약 종료'],
  ['2.01', '자산 인수·매각 완료'],
  ['1.01', '중요 계약 체결'],
  ['5.02', '임원·이사 선임·퇴임·보수'],
]);
const MAX_ITEMS_IN_TITLE = 2;
// These go before everything else: a routine report must not push them out of the two places.
const URGENT_ITEMS = Object.freeze(['1.03', '3.01', '4.02']);

// A filing with its title and its group for chooseFilings, or null when it is not one of those to show.
function shownFiling(cik, filing) {
  const base = { date: filing.filingDate, url: filingUrl(cik, filing) };
  if (Object.hasOwn(REPORT_TITLES, filing.form)) return { ...base, title: `${REPORT_TITLES[filing.form]}(${filing.form})`, group: 1 };
  if (filing.form !== '8-K') return null;
  const items = String(filing.items ?? '').split(',').map(item => item.trim());
  const shown = ITEMS.filter(([item]) => items.includes(item));
  if (!shown.length) return null;
  const names = shown.slice(0, MAX_ITEMS_IN_TITLE).map(([, name]) => name).join(', ');
  const group = shown.some(([item]) => URGENT_ITEMS.includes(item)) ? 0 : shown[0][0] === '2.02' ? 1 : 2;
  return { ...base, title: `${names}${shown.length > MAX_ITEMS_IN_TITLE ? ' 등' : ''}(8-K)`, group };
}

/** The filings of the last 45 days to show, or null when the answer has no list of filings. */
export function secFilings(submissions, today) {
  const filings = filingsOf(submissions);
  return filings && chooseFilings(filings
    .map(filing => shownFiling(submissions.cik, filing))
    .filter(filing => filing && isInWindow(filing, today, SEC_WINDOW_DAYS)));
}

// ---------- Results ----------

// The length of the period that a report is about. 10-KT and 10-QT cover a change of the fiscal year: they can be the
// newest report, but hold no usual period. Some foreign companies report their quarters in a 6-K.
const MONTHS_OF_FORM = Object.freeze({
  '10-Q': 3, '10-QT': 3, '6-K': 3, '10-K': 12, '10-KT': 12, '20-F': 12, '40-F': 12,
});
const DAYS_OF_MONTHS = Object.freeze({ 3: [80, 100], 12: [350, 380] });
// A quarter can end on another day than the report says, or than a year before (52 and 53 weeks).
const MAX_DAYS_OFF = 10;

// The first one that a report has. Some use only the last, such as Booking and Viatris.
const NET_INCOME_TAGS = Object.freeze(['NetIncomeLoss', 'ProfitLoss', 'NetIncomeLossAvailableToCommonStockholdersBasic']);
const TOTAL_REVENUE_TAGS = Object.freeze(['Revenues', 'RegulatedAndUnregulatedOperatingRevenue']);
const CONTRACT_REVENUE_TAGS = Object.freeze([
  'RevenueFromContractWithCustomerExcludingAssessedTax', 'RevenueFromContractWithCustomerIncludingAssessedTax', 'SalesRevenueNet',
]);
const MAIN_TAGS = Object.freeze([...NET_INCOME_TAGS, ...TOTAL_REVENUE_TAGS, ...CONTRACT_REVENUE_TAGS]);
const COST_TAGS = Object.freeze(['CostOfRevenue', 'CostOfGoodsAndServicesSold']);
const EXPENSE_TAGS = Object.freeze(['CostsAndExpenses', 'OperatingExpenses', 'OperatingCostsAndExpenses', 'BenefitsLossesAndExpenses']);
const PRETAX_TAGS = Object.freeze([
  'IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest',
  'IncomeLossFromContinuingOperationsBeforeIncomeTaxesMinorityInterestAndIncomeLossFromEquityMethodInvestments',
]);

// Banks, lenders, brokers, insurers and their agents (SIC 6000 to 6499) and investment companies. Their revenue tags
// mean different things. A REIT (6798) has ordinary revenue.
function isFinancial(sic) {
  const code = Number(sic);
  return (code >= 6000 && code < 6500) || code === 6770 || code === 6799;
}

/**
 * The amounts in dollars that one report gives for periods of `months` months, by the last day of the period:
 * Map(end → { start, values: { tag: amount } }). A tag with two different amounts for one period is left out.
 * null when the report gives its income or revenue in another currency too: the dollars are a translation then.
 */
function periodsOf(facts, accessionNumber, months) {
  const [least, most] = DAYS_OF_MONTHS[months];
  const periods = new Map();
  const contradicting = [];
  for (const [tag, fact] of Object.entries(facts)) {
    for (const [unit, entries] of Object.entries(fact?.units ?? {})) {
      if (!/^[A-Z]{3}$/.test(unit) || !Array.isArray(entries)) continue;
      for (const { accn, start, end, val } of entries) {
        if (accn !== accessionNumber || !Number.isFinite(val)) continue;
        const days = daysBetween(start, end) + 1;
        if (!(days >= least && days <= most)) continue;
        if (unit !== 'USD') {
          if (MAIN_TAGS.includes(tag)) return null;
          continue;
        }
        if (!periods.has(end)) periods.set(end, { start, values: {} });
        const { values } = periods.get(end);
        if (Object.hasOwn(values, tag) && values[tag] !== val) contradicting.push([values, tag]);
        values[tag] = val;
      }
    }
  }
  for (const [values, tag] of contradicting) delete values[tag];
  return periods;
}

/**
 * The tag that holds the revenue of the whole company in one period, or null when that is not certain.
 *
 * Several tags can have an amount, and none of them is always the total. Revenue from contracts can be a small part of it
 * (rents and interest are not in it), or more than it (losses on hedges are not in it). "Revenues" can be gross of sales
 * between the segments (Republic Services). The amount "including assessed tax" holds excise taxes, which are not part
 * of the published net sales (Brown-Forman). So when they differ, the accounts have to decide: an amount is taken when it
 * equals costs plus profit in the same report. A single amount of revenue from contracts is taken unless the report has a
 * larger revenue of another kind (rents, regulated revenue).
 */
export function revenueTag(values) {
  const present = [...TOTAL_REVENUE_TAGS, ...CONTRACT_REVENUE_TAGS].filter(tag => Number.isFinite(values[tag]));
  if (!present.length) return null;
  // Many reports round to millions, so a sum can be off by one or two.
  const same = (a, b) => Math.abs(a - b) <= Math.max(0.0005 * Math.abs(b), Math.min(0.005 * Math.abs(b), 2_000_000));
  const sums = (...lists) => lists.reduce((totals, tags) => totals.flatMap(total => tags
    .filter(tag => Number.isFinite(values[tag])).map(tag => total + values[tag])), [0]);
  if (present.every(tag => same(values[tag], values[present[0]]))) {
    const isTotal = TOTAL_REVENUE_TAGS.includes(present[0]);
    const larger = Object.entries(values).some(([tag, value]) => /(?:Revenues?|LeaseIncome)$/.test(tag) && !/Cost|ProForma/.test(tag)
      && value > values[present[0]] && !same(value, values[present[0]]));
    return isTotal || !larger ? present[0] : null;
  }
  const totals = [
    ...sums(COST_TAGS, ['GrossProfit']),
    ...sums(EXPENSE_TAGS, ['OperatingIncomeLoss', ...PRETAX_TAGS, ...NET_INCOME_TAGS]),
    ...sums(COST_TAGS, ['SellingGeneralAndAdministrativeExpense'], ['OperatingIncomeLoss']),
    ...sums(CONTRACT_REVENUE_TAGS, ['RevenueNotFromContractWithCustomer']),
  ];
  const proven = present.filter(tag => totals.some(total => same(total, values[tag])));
  return proven.length && proven.every(tag => same(values[tag], values[proven[0]])) ? proven[0] : null;
}

// The figures of one report, or null when the facts do not hold them.
function resultFromReport(submissions, facts, report, today) {
  const months = MONTHS_OF_FORM[report.form.replace(/\/A$/, '')];
  const periods = periodsOf(facts, report.accessionNumber, months);
  if (!periods) return null;
  const end = [...periods].filter(([, { values }]) => MAIN_TAGS.some(tag => Object.hasOwn(values, tag)))
    .map(([day]) => day).sort().at(-1);
  // A 6-K gives the day of the quarter as the day of the report only sometimes.
  if (!end || (report.form !== '6-K' && Math.abs(daysBetween(end, report.reportDate)) > MAX_DAYS_OFF)) return null;

  const { start, values } = periods.get(end);
  const yearsAgo = [...periods].map(([day, period]) => ({ off: Math.abs(daysBetween(day, end) - 365), values: period.values }))
    .filter(({ off }) => off <= MAX_DAYS_OFF).sort((a, b) => a.off - b.off);
  const now = tag => (tag ? values[tag] : null);
  const yearAgo = tag => yearsAgo.find(period => Object.hasOwn(period.values, tag))?.values[tag] ?? null;

  const income = NET_INCOME_TAGS.find(tag => Object.hasOwn(values, tag)) ?? null;
  const revenue = isFinancial(submissions.sic) ? null : revenueTag(values);
  const result = {
    start, end, months, currency: 'USD',
    revenue: now(revenue), revenueYearAgo: yearAgo(revenue),
    operatingIncome: null, operatingIncomeYearAgo: null,
    netIncome: now(income), netIncomeYearAgo: yearAgo(income),
    debtRatio: null,
    filed: report.filingDate,
    url: filingUrl(submissions.cik, report),
  };
  return isShownResult(result, today) ? result : null;
}

/**
 * The newest reported quarter, or year when the annual report is newer, from the answers of submissions and companyfacts.
 * null when the facts do not have the newest report yet, or have it in another currency than dollars.
 */
export function secResults(submissions, companyFacts, today) {
  const facts = companyFacts?.facts?.['us-gaap'];
  const filings = filingsOf(submissions);
  if (!isObject(facts) || !filings) return null;
  const reports = filings
    .filter(({ form, reportDate }) => Object.hasOwn(MONTHS_OF_FORM, String(form).replace(/\/A$/, '')) && isDay(reportDate));
  const newest = reports.filter(({ form }) => !form.startsWith('6-K')).map(({ reportDate }) => reportDate).sort().at(-1) ?? '';
  // Most 6-K hold no figures, so one counts only when it has some that are newer than the last regular report.
  for (const report of reports.filter(({ form, isXBRL, filingDate }) => form === '6-K' && isXBRL && filingDate > newest)) {
    const result = resultFromReport(submissions, facts, report, today);
    if (result && result.end > newest) return result;
  }
  // An amended report comes before the first one. It often holds no figures.
  for (const report of reports.filter(({ form, reportDate }) => !form.startsWith('6-K') && reportDate === newest)) {
    const result = resultFromReport(submissions, facts, report, today);
    if (result) return result;
  }
  return null;
}

// ---------- The run ----------

/**
 * Results and filings of US companies by ticker: { AMZN: { results, filings } }. What is left out of the answer could not
 * be asked. `results` is null when there is nothing to show, and `filings` is a list.
 *
 * ask is the one of createAsk (fetchCompanyFacts.js). It awaits the option `pace` before every single request, a second try
 * too, and passes `redirect` on to fetch.
 */
export async function readSecEdgar({
  tickers, ask, contact, today, nowMs, tickersFile = SEC_TICKERS_FILE, spacingMs = REQUEST_SPACING_MS, log = () => {},
}) {
  if (!tickers.length) return {};
  const headers = { 'User-Agent': `singaseong-stocks ${contact}`, Accept: 'application/json' };
  let nextAt = 0;
  const pace = async () => {
    const now = performance.now();
    const at = Math.max(now, nextAt);
    nextAt = at + spacingMs;
    if (at > now) await new Promise(resolve => { setTimeout(resolve, at - now); });
  };
  // After a refusal every further request to the host would only prolong the block. The two hosts refuse separately.
  const refusals = {};
  const getJson = async url => {
    const { host } = new URL(url);
    if (refusals[host]) throw refusals[host];
    try {
      // A redirect would take the contact address in the header to another host.
      return await ask(url, { headers, pace, redirect: 'error' });
    } catch (err) {
      if (err.status === 403 || err.status === 429) refusals[host] = err;
      throw err;
    }
  };

  let ciks;
  try {
    ciks = await companyNumbers({
      file: tickersFile, codes: tickers.map(secTicker), nowMs,
      load: async () => {
        const numbers = parseTickers(await getJson(TICKERS_URL));
        if (!numbers) throw new Error('the list of company numbers is not complete');
        return numbers;
      },
    });
  } catch (err) {
    log(`[SEC] left out: ${err.message}${err.status === 403 ? '. The SEC refuses clients without a contact address: check SEC_CONTACT' : ''}`);
    return {};
  }

  const answers = {};
  const problems = {}; // the tickers by what is wrong with them, for the log
  const note = (problem, ticker) => { (problems[problem] ??= []).push(ticker); };
  await mapLimit(tickers, MAX_AT_A_TIME, async ticker => {
    const cik = ciks[secTicker(ticker)];
    if (!cik) {
      note('no company number', ticker);
      return;
    }
    const file = `CIK${String(cik).padStart(10, '0')}.json`;
    try {
      const submissions = await getJson(`https://data.sec.gov/submissions/${file}`);
      const known = Array.isArray(submissions?.tickers) ? submissions.tickers.map(name => String(name).toUpperCase()) : [];
      if (!known.includes(secTicker(ticker)) || Number(submissions.cik) !== cik) throw new Error('the answer is about another company');
      const filings = secFilings(submissions, today);
      if (!filings) throw new Error('the answer has no filings');
      answers[ticker] = { filings };
      // 404 means that the company has no figures in this form.
      const companyFacts = await getJson(`https://data.sec.gov/api/xbrl/companyfacts/${file}`)
        .catch(err => { if (err.status === 404) return null; throw err; });
      answers[ticker].results = secResults(submissions, companyFacts, today);
    } catch (err) {
      note(err.message, ticker);
    }
  });
  const list = Object.values(answers);
  log([`[SEC] ${tickers.length} companies, ${list.filter(({ results }) => results).length} with results, `
    + `${list.reduce((sum, { filings }) => sum + filings.length, 0)} filings`, ...describeProblems(problems)].join('; '));
  return answers;
}
