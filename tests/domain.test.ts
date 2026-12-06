import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildFacts, definitionFor, evaluateMacroSignal, shiftMonth, type DocumentKind, type Indicator, type SourceDocument,
} from '../src/domain.ts';
import { macroBasis, macroSnapshot, type MacroId, type MacroReading } from '../src/macro.ts';
import { researchInterpretation, reviewAttribution } from '../src/server/research-output.ts';
import { parseMarket } from '../src/server/macro-market.ts';
import { loadMacroReplay, MacroCrawler } from '../src/server/macro-crawler.ts';
import { parseMacroArticle } from '../src/server/macro-sources.ts';
import { discoverSource, fetchOfficial, OfficialCheck, OfficialFetchError, withPublisherRequest } from '../src/server/sources.ts';
import { collectionScope } from '../src/server/workflow.ts';

test('shares an official request and gives transient failures one retry per check', async () => {
  let requests = 0;
  const check = new OfficialCheck(async () => {
    if (++requests === 1) throw new OfficialFetchError('Timed out', true);
    return 'official response';
  });
  const url = 'https://www.stats.gov.cn/sj/zxfb/';
  const pair = await Promise.all([check.read(url, 'NBS'), check.read(url, 'NBS', 12_000, true)]);
  assert.deepEqual(pair, ['official response', 'official response']);
  assert.equal(await check.read(url, 'NBS'), 'official response');
  assert.equal(requests, 2);

  let failed = 0;
  const unavailable = new OfficialCheck(async () => {
    failed++;
    throw new OfficialFetchError('Timed out again', true);
  });
  await assert.rejects(unavailable.read(url, 'NBS'), /Timed out again/);
  await assert.rejects(unavailable.read(url, 'NBS'), /Timed out again/);
  assert.equal(failed, 2);
});

test('reports official connection timeouts and DNS failures as distinct retryable source issues', async (context) => {
  const codes = ['UND_ERR_CONNECT_TIMEOUT', 'EAI_AGAIN'];
  context.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('fetch failed', { cause: { code: codes.shift() } });
  });
  const read = () => fetchOfficial('https://www.stats.gov.cn/sj/zxfb/', 'NBS');
  for (const message of ['Connecting to the official site timed out.', 'The official hostname could not be resolved.']) {
    await assert.rejects(read, (error) => error instanceof OfficialFetchError && error.temporary && error.message === message);
  }
});

test('treats an official index navigation link as navigation and reads the actual announcement', async () => {
  const announcement = (await loadMacroReplay('2026-10')).find(({ kind }) => kind === 'omo');
  assert.ok(announcement);
  const index = 'https://www.pbc.gov.cn/zhengcehuobisi/125207/125213/125431/125475/index.html';
  const calls: string[] = [];
  const crawler = new MacroCrawler(async (url) => {
    calls.push(url);
    if (url === index) return '<a href="index.html#top">公开市场业务交易公告</a>'
      + '<a href="' + announcement.url + '">公开市场业务交易公告</a>';
    if (url === announcement.url) return announcement.html;
    throw new Error('Unrelated source omitted by the test.');
  });
  const result = await crawler.check(true, undefined, undefined, {
    now: new Date('2026-10-31T09:00:00+08:00'), months: ['2026-10'],
  });
  assert.equal(calls.filter((url) => url === index).length, 1);
  assert.ok(result.releases.some(({ url }) => url === announcement.url));
});

test('rolls the collection range across the China-time year boundary and searches later official pages', async () => {
  assert.deepEqual(collectionScope(new Date('2026-12-31T16:00:00Z')).months, ['2026-11', '2026-12', '2027-01']);
  const start = 'https://www.stats.gov.cn/sj/zxfb/';
  const detail = (month: string, label: string) => '<li><a href="./202607/t20260709_1964083.html">2026年' + month
    + '月份' + label + '</a><span>2026-07-09</span></li>';
  const fetched: string[] = [];
  const found = await discoverSource('NBS', async (url) => {
    fetched.push(url);
    if (url === start) return '<script>createPageHTML(7, 0, "index", "html");</script>'
      + detail('7', '工业生产者出厂价格同比上涨')
      + '<a href="/sj/zxfb/202001/t20200112_123.html">Navigation</a>';
    if (url === start + 'index_1.html') return detail('6', '工业生产者出厂价格同比上涨');
    return '';
  }, ['2026-06']);
  assert.ok(fetched.includes(start + 'index_1.html'));
  assert.deepEqual(found.candidates.map(({ referenceMonth }) => referenceMonth), ['2026-06']);
});

test('runs publishers independently and passes a released slot to the next request', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const started: string[] = [];
  const nbs = Array.from({ length: 6 }, (_, index) => withPublisherRequest('NBS', async () => {
    started.push('NBS-' + index);
    await gate;
    if (!index) throw new Error('One request failed.');
  }));
  const pbc = withPublisherRequest('PBOC', async () => { started.push('PBOC'); });
  await pbc;
  assert.deepEqual(started, ['NBS-0', 'NBS-1', 'NBS-2', 'NBS-3', 'PBOC']);
  release();
  const results = await Promise.allSettled(nbs);
  assert.deepEqual(started.slice(-2), ['NBS-4', 'NBS-5']);
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 5);
});

test('replaces a headline-only citation with a claim-specific quote and retains context on review failure', async () => {
  const headline = '从同比看，全国PPI上涨5.7%。';
  const coal = '煤炭开采和洗选业价格上涨36.6%；上述行业合计影响PPI同比上涨约6.14个百分点。';
  const gas = '石油和天然气开采业价格上涨35.0%。';
  const excerpt = headline + coal + gas;
  const facts = buildFacts('prices', '2026-10', [
    release('ppi', 'PPI', '2026-10', '5.7'), release('cpi', 'CPI', '2026-10', '0.7'),
    { ...release('price-context', 'PPI', '2026-10', '5.7'), observations: [],
      commentary: [{ id: 'PPI_CONTEXT', locator: 'Producer price commentary', excerpt }] },
  ])!;
  const draft = researchInterpretation({ finish_reason: 'stop', message: { content: JSON.stringify({
    assessment: { text: 'Producer inflation increased.', readingIds: ['PPI'], evidenceIds: ['PPI'] },
    attribution: { findings: [
      { kind: 'official', text: 'Coal drove the entire rise.', evidenceIds: ['PPI_CONTEXT'], sourceQuote: headline },
      { kind: 'official', text: 'Oil and gas extraction prices rose.', evidenceIds: ['PPI_CONTEXT'], sourceQuote: headline },
      { kind: 'inference', text: 'Input costs may remain elevated.', evidenceIds: ['PPI'] },
    ] },
    outlook: { condition: 'If input prices rise.', implication: 'Producer prices could stay firm.', watch: 'Watch prices.', evidenceIds: ['PPI'] },
  }) } }, facts);
  const signal = new AbortController().signal;
  const reviewed = await reviewAttribution(draft, facts, async (messages) => {
    assert.equal(messages.length, 2);
    assert.ok(!messages[1].content?.includes('sourceQuote'));
    return { finish_reason: 'stop', message: { content: JSON.stringify({ reviews: [
      { index: 0, verdict: 'partially_supported', text: 'Coal mining and washing prices rose.', evidenceId: 'PPI_CONTEXT',
        sourceQuote: '煤炭开采和洗选业价格上涨36.6%；' },
      { index: 1, verdict: 'supported', evidenceId: 'PPI_CONTEXT', sourceQuote: gas },
    ] }) } };
  }, signal);
  const findings = reviewed.research!.attribution.findings;
  assert.equal(findings[0].text, 'Coal mining and washing prices rose.');
  assert.deepEqual(findings.slice(0, 2).map(({ supportingQuote }) =>
    excerpt.slice(supportingQuote!.start, supportingQuote!.end)), [coal, gas]);
  assert.equal(reviewed.attributionReview!.narrowed, 1);

  const failed = await reviewAttribution(draft, facts, async () => { throw new Error('Review timed out'); }, signal);
  assert.deepEqual(failed.paragraphs[0], draft.paragraphs[0]);
  assert.deepEqual(failed.paragraphs[2], draft.paragraphs[2]);
  assert.deepEqual(failed.research?.attribution.findings.map(({ kind }) => kind), ['inference']);
  assert.match(failed.paragraphs[1].text, /Independent citation review was unavailable/);
});

function release(kind: DocumentKind, indicator: Indicator, month: string, value: string): SourceDocument {
  return {
    kind, month, publisher: kind === 'money' ? 'PBOC' : 'NBS',
    title: 'Official report', url: 'https://example.test/' + kind, publishedAt: '2026-11-09',
    fetchedAt: '2026-11-09T01:30:00Z', html: '',
    observations: [{ indicator, month, value, unit: 'percent', frequency: 'year_over_year',
      definition: definitionFor(indicator, month), locator: 'Opening paragraph', excerpt: 'Official reading' }],
  };
}

test('keeps combined periods and uses the last published fixing across non-trading days', () => {
  const activity = parseMacroArticle('activity', 'https://www.stats.gov.cn/', `
    <meta name="ArticleTitle" content="1—2月份国民经济起步有力、开局良好">
    <meta name="PubDate" content="2026-03-16 10:00:00">
    <p>1—2月份，全国固定资产投资（不含农户）52721亿元，同比增长1.8%。</p>
    <p>1—2月份，货物进出口总额77321亿元，同比增长18.3%。其中，出口46178亿元，增长19.2%；进口31143亿元，增长17.1%。</p>`);
  assert.deepEqual(activity.values.map((row) => [row.indicator, row.value, row.periodStart, row.periodEnd]), [
    ['INVESTMENT_YTD', '1.8', '2026-01-01', '2026-02-28'],
    ['EXPORTS_YOY', '19.2', '2026-01-01', '2026-02-28'],
    ['IMPORTS_YOY', '17.1', '2026-01-01', '2026-02-28'],
  ]);
  const [fixing] = parseMarket('parity', 'https://www.chinamoney.com.cn/', JSON.stringify({
    data: { searchlist: ['EUR/CNY', 'USD/CNY'], pageTotal: 1 },
    records: [
      { date: '2026-10-30', values: ['7.901', '6.7138'] },
      { date: '2026-10-29', values: ['7.905', '6.72'] },
    ],
  }));
  assert.deepEqual(fixing.values.map((row) => [row.periodEnd, row.value]), [['2026-10-30', '6.7138']]);
});

test('derives spreads only from aligned periods and available inputs', () => {
  const reading = (indicator: MacroId, value: string, periodStart: string, periodEnd: string, availableAt = periodEnd): MacroReading =>
    ({ indicator, ...macroBasis(indicator), value, periodStart, periodEnd, availableAt, locator: '', excerpt: '', sources: [] });
  const data = [
    reading('BUDGET_REVENUE_YTD', '4.9', '2026-01-01', '2026-10-31', '2026-11-20'),
    reading('BUDGET_SPENDING_YTD', '1', '2026-10-01', '2026-10-31', '2026-11-20'),
    reading('DR007', '1.52', '2026-10-30', '2026-10-30'),
    reading('REPO_7D', '1.4', '2026-10-29', '2026-10-29'),
    reading('CGB_1Y', '1.1714', '2026-10-30', '2026-10-30'),
    reading('CGB_10Y', '1.65', '2026-10-30', '2026-10-30'),
  ];
  const missingPair = macroSnapshot('2026-10', '2026-11-20', data);
  assert.ok(!missingPair.readings.some(({ indicator }) => indicator === 'BUDGET_GAP' || indicator === 'DR007_GAP'));
  const aligned = [...data.filter(({ indicator }) => indicator !== 'BUDGET_SPENDING_YTD'),
    reading('BUDGET_SPENDING_YTD', '1', '2026-01-01', '2026-10-31', '2026-11-20'),
    reading('REPO_7D', '1.4', '2026-10-30', '2026-10-30')];
  assert.ok(macroSnapshot('2026-10', '2026-11-19', aligned).missing.includes('BUDGET_SPENDING_YTD'));
  const result = macroSnapshot('2026-10', '2026-11-20', aligned);
  const value = (id: MacroId) => result.readings.find(({ indicator }) => indicator === id)?.value;
  assert.deepEqual([value('BUDGET_GAP'), value('DR007_GAP'), value('CGB_SLOPE')], ['-3.9', '12', '47.86']);
});

test('computes the signed price spread and compares only an adjacent compatible month', () => {
  const current = [
    release('ppi', 'PPI', '2026-10', '5.7'), release('cpi', 'CPI', '2026-10', '0.7'),
  ];
  const wrongMonth = release('cpi', 'CPI', '2026-09', '0.9');
  assert.equal(buildFacts('prices', '2026-10', [current[0], wrongMonth]), null);
  const October = buildFacts('prices', '2026-10', current)!;
  assert.equal(October.gap, '5');
  assert.equal(October.change, null);
  assert.equal(October.trend.at(-2)?.value, null);

  const previous = [release('ppi', 'PPI', '2026-09', '5.0'), wrongMonth];
  assert.equal(buildFacts('prices', '2026-10', [...current, ...previous])?.change, '0.9');
});

test('keeps the current spread available across a definition break and suppresses the comparison', () => {
  const facts = buildFacts('prices', '2026-01', [
    release('ppi', 'PPI', '2025-12', '-2.1'), release('cpi', 'CPI', '2025-12', '0.7'),
    release('ppi', 'PPI', '2026-01', '-1.4'), release('cpi', 'CPI', '2026-01', '0.2'),
  ])!;
  assert.equal(facts.gap, '-1.6');
  assert.equal(facts.definitionBreak, true);
  assert.equal(facts.change, null);
  assert.equal(facts.signal?.code, 'INSUFFICIENT_HISTORY');
});

test('evaluates the signal in priority order using comparable consecutive readings', () => {
  const month = '2026-10';
  const evaluate = (gap: string, change: string | null, history: (string | null)[] = [], split = false) =>
    evaluateMacroSignal('money', month, gap, change, history.map((value, index) => ({
      value, month: shiftMonth(month, index - history.length + 1),
      definition: value === null ? null : split && index === 0 ? 'Earlier' : 'Current',
    })));
  assert.equal(evaluate('0.4', '0.9').code, 'SIGN_REVERSAL');
  assert.equal(evaluate('0', '-0.4').code, 'STABLE_RANGE');
  assert.equal(evaluate('-2.7', '1.3').direction, 'rising');
  assert.equal(evaluate('-2.7', '1.3').spread, 'narrowing');
  assert.equal(evaluate('-2.7', '0.5').code, 'SIGNIFICANT_ANOMALY');
  assert.equal(evaluate('-2.7', '0.49').code, 'STABLE_RANGE');
  assert.equal(evaluate('-2.7', '0.2', ['-3.3', '-3.1', '-2.9', '-2.7']).code, 'SUSTAINED_TREND');
  assert.equal(evaluate('-2.7', '0.2', [null, '-3.1', '-2.9', '-2.7']).code, 'STABLE_RANGE');
  assert.equal(evaluate('-2.7', '0.2', ['-3.3', '-3.1', '-2.9', '-2.7'], true).code, 'STABLE_RANGE');
  assert.equal(evaluate('-5', null).code, 'EXTREME_DIVERGENCE');
  assert.equal(evaluateMacroSignal('prices', month, '3', null, []).code, 'EXTREME_DIVERGENCE');
});

test('corrects a sourced percentage without filtering dates, points, or scenario numbers', () => {
  const facts = buildFacts('prices', '2026-10', [
    release('ppi', 'PPI', '2026-10', '5.7'), release('cpi', 'CPI', '2026-10', '0.7'),
    { ...release('price-context', 'CPI', '2026-10', '0.7'), observations: [],
      commentary: [{ id: 'CPI_CONTEXT', locator: 'Annual change',
        excerpt: '汽油价格上涨22.4%，影响CPI同比上涨约0.63个百分点。食品价格下降2.9%。' }] },
  ])!;
  const sourceQuote = '汽油价格上涨22.4%';
  const draft = {
    assessment: { text: 'CPI was {{reading:CPI}} in 2026-10.', readingIds: ['CPI'], evidenceIds: ['CPI'] },
    attribution: { findings: [{
      kind: 'official', text: 'Gasoline rose 22.5% and added 0.63 pp.', evidenceIds: ['CPI_CONTEXT'], sourceQuote,
      reportedFigures: [
        { draftValue: '22.5%', evidenceId: 'CPI_CONTEXT', sourceQuote },
        { draftValue: '0.63 pp', evidenceId: 'CPI_CONTEXT', sourceQuote: '影响CPI同比上涨约0.63个百分点' },
      ],
    }] },
    outlook: { condition: 'If oil rises 5% over the next 1–3 months.', implication: 'Inflation pressure may persist.',
      watch: 'Monitor 10-year CGBs.', evidenceIds: ['PPI'] },
  };
  const validate = () => researchInterpretation({ finish_reason: 'stop', message: { content: JSON.stringify(draft) } }, facts);
  const note = validate();
  assert.equal(note.paragraphs[0].text, 'CPI was +0.7% in 2026-10.');
  assert.equal(note.research?.attribution.findings[0].text, 'Gasoline rose 22.4% and added 0.63 pp.');
  assert.match(note.paragraphs[2].text, /5% over the next 1–3 months.*10-year CGBs/);
  assert.deepEqual(note.figureChecks?.map(({ status }) => status), ['corrected', 'located']);

  draft.assessment.text = 'CPI fell 97%.';
  assert.throws(validate, /97% is unsupported/);
  draft.assessment.text = 'CPI was {{reading:CPI}}.';
  draft.attribution.findings[0].text = 'CPI increased 22.5 pp.';
  draft.attribution.findings[0].reportedFigures = [{ draftValue: '22.5 pp', evidenceId: 'CPI_CONTEXT', sourceQuote }];
  assert.throws(validate, /could not be located with its unit/);
  const narrowed = researchInterpretation({ finish_reason: 'stop', message: { content: JSON.stringify(draft) } }, facts, true);
  assert.deepEqual(narrowed.research?.attribution.findings, []);
  assert.match(narrowed.paragraphs[1].text, /available sources did not verify/);
  draft.attribution.findings[0].text = 'The release reported higher gasoline prices.';
  assert.match(validate().paragraphs[1].text, /higher gasoline prices/);

  const withReadingLinks = {
    ...draft,
    assessment: { ...draft.assessment, text: 'CPI was {{reading:CPI}}% and the spread was {{reading:SPREAD}}pp.', evidenceIds: ['PPI'] },
    attribution: { ...draft.attribution, evidenceGap: 'The release reports {{reading:CPI}}, with limited information on demand.' },
    outlook: { ...draft.outlook, watch: 'Compare the next CPI release with {{reading:CPI}}.' },
  };
  const linked = researchInterpretation({ finish_reason: 'stop', message: { content: JSON.stringify(withReadingLinks) } }, facts);
  assert.deepEqual(linked.paragraphs[0].evidenceIds, ['PPI', 'CPI']);
  assert.equal(linked.paragraphs[0].text, 'CPI was +0.7% and the spread was +5.0 pp.');
  assert.deepEqual(linked.research?.attribution.evidenceGapIds, ['CPI']);
  assert.deepEqual(linked.paragraphs[2].evidenceIds, ['PPI', 'CPI']);
  withReadingLinks.outlook.watch = 'Compare the next CPI release with +0.7%.';
  assert.throws(() => researchInterpretation({ finish_reason: 'stop', message: { content: JSON.stringify(withReadingLinks) } }, facts),
    /Verified readings with that value: \{\{reading:CPI\}\}.*2026-10-01 to 2026-10-31.*sources CPI/);
  withReadingLinks.outlook.watch = 'Check {{reading:UNVERIFIED}}.';
  assert.throws(() => researchInterpretation({ finish_reason: 'stop', message: { content: JSON.stringify(withReadingLinks) } }, facts),
    /UNVERIFIED has no verified source/);
});
