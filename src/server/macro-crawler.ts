import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { load } from 'cheerio';
import { shiftMonth, type CheckResult, type Publisher } from '../domain.ts';
import { chinaDate, endOfMonth, publicationTime } from '../macro.ts';
import { parseMarket, type MarketKind } from './macro-market.ts';
import { macroReferenceMonth, parseMacroArticle, type MacroKind, type MacroRelease } from './macro-sources.ts';
import { fetchOfficial, officialUrl, scanOfficialIndex, sourceLists, type OfficialCheck, type OfficialListLink } from './sources.ts';

const cfets = 'https://www.chinamoney.com.cn';
const omo = 'https://www.pbc.gov.cn/zhengcehuobisi/125207/125213/125431/125475/index.html';
const mlf = 'https://www.pbc.gov.cn/zhengcehuobisi/125207/125213/125437/125446/index.html';
const yieldPage = 'https://yield.chinabond.com.cn/cbweb-cbrc-web/cbrc/showCbrc?locale=en_US';

interface ArticleLink { url: string; label: string; date?: string }
function links(html: string, base: string, publisher: Publisher): ArticleLink[] {
  const $ = load(html);
  const indexUrl = officialUrl(base, publisher, base, true);
  return $('a').toArray().flatMap((node) => {
    const anchor = $(node);
    const href = anchor.attr('href');
    const alternate = anchor.attr('onclick')?.match(/encodeURI\('([^']+)'\)/)?.[1];
    const target = alternate ?? href;
    const url = target ? officialUrl(target, publisher, base, true) : null;
    const label = (anchor.attr('title') ?? anchor.text()).replace(/\s+/g, ' ').trim();
    if (!url || url === indexUrl || !label) return [];
    const surrounding = anchor.closest('li, tr, p, .san-article-list').first().text();
    const date = surrounding.match(/\b20\d{2}-\d{2}-\d{2}\b/)?.[0];
    return [{ url, label, date }];
  });
}

type Read = typeof fetchOfficial;
interface Collection { releases: MacroRelease[]; checks: CheckResult[] }

export interface CollectionScope { now: Date; months: readonly string[]; historical?: boolean }

export class MacroCrawler {
  constructor(private read?: Read) {}

  async check(_manual: boolean, onCheck?: (result: CheckResult) => void, requests?: OfficialCheck, scope?: CollectionScope): Promise<Collection> {
    const collected: Collection = { releases: [], checks: [] };
    const now = scope?.now ?? new Date();
    const today = chinaDate(now);
    const current = today.slice(0, 7);
    const months = scope?.months ?? [shiftMonth(current, -2), shiftMonth(current, -1), current];
    const first = months[0] + '-01';
    const includesCurrent = months.includes(current);
    const through = includesCurrent ? today : endOfMonth(months.at(-1)!);
    const requested = new Set(months);
    const issues = new Map<Publisher, Set<string>>();
    const remember = (publisher: Publisher, error: string) => {
      const known = issues.get(publisher) ?? new Set<string>();
      known.add(error);
      issues.set(publisher, known);
    };
    const read = async (url: string, publisher: Publisher, timeout = 12_000, keepQuery?: boolean, method?: 'POST' | 'GET') => {
      try { return await (this.read ?? requests?.read ?? fetchOfficial)(url, publisher, timeout, keepQuery, method); }
      catch (error) {
        const message = url + ' — ' + (error instanceof Error ? error.message : String(error));
        remember(publisher, message);
        throw new Error(message);
      }
    };
    const article = async (kind: MacroKind, publisher: Publisher, item: ArticleLink) => {
      const html = await read(item.url, publisher, 12_000, true);
      try { return parseMacroArticle(kind, item.url, html, item.date); }
      catch (error) {
        const message = item.url + ' — ' + (error instanceof Error ? error.message : String(error));
        remember(publisher, message);
        throw new Error(message);
      }
    };

    async function gather(publisher: Publisher, jobs: Promise<MacroRelease | MacroRelease[]>[]) {
      const checkedAt = new Date().toISOString();
      const results = await Promise.allSettled(jobs);
      const releases = results.flatMap((item) => item.status === 'fulfilled' ? item.value : [])
        .filter((release) => publicationTime(release.publishedAt) <= now.getTime())
        .map((release) => ({ ...release,
          values: release.values.filter(({ periodEnd }) => requested.has(periodEnd.slice(0, 7))),
          context: release.context && requested.has(release.context.month) ? release.context : undefined,
        })).filter(({ values, context }) => values.length || context);
      collected.releases.push(...releases);
      const errors = [...new Set([...issues.get(publisher) ?? [], ...results.flatMap((item) => item.status === 'rejected'
        ? [item.reason instanceof Error ? item.reason.message : 'Macro source check failed.'] : [])])];
      const check: CheckResult = { publisher, checkedAt, articles: releases.length, errors, collection: {
        state: errors.length ? (results.some((item) => item.status === 'fulfilled') ? 'partial' : 'failed') : 'complete', items: [],
      } };
      collected.checks.push(check);
      onCheck?.(check);
    }

    async function selectArticles(index: Promise<ArticleLink[]>, predicate: RegExp, kind: MacroKind, publisher: Publisher) {
      const matched = (await index).filter(({ label, date }) => {
        if (!predicate.test(label)) return false;
        if (kind === 'omo' || kind === 'mlf' || kind === 'cfets-index') return true;
        const period = macroReferenceMonth(label, date);
        return !period || requested.has(period);
      });
      const results = await Promise.allSettled(matched.map((item) => article(kind, publisher, item)));
      const releases = results.flatMap((item) => item.status === 'fulfilled' ? item.value : []);
      if (!releases.length && results[0]?.status === 'rejected') throw results[0].reason;
      return releases;
    }

    const index = (publisher: Publisher, url = sourceLists[publisher] as string) =>
      read(url, publisher, 12_000, true).then((html) => links(html, url, publisher));
    const scan = async (publisher: Publisher, predicate: RegExp, url: string = sourceLists[publisher]): Promise<OfficialListLink[]> => {
      const result = await scanOfficialIndex(publisher, url, first, read, ({ label, date }) =>
        predicate.test(label) && (!date || date <= today));
      if (result.error) remember(publisher, result.error);
      if (!result.listsChecked) throw new Error(result.error);
      return result.links;
    };
    const pmi = /中国采购经理指数运行情况/;
    const retail = /社会消费品零售总额.*(?:增长|下降|持平)/;
    const activity = /^(?:20\d{2}年)?(?:1[-–—至]\d{1,2}月份|\d{1,2}月份|前两个月|上半年|前三季度|一季度|全年)?(?:国民经济|经济运行)/;
    const nbs = scan('NBS', new RegExp([pmi.source, retail.source, activity.source].join('|')));
    const cfetsIndex = scan('CFETS', /CFETS RMB Index by the end of/);
    const reserves = index('SAFE').then(async (catalog) => {
      const candidate = catalog.find(({ label }) => /^官方储备资产[（(]20\d{2}年[）)]/.test(label));
      if (!candidate) throw new Error('The SAFE official reserve assets release is unavailable.');
      const html = await read(candidate.url, 'SAFE', 12_000);
      const $ = load(html);
      const date = cleanDate($('body').text()) ?? candidate.date;
      const document = links(html, candidate.url, 'SAFE').find(({ label }) => label.toLowerCase() === 'html');
      if (!document || !date) throw new Error('The official SAFE reserve table link or date is missing.');
      return article('reserves', 'SAFE', { ...document, date });
    });
    const parity = months.map((month) => {
      const url = cfets + '/ags/ms/cm-u-bk-ccpr/CcprHisNew?' + new URLSearchParams({
        startDate: month + '-01', endDate: month === current ? today : endOfMonth(month),
        currency: 'USD/CNY', pageNum: '1', pageSize: '40',
      });
      return market('parity', url, 'CFETS', 'POST');
    });
    const lpr = cfets + '/ags/ms/cm-u-bk-currency/LprHis?' + new URLSearchParams({
      lang: 'CN', strStartDate: first, strEndDate: through,
    });
    function market(kind: MarketKind, url: string, publisher: Publisher = 'CFETS', method: 'POST' | 'GET' = 'GET') {
      return read(url, publisher, 12_000, true, method).then((raw) => {
        try { return parseMarket(kind, url, raw); }
        catch (error) { throw new Error(url + ' — ' + (error instanceof Error ? error.message : String(error))); }
      });
    }
    const priorParities = parity.filter((_, idx) => months[idx] !== current);
    const earlierPolicy = async () => {
      const [announcements, dates] = await Promise.all([scan('PBOC', /^公开市场业务交易公告/, omo), Promise.allSettled(parity)]);
      const monthEnds = dates.flatMap((item) => item.status === 'fulfilled'
        ? item.value.flatMap(({ values }) => values.map(({ periodEnd }) => periodEnd)) : []);
      const latest = includesCurrent ? announcements.find(({ date }) => date?.startsWith(current)) : undefined;
      const selected = announcements.filter((item) => item === latest || item.date && monthEnds.includes(item.date));
      return (await Promise.allSettled(selected.map((item) => article('omo', 'PBOC', item))))
        .flatMap((item) => item.status === 'fulfilled' ? [item.value] : []);
    };
    const priorMonthCurves = priorParities.map(async (result) => {
      const date = (await result)[0]?.values[0]?.periodEnd;
      if (!date) return [];
      return market('cgb', 'https://yield.chinabond.com.cn/cbweb-cbrc-web/cbrc/queryGjqxInfo?workTime='
        + date + '&locale=en_US', 'CHINABOND');
    });
    await Promise.all([
      gather('NBS', [
        selectArticles(nbs, pmi, 'pmi', 'NBS'),
        selectArticles(nbs, retail, 'retail', 'NBS'),
        selectArticles(nbs, activity, 'activity', 'NBS'),
      ]),
      gather('MOF', [selectArticles(scan('MOF', /^20\d{2}年.*财政收支情况$/), /^20\d{2}年.*财政收支情况$/, 'fiscal', 'MOF')]),
      gather('SAFE', [reserves, selectArticles(scan('SAFE', /国家外汇管理局公布20\d{2}年\d{1,2}月末外汇储备规模数据/,
        'https://www.safe.gov.cn/safe/sjjd/index.html'), /国家外汇管理局公布20\d{2}年\d{1,2}月末外汇储备规模数据/, 'reserves-context', 'SAFE')]),
      gather('CFETS', [
        selectArticles(cfetsIndex, /CFETS RMB Index by the end of/, 'cfets-index', 'CFETS'),
        ...parity, market('lpr', lpr, 'CFETS', 'POST'),
        market('dr007', cfets + '/r/cms/www/chinamoney/data/currency/prr-md.json'),
        market('spot', cfets + '/r/cms/www/chinamoney/data/fx/rfx-Dollar-close-rate.json'),
      ]),
      gather('CHINABOND', [...(includesCurrent ? [market('cgb', yieldPage, 'CHINABOND')] : []), ...priorMonthCurves]),
      gather('PBOC', [
        earlierPolicy(),
        selectArticles(scan('PBOC', /^20\d{2}年\d{1,2}月中期借贷便利招标公告/, mlf), /^20\d{2}年\d{1,2}月中期借贷便利招标公告/, 'mlf', 'PBOC'),
      ]),
    ]);
    const preciseReserves = new Set(collected.releases.filter(({ kind }) => kind === 'reserves')
      .flatMap(({ values }) => values.map(({ periodEnd }) => periodEnd)));
    for (const release of collected.releases) if (release.kind === 'reserves-context') {
      release.values = release.values.filter(({ periodEnd }) => !preciseReserves.has(periodEnd));
    }
    return collected;
  }
}

function cleanDate(text: string) {
  const line = text.match(/发布日期[：:\s]*(\d{4}-\d\d-\d\d)/);
  return line?.[1];
}

interface ReplaySource { kind: MacroKind; url: string; file: string; date?: string }
export async function loadMacroReplay(month: string) {
  const sources: ReplaySource[] = JSON.parse(await readFile('data/replay/macro.json', 'utf8'));
  const batches = await Promise.all(sources.map(async (source) => {
    const raw = gunzipSync(await readFile('data/replay/' + source.file)).toString('utf8');
    return (['parity', 'lpr', 'cgb', 'spot', 'dr007'] as const).some((kind) => kind === source.kind)
      ? parseMarket(source.kind as MarketKind, source.url, raw)
      : [parseMacroArticle(source.kind, source.url, raw, source.date)];
  }));
  return batches.flat().filter(({ context }) => !context || context.month <= month).map((release) => ({
    ...release, values: release.values.filter((reading) => reading.periodEnd.slice(0, 7) <= month),
  })).filter(({ values, context }) => values.length || context);
}
