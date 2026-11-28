import { chromium, type Browser } from 'playwright';
import { strToU8, zipSync } from 'fflate';
import {
  displayPublished, formatSigned, indicatorNames, monthLabel, publisherNames, seriesDefinitions, type NoteDetail,
} from '../domain.ts';

const escapeMarkdown = (text: string) => text.replace(/[\\\x60*_[\]<>|]/g, '\\$&').replace(/\r?\n/g, ' ');

export function renderMarkdown(note: NoteDetail) {
  const { facts, interpretation, approvedAt, number } = note.current;
  const { title, formula } = seriesDefinitions[note.series];
  const report = [
    '# ' + title + ' | ' + monthLabel(note.month),
    '',
    (note.mode === 'replay' ? 'Historical replay · ' : '') + 'Approved version ' + number
      + ' · ' + displayPublished(approvedAt!) + ' · ' + interpretation.method,
    '',
    '## Key readings',
    '',
    '| Indicator | Year-over-year | Definition | Evidence |',
    '| --- | ---: | --- | --- |',
    ...[facts.left, facts.right].map((row) => '| ' + row.indicator + ' — ' + indicatorNames[row.indicator]
      + ' | ' + formatSigned(row.value) + '% | ' + row.definition + ' | [' + row.indicator + '](#sources) |'),
    '',
    '**' + formula + ': ' + formatSigned(facts.gap) + ' pp.**',
    '',
    facts.change !== null ? 'Change from ' + monthLabel(facts.previousMonth) + ': ' + formatSigned(facts.change) + ' pp.'
      : facts.definitionBreak ? 'Previous-month comparison is unavailable because the statistical definition changed.'
      : 'Previous-month comparison is unavailable because a comparable reading is missing.',
    '',
    '## Spread trend',
    '',
    '![Six-month spread in percentage points](spread-trend.png)',
    '',
    ...facts.trend.flatMap((point) => point.value === null || !point.sources?.length ? [] : [
      '- ' + monthLabel(point.month) + ' — ' + formatSigned(point.value) + ' pp · '
        + point.sources.map(({ indicator, url }) => '[' + indicator + '](' + url + ')').join(' · '),
    ]),
    '',
    '## Interpretation',
    '',
    ...interpretation.paragraphs.flatMap(({ text, evidenceIds }) => [
      escapeMarkdown(text) + ' ' + evidenceIds.map((id) => '[' + id + '](#sources)').join(' '), '',
    ]),
    '## Sources',
    '',
    ...facts.evidence.map((source) => '- **' + source.id + '** — [' + publisherNames[source.publisher] + '](' + source.url
      + '), ' + displayPublished(source.publishedAt) + '. ' + source.locator + '.'),
    '',
  ];
  return report.join('\n');
}

export class Exporter {
  private browser?: Promise<Browser>;

  private startBrowser() {
    const executablePath = process.env.CHROMIUM_EXECUTABLE_PATH;
    this.browser ??= chromium.launch(executablePath ? { executablePath } : {}).catch((error) => {
      this.browser = undefined;
      throw error;
    });
    return this.browser;
  }

  async render(origin: string, note: NoteDetail, format: 'pdf' | 'markdown') {
    const browser = await this.startBrowser();
    const context = await browser.newContext({ viewport: { width: 1000, height: 1200 }, deviceScaleFactor: 2 });
    try {
      const page = await context.newPage();
      await page.goto(origin + '/print/' + note.id + '/' + note.current.id, { waitUntil: 'load' });
      await page.locator('[data-print-ready="true"]').waitFor({ timeout: 12_000 });
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      const name = 'china-' + note.series + '-' + note.month + '-v' + note.current.number;
      if (format === 'pdf') {
        const body = await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true });
        return { body, name: name + '.pdf', type: 'application/pdf' };
      }
      const chart = await page.locator('[data-report-chart]').screenshot({ animations: 'disabled' });
      const body = Buffer.from(zipSync({ [name + '.md']: strToU8(renderMarkdown(note)), 'spread-trend.png': chart }));
      return { body, name: name + '-markdown.zip', type: 'application/zip' };
    } finally {
      await context.close();
    }
  }

  async close() { await (await this.browser)?.close(); }
}
