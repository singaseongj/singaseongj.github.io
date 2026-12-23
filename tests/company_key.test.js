// Tests for companyKeyForEntry and companyKeyForName in fetchStockInfo.js: one key per
// company, so that a ticker and the company's name count as the same candidate when picks
// are chosen.
//
// A pool can hold a company twice, as "CPRT" and as "Copart". Ranked as two
// candidates, both were chosen, and the later ticker de-duplication left the US
// lists with three or four picks. The maps are passed in, so the tests do not
// depend on the data files.
import test from 'node:test';
import assert from 'node:assert/strict';

const { companyKeyForEntry, companyKeyForName, rotateFromPools } = await import('../fetchStockInfo.js');

// Stand-ins for the module's maps. Static map keys are normalized the way the module
// normalizes them: upper case, with all whitespace removed.
const deps = {
  metricsFor: (market, name) => (market === 'NASDAQ 100' && name === 'Entry With Symbol' ? { sym: 'EWS' } : null),
  tickerMap: { 'Alpha Industries': 'ALPH' },
  staticMap: {
    COPART: 'CPRT',
    OLDDOMINIONFREIGHTLINE: 'ODFL',
    'BERKSHIREHATHAWAY(B)': 'BRK.B',
    '삼성전자': '005930.KS',
  },
  indexSymbols: new Set(['CPRT', 'ODFL', 'BRK.B', '005930.KS', 'ON']),
};
// The index lists of two markets, as the module builds them from src/maps.indexes.json.
const listDeps = {
  ...deps,
  indexSymbolByName: {
    'NASDAQ 100': new Map([['CISCO', 'CSCO'], ['INTEL', 'INTC'], ['ALPHABETINC.', 'GOOGL'], ['ALPHABET', 'GOOGL']]),
    KOSPI: new Map([['KT', '030200.KS']]),
  },
  indexNames: { CSCO: 'Cisco', INTC: 'Intel', GOOGL: 'Alphabet Inc.', GOOG: 'Alphabet Inc.', FOXA: 'Fox Corporation', FOX: 'Fox Corporation' },
};
const entryKey = (entry, market = 'NASDAQ 100') => companyKeyForEntry(market, entry, listDeps);
const key = (name, market = 'S&P 500') => companyKeyForName(market, name, deps);

test('a ticker and its company name give the same key', () => {
  assert.equal(key('CPRT'), 'CPRT');
  assert.equal(key('Copart'), 'CPRT');
  assert.equal(key('ODFL'), key('Old Dominion Freight Line'));
  assert.equal(key('BRK.B'), key('Berkshire Hathaway (B)'));
  assert.equal(key('005930.KS', 'KOSPI'), key('삼성전자', 'KOSPI'));
});

test('letter case and spacing of a name do not change its key', () => {
  assert.equal(key('copart'), 'CPRT');
  assert.equal(key('  Old  Dominion Freight Line '), 'ODFL');
  assert.equal(key('Brand New Widgets'), key('brand  new   widgets'));
});

test('the pool metrics entry and the ticker map are used before the static map', () => {
  assert.equal(key('Entry With Symbol', 'NASDAQ 100'), 'EWS');
  assert.equal(key('Alpha Industries'), 'ALPH');
});

test('a name that is itself a symbol keeps that symbol as its key', () => {
  assert.equal(key('ON'), 'ON');
  assert.equal(key('ZZZZ'), 'ZZZZ'); // ticker-shaped, though in no list
  assert.equal(key('123456.KQ', 'KOSDAQ'), '123456');
});

test('a name that resolves to nothing is keyed by its normalized text, without its legal suffix', () => {
  assert.equal(key('Brand New Widgets'), 'BRAND NEW WIDGETS');
  assert.notEqual(key('Brand New Widgets'), key('Other New Widgets'));
  // "Inc.", "Corp", "Company" and similar endings are not part of the key.
  assert.equal(key('Brand New Widgets Inc.'), key('Brand New Widgets'));
  assert.equal(key('Some New Company'), 'SOME NEW');
});

test('an empty or missing name gives an empty key', () => {
  for (const name of ['', '   ', null, undefined, 42, {}]) assert.equal(key(name), '');
});

test('two different companies never share a key', () => {
  const names = ['CPRT', 'ODFL', 'BRK.B', '005930.KS', 'ON', 'Alpha Industries', 'Brand New Widgets'];
  const keys = names.map(name => key(name));
  assert.equal(new Set(keys).size, names.length, JSON.stringify(keys));
});

test('a pool entry\'s own ticker is its symbol, so "Intel" with ticker INTC and "INTC" are one company', () => {
  assert.equal(entryKey({ name: 'Intel', ticker: 'INTC' }), entryKey('INTC'));
  assert.equal(entryKey({ name: 'Intel', ticker: 'INTC' }), entryKey('Intel'));
  // A name with a ticker of another company is keyed by that ticker, as the later checks do.
  assert.notEqual(entryKey({ name: 'Intel', ticker: 'CSCO' }), entryKey('INTC'));
});

test('a name in the market\'s index list resolves to its symbol, also when it looks like a ticker', () => {
  assert.equal(entryKey('Cisco'), entryKey('CSCO'));
  assert.equal(entryKey('KT', 'KOSPI'), entryKey('030200.KS', 'KOSPI'));
  // The KOSPI list does not decide what "KT" means in another market.
  assert.notEqual(entryKey('KT', 'NASDAQ 100'), entryKey('030200.KS', 'KOSPI'));
  // Written in mixed case and found nowhere, a short name stays a name.
  assert.equal(companyKeyForName('NASDAQ 100', 'Zelda', { ...deps, indexSymbols: new Set() }), 'ZELDA');
});

test('share classes of one company are one company, through their index name', () => {
  assert.equal(entryKey('GOOGL'), entryKey('GOOG'));
  assert.equal(entryKey({ name: 'Alphabet Inc.', ticker: 'GOOG' }), entryKey('Alphabet'));
  assert.equal(entryKey('FOXA', 'S&P 500'), entryKey('FOX', 'S&P 500'));
  assert.notEqual(entryKey('GOOGL'), entryKey('CSCO'));
});

test('a Korean stock is keyed by its code, whatever market suffix a map gives it', () => {
  assert.equal(entryKey({ name: '에코프로', ticker: '086520.KQ' }, 'KOSDAQ'), entryKey('086520.KS', 'KOSDAQ'));
  assert.notEqual(entryKey('005930.KS', 'KOSPI'), entryKey('005935.KS', 'KOSPI'));
});

test('a legal suffix is stripped only as a separate word', () => {
  const none = { indexSymbols: new Set() };
  // "POSCO" is no "POS" with "Co", and "Cisco" no "Cis" with "co".
  assert.notEqual(companyKeyForName('KOSPI', 'POSCO DX', none), companyKeyForName('KOSPI', 'POSCO인터내셔널', none));
  assert.equal(companyKeyForName('KOSPI', 'POSCO DX', none), 'POSCO DX');
  assert.equal(companyKeyForName('S&P 500', 'Amazon.com, Inc.', none), 'AMAZON');
  assert.equal(companyKeyForName('S&P 500', 'Brand New Widgets Corp', none), 'BRAND NEW WIDGETS');
});

test('the fallback rotation takes names and objects, gives every pick a ticker, and leaves figures unknown', () => {
  const pools = {
    'NASDAQ 100': {
      safe: [{ name: 'Intel', ticker: 'INTC' }, 'INTC', { name: 'Cisco', ticker: 'CSCO' }, { name: 'Alphabet Inc.', ticker: 'GOOGL' }, { name: 'Alphabet Inc.', ticker: 'GOOG' }],
      aggressive: [{ name: 'Cisco', ticker: 'CSCO' }, { name: 'Moderna', ticker: 'MRNA' }, 'No Ticker Anywhere Co'],
    },
  };
  const out = rotateFromPools(pools, { seed: '2026-12-20' });
  const nasdaq = out['NASDAQ 100'];
  const tickers = [...nasdaq.safe, ...nasdaq.aggressive].map(item => item.ticker);
  // Intel, Cisco and Alphabet once each across both lists, Moderna in 공격주, and no item without a ticker.
  assert.equal(new Set(tickers).size, tickers.length, JSON.stringify(tickers));
  assert.ok(tickers.every(ticker => typeof ticker === 'string' && ticker));
  assert.equal(tickers.filter(ticker => ticker === 'GOOG' || ticker === 'GOOGL').length, 1);
  for (const item of [...nasdaq.safe, ...nasdaq.aggressive]) {
    assert.equal(typeof item.name, 'string');
    assert.deepEqual([item.score, item.ret5, item.ret20, item.factors, item.figures, item.flags], [null, null, null, null, null, []]);
  }
  // A market whose pool has candidates but none with a ticker gives no picks.
  assert.deepEqual(rotateFromPools({ KOSPI: { safe: ['No Ticker Anywhere Co'], aggressive: [] } }, { seed: '2026-12-20' }), {});
});

test('a pick for KOSPI or KOSDAQ has a Korean ticker, also from the pools', () => {
  // "ZQXW" is in no list, so the name reader takes it for a US ticker.
  const pool = { safe: ['ZQXW', { name: '삼성전자', ticker: '005930.KS' }], aggressive: [{ name: 'Apple', ticker: 'AAPL' }] };
  const out = rotateFromPools({ KOSPI: pool, 'S&P 500': pool }, { seed: '2026-12-20' });
  assert.deepEqual([...out.KOSPI.safe, ...out.KOSPI.aggressive].map(item => item.ticker), ['005930.KS']);
  assert.ok(out['S&P 500'].safe.some(item => item.ticker === 'ZQXW'));
});
