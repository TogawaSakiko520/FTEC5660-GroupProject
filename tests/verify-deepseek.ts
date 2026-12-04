import assert from 'node:assert/strict';
import type { ToolActivity } from '../src/domain.ts';
import { ResearchAgent } from '../src/server/agent.ts';
import { OfficialCrawler } from '../src/server/crawler.ts';
import { renderMarkdown } from '../src/server/exports.ts';
import { loadMacroReplay } from '../src/server/macro-crawler.ts';
import { archiveMacro } from '../src/server/macro-store.ts';
import { fetchOfficial, loadReplay, replayArticles } from '../src/server/sources.ts';
import { Store } from '../src/server/store.ts';
import { ingest } from '../src/server/workflow.ts';
import { cleanTestDatabase } from './test-database.ts';

const month = '2026-10';
const candidate = (await replayArticles()).find((item) => item.month === month && item.kind === 'ppi');
if (!candidate) throw new Error('The official October PPI URL is unavailable.');
const store = new Store(await cleanTestDatabase());
try {
  const documents = await loadReplay(month, 'complete');
  const earlier = documents.filter((item) => item.month < month);
  const october = documents.filter((item) => item.month === month && ['cpi', 'price-context'].includes(item.kind));
  const template = new ResearchAgent({ chat: async () => { throw new Error('Historical seed uses the offline template.'); } });
  await archiveMacro(store, 'live', await loadMacroReplay(month));
  await ingest(store, 'live', earlier, { agent: template });

  const savedPpi = documents.find(({ month: period, kind }) => period === month && kind === 'ppi');
  assert.ok(savedPpi);
  let ppiSource = 'the official website';
  const crawler = new OfficialCrawler(async (publisher) =>
    publisher === 'NBS' ? [candidate] : [], async (url, publisher) => {
    try { return await fetchOfficial(url, publisher); }
    catch (error) {
      ppiSource = 'the archived official response after a network error';
      console.warn('NBS request failed: ' + (error instanceof Error ? error.message : String(error)));
      return savedPpi.html;
    }
  });
  const agent = new ResearchAgent({ crawler });
  const activity: ToolActivity[] = [];
  const flashStarted = performance.now();
  await ingest(store, 'live', october, { agent, record: (entry) => activity.push(entry) });
  const flashElapsed = Math.round(performance.now() - flashStarted);
  const release = (await store.releases('live')).find((row) => row.series === 'prices' && row.month === month);
  assert.ok(release?.noteId, 'The official PPI reading is still missing. ' + JSON.stringify(activity));
  const note = await store.note(release.noteId);
  const { facts, interpretation } = note.current;
  assert.equal(facts.series, 'prices');
  assert.equal(interpretation.method, 'DeepSeek', interpretation.fallbackReason);
  assert.equal(interpretation.paragraphs.length, 3);
  assert.equal(facts.gap, '5');
  assert.equal(facts.change, '0.9');
  assert.ok(interpretation.activity?.some(({ tool, sourceIds }) => tool === 'crawl_official_releases' && sourceIds.includes('PPI')));
  assert.ok(facts.macroReadings?.some(({ indicator }) => indicator === 'CFETS_RMB'));
  assert.ok(interpretation.paragraphs.some(({ evidenceIds }) => evidenceIds.some((id) => /^MACRO_PMI_|^MACRO_CFETS_|^FX_RESERVES_/.test(id))));
  assert.match(renderMarkdown(note), /Research version 1.*Agent-generated/);
  console.log('October Price Flash saved in ' + flashElapsed + ' ms with PPI from ' + ppiSource + '. Draft: ' + interpretation.generationMs + ' ms.');
  for (const { text, evidenceIds } of interpretation.paragraphs) console.log(text + ' [' + evidenceIds.join(', ') + ']');

  const reviewStarted = performance.now();
  await ingest(store, 'live', documents.filter((item) => item.month === month && item.kind === 'money'), {
    agent, macro: { asOf: '2026-11-20T16:30:00+08:00', reviewMonths: [month] },
  });
  const reviewElapsed = Math.round(performance.now() - reviewStarted);
  const row = (await store.currentNotes('live')).find(({ series, period }) => series === 'macro' && period === month);
  assert.ok(row, 'The complete October monthly review is missing.');
  const monthlyReview = (await store.note(row.id)).current;
  assert.equal(monthlyReview.facts.series, 'macro');
  assert.equal(monthlyReview.interpretation.method, 'DeepSeek', monthlyReview.interpretation.fallbackReason);
  assert.deepEqual(monthlyReview.facts.missing, []);
  console.log('October Monthly Review saved in ' + reviewElapsed + ' ms, alongside the Money Supply Flash. Draft: '
    + monthlyReview.interpretation.generationMs + ' ms.');
  for (const { text, evidenceIds } of monthlyReview.interpretation.paragraphs) console.log(text + ' [' + evidenceIds.join(', ') + ']');
} finally {
  await store.pool.end();
}
