import { chromium, type Browser } from 'playwright';
import { strToU8, zipSync } from 'fflate';
import {
  analysisLead, dataVersionMessage, displayPublished, evidenceRevisionDate, formatSigned, indicatorNames, interpretationParts, methodLabel, monthLabel,
  publicationName, publisherNames,
  researchSections, seriesDefinitions, signalLabels, type NoteDetail, type NoteFacts,
} from '../domain.ts';
import { macroIndicators, macroPeriodLabel, macroTitle, macroValueLabel, type MacroReading } from '../macro.ts';

const escapeMarkdown = (text: string) => text.replace(/[\\\x60*_[\]<>|]/g, '\\$&').replace(/\r?\n/g, ' ');

function flashReadings(facts: NoteFacts) {
  const { formula } = seriesDefinitions[facts.series];
  return [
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
    ...(facts.signal ? ['**Rule signal:** ' + signalLabels[facts.signal.code], ''] : []),
    '## Spread trend',
    '',
    '![Six-month spread in percentage points](spread-trend.png)',
    '',
    ...facts.trend.flatMap((point) => point.value === null || !point.sources?.length ? [] : [
      '- ' + monthLabel(point.month) + ' — ' + formatSigned(point.value) + ' pp · '
        + point.sources.map(({ indicator, url }) => '[' + indicator + '](' + url + ')').join(' · '),
    ]),
    '',
  ];
}

function macroTable(readings: MacroReading[]) {
  return [
    '| Group | Indicator | Value | Period | Basis | Evidence |',
    '| --- | --- | ---: | --- | --- | --- |',
    ...readings.map((row) => {
      const [label, group] = macroIndicators[row.indicator];
      return '| ' + group + ' | ' + label + ' | ' + macroValueLabel(row) + (row.detail ? ' (' + row.detail + ')' : '')
        + ' | ' + macroPeriodLabel(row) + ' | ' + row.basis + ' | '
        + row.sources.map(({ id }) => '[' + id + '](#sources)').join(' · ') + ' |';
    }),
    '',
  ];
}

export function renderMarkdown(note: NoteDetail) {
  const { facts, interpretation, approvedAt, createdAt } = note.current;
  const title = facts.series === 'macro' ? macroTitle : seriesDefinitions[facts.series].title;
  const name = publicationName(note.mode, interpretation.method, note.current.publicationReason);
  const method = methodLabel(interpretation.method);
  const unresolved = interpretation.figureChecks?.filter(({ status }) => status === 'unlocated') ?? [];
  const report = [
    '# ' + title + ' | ' + monthLabel(note.month),
    '',
    [name, displayPublished(createdAt), method !== name && method, approvedAt && 'Approved'].filter(Boolean).join(' · '),
    '',
    ...(facts.asOf ? [(facts.series === 'macro' ? 'Evidence available through ' : 'Context available through ')
      + displayPublished(facts.asOf), ''] : []),
    ...(facts.series === 'macro' ? [] : flashReadings(facts)),
    interpretation.method === 'Data version' ? '## Analysis status' : '## Interpretation',
    '',
    ...(interpretation.method === 'Data version' ? [dataVersionMessage(note.current), ''] : []),
    ...interpretation.paragraphs.flatMap((_, index) => [
      ...(interpretation.format === 'research' ? ['### ' + researchSections[index], ''] : []),
      ...interpretationParts(interpretation, index).flatMap(({ text, evidenceIds, quoteText }) => [
        (facts.series !== 'macro' && interpretation.format === 'research' && !interpretation.skill && index === 0 ? analysisLead(facts) + ' ' : '')
          + escapeMarkdown(text) + ' ' + evidenceIds.map((id) => '[' + id + '](#sources)').join(' '), '',
        ...(quoteText ? ['> ' + escapeMarkdown(quoteText), ''] : []),
      ]),
    ]),
    ...(facts.series === 'macro' ? [
      '## Monthly indicators', '', ...macroTable(facts.readings),
      ...(facts.missing.length ? ['Missing readings: ' + facts.missing.map((id) => macroIndicators[id][0]).join(', ') + '.', ''] : []),
    ] : facts.macroReadings?.length ? ['## Supporting macro indicators', '', ...macroTable(facts.macroReadings)] : []),
    '## Sources',
    '',
    ...facts.evidence.flatMap((source) => {
      const revised = evidenceRevisionDate(source);
      return ['- **' + source.id + '** — [' + publisherNames[source.publisher] + '](' + source.url
        + '), ' + displayPublished(source.publishedAt) + '. ' + source.locator + '.'
        + (revised ? ' Revision confirmed ' + revised + '.' : ''), '',
      ...source.excerpt.split(/\r?\n/).map((line) => '  > ' + escapeMarkdown(line)), ''];
    }),
    '',
    ...(unresolved.length ? ['### Figures without a located source', '', ...unresolved.map((entry) =>
      '- ' + escapeMarkdown(entry.draftValue) + ' — ' + escapeMarkdown(entry.evidenceId) + ', paragraph ' + (entry.paragraph + 1)), ''] : []),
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
    const { current } = note;
    const publication = publicationName(note.mode, current.interpretation.method, current.publicationReason)
      .toLowerCase().replaceAll(' ', '-');
    const timestamp = current.createdAt.replace(/[:.]/g, '-');
    const name = ['china', note.series, note.month, note.mode, publication, timestamp,
      current.revision > 1 && 'edit-' + current.revision].filter(Boolean).join('-');
    const markdownPackage = (chart?: Uint8Array) => ({
      body: Buffer.from(zipSync({
        [name + '.md']: strToU8(renderMarkdown(note)),
        ...(chart ? { 'spread-trend.png': chart } : {}),
        'research-data.json': strToU8(JSON.stringify({ noteId: note.id, mode: note.mode, ...note.current }, null, 2) + '\n'),
      })),
      name: name + '-markdown.zip',
      type: 'application/zip',
    });
    if (format === 'markdown' && note.series === 'macro') return markdownPackage();
    const browser = await this.startBrowser();
    const context = await browser.newContext({ viewport: { width: 1000, height: 1200 }, deviceScaleFactor: 2 });
    try {
      const page = await context.newPage();
      await page.route(origin + '/api/notes/' + note.id + '?versionId=' + note.current.id,
        (route) => route.fulfill({ json: note }));
      await page.goto(origin + '/print/' + note.id + '/' + note.current.id, { waitUntil: 'load' });
      await page.locator('[data-print-ready="true"]').waitFor({ timeout: 12_000 });
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      if (format === 'pdf') {
        const body = await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true });
        return { body, name: name + '.pdf', type: 'application/pdf' };
      }
      return markdownPackage(await page.locator('[data-report-chart]').screenshot({ animations: 'disabled' }));
    } finally {
      await context.close();
    }
  }

  async close() { await (await this.browser)?.close(); }
}
