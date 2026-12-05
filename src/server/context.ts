import { z } from 'zod';
import { releaseEvidence, type Evidence, type Mode, type Publisher, type ReportSeries } from '../domain.ts';
import { endOfMonth, publicationTime } from '../macro.ts';
import { deepSeekHeaders, deepSeekUrl } from './deepseek.ts';
import { extractDocument, extractSupportingArticle, fetchOfficial, officialUrl } from './sources.ts';
import type { Store } from './store.ts';

const definitionCards: Evidence[] = [
  {
    id: 'K01', indicators: ['CPI'], publisher: 'NBS', kind: 'definition',
    title: 'How the Consumer Price Index is compiled', publishedAt: '2025-02-28',
    url: 'https://www.stats.gov.cn/zs/tjws/tjzb/202301/t20230101_1903757.html',
    locator: 'Section I, What is the Consumer Price Index?',
    excerpt: '居民消费价格指数（Consumer Price Index，简称CPI），是综合反映一定时期内居民消费的商品和服务价格水平总体变动情况的相对数。',
    summary: 'CPI measures changes in the prices of goods and services that households purchase for consumption.',
  },
  {
    id: 'K02', indicators: ['PPI'], publisher: 'NBS', kind: 'definition',
    title: 'Industrial producer prices, indicator definitions', publishedAt: '2026-03-09',
    url: 'https://www.stats.gov.cn/sj/zxfb/202603/t20260309_1962729.html',
    locator: 'Notes, item 1, Indicator definitions',
    excerpt: '工业生产者出厂价格指数反映工业企业产品第一次出售时的出厂价格的变化趋势和变动幅度。工业生产者购进价格指数反映工业企业作为中间投入产品的购进价格的变化趋势和变动幅度。',
    summary: 'The PPI reading in this application covers output prices at first sale. Input prices measure what producers pay for intermediate goods.',
  },
  {
    id: 'K05', indicators: ['M1'], publisher: 'PBOC', kind: 'definition', title: 'PBOC Announcement No. 17 of 2024',
    publishedAt: '2024-12-01',
    url: 'https://www.pbc.gov.cn/chubanwu/fileDir/resource/cms/2025/06/2025062416082199683.pdf#page=9',
    locator: 'PDF page 9, printed page 7, Announcement No. 17',
    excerpt: '中国人民银行决定自统计2025年1月份数据起，启用新修订的狭义货币（M1）统计口径。修订后的M1包括：流通中货币（M0）、单位活期存款、个人活期存款、非银行支付机构客户备付金。',
    summary: 'Since the January 2025 data, revised M1 includes currency in circulation, demand deposits of organizations and individuals, and customer reserve funds held by non-bank payment institutions.',
  },
];

export const contextTopics = ['definitions', 'release_drivers', 'release_status', 'policy_context'] as const;
export type ContextTopic = typeof contextTopics[number];
export type Search = (query: string) => Promise<string[]>;
export type ReadOfficial = (url: string, publisher: Publisher) => Promise<string>;
type ContextScope = { series: ReportSeries; month: string; cutoff: string };
type ArchivedPassage = { evidence: Evidence; html: string };

const definitionIds = new Set(definitionCards.map(({ id }) => id));

export function applicableDefinitions(scope: ContextScope) {
  return definitionCards.filter(({ id, publisher, publishedAt }) =>
    (scope.series === 'macro' || publisher === (scope.series === 'prices' ? 'NBS' : 'PBOC'))
    && publicationTime(publishedAt) <= publicationTime(scope.cutoff)
    && (id !== 'K05' || scope.month >= '2025-01'));
}

export const searchDeepSeek: Search = async (query) => {
  const response = await fetch(deepSeekUrl + '/v1/tools/search', {
    method: 'POST', headers: deepSeekHeaders(), signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ query, count: 6, need_content: false }),
  });
  if (!response.ok) throw new Error('Official context search returned HTTP ' + response.status + '.');
  return z.object({ results: z.array(z.object({ url: z.string() })) }).parse(await response.json())
    .results.map(({ url }) => url);
};

const topicKinds = { definitions: 'definition', release_drivers: 'commentary', release_status: 'release-status', policy_context: 'policy' };
const indicatorTags: Record<string, string[]> = {
  CPI_CONTEXT: ['CPI'], PPI_CONTEXT: ['PPI'], MONEY_CONTEXT: ['M1', 'M2'], RELEASE_STATUS: ['M1', 'M2'],
  FX_RESERVES_CONTEXT: ['FX_RESERVES'], PBOC_POLICY: ['M1', 'M2', 'TSF_YOY', 'REPO_7D'],
};

function policyInWindow(date: string, cutoff: string) {
  const elapsed = publicationTime(cutoff) - publicationTime(date);
  return elapsed >= 0 && elapsed <= 90 * 86_400_000;
}

function inScope(item: Evidence, scope: ContextScope) {
  if (publicationTime(item.availableAt ?? item.publishedAt) > publicationTime(scope.cutoff)) return false;
  if (item.kind === 'definition') return definitionIds.has(item.id);
  if (item.kind === 'policy') return item.publisher === 'PBOC' && policyInWindow(item.publishedAt, scope.cutoff);
  if (item.month !== scope.month) return false;
  return scope.series === 'macro' || (scope.series === 'prices'
    ? ['NBS', 'SAFE'].includes(item.publisher) : item.publisher === 'PBOC');
}

export function selectEvidence(pool: Evidence[], scope: ContextScope, topic?: ContextTopic, indicator?: string, keyword?: string,
  passageId?: string, publisher?: Publisher) {
  const term = keyword?.trim().normalize('NFKC').toLowerCase();
  const matches = pool.filter((item) => (!topic || item.kind === topicKinds[topic]) && inScope(item, scope)
    && (!publisher || item.publisher === publisher)
    && (!passageId || item.id === passageId)
    && (!indicator || (item.indicators ?? indicatorTags[item.id])?.includes(indicator))
    && (!term || (item.title + ' ' + item.excerpt + ' ' + (item.summary ?? '')).normalize('NFKC').toLowerCase().includes(term)));
  return matches.sort((a, b) => publicationTime(b.availableAt ?? b.publishedAt) - publicationTime(a.availableAt ?? a.publishedAt))
    .slice(0, 4);
}

export async function readEvidence(store: Store, mode: Mode, scope: ContextScope) {
  const { rows } = await store.pool.query<{ evidence: Evidence }>(`
    SELECT part.value || jsonb_build_object(
      'publisher', r.publisher, 'url', r.url, 'title', r.title, 'publishedAt', r.published_at,
      'availableAt', r.available_at, 'fetchedAt', r.fetched_at, 'releaseId', r.id,
      'month', CASE WHEN r.kind='research:policy' THEN NULL ELSE left(r.period,7) END,
      'kind', COALESCE(part.value->>'kind','commentary')
    ) AS evidence
    FROM releases r
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(r.commentary) = 'array' THEN r.commentary
           WHEN jsonb_typeof(r.commentary) = 'object' THEN jsonb_build_array(r.commentary)
           ELSE '[]'::jsonb END
      || CASE WHEN r.background IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(
          r.background || '{"id":"RELEASE_STATUS","kind":"release-status"}'::jsonb) END
    ) part(value)
    WHERE r.mode=$1 AND r.available_at <= release_time($3) AND (
      (r.period IN ($2,$4) AND r.kind IN ('price-context','money','macro:reserves-context','research:commentary'))
      OR (r.kind='research:policy' AND r.available_at >= release_time($3) - interval '90 days')
    )
    ORDER BY r.available_at, r.id
  `, [mode, scope.month, scope.cutoff, endOfMonth(scope.month)]);
  const scoped = rows.map(({ evidence }) => ({ ...evidence, indicators: evidence.indicators ?? indicatorTags[evidence.id] }))
    .filter((item) => inScope(item, scope));
  return [...new Map([...scoped, ...applicableDefinitions(scope)].map((item) => [item.id, item])).values()];
}

export async function archivePassages(store: Store, mode: Mode, passages: ArchivedPassage[]) {
  return store.transaction(async (client) => {
    const archived: Evidence[] = [];
    const ordered = passages.toSorted((a, b) => a.evidence.url.localeCompare(b.evidence.url));
    for (const { evidence, html } of ordered) {
      const kind = evidence.kind === 'policy' ? 'research:policy' : 'research:commentary';
      const period = kind === 'research:policy' ? evidence.publishedAt.slice(0, 10) : evidence.month;
      if (!period) continue;
      const params = [mode, kind, period, evidence.url, evidence.locator];
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [[mode, evidence.url].join(':')]);
      const { rows: [prior] } = await client.query<{ id: number; published_at: string; fetched_at: Date; available_at: Date; commentary: Evidence }>(`
        SELECT id, published_at, fetched_at, available_at, commentary FROM releases
        WHERE mode=$1 AND kind=$2 AND period=$3 AND url=$4 AND commentary->>'locator'=$5 ORDER BY id DESC LIMIT 1
      `, params);
      const same = prior?.commentary.excerpt === evidence.excerpt && prior.published_at === evidence.publishedAt;
      const { id, fetched_at, available_at } = same ? prior : (await client.query<{ id: number; fetched_at: Date; available_at: Date }>(`
        INSERT INTO releases (mode, kind, period, url, published_at, fetched_at, title, html, commentary, publisher, available_at)
        VALUES ($1,$2,$3,$4,$5,now(),$6,$7,$8,$9,
          CASE WHEN $10 THEN GREATEST(now(), release_time($5)) ELSE release_time($5) END)
        RETURNING id, fetched_at, available_at
      `, [mode, kind, period, evidence.url, evidence.publishedAt, evidence.title, html, evidence, evidence.publisher,
        Boolean(prior && publicationTime(prior.published_at) >= publicationTime(evidence.publishedAt))])).rows[0];
      archived.push({ ...evidence, releaseId: id, availableAt: available_at.toISOString(), fetchedAt: fetched_at.toISOString(),
        indicators: indicatorTags[evidence.id] });
    }
    return archived;
  });
}

const policyArticle = /货币政策(?:委员会.*例会|执行报告|.*(?:公告|答记者问|新闻发布会))|(?:降准|存款准备金率|公开市场操作).*公告/;
const monetaryDriver = /(?:M1|狭义货币|M2|广义货币).*(?:主要原因|主要是|主要受|影响|带动|推动)/;

export async function lookupOfficialContext(
  topic: 'release_drivers' | 'policy_context',
  publisher: 'NBS' | 'PBOC',
  scope: ContextScope,
  search: Search = searchDeepSeek,
  read: ReadOfficial = (url, institution) => fetchOfficial(url, institution, 8_000),
) {
  const [year, month] = scope.month.split('-');
  const period = year + '年' + Number(month) + '月';
  const policy = topic === 'policy_context';
  const query = policy ? 'site:pbc.gov.cn ' + year + '年 货币政策委员会 例会 货币政策执行报告'
    : publisher === 'NBS' ? 'site:stats.gov.cn ' + period + ' 解读 CPI PPI'
      : 'site:pbc.gov.cn ' + period + ' 金融统计 M1 M2 解读 原因';
  try {
    const candidates = [...new Set((await search(query)).map((url) => officialUrl(url, publisher)).filter((url) => url !== null))];
    const articles = await Promise.allSettled(candidates.slice(0, 3).map(async (url): Promise<ArchivedPassage[]> => {
      const html = await read(url, publisher);
      if (publisher === 'NBS') {
        const doc = extractDocument({ kind: 'price-context', url }, html);
        if (doc.month !== scope.month || publicationTime(doc.publishedAt) > publicationTime(scope.cutoff)) return [];
        return (doc.commentary ?? []).map((item) => ({ html, evidence: releaseEvidence(doc, item, 'commentary') }));
      }
      const { title, publishedAt, paragraphs } = extractSupportingArticle(publisher, html);
      if (policy) {
        if (!policyArticle.test(title) || !policyInWindow(publishedAt, scope.cutoff)) return [];
      } else {
        const referenceMonth = new RegExp(year + '\\s*年\\s*' + Number(month) + '\\s*月');
        if (publicationTime(publishedAt) > publicationTime(scope.cutoff)
          || (!referenceMonth.test(title) && !paragraphs.slice(0, 2).some((line) => referenceMonth.test(line)))) return [];
      }
      const excerpt = paragraphs.find((line) => policy
        ? /货币政策/.test(line) && /(?:流动性|利率|宽松|信贷|金融|经济)/.test(line) : monetaryDriver.test(line));
      if (!excerpt) return [];
      return [{ html, evidence: {
        id: policy ? 'PBOC_POLICY' : 'MONEY_CONTEXT', publisher, url, title, publishedAt, excerpt,
        kind: policy ? 'policy' : 'commentary', ...(policy ? {} : { month: scope.month }),
        locator: policy ? 'Monetary policy discussion' : 'Money supply commentary',
      } }];
    }));
    const passages = articles.flatMap((article) => article.status === 'fulfilled' ? article.value : []);
    const unique = [...new Map(passages.reverse().map((item) => [item.evidence.id, item])).values()];
    return { passages: unique, status: unique.length ? 'found' : articles.some((item) => item.status === 'rejected')
      ? 'source_unavailable' : 'not_found' };
  } catch {
    return { passages: [], status: 'source_unavailable' };
  }
}
