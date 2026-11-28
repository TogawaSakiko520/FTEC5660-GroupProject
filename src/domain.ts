import Decimal from 'decimal.js';

export type Mode = 'live' | 'replay';
export type Series = 'prices' | 'money';
export type Indicator = 'PPI' | 'CPI' | 'M1' | 'M2';
export type DocumentKind = 'ppi' | 'cpi' | 'price-context' | 'money';
export type Publisher = 'NBS' | 'PBOC';

export const seriesDefinitions = {
  prices: { title: 'China Price Flash', inputs: ['PPI', 'CPI'], formula: 'PPI − CPI' },
  money: { title: 'China Money Supply Flash', inputs: ['M1', 'M2'], formula: 'M1 − M2' },
} as const;

export const indicatorNames: Record<Indicator, string> = {
  PPI: 'Industrial producer output prices',
  CPI: 'Consumer prices',
  M1: 'Narrow money supply',
  M2: 'Broad money supply',
};

export const publisherNames: Record<Publisher, string> = {
  NBS: 'National Bureau of Statistics of China',
  PBOC: 'People’s Bank of China',
};

export interface Candidate {
  kind: DocumentKind;
  url: string;
  dateHint?: string;
}

export interface Observation {
  indicator: Indicator;
  month: string;
  value: string;
  unit: 'percent';
  frequency: 'year_over_year';
  definition: string;
  locator: string;
  excerpt: string;
}

export interface SourceDocument {
  kind: DocumentKind;
  publisher: Publisher;
  month: string;
  url: string;
  title: string;
  publishedAt: string;
  fetchedAt: string;
  html: string;
  observations: Observation[];
  background?: { locator: string; excerpt: string };
}

export interface Evidence {
  id: string;
  publisher: Publisher;
  url: string;
  title: string;
  publishedAt: string;
  locator: string;
  excerpt: string;
}

export interface TrendPoint {
  month: string;
  value: string | null;
  definition: string | null;
  sources?: { indicator: Indicator; url: string }[];
}

export interface NoteFacts {
  series: Series;
  month: string;
  left: Observation;
  right: Observation;
  gap: string;
  previousMonth: string;
  change: string | null;
  definitionBreak: boolean;
  trend: TrendPoint[];
  evidence: Evidence[];
}

export interface Paragraph {
  text: string;
  evidenceIds: string[];
}

export interface Interpretation {
  method: 'DeepSeek' | 'Template-generated';
  paragraphs: Paragraph[];
}

export interface NoteVersion {
  id: number;
  number: number;
  revision: number;
  createdAt: string;
  approvedAt: string | null;
  facts: NoteFacts;
  interpretation: Interpretation;
}

export interface NoteDetail {
  id: number;
  mode: Mode;
  series: Series;
  month: string;
  current: NoteVersion;
  history: Pick<NoteVersion, 'id' | 'number' | 'createdAt' | 'approvedAt'>[];
}

export interface ReleaseRow {
  month: string;
  series: Series;
  available: Indicator[];
  noteId: number | null;
  approved: boolean;
  gap: string | null;
  publishedAt: string | null;
}

export interface CheckResult {
  publisher: Publisher;
  checkedAt: string;
  articles: number;
  errors: string[];
}

export function shiftMonth(month: string, offset: number): string {
  const [year, number] = month.split('-').map(Number);
  return new Date(Date.UTC(year, number - 1 + offset, 1)).toISOString().slice(0, 7);
}

export function definitionFor(indicator: Indicator, month: string): string {
  if (indicator === 'CPI' || indicator === 'PPI') {
    return month >= '2026-01' ? '2025 index base' : '2020 index base';
  }
  if (indicator === 'M1') return month >= '2025-01' ? 'Revised M1 definition' : 'Earlier M1 definition';
  return 'Official M2 definition';
}

export function formatSigned(value: string): string {
  const decimal = new Decimal(value);
  const text = decimal.toFixed(Math.max(1, decimal.decimalPlaces()));
  return decimal.gt(0) ? '+' + text : text.replace('-', '−');
}

export function monthLabel(month: string): string {
  return new Intl.DateTimeFormat('en', {
    month: 'long', year: 'numeric', timeZone: 'UTC',
  }).format(new Date(month + '-01T00:00:00Z'));
}

export function displayPublished(value: string): string {
  if (value.length === 10) return value;
  return new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Shanghai',
  }).format(new Date(value)) + ' China time';
}

export function buildFacts(series: Series, month: string, documents: SourceDocument[]): NoteFacts | null {
  const { inputs } = seriesDefinitions[series];

  function pair(period: string) {
    const rows = documents.filter((doc) => doc.month === period);
    const matched = inputs.map((indicator) => {
      const doc = rows.find((entry) => entry.observations.some((value) => value.indicator === indicator));
      const value = doc?.observations.find((entry) => entry.indicator === indicator);
      if (!doc || !value || value.month !== period || value.unit !== 'percent'
        || value.frequency !== 'year_over_year' || value.definition !== definitionFor(indicator, period)) return null;
      return { doc, value };
    });
    const [left, right] = matched;
    if (!left || !right) return null;
    return {
      left, right,
      gap: new Decimal(left.value.value).minus(right.value.value).toString(),
      definition: JSON.stringify([left.value.definition, right.value.definition]),
    };
  }

  const current = pair(month);
  if (!current) return null;

  function evidence(doc: SourceDocument, id: string, locator: string, excerpt: string): Evidence {
    const { publisher, url, title, publishedAt } = doc;
    return { id, publisher, url, title, publishedAt, locator, excerpt };
  }

  const previousMonth = shiftMonth(month, -1);
  const previous = pair(previousMonth);
  const definitionBreak = previous !== null && previous.definition !== current.definition;
  const sources = [current.left, current.right].map(({ doc, value }) => (
    evidence(doc, value.indicator, value.locator, value.excerpt)
  ));
  const context = series === 'prices'
    ? documents.find((doc) => doc.kind === 'price-context' && doc.month === month)
    : current.left.doc;
  if (context?.background) {
    sources.push(evidence(context, 'BACKGROUND', context.background.locator, context.background.excerpt));
  }
  return {
    series, month, left: current.left.value, right: current.right.value, gap: current.gap,
    previousMonth, definitionBreak,
    change: previous && !definitionBreak ? new Decimal(current.gap).minus(previous.gap).toString() : null,
    trend: Array.from({ length: 6 }, (_, index) => {
      const period = shiftMonth(month, index - 5);
      const point = pair(period);
      return {
        month: period, value: point?.gap ?? null, definition: point?.definition ?? null,
        ...(point ? { sources: [point.left, point.right].map(({ value, doc }) => ({ indicator: value.indicator, url: doc.url })) } : {}),
      };
    }),
    evidence: sources,
  };
}
