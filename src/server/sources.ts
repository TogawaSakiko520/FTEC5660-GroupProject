import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { load } from 'cheerio';
import Decimal from 'decimal.js';
import {
  definitionFor, type Candidate, type DocumentKind, type Indicator,
  type Observation, type Publisher, type SourceDocument,
} from '../domain.ts';

export const sourceLists = {
  NBS: 'https://www.stats.gov.cn/sj/zxfb/',
  PBOC: 'https://www.pbc.gov.cn/diaochatongjisi/116219/116225/index.html',
  MOF: 'https://gks.mof.gov.cn/tongjishuju/',
  SAFE: 'https://www.safe.gov.cn/safe/whcb/index.html',
  CFETS: 'https://www.chinamoney.com.cn/english/bmkidxrud/',
  CHINABOND: 'https://yield.chinabond.com.cn/cbweb-pbc-web/pbc/more',
  TMA: 'https://www.tma.org.hk/',
} as const;

const priceInterpretations = 'https://www.stats.gov.cn/sj/sjjd/';
const monthPattern = /(\d{4})\s*年\s*(1[0-2]|[1-9])\s*月/;
const ratePattern = '(上涨|上升|增长|下降|下跌|减少|持平)\\s*([+−-]?\\d+(?:\\.\\d+)?)?\\s*(%)?';
const publisherFor = (kind: DocumentKind): Publisher => kind === 'money' ? 'PBOC' : 'NBS';
const clean = (value: string) => value.replace(/\s+/g, ' ').trim();
const matchText = (value: string) => clean(value).normalize('NFKC');
const formatMonth = (year: string, month: string) => year + '-' + month.padStart(2, '0');

export function publishedAt(raw: string) {
  const match = raw.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (!match) throw new Error('The official publication date could not be read.');
  const [, year, month, day, hour, minute, second] = match;
  const date = [year, month.padStart(2, '0'), day.padStart(2, '0')].join('-');
  return hour ? date + 'T' + hour + ':' + minute + ':' + (second ?? '00') + '+08:00' : date;
}

function classify(title: string, publisher: Publisher): DocumentKind | null {
  const text = matchText(title);
  if (publisher === 'PBOC') return /^\d{4}年.*金融统计数据报告$/.test(text) ? 'money' : null;
  if (/解读.*CPI.*PPI/.test(text) && monthPattern.test(text)) return 'price-context';
  if (/^\d{4}年\d{1,2}月份?居民消费价格/.test(text)) return 'cpi';
  if (/^\d{4}年\d{1,2}月份?工业生产者出厂价格/.test(text)) return 'ppi';
  return null;
}

export function officialUrl(href: string, publisher: Publisher, base: string = sourceLists[publisher], keepQuery = false) {
  try {
    const url = new URL(href, base);
    const hosts = publisher === 'MOF' ? ['www.mof.gov.cn', 'gks.mof.gov.cn']
      : [new URL(sourceLists[publisher]).hostname];
    if (!hosts.includes(url.hostname) || !['https:', 'http:'].includes(url.protocol)
      || url.port || url.username || url.password) return null;
    url.protocol = 'https:';
    url.hash = '';
    if (!keepQuery) url.search = '';
    return url.href;
  } catch {
    return null;
  }
}

export function discoverArticles(html: string, base: string, publisher: Publisher): Candidate[] {
  const $ = load(html);
  const articles = new Map<string, Candidate>();
  $('a[href]').each((_, element) => {
    const link = $(element);
    const title = link.attr('title') ?? link.text();
    const kind = classify(title, publisher);
    const url = officialUrl(link.attr('href') ?? '', publisher, base);
    const period = matchText(title).match(monthPattern);
    if (kind && url) articles.set(url, { kind, url, ...(period ? { referenceMonth: formatMonth(period[1], period[2]) } : {}) });
  });
  return [...articles.values()];
}

function rateValue(match: RegExpMatchArray, indicator: Indicator) {
  const [, direction, number, unit] = match;
  if (direction === '持平') return '0';
  if (!number || unit !== '%') throw new Error('Missing percentage for ' + indicator + '.');
  const value = new Decimal(number.replace('−', '-')).abs();
  return (['下降', '下跌', '减少'].includes(direction) ? value.neg() : value).toString();
}

function observation(indicator: Indicator, month: string, value: string, locator: string, excerpt: string): Observation {
  return { indicator, month, value, unit: 'percent', frequency: 'year_over_year',
    definition: definitionFor(indicator, month), locator, excerpt };
}

export function extractDocument(candidate: Candidate, html: string, fetchedAt = new Date().toISOString()): SourceDocument {
  const $ = load(html);
  const publisher = publisherFor(candidate.kind);
  const title = clean($('meta[name="ArticleTitle"]').attr('content') ?? $('title').text());
  if (classify(title, publisher) !== candidate.kind) throw new Error('The official headline does not match the release type.');
  const root = $(publisher === 'PBOC' ? '#zoom' : '.trs_editor_view').first();
  const paragraphs = root.find('p').toArray().map((node) => clean($(node).text())).filter(Boolean);
  if (paragraphs.length === 0) throw new Error('The official article body could not be read.');
  const headingMonth = matchText(title).match(monthPattern);
  const date = articleDate($, candidate.dateHint);
  const base = { ...candidate, publisher, title, publishedAt: date, fetchedAt, html };

  if (candidate.kind === 'money') {
    const paragraph = paragraphs.find((text) => /\(M1\)/.test(matchText(text)) && /\(M2\)/.test(matchText(text))
      && /(?:\d{4}年)?(?:1[0-2]|[1-9])月末/.test(matchText(text)));
    if (!paragraph) throw new Error('M1 and M2 were not found in the same month-end paragraph.');
    const text = matchText(paragraph);
    const period = text.match(/(?:(\d{4})年)?(1[0-2]|[1-9])月末/);
    const year = period?.[1] ?? matchText(title).match(/^(\d{4})年/)?.[1];
    if (!period || !year) throw new Error('The money supply reference month could not be read.');
    const month = formatMonth(year, period[2]);
    if (headingMonth && month !== formatMonth(headingMonth[1], headingMonth[2])) {
      throw new Error('The money supply headline and body give different reference months.');
    }
    const locator = 'Money supply section, month-end aggregate paragraph';
    const observations = (['M1', 'M2'] as const).map((indicator) => {
      const match = text.match(new RegExp('\\(' + indicator + '\\)[^。；]*?同比\\s*' + ratePattern));
      if (!match) throw new Error('The year-over-year reading for ' + indicator + ' could not be read.');
      const original = paragraph.match(new RegExp('[^。；]*[（(]' + indicator + '[）)][^。；]*。?'))?.[0] ?? paragraph;
      return observation(indicator, month, rateValue(match, indicator), locator, original);
    });
    const background = paragraphs.find((line) => /当期数据为初步数/.test(line));
    const explanation = paragraphs.find((line) => /(?:M1|狭义货币|M2|广义货币).*(主要原因|主要是|主要受|影响|带动|推动)/.test(line));
    return { ...base, month, observations,
      ...(explanation ? { commentary: [{ id: 'MONEY_CONTEXT', locator: 'Money supply commentary', excerpt: explanation }] } : {}),
      background: background ? { locator: 'Report footnote on data status', excerpt: background } : undefined };
  }

  if (!headingMonth) throw new Error('The price reference month could not be read.');
  const month = formatMonth(headingMonth[1], headingMonth[2]);
  if (candidate.kind === 'price-context') {
    const commentary = (['CPI', 'PPI'] as const).flatMap((indicator) => {
      const excerpt = paragraphs.find((line) => new RegExp('从同比看.*?全国' + indicator).test(line));
      return excerpt ? [{ id: indicator + '_CONTEXT', locator: indicator + ' year-over-year commentary', excerpt }] : [];
    });
    if (!commentary.length) throw new Error('A year-over-year official explanation could not be read.');
    return { ...base, month, observations: [], commentary };
  }

  const indicator = candidate.kind === 'cpi' ? 'CPI' : 'PPI';
  const subject = indicator === 'CPI' ? '全国居民消费价格' : '全国工业生产者出厂价格';
  const phrase = new RegExp(subject + '\\s*同比\\s*' + ratePattern);
  const sources = paragraphs.flatMap((paragraph) => {
    const text = matchText(paragraph);
    const match = text.match(phrase);
    const period = text.match(monthPattern);
    return match && period && formatMonth(period[1], period[2]) === month ? [{ paragraph, match }] : [];
  });
  const values = new Set(sources.map(({ match }) => rateValue(match, indicator)));
  if (values.size !== 1) throw new Error('Missing or conflicting national headline readings for ' + indicator + '.');
  const source = sources[0];
  const excerpt = source.paragraph.split('。')[0] + '。';
  return { ...base, month, observations: [
    observation(indicator, month, rateValue(source.match, indicator), 'Opening paragraph, national year-over-year reading', excerpt),
  ] };
}

function articleDate($: ReturnType<typeof load>, hint?: string) {
  const values = [
    clean($('#shijian').text()), $('meta[name="PubDate"]').attr('content'),
    clean($('.xilan_titf').text()), $('meta[name="publishdate"]').attr('content'),
    clean($('.time, .date').first().text()), hint,
  ];
  return publishedAt(values.find((value) => value && /\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(value)) ?? '');
}

export function extractSupportingArticle(publisher: Publisher, html: string) {
  const $ = load(html);
  const title = clean($('meta[name="ArticleTitle"]').attr('content') ?? $('h1').first().text() ?? '');
  const root = $('#zoom, .trs_editor_view, .article, .article-content').first();
  const paragraphs = root.find('p').toArray().map((node) => clean($(node).text())).filter(Boolean);
  if (!title || !paragraphs.length) throw new Error('The official supporting article could not be read.');
  return { title, publishedAt: articleDate($), paragraphs };
}

const requestQueues = new Map<Publisher, { active: number; waiting: (() => void)[] }>();
export const publisherRequestLimit = 4;

export async function withPublisherRequest<T>(publisher: Publisher, request: () => Promise<T>) {
  const queue = requestQueues.get(publisher) ?? { active: 0, waiting: [] };
  requestQueues.set(publisher, queue);
  if (queue.active >= publisherRequestLimit) await new Promise<void>((resolve) => queue.waiting.push(resolve));
  else queue.active++;
  try { return await request(); }
  finally {
    const next = queue.waiting.shift();
    if (next) next();
    else if (--queue.active === 0) requestQueues.delete(publisher);
  }
}

export class OfficialFetchError extends Error {
  constructor(message: string, readonly temporary: boolean) { super(message); }
}

export function fetchOfficial(url: string, publisher: Publisher, timeout = 12_000, keepQuery = false,
  method: 'GET' | 'POST' = 'GET') {
  return withPublisherRequest(publisher, async () => {
    try { return await readOfficial(url, publisher, timeout, keepQuery, method); }
    catch (error) {
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        throw new OfficialFetchError('The official request timed out.', true);
      }
      if (error instanceof TypeError && error.message === 'fetch failed') {
        const code = (error.cause as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT') {
          throw new OfficialFetchError('Connecting to the official site timed out.', true);
        }
        if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
          throw new OfficialFetchError('The official hostname could not be resolved.', true);
        }
        throw new OfficialFetchError('The official request could not connect.', true);
      }
      throw error;
    }
  });
}

export class OfficialCheck {
  private requests = new Map<string, { first: Promise<string>; retry?: Promise<string> }>();

  constructor(private fetch: typeof fetchOfficial = fetchOfficial) {}

  read = (url: string, publisher: Publisher, timeout = 12_000, keepQuery = false,
    method: 'GET' | 'POST' = 'GET', retry = true): Promise<string> => {
    const key = [publisher, method, officialUrl(url, publisher, undefined, keepQuery) ?? url].join(' ');
    let request = this.requests.get(key);
    if (!request) {
      request = { first: this.fetch(url, publisher, timeout, keepQuery, method) };
      this.requests.set(key, request);
    }
    const entry = request;
    return entry.retry ?? entry.first.catch((error) => {
      if (!retry || !(error instanceof OfficialFetchError) || !error.temporary) throw error;
      entry.retry ??= this.fetch(url, publisher, Math.max(timeout, 15_000), keepQuery, method);
      return entry.retry;
    });
  };
}

async function readOfficial(url: string, publisher: Publisher, timeout: number, keepQuery: boolean, method: 'GET' | 'POST') {
  let next = officialUrl(url, publisher, undefined, keepQuery);
  const signal = AbortSignal.timeout(timeout);
  for (let attempt = 0; next && attempt < 4; attempt += 1) {
    const response = await fetch(next, {
      signal, redirect: 'manual', method,
      headers: { accept: 'text/html,application/xhtml+xml,application/json', 'user-agent': 'ChinaMacroFlashNotes/1.0' },
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      next = location ? officialUrl(location, publisher, next, keepQuery) : null;
      continue;
    }
    if (!response.ok) throw new OfficialFetchError('HTTP ' + response.status, response.status === 408 || response.status >= 500);
    const bytes = await response.arrayBuffer();
    const encoding = /charset\s*=\s*['"]?([\w-]+)/i.exec(response.headers.get('content-type') ?? '')?.[1] ?? 'utf-8';
    return new TextDecoder(encoding).decode(bytes);
  }
  throw new Error('The source redirected outside its official site or redirected too many times.');
}

export interface Discovery {
  candidates: Candidate[];
  errors: string[];
  listsChecked: number;
}

export interface OfficialListLink { url: string; label: string; date?: string }

function listTarget(element: ReturnType<ReturnType<typeof load>>) {
  return element.attr('tagname') ?? element.attr('onclick')?.match(/['"]([^'"]+\.html?)['"]/i)?.[1] ?? element.attr('href');
}

function pageLink($: ReturnType<typeof load>, base: string, publisher: Publisher) {
  for (const node of $('a').toArray()) {
    const link = $(node);
    if (!/^(下一页|下页|next\s*>*)$/i.test(clean(link.text()))) continue;
    const target = listTarget(link);
    const url = target && officialUrl(target, publisher, base, true);
    if (url && url !== base && target !== '#') return url;
  }
  const numbered = $.html().match(/(?:^|[^\w])createPageHTML\(\s*(\d+)\s*,\s*(\d+)\s*,\s*['"]([\w-]+)['"]\s*,\s*['"](html?)['"]/m);
  if (numbered && Number(numbered[2]) + 1 < Number(numbered[1])) {
    return officialUrl(numbered[3] + '_' + (Number(numbered[2]) + 1) + '.' + numbered[4], publisher, base, true);
  }
}

function officialListLinks($: ReturnType<typeof load>, base: string, publisher: Publisher): OfficialListLink[] {
  return $('a').toArray().flatMap((node) => {
    const link = $(node);
    const target = listTarget(link);
    const url = target && officialUrl(target, publisher, base, true);
    const label = clean(link.attr('title') ?? link.text());
    if (!url || url === base || !label) return [];
    const surrounding = link.closest('li, tr, p, .san-article-list, .list-item').first().text();
    const pathDate = new URL(url).pathname.match(/(?:\/t|\/)(20\d{2})(\d{2})(\d{2})\d{0,12}[_\/.]/);
    const date = surrounding.match(/\b20\d{2}-\d{2}-\d{2}\b/)?.[0]
      ?? (pathDate ? pathDate.slice(1, 4).join('-') : undefined);
    return [{ url, label, date }];
  });
}

export async function scanOfficialIndex(publisher: Publisher, start: string, from: string, read: typeof fetchOfficial,
  select: (link: OfficialListLink) => boolean) {
  const entries = new Map<string, OfficialListLink>();
  const visited = new Set<string>();
  let listsChecked = 0;
  let url: string | null | undefined = start;
  while (url && !visited.has(url) && visited.size < 80) {
    visited.add(url);
    let $: ReturnType<typeof load>;
    try { $ = load(await read(url, publisher, undefined, true)); }
    catch (error) {
      return { links: [...entries.values()], listsChecked,
        error: url + ' — ' + (error instanceof Error ? error.message : 'List request failed.') };
    }
    listsChecked++;
    const items = [...new Map(officialListLinks($, url, publisher).map((item) => [item.url, item])).values()];
    for (const item of items) if ((!item.date || item.date >= from) && select(item)) entries.set(item.url, item);
    const dated = items.filter(({ date, url: target }) => date && (publisher !== 'NBS'
      || /\/sj\/(?:zxfb|zxfbhjd|sjjd)\/20\d{4}\/t20\d{6}_\d+\.html$/.test(new URL(target).pathname)));
    if (dated.length && dated.filter(({ date }) => date! < from).length > dated.length / 2) {
      return { links: [...entries.values()], listsChecked };
    }
    url = pageLink($, url, publisher);
  }
  return { links: [...entries.values()], listsChecked,
    ...(url ? { error: 'Historical list coverage is incomplete at ' + url + '.' } : {}) };
}

export async function discoverSource(publisher: Publisher, read: typeof fetchOfficial, months: readonly string[]): Promise<Discovery> {
  const first = months[0] + '-01';
  const lists = publisher === 'NBS' ? [sourceLists.NBS, priceInterpretations] : [sourceLists[publisher]];
  const results = await Promise.all(lists.map((list) => scanOfficialIndex(publisher, list, first, read, ({ label }) => {
    const period = matchText(label).match(monthPattern);
    return Boolean(classify(label, publisher)) && (!period || months.includes(formatMonth(period[1], period[2])));
  })));
  const candidates = results.flatMap(({ links }) => links.map(({ label, url, date }) => {
    const period = matchText(label).match(monthPattern);
    return { kind: classify(label, publisher)!, url, dateHint: date,
      ...(period ? { referenceMonth: formatMonth(period[1], period[2]) } : {}) };
  }));
  return { candidates, errors: results.flatMap(({ error }) => error ?? []),
    listsChecked: results.reduce((count, result) => count + result.listsChecked, 0) };
}

export interface ReplayArticle extends Candidate {
  file: string;
  month: string;
}

export async function replayArticles(): Promise<ReplayArticle[]> {
  return JSON.parse(await readFile('data/replay/manifest.json', 'utf8'));
}

export async function parseReplayArticle(entry: ReplayArticle) {
  return extractDocument(entry, gunzipSync(await readFile('data/replay/' + entry.file)).toString('utf8'));
}

export async function loadReplay(through: string, step: 'cpi-only' | 'complete') {
  const rows = (await replayArticles()).filter((row) => row.month < through
    || (row.month === through && (step === 'complete' || row.kind === 'cpi')));
  return Promise.all(rows.map(parseReplayArticle));
}
