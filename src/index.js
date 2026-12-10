import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG, PATHS } from './config.js';
import { nowKSTISO } from './util.js';
import { setDeadline, testConnectivity } from './net.js';
import { tryFetchAndEnrich, sortData, pruneEmptyMarkets, rotateFromPools, writeSmartFallback } from './recommend.js';
import { writeAtomically } from './io.js';

const args = new Set(process.argv.slice(2));
const FORCE = args.has('--force');

setDeadline(Number(process.env.HARD_DEADLINE_MS || CONFIG.RUN_TIMEOUT_MS));

async function main() {
  if (!(await testConnectivity())) {
    await writeSmartFallback('no_connectivity', PATHS);
    return;
  }
  try {
    const { data } = await tryFetchAndEnrich();
    let out = sortData(data);
    out.lastUpdated = nowKSTISO();
    out.mode = 'live';
    pruneEmptyMarkets(out);
    await writeAtomically(PATHS.OUT_FILE, JSON.stringify(out, null, 2));
  } catch (e) {
    const rotated = rotateFromPools();
    let out = sortData(rotated);
    out.lastUpdated = nowKSTISO();
    out.mode = 'rotation';
    pruneEmptyMarkets(out);
    await writeAtomically(PATHS.OUT_FILE, JSON.stringify(out, null, 2));
  }
}

// Run the pipeline only when this file is executed directly
// (npm run build:recs, or node src/index.js). Importing this module from
// another file, such as tools/validate-structure.js, must not fetch data
// or overwrite recommendations.json.
const IS_DIRECT_RUN = Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (IS_DIRECT_RUN) {
  main().catch(async () => {
    await writeSmartFallback('unhandled', PATHS);
  });
}
