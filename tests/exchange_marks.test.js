// Tests for src/data/exchangeMarks.js: which warnings the stock files of Korea Investment & Securities hold, when a file is
// refused, and what stands in for one that could not be read. No network: the files are made of real rows of 2026-12-24.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MARK_NAMES, marketOf, marksOf, parseStockFile, readStockFiles, STOCK_FILES } from '../src/data/exchangeMarks.js';
import { stockFile, stockRows } from './helpers/stockFiles.js';
import { zipOf } from './helpers/zip.js';

const TODAY = '2026-12-24';
const HEAD_BYTES = 61;
const read = (market, options, today = TODAY) => parseStockFile(stockFile(market, options), market, today);
// Every row with its tail changed. The tail begins after the short code, the ISIN and the name.
const withTails = (market, change) => stockRows(market).map(row => row.slice(0, HEAD_BYTES) + change(row.slice(HEAD_BYTES), row));
// A tail with a column set to a value.
const set = (market, column, value) => tail => {
  const [start, length] = STOCK_FILES[market].columns[column];
  return tail.slice(0, start) + value + tail.slice(start + length);
};

// --- The layout ---------------------------------------------------------------------------------

test('the columns stand where the published layouts have them', () => {
  const layouts = JSON.parse(readFileSync(new URL('./fixtures/exchange_marks/layouts.json', import.meta.url), 'utf8'));
  const names = {
    KOSPI: {
      group: '그룹코드', overheated: '단기과열', basePrice: '기준가', halted: '거래정지', liquidation: '정리매매', managed: '관리종목',
      alert: '시장경고', alertNotice: '경고예고', unfaithful: '불성실공시', listed: '상장일자', marketValue: '시가총액',
    },
    KOSDAQ: {
      group: '증권그룹구분코드', overheated: '단기과열종목구분코드', attention: '(코스닥)투자주의환기종목여부', basePrice: '주식 기준가',
      halted: '거래정지 여부', liquidation: '정리매매 여부', managed: '관리 종목 여부', alert: '시장 경고 구분 코드',
      alertNotice: '시장 경고위험 예고 여부', unfaithful: '불성실 공시 여부', listed: '주식 상장 일자', marketValue: '전일기준 시가총액 (억)',
    },
  };
  for (const [market, { tailBytes, columns }] of Object.entries(STOCK_FILES)) {
    let offset = 0;
    const published = new Map(layouts[market].map(([name, width]) => {
      offset += width;
      return [name, [offset - width, width]];
    }));
    assert.equal(offset, tailBytes, market);
    assert.deepEqual(Object.keys(columns), Object.keys(names[market]), market);
    for (const [column, name] of Object.entries(names[market])) assert.deepEqual(columns[column], published.get(name), `${market} ${name}`);
  }
});

// --- The marks ----------------------------------------------------------------------------------

// The marks of the real rows as another program reads them from the same file, with the widths of the published layouts.
// The other real rows have none.
const REFERENCE = {
  KOSPI: {
    '000040': ['관리종목'], '000300': ['거래정지'], '000545': ['단기과열종목'], '000700': ['투자경고종목'],
  },
  KOSDAQ: {
    '140410': ['투자주의환기종목'], // 메지온
    '007330': ['투자주의환기종목'],
    '009730': ['투자주의환기종목'],
    '012340': ['거래정지', '관리종목', '투자주의환기종목', '투자경고종목'],
    '208640': ['관리종목', '투자위험종목'],
    '477380': ['정리매매', '관리종목'],
    '159910': ['거래정지', '불성실공시법인'],
    '032190': ['단기과열종목'],
    '131290': ['투자경고종목'],
    '0015S0': ['단기과열종목'], // a code with a letter
  },
};

test('the marks of real rows are the ones the file gives, in a fixed order', () => {
  for (const [market, marked] of Object.entries(REFERENCE)) {
    const { date, marks } = read(market);
    assert.equal(date, '2026-12-24');
    const codes = stockRows(market, 0).map(row => row.slice(0, 9).trim());
    assert.equal(codes.length, 15);
    for (const code of codes) assert.deepEqual(marks.get(code), marked[code] ?? [], `${market} ${code}`);
    for (const list of marks.values()) assert.deepEqual(list, MARK_NAMES.filter(name => list.includes(name)));
  }
});

test('투자주의 and every notice beforehand are no marks', () => {
  const { marks } = read('KOSDAQ');
  assert.deepEqual(marks.get('053800'), []); // 안랩: alert 01 and a notice of a higher step
  assert.deepEqual(marks.get('010280'), []); // 아이티센엔텍: overheated 1, only a notice
  assert.deepEqual(read('KOSPI').marks.get('001230'), []); // 동국홀딩스: alert 01
});

test('a row with a value of unknown meaning has unknown marks, not none', () => {
  const rows = withTails('KOSDAQ', (tail, row) => (row.startsWith('263750') ? set('KOSDAQ', 'alert', '07')(tail) : tail));
  const { marks } = read('KOSDAQ', { rows });
  assert.equal(marks.get('263750'), null);
  assert.deepEqual(marks.get('140410'), ['투자주의환기종목']);
});

// --- When a file is refused ---------------------------------------------------------------------

test('a file is refused when it is too old, dated in the future or not a stock file', () => {
  assert.equal(read('KOSPI', { modified: '2026-12-12T07:35:04' }).date, '2026-12-12'); // twelve days
  assert.throws(() => read('KOSPI', { modified: '2026-12-11T07:35:04' }), /dated 2026-12-11/);
  assert.throws(() => read('KOSPI', { modified: '2026-12-25T07:35:04' }), /dated 2026-12-25/);
  assert.throws(() => parseStockFile(Buffer.from('<html>403</html>'), 'KOSPI', TODAY), /not a ZIP archive/);
  assert.throws(() => parseStockFile(zipOf([{ name: 'other.txt', data: 'x' }]), 'KOSPI', TODAY), /no kospi_code\.mst/);
  assert.throws(() => parseStockFile(stockFile('KOSDAQ'), 'KOSPI', TODAY), /no kospi_code\.mst/);
});

test('a file is refused when rows are missing or have another length', () => {
  assert.throws(() => read('KOSPI', { rows: stockRows('KOSPI', 499) }), /only 499 rows/);
  const rows = stockRows('KOSPI');
  assert.throws(() => read('KOSPI', { rows: [...rows, `${rows[0]} `] }), /1 rows of another length/);
  assert.throws(() => read('KOSPI', { rows: rows.filter(row => !row.startsWith('005930')) }), /005930 is not in it/);
  assert.throws(() => read('KOSPI', { rows: rows.map(row => `${row.slice(0, 9)}${'0'.repeat(12)}${row.slice(21)}`) }), /standard code/);
  assert.throws(() => read('KOSPI', { rows: rows.map(row => `${row.slice(0, 9)}KR7999990003${row.slice(21)}`) }), /short code/);
});

test('a shifted column is never read: the file is refused, or the marks are the right ones', () => {
  for (const market of ['KOSPI', 'KOSDAQ']) {
    const width = STOCK_FILES[market].tailBytes;
    const right = read(market).marks;
    let refused = 0;
    // One or two characters more or less at any place, in rows of the usual length.
    for (let at = 0; at < width; at += 3) {
      for (const change of [
        tail => `${tail.slice(0, at)}N${tail.slice(at)}`.slice(0, width),
        tail => `${tail.slice(0, at)}00${tail.slice(at)}`.slice(0, width),
        tail => `${tail.slice(0, at)}${tail.slice(at + 1)} `,
      ]) {
        let marks = null;
        try {
          ({ marks } = read(market, { rows: withTails(market, change) }));
        } catch {
          refused += 1;
        }
        if (marks) assert.deepEqual(marks, right, `${market} at ${at}`);
      }
    }
    assert.ok(refused > 50, `${market}: ${refused} refused`);
  }
});

test('a file is refused when a mark stands on too many shares, or on none where some always have it', () => {
  // Every third share: more than a quarter.
  let count = 0;
  const many = withTails('KOSDAQ', tail => { count += 1; return count % 3 ? tail : set('KOSDAQ', 'managed', 'Y')(tail); });
  assert.throws(() => read('KOSDAQ', { rows: many }), /관리종목 on \d+ of \d+ shares/);
  // A column that lost its values looks like a market without a warning.
  for (const [market, column, name] of [['KOSPI', 'halted', '거래정지'], ['KOSPI', 'managed', '관리종목'], ['KOSDAQ', 'attention', '투자주의환기종목']]) {
    assert.throws(() => read(market, { rows: withTails(market, set(market, column, 'N')) }), new RegExp(`no share with ${name}`));
  }
  assert.throws(() => read('KOSPI', { rows: withTails('KOSPI', set('KOSPI', 'halted', ' ')) }), /"halted"/);
  assert.throws(() => read('KOSDAQ', { rows: withTails('KOSDAQ', set('KOSDAQ', 'alert', '00')) }), /no share with an alert/);
});

test('a file is refused when a mark stands on the largest companies, as the members of an index would', () => {
  for (const [market, column, name] of [['KOSPI', 'liquidation', '정리매매'], ['KOSDAQ', 'managed', '관리종목']]) {
    // The market value falls or rises from row to row, and the first `count` rows have the mark: at most 15 % of all.
    const withFirst = (count, valueOf) => {
      let place = 0;
      return read(market, {
        rows: withTails(market, tail => {
          place += 1;
          const valued = set(market, 'marketValue', String(valueOf(place)).padStart(9, '0'))(tail);
          return place <= count ? set(market, column, 'Y')(valued) : valued;
        }),
      });
    };
    const falling = place => 1_000_000 - place;
    assert.throws(() => withFirst(100, falling), new RegExp(`${name} on \\d+ of 100 largest shares`));
    assert.ok(withFirst(10, falling).marks.size);
    assert.ok(withFirst(100, place => place).marks.size); // the smallest ones
  }
});

// --- Both files ---------------------------------------------------------------------------------

test('the two files fail separately, with the reason', async () => {
  const asked = [];
  const problems = [];
  const files = await readStockFiles({
    today: TODAY,
    log: problem => problems.push(problem),
    ask: async (url, options) => {
      asked.push([url, options.as]);
      if (url.includes('kosdaq')) throw new Error('new.real.download.dws.co.kr: HTTP 503');
      return stockFile('KOSPI');
    },
  });
  assert.deepEqual(asked, [
    ['https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip', 'buffer'],
    ['https://new.real.download.dws.co.kr/common/master/kosdaq_code.mst.zip', 'buffer'],
  ]);
  assert.equal(files.KOSPI.date, '2026-12-24');
  assert.equal(files.KOSDAQ, null);
  assert.deepEqual(problems, ['the KOSDAQ file could not be used: new.real.download.dws.co.kr: HTTP 503']);
});

test('marketOf tells the Korean tickers from the others', () => {
  assert.equal(marketOf('140410.KQ'), 'KOSDAQ');
  assert.equal(marketOf('0126Z0.KS'), 'KOSPI');
  for (const other of ['BRK.B', 'NVDA', '140410', '140410.KX', '1404100.KQ', '', undefined]) assert.equal(marketOf(other), null, String(other));
});

const TICKERS = ['005930.KS', '140410.KQ', '263750.KQ', 'NVDA'];
const stored = (marksDate, marks) => ({ marksDate, companies: Object.fromEntries(Object.entries(marks).map(([ticker, list]) => [ticker, { marks: list }])) });

test('marks are a list for a known stock and null for one that is not known', () => {
  const files = { KOSPI: read('KOSPI'), KOSDAQ: read('KOSDAQ') };
  assert.deepEqual(marksOf([...TICKERS, '999999.KQ'], files, null, TODAY), {
    marksDate: '2026-12-24',
    marks: { '005930.KS': [], '140410.KQ': ['투자주의환기종목'], '263750.KQ': [], NVDA: null, '999999.KQ': null },
  });
  // A stock of the other market is not in the file.
  assert.equal(marksOf(['140410.KS'], files, null, TODAY).marks['140410.KS'], null);
  assert.deepEqual(marksOf(TICKERS, { KOSPI: null, KOSDAQ: null }, null, TODAY), {
    marksDate: null, marks: { '005930.KS': null, '140410.KQ': null, '263750.KQ': null, NVDA: null },
  });
});

test('stored marks stand in for a file that failed, for five days, and marksDate is the older day', () => {
  const files = { KOSPI: read('KOSPI'), KOSDAQ: null };
  const earlier = { '140410.KQ': ['투자주의환기종목'], '005930.KS': ['거래정지'], '263750.KQ': null, NVDA: null };
  assert.deepEqual(marksOf(TICKERS, files, stored('2026-12-19', earlier), TODAY), {
    marksDate: '2026-12-19',
    marks: { '005930.KS': [], '140410.KQ': ['투자주의환기종목'], '263750.KQ': null, NVDA: null },
  });
  // Those of an earlier run of the same day too.
  assert.deepEqual(marksOf(['140410.KQ'], files, stored(TODAY, earlier), TODAY), { marksDate: TODAY, marks: { '140410.KQ': ['투자주의환기종목'] } });
  // The sixth day: not known any more, and the day is that of the file that was read.
  assert.deepEqual(marksOf(TICKERS, files, stored('2026-12-18', earlier), TODAY), {
    marksDate: '2026-12-24',
    marks: { '005930.KS': [], '140410.KQ': null, '263750.KQ': null, NVDA: null },
  });
  // A new pick is not in the stored file, and a stored text that is no mark is not shown.
  assert.equal(marksOf(['131290.KQ'], files, stored('2026-12-23', earlier), TODAY).marks['131290.KQ'], null);
  assert.equal(marksOf(['140410.KQ'], files, stored('2026-12-23', { '140410.KQ': ['<b>'] }), TODAY).marks['140410.KQ'], null);
  for (const odd of [{ marksDate: '2027-01-01', companies: {} }, { marksDate: 'soon' }, [], 'x', { marksDate: '2026-12-23', companies: null }]) {
    assert.equal(marksOf(['140410.KQ'], files, odd, TODAY).marks['140410.KQ'], null);
  }
});

test('a file that is older than the stored marks does not take a warning back', () => {
  const files = { KOSPI: null, KOSDAQ: read('KOSDAQ', { modified: '2026-12-21T07:35:04' }) };
  const answer = marksOf(['263750.KQ', '131290.KQ'], files, stored('2026-12-23', { '263750.KQ': ['거래정지'] }), TODAY);
  assert.deepEqual(answer, { marksDate: '2026-12-23', marks: { '263750.KQ': ['거래정지'], '131290.KQ': null } });
});
