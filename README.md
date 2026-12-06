# China Macro Flash Notes

A local TypeScript research agent that turns Chinese economic releases and market benchmarks into downloadable English research packages. The app validates readings, computes spreads and saves its analysis alongside the original evidence.

## Quick start

You need Node.js 24 or newer with npm, and PostgreSQL 16 or newer. On macOS with Homebrew, run the following command to install them.

```bash
brew install node postgresql@16
```

For a new checkout, run this command from the project directory.

```bash
npm run setup
```

Setup creates and starts PostgreSQL inside this checkout, configures `.env`, installs dependencies and the Chromium runtime for PDFs, builds the app, and starts the website. It reuses an existing `DATABASE_URL` or `CHROMIUM_EXECUTABLE_PATH` if you have configured one. If you supply a database from outside the workspace, start it before running the app.

Open [http://127.0.0.1:3000](http://127.0.0.1:3000/) after setup prints the address. Select **Historical replay** to see archived reports. To enable live analysis on a new checkout, enter your `DEEPSEEK_API_KEY` in `.env` and restart. Live reports use `deepseek-flash` by default.

### Daily start and demo restart

After setup, use the standard start command.

```bash
npm start
```

This starts the checkout's PostgreSQL if needed, then runs the website in the background. You can close the terminal once the address appears. Starting again shows the address of the existing server.

If the page loses its connection during a demo, run `npm start` again from the project directory. The open page reconnects automatically. To restart a running server after editing `.env` or rebuilding the app, run `npm stop` and then `npm start`. If startup fails, check `.local/app.log`.

Saved reports, approvals and publication history stay in PostgreSQL. Keep the same `.env` and `.local` directory to open them after restarting. To show a specific saved version, select it in **Publication history**. If an official source is unavailable during a demo, use **Historical replay** to work from the saved snapshots.

The server applies database migrations at startup. Run `npm run build` again after pulling changes to the web app, or use `npm run dev` while developing. For an existing PostgreSQL server, see [`.env.example`](.env.example) for the database settings. Keep `.env` private.

## Reports

| Note | Calculation |
| --- | --- |
| China Price Flash | National industrial producer output prices, YoY, minus national consumer prices, YoY |
| China Money Supply Flash | Month-end M1 growth, YoY, minus month-end M2 growth, YoY |
| China Macro Monthly Review | Activity, fiscal, FX, money, credit and price readings for the reporting month, with market context when available |

The two flashes show the spread in percentage points, the comparable previous-month change and a six-month trend. The review shows the reporting period, basis, unit and source date for each reading.

## Workflow

- **Live releases.** Startup, the five-minute schedule and **Check now** check the current month and the previous two months in China time. Overlapping routine checks share the active run. Publishers run in parallel with up to four concurrent requests per publisher. The server follows official release lists through the target dates and uses dated queries for market data. **Source status** shows the range, publisher progress and individual CPI, PPI, M1 and M2 results. A temporary request failure can retry the same official address once. A successful list check with no matching release waits for the next round. A parsing error is shown for review. Collection results are saved before analysis starts.
- **Rule signals.** The server checks for sign reversals, absolute monthly changes in the signed spread of at least 0.5 percentage points, three consecutive moves in the same direction, and absolute spreads of at least 3.0 points for prices or 5.0 points for money.
- **Research loop.** A ready report loads its assigned [price](skills/price-flash/SKILL.md), [money](skills/money-flash/SKILL.md) or [monthly](skills/macro-monthly/SKILL.md) skill. DeepSeek can use `get_readings` for validated observations and the flash trend, `search_evidence` for archived passages or definitions, and `lookup_official_context` for one optional first-attempt lookup on eligible official websites. The loop permits two research tool rounds and one output repair.
- **Time-scoped evidence retrieval.** PostgreSQL archives the original material, publication time, first capture time and source version. A flash uses the evidence available at its headline release cutoff. Research retries use the saved evidence. Later discoveries enter the archive for eligible monthly reviews. Same-date corrections use their confirmation time. Policy items must have been published within 90 days of the cutoff. The monthly review is generated when the required readings are available or at the end of the following month with a list of missing readings. The API at `GET /api/macro?month=2026-10&mode=replay` accepts an ISO date or timestamp in `asOf`. Date-only values represent the end of that day in China.
- **Research package.** DeepSeek returns assessment, attribution and a conditional outlook. When the draft names a verified reading by ID, the server fills in the figure and links its source. A separate DeepSeek request uses an evidence editor prompt to check official explanations against the original passages and select supporting quotes. Open a supporting quote beside its explanation or expand **Research activity** to see the tools and citation review for that report version.
- **Data versions and recovery.** If the model is unavailable, the app publishes **Verified data** with readings, sources and the flash chart or monthly table. **Analysis status** shows what the job is waiting for. A missing API key pauses the job without starting a model attempt. If you add the key to `.env`, restart the app and the scheduler will resume the saved job. Temporary failures can be retried after five and fifteen minutes from the initial failure, with at most three attempts per snapshot. A successful retry publishes **Analysis added**, and the data version links to it. A newer evidence snapshot supersedes any active job for the previous inputs.
- **Historical replay.** Select **Historical replay** to open the latest archived month. Live and Replay both offer a month list and adjacent arrows. A past month joins the replay catalog once all four headline readings have been archived and were available by its monthly deadline. The first visit uses stored official snapshots and any bundled archive for that month. Later visits read saved reports. Use **Run replay** to reload the archive or retry a failed load. **Source status** shows the selected month's archived readings. Replay runs offline with template commentary and saves its own report history.
- **Report overview.** The release monitor shows the price flash, money supply flash and monthly review for the same reference month. The flashes highlight their spreads as the releases arrive. The review shows required reading coverage and brings together activity, fiscal policy, exchange rates, credit, prices and rates. The full release history and indicator table are below the report cards.
- **Download and review.** Open a research version as soon as it appears. The Markdown ZIP includes the note and `research-data.json`, with structured observations and original source excerpts. Flash exports include the spread chart. The review includes grouped indicator tables, published dates and any missing readings. Markdown and PDF use the selected saved version and include the official source links. Use **Edit interpretation** to update the current report in place, including after approval. An official correction creates a new version while prior versions stay available.

## Historical collection

With the application running, pass an inclusive reference-month range to its normal collection workflow.

```bash
npm run backfill:history -- --from 2026-05 --to 2026-09
```

Use the running application's `PORT` if it differs from 3000. The command calls `POST /api/checks` with the two months. The application fetches, verifies and archives the official releases, then applies the usual publication rules and runs the configured research model. Historical monthly reviews use the original monthly deadline to determine which evidence was available. Repeating a check reuses published versions when the verified inputs and coverage are unchanged.

## Indicator conventions

- Activity includes manufacturing PMI, non-manufacturing business activity, retail sales, fixed asset investment, and goods exports and imports in renminbi. New orders, input prices and output prices support the PMI interpretation. Combined reporting such as January–February keeps its original dates.
- Fiscal readings cover nationwide general public budget revenue and expenditure. The fiscal growth spread is year-to-date expenditure growth minus year-to-date revenue growth over the same period. The FX group includes the last available USD/CNY fixing, month-end CFETS RMB Index and USD reserves. SAFE's explanation preserves the role of exchange-rate translation and asset prices.
- Money and credit include total social financing (TSF) stock and its annual growth. The original PBOC release also supplies the RMB loan and government bond components when available.
- Rates include 1Y and 5Y-and-above LPR, 1Y and 10Y yields from the same ChinaBond government curve, declared MLF terms, and an observed seven-day reverse repo operation rate. The CGB curve and the DR007 spread use same-day readings. The DR007 input is the full-day weighted rate published by CFETS. The PBOC introduced multiple-price seven-day tenders from 2 November 2026, so a single rate may be absent. The 1Y LPR minus current CPI YoY is an ex-post borrowing-cost proxy in percentage points.
- Onshore USD/CNY spot uses the 16:30 close.

## Verification

First-time setup creates a separate test database. For an externally managed PostgreSQL server, create a test database ending in `_test` and set `TEST_DATABASE_URL` in `.env`.

```bash
npm test
npm run test:integration
npm run test:e2e
npm run verify:deepseek
npm run verify:deepseek -- --archives-only
```

The unit tests cover comparability, market-date alignment, combined reporting periods, signal rules and source-based number correction. Integration tests use official responses and PostgreSQL to verify the skill and tool loop, publication cutoffs, coverage, corrections, retry recovery and version deduplication. Browser tests verify the replay reports and a live data version, including downloads before approval. Run the integration, browser and live verification commands sequentially because they reset the configured test database.

Live verification stages a temporary timeout on the first request to the known October PPI article. The workflow retries the same address once, runs the real DeepSeek research loop and records the independent attribution review. It opens a supporting quote in the browser and downloads the report as Markdown and PDF. If the NBS page is unavailable, the verification uses the archived response and labels the timing. With `--archives-only`, the verification uses official snapshots for all source material and still calls DeepSeek for writing and review. Set `QA_CAPTURE_DIR` to save the browser capture and downloads.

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
