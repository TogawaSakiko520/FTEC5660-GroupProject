import { load } from 'cheerio';
import { z } from 'zod';
import { chinaDate, publicationTime, type MacroValue } from '../macro.ts';
import { reading, macroPublisher, type MacroKind, type MacroRelease } from './macro-sources.ts';
import { officialUrl } from './sources.ts';

const dayString = z.iso.date();

export type MarketKind = 'parity' | 'lpr' | 'dr007' | 'cgb' | 'spot' | 'offshore';

export function parseMarket(kind: MarketKind, url: string, raw: string): MacroRelease[] {
  const publisher = macroPublisher(kind);
  const release = (title: string, publishedAt: string, values: MacroValue[]): MacroRelease =>
    ({ kind, publisher, url, title, publishedAt, html: raw, values });
  const number = z.string().regex(/^\d+(\.\d+)?$/);
  const daily = (title: string, date: string, time: string, values: MacroValue[]) =>
    release(title, date + 'T' + time + ':00+08:00', values);
  if (kind === 'cgb') {
    const $ = load(raw);
    const days = $('th').map((_, item) => $(item).text().trim()).get();
    const date = days[0]?.match(/^(\d{4}-\d{2}-\d{2})\(%\)$/)?.[1];
    const cells = $('tr').toArray().map((row) => $(row).children('td').map((_, td) => $(td).text().trim()).get())
      .find(([name]) => name === 'ChinaBond Government Bond Yield Curve');
    const one = cells?.[days.indexOf('1Y')];
    const ten = cells?.[days.indexOf('10Y')];
    if (!date || !one || !ten) throw new Error('ChinaBond government yield curve rows are unavailable.');
    return [daily('ChinaBond Government Bond Yield Curve', date, '17:30', [
      reading('CGB_1Y', number.parse(one), date, date, 'Government yield-to-maturity curve, 1Y', date + ' 1Y: ' + one + '%'),
      reading('CGB_10Y', number.parse(ten), date, date, 'Government yield-to-maturity curve, 10Y', date + ' 10Y: ' + ten + '%'),
    ])];
  }

  const data: unknown = JSON.parse(raw);
  if (kind === 'parity') {
    const { data: meta, records } = z.object({ data: z.object({
      searchlist: z.array(z.string()), pageTotal: z.number(),
    }), records: z.array(z.object({ date: dayString, values: z.array(z.string()) })) }).parse(data);
    const index = meta.searchlist.indexOf('USD/CNY');
    if (meta.pageTotal > 1 || index < 0 || !records.length) throw new Error('The USD/CNY parity window is incomplete.');
    const last = records.toSorted((a, b) => b.date.localeCompare(a.date))[0];
    return [daily('USD/CNY central parity', last.date, '09:15', [
      reading('USD_CNY_PARITY', number.parse(last.values[index]), last.date, last.date,
        'USD/CNY fixing on the last available trading day', last.date + ' USD/CNY central parity: ' + last.values[index]),
    ])];
  }
  if (kind === 'lpr') {
    const { records } = z.object({ records: z.array(z.object({ showDateCN: dayString, '1Y': number, '5Y': number })).min(1) }).parse(data);
    return records.map((item) => daily('Loan Prime Rate', item.showDateCN, '09:00',
      (['1Y', '5Y'] as const).map((term) => reading(term === '1Y' ? 'LPR_1Y' : 'LPR_5Y', item[term],
        item.showDateCN, item.showDateCN, 'Loan Prime Rate release, ' + term, item.showDateCN + ' ' + term + ' LPR: ' + item[term] + '%'))));
  }
  if (kind === 'spot') {
    const { data: item } = z.object({ data: z.object({ lastDate: dayString, closeSpotPrice: number }) }).parse(data);
    return [daily('USD/CNY onshore spot close', item.lastDate, '16:30', [
      reading('USD_CNY_CLOSE', item.closeSpotPrice, item.lastDate, item.lastDate,
        'Onshore spot close, 16:30 China time', item.lastDate + ' USD/CNY close: ' + item.closeSpotPrice),
    ])];
  }
  if (kind === 'dr007') {
    const { data: meta, records } = z.object({
      data: z.object({ showDateCN: z.string().regex(/^\d{4}-\d\d-\d\d \d\d:\d\d$/) }),
      records: z.array(z.object({ productCode: z.string(), weightedRate: z.string() })),
    }).parse(data);
    const [date, time] = meta.showDateCN.split(' ');
    if (time < '17:00') return [];
    const item = records.find(({ productCode }) => productCode === 'DR007');
    if (!item) throw new Error('The DR007 weighted average is unavailable.');
    return [daily('DR007 weighted repo rate', date, time, [
      reading('DR007', number.parse(item.weightedRate), date, date, 'DR007 full-day weighted average',
        meta.showDateCN + ' DR007 weighted rate: ' + item.weightedRate + '%'),
    ])];
  }

  const records = z.array(z.object({
    observedAt: z.iso.datetime({ offset: true }), publishedAt: z.iso.datetime({ offset: true }), value: number,
    sourceUrl: z.string(), excerpt: z.string().min(1),
  })).parse(data);
  return records.map((item) => {
    if (!officialUrl(item.sourceUrl, 'TMA') || publicationTime(item.publishedAt) < publicationTime(item.observedAt)) {
      throw new Error('An offshore quote requires a TMA source and a valid publication time.');
    }
    const date = chinaDate(new Date(item.observedAt));
    return { ...release('USD/CNH offshore benchmark', item.publishedAt, [
      reading('USD_CNH', item.value, date, date, 'Offshore USD/CNH benchmark', item.excerpt, item.observedAt),
    ]), url: item.sourceUrl };
  });
}
