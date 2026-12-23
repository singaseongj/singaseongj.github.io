import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { BUCKET_SIZE, SCORE_MAX, SCORE_MIN, validateRecommendations } from '../tools/validate-recs.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VALIDATE_RECS_CLI = path.join(ROOT, 'tools', 'validate-recs.js');
const VALIDATE_STRUCTURE_CLI = path.join(ROOT, 'tools', 'validate-structure.js');

function item(name, overrides = {}) {
  return {
    name,
    sector: 'Technology',
    ticker: `T-${name}`,
    score: 90,
    reasons: [],
    ...overrides
  };
}

// A minimal valid object: two markets, six items in total.
function validFixture() {
  return {
    lastUpdated: '2026-12-10T05:01:09+09:00',
    KOSPI: {
      safe: [item('Alpha'), item('Bravo')],
      aggressive: [item('Charlie'), item('Delta')]
    },
    'S&P 500': {
      safe: [item('Echo')],
      aggressive: [item('Foxtrot')]
    }
  };
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'validate-recs-test-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a valid fixture passes, with a warning for each list shorter than five', () => {
  const result = validateRecommendations(validFixture());
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, [
    'KOSPI.safe has 2 item(s), 5 expected',
    'KOSPI.aggressive has 2 item(s), 5 expected',
    'S&P 500.safe has 1 item(s), 5 expected',
    'S&P 500.aggressive has 1 item(s), 5 expected',
  ]);
  assert.match(result.summary, /2 market\(s\), 6 item\(s\)/);
});

test('full lists with distinct tickers give no warning', () => {
  const names = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel', 'India', 'Juliett'];
  const fixture = {
    lastUpdated: '2026-12-10T05:01:09+09:00',
    KOSPI: { safe: names.slice(0, 5).map(n => item(n)), aggressive: names.slice(5).map(n => item(n)) },
  };
  const result = validateRecommendations(fixture);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(BUCKET_SIZE, 5);
});

test('a ticker listed twice in one market is a warning, in one list or across both', () => {
  const fixture = validFixture();
  fixture.KOSPI.aggressive.push(item('Alpha Holdings', { ticker: 't-alpha' })); // the same ticker as Alpha, in other letter case
  fixture['S&P 500'].safe.push(item('Echo Class B', { ticker: 'T-Echo' }));
  const result = validateRecommendations(fixture);
  assert.deepEqual(result.errors, []);
  assert.ok(result.warnings.includes('KOSPI lists ticker T-ALPHA 2 times (safe, aggressive)'), JSON.stringify(result.warnings));
  assert.ok(result.warnings.includes('S&P 500 lists ticker T-ECHO 2 times (safe, safe)'), JSON.stringify(result.warnings));
  // The same ticker in two different markets is not a repeat: a company can be in two indexes.
  const twoMarkets = validFixture();
  twoMarkets['S&P 500'].safe.push(item('Alpha', { ticker: 'T-Alpha' }));
  assert.ok(!validateRecommendations(twoMarkets).warnings.some(w => w.includes('lists ticker')));
});

test('duplicate names within one bucket fail', () => {
  const fixture = validFixture();
  fixture.KOSPI.safe.push(item('Alpha'));
  const result = validateRecommendations(fixture);
  assert.ok(
    result.errors.some(e => e.includes('KOSPI.safe') && e.includes('duplicate name "Alpha"')),
    `expected a duplicate-name error, got: ${JSON.stringify(result.errors)}`
  );
});

test('the same name in the safe and aggressive buckets is allowed', () => {
  const fixture = validFixture();
  fixture.KOSPI.aggressive.push(item('Alpha'));
  const result = validateRecommendations(fixture);
  assert.deepEqual(result.errors, []);
});

test('a missing lastUpdated fails', () => {
  const fixture = validFixture();
  delete fixture.lastUpdated;
  const result = validateRecommendations(fixture);
  assert.ok(result.errors.some(e => e.includes('lastUpdated')), JSON.stringify(result.errors));
});

test('a lastUpdated that is not a date fails', () => {
  const fixture = validFixture();
  fixture.lastUpdated = 'not a date';
  const result = validateRecommendations(fixture);
  assert.ok(result.errors.some(e => e.includes('not a valid date')), JSON.stringify(result.errors));
});

test('an empty bucket is a warning when the other bucket has items', () => {
  const fixture = validFixture();
  fixture.KOSPI.aggressive = [];
  fixture.KOSPI.safe.push(item('Golf'), item('Hotel'));
  const result = validateRecommendations(fixture);
  assert.deepEqual(result.errors, []);
  assert.ok(result.warnings.some(w => w.includes('KOSPI.aggressive is empty')), JSON.stringify(result.warnings));
});

test('a market with both buckets empty fails', () => {
  const fixture = validFixture();
  fixture['S&P 500'] = { safe: [], aggressive: [] };
  const result = validateRecommendations(fixture);
  assert.ok(result.errors.some(e => e.includes('S&P 500.safe is empty')), JSON.stringify(result.errors));
  assert.ok(result.errors.some(e => e.includes('S&P 500.aggressive is empty')), JSON.stringify(result.errors));
});

test('fewer than six items in total fails', () => {
  const fixture = validFixture();
  fixture['S&P 500'] = { safe: [item('Echo')], aggressive: [item('Foxtrot')] };
  fixture.KOSPI = { safe: [item('Alpha')], aggressive: [item('Charlie')] };
  const result = validateRecommendations(fixture);
  assert.ok(result.errors.some(e => e.includes('only 4 items in total')), JSON.stringify(result.errors));
});

test('an item without a string name or ticker fails', () => {
  const fixture = validFixture();
  fixture.KOSPI.safe.push({ ticker: 'X1', score: 88 });
  fixture.KOSPI.safe.push(item('Hotel', { ticker: 42 }));
  const result = validateRecommendations(fixture);
  assert.ok(result.errors.some(e => e.includes('name must be a non-empty string')), JSON.stringify(result.errors));
  assert.ok(result.errors.some(e => e.includes('ticker must be a string')), JSON.stringify(result.errors));
});

test('a score that is present but not a finite number fails', () => {
  const fixture = validFixture();
  fixture.KOSPI.safe[0].score = '12';
  fixture.KOSPI.safe[1].score = Infinity;
  const result = validateRecommendations(fixture);
  const scoreErrors = result.errors.filter(e => e.includes('score must be a finite number'));
  assert.equal(scoreErrors.length, 2, JSON.stringify(result.errors));
});

test('a score outside the 80 to 100 scale fails, and the two ends pass', () => {
  for (const score of [79, 79.99, 100.01, 101, 0, 50, -5]) {
    const fixture = validFixture();
    fixture.KOSPI.safe[0].score = score;
    const result = validateRecommendations(fixture);
    const rangeErrors = result.errors.filter(e => e.includes('score must be from 80 to 100'));
    assert.equal(rangeErrors.length, 1, `score ${score}: ${JSON.stringify(result.errors)}`);
  }
  for (const score of [SCORE_MIN, 80, 86.5, 100, SCORE_MAX]) {
    const fixture = validFixture();
    fixture.KOSPI.safe[0].score = score;
    assert.deepEqual(validateRecommendations(fixture).errors, [], `score ${score}`);
  }
  assert.equal(SCORE_MIN, 80);
  assert.equal(SCORE_MAX, 100);
});

test('a null score is allowed: it means the score is unknown', () => {
  const fixture = validFixture();
  fixture.KOSPI.safe[0].score = null;
  assert.deepEqual(validateRecommendations(fixture).errors, []);
});

test('a missing score is allowed', () => {
  const fixture = validFixture();
  delete fixture.KOSPI.safe[0].score;
  const result = validateRecommendations(fixture);
  assert.deepEqual(result.errors, []);
});

// A pick with the fields of scoreVersion 2, as fetchStockInfo.js writes it.
const DETAILS = {
  factors: { trend: 73, value: null, stability: 0, attention: 100 },
  figures: { ret60: 12.3, fromHigh: -3.1, vol60: 40.2, marketCap: 2.1e13, loss: true, per: null, forwardPer: 8.1, pbr: 0.9, dividendYield: 0, targetUpside: 12.5, sectorRet20: 8.8 },
  flags: ['hot', 'new'],
};
// Errors of a file whose first pick has these fields.
function errorsWith(fields, top = {}) {
  const fixture = { ...validFixture(), ...top };
  Object.assign(fixture.KOSPI.safe[0], fields);
  return validateRecommendations(fixture).errors;
}

test('the parts, figures and flags of a pick are accepted, unknown ones as null, and may be missing', () => {
  assert.deepEqual(errorsWith(DETAILS, { scoreVersion: 2 }), []);
  assert.deepEqual(errorsWith({ factors: null, figures: null, flags: [] }), []);
  assert.deepEqual(errorsWith({ figures: {}, flags: null }), []);
  // scoreVersion is no market, and a file without it stays valid.
  const withVersion = validateRecommendations({ ...validFixture(), scoreVersion: 2 });
  assert.deepEqual(withVersion, validateRecommendations(validFixture()));
});

test('a part of the score must be a whole number from 0 to 100 or null', () => {
  for (const value of [-1, 101, 50.5, '73', NaN, true, undefined]) {
    const errors = errorsWith({ factors: { ...DETAILS.factors, trend: value } });
    assert.equal(errors.length, 1, String(value));
    assert.match(errors[0], /KOSPI\.safe\[0\] factors\.trend must be a whole number from 0 to 100 or null/);
  }
  for (const factors of [{ value: 1, stability: 2, attention: 3 }, { ...DETAILS.factors, luck: 7 }, [], 'x', 5]) {
    assert.match(errorsWith({ factors })[0], /factors must be null or an object of trend, value, stability, attention/, JSON.stringify(factors));
  }
});

test('a figure must be a finite number or null', () => {
  for (const value of ['9.2', NaN, Infinity, {}, false]) {
    assert.match(errorsWith({ figures: { ...DETAILS.figures, per: value } })[0], /figures\.per must be a finite number or null/, String(value));
  }
  for (const figures of [[1], 'x', 5]) assert.match(errorsWith({ figures })[0], /figures must be null or an object/);
});

test('the mark of a loss is true, false or null', () => {
  for (const loss of [true, false, null]) assert.deepEqual(errorsWith({ figures: { ...DETAILS.figures, loss } }), [], String(loss));
  for (const loss of [0, 1, 'true', -1129, {}]) {
    assert.match(errorsWith({ figures: { ...DETAILS.figures, loss } })[0], /figures\.loss must be true, false or null/, String(loss));
  }
});

test('only known flags are accepted', () => {
  assert.match(errorsWith({ flags: ['hot', 'cheap'] })[0], /unknown flag "cheap"/);
  for (const flags of ['hot', { hot: true }, 1]) assert.match(errorsWith({ flags })[0], /flags must be null or an array/);
});

test('scoreVersion must be a whole number of at least 1', () => {
  for (const scoreVersion of [0, 1.5, '2', null, {}]) assert.match(errorsWith({}, { scoreVersion })[0], /scoreVersion must be a whole number/, JSON.stringify(scoreVersion));
});

test('a non-object top-level value is reported as a warning, not a market', () => {
  const fixture = validFixture();
  fixture.notes = 'free text';
  const result = validateRecommendations(fixture);
  assert.deepEqual(result.errors, []);
  assert.ok(result.warnings.some(w => w.includes('"notes"')), JSON.stringify(result.warnings));
});

test('the real recommendations.json passes', () => {
  const real = JSON.parse(fs.readFileSync(path.join(ROOT, 'recommendations.json'), 'utf8'));
  const result = validateRecommendations(real);
  assert.deepEqual(result.errors, [], `recommendations.json errors: ${JSON.stringify(result.errors)}`);
});

test('the CLI exits 1 for a bad file and 0 for a valid one', () => {
  withTempDir(dir => {
    const badFile = path.join(dir, 'bad.json');
    const badFixture = validFixture();
    badFixture.KOSPI.safe.push(item('Alpha'));
    fs.writeFileSync(badFile, JSON.stringify(badFixture));

    const bad = spawnSync(process.execPath, [VALIDATE_RECS_CLI, badFile], { encoding: 'utf8' });
    assert.equal(bad.status, 1, bad.stderr);
    assert.match(bad.stderr, /duplicate name "Alpha"/);

    const goodFile = path.join(dir, 'good.json');
    fs.writeFileSync(goodFile, JSON.stringify(validFixture()));

    const good = spawnSync(process.execPath, [VALIDATE_RECS_CLI, goodFile], { encoding: 'utf8' });
    assert.equal(good.status, 0, good.stderr);
    assert.match(good.stdout, /valid: 2 market\(s\), 6 item\(s\)/);
  });
});

test('importing src/index.js does not run the pipeline or write recommendations.json', () => {
  // Run the import with a temporary working directory: the pipeline writes its
  // output relative to the working directory, so a regression would show up as a
  // file in the temp directory and leave the repository untouched.
  withTempDir(dir => {
    const indexUrl = pathToFileURL(path.join(ROOT, 'src', 'index.js')).href;
    const run = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', `await import(${JSON.stringify(indexUrl)});`],
      { cwd: dir, encoding: 'utf8', timeout: 60_000 }
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(fs.existsSync(path.join(dir, 'recommendations.json')), false);
    assert.deepEqual(fs.readdirSync(dir), []);
  });
});

test('validate-structure passes and writes no files', () => {
  withTempDir(dir => {
    const run = spawnSync(process.execPath, [VALIDATE_STRUCTURE_CLI], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.deepEqual(fs.readdirSync(dir), []);
  });
});
