# China Macro Flash Notes

A local TypeScript application for analysts who prepare short English notes on official Chinese economic releases. It monitors the National Bureau of Statistics (NBS) and the People’s Bank of China (PBOC), calculates the spreads, and lets an analyst trace each reading before approving a note.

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

2. Set `DATABASE_URL` and `TEST_DATABASE_URL` in `.env` using `.env.example` as a reference. If `.env` already exists, add the missing entries to it. Supply `DEEPSEEK_API_KEY` to enable online writing. The default model is `deepseek-flash`. Keep this file private.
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

- **Live releases.** The app checks both official indexes at startup and every five minutes while the server is running. **Check now** starts the same workflow on demand. **Source status** shows the result and identifies articles that could not be read. The first check reads the recent reports accessible from the monitored indexes. History fills as additional periods are stored.
- **Historical replay.** Select **Historical replay**, choose August, September or October 2026, and select **Run replay**. The replay uses archived copies of official HTML and template commentary. **Load CPI first** is a staged example on new replay data. The matching Price Flash waits for PPI until the full replay is loaded.
- **Review.** Open a note to verify the original excerpts, chart and methodology. Select an evidence tag to inspect its source. Edit the commentary, save your changes and approve the version.
- **Export.** Download a Markdown ZIP containing the note and its chart image, or an A4 PDF with the chart embedded. Both exports use the selected approved version. An official correction creates a new draft and keeps previous approved versions available.

## Verification

```bash
npm test
npm run test:integration
npm run test:e2e
npm run verify:deepseek
```

The unit tests cover indicator pairing, signed spreads and comparability. Integration tests use official HTML and PostgreSQL to verify parsing, revisions and model fallback. Browser tests cover both replay notes, evidence review, approval and export. Run the integration and browser suites sequentially because both reset the configured test database. The separate DeepSeek verification sends public release evidence and uses the configured API key.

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
