import assert from 'node:assert/strict';
import type { ToolActivity } from '../src/domain.ts';
import { ResearchAgent } from '../src/server/agent.ts';
import { OfficialCrawler } from '../src/server/crawler.ts';
import { renderMarkdown } from '../src/server/exports.ts';
import { loadReplay, replayArticles } from '../src/server/sources.ts';
import { Store } from '../src/server/store.ts';
import { ingest } from '../src/server/workflow.ts';
import { cleanTestDatabase } from './test-database.ts';

const month = '2026-10';
const candidate = (await replayArticles()).find((item) => item.month === month && item.kind === 'ppi');
if (!candidate) throw new Error('The official October PPI URL is unavailable.');
const store = new Store(await cleanTestDatabase());
try {
  const documents = await loadReplay(month, 'complete');
  const september = documents.filter((item) => item.month === '2026-09' && item.publisher === 'NBS');
  const october = documents.filter((item) => item.month === month && ['cpi', 'price-context'].includes(item.kind));
  const template = new ResearchAgent({ chat: async () => { throw new Error('Historical seed uses the offline template.'); } });
  await ingest(store, 'live', september, { agent: template });

  const nationalRelease = candidate.url.replace('/sj/zxfbhjd/', '/sj/zxfb/');
  const crawler = new OfficialCrawler(async (publisher) =>
    publisher === 'NBS' ? [candidate, { ...candidate, url: nationalRelease }] : []);
  const agent = new ResearchAgent({ crawler });
  const activity: ToolActivity[] = [];
  await ingest(store, 'live', october, { agent, record: (entry) => activity.push(entry) });
  const release = (await store.releases('live')).find((row) => row.series === 'prices' && row.month === month);
  assert.ok(release?.noteId, 'The official PPI reading is still missing. ' + JSON.stringify(activity));
  const note = await store.note(release.noteId);
  const { facts, interpretation } = note.current;
  assert.equal(interpretation.method, 'DeepSeek', interpretation.fallbackReason);
  assert.equal(interpretation.paragraphs.length, 3);
  assert.equal(facts.gap, '5');
  assert.equal(facts.change, '0.9');
  assert.ok(interpretation.activity?.some(({ tool, sourceIds }) => tool === 'crawl_official_releases' && sourceIds.includes('PPI')));
  assert.match(renderMarkdown(note), /Research version 1.*Agent-generated/);
  console.log('DeepSeek requested the official crawler, obtained PPI, and saved a three-section October research package.');
  for (const { text, evidenceIds } of interpretation.paragraphs) console.log(text + ' [' + evidenceIds.join(', ') + ']');
} finally {
  await store.pool.end();
}
