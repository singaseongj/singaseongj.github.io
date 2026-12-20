# Trimmed copies of the index member sources

`tests/index_sources.test.js` reads these files. They are copies of the pages that
`tools/updateDataIndexes.mjs` reads, saved on 2026-12-18 between 11:45 and 11:50 UTC.

| File | Source | Kept |
| --- | --- | --- |
| `sp500.wikipedia.html` | `https://en.wikipedia.org/wiki/List_of_S%26P_500_companies`, the table with id `constituents` | The header row and 10 of 503 member rows: MMM, A, GOOGL, GOOG, BRK.B, BF.B, FOXA, FOX, IBM, OKE |
| `nasdaq100.wikipedia.html` | `https://en.wikipedia.org/wiki/List_of_NASDAQ-100_companies`, the table with id `constituents` | The header row and 7 of 101 member rows: ADBE, GOOGL, GOOG, AAPL, ALAB, HONA, MRNA |
| `kospi200.ko.wikipedia.html` | `https://ko.wikipedia.org/wiki/KOSPI_200`, the table with id `constituents` | The header row and 8 of 201 rows, with codes 282330, 000210, 005930, 0126Z0, 111770, 139480 (twice) and 006110 |
| `kpi200.naver.json` | `https://m.stock.naver.com/api/index/KPI200/enrollStocks?page=1..4&pageSize=50` | 6 of 200 records: the first four, 0126Z0 and 111770 |
| `kosdaq.naver.json` | `https://m.stock.naver.com/api/index/KOSDAQ/enrollStocks?page=1..3&pageSize=50` | 8 of 150 records: the first six, 950260 and 0009K0, in the order Naver sent them |

## What was kept

- HTML: the table element with its attributes, its header row and the listed rows,
  each row exactly as the page had it. The rest of the page was removed.
- JSON: the listed records, each with the fields `stockType`, `stockEndType`,
  `itemCode`, `reutersCode`, `stockName`, `sosok`, `closePrice`, `marketValue`,
  `stockExchangeType` (`code`, `nameKor`, `nameEng`) and `tradeStopType`.

No value was changed.

## What the files show

- The Korean Wikipedia table pairs 111770 with 에이피알 and 139480 with both 영원무역
  and 이마트. Naver gives 111770 as 영원무역. The tool takes members and names from
  Naver and a sector from Wikipedia only where the code and the name agree.
- The Korean Wikipedia table gives the sector of 006110 as a description of the
  business, which is not one of the KOSPI 200 sector names.
- 0126Z0 and 0009K0 are codes that are not six digits. The rest of the pipeline
  reads Korean codes as six digits, so these members are left out and reported.
- The NASDAQ-100 table names its sector column "ICB Industry" followed by a
  footnote marker.

## Edited copies

Some tests change a copy of a record in memory, for example to make it an ETF or to
break the market value order. Those tests say "edited" in their name. The files in
this folder are never edited.
