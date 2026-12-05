import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { strFromU8, unzipSync } from 'fflate';
import { buildFacts } from '../src/domain.ts';
import { ResearchAgent } from '../src/server/agent.ts';
import { createApp } from '../src/server/app.ts';
import { OfficialCrawler } from '../src/server/crawler.ts';
import { loadMacroReplay } from '../src/server/macro-crawler.ts';
import { archiveMacro } from '../src/server/macro-store.ts';
import { fetchOfficial, loadReplay, OfficialFetchError, replayArticles } from '../src/server/sources.ts';
import { Store } from '../src/server/store.ts';
import { deepSeekHeaders, templateInterpretation } from '../src/server/deepseek.ts';
import { Workflow } from '../src/server/workflow.ts';
import { cleanTestDatabase } from './test-database.ts';

const month = '2026-10';
const archivesOnly = process.argv.includes('--archives-only');
deepSeekHeaders();
const candidate = (await replayArticles()).find((item) => item.month === month && item.kind === 'ppi');
assert.ok(candidate, 'The official October PPI URL is unavailable.');
const databaseUrl = await cleanTestDatabase();
const store = new Store(databaseUrl);
try {
  const documents = await loadReplay(month, 'complete');
  const earlier = documents.filter((item) => item.month < month);
  const seed = [...new Set(earlier.map((doc) => doc.month))].flatMap((period) =>
    (['prices', 'money'] as const).flatMap((series) => {
      const facts = buildFacts(series, period, earlier);
      return facts ? [{ facts, interpretation: templateInterpretation(facts) }] : [];
    }));
  await store.storeBatch('live', earlier, seed);
  const macro = await loadMacroReplay(month);
  await archiveMacro(store, 'live', macro);

  const savedPpi = documents.find(({ month: period, kind }) => period === month && kind === 'ppi');
  assert.ok(savedPpi);
  const octoberPrice = documents.filter((item) => item.month === month && ['cpi', 'price-context'].includes(item.kind));
  let ppiSource = archivesOnly ? 'the official archive' : 'the official website';
  let nbsChecks = 0;
  let ppiAttempts = 0;
  const crawler = new OfficialCrawler(async (publisher) => {
    if (publisher !== 'NBS') return { candidates: [], errors: [], listsChecked: 1 };
    nbsChecks++;
    return { candidates: [...octoberPrice.map((doc) => ({ ...doc, referenceMonth: month })), { ...candidate, referenceMonth: month }],
      errors: [], listsChecked: 1 };
  }, async (url, publisher) => {
    const fixture = octoberPrice.find((item) => item.url === url);
    if (fixture) return fixture.html;
    if (++ppiAttempts === 1) throw new OfficialFetchError('Staged timeout for the known PPI article.', true);
    if (archivesOnly) return savedPpi.html;
    try { return await fetchOfficial(url, publisher); }
    catch (error) {
      ppiSource = 'the archived official response after a network error';
      console.warn('NBS request failed: ' + (error instanceof Error ? error.message : String(error)));
      return savedPpi.html;
    }
  });

  const agent = new ResearchAgent({ crawler, ...(archivesOnly && { search: async () => [] }) });
  const clock = () => new Date('2026-11-09T01:40:00Z');
  const workflow = new Workflow(store, agent, { check: async () => ({ releases: [], checks: [] }) }, clock);
  const start = performance.now();
  await workflow.check();
  assert.equal(nbsChecks, 1);
  assert.equal(ppiAttempts, 2);
  const elapsed = Math.round(performance.now() - start);
  const collectionActivity = (await store.checks()).flatMap((check) => check.activity ?? []);
  const release = (await store.releases('live')).find((row) => row.series === 'prices' && row.month === month);
  assert.ok(release?.noteId, 'The official PPI reading is still missing. ' + JSON.stringify(collectionActivity));
  const note = await store.note(release.noteId);
  const { facts, interpretation } = note.current;
  assert.equal(facts.series, 'prices');
  assert.equal(interpretation.method, 'DeepSeek', interpretation.fallbackReason);
  assert.equal(interpretation.skill?.id, 'price-flash');
  assert.equal(interpretation.paragraphs.length, 3);
  assert.ok(interpretation.research?.attribution.findings.length, 'October has enough evidence for at least one grounded finding.');
  assert.equal(facts.gap, '5');
  assert.equal(facts.change, '0.9');
  assert.ok(collectionActivity.some(({ tool, sourceIds }) => tool === 'collect_official_releases' && sourceIds.includes('PPI')));
  assert.ok(interpretation.activity?.some(({ tool }) => tool === 'load_skill'));
  assert.equal(interpretation.attributionReview?.status, 'completed');
  assert.ok(interpretation.research?.attribution.findings.some(({ supportingQuote }) => supportingQuote));
  assert.ok(facts.macroReadings?.some(({ indicator, value }) => indicator === 'PMI_ORDERS' && value === '49.4'));
  assert.ok(facts.macroReadings?.some(({ indicator, value }) => indicator === 'PMI_INPUTS' && value === '56.8'));
  assert.ok(!facts.evidence.some(({ id }) => /TSF|BUDGET|RETAIL/.test(id)));
  console.log('October Price Flash saved in ' + elapsed + ' ms with PPI from ' + ppiSource
    + '. Research loop: ' + interpretation.generationMs + ' ms.');
  for (const entry of [...collectionActivity, ...(interpretation.activity ?? [])].filter(({ month: period }) => period === month)) {
    console.log(entry.tool + ' · ' + entry.result + ' [' + entry.sourceIds.join(', ') + ']');
  }
  console.log('Independent attribution review: ' + JSON.stringify(interpretation.attributionReview));
  for (const { text, evidenceIds } of interpretation.paragraphs) console.log(text + ' [' + evidenceIds.join(', ') + ']');

  const app = await createApp({ databaseUrl, scheduled: false });
  try {
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch(process.env.CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {});
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
      await page.goto(origin);
      const row = page.getByRole('row').filter({ hasText: 'China Price Flash' }).filter({ hasText: 'October 2026' });
      await row.getByRole('button', { name: 'Open note' }).click();
      await page.getByText('Agent-generated · DeepSeek', { exact: false }).waitFor();
      assert.match(await page.locator('.reading-spread').innerText(), /\+5\.0/);
      await page.getByRole('heading', { name: 'Outlook & Investment Implications' }).waitFor();
      await page.getByRole('button', { name: 'View supporting quote' }).first().click();
      await page.getByRole('heading', { name: 'Supporting quote', exact: true }).waitFor();

      const path = '/api/notes/' + note.id + '/export?versionId=' + note.current.id + '&revision=' + note.current.revision;
      const [zip, pdf] = await Promise.all(['markdown', 'pdf'].map((format) =>
        fetch(origin + path + '&format=' + format).then(async (response) => {
          assert.ok(response.ok, 'Could not download ' + format + '.');
          return new Uint8Array(await response.arrayBuffer());
        })));
      const entries = unzipSync(zip);
      const markdown = strFromU8(entries[Object.keys(entries).find((name) => name.endsWith('.md'))!]);
      const exported = JSON.parse(strFromU8(entries['research-data.json']));
      assert.equal(exported.id, note.current.id);
      assert.deepEqual(exported.facts.evidence, facts.evidence);
      assert.deepEqual(exported.interpretation.research, interpretation.research);
      assert.match(markdown, /\+5\.0 pp[\s\S]*\+0\.9 pp/);
      assert.match(markdown, /Agent-generated · DeepSeek/);
      assert.ok(entries['spread-trend.png']?.length);
      assert.equal(Buffer.from(pdf.subarray(0, 4)).toString(), '%PDF');
      if (process.env.QA_CAPTURE_DIR) {
        const target = process.env.QA_CAPTURE_DIR;
        await mkdir(target, { recursive: true });
        await Promise.all([
          writeFile(join(target, 'october-price-flash.pdf'), pdf),
          writeFile(join(target, 'october-price-flash-markdown.zip'), zip),
          page.screenshot({ path: join(target, 'october-price-flash.png'), fullPage: true }),
        ]);
      }
      console.log('Verified the October Price Flash in the browser, Markdown package and PDF download.');
    } finally { await browser.close(); }
  } finally { await app.close(); }
} finally {
  await store.pool.end();
}
