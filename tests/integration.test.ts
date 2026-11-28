import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildFacts } from '../src/domain.ts';
import { extractDocument, loadReplay } from '../src/server/sources.ts';
import { Store } from '../src/server/store.ts';
import { ingest } from '../src/server/workflow.ts';
import { cleanTestDatabase } from './test-database.ts';

test('parses official monthly and quarterly data, persists revisions, and falls back on invalid model citations', async () => {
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

    function invalidWriter() {
      return Promise.resolve({ method: 'DeepSeek' as const, paragraphs: [{ text: 'Unsupported context.', evidenceIds: ['UNKNOWN'] }] });
    }
    assert.equal((await ingest(store, 'live', documents, invalidWriter)).drafts, 6);
    assert.deepEqual(await ingest(store, 'live', documents, invalidWriter), { documents: 0, drafts: 0 });

    const price = (await store.releases('live')).find((row) => row.month === '2026-10' && row.series === 'prices')!;
    const original = (await store.note(price.noteId!)).current;
    assert.equal(original.interpretation.method, 'Template-generated');
    await store.review(price.noteId!, original.id, original.revision);
    const cpi = documents.find((doc) => doc.month === '2026-10' && doc.kind === 'cpi')!;
    const revised = {
      ...cpi,
      observations: [{ ...cpi.observations[0], value: '0.8', excerpt: 'Simulated official correction for testing.' }],
    };
    assert.deepEqual(await ingest(store, 'live', [revised], invalidWriter), { documents: 1, drafts: 1 });
    const note = await store.note(price.noteId!);
    assert.equal(note.current.number, 2);
    assert.equal(note.current.facts.gap, '4.9');
    assert.equal(note.current.approvedAt, null);
    assert.equal((await store.note(price.noteId!, original.id)).current.facts.gap, '5');
    assert.ok((await store.note(price.noteId!, original.id)).current.approvedAt);
    await assert.rejects(store.review(price.noteId!, original.id, original.revision), { status: 409 });
    assert.deepEqual(await store.releases('replay'), []);

    const sourceWithWrongMonth = cpi.html.replace(/2026年10月份居民消费价格/g, '2026年11月份居民消费价格');
    assert.throws(() => extractDocument(cpi, sourceWithWrongMonth), /Missing or conflicting/);
  } finally { await store.pool.end(); }
});
