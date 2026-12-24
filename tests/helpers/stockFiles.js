// Stock files as Korea Investment & Securities makes them, for the tests of the exchange's marks: real rows of
// 2026-12-24 (tests/fixtures/exchange_marks, byte for byte) and copies of an unmarked one up to a usual number of rows.
import { readFileSync } from 'node:fs';
import { zipOf } from './zip.js';

const FIXTURES = new URL('../fixtures/exchange_marks/', import.meta.url);
const FILES = {
  KOSPI: { rows: 'kospi_rows.mst', name: 'kospi_code.mst', plain: '000270' },
  KOSDAQ: { rows: 'kosdaq_rows.mst', name: 'kosdaq_code.mst', plain: '263750' },
};

/** The rows of a market as texts with one character for each byte. Copies of an unmarked share fill them up to `count`. */
export function stockRows(market, count = 700) {
  const { rows, plain } = FILES[market];
  const real = readFileSync(new URL(rows, FIXTURES)).toString('latin1').split('\n').filter(Boolean);
  const model = real.find(row => row.startsWith(plain));
  const copies = Array.from({ length: Math.max(0, count - real.length) }, (_, i) => {
    const code = `9${String(i).padStart(4, '0')}0`;
    return `${code.padEnd(9)}KR7${code}003${model.slice(21)}`;
  });
  return [...real, ...copies];
}

/** The ZIP archive of a market with these rows. */
export const stockFile = (market, { rows = stockRows(market), modified } = {}) => zipOf([
  { name: FILES[market].name, data: Buffer.from(`${rows.join('\n')}\n`, 'latin1'), modified },
]);
