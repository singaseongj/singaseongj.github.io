// What other programs rely on in recommendations.json, for the tests of the committed file and of every
// file that fetchStockInfo.js writes. A field that is renamed, removed or given another meaning breaks
// those programs without a word, so never loosen a rule here to make a change pass.
const KOREAN_TICKER = /^[0-9A-Z]{6}\.K[SQ]$/;
// "2026-12-23T21:01:05+09:00". An offset written as "Z" is not read by every date parser.
const TIME_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/;
const MOST_PICKS = 5;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNumber = value => typeof value === 'number' && Number.isFinite(value);

// Field of a pick -> [check, description]. A field that is null is there and unknown; it is never missing.
const PICK_FIELDS = {
  ticker: [value => typeof value === 'string' && KOREAN_TICKER.test(value), 'a Korean ticker such as "005930.KS"'],
  name: [value => typeof value === 'string' && value.trim() !== '', 'a non-empty string'],
  // The picks are ordered by it, the highest first.
  score: [value => value === null || isNumber(value), 'a number or null'],
  currentPrice: [value => value === null || (isNumber(value) && value > 0), 'a number above 0 or null'],
};

/** Violations of the contract in a parsed recommendations.json, one text each, or []. */
export function readerContractViolations(file) {
  const violations = [];
  const check = (ok, text) => { if (!ok) violations.push(text); };
  const at = file?.lastUpdated;
  check(typeof at === 'string' && TIME_WITH_OFFSET.test(at) && Number.isFinite(Date.parse(at)), `lastUpdated must be a time with its offset from UTC, got ${JSON.stringify(at)}`);
  for (const market of ['KOSPI', 'KOSDAQ']) {
    check(isObject(file?.[market]), `${market} must be an object`);
    for (const list of ['safe', 'aggressive']) {
      const picks = file?.[market]?.[list];
      check(Array.isArray(picks), `${market}.${list} must be an array`);
      if (!Array.isArray(picks)) continue;
      check(picks.length <= MOST_PICKS, `${market}.${list} must have at most ${MOST_PICKS} picks, got ${picks.length}`);
      picks.forEach((pick, i) => {
        for (const [field, [isRight, expected]] of Object.entries(PICK_FIELDS)) {
          check(isObject(pick) && Object.hasOwn(pick, field) && isRight(pick[field]), `${market}.${list}[${i}].${field} must be ${expected}, got ${JSON.stringify(pick?.[field])}`);
        }
      });
    }
  }
  return violations;
}

/** Every field of a pick that fetchStockInfo.js writes, in all markets. An unknown one is null, not left out. */
export const PICK_FIELD_NAMES = [
  'name', 'sector', 'ticker', 'searchUrl', 'score', 'ret5', 'ret20', 'factors', 'figures', 'flags', 'reasons',
  'currentPrice', 'priceAsOf', 'price1yAgo', 'price1yDate', 'priceCurrency',
];
