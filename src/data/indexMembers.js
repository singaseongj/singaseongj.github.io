// src/data/indexMembers.js
// Index membership checks that need no HTML parser, so the pool builder can use them
// without loading cheerio (see src/data/indexSources.js for the list parsers).

/**
 * Universe names whose symbol is a member of an index, and the names dropped.
 * members is a Map or Set keyed by symbol; toSymbol turns a universe name (a
 * ticker or a company name) into a symbol in the same form, or a falsy value.
 * The pool builder seeds its universe with the previous pools, so without this a
 * company that has left the index (EA, ON) stayed a candidate. A name that maps
 * to no symbol is dropped, because it cannot be checked. With fewer than
 * minMembers members (a missing or broken list) nothing is dropped.
 */
export function keepIndexMembers(names, members, toSymbol, { minMembers = 50 } = {}) {
  const list = Array.isArray(names) ? names : [];
  const size = members instanceof Map || members instanceof Set ? members.size : 0;
  if (size < minMembers) return { kept: list, dropped: [] };
  const kept = [];
  const dropped = [];
  for (const raw of list) {
    const sym = toSymbol(raw);
    if (sym && members.has(sym)) kept.push(raw);
    else dropped.push(raw);
  }
  return { kept, dropped };
}
