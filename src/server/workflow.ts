import { isDeepStrictEqual } from 'node:util';
import { buildFacts, type CheckResult, type Mode, type Publisher, type Series, type SourceDocument } from '../domain.ts';
import { templateInterpretation, writeInterpretation, type Writer } from './deepseek.ts';
import { discoverSource, extractDocument, fetchOfficial, loadReplay } from './sources.ts';
import { releaseKey, sameRelease, Store, type PreparedNote } from './store.ts';

const publishers = ['NBS', 'PBOC'] as const;
const seriesList: Series[] = ['prices', 'money'];

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Unknown source error.';
}

export async function ingest(store: Store, mode: Mode, incoming: SourceDocument[], writer?: Writer) {
  const [existing, notes] = await Promise.all([store.documents(mode), store.currentNotes(mode)]);
  const releases = new Map(existing.map((entry) => [releaseKey(entry), entry]));
  const changed: SourceDocument[] = [];
  for (const doc of incoming) {
    const key = releaseKey(doc);
    const old = releases.get(key);
    if (!old || !sameRelease(old, doc)) {
      changed.push(doc);
      releases.set(key, doc);
    }
  }
  const docs = [...releases.values()];
  const months = new Set(docs.map((doc) => doc.month));
  const prepared: PreparedNote[] = [];
  for (const month of [...months].sort().reverse()) {
    for (const series of seriesList) {
      const facts = buildFacts(series, month, docs);
      const previous = notes.find((note) => note.period === month && note.series === series);
      if (!facts || (previous && isDeepStrictEqual(previous.facts, facts))) continue;
      const interpretation = mode === 'replay' ? templateInterpretation(facts) : await writeInterpretation(facts, writer);
      prepared.push({ facts, interpretation });
    }
  }
  if (changed.length || prepared.length) await store.storeBatch(mode, changed, prepared);
  return { documents: changed.length, drafts: prepared.length };
}

async function checkPublisher(publisher: Publisher) {
  const result: CheckResult = { publisher, checkedAt: new Date().toISOString(), articles: 0, errors: [] };
  const grouped = new Map<string, SourceDocument[]>();
  try {
    const candidates = await discoverSource(publisher);
    const articles = await Promise.allSettled(candidates.map(async (candidate) => (
      extractDocument(candidate, await fetchOfficial(candidate.url))
    )));
    for (const [index, article] of articles.entries()) {
      if (article.status === 'rejected') {
        result.errors.push(candidates[index].url + ' — ' + errorMessage(article.reason));
        continue;
      }
      const document = article.value;
      const key = releaseKey(document);
      const group = grouped.get(key) ?? [];
      group.push(document);
      grouped.set(key, group);
    }
  } catch (error) {
    result.errors.push(errorMessage(error));
  }
  const documents: SourceDocument[] = [];
  for (const group of grouped.values()) {
    const [first] = group;
    const readings = (doc: SourceDocument) => doc.observations.map(({ indicator, value, definition }) => ({ indicator, value, definition }));
    if (group.some((candidate) => !isDeepStrictEqual(readings(first), readings(candidate)))) {
      result.errors.push('Conflicting readings for ' + first.kind + ' in ' + first.month + '.');
    } else {
      documents.push(first);
    }
  }
  result.articles = documents.length;
  return { result, documents };
}

export class Workflow {
  private activeCheck?: Promise<Awaited<ReturnType<typeof ingest>>>;
  private activeReplay: Promise<unknown> = Promise.resolve();
  constructor(private store: Store) {}

  get checking() { return this.activeCheck !== undefined; }

  check() {
    this.activeCheck ??= this.checkSources().finally(() => { this.activeCheck = undefined; });
    return this.activeCheck;
  }

  private async checkSources() {
    const results = await Promise.all(publishers.map(checkPublisher));
    await this.store.saveChecks(results.map((item) => item.result));
    return ingest(this.store, 'live', results.flatMap((item) => item.documents));
  }

  replay(month: string, step: 'cpi-only' | 'complete') {
    const run = this.activeReplay.then(async () => ingest(this.store, 'replay', await loadReplay(month, step)));
    this.activeReplay = run.catch(() => undefined);
    return run;
  }
}
