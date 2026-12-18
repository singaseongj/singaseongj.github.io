// Offline tests for buildNewsKeywords in src/news/fetchByTicker.js.
//
// buildNewsKeywords builds the per-ticker keyword snapshot that the step
// "Build news/trend caches" merges into data/tags.json. A throw in it used to stop
// the whole publish, so these tests replay the article shapes that made it throw.
//
// No network: fetch is replaced by a recorder. The translation helper reads its
// settings when the module is loaded, so they are set before the import. With
// them set, a call to the translation service would reach the recorder, which
// lets the tests prove that translate: false makes no request.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'news_keywords');
const TRANSLATE_URL = 'https://translate.invalid/v2/translate';
const TRANSLATED = '번역된 용어';

// A short placeholder, not a credential. It only has to be non-empty.
process.env.DEEPL_API_KEY = 'dummy';
process.env.DEEPL_API_URL = TRANSLATE_URL;

const fetchCalls = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  fetchCalls.push({ url: String(url), body: String(init?.body ?? '') });
  return new Response(JSON.stringify({ translations: [{ text: TRANSLATED }] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
};
test.after(() => {
  globalThis.fetch = originalFetch;
});

const { buildNewsKeywords } = await import('../src/news/fetchByTicker.js');

// Articles trimmed from data/articles to the fields buildNewsKeywords reads.
function fixture(name) {
  return JSON.parse(readFileSync(path.join(FIXTURE_DIR, `${name}.json`), 'utf8'));
}

function termsOf(output, ticker) {
  return (output.tickers[ticker]?.keywords ?? []).map(item => item.term);
}

// Runs fn with console.warn captured, and returns { result, warnings }.
async function withWarnings(fn) {
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.map(String).join(' '));
  try {
    return { result: await fn(), warnings };
  } finally {
    console.warn = original;
  }
}

test('plain articles with title and summary only give keywords without throwing', async () => {
  const output = await buildNewsKeywords(fixture('plain'));
  assert.deepEqual(Object.keys(output.tickers), ['000660.KS']);
  assert.ok(termsOf(output, '000660.KS').includes('반도체'));
});

test('articles with tags, keywords and tickers are read, and stopwords are dropped', async () => {
  const output = await buildNewsKeywords(fixture('metadata'));
  const us = termsOf(output, 'CPRT');
  const kr = termsOf(output, '000660.KS');

  assert.ok(us.includes('Earnings'), `expected the "earnings" tag, got ${JSON.stringify(us)}`);
  assert.ok(us.includes('Market Movers'), `expected the "market movers" keyword, got ${JSON.stringify(us)}`);
  assert.ok(kr.includes('반도체'), `expected the 반도체 tag, got ${JSON.stringify(kr)}`);
  assert.ok(kr.includes('실적'), `expected the 실적 keyword, got ${JSON.stringify(kr)}`);

  // The fixture lists THE, AND, 그리고 and 및 as keywords. None may come back.
  const lowered = [...us, ...kr].map(term => term.toLowerCase());
  for (const stopword of ['the', 'and', '그리고', '및']) {
    assert.ok(!lowered.includes(stopword), `stopword ${stopword} must be dropped`);
  }

  // A ticker symbol that is also a common word (ARE) is kept.
  assert.ok(lowered.includes('are'), `expected the ARE ticker, got ${JSON.stringify(us)}`);

  const earnings = output.tickers.CPRT.keywords.find(item => item.term === 'Earnings');
  assert.deepEqual([...earnings.sources].sort(), ['keyword', 'tag']);
});

test('text that contains 주식 gives that keyword (the canonical map used to return undefined)', async () => {
  const output = await buildNewsKeywords(fixture('stock_term'));
  const stock = output.tickers.ORCL.keywords.find(item => item.term === '주식');
  assert.ok(stock, `expected 주식, got ${JSON.stringify(termsOf(output, 'ORCL'))}`);
  assert.equal(stock.term_ko, '주식');
});

test('a ticker whose articles cannot be read is skipped with a warning, and the others are returned', async () => {
  const unreadable = {
    get title() {
      throw new Error('unreadable article');
    },
  };
  const input = { BAD: [unreadable], ...fixture('plain') };
  const { result: output, warnings } = await withWarnings(() => buildNewsKeywords(input));

  assert.deepEqual(Object.keys(output.tickers), ['000660.KS']);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /BAD/);
  assert.match(warnings[0], /unreadable article/);
});

test('all fixtures in one call, as the news cache step passes them, give every ticker', async () => {
  const input = { ...fixture('metadata'), ...fixture('stock_term') };
  const { result: output, warnings } = await withWarnings(() => buildNewsKeywords(input));
  assert.deepEqual(Object.keys(output.tickers).sort(), ['000660.KS', 'CPRT', 'ORCL']);
  assert.deepEqual(warnings, []);
});

test('translate is off by default: no request is made and a term without a stored Korean form keeps its text', async () => {
  fetchCalls.length = 0;
  const output = await buildNewsKeywords(fixture('metadata'));
  assert.equal(fetchCalls.length, 0);

  const earnings = output.tickers.CPRT.keywords.find(item => item.term === 'Earnings');
  assert.equal(earnings.term_ko, 'Earnings');
  const semiconductor = output.tickers['000660.KS'].keywords.find(item => item.term === '반도체');
  assert.equal(semiconductor.term_ko, '반도체');
});

test('a stored Korean form from the tag snapshot is used without a request', async () => {
  fetchCalls.length = 0;
  const tagSnapshot = { keywords: [{ term: 'Earnings', term_ko: '실적 발표' }] };
  const output = await buildNewsKeywords(fixture('metadata'), { tagSnapshot });
  assert.equal(fetchCalls.length, 0);
  const earnings = output.tickers.CPRT.keywords.find(item => item.term === 'Earnings');
  assert.equal(earnings.term_ko, '실적 발표');
});

test('translate: true sends terms that are not Korean to the translation service, and only those', async () => {
  fetchCalls.length = 0;
  const output = await buildNewsKeywords(fixture('metadata'), { translate: true });

  assert.ok(fetchCalls.length > 0, 'expected at least one translation request');
  for (const call of fetchCalls) assert.equal(call.url, TRANSLATE_URL);
  const sentTexts = fetchCalls.map(call => new URLSearchParams(call.body).get('text'));
  assert.ok(sentTexts.includes('Market Movers'), `expected "Market Movers" to be sent, got ${JSON.stringify(sentTexts)}`);
  assert.ok(!sentTexts.includes('반도체'), 'a Korean term must not be sent');

  const movers = output.tickers.CPRT.keywords.find(item => item.term === 'Market Movers');
  assert.equal(movers.term_ko, TRANSLATED);
  const semiconductor = output.tickers['000660.KS'].keywords.find(item => item.term === '반도체');
  assert.equal(semiconductor.term_ko, '반도체');
});

test('the output has generated_at, version and tickers, and each keyword has term, term_ko, score and sources', async () => {
  const output = await buildNewsKeywords(fixture('metadata'));
  assert.deepEqual(Object.keys(output), ['generated_at', 'version', 'tickers']);
  assert.ok(Number.isFinite(Date.parse(output.generated_at)));
  assert.equal(output.version, '1.0');

  for (const [ticker, entry] of Object.entries(output.tickers)) {
    assert.ok(Array.isArray(entry.keywords) && entry.keywords.length > 0, `${ticker} has keywords`);
    assert.ok(entry.keywords.length <= 12, `${ticker} has at most 12 keywords`);
    for (const item of entry.keywords) {
      assert.equal(typeof item.term, 'string');
      assert.ok(item.term.length > 0);
      assert.equal(typeof item.term_ko, 'string');
      assert.ok(item.term_ko.length > 0);
      assert.ok(Number.isFinite(item.score));
      assert.ok(Array.isArray(item.sources));
    }
  }
});

test('missing input, empty lists and malformed article fields never throw', async () => {
  for (const input of [undefined, null, {}, { A: [] }, { A: null }, { A: 'not a list' }]) {
    const output = await buildNewsKeywords(input);
    assert.deepEqual(output.tickers, {});
  }

  const odd = {
    ODD: [
      null,
      'a string instead of an article',
      42,
      {},
      { title: null, summary: undefined, body: 7 },
      { title: '반도체 수출 증가', tags: [null, 3, {}, ['nested'], '', '   ', '반도체'], keywords: 'not a list', tickers: [5930, null] },
      { title: 'Chip exports rise', summary: 'x'.repeat(50_000), tags: ['semiconductor'], tickers: ['NVDA'] },
    ],
  };
  const { result: output, warnings } = await withWarnings(() => buildNewsKeywords(odd));
  assert.deepEqual(warnings, []);
  assert.ok(termsOf(output, 'ODD').includes('반도체'));
});
