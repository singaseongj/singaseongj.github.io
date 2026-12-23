# Recorded Yahoo and Naver chart responses

`tests/market_indexes.test.js` reads these files. They are responses of the Yahoo
Finance v8 chart API and of the chart API of Naver's stock pages, recorded from the
addresses `fetchMarketIndexes.js` requests:

```
https://query1.finance.yahoo.com/v8/finance/chart/<symbol>?range=<1d|5d>&interval=1d
https://api.stock.naver.com/chart/<domestic|foreign>/index/<code>/day?startDateTime=...&endDateTime=...
```

A Yahoo file is named `<symbol without ^>.<range>.json` and a Naver file
`<code without the dot>.day.json`, in a folder named after the time it was recorded
(UTC).

| Folder | Recorded | Files | Market state |
| --- | --- | --- | --- |
| `2026-12-18T0753Z` | 2026-12-18, 07:53 UTC | `^KS11`, `^KQ11`, `^GSPC`, `^NDX`, each with `range=1d` and `range=5d` | Korea: after the 12-18 close. United States: before the 12-18 open, so the last session is 12-17. |
| `2026-12-18T0511Z` | 2026-12-18, about 05:11 UTC | `^KQ11` with `range=1d` and `range=5d` | Korea: during the 12-18 session. The `range=5d` response has `null` as the close of the 12-17 bar. |
| `2026-12-20T0007Z` | 2026-12-20, 00:07 UTC | `^KQ11` with `range=1d` and `range=5d` | Korea: weekend after the 12-18 session. The `range=1d` meta gives 732.52, the 12-16 close, as `chartPreviousClose`: a session behind. The bars and `regularMarketChangePercent` (0.465) give the 12-17 close, 743.46. |
| `2026-12-23T1136Z` | 2026-12-23, 11:36 UTC | `^KS11`, `^KQ11`, `^GSPC`, `^NDX`, each with `range=1d` and `range=5d`, and Naver's `KOSPI`, `KOSDAQ`, `.INX`, `.NDX` from 2025-11-18 on | Korea: after the 12-23 close. United States: before the 12-23 open, so the last session is 12-22. All four `range=5d` responses have `null` as the close of the 12-22 bar. The `range=1d` meta of `^KQ11` gives 746.92, the 12-18 close, two sessions behind, and that of `^GSPC` gives 7301.33, the 12-18 close, one session behind. |

## What was kept

Each file is trimmed to the fields the fetcher or its tests read. No value was
changed.

- `meta`: `currency`, `symbol`, `regularMarketTime`, `gmtoffset`, `regularMarketPrice`,
  `chartPreviousClose`, `dataGranularity`, `range`, and `regularMarketChangePercent`.
- `timestamp`: the start time of each bar.
- `indicators.quote[0].close`: the close of each bar.
- Naver: `localDate`, `closePrice` and `accumulatedTradingVolume` of each bar, one bar per line.

`regularMarketChangePercent` is Yahoo's own figure for the daily change, with three
decimals. The fetcher derives a third previous close from it, and the tests also
compare the fetcher's result with it.

## What the files show

`meta.chartPreviousClose` is the close before the first bar of the requested range.
In `2026-12-18T0753Z`, `^KS11` has a price of 5150.48:

| Response | `chartPreviousClose` | Change against it |
| --- | --- | --- |
| `KS11.1d.json` | 5153.66, the 12-17 close | -0.06 %, the daily change |
| `KS11.5d.json` | 5064.32, the 12-11 close | +1.70 %, the change over five sessions |

The daily bars of `KS11.5d.json` are 12-14 5131.24, 12-15 5010.04, 12-16 5039.69,
12-17 5153.66 and 12-18 5150.48.

The Naver lists of `2026-12-23T1136Z` hold the same sessions and closes as Yahoo's
two-year chart of that day, which was compared by hand. The tests cut them at an
earlier date to stand for what Naver had at the time of an earlier capture.

## Edited copies

Some tests change a copy of a recorded response in memory, for example to add a
bar or to make the two responses disagree. Those tests say "edited" in their
name. The files in this folder are never edited.
