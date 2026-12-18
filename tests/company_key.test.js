// Tests for companyKeyForName in fetchStockInfo.js: one key per company, so that a
// ticker and the company's name count as the same candidate when picks are chosen.
//
// A pool can hold a company twice, as "CPRT" and as "Copart". Ranked as two
// candidates, both were chosen, and the later ticker de-duplication left the US
// lists with three or four picks. The maps are passed in, so the tests do not
// depend on the data files.
import test from 'node:test';
import assert from 'node:assert/strict';

const { companyKeyForName } = await import('../fetchStockInfo.js');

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
  assert.equal(key('123456.KQ', 'KOSDAQ'), '123456-KQ');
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
