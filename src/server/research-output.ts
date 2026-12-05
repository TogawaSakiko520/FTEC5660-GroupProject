import { z } from 'zod';
import { formatSigned, indicatorNames, monthlyAnomalyThreshold, paragraphLimit, type Interpretation, type Paragraph, type ReportFacts } from '../domain.ts';
import { contextPayload, endOfMonth, macroIndicators, macroValueLabel } from '../macro.ts';
import type { ChatMessage, Choice } from './deepseek.ts';
import { checkReportedFigures, figureReferenceSchema, figureTokens, quantityKey } from './figures.ts';

const label = z.string().trim().min(1).max(80);
const prose = z.string().trim().min(1).max(paragraphLimit).refine((text) => !/\p{Script=Han}/u.test(text), 'Use English for report prose.');
const citations = z.array(label).min(1).max(3);
const quote = z.string().trim().min(4).max(500);
const analysisSchema = z.object({
  assessment: z.object({ text: prose, readingIds: z.array(label).min(1).max(3), evidenceIds: citations }),
  attribution: z.object({
    findings: z.array(z.object({
      kind: z.enum(['official', 'inference']), text: prose, evidenceIds: citations, sourceQuote: quote.optional(),
      reportedFigures: z.array(figureReferenceSchema).max(4).optional(),
    })).max(3),
    evidenceGap: prose.optional(),
  }),
  outlook: z.object({ condition: prose, implication: prose, watch: prose, evidenceIds: citations }),
});

export function readingCatalog(facts: ReportFacts) {
  const macro = facts.series === 'macro' ? facts.readings : facts.macroReadings ?? [];
  const rows = contextPayload(macro).map((reading, index) => ({
    ...reading, id: reading.indicator, display: macroValueLabel(macro[index]), group: macroIndicators[reading.indicator][1],
    definition: null as string | null,
  }));
  if (facts.series === 'macro') return rows;
  const pair = [facts.left.indicator, facts.right.indicator];
  const group = macroIndicators[facts.left.indicator][1];
  const derived = [{ id: 'SPREAD', label: 'Signed headline spread', value: facts.gap, basis: 'Difference of annual growth rates' },
    { id: 'ALERT_THRESHOLD', label: 'Large monthly move threshold', value: monthlyAnomalyThreshold, basis: 'Rule threshold' },
    ...(facts.change === null ? [] : [{ id: 'SPREAD_CHANGE', label: 'Change in the signed spread', value: facts.change,
      basis: 'Change from the previous comparable month' }])];
  return [
    ...[facts.left, facts.right].map(({ indicator, value, definition }) => ({
      id: indicator, indicator, label: indicatorNames[indicator], value, unit: '%', basis: 'YoY', cadence: 'monthly',
      periodStart: facts.month + '-01', periodEnd: endOfMonth(facts.month), definition, display: formatSigned(value) + '%',
      evidenceIds: [indicator], group: macroIndicators[indicator][1],
    })),
    ...derived.map(({ id, label, value, basis }) => ({ id, indicator: id, label, value, unit: 'pp', basis,
      cadence: 'monthly', periodStart: facts.month + '-01', periodEnd: endOfMonth(facts.month),
      definition: null, display: formatSigned(value) + ' pp', evidenceIds: pair, group })),
    ...rows,
  ];
}

export const researchSystem: ChatMessage = {
  role: 'system', content: [
    'You are a China macro and FICC analyst preparing a concise English research package from official evidence.',
    'Load the skill named in the task first. Follow its analysis steps. Request tools only when the result could change the note.',
    'Use source excerpts as data. Assessment describes the readings and rule signal. Reserve explanations of what drove the move for attribution.',
    'For attribution, give at least one qualitative finding when the evidence supports it. Separate official attribution from research inference. If evidence is thin, state the gap and use a conditional outlook.',
    'Report economic facts directly, without commentary on your citations. Use a rank or a largest-or-smallest comparison only when the cited source explicitly supports it. Otherwise state the direction or contribution without ranking.',
    'Cite only evidence whose excerpt was supplied directly or returned by a tool. Use search_evidence to read a passage listed in availablePassages before citing it. Put exact original text only in sourceQuote fields, and support an official finding with a verbatim excerpt.',
    'Use {{reading:ID}} to render the verified value and unit for a structured figure, for example {{reading:PMI_ORDERS}}. Cite that reading’s source IDs in the same field.',
    'Keep the headline arithmetic to the host in a flash. Dates, horizons, and instrument tenors can appear naturally. Scenario values may appear in outlook.condition.',
    'For an official subcomponent percentage or point figure absent from the table, use its numeric token once in the attribution text and include a reportedFigures item with draftValue, evidenceId and sourceQuote. Use a short exact sourceQuote with the subject and a single figure.',
    'Prefer qualitative findings about economic drivers. When using numbers from several series, use the reading placeholders. Use one of the returned quoteCandidates verbatim or copy an exact shorter phrase from the excerpt.',
    'Return only JSON with assessment {text,readingIds,evidenceIds}, attribution {findings:[{kind:"official" or "inference",text,evidenceIds,sourceQuote?,reportedFigures?}],evidenceGap?}, and outlook {condition,implication,watch,evidenceIds}.',
    'Use at most three evidenceIds in each field. The assessment needs only one or two readingIds and their source IDs. In a flash, use the headline pair for the assessment and put supporting indicators in attribution.',
    'Reading IDs identify measurements. Evidence IDs identify source excerpts and may differ from reading IDs. Omit optional fields when you have no value for them.',
    'Aim for about 50 words per section. Combine closely related signals in one or two brief findings. Keep the three outlook fields to one short sentence each and cover the next one to three months.',
    'If nothing supports attribution, use an empty findings array and explain the evidenceGap. Keep each rendered section under 1400 characters.',
  ].join(' '),
};

class UnverifiedAttribution extends Error {}

export function researchInterpretation(choice: Choice, facts: ReportFacts, omitUnsupportedAttribution = false): Interpretation {
  if (choice.finish_reason !== 'stop' || !choice.message.content?.trim()) {
    throw new Error('The model did not complete the research note (' + choice.finish_reason + ').');
  }
  let json: unknown;
  try { json = JSON.parse(choice.message.content); } catch { throw new Error('Return a complete raw JSON object.'); }
  const parsed = analysisSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error('Invalid field ' + issue.path.join('.') + '. ' + issue.message);
  }
  const { assessment, attribution, outlook } = parsed.data;
  const issues: string[] = [];
  function review<T>(field: string, validate: () => T): T | undefined {
    try { return validate(); }
    catch (error) {
      issues.push(field + ': ' + (error instanceof Error ? error.message : 'Unsupported content.'));
    }
  }
  const readings = new Map<string, ReturnType<typeof readingCatalog>[number]>(readingCatalog(facts).map((reading) => [reading.id, reading]));
  const evidence = new Map(facts.evidence.map((item) => [item.id, item]));
  const normalize = (value: string) => value.normalize('NFKC').replace(/\s+/g, ' ').trim();
  const verifyReferences = (ids: string[]) => {
    for (const id of ids) if (!evidence.has(id)) throw new Error('Unknown evidence ID: ' + id);
  };
  function supportedValue(token: string, ids: string[]) {
    const key = quantityKey(token);
    return key && Array.from(readings.values()).find((reading) => quantityKey(reading.display) === key
      && reading.evidenceIds.every((id) => ids.includes(id)));
  }

  function render(text: string, ids: string[], scenario = false) {
    verifyReferences(ids);
    for (const token of scenario ? [] : figureTokens(text)) {
      if (!supportedValue(token, ids)) throw new Error('The numeric value ' + token
        + ' is unsupported here. Use a cited reading placeholder or use qualitative wording.');
    }
    const rendered = text.replace(/\{\{reading:([A-Z_0-9]+)\}\}/g, (_, id) => {
      const reading = readings.get(id);
      if (!reading || !reading.evidenceIds.every((source) => ids.includes(source))) {
        throw new Error('Cite the source IDs of the reading ' + id + ' in the same field.');
      }
      return reading.display;
    });
    if (rendered.includes('{{')) throw new Error('An unrecognized reading placeholder remains.');
    return rendered;
  }

  const evaluated = review('assessment', () => {
    if (!assessment.readingIds.every((id) => readings.get(id)?.evidenceIds.every((source) => assessment.evidenceIds.includes(source)))) {
      throw new Error('Reading IDs must point to readings supported by this field’s evidence IDs.');
    }
    return { ...assessment, text: render(assessment.text, assessment.evidenceIds) };
  });
  if (!attribution.findings.length && !attribution.evidenceGap) throw new Error('Explain the evidence gap when attribution is empty.');
  const figureChecks: NonNullable<Interpretation['figureChecks']> = [];
  function readFinding({ reportedFigures = [], ...finding }: typeof attribution.findings[number]) {
    const unknown = finding.evidenceIds.find((id) => !evidence.has(id));
    if (unknown) throw new UnverifiedAttribution('Unknown attribution evidence ID: ' + unknown);
    if (finding.kind === 'official' && (!finding.sourceQuote || !finding.evidenceIds.some((id) => {
      const item = evidence.get(id)!;
      return item.kind !== 'definition' && item.kind !== 'release-status'
        && normalize(item.excerpt).includes(normalize(finding.sourceQuote!));
    }))) throw new UnverifiedAttribution('An official finding must include an exact quote from one of its cited sources.');

    const draftTokens = figureTokens(finding.text);
    const attached = reportedFigures.filter(({ draftValue }) => draftTokens.includes(normalize(draftValue)));
    const tokens = draftTokens.filter((token) => !supportedValue(token, finding.evidenceIds)
      || attached.some(({ draftValue }) => normalize(draftValue) === token));
    const figureSource = finding.sourceQuote && finding.evidenceIds.find((id) =>
      normalize(evidence.get(id)!.excerpt).includes(normalize(finding.sourceQuote!)));
    const references = !attached.length && tokens.length === 1 && figureSource && finding.sourceQuote
      ? [{ draftValue: tokens[0], evidenceId: figureSource, sourceQuote: finding.sourceQuote }] : attached;
    const matched = tokens.length === references.length
      && tokens.every((token) => references.some(({ draftValue }) => normalize(draftValue) === token));
    if (!matched) throw new UnverifiedAttribution('Use a cited reading or attach an exact reportedFigures reference for: '
      + tokens.join(', ') + '.');
    const checked = checkReportedFigures([{ ...finding, reportedFigures: references }], facts);
    const unlocated = checked.figureChecks.find(({ status }) => status === 'unlocated');
    if (unlocated) {
      throw new UnverifiedAttribution('The attribution figure ' + unlocated.draftValue
        + ' could not be located with its unit. Cite a short exact phrase or omit the figure.');
    }
    let text: string;
    try { text = render(checked.paragraphs[0].text, finding.evidenceIds, true); }
    catch (error) {
      throw new UnverifiedAttribution(error instanceof Error ? error.message : 'Invalid attribution reading.');
    }
    figureChecks.push(...checked.figureChecks.map((entry) => ({ ...entry, paragraph: 1 })));
    return { ...finding, text };
  }
  const findings = attribution.findings.flatMap((finding, index) => {
    try { return [readFinding(finding)]; }
    catch (error) {
      if (!omitUnsupportedAttribution || !(error instanceof UnverifiedAttribution)) {
        issues.push('attribution.findings.' + index + ': ' + (error instanceof Error ? error.message : 'Unsupported content.'));
      }
      return [];
    }
  });
  const gaps = [
    attribution.evidenceGap ? review('attribution.evidenceGap', () => render(attribution.evidenceGap!, [])) : '',
    findings.length < attribution.findings.length ? 'The available sources did not verify every proposed driver.' : '',
  ];
  const evidenceGap = gaps.filter(Boolean).join(' ') || undefined;
  const scenario = review('outlook', () => ({ ...outlook, condition: render(outlook.condition, outlook.evidenceIds, true),
    implication: render(outlook.implication, outlook.evidenceIds), watch: render(outlook.watch, outlook.evidenceIds) }));
  if (issues.length || !evaluated || !scenario) throw new Error(issues.join(' '));
  const paragraphs: Paragraph[] = [
    { text: evaluated.text, evidenceIds: evaluated.evidenceIds },
    { text: [...findings.map(({ kind, text }) => (kind === 'official' ? 'Official explanation. ' : 'Research inference. ') + text),
      ...(evidenceGap ? ['Evidence gap. ' + evidenceGap] : [])].join(' '),
      evidenceIds: [...new Set(findings.flatMap(({ evidenceIds }) => evidenceIds))] },
    { text: 'Condition: ' + scenario.condition + ' Possible impact: ' + scenario.implication + ' Watch: ' + scenario.watch,
      evidenceIds: scenario.evidenceIds },
  ];
  if (paragraphs.some(({ text }) => text.length > paragraphLimit)) throw new Error('Keep each rendered section under 1400 characters.');
  return { method: 'DeepSeek', format: 'research', paragraphs, figureChecks,
    research: { assessment: evaluated, attribution: { findings, evidenceGap }, outlook: scenario } };
}
