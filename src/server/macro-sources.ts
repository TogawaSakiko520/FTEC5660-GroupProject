import { load } from 'cheerio';
import Decimal from 'decimal.js';
import { type Evidence, type Publisher } from '../domain.ts';
import { endOfMonth, type MacroId, type MacroValue } from '../macro.ts';
import { publishedAt } from './sources.ts';

export type MacroKind = 'pmi' | 'retail' | 'activity' | 'fiscal' | 'reserves' | 'reserves-context' | 'cfets-index' | 'tsf'
  | 'parity' | 'lpr' | 'omo' | 'mlf' | 'dr007' | 'cgb' | 'spot';
export interface MacroRelease {
  kind: MacroKind;
  publisher: Publisher;
  url: string;
  title: string;
  publishedAt: string;
  html: string;
  values: MacroValue[];
  context?: Evidence & { month: string };
}

const clean = (value: string) => value.replace(/\s+/g, ' ').trim();
const compact = (value: string) => value.normalize('NFKC').replace(/\s+/g, '');
const number = '[+\\-−]?\\d[\\d,]*(?:\\.\\d+)?';
const yoy = '(?:同比)?(?:(增长|上涨|上升|下降|减少|下跌)(' + number + ')%|持平)';
const monthToken = '(1[0-2]|0?[1-9])';
const zhMonths = new RegExp('(?:^|[^\\d])' + monthToken + '月份?');
const zhDate = new RegExp('(\\d{4})年' + monthToken + '月(\\d{1,2})日');
const englishMonths = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September',
  'October', 'November', 'December'];

function decimal(text: string, direction?: string) {
  const result = new Decimal(text.replaceAll(',', '').replace('−', '-'));
  if (!result.isFinite()) throw new Error('A reported value is not finite.');
  return direction && /下降|减少|下跌/.test(direction) ? result.abs().neg().toString() : result.toString();
}

const growth = (match: RegExpMatchArray, start: number) => decimal(match[start + 1] ?? '0', match[start]);

export function reading(indicator: MacroId, value: string, periodStart: string, periodEnd: string,
  locator: string, excerpt: string, detail?: string): MacroValue {
  return { indicator, value: decimal(value), periodStart, periodEnd, locator, excerpt, ...(detail ? { detail } : {}) };
}

const publisherFor: Record<MacroKind, Publisher> = {
  pmi: 'NBS', retail: 'NBS', activity: 'NBS', fiscal: 'MOF', reserves: 'SAFE', 'reserves-context': 'SAFE', 'cfets-index': 'CFETS', tsf: 'PBOC',
  parity: 'CFETS', lpr: 'CFETS', omo: 'PBOC', mlf: 'PBOC', dr007: 'CFETS', cgb: 'CHINABOND', spot: 'CFETS',
};

export function macroPublisher(kind: MacroKind) { return publisherFor[kind]; }

export function macroReferenceMonth(title: string, date?: string) {
  const text = compact(title);
  const match = zhMonths.exec(text);
  const months = /1[-–—至]2月|前两个月/.test(text) ? 2 : /前三季度/.test(text) ? 9 : /上半年/.test(text) ? 6
    : /一季度/.test(text) ? 3 : /^(?:(?:20\d{2}年)?全年|20\d{2}年(?:国民经济|财政收支))/.test(text) ? 12 : Number(match?.[1]);
  if (!months) return;
  const dateYear = Number(date?.slice(0, 4));
  const year = text.match(/20\d{2}(?=年)/)?.[0] ?? (dateYear
    ? String(dateYear - Number(months > Number(date?.slice(5, 7)))) : undefined);
  return year && (year + '-' + String(months).padStart(2, '0'));
}

export function parseMacroArticle(kind: MacroKind, url: string, html: string, dateHint?: string): MacroRelease {
  const $ = load(html);
  const heading = clean($('meta[name="ArticleTitle"]').attr('content') ?? $('title').text());
  const dated = clean($('#news-time, #shijian').first().text()) || $('meta[name="PubDate"]').attr('content');
  const bodyDate = kind === 'reserves-context' ? $('body').text().match(/发布日期[：:\s]*(\d{4}-\d\d-\d\d)/)?.[1] : undefined;
  const rawDate = dated || bodyDate || dateHint;
  const title = heading || 'Official reserve assets';
  if (!rawDate) throw new Error('The publication date is missing from ' + title + '.');
  const release = { kind, publisher: publisherFor[kind], url, title, publishedAt: publishedAt(rawDate), html };
  const root = $('.trs_editor_view, #zoom, .article-a-content, #zoomContent').first();
  const paragraphs = (root.length ? root.find('p') : $('p')).toArray().map((node) => clean($(node).text()));
  const combined = /1[-–—至]2月|前两个月/.test(title);
  const month = macroReferenceMonth(title, release.publishedAt) ?? '';
  const monthNumber = Number(month.slice(5));
  const reportYear = month.slice(0, 4);
  const values: MacroValue[] = [];
  let context: MacroRelease['context'];
  const append = (id: MacroId, value: string, locator: string, excerpt: string, cumulative = false, detail?: string) => {
    values.push(reading(id, value, cumulative ? reportYear + '-01-01' : month + '-01', endOfMonth(month), locator, excerpt, detail));
  };
  const sentence = (pattern: RegExp) => {
    const match = paragraphs.flatMap((line) => line.split(/(?<=。)/u)).find((line) => pattern.test(compact(line)));
    return match ? { excerpt: match.trim(), parts: compact(match).match(pattern)! } : null;
  };

  if (kind === 'pmi' && monthNumber) {
    const series: [MacroId, RegExp][] = [
      ['PMI_MANUFACTURING', /制造业采购经理指数\(PMI\)为([\d.]+)%/],
      ['PMI_ACTIVITY', /非制造业商务活动指数为([\d.]+)%/],
      ['PMI_ORDERS', /^新订单指数为([\d.]+)%.*制造业/],
    ];
    for (const [id, pattern] of series) {
      const match = sentence(pattern);
      if (match) append(id, match.parts[1], 'Seasonally adjusted PMI release', match.excerpt);
    }
    const reference = month.replace('-', '年').replace(/年0/, '年') + '月';
    for (const table of $('table').toArray()) {
      const content = compact($(table).text());
      if (!/新出口订单进口采购量主要原材料购进价格出厂价格/.test(content)) continue;
      const row = $(table).find('tr').toArray().map((item) => $(item).children('td').map((_, td) => clean($(td).text())).get())
        .find((cells) => compact(cells[0] ?? '') === reference && cells.length >= 6);
      if (row) {
        const excerpt = reference + ', 主要原材料购进价格 ' + row[4] + '%, 出厂价格 ' + row[5] + '%';
        for (const [id, column] of [['PMI_INPUTS', 4], ['PMI_OUTPUT', 5]] as const) {
          if (/^\d+(?:\.\d+)?$/.test(row[column])) append(id, row[column], 'Table 2, manufacturing subindices', excerpt);
        }
        break;
      }
    }
  } else if (kind === 'retail' && monthNumber) {
    const match = sentence(new RegExp('(?:^|。)' + (combined ? '1[-–—至]2' : monthNumber)
      + '月份?[,，]社会消费品零售总额' + number + '亿元[,，]' + yoy));
    if (match) append('RETAIL_YOY', growth(match.parts, 1), 'National retail sales, year over year', match.excerpt, combined);
  } else if (kind === 'activity' && monthNumber) {
    const investment = sentence(new RegExp('全国固定资产投资\\(不含农户\\)' + number + '亿元[,，]' + yoy));
    if (investment) append('INVESTMENT_YTD', growth(investment.parts, 1), 'Fixed asset investment', investment.excerpt, true);
    const tradePeriod = combined ? '(?:1[-–—至]2月份?|前两个月)' : String(monthNumber) + '月份?';
    const tradePattern = new RegExp('(?:^|。)' + tradePeriod + '[,，](?:货物)?进出口总额');
    const trade = paragraphs.flatMap((line) => {
      const sentences = line.split(/(?<=。)/u);
      const start = sentences.findIndex((part) => tradePattern.test(compact(part)));
      return start < 0 ? [] : [sentences.slice(start, start + 3).join('').trim()];
    })[0];
    if (trade) {
      for (const [id, subject] of [['EXPORTS_YOY', '出口'], ['IMPORTS_YOY', '进口']] as const) {
        const match = new RegExp('(?:^|[,，。;；]|其中)' + subject + number + '亿元[,，]' + yoy).exec(compact(trade));
        if (match) append(id, growth(match, 1), 'Goods trade in renminbi', trade, combined);
      }
    }
  } else if (kind === 'fiscal' && monthNumber) {
    for (const [label, amount, rate] of [
      ['收入', 'BUDGET_REVENUE', 'BUDGET_REVENUE_YTD'], ['支出', 'BUDGET_SPENDING', 'BUDGET_SPENDING_YTD'],
    ] as const) {
      const match = sentence(new RegExp('全国一般公共预算' + label + '(' + number + ')亿元[,，]' + yoy));
      if (!match) continue;
      append(amount, match.parts[1], 'National general public budget', match.excerpt, true);
      const composition = label === '支出'
        ? paragraphs.filter((line) => /^\d+[.．]\s*(?:教育|社会保障和就业|卫生健康|交通运输|债务付息)支出/.test(line))
        : [];
      append(rate, growth(match.parts, 2), 'National general public budget',
        [match.excerpt, ...composition].join('\n'), true);
    }
  } else if (kind === 'reserves') {
    const rows = $('tr').toArray().map((row) => $(row).children('td, th').map((_, cell) => clean($(cell).text())).get());
    const headings = rows.find((row) => row.some((cell) => /^\d{4}\.\d{2}$/.test(cell)))
      ?.filter((cell) => /^\d{4}\.\d{2}$/.test(cell)) ?? [];
    const cells = rows.find((row) => row[0]?.includes('Foreign currency reserves'))?.slice(1) ?? [];
    for (const [index, heading] of headings.entries()) {
      const value = compact(cells[index * 2] ?? '');
      const period = heading.replace('.', '-');
      if (/^\d[\d,]*(?:\.\d+)?$/.test(value)) values.push(reading('FX_RESERVES', value,
        period + '-01', endOfMonth(period), 'Official reserve assets, USD column', heading + ' Foreign currency reserves: ' + value + ' 亿美元'));
    }
  } else if (kind === 'reserves-context') {
    const amount = sentence(new RegExp('外汇储备规模为(' + number + ')亿美元'));
    if (monthNumber && amount) append('FX_RESERVES', amount.parts[1], 'Official month-end reserve announcement', amount.excerpt);
    const explanation = paragraphs.find((line) => /汇率折算/.test(line) && /资产价格/.test(line));
    if (monthNumber && explanation) context = { id: 'FX_RESERVES_CONTEXT', month, publisher: release.publisher, url, title,
      publishedAt: release.publishedAt, kind: 'commentary', excerpt: explanation, locator: 'SAFE explanation of the monthly reserve change' };
  } else if (kind === 'cfets-index') {
    const match = sentence(/CFETSRMBIndexon(\d{1,2})([A-Za-z]+)(\d{4})closedat([\d.]+)/i);
    if (match) {
      const index = englishMonths.findIndex((entry) => entry.toLowerCase() === match.parts[2].toLowerCase());
      if (index >= 0) {
        const day = match.parts[3] + '-' + String(index + 1).padStart(2, '0') + '-' + match.parts[1].padStart(2, '0');
        values.push(reading('CFETS_RMB', match.parts[4], day, day, 'Monthly CFETS basket close', match.excerpt));
      }
    }
  } else if (kind === 'tsf') {
    const match = sentence(new RegExp('(\\d{4})年' + monthToken + '月末社会融资规模存量为(' + number + ')万亿元[,，]' + yoy));
    if (match) {
      const period = match.parts[1] + '-' + match.parts[2].padStart(2, '0');
      const paragraph = paragraphs.find((line) => compact(line).includes(compact(match.excerpt))) ?? match.excerpt;
      const addTsf = (id: MacroId, value: string, excerpt = match.excerpt) => values.push(reading(id, value, period + '-01', endOfMonth(period),
        'Aggregate financing stock and composition', excerpt));
      addTsf('TSF_STOCK', new Decimal(match.parts[3].replaceAll(',', '')).times(10_000).toString());
      addTsf('TSF_YOY', growth(match.parts, 4));
      for (const [id, subject] of [['TSF_LOANS', '对实体经济发放的人民币贷款余额'], ['TSF_GOV_BONDS', '政府债券余额']] as const) {
        const parts = paragraph.split(/[；;]/).find((part) => part.includes(subject));
        const component = parts && new RegExp(subject + '(?:为)?' + number + '万亿元[,，]' + yoy).exec(compact(parts));
        if (component && parts) addTsf(id, growth(component, 1), parts.trim());
      }
    }
  } else if (kind === 'omo') {
    const day = release.publishedAt.slice(0, 10);
    for (const row of $('tr').toArray()) {
      const cells = $(row).children('td').map((_, td) => compact($(td).text())).get();
      const table = $(row).closest('table').text();
      if (/^7天(?:期)?$/.test(cells[0] ?? '') && /^[\d.]+%$/.test(cells[1] ?? '') && /操作利率/.test(table)
        && /逆回购/.test($('body').text())) {
        values.push(reading('REPO_7D', cells[1].slice(0, -1), day, day, 'Seven-day reverse repo table', cells.join(' ')));
        break;
      }
    }
  } else if (kind === 'mlf') {
    const operation = paragraphs.find((line) => /中期借贷便利|MLF/.test(line) && /亿元/.test(line));
    if (operation) {
      const text = compact(operation);
      const date = zhDate.exec(text);
      const amount = new RegExp('(' + number + ')亿元(?:的)?(?:中期借贷便利|MLF)', 'i').exec(text);
      const tenor = /期限为?(\d+)(年|个月|月|天)/.exec(text);
      if (date && amount && tenor) {
        const effective = date[1] + '-' + date[2].padStart(2, '0') + '-' + date[3].padStart(2, '0');
        const labels: Record<string, string> = { 年: 'year', 个月: 'month', 月: 'month', 天: 'day' };
        const detail = tenor[1] + ' ' + labels[tenor[2]] + (Number(tenor[1]) === 1 ? '' : 's');
        values.push(reading('MLF_AMOUNT', amount[1], effective, effective, 'MLF operation announcement', operation, detail));
        const rate = /中标利率为?([\d.]+)%/.exec(text);
        if (rate && !/多重价位/.test(text)) values.push(reading('MLF_RATE', rate[1], effective, effective, 'MLF single tender rate', operation));
      }
    }
  } else {
    throw new Error('No article parser for ' + kind + '.');
  }
  if (!values.length && !context && kind !== 'omo' && kind !== 'tsf') throw new Error('No supported reading was found in ' + title + '.');
  // The annual SAFE table carries the publication date of its latest filled column.
  return { ...release, values: kind === 'reserves' ? values.slice(-1) : values, ...(context ? { context } : {}) };
}
