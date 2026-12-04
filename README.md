# China Macro Flash Notes

A local TypeScript research agent that turns Chinese economic releases and market benchmarks into downloadable English research packages. The app validates readings, computes spreads and saves its analysis alongside the original evidence.

| Note | Calculation |
| --- | --- |
| China Price Flash | National industrial producer output prices, YoY, minus national consumer prices, YoY |
| China Money Supply Flash | Month-end M1 growth, YoY, minus month-end M2 growth, YoY |
| China Macro Monthly Review | Activity, fiscal, FX, money, credit and price readings for the reporting month, with market context when available |

The two flashes show the spread in percentage points, the comparable previous-month change and a six-month trend. The review shows the reporting period, basis, unit and source date for each reading.

## Local setup

Use Node.js 24, npm and PostgreSQL 16 or newer.

1. Start PostgreSQL and create an application database and a separate test database. For a standard local PostgreSQL installation:

   ```bash
   createdb china_macro_flash
   createdb china_macro_flash_test
   ```

2. Set `DATABASE_URL` and `TEST_DATABASE_URL` in `.env` using `.env.example` as a reference. If `.env` already exists, add the missing entries to it. Supply `DEEPSEEK_API_KEY` to enable the online agent. The default model is `deepseek-flash`. Keep this file private.
3. Install dependencies and the Chromium runtime, then build and start the app.

   ```bash
   npm ci
   npx playwright install chromium
   npm run build
   npm start
   ```

Open **http://127.0.0.1:3000**. The server applies pending migrations at startup; `npm run db:migrate` runs the same migrations directly. Use `npm run dev` for development. Specify `PORT` to change the port or `CHROMIUM_EXECUTABLE_PATH` to use a compatible Chromium installation.

If this checkout is configured to use an existing workspace-local cluster under `.local/postgres`, restart that cluster after a reboot from the project directory:

```bash
pg_ctl -D .local/postgres -l .local/postgres.log -o "-h '' -k '$PWD/.local' -p 55432" start
```

## Workflow

- **Live releases.** The app checks the official sources at startup and every five minutes. **Check now** starts the same workflow on demand. If a flash reading is missing or its source needs a recheck, DeepSeek can request `crawl_official_releases` for the active publisher and month. **Source status** shows the latest checks, tool requests, results and evidence.
- **Evidence and analysis.** The server pairs comparable YoY readings and computes the rule signal before drafting. Signals cover sign reversals, absolute monthly changes in the signed spread of at least 0.5 percentage points, three consecutive moves in the same direction, and absolute spreads of at least 3.0 points for prices or 5.0 points for money. The Agent can use `get_context` to retrieve macro readings, official commentary, definition cards or eligible PBOC policy. The tool checks saved evidence first and verifies any official pages found through search. Policy items must have been published within 90 days of the release cutoff.
- **Release cutoffs.** A flash uses supporting macro evidence available at the publication time of its headline readings. The monthly review is generated once its required readings are available or at the end of the following month if some are still missing. **Macro indicators** shows coverage, original periods and the review link. The API at `GET /api/macro?month=2026-10&mode=replay` returns grouped readings, their sources and the review status. Pass an ISO date or timestamp in `asOf` to inspect a particular cutoff. A date without a time is interpreted as the end of that day in China.
- **Research package.** DeepSeek writes assessment, attribution and a conditional outlook. A template supplies all three sections if the model is unavailable or returns invalid JSON or citations. Supporting figures can appear in the prose. If a cited same-month excerpt establishes a different value and the draft identifies one exact occurrence with the same unit, the server corrects that occurrence. The evidence panel identifies reported figures whose source could not be located.
- **Historical replay.** Select **Historical replay** and **Run replay**. October 2026 includes the full monthly review and two flashes. August and September have historical flash inputs and partial macro coverage. Replay uses archived official responses and template commentary. **Load CPI first** stages a missing PPI reading in a fresh replay.
- **Download and review.** Open a research version as soon as it appears. The Markdown ZIP includes the note and `research-data.json`, with structured observations and original source excerpts. Flash exports include the spread chart. The review includes grouped indicator tables, published dates and any missing readings. Markdown and PDF use the selected saved version and include the official source links. Editing and approval are optional. An official correction creates a new version while prior versions stay available.

## Indicator conventions

- Activity includes manufacturing PMI, non-manufacturing business activity, retail sales, fixed asset investment, and goods exports and imports in renminbi. New orders, input prices and output prices support the PMI interpretation. Combined reporting such as January–February keeps its original dates.
- Fiscal readings cover nationwide general public budget revenue and expenditure. The fiscal growth spread is year-to-date expenditure growth minus year-to-date revenue growth over the same period. The FX group includes the last available USD/CNY fixing, month-end CFETS RMB Index and USD reserves. SAFE's explanation preserves the role of exchange-rate translation and asset prices.
- Money and credit include total social financing (TSF) stock and its annual growth. The original PBOC release also supplies the RMB loan and government bond components when available.
- Rates include 1Y and 5Y-and-above LPR, 1Y and 10Y yields from the same ChinaBond government curve, declared MLF terms, and an observed seven-day reverse repo operation rate. The CGB curve and the DR007 spread use same-day readings. The DR007 input is the full-day weighted rate published by CFETS. The PBOC introduced multiple-price seven-day tenders from 2 November 2026, so a single rate may be absent. The 1Y LPR minus current CPI YoY is an ex-post borrowing-cost proxy in percentage points.
- Onshore USD/CNY spot uses the 16:30 close. To use licensed TMA offshore USD/CNH data, set `CNH_TMA_DATA_FILE` to an authorized JSON feed. Each record needs a string `value`, ISO timestamps `observedAt` and `publishedAt`, a TMA `sourceUrl` and the original `excerpt`. The application preserves the offshore quotation timestamp.

## Verification

```bash
npm test
npm run test:integration
npm run test:e2e
npm run verify:deepseek
```

The unit tests cover comparability, market-date alignment, combined reporting periods, signal rules and source-based number correction. Integration tests use official responses and PostgreSQL to verify tool execution, publication cutoffs, incomplete coverage, revisions and model fallback. Browser tests download the two October flashes and the monthly review before approval. Run the integration, browser and live verification commands sequentially because they reset the configured test database. Live verification stages the October CPI release, uses DeepSeek to request the missing official PPI, and times the flash and monthly review. If the official website is unavailable during verification, the tool uses the archived response and labels that timing. The verification sends public release material to DeepSeek. Each version also records its drafting time.

### Competition comparison

Use the same official release snapshots and the same note requirements for both workflows. Start the timer when the required releases are available. Use different months for the first task in each workflow and alternate which workflow each participant tries first. Save the notes and compare them with the official pages. Record timed results before making a time-savings claim.

| Participant | Series and month | Workflow | Draft time (s) | Review time (s) | Reading or definition errors | Traceable citations / total |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| | | Manual spreadsheet | | | | |
| | | Application | | | | |

Measure live discovery delay separately from analyst time, using releases that provide a clock time. Report the measured results and whether each run produced a reviewable draft within the 30-minute window.

## Sources

- [NBS official release list](https://www.stats.gov.cn/sj/zxfb/)
- [PBOC official financial data reports](https://www.pbc.gov.cn/diaochatongjisi/116219/116225/index.html)
- [NBS CPI and PPI base-year change](https://www.stats.gov.cn/xxgk/jd/sjjd2020/202602/t20260211_1962589.html)
- [MOF general public budget releases](https://gks.mof.gov.cn/tongjishuju/)
- [SAFE official reserve assets](https://www.safe.gov.cn/safe/whcb/index.html)
- [CFETS RMB Index](https://www.chinamoney.com.cn/english/bmkidxrud/)
- [PBOC November 2026 open market operating change](https://www.pbc.gov.cn/zhengcehuobisi/125207/125213/125431/125469/2026103016375865177/index.html)
- The [flash replay manifest](data/replay/manifest.json) and [macro replay manifest](data/replay/macro.json) map saved responses to their official URLs.
