// Checks that the core modules exist and export the names the rest of the
// project relies on. Importing a module must have no side effects (no writes,
// no network calls), so this script only inspects export names. It must never
// run a data pipeline.
import { existsSync } from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

// Repository root (this file lives in tools/), so the check does not depend
// on the directory it is started from.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Module path (relative to the repository root) -> named exports it must have.
const required = {
  'src/config.js': ['CONFIG','PATHS','HEADERS_HTML','HEADERS_JSON'],
  'src/util.js': ['sleep','nowKSTISO','seededRandom','pickDeterministic','chunkArray','withTimeout'],
  'src/net.js': ['noteStatus','nextDelay','fetchWithTimeout','fetchWithRetry','testConnectivity','setDeadline'],
  'src/io.js': ['loadJSON','saveJSON','writeAtomically','tryPullRemote','tryPushRemote'],
  'src/maps.js': ['TICKER_MAP','STATIC_SECTORS','looksKorean','looksSymbol'],
  'src/sources/yahoo.js': ['yahooTrending','yahooPredefined','yahooQuoteSummary','yahooChartCloses','yahooSearchSymbol'],
  'src/sources/naver.js': ['naverSectorKR','naverPopularKR'],
  'src/classify.js': ['annualizedVol','classify','ensureMetrics'],
  'src/recommend.js': ['buildTrendingPools','fetchSectorByTicker','fetchSector','tryFetchAndEnrich','sortData','pruneEmptyMarkets','rotateFromPools','writeSmartFallback'],
  'src/index.js': []
};

const errors = [];

for (const [file, exportNames] of Object.entries(required)) {
  const absPath = path.join(ROOT, file);
  if (!existsSync(absPath)) {
    errors.push(`Missing file: ${file}`);
    continue;
  }
  let mod;
  try {
    mod = await import(pathToFileURL(absPath).href);
  } catch (e) {
    errors.push(`Failed to load ${file}: ${e.message}`);
    continue;
  }
  for (const name of exportNames) {
    if (!(name in mod)) errors.push(`Missing export ${name} in ${file}`);
  }
}

if (errors.length) {
  console.error(`Structure check failed: ${errors.length} problem(s)`);
  for (const line of errors) console.error(`  - ${line}`);
  process.exit(1);
}

console.log('All modules present with required exports');
