// The marks that src/data/exchangeMarks.js can write are the ones whose meaning the chat context and the formula page give.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MARK_NAMES } from '../src/data/exchangeMarks.js';
import { EXCHANGE_MARKS } from '../src/chatContext.js';

test('every mark of the exchange is explained to the bot and on the formula page', () => {
  const explained = EXCHANGE_MARKS instanceof Map ? [...EXCHANGE_MARKS.keys()] : Object.keys(EXCHANGE_MARKS);
  assert.deepEqual([...MARK_NAMES].sort(), explained.sort());
  const page = readFileSync(new URL('../stocks/rationale.html', import.meta.url), 'utf8');
  for (const name of MARK_NAMES) assert.ok(page.includes(name), name);
});
