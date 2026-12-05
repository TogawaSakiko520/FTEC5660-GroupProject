import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { load } from 'cheerio';
import { shiftMonth, type CheckResult, type Publisher } from '../domain.ts';
import { chinaDate, endOfMonth } from '../macro.ts';
import { parseMarket, type MarketKind } from './macro-market.ts';
import { parseMacroArticle, type MacroKind, type MacroRelease } from './macro-sources.ts';
import { fetchOfficial, officialUrl, sourceLists } from './sources.ts';

const cfets = 'https://www.chinamoney.com.cn';
const omo = 'https://www.pbc.gov.cn/zhengcehuobisi/125207/125213/125431/125475/index.html';
const mlf = 'https://www.pbc.gov.cn/zhengcehuobisi/125207/125213/125437/125446/index.html';
const yieldPage = 'https://yield.chinabond.com.cn/cbweb-cbrc-web/cbrc/showCbrc?locale=en_US';

interface ArticleLink { url: string; label: string; date?: string }
function links(html: string, base: string, publisher: Publisher): ArticleLink[] {
  const $ = load(html);
  return $('a').toArray().flatMap((node) => {
    const anchor = $(node);
    const href = anchor.attr('href');
    const alternate = anchor.attr('onclick')?.match(/encodeURI\('([^']+)'\)/)?.[1];
    const target = alternate ?? href;
    const url = target ? officialUrl(target, publisher, base, true) : null;
    const label = (anchor.attr('title') ?? anchor.text()).replace(/\s+/g, ' ').trim();
    if (!url || !label) return [];
    const surrounding = anchor.closest('li, tr, p, .san-article-list').first().text();
    const date = surrounding.match(/\b20\d{2}-\d{2}-\d{2}\b/)?.[0];
    return [{ url, label, date }];
  });
}

type Read = typeof fetchOfficial;
interface Collection { releases: MacroRelease[]; checks: CheckResult[] }

function recentOfficialMonths() {
  const current = chinaDate(new Date()).slice(0, 7);
  return [shiftMonth(current, -2), shiftMonth(current, -1), current];
}

export class MacroCrawler {
  private last?: { result: Collection; checked: number };
  constructor(private read: Read = fetchOfficial) {}

  async check(manual: boolean, onCheck?: (result: CheckResult) => void): Promise<Collection> {
    const started = Date.now();
    if (!manual && this.last && started - this.last.checked < 5 * 60_000) {
      this.last.result.checks.forEach((check) => onCheck?.(check));
      return this.last.result;
    }
    const collected: Collection = { releases: [], checks: [] };
    const months = recentOfficialMonths();
    const article = async (kind: MacroKind, publisher: Publisher, item: ArticleLink) =>
      parseMacroArticle(kind, item.url, await this.read(item.url, publisher, 9_000, true), item.date);

    async function gather(publisher: Publisher, jobs: Promise<MacroRelease | MacroRelease[]>[]) {
      const checkedAt = new Date().toISOString();
      const results = await Promise.allSettled(jobs);
      const releases = results.flatMap((item) => item.status === 'fulfilled' ? item.value : []);
      collected.releases.push(...releases);
      const errors = results.flatMap((item) => item.status === 'rejected'
        ? [item.reason instanceof Error ? item.reason.message : 'Macro source check failed.'] : []);
      const check: CheckResult = { publisher, checkedAt, articles: releases.length, errors, collection: {
        state: errors.length ? (results.some((item) => item.status === 'fulfilled') ? 'partial' : 'failed') : 'complete', items: [],
      } };
      collected.checks.push(check);
      onCheck?.(check);
    }

    async function selectArticles(index: Promise<ArticleLink[]>, predicate: RegExp, kind: MacroKind, publisher: Publisher, cap = 2) {
      const matched = [...new Map((await index).filter(({ label }) => predicate.test(label)).map((item) => [item.url, item])).values()];
      if (!matched.length) throw new Error('No matching ' + kind + ' publications in the official index.');
      const results = await Promise.allSettled(matched.slice(0, cap).map((item) => article(kind, publisher, item)));
      const releases = results.flatMap((item) => item.status === 'fulfilled' ? item.value : []);
      if (!releases.length && results[0]?.status === 'rejected') throw results[0].reason;
      return releases;
    }

    const index = (publisher: Publisher, url = sourceLists[publisher] as string) =>
      this.read(url, publisher, 9_000, true).then((html) => links(html, url, publisher));
    const nbs = Promise.allSettled([index('NBS'), index('NBS', sourceLists.NBS + 'index_1.html')]).then((results) => {
      const combined = results.flatMap((result) => result.status === 'fulfilled' ? result.value : []);
      if (!combined.length) throw new Error('The NBS activity release indexes are unavailable.');
      return combined;
    });
    const cfetsIndex = index('CFETS');
    const reserves = index('SAFE').then(async (catalog) => {
      const candidate = catalog.find(({ label }) => /^官方储备资产[（(]20\d{2}年[）)]/.test(label));
      if (!candidate) throw new Error('The SAFE official reserve assets release is unavailable.');
      const html = await this.read(candidate.url, 'SAFE', 9_000);
      const $ = load(html);
      const date = cleanDate($('body').text()) ?? candidate.date;
      const document = links(html, candidate.url, 'SAFE').find(({ label }) => label.toLowerCase() === 'html');
      if (!document || !date) throw new Error('The official SAFE reserve table link or date is missing.');
      return article('reserves', 'SAFE', { ...document, date });
    });
    const parity = months.map((month) => {
      const today = chinaDate(new Date());
      const url = cfets + '/ags/ms/cm-u-bk-ccpr/CcprHisNew?' + new URLSearchParams({
        startDate: month + '-01', endDate: month === today.slice(0, 7) ? today : endOfMonth(month),
        currency: 'USD/CNY', pageNum: '1', pageSize: '40',
      });
      return this.read(url, 'CFETS', 9_000, true, 'POST').then((raw) => parseMarket('parity', url, raw));
    });
    const lpr = cfets + '/ags/ms/cm-u-bk-currency/LprHis?' + new URLSearchParams({
      lang: 'CN', strStartDate: months[0] + '-01', strEndDate: chinaDate(new Date()),
    });
    const market = (kind: MarketKind, url: string, publisher: Publisher = 'CFETS', method: 'POST' | 'GET' = 'GET') =>
      this.read(url, publisher, 9_000, true, method).then((raw) => parseMarket(kind, url, raw));
    const policy = index('PBOC', omo);
    const earlierPolicy = async () => {
      const earlier = new URL('17081-2.html', omo).href;
      const [firstPage, secondPage, ...dates] = await Promise.allSettled([policy, index('PBOC', earlier), ...parity.slice(0, -1)]);
      const candidates = [firstPage, secondPage].flatMap((item) => item.status === 'fulfilled' ? item.value : []);
      const monthEnds = dates.flatMap((item) => item.status === 'fulfilled'
        ? item.value.flatMap(({ values }) => values.map(({ periodEnd }) => periodEnd)) : []);
      const selected = candidates.filter(({ label, date }) => /^公开市场业务交易公告/.test(label) && date && monthEnds.includes(date));
      return Promise.all(selected.map((item) => article('omo', 'PBOC', item)));
    };
    const priorMonthCurves = parity.slice(0, -1).map(async (result) => {
      const date = (await result)[0]?.values[0]?.periodEnd;
      if (!date) return [];
      return market('cgb', 'https://yield.chinabond.com.cn/cbweb-cbrc-web/cbrc/queryGjqxInfo?workTime='
        + date + '&locale=en_US', 'CHINABOND');
    });
    const offshore = process.env.CNH_TMA_DATA_FILE?.trim();
    await Promise.all([
      gather('NBS', [
        selectArticles(nbs, /中国采购经理指数运行情况/, 'pmi', 'NBS'),
        selectArticles(nbs, /社会消费品零售总额.*(?:增长|下降|持平)/, 'retail', 'NBS'),
        selectArticles(nbs, /^(?:20\d{2}年)?(?:1[-–—至]2月份|\d{1,2}月份|前两个月|上半年|前三季度|一季度|全年)?国民经济/, 'activity', 'NBS'),
      ]),
      gather('MOF', [selectArticles(index('MOF'), /^20\d{2}年.*财政收支情况$/, 'fiscal', 'MOF')]),
      gather('SAFE', [reserves, selectArticles(index('SAFE', 'https://www.safe.gov.cn/safe/sjjd/index.html'),
        /国家外汇管理局公布20\d{2}年\d{1,2}月末外汇储备规模数据/, 'reserves-context', 'SAFE', 2)]),
      gather('CFETS', [
        selectArticles(cfetsIndex, /CFETS RMB Index by the end of/, 'cfets-index', 'CFETS', 3),
        ...parity, market('lpr', lpr, 'CFETS', 'POST'),
        market('dr007', cfets + '/r/cms/www/chinamoney/data/currency/prr-md.json'),
        market('spot', cfets + '/r/cms/www/chinamoney/data/fx/rfx-Dollar-close-rate.json'),
      ]),
      gather('CHINABOND', [market('cgb', yieldPage, 'CHINABOND'), ...priorMonthCurves]),
      gather('PBOC', [
        selectArticles(policy, /^公开市场业务交易公告/, 'omo', 'PBOC', 4),
        earlierPolicy(),
        selectArticles(index('PBOC', mlf), /^20\d{2}年\d{1,2}月中期借贷便利招标公告/, 'mlf', 'PBOC', 3),
      ]),
      ...(offshore ? [gather('TMA', [readFile(offshore, 'utf8').then((raw) => parseMarket('offshore', sourceLists.TMA, raw))])] : []),
    ]);
    this.last = { result: collected, checked: started };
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
    return (['parity', 'lpr', 'cgb', 'spot', 'dr007', 'offshore'] as const).some((kind) => kind === source.kind)
      ? parseMarket(source.kind as MarketKind, source.url, raw)
      : [parseMacroArticle(source.kind, source.url, raw, source.date)];
  }));
  return batches.flat().filter(({ context }) => !context || context.month <= month).map((release) => ({
    ...release, values: release.values.filter((reading) => reading.periodEnd.slice(0, 7) <= month),
  })).filter(({ values, context }) => values.length || context);
}
