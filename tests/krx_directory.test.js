// Offline tests for src/data/krxDirectory.js, the company-name lookup used by the
// news searches. The module reads src/maps.indexes.json and recommendations.json
// relative to the working directory and remembers them for the process, so the
// tests run in a temporary directory with small copies of those files. fetch is
// replaced by a recorder: a test fails if a name that the files hold causes a request.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MODULE_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'data', 'krxDirectory.js');
const MODULE_URL = pathToFileURL(MODULE_PATH).href;

const INDEX_MAPS = {
  kospi200: [{ symbol: '005930.KS', name: '삼성전자' }, { symbol: '003490.KS', name: '대한항공' }],
  kosdaq100: [{ symbol: '035720.KQ', name: '카카오' }],
  sp500: [{ symbol: 'LOW', name: "Lowe's" }, { symbol: 'ON', name: 'ON Semiconductor' }],
  nasdaq100: [{ symbol: 'ON', name: 'ON Semi (second list)' }, { symbol: 'SHOP', name: 'Shopify' }],
  nasdaqTrader: [{ symbol: 'ZZZZ', name: 'Zzzz Corporation Common Stock' }],
  generatedAt: '2026-12-18T00:00:00Z',
};
const RECOMMENDATIONS = {
  lastUpdated: '2026-12-18T19:36:12+09:00',
  KOSPI: {
    safe: [{ name: '삼성전자 (추천 표기)', ticker: '005930.KS' }, { name: 'OCI홀딩스', ticker: '010060.KS' }],
    aggressive: [{ name: '이름만 있는 종목' }, null],
  },
  'S&P 500': { safe: [], aggressive: [{ name: 'Copart', ticker: 'CPRT' }] },
};

// A working directory that holds the two files the module reads.
function makeWorkDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'krx-directory-'));
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(path.join(dir, 'src', 'maps.indexes.json'), JSON.stringify(INDEX_MAPS));
  writeFileSync(path.join(dir, 'recommendations.json'), JSON.stringify(RECOMMENDATIONS));
  return dir;
}

const workDir = makeWorkDir();
const originalCwd = process.cwd();
const originalFetch = globalThis.fetch;
process.chdir(workDir);
// A short placeholder, not a credential. The module only needs it to be non-empty.
process.env.DATA_API_KEY = 'dummy';

const fetchCalls = [];
globalThis.fetch = async url => {
  fetchCalls.push(String(url));
  const body = {
    response: {
      body: {
        items: {
          item: [
            { srtnCd: 'A000660', itmsNm: 'SK하이닉스' },
            { ISU_SRT_CD: '068270', ITM_NM: '셀트리온' },
            { itmsNm: '코드 없는 행' },
          ],
        },
      },
    },
  };
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
};

test.after(() => {
  globalThis.fetch = originalFetch;
  process.chdir(originalCwd);
  rmSync(workDir, { recursive: true, force: true });
});

const { buildLocalNameMap, getCompanyNameByYahooSymbol, lookupLocalName, mapKrxRow } = await import(MODULE_URL);

test('buildLocalNameMap takes index names first, then pick names, and skips the long security names', () => {
  const names = buildLocalNameMap({ indexMaps: INDEX_MAPS, recommendations: RECOMMENDATIONS });
  assert.equal(names.get('005930.KS'), '삼성전자'); // the index name wins over the pick name
  assert.equal(names.get('010060.KS'), 'OCI홀딩스'); // only in the picks
  assert.equal(names.get('LOW'), "Lowe's");
  assert.equal(names.get('ON'), 'ON Semiconductor'); // the first list that names a symbol wins
  assert.equal(names.get('SHOP'), 'Shopify');
  assert.equal(names.get('CPRT'), 'Copart');
  assert.equal(names.has('ZZZZ'), false); // nasdaqTrader is not used
});

test('a Korean symbol is also found by its six-digit code and under the other market suffix', () => {
  const names = buildLocalNameMap({ indexMaps: INDEX_MAPS, recommendations: RECOMMENDATIONS });
  assert.equal(names.get('005930'), '삼성전자');
  assert.equal(lookupLocalName(names, '005930.KQ'), '삼성전자');
  assert.equal(lookupLocalName(names, '035720.KS'), '카카오');
  assert.equal(lookupLocalName(names, '999999.KS'), null);
  assert.equal(lookupLocalName(names, 'NOPE'), null);
  assert.equal(lookupLocalName(names, ''), null);
  assert.equal(lookupLocalName(names, null), null);
});

test('buildLocalNameMap tolerates missing and malformed input', () => {
  for (const input of [undefined, {}, { indexMaps: null, recommendations: null }, { indexMaps: { kospi200: 'x' }, recommendations: [] }]) {
    assert.equal(buildLocalNameMap(input).size, 0);
  }
  const names = buildLocalNameMap({
    indexMaps: { kospi200: [null, {}, { symbol: 5, name: 'x' }, { symbol: '000100.KS', name: '  유한양행  ' }, { symbol: '000120.KS', name: '' }] },
  });
  assert.deepEqual([...names.keys()].sort(), ['000100', '000100.KS']);
  assert.equal(names.get('000100.KS'), '유한양행');
});

test('mapKrxRow reads the short code with or without a leading letter and drops rows without a code or a name', () => {
  assert.deepEqual(mapKrxRow({ srtnCd: 'A005930', itmsNm: '삼성전자' }), { code: '005930', name: '삼성전자' });
  assert.deepEqual(mapKrxRow({ srtnCd: '5930', itmsNm: '삼성전자' }), { code: '005930', name: '삼성전자' });
  assert.deepEqual(mapKrxRow({ ISU_SRT_CD: '068270', ITM_NM: '셀트리온' }), { code: '068270', name: '셀트리온' });
  assert.deepEqual(mapKrxRow({ itmsCd: '035720', itmsNm: '카카오' }), { code: '035720', name: '카카오' });
  // No code: the old mapping padded the empty code to "000000" for every such row.
  assert.equal(mapKrxRow({ itmsNm: '코드 없는 행' }), null);
  assert.equal(mapKrxRow({ srtnCd: 'A005930' }), null);
  assert.equal(mapKrxRow({ srtnCd: 'KR7005930003', itmsNm: '삼성전자' }), null);
  assert.equal(mapKrxRow(null), null);
});

test('a name held by the repository files is returned without a request', async () => {
  fetchCalls.length = 0;
  assert.equal(await getCompanyNameByYahooSymbol('005930.KS'), '삼성전자');
  assert.equal(await getCompanyNameByYahooSymbol('010060.KS'), 'OCI홀딩스');
  assert.equal(await getCompanyNameByYahooSymbol('LOW'), "Lowe's");
  assert.equal(await getCompanyNameByYahooSymbol('CPRT'), 'Copart');
  assert.equal(fetchCalls.length, 0);
});

test('a symbol that is not Korean and not in the files gives null without a request', async () => {
  fetchCalls.length = 0;
  assert.equal(await getCompanyNameByYahooSymbol('NOPE'), null);
  assert.equal(await getCompanyNameByYahooSymbol(''), null);
  assert.equal(await getCompanyNameByYahooSymbol(undefined), null);
  assert.equal(fetchCalls.length, 0);
});

test('a Korean symbol missing from the files is looked up in the directory, with one request per process', async () => {
  fetchCalls.length = 0;
  assert.equal(await getCompanyNameByYahooSymbol('000660.KS'), 'SK하이닉스');
  assert.equal(await getCompanyNameByYahooSymbol('068270.KQ'), '셀트리온');
  assert.equal(await getCompanyNameByYahooSymbol('123456.KS'), null);
  assert.equal(fetchCalls.length, 1);
  assert.match(fetchCalls[0], /^https:\/\/apis\.data\.go\.kr\//);
});

// Runs the lookup for `symbols` in a fresh process whose directory request never answers.
// A fresh process is needed because the module remembers its one directory request.
function lookupWithSilentDirectory(cwd, symbols) {
  const script = `
    process.chdir(${JSON.stringify(cwd)});
    process.env.DATA_API_KEY = 'dummy';
    let calls = 0;
    globalThis.fetch = (url, init) => {
      calls += 1;
      // Never answers. Only the abort signal that the module passes can end the request.
      return new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
      });
    };
    const realTimeout = AbortSignal.timeout;
    AbortSignal.timeout = ms => { globalThis.timeoutMs = ms; return realTimeout.call(AbortSignal, 50); };
    const { getCompanyNameByYahooSymbol } = await import(${JSON.stringify(MODULE_URL)});
    // The timeout timer does not keep the process alive, and the stand-in fetch holds no socket,
    // so this timer does. A real request keeps the process alive through its connection.
    const keepAlive = setTimeout(() => {}, 30_000);
    const started = Date.now();
    const results = [];
    for (const symbol of ${JSON.stringify(symbols)}) {
      try { results.push(await getCompanyNameByYahooSymbol(symbol)); } catch (err) { results.push('rejected:' + err.name); }
    }
    clearTimeout(keepAlive);
    console.log(JSON.stringify({ calls, timeoutMs: globalThis.timeoutMs, results, tookMs: Date.now() - started }));
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(child.status, 0, child.stderr);
  return { ...JSON.parse(child.stdout.trim().split('\n').pop()), stderr: child.stderr };
}

test('an unreachable directory fails within the timeout instead of hanging, and is not retried', () => {
  const emptyDir = makeWorkDir(); // the two data files, and no saved directory
  try {
    const out = lookupWithSilentDirectory(emptyDir, ['111111.KS', '222222.KQ']);
    assert.equal(out.calls, 1, 'the failed request is not repeated for the second symbol');
    assert.equal(out.timeoutMs, 8000, 'the request carries an 8-second timeout');
    assert.deepEqual(out.results, ['rejected:TimeoutError', 'rejected:TimeoutError']);
    assert.ok(out.tookMs < 5000, `expected a quick failure, took ${out.tookMs} ms`);
    assert.match(out.stderr, /\[KRX\] directory request failed: no answer within 8000 ms/);
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
  }
});

test('after a failed request the directory saved by an earlier run is used', () => {
  // workDir holds cache/krx-directory.json, written by the successful lookup in the test above.
  const out = lookupWithSilentDirectory(workDir, ['000660.KS', '222222.KQ']);
  assert.equal(out.calls, 1);
  assert.deepEqual(out.results, ['SK하이닉스', null]);
  assert.match(out.stderr, /\[KRX\] using the saved directory/);
});
