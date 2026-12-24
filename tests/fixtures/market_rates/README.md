# Answers of the rate sources

`tests/market_rates.test.js` reads these files. They are cut from real answers of the services that
`src/data/marketRates.js` asks, saved on 2026-12-24 between 07:28 and 08:00 UTC.

| File | Source | Kept |
| --- | --- | --- |
| `krBase.ecos.json` | Bank of Korea, `722Y001` `D` `0101000`, base rate | 2026-11-24 to 11-27 with the change on 11-26, and 12-19 to 12-22, the newest day at that time |
| `kr3y.ecos.json` | `817Y002` `D` `010200000`, government bonds of 3 years | 2026-09-22, 09-23 and 09-28, the days around the Chuseok holidays, and 12-17 to 12-23 |
| `kr10y.ecos.json` | `817Y002` `D` `010210000`, government bonds of 10 years | 2026-12-17 to 12-23 |
| `usdkrw.ecos.json` | `731Y003` `D` `0000003`, won per dollar at 15:30 | 2025-12-29, 12-30 and 2026-01-02, the days around the new year, and 2026-12-17 to 12-23 |
| `chipExports.ecos.json` | `403Y001` `M` `3091AA`, export value index of semiconductors | 2025-10, 2025-11 and 2026-08 to 2026-11, the newest month at that time |
| `refused.ecos.json` | The answer to a key that does not exist | Everything |
| `none.ecos.json` | The answer when there is no data for the days asked for | Everything |
| `2026.treasury.csv` | US Treasury, daily par yield curve of 2026 | The header, the newest five days and the first three |
| `2025.treasury.csv` | The same for 2025 | The header and the last three days |
| `2010.treasury.csv` | The same for 2010 | The header and five days around Columbus Day |
| `effr.nyfed.json` | New York Fed, `unsecured/effr/last/750.json` | The newest five days, and the days around the changes of the target range on 2026-12-10 and 2026-09-17 |

## What was kept

No value was changed. Days are missing where rows were left out.

- Bank of Korea: `STAT_CODE`, `ITEM_CODE1`, `ITEM_NAME1`, `UNIT_NAME`, `TIME` and `DATA_VALUE` of each row.
  `list_total_count` is the number of the rows that were kept. The answers came to the public key `sample`, which gives
  at most 10 rows at a time. No other key was used, and none is in the files.
- US Treasury: whole lines, newest first as in the source.
- New York Fed: `effectiveDate`, `targetRateFrom` and `targetRateTo` of each day.

## What the files show

- The Bank of Korea sends numbers as text without zeros at the end (`3.66`, `1350`), the oldest row first, and no row
  for a day without trading. The base rate has a row for every day of the calendar and is two days behind.
- It refuses a request with HTTP 200 and a code.
- The bond market was closed on Columbus Day 2010, and the Treasury's file has that day without a value.
- For a year that has not begun the Treasury answers with HTTP 404. That page is not kept here.
- The new target range of the Fed counts from the day after the decision.

## Edited copies

Some tests change a copy in memory, for example to take away the newest row or to blank a cell. Those tests say
"edited" in their name. The files in this folder are never edited.
