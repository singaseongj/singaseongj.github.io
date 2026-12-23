// Tests for the rank correlation of tools/backtestAttractiveness.mjs, which stocks/rationale.html cites.
// The tool itself is run by hand, because it needs the network. Importing it runs nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rankCorrelation } from '../tools/backtestAttractiveness.mjs';

const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} against ${expected}`);

test('the rank correlation is 1 for the same order and -1 for the opposite one, whatever the distances', () => {
  near(rankCorrelation([80, 85, 90, 100], [-0.5, 0.01, 0.02, 9]), 1);
  near(rankCorrelation([80, 85, 90, 100], [4, 3, 2, 1]), -1);
});

test('the rank correlation agrees with the known formula, and equal values share a rank', () => {
  // Without equal values: 1 - 6 x sum of the squared rank differences / (n x (n^2 - 1)).
  near(rankCorrelation([1, 2, 3, 4, 5], [2, 1, 4, 3, 5]), 1 - (6 * 4) / (5 * 24));
  // Ranks 1, 2.5, 2.5, 4 against 1, 2, 3, 4: covariance 4.5, sums of squares 4.5 and 5.
  near(rankCorrelation([80, 90, 90, 100], [1, 2, 3, 4]), 4.5 / Math.sqrt(4.5 * 5));
});

test('there is no rank correlation when all values of one side are equal', () => {
  assert.equal(rankCorrelation([90, 90, 90], [1, 2, 3]), null);
  assert.equal(rankCorrelation([], []), null);
});
