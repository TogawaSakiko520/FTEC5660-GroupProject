import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { strFromU8, unzipSync } from 'fflate';
import { createApp } from '../src/server/app.ts';
import { cleanTestDatabase } from './test-database.ts';

test('downloads October flashes and the monthly review as soon as their inputs are ready', { timeout: 90_000 }, async (context) => {
  const app = await createApp({ databaseUrl: await cleanTestDatabase(), scheduled: false });
  context.after(() => app.close());
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const browser = await chromium.launch(process.env.CHROMIUM_EXECUTABLE_PATH
    ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {});
  const capture = process.env.QA_CAPTURE_DIR;
  if (capture) await mkdir(capture, { recursive: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    await page.goto(origin);
    await page.getByRole('button', { name: 'Historical replay', exact: true }).click();
    await page.getByRole('button', { name: 'Load CPI first' }).click();
    const priceRow = page.getByRole('row').filter({ hasText: 'China Price Flash' }).filter({ hasText: 'October 2026' });
    await priceRow.getByText('Waiting for data').waitFor();
    await page.getByRole('button', { name: 'Run replay' }).click();
    await priceRow.getByText('Research ready').waitFor();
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
      assert.ok(md.includes('Research version 1'));
      assert.ok(md.includes('https://' + originDomain));
      const data = JSON.parse(strFromU8(markdownPackage['research-data.json']));
      assert.equal(data.approvedAt, null);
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
        await page.getByRole('button', { name: 'Edit interpretation' }).click();
        const review = page.getByRole('textbox', { name: 'Interpretation paragraph 1' });
        await review.fill('Reviewed against the official year-over-year releases.');
        await page.getByRole('button', { name: 'Save changes' }).click();
        await page.getByRole('button', { name: 'Approve version' }).click();
        await page.getByText('Approved', { exact: true }).waitFor();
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
  } finally {
    await browser.close();
  }
});
