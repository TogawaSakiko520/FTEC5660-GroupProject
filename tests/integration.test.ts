import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildFacts } from '../src/domain.ts';
import { macroSnapshot, type MacroId } from '../src/macro.ts';
import { ResearchAgent } from '../src/server/agent.ts';
import { claimAnalysis, enqueueAnalysis, finishAnalysis, recoverExpiredAnalysis } from '../src/server/analysis-jobs.ts';
import { createApp } from '../src/server/app.ts';
import { OfficialCrawler } from '../src/server/crawler.ts';
import { archivePassages } from '../src/server/context.ts';
import { renderMarkdown } from '../src/server/exports.ts';
import type { Chat, ChatMessage, Choice } from '../src/server/deepseek.ts';
import { loadMacroReplay } from '../src/server/macro-crawler.ts';
import { archiveMacro, readMacro } from '../src/server/macro-store.ts';
import { extractDocument, loadReplay, OfficialFetchError } from '../src/server/sources.ts';
import { Store } from '../src/server/store.ts';
import { reportSkill } from '../src/server/skills.ts';
import { ingest, Workflow } from '../src/server/workflow.ts';
import { cleanTestDatabase } from './test-database.ts';

function requestTool(name: string, args: object, id = name): Choice {
  return { finish_reason: 'tool_calls', message: { tool_calls: [
    { id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
  ] } };
}

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, resolve: open };
}

function taskInput(messages: ChatMessage[]) {
  const task = messages.find((message) => message.role === 'user')!;
  assert.equal(task.role, 'user');
  return JSON.parse(task.content) as {
    series: string; month: string; skillId: string; gap: string; signal: { code: string };
    readings: { id: string; evidenceIds: string[] }[];
  };
}

function validDraft(task: ReturnType<typeof taskInput>, gasoline = false): Choice {
  const { id, evidenceIds } = task.readings[0];
  const paragraphs = {
    assessment: { text: 'The releases establish the headline picture.', readingIds: [id], evidenceIds },
    attribution: gasoline ? { findings: [{
      kind: 'official', text: 'Gasoline prices rose 22.5% YoY.', evidenceIds: ['CPI_CONTEXT'], sourceQuote: '汽油价格上涨22.4%',
      reportedFigures: [{ draftValue: '22.5%', evidenceId: 'CPI_CONTEXT', sourceQuote: '汽油价格上涨22.4%' }],
    }] } : { findings: [], evidenceGap: 'The releases provide limited detail on the drivers.' },
    outlook: { condition: 'If the same divergence persists.', implication: 'Price transmission may remain uneven.',
      watch: 'Monitor the next release over the next 1–3 months.', evidenceIds },
  };
  return { finish_reason: 'stop', message: { content: JSON.stringify(paragraphs) } };
}

test('collects a missing official reading, loads report skills, and executes bounded evidence tools', async () => {
  const store = new Store(await cleanTestDatabase());
  try {
    const documents = (await loadReplay('2026-10', 'complete')).filter(({ month }) => month >= '2026-08');
    const expected = { '2026-08': ['3', '-3.4'], '2026-09': ['4.1', '-4'], '2026-10': ['5', '-2.7'] };
    for (const [month, [price, money]] of Object.entries(expected)) {
      assert.equal(buildFacts('prices', month, documents)?.gap, price);
      assert.equal(buildFacts('money', month, documents)?.gap, money);
    }
    const quarterly = documents.find((doc) => doc.month === '2026-09' && doc.kind === 'money')!;
    assert.match(quarterly.title, /前三季度/);
    assert.deepEqual(quarterly.observations.map((item) => [item.indicator, item.value]), [['M1', '3.2'], ['M2', '7.2']]);
    const octoberPpi = documents.find((doc) => doc.month === '2026-10' && doc.kind === 'ppi')!;
    let checksNbs = 0;
    let ppiRequests = 0;
    const retryStarted = gate();
    const releaseRetry = gate();
    const analysisStarted = gate();
    const releaseAnalysis = gate();
    const crawler = new OfficialCrawler(async (publisher) => {
      if (publisher === 'NBS') checksNbs += 1;
      return { candidates: documents.filter((doc) => doc.publisher === publisher)
        .map((doc) => ({ ...doc, referenceMonth: doc.month })), errors: [], listsChecked: 1 };
    }, async (url) => {
      if (url === octoberPpi.url) {
        ppiRequests++;
        if (ppiRequests === 1) throw new OfficialFetchError('The official request timed out.', true);
        if (ppiRequests === 2) {
          retryStarted.resolve();
          await releaseRetry.promise;
        }
      }
      return documents.find((doc) => doc.url === url)!.html;
    });
    const valid = 'https://www.pbc.gov.cn/policy/official.html';
    const future = 'https://www.pbc.gov.cn/policy/future.html';
    const offsite = 'https://example.test/policy/other.html';
    const fetched: string[] = [];
    const loaded = new Set<string>();
    let attributionRepairs = 0;
    let attributionReviews = 0;
    const chat: Chat = async (messages, { force, finish, tools } = {}) => {
      if (messages[0].content?.startsWith('You are an independent evidence editor')) {
        attributionReviews++;
        assert.deepEqual(messages.map(({ role }) => role), ['system', 'user']);
        assert.equal(finish, true);
        assert.equal(tools, undefined);
        const input = JSON.parse(messages[1].content!);
        assert.deepEqual(Object.keys(input).sort(), ['findings', 'month']);
        assert.deepEqual(Object.keys(input.findings[0]).sort(), ['index', 'sources', 'text']);
        assert.equal(input.findings[0].text, 'Gasoline prices rose 22.4% YoY.');
        return { finish_reason: 'stop', message: { content: JSON.stringify({ reviews: [{
          index: 0, verdict: 'supported', evidenceId: 'CPI_CONTEXT', sourceQuote: '汽油价格上涨22.4%',
        }] }) } };
      }
      const input = taskInput(messages);
      if (messages[0].content?.startsWith('Write only the attribution section')) {
        attributionRepairs++;
        const draft = validDraft({ ...input, readings: [{ id: 'PPI', evidenceIds: ['PPI'] }] }, true);
        return { finish_reason: 'stop', message: { content: JSON.stringify(JSON.parse(draft.message.content!).attribution) } };
      }
      if (force) {
        assert.equal(force, 'load_skill');
        loaded.add(input.skillId);
        const step = requestTool('load_skill', { id: input.skillId });
        if (input.series === 'prices' && input.month === '2026-10') {
          analysisStarted.resolve();
          await releaseAnalysis.promise;
          step.message.tool_calls!.push(...requestTool('search_evidence', { passageId: 'CPI_CONTEXT' }, 'premature').message.tool_calls!);
        }
        return step;
      }
      const price = input.series === 'prices' && input.month === '2026-10';
      const money = input.series === 'money' && input.month === '2026-10';
      if (price) {
        assert.equal(input.gap, '5');
        assert.equal(input.signal.code, 'SIGNIFICANT_ANOMALY');
        const count = messages.filter((message) => message.role === 'tool' && message.tool_call_id !== 'premature').length;
        if (count === 1) return requestTool('search_evidence', { passageId: 'CPI_CONTEXT' });
        if (count === 2) return requestTool('lookup_official_context', { topic: 'policy_context', publisher: 'PBOC' });
        assert.equal(finish, true);
      }
      if (money) {
        const count = messages.filter(({ role }) => role === 'tool').length;
        if (count === 1) return requestTool('get_readings', { group: 'Money and credit' });
        if (count === 2) return requestTool('lookup_official_context', { topic: 'release_drivers', publisher: 'PBOC' });
        const credit = messages.find((message) => message.role === 'tool' && message.tool_call_id === 'get_readings');
        assert.ok(credit?.role === 'tool');
        assert.ok(JSON.parse(credit.content).readings.some((reading: { indicator: string; value: string }) =>
          reading.indicator === 'TSF_YOY' && reading.value === '7.2'));
      }
      const draft = validDraft(input, price);
      if (price) {
        const output = JSON.parse(draft.message.content!);
        output.attribution.findings.push({ kind: 'inference', text: 'An unsupported figure was 99%.', evidenceIds: ['CPI_CONTEXT'] });
        draft.message.content = JSON.stringify(output);
      }
      return draft;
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
    const workflow = new Workflow(store, agent, { check: async () => ({ releases: [], checks: [] }) },
      () => new Date('2026-11-19T12:00:00Z'));
    const running = workflow.check();
    try {
      await Promise.race([retryStarted.promise, running.then(() => assert.fail('The targeted retry did not start.'))]);
      assert.equal(workflow.check(true), running);
      const october = workflow.collectionProgress.find(({ publisher }) => publisher === 'NBS')!.items
        .filter(({ month }) => month === '2026-10');
      assert.deepEqual(october.map(({ indicator, state }) => [indicator, state]), [['CPI', 'verified'], ['PPI', 'retrying']]);
      assert.ok((await store.documents('live')).some(({ month, kind }) => month === '2026-10' && kind === 'cpi'));
      releaseRetry.resolve();
      await Promise.race([analysisStarted.promise, running.then(() => assert.fail('October analysis did not start.'))]);
      assert.equal(workflow.analyzing, true);
      assert.deepEqual(workflow.collectionProgress, []);
      assert.ok((await store.checks()).some(({ collection }) => collection?.items.some(
        ({ indicator, month, state }) => indicator === 'PPI' && month === '2026-10' && state === 'verified')));
    } finally {
      releaseRetry.resolve();
      releaseAnalysis.resolve();
    }
    const first = await running;
    assert.deepEqual(first, { documents: documents.filter((doc) => doc.month >= '2026-09').length, drafts: 5 });
    assert.equal(checksNbs, 1);
    assert.equal(ppiRequests, 2);
    assert.deepEqual(new Set(fetched), new Set([future, valid]));
    const checks = (await store.checks()).flatMap(({ activity }) => activity ?? []);
    assert.ok(checks.some(({ tool, sourceIds }) => tool === 'collect_official_releases' && sourceIds.includes('PPI')));
    assert.ok(checks.every(({ tool }) => tool === 'collect_official_releases'));
    assert.deepEqual(await workflow.check(), { documents: 0, drafts: 0 });

    const price = (await store.releases('live')).find((row) => row.month === '2026-10' && row.series === 'prices')!;
    const original = (await store.note(price.noteId!)).current;
    assert.equal(original.interpretation.method, 'DeepSeek');
    assert.equal(attributionRepairs, 1);
    assert.equal(attributionReviews, 1);
    assert.equal(original.interpretation.research?.attribution.findings[0].text, 'Gasoline prices rose 22.4% YoY.');
    assert.equal(original.interpretation.research?.attribution.findings[0].supportingQuote?.evidenceId, 'CPI_CONTEXT');
    assert.equal(original.interpretation.attributionReview?.retained, 1);
    assert.ok(original.interpretation.activity?.some(({ tool }) => tool === 'lookup_official_context'));
    assert.ok(original.interpretation.activity?.every(({ month }) => month === '2026-10'));
    const money = (await store.releases('live')).find((row) => row.month === '2026-10' && row.series === 'money')!;
    const moneyActivity = (await store.note(money.noteId!)).current.interpretation.activity;
    assert.ok(moneyActivity?.some(({ tool, result }) => tool === 'lookup_official_context' && result === 'No verified matching passage.'));
    assert.ok(moneyActivity?.some(({ tool, sourceIds }) => tool === 'get_readings' && sourceIds.includes('MACRO_TSF_YOY')));
    assert.equal(original.facts.evidence.find(({ id }) => id === 'PBOC_POLICY')?.url, valid);

    await archiveMacro(store, 'live', await loadMacroReplay('2026-10'));
    await ingest(store, 'live', [], { agent, macro: { asOf: '2026-11-20T16:30:00+08:00', reviewMonths: ['2026-10'] } });
    assert.deepEqual(loaded, new Set(['price-flash', 'money-flash', 'macro-monthly']));
    assert.equal((await store.currentNotes('live')).find(({ series }) => series === 'macro')?.method, 'DeepSeek');

    const cpi = documents.find((doc) => doc.month === '2026-10' && doc.kind === 'cpi')!;
    const sourceWithWrongMonth = cpi.html.replace(/2026年10月份居民消费价格/g, '2026年11月份居民消费价格');
    assert.throws(() => extractDocument(cpi, sourceWithWrongMonth), /Missing or conflicting/);
  } finally { await store.pool.end(); }
});

test('waits for undiscovered readings and records parsing problems without retrying the page', async () => {
  const [cpi] = (await loadReplay('2026-10', 'complete')).filter(({ month, kind }) => month === '2026-10' && kind === 'cpi');
  let reads = 0;
  const crawler = new OfficialCrawler(async () => ({
    candidates: [{ kind: 'cpi', url: cpi.url, referenceMonth: cpi.month }], errors: [], listsChecked: 1,
  }), async () => {
    reads++;
    return '<html><title>Bad reader fixture</title></html>';
  });
  const result = await crawler.collect('NBS', {
    months: [cpi.month], known: [], progress: () => {}, archive: async () => { throw new Error('Invalid data must not be saved.'); },
  });
  assert.equal(reads, 1);
  assert.deepEqual(result.result.collection?.items.map(({ indicator, state, stage }) => [indicator, state, stage]),
    [['CPI', 'needs-review', 'parse'], ['PPI', 'waiting', 'list']]);
});

test('replays a newly archived month offline and excludes a correction confirmed after its cutoff', async (context) => {
  const databaseUrl = await cleanTestDatabase();
  const store = new Store(databaseUrl);
  context.after(() => store.pool.end());
  const month = '2026-11';
  const documents = (await loadReplay('2026-10', 'complete'))
    .filter((doc) => doc.month === '2026-10' && doc.kind !== 'price-context')
    .map((doc) => ({
      ...doc, month, publishedAt: doc.kind === 'money' ? '2026-12-14T17:00:00+08:00' : '2026-12-09T09:30:00+08:00',
      fetchedAt: '2026-12-15T00:00:00Z',
      observations: doc.observations.map((reading) => ({ ...reading, month })),
    }));
  const cpi = documents.find(({ kind }) => kind === 'cpi')!;
  await store.storeBatch('live', [...documents, {
    ...cpi, availableAt: '2027-01-03T00:00:00+08:00',
    observations: cpi.observations.map((reading) => ({ ...reading, value: '9.9' })),
  }], []);
  const app = await createApp({
    databaseUrl, scheduled: false,
    workflow: (db) => new Workflow(db, new ResearchAgent({
      crawler: new OfficialCrawler(async () => assert.fail('Replay must use the saved archive')),
      chat: async () => assert.fail('Historical replay must run offline'),
    }), { check: async () => assert.fail('Replay must not collect live market data') },
    () => new Date('2027-01-03T08:00:00Z')),
  });
  context.after(() => app.close());
  const catalog = await app.inject('/api/releases');
  assert.equal(catalog.json().replayMonths[0], month);
  const endpoint = '/api/replays?month=' + month;
  assert.equal((await app.inject(endpoint)).json().loaded, false);
  const run = () => app.inject({ method: 'POST', url: '/api/replays', payload: { month, step: 'complete' } });
  const first = await run();
  assert.equal(first.statusCode, 200, first.body);
  const saved = (await app.inject(endpoint)).json();
  assert.equal(saved.loaded, true);
  assert.deepEqual(saved.rows.filter(({ noteId }: { noteId: number | null }) => noteId)
    .map(({ series, gap }: { series: string; gap: string }) => [series, gap]).sort(),
  [['money', '-2.7'], ['prices', '5']]);
  const archive = await store.documents('replay', true);
  assert.equal(archive.find((doc) => doc.month === month && doc.kind === 'cpi')?.url, cpi.url);
  assert.ok(archive.every((doc) => doc.observations.every(({ value }) => value !== '9.9')));
  assert.equal((await run()).json().drafts, 0);
});

test('records only readings collected in the latest source check', async () => {
  const store = new Store(await cleanTestDatabase());
  const month = '2026-10';
  try {
    const [cpi] = (await loadReplay(month, 'complete')).filter((doc) => doc.month === month && doc.kind === 'cpi');
    const fiscal = (await loadMacroReplay(month)).find(({ kind, values }) => kind === 'fiscal'
      && values.some(({ periodEnd }) => periodEnd.startsWith(month)))!;
    let noNewReadings = false;
    const crawler = new OfficialCrawler(async (publisher) => ({
      candidates: publisher === 'NBS' && !noNewReadings ? [{ kind: 'cpi', url: cpi.url, referenceMonth: month }] : [],
      errors: [], listsChecked: 1,
    }), async () => cpi.html);
    const workflow = new Workflow(store, new ResearchAgent({ crawler }), {
      check: async () => ({
        releases: noNewReadings ? [] : [fiscal],
        checks: [{ publisher: 'MOF', checkedAt: new Date().toISOString(), articles: noNewReadings ? 0 : 1,
          errors: [], collection: { state: 'complete', items: [] } }],
      }),
    }, () => new Date('2026-11-21T00:00:00Z'));

    await workflow.check(true);
    const checks = await store.checks();
    assert.deepEqual(checks.find(({ publisher }) => publisher === 'NBS')?.collection?.readings, [{
      indicator: 'CPI', value: '0.7', periodStart: '2026-10-01', periodEnd: '2026-10-31', url: cpi.url,
    }]);
    assert.ok(checks.find(({ publisher }) => publisher === 'MOF')?.collection?.readings?.some((reading) =>
      reading.indicator === 'BUDGET_REVENUE_YTD' && reading.value === '4.9'
      && reading.periodStart === '2026-01-01' && reading.periodEnd === '2026-10-31'));

    noNewReadings = true;
    await workflow.check(true);
    const next = await store.checks();
    const nbs = next.find(({ publisher }) => publisher === 'NBS')?.collection;
    assert.deepEqual(nbs?.readings, []);
    assert.ok(nbs?.items.some((item) => item.indicator === 'CPI' && item.value === '0.7' && item.previouslySaved));
    assert.deepEqual(next.find(({ publisher }) => publisher === 'MOF')?.collection?.readings, []);
    assert.ok((await readMacro(store, 'live')).some(({ indicator }) => indicator === 'BUDGET_REVENUE_YTD'));
  } finally { await store.pool.end(); }
});

test('waits for model configuration without spending an attempt and publishes one linked interpretation after restart', async (test) => {
  const url = await cleanTestDatabase();
  let store = new Store(url);
  test.mock.method(ResearchAgent.prototype, 'write', async () => { throw new Error('An unconfigured agent must not be called.'); });
  const missingKey = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  try {
    const now = () => new Date('2026-11-10T04:00:00Z');
    const docs = (await loadReplay('2026-10', 'complete')).filter((doc) => doc.month === '2026-10' && doc.kind !== 'money');
    assert.equal((await ingest(store, 'live', docs, { now })).drafts, 1);
    const { noteId } = (await store.releases('live')).find(({ series }) => series === 'prices')!;
    const before = await store.note(noteId!);
    assert.equal(before.current.analysisState, 'awaiting-configuration');
    assert.equal(before.current.interpretation.method, 'Data version');
    assert.match(renderMarkdown(before), /## Analysis status\n\nAnalysis will start when the DeepSeek API key is configured/);
    assert.equal((await ingest(store, 'live', [], { now })).drafts, 0);
    assert.deepEqual((await store.pool.query('SELECT claim, failures FROM analysis_jobs')).rows, [{ claim: 0, failures: 0 }]);

    await store.pool.end();
    store = new Store(url);
    test.mock.restoreAll();
    const agent = new ResearchAgent({ chat: async (messages, { force, tools } = {}) => {
      const task = taskInput(messages);
      if (force) return requestTool('load_skill', { id: task.skillId });
      assert.ok(!tools?.some(({ function: entry }) => entry.name === 'lookup_official_context'));
      return validDraft(task);
    } });
    assert.equal((await ingest(store, 'live', [], { agent, now })).drafts, 1);
    const history = await store.note(noteId!);
    assert.equal(history.current.publicationReason, 'analysis-update');
    assert.equal(history.current.interpretation.paragraphs.length, 3);
    assert.equal(history.history.length, 2);
    const old = (await store.note(noteId!, before.current.id)).current;
    assert.deepEqual(old.facts, before.current.facts);
    assert.equal(old.analysisVersionId, history.current.id);
    assert.equal((await ingest(store, 'live', [], { agent, now })).drafts, 0);
    assert.deepEqual((await store.pool.query('SELECT claim, failures FROM analysis_jobs')).rows, [{ claim: 1, failures: 0 }]);
  } finally {
    if (missingKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = missingKey;
    await store.pool.end();
  }
});

test('publishes data on timeout, resumes the frozen job after restart, and versions same-date corrections', async () => {
  const url = await cleanTestDatabase();
  let store = new Store(url);
  const month = '2026-10';
  try {
    const all = await loadReplay(month, 'complete');
    const docs = all.filter((doc) => doc.month === month && doc.kind !== 'money');
    let now = new Date('2026-11-10T04:00:00Z');
    const clock = () => now;
    const failure = new ResearchAgent({ chat: async () => { throw new Error('Model timeout'); } });
    assert.deepEqual(await ingest(store, 'live', docs, { agent: failure, now: clock }), { documents: 3, drafts: 1 });
    const price = (await store.releases('live')).find(({ series }) => series === 'prices')!;
    const initial = (await store.note(price.noteId!)).current;
    assert.equal(initial.interpretation.method, 'Data version');
    assert.equal(initial.analysisState, 'pending');
    assert.match(renderMarkdown(await store.note(price.noteId!)), /Verified data[\s\S]*\+5\.0 pp[\s\S]*awaiting a retry/);
    assert.deepEqual(await ingest(store, 'live', [], { agent: failure, now: clock }), { documents: 0, drafts: 0 });

    await archivePassages(store, 'live', [{ html: '<p>Later-discovered official commentary.</p>', evidence: {
      id: 'LATE_CONTEXT', kind: 'commentary', month, publisher: 'NBS', url: 'https://www.stats.gov.cn/late.html',
      title: 'Later-discovered commentary', publishedAt: '2026-11-08', locator: 'Opening paragraph', excerpt: 'Later-discovered commentary.',
    } }]);
    await store.pool.end();
    store = new Store(url);
    let retryRequests = 0;
    const recovered = new ResearchAgent({ chat: async (messages, { force, tools } = {}) => {
      const task = taskInput(messages);
      if (force) return requestTool('load_skill', { id: task.skillId });
      if (!messages.some((message) => message.role === 'tool' && message.tool_call_id === 'search_evidence')) {
        if (task.series === 'prices') {
          retryRequests++;
          assert.ok(!tools?.some(({ function: entry }) => entry.name === 'lookup_official_context'));
        }
        return requestTool('search_evidence', { topic: 'release_drivers' });
      }
      if (task.series === 'prices') assert.ok(!JSON.stringify(messages).includes('LATE_CONTEXT'));
      return validDraft(task);
    } });
    now = new Date('2026-11-10T04:05:00Z');
    const results = await Promise.all([
      ingest(store, 'live', [], { agent: recovered, now: clock }),
      ingest(store, 'live', [], { agent: recovered, now: clock }),
    ]);
    assert.equal(results.reduce((sum, { drafts }) => sum + drafts, 0), 1);
    const updated = await store.note(price.noteId!);
    assert.equal(updated.current.number, 2);
    assert.equal(updated.current.publicationReason, 'analysis-update');
    assert.equal(updated.current.interpretation.method, 'DeepSeek');
    assert.equal(retryRequests, 1);
    await store.review(updated.id, updated.current.id, updated.current.revision);

    const cpi = docs.find((doc) => doc.kind === 'cpi')!;
    now = new Date('2026-11-20T09:00:00Z');
    let repairAttempts = 0;
    const invalid = new ResearchAgent({ chat: async (messages, { force } = {}) => {
      if (force) return requestTool('load_skill', { id: taskInput(messages).skillId });
      if (messages.filter(({ role }) => role === 'user').length > 1) repairAttempts++;
      return { finish_reason: 'stop', message: { content: '{"invalid":true}' } };
    } });
    const revised = { ...cpi, fetchedAt: now.toISOString(),
      observations: [{ ...cpi.observations[0], value: '0.8', excerpt: 'Simulated official correction.' }] };
    assert.deepEqual(await ingest(store, 'live', [revised], { agent: invalid, now: clock }), { documents: 1, drafts: 1 });
    const correction = (await store.note(price.noteId!)).current;
    assert.equal(correction.publicationReason, 'correction');
    assert.equal(correction.facts.series, 'prices');
    assert.equal(correction.facts.gap, '4.9');
    assert.equal(correction.interpretation.method, 'Data version');
    assert.ok(!correction.facts.evidence.some(({ id }) => id === 'LATE_CONTEXT'));
    const old = (await store.note(price.noteId!, initial.id)).current;
    assert.equal(old.facts.series, 'prices');
    assert.equal(old.facts.gap, '5');
    assert.notEqual(old.facts.evidence.find(({ id }) => id === 'CPI')?.releaseId,
      correction.facts.evidence.find(({ id }) => id === 'CPI')?.releaseId);
    assert.ok((await store.note(price.noteId!, updated.current.id)).current.approvedAt);

    await archiveMacro(store, 'live', await loadMacroReplay(month));
    await ingest(store, 'live', all.filter((doc) => doc.kind === 'money' && doc.month === month), {
      agent: recovered, now: clock, macro: { asOf: now.toISOString(), reviewMonths: [month] },
    });
    const review = (await store.currentNotes('live')).find(({ series }) => series === 'macro')!;
    assert.ok(review.facts.evidence.some(({ id }) => id === 'LATE_CONTEXT'));
    for (const minute of ['05', '15', '30']) {
      now = new Date('2026-11-20T09:' + minute + ':00Z');
      assert.deepEqual(await ingest(store, 'live', [], { agent: invalid, now: clock }), { documents: 0, drafts: 0 });
    }
    assert.equal(repairAttempts, 3);
    assert.equal((await store.note(price.noteId!)).current.analysisState, 'unavailable');
    assert.equal((await store.note(price.noteId!)).history.length, 3);
  } finally { await store.pool.end(); }
});

test('limits started attempts across expired leases and never republishes the data version', async () => {
  const store = new Store(await cleanTestDatabase());
  const at = (minutes: string) => new Date('2026-11-16T00:' + minutes + ':00Z');
  try {
    const facts = buildFacts('prices', '2026-10', await loadReplay('2026-10', 'complete'))!;
    await enqueueAnalysis(store, 'live', { facts, evidence_pool: [], skill: await reportSkill('prices'),
      activity: [], reason: 'initial' });
    const [first] = await claimAnalysis(store, 'live', at('00'));
    assert.equal(first.claim, 1);
    assert.equal(await recoverExpiredAnalysis(store, 'live', at('02')), 1);
    assert.equal(await finishAnalysis(store, first, {
      facts, pool: [], activity: [], generationMs: 0, error: 'Late result', retryable: true,
    }, at('02')), 0);
    assert.deepEqual(await claimAnalysis(store, 'live', at('06')), []);
    const [second] = await claimAnalysis(store, 'live', at('07'));
    assert.equal(second.claim, 2);
    assert.equal(await recoverExpiredAnalysis(store, 'live', at('09')), 0);
    assert.deepEqual(await claimAnalysis(store, 'live', at('16')), []);
    const [third] = await claimAnalysis(store, 'live', at('17'));
    assert.equal(third.claim, 3);
    assert.equal(await recoverExpiredAnalysis(store, 'live', at('19')), 0);
    assert.deepEqual(await claimAnalysis(store, 'live', at('40')), []);
    const [row] = await store.currentNotes('live');
    const note = await store.note(row.id);
    assert.equal(note.history.length, 1);
    assert.equal(note.current.analysisState, 'unavailable');
  } finally { await store.pool.end(); }
});

test('publishes one October trend coverage update and repeats replay stages from the selected archive', async () => {
  const store = new Store(await cleanTestDatabase());
  const month = '2026-10';
  try {
    const all = await loadReplay(month, 'complete');
    await ingest(store, 'replay', all.filter((doc) => doc.month >= '2026-08'));
    const earlier = (await store.releases('replay')).filter((row) => row.month === month);
    const workflow = new Workflow(store);
    const replay = await workflow.replay(month, 'complete');
    assert.equal(replay.rows.length, 2);
    assert.ok((await store.currentNotes('replay')).every(({ period }) => period >= '2026-08'));
    for (const row of earlier) {
      const note = await store.note(row.noteId!);
      const facts = note.current.facts;
      assert.notEqual(facts.series, 'macro');
      if (facts.series === 'macro') assert.fail('Expected a flash report.');
      assert.equal(note.current.publicationReason, 'coverage');
      assert.equal(note.history[0].summary, 'Trend coverage: 3 to 6 months');
      assert.equal(note.history.length, 2);
      assert.deepEqual(facts.trend.map(({ value }) => value),
        row.series === 'prices' ? ['2.7', '3.1', '3', '3', '4.1', '5'] : ['-3.1', '-4', '-3.7', '-3.4', '-4', '-2.7']);
      assert.ok(facts.trend.every(({ sources }) => sources?.length === 2));
      const old = (await store.note(row.noteId!, note.history[1].id)).current.facts;
      assert.ok(old.series !== 'macro' && old.trend.filter(({ value }) => value !== null).length === 3);
    }
    const staged = await workflow.replay(month, 'cpi-only');
    assert.deepEqual(staged.rows.map(({ available, noteId }) => ({ available, noteId })), [{ available: ['CPI'], noteId: null }]);
    assert.deepEqual(staged.checks.find(({ publisher }) => publisher === 'NBS')?.collection?.readings?.map(({ indicator }) => indicator), ['CPI']);
    assert.equal((await workflow.replay(month, 'complete')).drafts, 0);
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
