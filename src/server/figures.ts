import Decimal from 'decimal.js';
import { z } from 'zod';
import { paragraphLimit, type FigureCheck, type Paragraph, type ReportFacts } from '../domain.ts';

const referenceSchema = z.object({
  draftValue: z.string().trim().min(1).max(80),
  evidenceId: z.string().trim().min(1).max(80),
  sourceQuote: z.string().trim().max(500),
});

const normalize = (text: string) => text.normalize('NFKC').replace(/\s+/g, ' ').trim();

function quantities(text: string) {
  return [...text.matchAll(/(?<![\d.])([+\-−]?)(\d+(?:\.\d+)?)(\s*)(%|％|个百分点|percentage points?\b|pp\b)/gi)]
    .map((match) => ({
      token: match[0], offset: match.index + match[1].length, digits: match[2],
      sign: match[1], unit: /[%％]/.test(match[4]) ? 'percent' : 'pp',
    }));
}

export function checkReportedFigures(
  paragraphs: (Paragraph & { reportedFigures?: unknown })[],
  facts: Pick<ReportFacts, 'month' | 'evidence'>,
) {
  const figureChecks: FigureCheck[] = [];
  const corrected = paragraphs.map(({ text, evidenceIds, reportedFigures }, paragraph) => {
    const draft = quantities(text);
    const proposed = (Array.isArray(reportedFigures) ? reportedFigures : []).flatMap((raw) => {
      const parsed = referenceSchema.safeParse(raw);
      if (!parsed.success) return [];
      const reference = parsed.data;
      const check: FigureCheck = { paragraph, ...reference, status: 'unlocated' };
      figureChecks.push(check);

      const evidence = evidenceIds.includes(reference.evidenceId)
        ? facts.evidence.find((item) => item.id === reference.evidenceId) : undefined;
      const quote = normalize(reference.sourceQuote);
      const located = evidence?.month === facts.month && quote
        && (evidence.kind === 'reading' || evidence.kind === 'commentary')
        && normalize(evidence.excerpt).includes(quote);
      if (!located) return [];

      const original = quantities(quote);
      const matching = draft.filter(({ token }) => normalize(token) === normalize(reference.draftValue));
      if (original.length !== 1 || matching.length !== 1 || original[0].unit !== matching[0].unit) return [];
      const source = original[0];
      const mention = matching[0];
      if (!/\p{L}/u.test(quote.replace(source.token, ''))) return [];
      const negative = (sign: string) => sign === '-' || sign === '−';
      if (source.sign && negative(source.sign) !== negative(mention.sign)) return [];
      return [{ check, mention, digits: source.digits }];
    });

    let updated = text;
    for (const { check, mention, digits } of proposed.sort((a, b) => b.mention.offset - a.mention.offset)) {
      if (proposed.some((other) => other.check !== check && other.mention.offset === mention.offset)) continue;
      const same = new Decimal(digits).eq(mention.digits);
      const replacement = same ? mention.digits : digits;
      const next = updated.slice(0, mention.offset) + replacement
        + updated.slice(mention.offset + mention.digits.length);
      if (next.length > paragraphLimit) continue;
      check.value = mention.token.replace(mention.digits, replacement);
      check.status = same ? 'located' : 'corrected';
      updated = next;
    }
    return { text: updated, evidenceIds };
  });
  return { paragraphs: corrected, figureChecks };
}
