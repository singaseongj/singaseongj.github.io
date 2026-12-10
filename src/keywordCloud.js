// src/keywordCloud.js
// Builds keyword.json, the Korean keyword cloud data shown on stocks.html,
// from data/tags.json.
//
// - buildKeywordSnapshot(tags) is a pure function. It never mutates its input.
// - writeKeywordSnapshot(root) reads data/tags.json under `root` and writes
//   keyword.json atomically (temporary file, then rename).
//
// Importing this module has no side effects. The CLI at the bottom runs only
// when this file is executed directly (node src/keywordCloud.js).
import { readFile, writeFile, rename, rm } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DEFAULT_LIMIT = 30;
const HANGUL = /[가-힣]/;

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

// Accept only http(s) links from the source data. Anything else (javascript:, data:, junk) is dropped.
function safeHttpUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

export function buildKeywordSnapshot(tags, limit = DEFAULT_LIMIT) {
  // Tolerate missing sections and malformed entries. Never mutate the input.
  const source = tags && typeof tags === 'object' ? tags : {};
  const maxKeywords = Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_LIMIT;
  const translations = source.translations && typeof source.translations === 'object' ? source.translations : {};
  const pool = [
    ...asArray(source.keywords),
    ...asArray(source.discovered_keywords),
    ...asArray(source.top_keywords),
  ];

  const seen = new Set();
  const keywords = [];
  for (const entry of pool) {
    if (!entry || typeof entry !== 'object') continue;
    const translation = entry.term === undefined ? undefined : translations[entry.term];
    const termKo = String(
      entry.term_ko || (typeof translation === 'string' ? translation : translation?.ko) || entry.term || ''
    ).trim();
    if (!HANGUL.test(termKo) || seen.has(termKo)) continue;
    seen.add(termKo);

    const score = Number(entry.weight ?? entry.score ?? entry.count);
    // Entries without a usable weight get a descending fallback so the cloud keeps its order.
    const weight = Number.isFinite(score) && score > 0 ? score : Math.max(1, maxKeywords - keywords.length);
    const defaultUrl = `https://www.google.com/search?q=${encodeURIComponent(termKo)}&tbm=nws&hl=ko&gl=KR&ceid=KR%3Ako`;
    const url = safeHttpUrl(entry.search?.ko) ?? defaultUrl;

    keywords.push({ term: entry.term || termKo, term_ko: termKo, weight, search: { ko: url } });
    if (keywords.length >= maxKeywords) break;
  }

  if (!keywords.length) {
    throw new Error('No Korean keywords in data/tags.json; generate tags with GPT_API first.');
  }

  return {
    generatedAt: source.metadata?.generated_at || source.generatedAt || source.generated_at || source.date || null,
    language: 'ko',
    source: 'data/tags.json',
    keywords,
  };
}

// Write JSON to a temporary file first, then rename it over the target.
// A failed write therefore never leaves a half-written keyword.json behind.
async function writeJsonAtomic(file, data) {
  const tmp = `${file}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

export async function writeKeywordSnapshot(root = ROOT) {
  const tagsPath = path.join(root, 'data', 'tags.json');
  let tags;
  try {
    tags = JSON.parse(await readFile(tagsPath, 'utf8'));
  } catch (err) {
    throw new Error(`Cannot read ${tagsPath}: ${err.message}`);
  }
  const snapshot = buildKeywordSnapshot(tags);
  await writeJsonAtomic(path.join(root, 'keyword.json'), snapshot);
  return snapshot;
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(path.resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(entry) === fileURLToPath(import.meta.url);
  }
}

// CLI: `node src/keywordCloud.js` regenerates keyword.json from data/tags.json.
if (isDirectRun()) {
  writeKeywordSnapshot().then(
    () => console.log('[keywords] Generated keyword.json'),
    (err) => {
      console.error('[keywords:error]', err.message);
      process.exitCode = 1;
    }
  );
}
