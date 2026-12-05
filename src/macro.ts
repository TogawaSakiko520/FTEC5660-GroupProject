import Decimal from 'decimal.js';
import { formatSigned, shiftMonth, type Evidence, type Series } from './domain.ts';

export const macroTitle = 'China Macro Monthly Review';
export const macroGroups = ['Activity', 'Fiscal', 'FX', 'Money and credit', 'Prices', 'Rates and liquidity'] as const;
export type MacroGroup = typeof macroGroups[number];
export type MacroUnit = '%' | 'index points' | 'CNY 100m' | 'USD 100m' | 'CNY per USD' | 'CNH per USD' | 'pp' | 'bp';
type Basis = 'YoY' | 'YTD YoY' | 'Level' | 'YTD amount' | 'End of period' | 'Effective rate' | 'Derived';
type Cadence = 'monthly' | 'daily' | 'event';

export const macroIndicators = {
  PMI_MANUFACTURING: ['Manufacturing PMI', 'Activity', 'index points', 'Level', 'monthly'],
  PMI_ACTIVITY: ['Non-manufacturing business activity', 'Activity', 'index points', 'Level', 'monthly'],
  RETAIL_YOY: ['Retail sales', 'Activity', '%', 'YoY', 'monthly'],
  INVESTMENT_YTD: ['Fixed asset investment excluding rural households', 'Activity', '%', 'YTD YoY', 'monthly'],
  EXPORTS_YOY: ['Goods exports (CNY)', 'Activity', '%', 'YoY', 'monthly'],
  IMPORTS_YOY: ['Goods imports (CNY)', 'Activity', '%', 'YoY', 'monthly'],
  PMI_ORDERS: ['Manufacturing new orders', 'Activity', 'index points', 'Level', 'monthly'],
  PMI_INPUTS: ['Manufacturing input prices', 'Activity', 'index points', 'Level', 'monthly'],
  PMI_OUTPUT: ['Manufacturing output prices', 'Activity', 'index points', 'Level', 'monthly'],
  BUDGET_REVENUE: ['General public budget revenue', 'Fiscal', 'CNY 100m', 'YTD amount', 'monthly'],
  BUDGET_SPENDING: ['General public budget expenditure', 'Fiscal', 'CNY 100m', 'YTD amount', 'monthly'],
  BUDGET_REVENUE_YTD: ['General public budget revenue growth', 'Fiscal', '%', 'YTD YoY', 'monthly'],
  BUDGET_SPENDING_YTD: ['General public budget expenditure growth', 'Fiscal', '%', 'YTD YoY', 'monthly'],
  BUDGET_GAP: ['Budget expenditure minus revenue growth', 'Fiscal', 'pp', 'YTD YoY', 'monthly'],
  USD_CNY_PARITY: ['USD/CNY central parity', 'FX', 'CNY per USD', 'Level', 'daily'],
  CFETS_RMB: ['CFETS RMB Index', 'FX', 'index points', 'End of period', 'monthly'],
  FX_RESERVES: ['Foreign exchange reserves', 'FX', 'USD 100m', 'End of period', 'monthly'],
  USD_CNY_CLOSE: ['USD/CNY onshore spot close (16:30)', 'FX', 'CNY per USD', 'Level', 'daily'],
  USD_CNH: ['USD/CNH offshore spot', 'FX', 'CNH per USD', 'Level', 'daily'],
  TSF_STOCK: ['Aggregate financing to the real economy, stock', 'Money and credit', 'CNY 100m', 'End of period', 'monthly'],
  TSF_YOY: ['Aggregate financing stock growth', 'Money and credit', '%', 'YoY', 'monthly'],
  TSF_LOANS: ['RMB loans to the real economy, stock growth', 'Money and credit', '%', 'YoY', 'monthly'],
  TSF_GOV_BONDS: ['Government bonds in aggregate financing, stock growth', 'Money and credit', '%', 'YoY', 'monthly'],
  M1: ['M1', 'Money and credit', '%', 'YoY', 'monthly'],
  M2: ['M2', 'Money and credit', '%', 'YoY', 'monthly'],
  MONEY_GAP: ['M1 minus M2 growth', 'Money and credit', 'pp', 'Derived', 'monthly'],
  CPI: ['Consumer price index', 'Prices', '%', 'YoY', 'monthly'],
  PPI: ['Industrial producer output prices', 'Prices', '%', 'YoY', 'monthly'],
  PRICE_GAP: ['Producer minus consumer inflation', 'Prices', 'pp', 'Derived', 'monthly'],
  REPO_7D: ['PBOC seven-day reverse repo rate', 'Rates and liquidity', '%', 'Effective rate', 'event'],
  DR007: ['DR007 daily weighted average', 'Rates and liquidity', '%', 'Level', 'daily'],
  DR007_GAP: ['DR007 minus PBOC seven-day reverse repo', 'Rates and liquidity', 'bp', 'Derived', 'daily'],
  MLF_AMOUNT: ['MLF operation amount', 'Rates and liquidity', 'CNY 100m', 'Level', 'event'],
  MLF_RATE: ['MLF single tender rate', 'Rates and liquidity', '%', 'Effective rate', 'event'],
  LPR_1Y: ['One-year LPR', 'Rates and liquidity', '%', 'Effective rate', 'monthly'],
  LPR_5Y: ['Five-year and above LPR', 'Rates and liquidity', '%', 'Effective rate', 'monthly'],
  REAL_LPR: ['One-year LPR minus CPI YoY (ex-post proxy)', 'Rates and liquidity', 'pp', 'Derived', 'monthly'],
  CGB_1Y: ['ChinaBond government yield to maturity, 1Y', 'Rates and liquidity', '%', 'Level', 'daily'],
  CGB_10Y: ['ChinaBond government yield to maturity, 10Y', 'Rates and liquidity', '%', 'Level', 'daily'],
  CGB_SLOPE: ['ChinaBond government curve 10Y minus 1Y', 'Rates and liquidity', 'bp', 'Derived', 'daily'],
} as const satisfies Record<string, readonly [string, MacroGroup, MacroUnit, Basis, Cadence]>;

export type MacroId = keyof typeof macroIndicators;

export interface MacroValue {
  indicator: MacroId;
  value: string;
  periodStart: string;
  periodEnd: string;
  locator: string;
  excerpt: string;
  detail?: string;
}

export interface MacroReading extends MacroValue {
  unit: MacroUnit;
  basis: Basis;
  cadence: Cadence;
  availableAt: string;
  sources: Evidence[];
}

export function macroBasis(indicator: MacroId) {
  const [, , unit, basis, cadence] = macroIndicators[indicator];
  return { unit, basis, cadence };
}

export const monthlyRequired = [
  'CPI', 'PPI', 'M1', 'M2', 'TSF_STOCK', 'TSF_YOY',
  'PMI_MANUFACTURING', 'PMI_ACTIVITY', 'RETAIL_YOY', 'INVESTMENT_YTD', 'EXPORTS_YOY', 'IMPORTS_YOY',
  'BUDGET_REVENUE', 'BUDGET_SPENDING', 'BUDGET_REVENUE_YTD', 'BUDGET_SPENDING_YTD',
  'USD_CNY_PARITY', 'CFETS_RMB', 'FX_RESERVES',
] as const satisfies readonly MacroId[];

export interface MacroSnapshot {
  month: string;
  asOf: string;
  readings: MacroReading[];
  missing: MacroId[];
}

export interface MacroView extends Omit<MacroSnapshot, 'readings'> {
  groups: { group: MacroGroup; readings: MacroReading[] }[];
  noteId: number | null;
  approved: boolean;
  method?: import('./domain.ts').Interpretation['method'];
}

export const chinaDate = (instant: Date) => new Date(instant.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
export const endOfMonth = (month: string) =>
  new Date(Date.parse(shiftMonth(month, 1) + '-01T00:00:00Z') - 86_400_000).toISOString().slice(0, 10);
export const publicationTime = (date: string) => Date.parse(date.length === 10 ? date + 'T23:59:59.999+08:00' : date);
export const monthDeadline = (month: string) => endOfMonth(shiftMonth(month, 1));

export function macroValueLabel({ value, unit }: Pick<MacroReading, 'value' | 'unit'>) {
  if (unit === 'pp') return formatSigned(value) + ' pp';
  const [whole, fraction] = value.split('.');
  const formatted = whole.replace(/^-/, '−').replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (fraction ? '.' + fraction : '');
  return formatted + (unit === '%' ? unit : ' ' + unit);
}

export function macroPeriodLabel({ periodStart, periodEnd }: Pick<MacroReading, 'periodStart' | 'periodEnd'>) {
  if (periodStart === periodEnd) return periodEnd;
  const first = periodStart.slice(0, 7);
  const last = periodEnd.slice(0, 7);
  return first === last ? first : first + ' – ' + last;
}

export function contextReadings(series: Series, snapshot: MacroSnapshot) {
  const ids: MacroId[] = series === 'prices'
    ? ['PMI_ORDERS', 'PMI_INPUTS', 'PMI_OUTPUT', 'PMI_MANUFACTURING', 'PMI_ACTIVITY', 'RETAIL_YOY',
      'USD_CNY_PARITY', 'CFETS_RMB', 'FX_RESERVES']
    : ['TSF_YOY', 'TSF_STOCK', 'TSF_LOANS', 'TSF_GOV_BONDS', 'BUDGET_GAP', 'REPO_7D', 'DR007_GAP'];
  return ids.flatMap((id) => snapshot.readings.filter((reading) => reading.indicator === id));
}

export function macroEvidence(readings: MacroReading[]) {
  return [...new Map(readings.flatMap((reading) => reading.sources).map((source) => [source.id, source])).values()];
}

export function contextPayload(readings: MacroReading[]) {
  return readings.map(({ indicator, value, unit, basis, cadence, periodStart, periodEnd, availableAt, sources }) => {
    return { indicator, label: macroIndicators[indicator][0], unit, basis, cadence, value,
      periodStart, periodEnd, availableAt, evidenceIds: sources.map(({ id }) => id) };
  });
}

export function macroSnapshot(month: string, asOf: string, readings: MacroReading[]): MacroSnapshot {
  const last = new Map<MacroId, MacroReading>();
  const available = readings.filter((item) => item.periodEnd <= endOfMonth(month)
    && publicationTime(item.availableAt) <= publicationTime(asOf));
  available.sort((a, b) => a.periodEnd.localeCompare(b.periodEnd)
    || publicationTime(a.availableAt) - publicationTime(b.availableAt));
  for (const item of available) {
    if (item.periodEnd.startsWith(month)) last.set(item.indicator, item);
  }

  function spread(id: MacroId, a: MacroReading | undefined, b: MacroReading | undefined, multiplier = 1) {
    if (!a || !b) return;
    const { periodStart, periodEnd } = id === 'REAL_LPR' ? b : a;
    last.set(id, { indicator: id, ...macroBasis(id), value: new Decimal(a.value).minus(b.value).times(multiplier).toString(),
      periodStart, periodEnd,
      availableAt: publicationTime(a.availableAt) > publicationTime(b.availableAt) ? a.availableAt : b.availableAt,
      locator: a.locator + ' / ' + b.locator, excerpt: a.excerpt + '\n' + b.excerpt, sources: [...a.sources, ...b.sources] });
  }

  const revenue = last.get('BUDGET_REVENUE_YTD');
  const spending = last.get('BUDGET_SPENDING_YTD');
  const cgb10 = last.get('CGB_10Y');
  const cgb1 = last.get('CGB_1Y');
  const dr = last.get('DR007');
  const repo = dr && available.findLast(({ indicator, periodEnd }) => indicator === 'REPO_7D' && periodEnd === dr.periodEnd);
  if (revenue && spending && revenue.periodStart === spending.periodStart && revenue.periodEnd === spending.periodEnd) {
    spread('BUDGET_GAP', spending, revenue);
  }
  if (cgb10?.periodEnd === cgb1?.periodEnd) spread('CGB_SLOPE', cgb10, cgb1, 100);
  spread('DR007_GAP', dr, repo, 100);
  spread('REAL_LPR', last.get('LPR_1Y'), last.get('CPI'));
  spread('PRICE_GAP', last.get('PPI'), last.get('CPI'));
  spread('MONEY_GAP', last.get('M1'), last.get('M2'));
  return { month, asOf, readings: (Object.keys(macroIndicators) as MacroId[]).flatMap((id) => {
    const reading = last.get(id);
    return reading ? [reading] : [];
  }), missing: monthlyRequired.filter((id) => !last.has(id)) };
}
