// Static checks of src/template.html, the source of stocks.html.
// The template is read as text. No browser is started. Each item becomes its own
// test, so a failure names the exact id, i18n key, fetch path or count that broke.
// Run with: node --test tests/stocks_page.test.js
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATE_PATH = path.join(REPO_ROOT, 'src', 'template.html');
const template = await readFile(TEMPLATE_PATH, 'utf8');

// Ids that scripts look up but that are created at runtime rather than written into the markup.
// Each entry must give its reason. Keep this list empty unless a script really creates the element.
const RUNTIME_IDS = new Map([
  // ['example-id', 'Created by renderSomething() with document.createElement; never in the markup.'],
]);

// Files that a publish writes and that the page can do without, so a checkout may lack them until the first
// publish that writes them. Each entry gives its reason and is checked against the build's list of data files.
const OPTIONAL_FILES = new Map([
  ['data/market-trends.json', 'Written by fetchStockInfo.js with recommendations.json. Without it the page hides 업종 흐름.'],
  ['data/market-rates.json', 'Written by fetchMarketRates.js. Without it the page hides 금리·환율·수출.'],
  ['data/company-facts.json', 'Written by fetchCompanyFacts.js. Without it the picks have no warnings, results or filings.'],
]);

const AD_LOADER = 'pagead2.googlesyndication.com/pagead/js/adsbygoogle.js';
const DATE_PLACEHOLDER = '{{CURRENT_DATE}}';

// Source text of every inline <script> block (scripts with a src attribute are external and skipped).
function inlineScriptText(html) {
  const blocks = [];
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (!/\bsrc\s*=/i.test(match[1])) blocks.push(match[2]);
  }
  return blocks.join('\n');
}

// The markup outside <script> elements: what exists in the page before any script runs.
function markupOutsideScripts(html) {
  return html.replace(/<script\b[\s\S]*?<\/script>/gi, '');
}

const scripts = inlineScriptText(template);
const markup = markupOutsideScripts(template);

// Ids looked up with getElementById('x') or querySelector('#x') / querySelectorAll('#x ...').
function idsReferencedByScripts(source) {
  const ids = new Set();
  for (const match of source.matchAll(/getElementById\(\s*(['"])([^'"]+)\1\s*\)/g)) ids.add(match[2]);
  for (const match of source.matchAll(/querySelector(?:All)?\(\s*(['"])#([A-Za-z][\w-]*)/g)) ids.add(match[2]);
  return ids;
}

function idsInMarkup(html) {
  return new Set([...html.matchAll(/\sid\s*=\s*(['"])([^'"]+)\1/g)].map(match => match[2]));
}

// Keys defined in the `ko` block of the translations object.
// Parsed with a simple regex: the block ends at the first line that holds only a closing brace.
function koTranslationKeys(source) {
  const block = source.match(/\bko\s*:\s*\{([\s\S]*?)^\s*\}/m);
  if (!block) return null;
  return new Set([...block[1].matchAll(/^\s*['"]?([A-Za-z_$][\w$]*)['"]?\s*:/gm)].map(match => match[1]));
}

function dataI18nKeys(html) {
  return new Set([...html.matchAll(/\bdata-i18n\s*=\s*(['"])([^'"]*)\1/g)].map(match => match[2]));
}

// Literal first arguments of fetch('...'), fetch("...") and the page's fetchJson('...') helper.
// Template literals such as `data/x.json?_=${Date.now()}` contribute their static prefix ("data/x.json"),
// because the cache-buster suffix does not change which file is requested.
// Not checked, on purpose:
//   fetch(url) / fetchJson(url)  a variable; its value is set elsewhere at runtime.
//   a template literal that starts with a ${...} expression, since its path has no static part.
function literalFetchPaths(source) {
  const quoted = [...source.matchAll(/\b(?:fetch|fetchJson)\(\s*(['"])([^'"]*)\1/g)].map(match => match[2]);
  const templated = [...source.matchAll(/\b(?:fetch|fetchJson)\(\s*`([^`]*)`/g)]
    .map(match => match[1].split('${')[0])
    .filter(prefix => prefix !== '' && !prefix.startsWith('$'));
  return [...new Set([...quoted, ...templated])];
}

// Schemes such as https:, data: or blob:, and protocol-relative //host URLs, are not repository files.
function isExternalUrl(raw) {
  return /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//');
}

// Drop the query string and hash, which do not change which file is requested.
function fetchFilePath(raw) {
  return raw.split(/[?#]/)[0];
}

async function isRepoFile(relPath) {
  // A leading slash means the site root. On GitHub Pages the site root is this repository's root.
  const absolute = path.resolve(REPO_ROOT, relPath.replace(/^\/+/, ''));
  if (!absolute.startsWith(REPO_ROOT + path.sep)) return false;
  try {
    return (await stat(absolute)).isFile();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Rule 1: every id referenced by the inline scripts exists in the markup
// ---------------------------------------------------------------------------
const referencedIds = idsReferencedByScripts(scripts);
const markupIds = idsInMarkup(markup);

test('rule 1: the scan finds ids referenced by inline scripts', () => {
  assert.ok(referencedIds.size > 0, 'no getElementById / querySelector id references found; the scan is broken');
});

for (const id of [...referencedIds].sort()) {
  test(`rule 1: script id "${id}" exists as id="${id}" in the markup`, () => {
    assert.ok(
      markupIds.has(id) || RUNTIME_IDS.has(id),
      `id="${id}" is referenced by an inline script but is not in the template markup, and is not an allowlisted runtime id`
    );
  });
}

test('rule 1: every runtime id allowlist entry has a reason and is still used by a script', () => {
  for (const [id, reason] of RUNTIME_IDS) {
    assert.ok(typeof reason === 'string' && reason.trim() !== '', `RUNTIME_IDS entry "${id}" needs a reason`);
    assert.ok(referencedIds.has(id), `RUNTIME_IDS entry "${id}" is no longer referenced by any script; remove it`);
  }
});

// ---------------------------------------------------------------------------
// Rule 2: every data-i18n key exists in translations.ko
// ---------------------------------------------------------------------------
const koKeys = koTranslationKeys(template);
const i18nKeys = dataI18nKeys(template);

test('rule 2: the translations.ko block can be parsed', () => {
  assert.ok(koKeys && koKeys.size > 0, 'could not find a non-empty `ko: { ... }` block in translations');
});

test('rule 2: the scan finds data-i18n keys', () => {
  assert.ok(i18nKeys.size > 0, 'no data-i18n attributes found; the scan is broken');
});

for (const key of [...i18nKeys].sort()) {
  test(`rule 2: data-i18n="${key}" has a translations.ko entry`, () => {
    assert.ok(koKeys && koKeys.has(key), `data-i18n="${key}" has no entry in translations.ko`);
  });
}

// ---------------------------------------------------------------------------
// Rule 3: every literal relative fetch('path') refers to a file in the repository
// ---------------------------------------------------------------------------
const allLiteralFetches = literalFetchPaths(scripts);
// Absolute http(s) and other external URLs are out of scope for this rule.
const localFetchPaths = allLiteralFetches.filter(raw => !isExternalUrl(raw));

test('rule 3: the scan finds literal fetch() paths', () => {
  assert.ok(localFetchPaths.length > 0, 'no literal relative fetch() paths found; the scan is broken');
});

for (const raw of localFetchPaths) {
  test(`rule 3: fetch("${raw}") refers to a file in the repository`, async () => {
    const relPath = fetchFilePath(raw);
    assert.notEqual(relPath, '', `fetch("${raw}") has an empty path`);
    assert.ok(
      await isRepoFile(relPath) || OPTIONAL_FILES.has(relPath),
      `fetch("${raw}") points to "${relPath}", which is not a file in the repository, and is not an optional file`
    );
  });
}

test('rule 3: every optional file has a reason, is still fetched, and is one of the data files that src/build.js checks', async () => {
  const build = await readFile(path.join(REPO_ROOT, 'src', 'build.js'), 'utf8');
  for (const [file, reason] of OPTIONAL_FILES) {
    assert.ok(typeof reason === 'string' && reason.trim() !== '', `OPTIONAL_FILES entry "${file}" needs a reason`);
    assert.ok(localFetchPaths.map(fetchFilePath).includes(file), `OPTIONAL_FILES entry "${file}" is no longer fetched; remove it`);
    assert.ok(build.includes(`{ file: '${file}', validate: `), `src/build.js does not check "${file}"`);
  }
});

// ---------------------------------------------------------------------------
// Rule 4: the AdSense loader appears at most once
// ---------------------------------------------------------------------------
test('rule 4: the AdSense loader URL appears at most once in the template', () => {
  const count = template.split(AD_LOADER).length - 1;
  assert.ok(count <= 1, `AdSense loader URL appears ${count} times; expected at most 1`);
});

// ---------------------------------------------------------------------------
// Rule 5: the template contains exactly one {{CURRENT_DATE}}
// ---------------------------------------------------------------------------
test('rule 5: the template contains exactly one {{CURRENT_DATE}}', () => {
  const count = template.split(DATE_PLACEHOLDER).length - 1;
  assert.equal(count, 1, `found ${count} occurrences of ${DATE_PLACEHOLDER}; expected exactly 1`);
});
