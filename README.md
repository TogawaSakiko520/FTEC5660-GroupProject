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

- **Live releases.** Startup, the five-minute schedule and **Check now** use the same workflow. Overlapping triggers share the active check. Publishers run in parallel with up to four concurrent requests per publisher. **Source status** shows publisher progress and the result for each monitored CPI, PPI, M1 and M2 reading. If a required reading is missing and its known official article has a temporary fetch error, the server retries that address once. A successful list check with no matching release waits for the next round. A parsing error is shown for review. Collection results are saved before analysis starts.
- **Rule signals.** The server checks for sign reversals, absolute monthly changes in the signed spread of at least 0.5 percentage points, three consecutive moves in the same direction, and absolute spreads of at least 3.0 points for prices or 5.0 points for money.
- **Research loop.** A ready report loads its assigned [price](skills/price-flash/SKILL.md), [money](skills/money-flash/SKILL.md) or [monthly](skills/macro-monthly/SKILL.md) skill. DeepSeek can use `get_readings` for validated observations and the flash trend, `search_evidence` for archived passages or definitions, and `lookup_official_context` for one optional first-attempt lookup on eligible official websites. The loop permits two research tool rounds and one output repair.
- **Time-scoped evidence retrieval.** PostgreSQL archives the original material, publication time, first capture time and source version. A flash uses the evidence available at its headline release cutoff. Research retries use the saved evidence. Later discoveries enter the archive for eligible monthly reviews. Same-date corrections use their confirmation time. Policy items must have been published within 90 days of the cutoff. The monthly review is generated when the required readings are available or at the end of the following month with a list of missing readings. The API at `GET /api/macro?month=2026-10&mode=replay` accepts an ISO date or timestamp in `asOf`. Date-only values represent the end of that day in China.
- **Research package.** DeepSeek returns assessment, attribution and a conditional outlook. The server renders structured figures with their units and validates cited original excerpts. An official subcomponent figure can be corrected when one cited phrase establishes the same unit and unambiguous value. The note separately labels official explanations, research inferences and evidence gaps.
- **Data versions and recovery.** If the model times out or the repaired analysis is still invalid, the app publishes a downloadable **Data version** with verified readings, sources and the flash chart or monthly table. PostgreSQL retains the job and its frozen inputs across restarts. The scheduler can retry after five and fifteen minutes from the initial failure. Successful recovery adds one analysis version. A newer evidence snapshot supersedes any pending job for the previous inputs.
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

The unit tests cover comparability, market-date alignment, combined reporting periods, signal rules and source-based number correction. Integration tests use official responses and PostgreSQL to verify the skill and tool loop, publication cutoffs, coverage, corrections, retry recovery and version deduplication. Browser tests verify the replay reports and a live data version, including downloads before approval. Run the integration, browser and live verification commands sequentially because they reset the configured test database.

Live verification stages a temporary timeout on the first request to the known October PPI article. The workflow retries the same address once and runs the actual DeepSeek research loop. It checks the saved report in the browser and downloads it as Markdown and PDF. If the NBS page is unavailable, the verification uses the archived response and labels the timing. The verification sends public release material to DeepSeek. Set `QA_CAPTURE_DIR` to save the browser capture and downloads.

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
