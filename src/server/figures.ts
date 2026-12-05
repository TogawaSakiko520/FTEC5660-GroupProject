import Decimal from 'decimal.js';
import { z } from 'zod';
import { paragraphLimit, type FigureCheck, type Paragraph, type ReportFacts } from '../domain.ts';

export const figureReferenceSchema = z.object({
  draftValue: z.string().trim().min(1).max(80),
  evidenceId: z.string().trim().min(1).max(80),
  sourceQuote: z.string().trim().max(500),
});

const normalize = (text: string) => text.normalize('NFKC').replace(/\s+/g, ' ').trim();

function quantities(text: string) {
  return [...text.matchAll(/(?<![\d.])([+\-−]?)(\d+(?:\.\d+)?)(\s*)(%|％|个百分点|percentage points?\b|pp\b|基点|basis points?\b|bps?\b|index points?\b)/gi)]
    .map((match) => ({
      token: match[0], offset: match.index + match[1].length, digits: match[2],
      sign: match[1], unit: /[%％]/.test(match[4]) ? 'percent'
        : /^(?:基点|basis|bp)/i.test(match[4]) ? 'bp' : /^index/i.test(match[4]) ? 'index points' : 'pp',
    }));
}

export const figureTokens = (text: string) => quantities(text).map(({ token }) => normalize(token));

export function quantityKey(text: string) {
  const [quantity] = quantities(text);
  if (!quantity || normalize(quantity.token) !== normalize(text)) return;
  const minus = quantity.sign === '-' || quantity.sign === '−';
  return quantity.unit + ':' + new Decimal((minus ? '-' : '') + quantity.digits).toString();
}

export function checkReportedFigures(
  paragraphs: (Paragraph & { reportedFigures?: unknown })[],
  facts: Pick<ReportFacts, 'month' | 'evidence'>,
) {
  const figureChecks: FigureCheck[] = [];
  const corrected = paragraphs.map(({ text, evidenceIds, reportedFigures }, paragraph) => {
    const draft = quantities(text);
    const proposed = (Array.isArray(reportedFigures) ? reportedFigures : []).flatMap((raw) => {
      const parsed = figureReferenceSchema.safeParse(raw);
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

      const matching = draft.filter(({ token }) => normalize(token) === normalize(reference.draftValue));
      if (matching.length !== 1) return [];
      const mention = matching[0];
      const sameUnit = quantities(quote).filter(({ unit }) => unit === mention.unit);
      const sameValue = sameUnit.filter(({ token }) => quantityKey(token) === quantityKey(mention.token));
      const source = sameUnit.length === 1 ? sameUnit[0] : sameValue.length === 1 ? sameValue[0] : undefined;
      if (!source) return [];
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
