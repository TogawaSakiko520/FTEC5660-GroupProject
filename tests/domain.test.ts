import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildFacts, definitionFor, evaluateMacroSignal, shiftMonth, type DocumentKind, type Indicator, type SourceDocument,
} from '../src/domain.ts';
import { researchInterpretation } from '../src/server/deepseek.ts';

function release(kind: DocumentKind, indicator: Indicator, month: string, value: string): SourceDocument {
  return {
    kind, month, publisher: kind === 'money' ? 'PBOC' : 'NBS',
    title: 'Official report', url: 'https://example.test/' + kind, publishedAt: '2026-11-09',
    fetchedAt: '2026-11-09T01:30:00Z', html: '',
    observations: [{ indicator, month, value, unit: 'percent', frequency: 'year_over_year',
      definition: definitionFor(indicator, month), locator: 'Opening paragraph', excerpt: 'Official reading' }],
  };
}

test('computes the signed price spread and compares only an adjacent compatible month', () => {
  const current = [
    release('ppi', 'PPI', '2026-10', '5.7'), release('cpi', 'CPI', '2026-10', '0.7'),
  ];
  const wrongMonth = release('cpi', 'CPI', '2026-09', '0.9');
  assert.equal(buildFacts('prices', '2026-10', [current[0], wrongMonth]), null);
  const October = buildFacts('prices', '2026-10', current)!;
  assert.equal(October.gap, '5');
  assert.equal(October.change, null);
  assert.equal(October.trend.at(-2)?.value, null);

  const previous = [release('ppi', 'PPI', '2026-09', '5.0'), wrongMonth];
  assert.equal(buildFacts('prices', '2026-10', [...current, ...previous])?.change, '0.9');
});

test('keeps the current spread available across a definition break and suppresses the comparison', () => {
  const facts = buildFacts('prices', '2026-01', [
    release('ppi', 'PPI', '2025-12', '-2.1'), release('cpi', 'CPI', '2025-12', '0.7'),
    release('ppi', 'PPI', '2026-01', '-1.4'), release('cpi', 'CPI', '2026-01', '0.2'),
  ])!;
  assert.equal(facts.gap, '-1.6');
  assert.equal(facts.definitionBreak, true);
  assert.equal(facts.change, null);
  assert.equal(facts.signal?.code, 'INSUFFICIENT_HISTORY');
});

test('evaluates the signal in priority order using comparable consecutive readings', () => {
  const month = '2026-10';
  const evaluate = (gap: string, change: string | null, history: (string | null)[] = [], split = false) =>
    evaluateMacroSignal('money', month, gap, change, history.map((value, index) => ({
      value, month: shiftMonth(month, index - history.length + 1),
      definition: value === null ? null : split && index === 0 ? 'Earlier' : 'Current',
    })));
  assert.equal(evaluate('0.4', '0.9').code, 'SIGN_REVERSAL');
  assert.equal(evaluate('0', '-0.4').code, 'STABLE_RANGE');
  assert.equal(evaluate('-2.7', '1.3').direction, 'rising');
  assert.equal(evaluate('-2.7', '1.3').spread, 'narrowing');
  assert.equal(evaluate('-2.7', '0.5').code, 'SIGNIFICANT_ANOMALY');
  assert.equal(evaluate('-2.7', '0.49').code, 'STABLE_RANGE');
  assert.equal(evaluate('-2.7', '0.2', ['-3.3', '-3.1', '-2.9', '-2.7']).code, 'SUSTAINED_TREND');
  assert.equal(evaluate('-2.7', '0.2', [null, '-3.1', '-2.9', '-2.7']).code, 'STABLE_RANGE');
  assert.equal(evaluate('-2.7', '0.2', ['-3.3', '-3.1', '-2.9', '-2.7'], true).code, 'STABLE_RANGE');
  assert.equal(evaluate('-5', null).code, 'EXTREME_DIVERGENCE');
  assert.equal(evaluateMacroSignal('prices', month, '3', null, []).code, 'EXTREME_DIVERGENCE');
});

test('corrects a sourced percentage without filtering dates, points, or scenario numbers', () => {
  const facts = buildFacts('prices', '2026-10', [
    release('ppi', 'PPI', '2026-10', '5.7'), release('cpi', 'CPI', '2026-10', '0.7'),
    { ...release('price-context', 'CPI', '2026-10', '0.7'), observations: [],
      commentary: [{ id: 'CPI_CONTEXT', locator: 'Annual change',
        excerpt: '汽油价格上涨22.4%，影响CPI同比上涨约0.63个百分点。食品价格下降2.9%。' }] },
  ])!;
  const paragraphs = [
    { text: 'The spread was 5 pp in 2026-10.', evidenceIds: ['PPI', 'CPI'] },
    { text: 'Gasoline rose 22.5% and added 0.63 pp. Food fell 3.1%. Another figure was 122.5%.',
      evidenceIds: ['CPI_CONTEXT'],
      reportedFigures: [
        { draftValue: '22.5%', evidenceId: 'CPI_CONTEXT', sourceQuote: '汽油价格上涨22.4%' },
        { draftValue: '0.63 pp', evidenceId: 'CPI_CONTEXT', sourceQuote: '影响CPI同比上涨约0.63个百分点' },
        { draftValue: '3.1%', evidenceId: 'CPI_CONTEXT', sourceQuote: '食品价格下降3.1%' },
      ] },
    { text: 'Over the next 1–3 months, monitor 10-year CGBs.', evidenceIds: ['PPI'] },
  ];
  const note = researchInterpretation({ finish_reason: 'stop', message: { content: JSON.stringify({ paragraphs }) } }, facts);
  assert.equal(note.paragraphs[1].text, 'Gasoline rose 22.4% and added 0.63 pp. Food fell 3.1%. Another figure was 122.5%.');
  assert.equal(note.paragraphs[2].text, paragraphs[2].text);
  assert.deepEqual(note.figureChecks?.map(({ status }) => status), ['corrected', 'located', 'unlocated']);

  paragraphs[1].text = 'One component rose 22.5%, another rose 22.5%, and the contribution was 22.5 pp.';
  paragraphs[1].reportedFigures = [
    { draftValue: '22.5%', evidenceId: 'CPI_CONTEXT', sourceQuote: '汽油价格上涨22.4%' },
    { draftValue: '22.5 pp', evidenceId: 'CPI_CONTEXT', sourceQuote: '汽油价格上涨22.4%' },
  ];
  const ambiguous = researchInterpretation({ finish_reason: 'stop', message: { content: JSON.stringify({ paragraphs }) } }, facts);
  assert.equal(ambiguous.paragraphs[1].text, paragraphs[1].text);
  assert.deepEqual(ambiguous.figureChecks?.map(({ status }) => status), ['unlocated', 'unlocated']);
});
