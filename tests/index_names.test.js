// Company names and sectors that fetchStockInfo.js reads from the index member lists
// (src/maps.indexes.json). Offline: the function is given rows directly.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildIndexNameMaps } from '../fetchStockInfo.js';

const row = (symbol, name, sector = null, supplemental = false) => ({ symbol, name, sector, _supplemental: supplemental });

test('a row is read as written, so a company name that looks like a ticker is kept and a sector is never a name', () => {
  const { names, sectors } = buildIndexNameMaps([
    row('028300.KQ', 'HLB', '헬스케어'),
    row('030200.KS', 'KT', '커뮤니케이션서비스'),
    row('000210.KS', 'DL', '건설'),
    row('181710.KQ', 'NHN', '정보기술'),
    row('OKE', 'Oneok', 'Energy'),
  ]);
  assert.deepEqual(names, { '028300.KQ': 'HLB', '030200.KS': 'KT', '000210.KS': 'DL', '181710.KQ': 'NHN', OKE: 'Oneok' });
  assert.deepEqual(sectors, { '028300.KQ': '헬스케어', '030200.KS': '커뮤니케이션서비스', '000210.KS': '건설', '181710.KQ': '정보기술', OKE: 'Energy' });
  for (const name of Object.values(names)) assert.ok(!Object.values(sectors).includes(name), name);
});

test('a directory row adds a missing name but never replaces an index name or sets a sector', () => {
  const { names, sectors } = buildIndexNameMaps([
    row('OKE', 'Oneok', 'Energy'),
    row('OKE', 'ONEOK, Inc.', 'Utilities', true),
    // The index row names IBM by its ticker, which is no name, so the directory name is used.
    row('IBM', 'IBM', 'Information Technology'),
    row('IBM', 'International Business Machines Corporation', null, true),
    row('ZZZZ', 'Zeta Holdings', null, true),
  ]);
  assert.equal(names.OKE, 'Oneok');
  assert.equal(sectors.OKE, 'Energy');
  assert.equal(names.IBM, 'International Business Machines Corporation');
  assert.equal(sectors.IBM, 'Technology');
  assert.equal(names.ZZZZ, 'Zeta Holdings');
  assert.equal(sectors.ZZZZ, undefined);
});

test('an old row with the symbol and name swapped is still read, and a row with no ticker is skipped', () => {
  const { names, sectors } = buildIndexNameMaps([
    row('Apple Inc.', 'AAPL', 'Information Technology'),
    row('삼성전자', '전자부품', '정보기술'),
    row('BRK-B', 'Berkshire Hathaway', 'Financials'),
  ]);
  assert.deepEqual(names, { AAPL: 'Apple Inc.', 'BRK.B': 'Berkshire Hathaway' });
  assert.deepEqual(sectors, { AAPL: 'Technology', 'BRK.B': 'Financial Services' });
});

test('a sector that is neither a known English sector nor Korean is not kept', () => {
  const { sectors } = buildIndexNameMaps([row('AAPL', 'Apple Inc.', 'Telecommunications'), row('005930.KS', '삼성전자', '정보기술')]);
  assert.deepEqual(sectors, { '005930.KS': '정보기술' });
});
