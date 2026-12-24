// src/data/exchangeMarks.js
// The warnings that the Korea Exchange has put on a stock, such as 관리종목 or 투자주의환기종목 ("marks").
//
// The exchange has no list of them that a program may read. Korea Investment & Securities makes one file of all
// stocks for each market on every trading morning (about 07:35 in Seoul), with the designations of the exchange:
//   https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip and kosdaq_code.mst.zip, without a key
// The firm publishes the layout in koreainvestment/open-trading-api, stocks_info/kis_{kospi|kosdaq}_code_mst.py.
//
// A row has a fixed length in bytes: short code 9, standard code (ISIN) 12, name 40 (cp949), then a tail of 227
// (KOSPI) or 221 (KOSDAQ) with everything else. The columns below are offsets in the tail.
//
// A wrong warning harms a company, and a lost one looks like "no warning". So a file is used only when its layout
// is certainly the known one (parseStockFile), and what is not known is null, never an empty list.
import { daysBetween } from './companyReports.js';
import { unzip } from './zip.js';

const FILE_HOST = 'https://new.real.download.dws.co.kr/common/master/';
const HEAD_BYTES = 61;

/** The two files: the ending of a ticker, the name in the archive, the length of a tail and [offset, length] of its columns. */
export const STOCK_FILES = Object.freeze({
  KOSPI: Object.freeze({
    suffix: 'KS',
    file: 'kospi_code.mst',
    tailBytes: 227,
    columns: Object.freeze({
      group: [0, 2], overheated: [32, 1], basePrice: [41, 9], halted: [60, 1], liquidation: [61, 1], managed: [62, 1],
      alert: [63, 2], alertNotice: [65, 1], unfaithful: [66, 1], listed: [105, 8], marketValue: [212, 9],
    }),
  }),
  KOSDAQ: Object.freeze({
    suffix: 'KQ',
    file: 'kosdaq_code.mst',
    tailBytes: 221,
    columns: Object.freeze({
      group: [0, 2], overheated: [27, 1], attention: [30, 1], basePrice: [36, 9], halted: [55, 1], liquidation: [56, 1], managed: [57, 1],
      alert: [58, 2], alertNotice: [60, 1], unfaithful: [61, 1], listed: [100, 8], marketValue: [206, 9],
    }),
  }),
});

// The marks in the order in which they are shown, with the values of a column that mean them.
// Not shown: 투자주의 (alert 01), which holds for one day only, and every notice beforehand (alertNotice, overheated 1).
const MARKS = Object.freeze([
  { name: '정리매매', column: 'liquidation', values: ['Y'] },
  { name: '거래정지', column: 'halted', values: ['Y'] },
  { name: '관리종목', column: 'managed', values: ['Y'] },
  { name: '투자주의환기종목', column: 'attention', values: ['Y'] }, // KOSDAQ only
  { name: '투자위험종목', column: 'alert', values: ['03'] },
  { name: '투자경고종목', column: 'alert', values: ['02'] },
  { name: '불성실공시법인', column: 'unfaithful', values: ['Y'] },
  { name: '단기과열종목', column: 'overheated', values: ['2', '3'] },
]);
/** The names of all marks, in the order in which they are shown. */
export const MARK_NAMES = Object.freeze(MARKS.map(({ name }) => name));

// What a column can hold. The columns without a mark stand before, between and after those with one, and tell
// whether everything is still in its place.
const YES_OR_NO = /^[YN]$/;
const VALID = Object.freeze({
  group: /^[A-Z]{2}$/,
  overheated: /^[0-3]$/,
  attention: YES_OR_NO,
  basePrice: /^\d{9}$/,
  halted: YES_OR_NO,
  liquidation: YES_OR_NO,
  managed: YES_OR_NO,
  alert: /^0[0-3]$/,
  alertNotice: YES_OR_NO,
  unfaithful: YES_OR_NO,
  listed: /^(?:19|20)\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/,
  marketValue: /^\d{9}$/,
});
const FLAG_COLUMNS = Object.freeze([...new Set(MARKS.map(({ column }) => column)), 'alertNotice']);

const ORDINARY_SHARES = 'ST';
const MIN_ROWS = 500;
// A few odd rows can happen. More of them mean another layout.
const MAX_ODD_SHARE = 0.005;
// On 2026-12-24 the most frequent mark, 관리종목, stood on 9 % of the KOSDAQ shares and on 5 % of the KOSPI shares.
const MAX_MARKED_SHARE = 0.25;
// The same share holds for the largest companies, of which hardly any has a mark (then at most 1 of 100). A column that has
// come to mean something else, such as the members of an index or the shares that can be bought on credit, stands on most.
const LARGEST_COMPANIES = 100;
// Neither market is ever without one of these. A file without them has lost its designations.
const NEVER_ABSENT = Object.freeze(['거래정지', '관리종목', '투자주의환기종목']);

// The holidays around the lunar new year and 추석 can take ten days. A stored mark stands in for a few days only.
const MAX_FILE_AGE_DAYS = 12;
export const MAX_STORED_AGE_DAYS = 5;

/** The market of a Korean ticker ("140410.KQ" is KOSDAQ), or null for any other. */
export function marketOf(ticker) {
  const suffix = /^[0-9A-Z]{6}\.(K[SQ])$/.exec(ticker)?.[1];
  return Object.keys(STOCK_FILES).find(market => STOCK_FILES[market].suffix === suffix) ?? null;
}

/**
 * The marks of one market from its ZIP archive: { date, marks }, where marks is a Map from the short code to a list
 * of names, empty for a stock without a mark, or null for a row with a value that has no known meaning.
 * Throws with the reason when the file is too old or anything in it says that the layout is another one.
 */
export function parseStockFile(archive, market, today) {
  const { file, tailBytes, columns } = STOCK_FILES[market];
  const entry = unzip(archive).find(({ name }) => name.toLowerCase() === file);
  if (!entry) throw new Error(`no ${file} in the archive`);
  const date = entry.modified.slice(0, 10);
  const age = daysBetween(date, today);
  if (!(age >= 0 && age <= MAX_FILE_AGE_DAYS)) throw new Error(`the file is dated ${date}`);

  // The layout counts bytes. In latin1 a character is a byte, and only the name, which is not used, is not ASCII.
  const lines = entry.data.toString('latin1').split('\n').map(line => line.replace(/\r$/, '')).filter(Boolean);
  if (lines.length < MIN_ROWS) throw new Error(`only ${lines.length} rows`);
  const otherLength = lines.filter(line => line.length !== HEAD_BYTES + tailBytes).length;
  if (otherLength) throw new Error(`${otherLength} rows of another length`);

  const rows = lines.map(line => {
    const tail = line.slice(-tailBytes);
    const cells = Object.entries(columns).map(([name, [start, length]]) => [name, tail.slice(start, start + length)]);
    return { code: line.slice(0, 9).trim(), isin: line.slice(9, 21), ...Object.fromEntries(cells) };
  });
  const checkAll = (what, isRight) => {
    const odd = rows.filter(row => !isRight(row)).length;
    if (odd > rows.length * MAX_ODD_SHARE) throw new Error(`${what} is not as expected in ${odd} of ${rows.length} rows`);
  };
  for (const name of Object.keys(columns)) checkAll(`the column "${name}"`, row => VALID[name].test(row[name]));
  checkAll('the standard code', row => /^[A-Z]{2}[0-9A-Z]{9}\d$/.test(row.isin));
  // The ISIN of a Korean share holds its short code: 005930 is KR7005930003. For a preferred share only the first five
  // characters agree: 005935 is KR7005931001.
  checkAll('the short code', row => row.group !== ORDINARY_SHARES || !row.isin.startsWith('KR7') || row.isin.slice(3, 8) === row.code.slice(0, 5));
  if (market === 'KOSPI' && !rows.some(row => row.code === '005930' && row.isin === 'KR7005930003' && row.group === ORDINARY_SHARES)) {
    throw new Error('005930 is not in it');
  }

  const marksOfRow = row => (FLAG_COLUMNS.every(name => !columns[name] || VALID[name].test(row[name]))
    ? MARKS.filter(({ column, values }) => columns[column] && values.includes(row[column])).map(({ name }) => name)
    : null);
  const marks = new Map(rows.map(row => [row.code, marksOfRow(row)]));

  const shares = rows.filter(row => row.group === ORDINARY_SHARES);
  const largest = [...shares].sort((a, b) => Number(b.marketValue) - Number(a.marketValue)).slice(0, LARGEST_COMPANIES);
  const countOf = (name, group) => group.filter(row => marks.get(row.code)?.includes(name)).length;
  for (const { name, column } of MARKS) {
    if (!columns[column]) continue;
    for (const [who, group] of [['shares', shares], ['largest shares', largest]]) {
      const marked = countOf(name, group);
      if (marked > group.length * MAX_MARKED_SHARE) throw new Error(`${name} on ${marked} of ${group.length} ${who}`);
    }
    if (NEVER_ABSENT.includes(name) && !countOf(name, shares)) throw new Error(`no share with ${name}`);
  }
  // Some KOSDAQ share has at least 투자주의 on practically every day. A column without any has lost 투자경고 and 투자위험 too.
  if (market === 'KOSDAQ' && shares.every(row => row.alert === '00')) throw new Error('no share with an alert');
  return { date, marks };
}

/**
 * Both files as { KOSPI, KOSDAQ }, each one the result of parseStockFile, or null when it could not be read. They fail
 * separately. ask is request() of src/data/requests.js, and log gets the reason of a failure.
 */
export async function readStockFiles({ ask, today, log = () => {} }) {
  const files = await Promise.all(Object.entries(STOCK_FILES).map(async ([market, { file }]) => {
    try {
      return [market, parseStockFile(await ask(`${FILE_HOST}${file}.zip`, { as: 'buffer' }), market, today)];
    } catch (err) {
      log(`the ${market} file could not be used: ${err.message}`);
      return [market, null];
    }
  }));
  return Object.fromEntries(files);
}

// The stored marks of a stock, or null when the stored list has none that can still be used.
function storedMarks(ticker, stored) {
  const marks = stored?.companies?.[ticker]?.marks;
  return Array.isArray(marks) && marks.every(name => MARK_NAMES.includes(name)) ? marks : null;
}

/**
 * The marks of the tickers and the day they hold for: { marksDate, marks: { ticker: [names] or null } }.
 * - null: a US stock, a stock that is not in the file of its market, and one whose marks are not known.
 * - When a file could not be read, or is older than the stored marks, its stocks keep the stored ones (stored is
 *   data/company-facts.json of an earlier run) for MAX_STORED_AGE_DAYS days.
 * - marksDate is the older day when the marks come from two, and null when no marks are known.
 */
export function marksOf(tickers, files, stored, today) {
  const storedAge = daysBetween(stored?.marksDate, today);
  const storedDate = storedAge >= 0 && storedAge <= MAX_STORED_AGE_DAYS ? stored.marksDate : null;
  const dates = [];
  const marks = Object.fromEntries(tickers.map(ticker => {
    const market = marketOf(ticker);
    if (!market) return [ticker, null];
    const file = files[market] && !(files[market].date < storedDate) ? files[market] : null;
    const known = file ? file.marks.get(ticker.slice(0, 6)) ?? null : storedDate && storedMarks(ticker, stored);
    if (known) dates.push(file ? file.date : storedDate);
    return [ticker, known];
  }));
  return { marksDate: dates.sort()[0] ?? null, marks };
}
