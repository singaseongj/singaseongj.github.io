/**
 * Writes data/company-facts.json: what the Korea Exchange and the companies themselves have published about the picks
 * on stocks.html. It is shown next to a pick and has no part in its score or in the choice of the picks.
 *
 *   node fetchCompanyFacts.js
 *
 * The companies are all picks of recommendations.json and aiselected.json. Both files are only read. Three sources:
 *   marks             warnings of the Korea Exchange, such as 관리종목. No key (src/data/exchangeMarks.js).
 *   results, filings  of Korean companies from OpenDART, with DART_API_KEY (src/data/dart.js), and of US companies from
 *                     the SEC, with a contact address in SEC_CONTACT (src/data/secEdgar.js).
 *
 * Output: { lastUpdated, marksDate, companies: { "140410.KQ": { marks, results, filings }, ... } }.
 *   marks      a list of names, [] when the exchange has put no warning on the stock, null when that is not known
 *              (always for a US stock). marksDate is the day they hold for.
 *   results    the newest reported quarter or year with the same period a year before, or null.
 *   filings    at most two of the last weeks, newest first. [] when there is none, null when that is not known.
 *
 * The sources fail separately. What a source could not be asked for keeps what an earlier run stored, with its own date
 * and only for as long as it would be shown anyway. An unknown figure is null, never 0.
 *
 * Environment:
 *   DART_API_KEY, SEC_CONTACT  a source without its setting is left out
 *   COMPANY_FACTS_OUT          output path (default data/company-facts.json)
 *   COMPANY_FACTS_BUDGET_MS    milliseconds that all requests may take together (90000 by default)
 *
 * Exits with 0 when the file was written. Without recommendations.json there are no picks: the script exits with 1 and
 * leaves the file as it is.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isInWindow, isShownResult } from './src/data/companyReports.js';
import { dartKey, DART_CODES_FILE, DART_WINDOW_DAYS, readDart } from './src/data/dart.js';
import { marketOf, marksOf, readStockFiles } from './src/data/exchangeMarks.js';
import { exchangeDate, KOREA } from './src/data/indexCloses.js';
import { US_SYMBOL_PATTERN } from './src/data/indexSources.js';
import { plainTicker } from './src/data/leaderReasons.js';
import { budgetSetting } from './src/data/naverStock.js';
import { redactSecrets } from './src/data/quotes.js';
import { request } from './src/data/requests.js';
import { readSecEdgar, secContact, SEC_TICKERS_FILE, SEC_WINDOW_DAYS } from './src/data/secEdgar.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_BUDGET_MS = 90_000;

// The ending of a ticker of aiselected.json, which writes it without one.
const TICKER_ENDINGS = Object.freeze({ KOSPI: '.KS', KOSDAQ: '.KQ' });

const text = value => (typeof value === 'string' && value.trim() ? value.trim() : null);
// "2026-12-24T17:05:12+09:00", the form of the other data files.
const seoulTime = ms => `${new Date(ms + 9 * 3_600_000).toISOString().slice(0, 19)}+09:00`;

/** Every pick of both files by its ticker as recommendations.json writes it: Map(ticker → { name, sector }). */
export function companiesOf(recommendations, selection) {
  const companies = new Map();
  const add = (ticker, name, sector) => {
    if (!marketOf(ticker) && !US_SYMBOL_PATTERN.test(ticker)) return;
    const known = companies.get(ticker);
    companies.set(ticker, { name: known?.name ?? text(name), sector: known?.sector ?? text(sector) });
  };
  const items = list => (Array.isArray(list) ? list : []);
  for (const market of Object.values(recommendations ?? {})) {
    for (const item of [...items(market?.safe), ...items(market?.aggressive)]) add(item?.ticker, item?.name, item?.sector);
  }
  for (const item of [...items(selection?.korean_market), ...items(selection?.new_york_market)]) {
    add(`${plainTicker(item?.ticker)}${TICKER_ENDINGS[item?.exchange] ?? ''}`, item?.company_name);
  }
  return companies;
}

/**
 * request() of src/data/requests.js within a time budget for the whole run. What was not asked when it ends counts as not
 * asked. The option `pace` is a function that every single request waits for, a second try too, and `redirect` is the one
 * of fetch.
 */
export function createAsk({ fetchImpl, budgetMs }) {
  const budget = AbortSignal.timeout(Math.round(budgetMs));
  const ask = (url, { pace, redirect, ...options } = {}) => request(url, {
    ...options,
    tries: budget.aborted ? 1 : options.tries,
    fetchImpl: async (address, init) => {
      if (!budget.aborted) await pace?.(); // what is left after the end does not wait for its turn
      budget.throwIfAborted();
      return fetchImpl(address, { ...init, redirect, signal: AbortSignal.any([init.signal, budget]) });
    },
  });
  return { ask, isOver: () => budget.aborted };
}

// Results and filings of one company: the answer of its source, or what is stored when the source could not be asked.
function reportsOf(answer, stored, { today, windowDays }) {
  const storedFilings = Array.isArray(stored?.filings) ? stored.filings.filter(filing => isInWindow(filing, today, windowDays)) : [];
  return {
    results: answer?.results !== undefined ? answer.results : isShownResult(stored?.results, today) ? stored.results : null,
    // Without a filing that is still in the window nothing is known: there can be new ones.
    filings: answer?.filings ?? (storedFilings.length ? storedFilings : null),
  };
}

// One line for the log: the files, how many companies, how many warnings and which.
function describeMarks({ files, problems, marks, companies }) {
  const korean = Object.entries(marks).filter(([ticker]) => marketOf(ticker));
  const name = ticker => `${companies.get(ticker)?.name ?? ''} ${ticker}`.trim();
  const marked = korean.filter(([, list]) => list?.length).map(([ticker, list]) => `${name(ticker)} ${list.join(', ')}`);
  const unknown = korean.filter(([, list]) => list === null).map(([ticker]) => name(ticker));
  return [
    `[marks] ${Object.entries(files).map(([market, file]) => `${market} ${file?.date ?? 'not read'}`).join(', ')}`,
    `${korean.length} Korean companies`,
    `${marked.length} with a warning${marked.length ? ` (${marked.join('; ')})` : ''}`,
    ...(unknown.length ? [`${unknown.length} not known (${unknown.join('; ')})`] : []),
    ...problems,
  ].join(', ');
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    throw new Error(`${path.basename(file)} cannot be read: ${error.code === 'ENOENT' ? 'no such file' : error.message}`, { cause: error });
  }
}

/** Makes the file and returns its content. The options are for tests. */
export async function writeCompanyFacts({
  root = ROOT, env = process.env, fetchImpl = globalThis.fetch, now = () => Date.now(), log = console.log,
} = {}) {
  const outFile = env.COMPANY_FACTS_OUT?.trim() ? path.resolve(env.COMPANY_FACTS_OUT.trim()) : path.join(root, 'data', 'company-facts.json');
  const recommendations = await readJson(path.join(root, 'recommendations.json'));
  const selection = await readJson(path.join(root, 'aiselected.json')).catch(error => log(`Without the AI list: ${error.message}`));
  const companies = companiesOf(recommendations, selection);
  if (!companies.size) throw new Error('recommendations.json has no picks');
  const stored = await readJson(outFile).catch(() => null);

  const nowMs = now();
  const today = exchangeDate(nowMs, KOREA);
  const key = dartKey(env);
  const contact = secContact(env);
  // The key is in the address of a request and the contact in its header. Neither belongs in a log.
  const say = message => log([key, contact].filter(Boolean).reduce((line, secret) => line.replaceAll(secret, 'REDACTED'), redactSecrets(message)));
  const budgetMs = budgetSetting('COMPANY_FACTS_BUDGET_MS', DEFAULT_BUDGET_MS, env);
  const { ask, isOver } = createAsk({ fetchImpl, budgetMs });

  const tickers = [...companies.keys()];
  const korean = tickers.filter(ticker => marketOf(ticker));
  const american = tickers.filter(ticker => !marketOf(ticker));
  const problems = [];
  const [files, dart, sec] = await Promise.all([
    readStockFiles({ ask, today, log: problem => problems.push(problem) }),
    key ? readDart({
      tickers: korean,
      sectors: Object.fromEntries(korean.map(ticker => [ticker, companies.get(ticker).sector])),
      ask, key, today, nowMs, codesFile: path.join(root, DART_CODES_FILE), log: say,
    }) : {},
    contact ? readSecEdgar({
      tickers: american, ask, contact, today, nowMs, tickersFile: path.join(root, SEC_TICKERS_FILE), log: say,
    }) : {},
  ]);

  const { marksDate, marks } = marksOf(tickers, files, stored, today);
  say(describeMarks({ files, problems, marks, companies }));
  if (!key) say('[DART] left out: DART_API_KEY is not set');
  if (!contact) say(`[SEC] left out: SEC_CONTACT is ${env.SEC_CONTACT?.trim() ? 'no e-mail address' : 'not set'}`);
  if (isOver()) say(`The time for all requests (${Math.round(budgetMs / 1000)} s) was used up. What was left counts as not asked.`);

  const facts = {
    lastUpdated: seoulTime(nowMs),
    marksDate,
    companies: Object.fromEntries(tickers.map(ticker => {
      const isKorean = marketOf(ticker) !== null;
      const reports = reportsOf(isKorean ? dart[ticker] : sec[ticker], stored?.companies?.[ticker], {
        today, windowDays: isKorean ? DART_WINDOW_DAYS : SEC_WINDOW_DAYS,
      });
      return [ticker, { marks: marks[ticker], ...reports }];
    })),
  };
  // A temporary file and a rename: a crash never leaves half a file.
  await mkdir(path.dirname(outFile), { recursive: true });
  const temporary = `${outFile}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(facts, null, 2)}\n`, 'utf8');
  await rename(temporary, outFile);
  say(`Wrote ${path.basename(outFile)} with ${tickers.length} companies.`);
  return facts;
}

// Run only when executed directly, so importing this module has no side effects.
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  writeCompanyFacts().catch(error => {
    console.error(redactSecrets(error.message || error));
    process.exitCode = 1;
  });
}
