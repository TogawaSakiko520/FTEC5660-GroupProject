import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildFacts, definitionFor, type DocumentKind, type Indicator, type SourceDocument } from '../src/domain.ts';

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
});
