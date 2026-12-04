# China Macro Flash Notes

A local TypeScript research agent that turns official Chinese economic releases into downloadable English research packages. It monitors the National Bureau of Statistics (NBS) and the People’s Bank of China (PBOC), computes and classifies the spreads, and saves the analysis alongside the original evidence.

| Note | Calculation |
| --- | --- |
| China Price Flash | National industrial producer output prices, YoY, minus national consumer prices, YoY |
| China Money Supply Flash | Month-end M1 growth, YoY, minus month-end M2 growth, YoY |

The calculations use percentage points. Each note shows its inputs, spread, comparable previous-month change, six-month trend and official sources.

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

- **Live releases.** The app checks both official indexes at startup and every five minutes. **Check now** starts the same workflow on demand. If a reading is missing or the source needs a recheck, DeepSeek can request `crawl_official_releases`. The server runs the same crawler for the scoped publisher and month. **Source status** shows the latest checks, tool requests, results and available evidence.
- **Evidence and analysis.** The server pairs comparable YoY readings, calculates the spread and evaluates the rule signal before drafting. Signals cover sign reversals, monthly moves of at least 0.5 percentage points, three consecutive moves in the same direction, and absolute spreads of at least 3.0 points for prices or 5.0 points for money. The Agent can use `get_context` to retrieve official commentary, definition cards or eligible PBOC policy. It checks local evidence first, then verifies official pages found through search. Policy items must have been published within 90 days of the release cutoff.
- **Research package.** DeepSeek writes assessment, attribution and a conditional outlook. A template supplies all three sections if the model is unavailable or returns invalid JSON or citations. Supporting figures can appear in the prose. If a cited same-month excerpt establishes a different value and the draft identifies one exact occurrence with the same unit, the server corrects that occurrence. The evidence panel identifies reported figures whose source could not be located.
- **Historical replay.** Select **Historical replay**, choose August, September or October 2026, and select **Run replay**. The replay uses archived copies of official HTML and template commentary. **Load CPI first** is a staged example on new replay data. The matching Price Flash waits for PPI until the full replay is loaded.
- **Download and review.** Open a research version as soon as it appears. The Markdown ZIP contains the note, chart and `research-data.json`, including structured readings, the signal and original excerpts. The A4 PDF includes the chart and source links. Both use the selected saved version. Editing and approval are optional. An official correction creates a new version, and prior versions stay available.

## Verification

```bash
npm test
npm run test:integration
npm run test:e2e
npm run verify:deepseek
```

The unit tests cover comparability, signal rules and source-based number correction. Integration tests use official HTML and PostgreSQL to verify tool execution, evidence lookup, revisions and model fallback. Browser tests download both replay packages before approval and check their sources and charts. Run the integration, browser and live verification commands sequentially because they reset the configured test database. Live verification stages an October CPI release, asks DeepSeek to retrieve the missing PPI release from NBS, and saves the resulting research package in the test database. It sends only public release material to DeepSeek.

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
- The [replay manifest](data/replay/manifest.json) maps each archived HTML response to its official URL.
