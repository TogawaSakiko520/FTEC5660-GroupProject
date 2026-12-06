import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
import { strFromU8, unzipSync } from 'fflate';
import type { NoteDetail } from '../src/domain.ts';
import { createApp } from '../src/server/app.ts';
import { ResearchAgent } from '../src/server/agent.ts';
import { loadReplay } from '../src/server/sources.ts';
import { Store } from '../src/server/store.ts';
import { ingest } from '../src/server/workflow.ts';
import { cleanTestDatabase } from './test-database.ts';

async function verifyApprovedEdit(page: Page, browser: Browser, origin: string, noteId: number, capture?: string) {
  const endpoint = origin + '/api/notes/' + noteId;
  const before: NoteDetail = await (await page.request.get(endpoint)).json();
  assert.ok(before.current.approvedAt);
  const revised = 'Reviewed again after approval using the official price releases.';
  const stale = await browser.newPage();
  async function openApprovedPrice(window: Page) {
    await window.getByRole('button', { name: 'Historical replay', exact: true }).click();
    const row = window.getByRole('row').filter({ hasText: 'China Price Flash' }).filter({ hasText: 'October 2026' });
    await row.getByRole('button', { name: 'Open note' }).click();
    await window.locator('.research-actions').getByText('Approved', { exact: true }).waitFor();
  }
  async function edit(window: Page, text: string) {
    await window.getByText('Review actions', { exact: true }).click();
    assert.equal(await window.getByRole('button', { name: 'Approve version' }).count(), 0);
    await window.getByRole('button', { name: 'Edit interpretation' }).click();
    await window.getByRole('textbox', { name: 'Interpretation paragraph 1' }).fill(text);
  }
  try {
    await stale.goto(origin);
    await openApprovedPrice(stale);
    await edit(stale, 'This edit was based on the previous report text.');
    await edit(page, revised);
    await page.getByRole('button', { name: 'Save changes' }).click();
    await page.getByText(revised, { exact: true }).waitFor();
    await stale.getByRole('button', { name: 'Save changes' }).click();
    await stale.getByRole('alert').filter({ hasText: 'This report has changed. Reopen the latest version and try again.' }).waitFor();

    await page.reload();
    await openApprovedPrice(page);
    await page.getByText(revised, { exact: true }).waitFor();
    const after: NoteDetail = await (await page.request.get(endpoint)).json();
    assert.equal(after.id, before.id);
    assert.equal(after.current.id, before.current.id);
    assert.equal(after.current.revision, before.current.revision + 1);
    assert.equal(after.current.approvedAt, before.current.approvedAt);
    assert.deepEqual(after.current.facts, before.current.facts);
    assert.deepEqual(after.history, before.history);

    const pendingZip = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download Markdown' }).click();
    const archive = unzipSync(new Uint8Array(await readFile((await (await pendingZip).path())!)));
    const markdown = strFromU8(archive[Object.keys(archive).find((file) => file.endsWith('.md'))!]);
    assert.match(markdown, / · Approved\n/);
    assert.ok(markdown.includes(revised));

    await stale.goto(origin + '/print/' + noteId + '/' + after.current.id);
    await stale.locator('[data-print-ready="true"]').waitFor();
    await stale.getByText(revised, { exact: false }).waitFor();
    assert.match(await stale.locator('.print-approval').first().innerText(), /Approved/);
    const pendingPdf = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download PDF' }).click();
    const pdf = await pendingPdf;
    assert.equal((await readFile((await pdf.path())!)).subarray(0, 5).toString(), '%PDF-');
    if (capture) await pdf.saveAs(join(capture, 'october-approved-edit.pdf'));
  } finally { await stale.close(); }
}

test('downloads October flashes and the monthly review as soon as their inputs are ready', { timeout: 90_000 }, async (context) => {
  const databaseUrl = await cleanTestDatabase();
  const app = await createApp({ databaseUrl, scheduled: false });
  context.after(() => app.close());
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const browser = await chromium.launch(process.env.CHROMIUM_EXECUTABLE_PATH
    ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {});
  const capture = process.env.QA_CAPTURE_DIR;
  if (capture) await mkdir(capture, { recursive: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const replays: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/replays') replays.push(request.postDataJSON().month);
    });
    await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(origin);
    await page.getByRole('button', { name: 'Historical replay', exact: true }).click();
    const priceRow = page.getByRole('row').filter({ hasText: 'China Price Flash' }).filter({ hasText: 'October 2026' });
    await priceRow.getByText('Research ready').waitFor();
    assert.deepEqual(replays, ['2026-10']);
    assert.equal(await page.getByRole('button', { name: 'Load CPI first' }).count(), 0);
    assert.ok(await page.getByRole('button', { name: 'Newer month' }).isDisabled());
    if (capture) await page.screenshot({ path: join(capture, 'monitor.png'), fullPage: true });

    for (const [label, spread, originDomain] of [
      ['China Price Flash', '+5.0', 'www.stats.gov.cn'],
      ['China Money Supply Flash', '−2.7', 'www.pbc.gov.cn'],
    ]) {
      const row = page.getByRole('row').filter({ hasText: label }).filter({ hasText: 'October 2026' });
      await row.getByRole('button', { name: 'Open note' }).click();
      await page.getByRole('heading', { name: label }).waitFor();
      assert.match(await page.locator('.reading-spread').innerText(), new RegExp(spread.replace('+', '\\+')));
      assert.ok((await page.getByRole('link', { name: 'Open official release' }).getAttribute('href'))?.includes(originDomain));
      if (capture && label === 'China Price Flash') await page.screenshot({ path: join(capture, 'review.png'), fullPage: true });
      const outlook = await page.getByRole('heading', { name: 'Outlook & Investment Implications' })
        .locator('..').locator('p').innerText();

      const pendingZip = page.waitForEvent('download');
      await page.getByRole('button', { name: 'Download Markdown' }).click();
      const zip = await pendingZip;
      const markdownPackage = unzipSync(new Uint8Array(await readFile((await zip.path())!)));
      const md = strFromU8(markdownPackage[Object.keys(markdownPackage).find((file) => file.endsWith('.md'))!]);
      assert.ok(markdownPackage['spread-trend.png'].length > 1000);
      assert.ok(md.includes(spread + ' pp'));
      assert.ok(md.includes(outlook));
      assert.ok(md.includes('Historical replay'));
      assert.ok(md.includes('https://' + originDomain));
      const data = JSON.parse(strFromU8(markdownPackage['research-data.json']));
      assert.equal(data.approvedAt, null);
      assert.equal(data.facts.trend.length, 6);
      assert.ok(data.facts.trend.every(({ value, sources }: { value: string; sources: unknown[] }) => value !== null && sources.length === 2));
      assert.equal(data.facts.signal.code, 'SIGNIFICANT_ANOMALY');
      assert.equal(data.interpretation.paragraphs[2].text, outlook);
      assert.ok(data.facts.evidence.some((item: { url: string; excerpt: string }) => item.url.includes(originDomain) && item.excerpt));
      if (label === 'China Price Flash') {
        assert.equal(data.facts.macroReadings.find(({ indicator }: { indicator: string }) => indicator === 'PMI_ORDERS').value, '49.4');
        assert.ok(!data.facts.evidence.some(({ id }: { id: string }) => /TSF|BUDGET|RETAIL/.test(id)));
      }

      const printable = await browser.newPage();
      try {
        await printable.goto(new URL('/print/' + data.noteId + '/' + data.id, origin).href);
        await printable.locator('[data-print-ready="true"]').waitFor();
        await printable.getByText(outlook, { exact: false }).waitFor();
        assert.match(await printable.locator('.reading-spread').innerText(), new RegExp(spread.replace('+', '\\+')));
      } finally { await printable.close(); }

      const pendingPdf = page.waitForEvent('download');
      await page.getByRole('button', { name: 'Download PDF' }).click();
      const pdf = await pendingPdf;
      const bytes = await readFile((await pdf.path())!);
      assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
      assert.ok(bytes.includes(Buffer.from(originDomain)));
      assert.ok(bytes.includes(Buffer.from('/Subtype /Image')));
      if (capture) await pdf.saveAs(join(capture, pdf.suggestedFilename()));

      if (label === 'China Price Flash') {
        await page.getByText('Review actions', { exact: true }).click();
        await page.getByRole('button', { name: 'Edit interpretation' }).click();
        const review = page.getByRole('textbox', { name: 'Interpretation paragraph 1' });
        await review.fill('Reviewed against the official year-over-year releases.');
        await page.getByRole('button', { name: 'Save changes' }).click();
        await page.getByText('Review actions', { exact: true }).click();
        await page.getByRole('button', { name: 'Approve version' }).click();
        await page.getByText('Approved', { exact: true }).waitFor();
        await verifyApprovedEdit(page, browser, origin, data.noteId, capture);
      }
      await page.getByRole('button', { name: 'Release monitor', exact: true }).last().click();
      await row.getByText(label === 'China Price Flash' ? 'Approved' : 'Research ready', { exact: true }).waitFor();
    }

    await page.getByRole('button', { name: 'Open monthly review' }).click();
    await page.getByRole('heading', { name: 'China Macro Monthly Review' }).waitFor();
    const budgetRow = page.getByRole('row', { name: /Budget expenditure minus revenue growth/ });
    assert.match(await budgetRow.innerText(), /−3.9 pp[\s\S]*2026-01 – 2026-10/);
    await budgetRow.getByRole('button', { name: 'MOF' }).first().click();
    const fiscalLink = await page.getByRole('link', { name: 'Open official release' }).getAttribute('href');
    assert.ok(fiscalLink?.includes('gks.mof.gov.cn'));
    if (capture) await page.screenshot({ path: join(capture, 'monthly-review.png'), fullPage: true });
    const outlook = await page.getByRole('heading', { name: 'Outlook & Investment Implications' }).locator('..').locator('p').innerText();
    const monthlyZip = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download Markdown' }).click();
    const archive = unzipSync(new Uint8Array(await readFile((await (await monthlyZip).path())!)));
    const monthlyText = strFromU8(archive[Object.keys(archive).find((name) => name.endsWith('.md'))!]);
    const saved = JSON.parse(strFromU8(archive['research-data.json']));
    assert.match(monthlyText, /China Macro Monthly Review[\s\S]*−3.9 pp/);
    assert.ok(monthlyText.includes(outlook) && monthlyText.includes(fiscalLink!));
    assert.equal(saved.approvedAt, null);
    assert.equal(saved.facts.readings.find(({ indicator }: { indicator: string }) => indicator === 'TSF_YOY').value, '7.2');
    const printable = await browser.newPage();
    try {
      await printable.goto(new URL('/print/' + saved.noteId + '/' + saved.id, origin).href);
      await printable.locator('[data-print-ready="true"]').waitFor();
      await printable.getByText(outlook, { exact: false }).waitFor();
      assert.match(await printable.getByRole('row', { name: /Budget expenditure minus revenue growth/ }).innerText(), /−3.9 pp/);
    } finally { await printable.close(); }
    const monthlyPdf = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download PDF' }).click();
    const pdf = await monthlyPdf;
    const bytes = await readFile((await pdf.path())!);
    assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
    assert.ok(bytes.includes(Buffer.from(fiscalLink!)));
    if (capture) await pdf.saveAs(join(capture, pdf.suggestedFilename()));

    await page.getByRole('main').getByRole('button', { name: 'Release monitor', exact: true }).click();
    const replayMonth = page.getByRole('combobox', { name: 'Replay month' });
    await page.getByRole('button', { name: 'Older month' }).click();
    await page.getByText('September 2026 archive ready').waitFor();
    assert.deepEqual(replays, ['2026-10', '2026-09']);

    let releaseAugust!: () => void;
    let requestAugust!: () => void;
    const delayedAugust = new Promise<void>((resolve) => { releaseAugust = resolve; });
    const requestedAugust = new Promise<void>((resolve) => { requestAugust = resolve; });
    await page.route('**/api/replays?month=2026-08', async (route) => {
      requestAugust();
      await delayedAugust;
      await route.continue();
    });
    const augustFinished = page.waitForResponse((response) => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/replays' && response.request().postDataJSON().month === '2026-08');
    try {
      await replayMonth.selectOption('2026-08');
      await requestedAugust;
      await replayMonth.selectOption('2026-07');
      await page.getByText('July 2026 archive ready').waitFor();
      await page.locator('.monthly-report-card').getByText(/of 19/).waitFor();
    } finally { releaseAugust(); }
    await augustFinished;
    await page.getByRole('button', { name: 'Source status', exact: true }).click();
    await page.locator('.headline-source-readings').first().getByText('July 2026', { exact: true }).first().waitFor();
    await replayMonth.selectOption('2026-09');
    await page.locator('.headline-source-readings').first().getByText('September 2026', { exact: true }).first().waitFor();
    assert.equal(replays.filter((month) => month === '2026-09').length, 1);

    await page.reload();
    await page.getByRole('button', { name: 'Historical replay', exact: true }).click();
    await priceRow.getByRole('button', { name: 'Open note' }).waitFor();
    await page.getByRole('button', { name: 'Open monthly review' }).waitFor();
    assert.equal(replays.filter((month) => month === '2026-10').length, 1);
    const finishedReplay = page.waitForResponse((response) => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/replays');
    await page.getByRole('button', { name: 'Run replay' }).click();
    assert.ok((await finishedReplay).ok());
    await page.getByText('October 2026 archive ready').waitFor();
    const monthlyHistory = await (await page.request.get(origin + '/api/notes/' + saved.noteId)).json();
    assert.deepEqual(monthlyHistory.history.map(({ id }: { id: number }) => id), [saved.id]);
    const store = new Store(databaseUrl);
    try {
      const docs = (await loadReplay('2026-10', 'complete')).filter((doc) => doc.month >= '2026-09' && doc.kind !== 'money');
      const agent = new ResearchAgent({ chat: async () => { throw new Error('Simulated model timeout'); } });
      await ingest(store, 'live', docs, { agent, now: () => new Date('2026-11-09T02:00:00Z') });
    } finally { await store.pool.end(); }
    await page.reload();
    await page.getByRole('button', { name: 'Live releases' }).click();
    await priceRow.getByText('Verified data', { exact: true }).waitFor();
    const releaseRequest = '**/api/releases?mode=live';
    const connectionNotice = page.getByRole('alert').filter({ hasText: 'Run npm start in the project folder.' });
    const checkNow = page.getByRole('button', { name: 'Check now', exact: true });
    await page.route(releaseRequest, (route) => route.abort());
    try {
      await connectionNotice.waitFor();
      assert.ok(await checkNow.isDisabled());
      await priceRow.getByText('Verified data', { exact: true }).waitFor();
    } finally {
      await page.unroute(releaseRequest);
    }
    await connectionNotice.waitFor({ state: 'hidden' });
    assert.ok(await checkNow.isEnabled());
    const liveMonth = page.getByRole('combobox', { name: 'Report month' });
    await page.getByRole('button', { name: 'Older month' }).click();
    assert.equal(await liveMonth.inputValue(), '2026-09');
    await page.getByRole('button', { name: 'Newer month' }).click();
    assert.equal(await liveMonth.inputValue(), '2026-10');
    await priceRow.getByRole('button', { name: 'Open note' }).click();
    await page.getByRole('heading', { name: 'Analysis status' }).waitFor();
    await page.getByText('Analysis is awaiting a retry.').waitFor();
    const pendingDataZip = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download Markdown' }).click();
    const dataZip = unzipSync(new Uint8Array(await readFile((await (await pendingDataZip).path())!)));
    const dataMarkdown = strFromU8(dataZip[Object.keys(dataZip).find((name) => name.endsWith('.md'))!]);
    assert.match(dataMarkdown, /Verified data[\s\S]*\+5\.0 pp[\s\S]*awaiting a retry/);
    assert.ok(dataZip['spread-trend.png']?.length);
    const pendingDataPdf = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download PDF' }).click();
    const dataPdf = await pendingDataPdf;
    assert.ok((await readFile((await dataPdf.path())!)).includes(Buffer.from('www.stats.gov.cn')));
    if (capture) await dataPdf.saveAs(join(capture, 'october-data-version.pdf'));
  } finally {
    await browser.close();
  }
});
