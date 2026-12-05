import Decimal from 'decimal.js';
import type { MacroReading, MacroSnapshot, MacroValue } from './macro.ts';

export type Mode = 'live' | 'replay';
export type Series = 'prices' | 'money';
export type Indicator = 'PPI' | 'CPI' | 'M1' | 'M2';
export type DocumentKind = 'ppi' | 'cpi' | 'price-context' | 'money';
export type Publisher = 'NBS' | 'PBOC' | 'MOF' | 'SAFE' | 'CFETS' | 'CHINABOND' | 'TMA';
export const livePublishers = ['NBS', 'PBOC', 'MOF', 'SAFE', 'CFETS', 'CHINABOND'] as const;
export type LivePublisher = (typeof livePublishers)[number];

export const paragraphLimit = 1399;
export const monthlyAnomalyThreshold = '0.5';
export const researchSections = [
  'Indicator Analysis & Assessment',
  'Attribution Analysis',
  'Outlook & Investment Implications',
] as const;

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
  MOF: 'Ministry of Finance',
  SAFE: 'State Administration of Foreign Exchange',
  CFETS: 'China Foreign Exchange Trade System',
  CHINABOND: 'ChinaBond',
  TMA: 'Treasury Markets Association',
};

export interface Candidate {
  kind: DocumentKind;
  url: string;
  dateHint?: string;
  referenceMonth?: string;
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
  availableAt?: string;
  releaseId?: number;
  html: string;
  observations: Observation[];
  background?: { locator: string; excerpt: string };
  commentary?: Pick<Evidence, 'id' | 'locator' | 'excerpt'>[];
}

export interface Evidence {
  id: string;
  publisher: Publisher;
  url: string;
  title: string;
  publishedAt: string;
  locator: string;
  excerpt: string;
  month?: string;
  kind?: 'reading' | 'commentary' | 'release-status' | 'definition' | 'policy';
  fetchedAt?: string;
  availableAt?: string;
  releaseId?: number;
  indicators?: string[];
  fromTool?: true;
  supplemental?: true;
  summary?: string;
}

export interface TrendPoint {
  month: string;
  value: string | null;
  definition: string | null;
  sources?: { indicator: Indicator; url: string; releaseId?: number }[];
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
  signal?: MacroSignal;
  asOf?: string;
  macroReadings?: MacroReading[];
}

export interface MonthlyReviewFacts extends MacroSnapshot {
  series: 'macro';
  evidence: Evidence[];
}

export type ReportFacts = NoteFacts | MonthlyReviewFacts;
export type ReportSeries = ReportFacts['series'];

export interface MacroSignal {
  code: 'SIGN_REVERSAL' | 'SIGNIFICANT_ANOMALY' | 'SUSTAINED_TREND' | 'EXTREME_DIVERGENCE'
    | 'STABLE_RANGE' | 'INSUFFICIENT_HISTORY';
  level: 'HIGH' | 'MEDIUM' | 'LOW';
  summary: string;
  direction: 'rising' | 'falling' | 'unchanged' | null;
  spread: 'widening' | 'narrowing' | 'unchanged' | null;
}

export const signalLabels: Record<MacroSignal['code'], string> = {
  SIGN_REVERSAL: 'Sign reversal',
  SIGNIFICANT_ANOMALY: 'Large monthly move',
  SUSTAINED_TREND: 'Sustained trend',
  EXTREME_DIVERGENCE: 'Extreme divergence',
  STABLE_RANGE: 'Stable range',
  INSUFFICIENT_HISTORY: 'Insufficient history',
};

export interface Paragraph {
  text: string;
  evidenceIds: string[];
}

export interface Interpretation {
  method: 'DeepSeek' | 'Template-generated' | 'Data version';
  paragraphs: Paragraph[];
  format?: 'research';
  figureChecks?: FigureCheck[];
  activity?: ToolActivity[];
  fallbackReason?: string;
  generationMs?: number;
  attributionReview?: { elapsedMs: number; recordedAt: string; checked: number; retained: number;
    narrowed: number; status: 'completed' | 'unavailable' };
  skill?: { id: string; version: string };
  research?: ResearchAnalysis;
}

export interface SupportingQuote {
  evidenceId: string;
  start: number;
  end: number;
}

export interface ResearchAnalysis {
  assessment: { text: string; readingIds: string[]; evidenceIds: string[] };
  attribution: { findings: { kind: 'official' | 'inference'; text: string; evidenceIds: string[]; sourceQuote?: string;
    supportingQuote?: SupportingQuote }[];
    evidenceGap?: string; evidenceGapIds?: string[] };
  outlook: { condition: string; implication: string; watch: string; evidenceIds: string[] };
}

export type PublicationReason = 'initial' | 'correction' | 'coverage' | 'analysis-update';
export type AnalysisState = 'awaiting-configuration' | 'queued' | 'generating' | 'pending' | 'unavailable';

export interface FigureCheck {
  paragraph: number;
  evidenceId: string;
  draftValue: string;
  sourceQuote: string;
  status: 'located' | 'corrected' | 'unlocated';
  value?: string;
}

export interface ToolActivity {
  tool: 'collect_official_releases' | 'load_skill' | 'get_readings' | 'search_evidence' | 'lookup_official_context'
    | 'crawl_official_releases' | 'get_context';
  month: string;
  publisher: Publisher;
  request: string;
  result: string;
  sourceIds: string[];
  newSourceIds?: string[];
  calledAt: string;
}

export interface NoteVersion {
  id: number;
  number: number;
  revision: number;
  createdAt: string;
  approvedAt: string | null;
  facts: ReportFacts;
  interpretation: Interpretation;
  publicationReason?: PublicationReason;
  analysisState?: AnalysisState;
  analysisVersionId?: number;
}

export interface NoteDetail {
  id: number;
  mode: Mode;
  series: ReportSeries;
  month: string;
  current: NoteVersion;
  history: (Pick<NoteVersion, 'id' | 'number' | 'createdAt' | 'approvedAt' | 'publicationReason'>
    & { method: Interpretation['method']; summary?: string })[];
}

export interface ReleaseRow {
  month: string;
  series: Series;
  available: Indicator[];
  noteId: number | null;
  approved: boolean;
  gap: string | null;
  publishedAt: string | null;
  method?: Interpretation['method'];
}

export type ReplayStep = 'cpi-only' | 'complete';

export interface MonthRange { from: string; to: string }

export interface ReplayResult {
  month: string;
  step: ReplayStep;
  rows: ReleaseRow[];
  checks: CheckResult[];
  documents: number;
  drafts: number;
}

export interface SavedReplay {
  month: string;
  loaded: boolean;
  rows: ReleaseRow[];
  checks: CheckResult[];
}

export interface CheckResult {
  publisher: Publisher;
  range?: MonthRange;
  checkedAt: string;
  articles: number;
  errors: string[];
  activity?: ToolActivity[];
  collection?: { state: 'complete' | 'partial' | 'failed'; items: CollectionItem[]; readings?: CollectionReading[];
    inputs?: CollectionInput[]; lastVerified?: { checkedAt: string; readings: CollectionReading[] } };
}

export interface CollectionReading extends Pick<MacroValue, 'indicator' | 'value' | 'periodStart' | 'periodEnd'> {
  url: string;
}

export interface CollectionInput {
  label: string;
  url: string;
  origin: 'website' | 'archive';
  reason?: string;
}

export interface CollectionItem {
  indicator: Indicator;
  month: string;
  state: 'checking' | 'verified' | 'waiting' | 'retrying' | 'fetch-error' | 'needs-review';
  stage: 'list' | 'fetch' | 'parse' | 'validation' | 'stored';
  reason?: string;
  url?: string;
  value?: string;
  previouslySaved?: boolean;
  savedReading?: { value: string; url: string; verifiedAt: string };
}

export interface CollectionProgress {
  publisher: Publisher;
  startedAt: string;
  phase: 'checking' | 'saving';
  items: CollectionItem[];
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

export function publicationName(mode: Mode, method: Interpretation['method'], reason?: PublicationReason) {
  return publicationLabel(reason) || (mode === 'replay' ? 'Historical replay'
    : method === 'Data version' ? 'Verified data' : 'Research report');
}

export function methodLabel(method: Interpretation['method']) {
  return method === 'DeepSeek' ? 'Agent-generated · DeepSeek' : method === 'Data version' ? 'Verified data' : method;
}

export function evidenceRevisionDate(source: Evidence) {
  const published = source.publishedAt.length === 10 ? source.publishedAt + 'T23:59:59.999+08:00' : source.publishedAt;
  if (source.availableAt && Date.parse(source.availableAt) > Date.parse(published)) return displayPublished(source.availableAt);
}

export function publicationLabel(reason?: PublicationReason) {
  return reason === 'correction' ? 'Official correction' : reason === 'coverage' ? 'Coverage update'
    : reason === 'analysis-update' ? 'Analysis added' : '';
}

export function dataVersionMessage({ analysisState, analysisVersionId }: NoteVersion) {
  if (analysisVersionId) return 'Analysis has been published for these readings.';
  if (analysisState === 'awaiting-configuration') return 'Analysis will start when the DeepSeek API key is configured.';
  if (analysisState === 'queued') return 'Analysis is queued for the next available model slot.';
  if (analysisState === 'generating') return 'DeepSeek is generating the interpretation.';
  if (analysisState === 'pending') return 'Analysis is awaiting a retry.';
  if (analysisState === 'unavailable') return 'The analysis task ended without a usable interpretation.';
  return 'This publication contains the verified data and sources.';
}

export function interpretationParts(interpretation: Interpretation, index: number): (Paragraph & {
  supportingQuote?: SupportingQuote; quoteText?: string;
})[] {
  const attribution = interpretation.research?.attribution;
  if (index !== 1 || !attribution) return [interpretation.paragraphs[index]];
  return [
    ...attribution.findings.map(({ kind, text, evidenceIds, supportingQuote, sourceQuote }) => ({
      text: (kind === 'official' ? 'Official explanation. ' : 'Research inference. ') + text,
      evidenceIds, supportingQuote, quoteText: supportingQuote ? sourceQuote : undefined,
    })),
    ...(attribution.evidenceGap ? [{ text: 'Evidence gap. ' + attribution.evidenceGap, evidenceIds: attribution.evidenceGapIds ?? [] }] : []),
  ];
}

export function evaluateMacroSignal(
  series: Series,
  month: string,
  gap: string,
  change: string | null,
  trend: TrendPoint[],
): MacroSignal {
  const current = new Decimal(gap);
  const delta = change === null ? null : new Decimal(change);
  const previous = delta === null ? null : current.minus(delta);
  const direction = delta === null ? null : delta.gt(0) ? 'rising' : delta.lt(0) ? 'falling' : 'unchanged';
  const magnitudeChange = previous === null ? null : current.abs().cmp(previous.abs());
  const spread = magnitudeChange === null ? null : magnitudeChange > 0 ? 'widening'
    : magnitudeChange < 0 ? 'narrowing' : 'unchanged';
  const label = series === 'prices' ? 'PPI–CPI spread' : 'M1–M2 spread';
  const result = (code: MacroSignal['code'], level: MacroSignal['level'], summary: string): MacroSignal => ({
    code, level, summary, direction, spread,
  });
  if (previous && !current.isZero() && !previous.isZero() && current.isNegative() !== previous.isNegative()) {
    return result('SIGN_REVERSAL', 'HIGH', `The ${label} turned ${current.isNegative() ? 'negative' : 'positive'}.`);
  }
  if (delta?.abs().gte(monthlyAnomalyThreshold)) {
    const magnitude = spread === 'unchanged' ? 'held steady' : `was ${spread}`;
    return result('SIGNIFICANT_ANOMALY', 'HIGH',
      `The signed ${label} moved ${formatSigned(delta.toString())} pp from the previous month. The absolute size of this monthly change met the ${monthlyAnomalyThreshold} pp threshold. The absolute gap ${magnitude}.`);
  }

  const window = trend.slice(-4);
  if (window.length === 4 && window.every((point, index) => point.value !== null
    && point.month === shiftMonth(month, index - 3) && point.definition !== null
    && point.definition === window[3].definition)) {
    const values = window.map(({ value }) => new Decimal(value!));
    const moves = values.slice(1).map((value, index) => value.cmp(values[index]));
    if (moves.every((move) => move === 1) || moves.every((move) => move === -1)) {
      return result('SUSTAINED_TREND', 'MEDIUM',
        `The signed ${label} ${moves[0] === 1 ? 'rose' : 'fell'} for three consecutive months.`);
    }
  }

  if (current.abs().gte(series === 'prices' ? 3 : 5)) {
    return result('EXTREME_DIVERGENCE', 'MEDIUM',
      `The ${label} of ${formatSigned(gap)} pp meets the absolute-spread threshold.`);
  }
  if (previous === null) {
    return result('INSUFFICIENT_HISTORY', 'LOW', 'A comparable previous-month spread is unavailable.');
  }
  return result('STABLE_RANGE', 'LOW', 'The available readings did not trigger a spread alert.');
}

export function releaseEvidence(doc: SourceDocument, item: Pick<Evidence, 'id' | 'locator' | 'excerpt'>,
  kind: Evidence['kind']): Evidence {
  const { publisher, url, title, publishedAt, month, fetchedAt, availableAt, releaseId } = doc;
  return { ...item, publisher, url, title, publishedAt, month, kind, fetchedAt, availableAt, releaseId,
    ...(kind === 'reading' && { indicators: [item.id] }) };
}

export function analysisLead(facts: NoteFacts) {
  const { left, right, gap, change } = facts;
  const comparison = change === null ? '' : ` The signed spread changed ${formatSigned(change)} pp from the previous month.`;
  return `${left.indicator} was ${formatSigned(left.value)}% YoY and ${right.indicator} was ${formatSigned(right.value)}% YoY in ${monthLabel(facts.month)}, a spread of ${formatSigned(gap)} pp.${comparison}`;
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

  const previousMonth = shiftMonth(month, -1);
  const previous = pair(previousMonth);
  const definitionBreak = previous !== null && previous.definition !== current.definition;
  const change = previous && !definitionBreak ? new Decimal(current.gap).minus(previous.gap).toString() : null;
  const sources = [current.left, current.right].map(({ doc, value: { indicator, locator, excerpt } }) =>
    releaseEvidence(doc, { id: indicator, locator, excerpt }, 'reading'));
  const context = series === 'prices' ? documents.find((doc) => doc.kind === 'price-context' && doc.month === month)
    : current.left.doc;
  if (context?.commentary) {
    sources.push(...context.commentary.map((item) => releaseEvidence(context, item, 'commentary')));
  }
  if (series === 'money' && context?.background) {
    sources.push(releaseEvidence(context, { id: 'RELEASE_STATUS', ...context.background }, 'release-status'));
  }
  const trend = Array.from({ length: 6 }, (_, index) => {
    const period = shiftMonth(month, index - 5);
    const point = pair(period);
    return {
      month: period, value: point?.gap ?? null, definition: point?.definition ?? null,
      ...(point ? { sources: [point.left, point.right].map(({ value, doc }) =>
        ({ indicator: value.indicator, url: doc.url, ...(doc.releaseId ? { releaseId: doc.releaseId } : {}) })) } : {}),
    };
  });
  return {
    series, month, left: current.left.value, right: current.right.value, gap: current.gap,
    previousMonth, definitionBreak, change, trend, evidence: sources,
    signal: evaluateMacroSignal(series, month, current.gap, change, trend),
  };
}
