import { z } from 'zod';
import { releaseEvidence, type Evidence, type NoteFacts, type Publisher } from '../domain.ts';
import { publicationTime } from '../macro.ts';
import { deepSeekHeaders, deepSeekUrl } from './deepseek.ts';
import { extractDocument, extractSupportingArticle, fetchOfficial, officialUrl } from './sources.ts';

const definitionCards: Evidence[] = [
  {
    id: 'K01', publisher: 'NBS', kind: 'definition',
    title: 'How the Consumer Price Index is compiled', publishedAt: '2025-02-28',
    url: 'https://www.stats.gov.cn/zs/tjws/tjzb/202301/t20230101_1903757.html',
    locator: 'Section I, What is the Consumer Price Index?',
    excerpt: '居民消费价格指数（Consumer Price Index，简称CPI），是综合反映一定时期内居民消费的商品和服务价格水平总体变动情况的相对数。',
    summary: 'CPI measures changes in the prices of goods and services that households purchase for consumption.',
  },
  {
    id: 'K02', publisher: 'NBS', kind: 'definition',
    title: 'Industrial producer prices, indicator definitions', publishedAt: '2026-03-09',
    url: 'https://www.stats.gov.cn/sj/zxfb/202603/t20260309_1962729.html',
    locator: 'Notes, item 1, Indicator definitions',
    excerpt: '工业生产者出厂价格指数反映工业企业产品第一次出售时的出厂价格的变化趋势和变动幅度。工业生产者购进价格指数反映工业企业作为中间投入产品的购进价格的变化趋势和变动幅度。',
    summary: 'The PPI reading in this application covers output prices at first sale. Input prices measure what producers pay for intermediate goods.',
  },
  {
    id: 'K05', publisher: 'PBOC', kind: 'definition', title: 'PBOC Announcement No. 17 of 2024',
    publishedAt: '2024-12-01',
    url: 'https://www.pbc.gov.cn/chubanwu/fileDir/resource/cms/2025/06/2025062416082199683.pdf#page=9',
    locator: 'PDF page 9, printed page 7, Announcement No. 17',
    excerpt: '中国人民银行决定自统计2025年1月份数据起，启用新修订的狭义货币（M1）统计口径。修订后的M1包括：流通中货币（M0）、单位活期存款、个人活期存款、非银行支付机构客户备付金。',
    summary: 'Since the January 2025 data, revised M1 includes currency in circulation, demand deposits of organizations and individuals, and customer reserve funds held by non-bank payment institutions.',
  },
];

export type ContextTopic = 'definitions' | 'release_drivers' | 'policy_context';
export type Search = (query: string) => Promise<string[]>;
export type ReadOfficial = (url: string, publisher: Publisher) => Promise<string>;

export const searchDeepSeek: Search = async (query) => {
  const response = await fetch(deepSeekUrl + '/v1/tools/search', {
    method: 'POST', headers: deepSeekHeaders(), signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ query, count: 6, need_content: false }),
  });
  if (!response.ok) throw new Error('Official context search returned HTTP ' + response.status + '.');
  return z.object({ results: z.array(z.object({ url: z.string() })) }).parse(await response.json())
    .results.map(({ url }) => url);
};

function onOrBefore(date: string, cutoff: string) {
  return publicationTime(date) <= publicationTime(cutoff);
}

function policyInWindow(publishedAt: string, cutoff: string) {
  return onOrBefore(publishedAt, cutoff)
    && Date.parse(cutoff.slice(0, 10)) - Date.parse(publishedAt.slice(0, 10)) <= 90 * 86_400_000;
}

const policyArticle = /货币政策(?:委员会.*例会|执行报告|.*(?:公告|答记者问|新闻发布会))|(?:降准|存款准备金率|公开市场操作).*公告/;
const monetaryDriver = /(?:M1|狭义货币|M2|广义货币).*(?:主要原因|主要是|主要受|影响|带动|推动)/;

export async function getContext(
  topic: ContextTopic,
  facts: NoteFacts,
  cached: Evidence[],
  search: Search = searchDeepSeek,
  read: ReadOfficial = (url, publisher) => fetchOfficial(url, publisher, 8_000),
) {
  const publisher: Publisher = topic === 'policy_context' || facts.series === 'money' ? 'PBOC' : 'NBS';
  const cutoff = facts.asOf ?? facts.evidence.filter(({ id }) => id === facts.left.indicator || id === facts.right.indicator)
    .map(({ publishedAt }) => publishedAt).sort((a, b) => publicationTime(a) - publicationTime(b)).at(-1);
  if (!cutoff) return { publisher, evidence: [], result: 'The release date is unavailable.' };
  if (topic === 'definitions') {
    const evidence = definitionCards.filter((item) => item.publisher === publisher && onOrBefore(item.publishedAt, cutoff)
      && (item.id !== 'K05' || facts.month >= '2025-01'));
    return { publisher, evidence, result: evidence.length ? 'Loaded indicator definitions.' : 'No applicable definition was available.' };
  }

  const local = [...facts.evidence, ...cached].filter((item) => topic === 'policy_context'
    ? item.kind === 'policy' && policyInWindow(item.publishedAt, cutoff)
    : item.publisher === publisher && item.kind === 'commentary' && item.month === facts.month && onOrBefore(item.publishedAt, cutoff));
  const unique = [...new Map(local.sort((a, b) => a.publishedAt.localeCompare(b.publishedAt))
    .map((item) => [item.id, item])).values()];
  const needed = topic === 'release_drivers' && facts.series === 'prices' ? 2 : 1;
  if (unique.length >= needed) return { publisher, evidence: unique, result: 'Loaded saved official evidence.' };

  const [year, month] = facts.month.split('-');
  const period = year + '年' + Number(month) + '月';
  const query = topic === 'policy_context'
    ? 'site:pbc.gov.cn ' + year + '年 货币政策委员会 例会 货币政策执行报告'
    : publisher === 'NBS' ? 'site:stats.gov.cn ' + period + ' 解读 CPI PPI'
      : 'site:pbc.gov.cn ' + period + ' 金融统计 M1 M2 解读 原因';
  try {
    const candidates = [...new Set((await search(query)).map((url) => officialUrl(url, publisher)).filter((url) => url !== null))];
    const articles = await Promise.allSettled(candidates.slice(0, 3).map(async (url): Promise<Evidence[]> => {
      const html = await read(url, publisher);
      if (topic === 'release_drivers' && publisher === 'NBS') {
        const doc = extractDocument({ kind: 'price-context', url }, html);
        if (doc.month !== facts.month || !onOrBefore(doc.publishedAt, cutoff)) return [];
        return (doc.commentary ?? []).map((item) => releaseEvidence(doc, item, 'commentary'));
      }
      const { title, publishedAt, paragraphs } = extractSupportingArticle(publisher, html);
      if (topic === 'policy_context') {
        if (!policyArticle.test(title) || !policyInWindow(publishedAt, cutoff)) return [];
        const passage = paragraphs.find((line) => /货币政策/.test(line) && /(?:流动性|利率|宽松|信贷|金融|经济)/.test(line));
        return passage ? [{ id: 'PBOC_POLICY', title, publisher, url, publishedAt, kind: 'policy',
          locator: 'Monetary policy discussion', excerpt: passage }] : [];
      }
      const referenceMonth = new RegExp(year + '\\s*年\\s*' + Number(month) + '\\s*月');
      if ((!referenceMonth.test(title) && !paragraphs.slice(0, 2).some((line) => referenceMonth.test(line)))
        || !onOrBefore(publishedAt, cutoff)) return [];
      const passage = paragraphs.find((line) => monetaryDriver.test(line));
      return passage ? [{ id: 'MONEY_CONTEXT', title, publisher, url, publishedAt, month: facts.month,
        kind: 'commentary', locator: 'Money supply commentary', excerpt: passage }] : [];
    }));
    const found = articles.flatMap((article) => article.status === 'fulfilled' ? article.value : []);
    const evidence = [...new Map([...found, ...unique].map((item) => [item.id, item])).values()].slice(0, needed);
    return { publisher, evidence, result: evidence.length >= needed ? 'Located official evidence.'
      : evidence.length ? 'Some official commentary was available.' : 'No matching official evidence was located.' };
  } catch (error) {
    return { publisher, evidence: unique, result: error instanceof Error ? error.message : 'Official context lookup failed.' };
  }
}
