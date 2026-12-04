import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildFacts } from '../src/domain.ts';
import { macroSnapshot, type MacroId } from '../src/macro.ts';
import { ResearchAgent } from '../src/server/agent.ts';
import { OfficialCrawler } from '../src/server/crawler.ts';
import type { Chat } from '../src/server/deepseek.ts';
import { loadMacroReplay } from '../src/server/macro-crawler.ts';
import { archiveMacro, readMacro } from '../src/server/macro-store.ts';
import { extractDocument, loadReplay } from '../src/server/sources.ts';
import { Store } from '../src/server/store.ts';
import { ingest, Workflow } from '../src/server/workflow.ts';
import { cleanTestDatabase } from './test-database.ts';

test('fills a missing official release through the Agent, records context, and versions corrected inputs', async () => {
  const store = new Store(await cleanTestDatabase());
  try {
    const documents = await loadReplay('2026-10', 'complete');
    const expected = {
      '2026-08': ['3', '-3.4'],
      '2026-09': ['4.1', '-4'],
      '2026-10': ['5', '-2.7'],
    };
    for (const [month, [price, money]] of Object.entries(expected)) {
      assert.equal(buildFacts('prices', month, documents)?.gap, price);
      assert.equal(buildFacts('money', month, documents)?.gap, money);
    }
    const quarterly = documents.find((doc) => doc.month === '2026-09' && doc.kind === 'money')!;
    assert.match(quarterly.title, /前三季度/);
    assert.deepEqual(quarterly.observations.map((item) => [item.indicator, item.value]), [['M1', '3.2'], ['M2', '7.2']]);

    const octoberPpi = documents.find((doc) => doc.month === '2026-10' && doc.kind === 'ppi')!;
    let checksNbs = 0;
    const crawler = new OfficialCrawler(async (publisher) => {
      if (publisher === 'NBS') checksNbs += 1;
      return documents.filter((doc) => doc.publisher === publisher && (checksNbs !== 1 || doc !== octoberPpi));
    }, async (url) => documents.find((doc) => doc.url === url)!.html);
    const valid = 'https://www.pbc.gov.cn/policy/official.html';
    const future = 'https://www.pbc.gov.cn/policy/future.html';
    const offsite = 'https://example.test/policy/other.html';
    const fetched: string[] = [];
    const chat: Chat = async (messages, { tools, finish } = {}) => {
      const input = JSON.parse(messages.findLast(({ role }) => role === 'user')!.content!);
      if (tools?.[0].function.name === 'crawl_official_releases') {
        assert.deepEqual(input.missing, ['PPI']);
        const call = (publisher: string) => ({ id: publisher, type: 'function' as const,
          function: { name: 'crawl_official_releases', arguments: JSON.stringify({ publisher, month: input.month }) } });
        return { finish_reason: 'tool_calls', message: { tool_calls: [call('PBOC'), call('NBS')] } };
      }
      const price = input.series === 'prices' && input.month === '2026-10';
      const money = input.series === 'money' && input.month === '2026-10';
      if ((price || money) && !finish) {
        if (price) {
          assert.equal(input.gap, '5');
          assert.equal(input.signal.code, 'SIGNIFICANT_ANOMALY');
          assert.ok(messages.some((message) => message.role === 'tool' && message.content.includes(octoberPpi.url)));
        }
        const call = (id: string, args: object) => ({
          id, type: 'function' as const, function: { name: 'get_context', arguments: JSON.stringify(args) },
        });
        return { finish_reason: 'tool_calls', message: { tool_calls: [
          call('context', { topic: price ? 'policy_context' : 'release_drivers' }),
          ...(money ? [call('credit', { topic: 'macro_indicators', group: 'Money and credit' })] : []),
        ] } };
      }
      if (money) {
        const credit = messages.find((message) => message.role === 'tool' && message.tool_call_id === 'credit');
        assert.ok(credit?.role === 'tool');
        const payload = JSON.parse(credit.content);
        assert.ok(payload.readings.some((reading: { indicator: string; value: string }) =>
          reading.indicator === 'TSF_YOY' && reading.value === '7.2'));
      }
      const refs = input.series === 'prices' ? ['PPI', 'CPI'] : ['M1', 'M2'];
      const paragraphs = [
        { text: 'The official readings establish the spread.', evidenceIds: refs },
        price ? { text: 'Gasoline prices rose 22.5% YoY.', evidenceIds: ['CPI_CONTEXT', 'PBOC_POLICY'],
          reportedFigures: [{ draftValue: '22.5%', evidenceId: 'CPI_CONTEXT', sourceQuote: '汽油价格上涨22.4%' }] }
          : { text: 'The headline reports establish the direction of the divergence.', evidenceIds: refs },
        { text: 'Over the next 1–3 months, monitor the next report.', evidenceIds: refs },
      ];
      return { finish_reason: 'stop', message: { content: JSON.stringify({ paragraphs }) } };
    };
    const agent = new ResearchAgent({ crawler, chat,
      search: async (query) => query.includes('M1 M2') ? [] : [offsite, future, valid],
      readOfficial: async (url) => {
        fetched.push(url);
        const date = url === future ? '2026-11-10' : '2026-09-20';
        return '<meta name="ArticleTitle" content="中国人民银行货币政策委员会召开例会">'
          + '<meta name="PubDate" content="' + date + '"><div id="zoom"><p>会议研究货币政策和流动性安排。</p></div>';
      },
    });
    const workflow = new Workflow(store, agent, { check: async () => ({ releases: [], checks: [] }) });
    const firstCheck = await workflow.check();
    assert.equal(firstCheck.documents, documents.length);
    assert.equal((await store.releases('live')).filter(({ noteId }) => noteId).length, 6);
    assert.equal(checksNbs, 2);
    assert.deepEqual(new Set(fetched), new Set([future, valid]));
    const checks = await store.checks();
    assert.ok(checks.some(({ activity }) => activity?.some((entry) =>
      entry.tool === 'crawl_official_releases' && entry.sourceIds.includes('PPI'))));
    assert.ok(checks.some(({ activity }) => activity?.some((entry) =>
      entry.tool === 'get_context' && entry.result === 'No matching official evidence was located.')));
    assert.ok(checks.some(({ activity }) => activity?.some((entry) =>
      entry.tool === 'get_context' && entry.sourceIds.includes('MACRO_TSF_YOY'))));
    assert.deepEqual(await workflow.check(), { documents: 0, drafts: 0 });
    assert.equal(checksNbs, 3);

    const price = (await store.releases('live')).find((row) => row.month === '2026-10' && row.series === 'prices')!;
    const original = (await store.note(price.noteId!)).current;
    assert.equal(original.interpretation.method, 'DeepSeek');
    assert.equal(original.interpretation.paragraphs[1].text, 'Gasoline prices rose 22.4% YoY.');
    assert.equal(original.facts.evidence.find(({ id }) => id === 'PBOC_POLICY')?.url, valid);
    await store.review(price.noteId!, original.id, original.revision);
    const cpi = documents.find((doc) => doc.month === '2026-10' && doc.kind === 'cpi')!;
    const revised = {
      ...cpi,
      observations: [{ ...cpi.observations[0], value: '0.8', excerpt: 'Simulated official correction for testing.' }],
    };
    const invalidAgent = new ResearchAgent({ chat: async () => ({
      finish_reason: 'stop', message: { content: JSON.stringify({ paragraphs: Array.from({ length: 3 },
        () => ({ text: 'Unsupported context.', evidenceIds: ['UNKNOWN'] })) }) },
    }) });
    assert.deepEqual(await ingest(store, 'live', [revised], { agent: invalidAgent }), { documents: 1, drafts: 1 });
    const note = await store.note(price.noteId!);
    assert.equal(note.current.number, 2);
    assert.equal(note.current.facts.series, 'prices');
    assert.equal(note.current.facts.gap, '4.9');
    assert.equal(note.current.interpretation.method, 'Template-generated');
    assert.equal(note.current.approvedAt, null);
    const approved = (await store.note(price.noteId!, original.id)).current;
    assert.equal(approved.facts.series, 'prices');
    assert.equal(approved.facts.gap, '5');
    assert.ok(approved.approvedAt);
    await assert.rejects(store.review(price.noteId!, original.id, original.revision), { status: 409 });
    assert.deepEqual(await store.releases('replay'), []);

    const sourceWithWrongMonth = cpi.html.replace(/2026年10月份居民消费价格/g, '2026年11月份居民消费价格');
    assert.throws(() => extractDocument(cpi, sourceWithWrongMonth), /Missing or conflicting/);
  } finally { await store.pool.end(); }
});

test('uses October source availability for first flashes and versions the monthly review on a fiscal correction', async () => {
  const store = new Store(await cleanTestDatabase());
  const month = '2026-10';
  try {
    const releases = await loadMacroReplay(month);
    await archiveMacro(store, 'replay', releases);
    const documents = await loadReplay(month, 'complete');
    const at = (asOf: string) => ({ macro: { asOf, reviewMonths: [month] } });
    await ingest(store, 'replay', documents, at('2026-11-19'));
    const first = await store.currentNotes('replay');
    assert.ok(!first.some(({ series }) => series === 'macro'));
    const price = first.find(({ period, series }) => period === month && series === 'prices')!.facts;
    const money = first.find(({ period, series }) => period === month && series === 'money')!.facts;
    assert.equal(price.series, 'prices');
    assert.equal(money.series, 'money');
    assert.equal(price.gap, '5');
    assert.equal(money.gap, '-2.7');
    assert.ok(price.evidence.some(({ id }) => id === 'FX_RESERVES_CONTEXT'));
    assert.deepEqual(price.macroReadings?.filter(({ indicator }) => ['PMI_ORDERS', 'PMI_INPUTS', 'CFETS_RMB'].includes(indicator))
      .map(({ indicator, value }) => [indicator, value]), [['PMI_ORDERS', '49.4'], ['PMI_INPUTS', '56.8'], ['CFETS_RMB', '103.77']]);
    assert.ok(!price.evidence.some(({ id }) => /TSF|BUDGET|RETAIL/.test(id)));
    assert.ok(money.macroReadings?.some(({ indicator, value }) => indicator === 'TSF_YOY' && value === '7.2'));
    const early = macroSnapshot(month, price.asOf!, await readMacro(store, 'replay'));
    assert.ok(early.missing.includes('TSF_YOY') && early.missing.includes('RETAIL_YOY') && early.missing.includes('BUDGET_REVENUE_YTD'));
    assert.deepEqual(await ingest(store, 'replay', [], at('2026-11-20T16:30:00+08:00')), { documents: 0, drafts: 1 });
    const current = (await store.currentNotes('replay')).find(({ series, period }) => series === 'macro' && period === month)!;
    assert.equal(current.facts.series, 'macro');
    assert.deepEqual(current.facts.missing, []);
    const value = (id: MacroId) => current.facts.series === 'macro'
      ? current.facts.readings.find(({ indicator }) => indicator === id)?.value : undefined;
    assert.deepEqual(['PMI_MANUFACTURING', 'PMI_ACTIVITY', 'RETAIL_YOY', 'TSF_YOY', 'BUDGET_GAP',
      'LPR_1Y', 'CGB_SLOPE', 'REAL_LPR', 'MLF_AMOUNT', 'REPO_7D'].map((id) => value(id as MacroId)),
    ['49.3', '49.7', '0.4', '7.2', '-3.9', '3', '47.86', '2.3', '7000', '1.4']);
    assert.equal(value('MLF_RATE'), undefined);
    const original = (await store.note(current.id)).current;
    assert.equal(original.facts.series, 'macro');
    await store.review(current.id, original.id, original.revision);
    await archiveMacro(store, 'replay', releases);
    assert.deepEqual(await ingest(store, 'replay', [], at('2026-11-20T16:30:00+08:00')), { documents: 0, drafts: 0 });
    const fiscal = releases.find(({ kind }) => kind === 'fiscal')!;
    await archiveMacro(store, 'replay', [{ ...fiscal, publishedAt: '2026-11-21T10:00:00+08:00',
      values: fiscal.values.map((item) => item.indicator === 'BUDGET_SPENDING_YTD'
        ? { ...item, value: '1.1', excerpt: item.excerpt.replace(/增长1(?:\.0)?%/, '增长1.1%') } : item) }]);
    await ingest(store, 'replay', [], at('2026-11-21'));
    const updated = (await store.note(current.id)).current;
    assert.equal(updated.number, 2);
    assert.equal(updated.facts.series, 'macro');
    assert.equal(updated.facts.readings.find(({ indicator }) => indicator === 'BUDGET_GAP')?.value, '-3.8');
    const approved = (await store.note(current.id, original.id)).current;
    assert.ok(approved.approvedAt);
    assert.equal(approved.facts.series, 'macro');
    assert.equal(approved.facts.readings.find(({ indicator }) => indicator === 'BUDGET_GAP')?.value, '-3.9');

    const september = '2026-09';
    await ingest(store, 'replay', [], { macro: { asOf: '2026-10-30', reviewMonths: [september] } });
    assert.ok(!(await store.currentNotes('replay')).some(({ series, period }) => series === 'macro' && period === september));
    await ingest(store, 'replay', [], { macro: { asOf: '2026-10-31', reviewMonths: [september] } });
    const partial = (await store.currentNotes('replay')).find(({ series, period }) => series === 'macro' && period === september)?.facts;
    assert.ok(partial?.series === 'macro' && partial.missing.includes('BUDGET_REVENUE_YTD'));
  } finally { await store.pool.end(); }
});
