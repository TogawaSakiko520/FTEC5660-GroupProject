import { seriesDefinitions, buildFacts, type Mode, type Publisher, type Series, type SourceDocument,
  type ToolActivity } from '../domain.ts';
import { ResearchAgent } from './agent.ts';
import { templateInterpretation, type ChatMessage } from './deepseek.ts';
import { loadReplay } from './sources.ts';
import { releaseKey, sameRelease, sameResearchInputs, Store, type PreparedNote } from './store.ts';

const publishers = ['NBS', 'PBOC'] as const;
const seriesList = ['prices', 'money'] as const;

interface IngestOptions {
  agent?: ResearchAgent;
  recheck?: ReadonlySet<Publisher>;
  manual?: boolean;
  record?: (activity: ToolActivity) => void;
}

export async function ingest(store: Store, mode: Mode, incoming: SourceDocument[], options: IngestOptions = {}) {
  const [existing, notes] = await Promise.all([store.documents(mode), store.currentNotes(mode)]);
  const releases = new Map(existing.map((entry) => [releaseKey(entry), entry]));
  const changed = new Map<string, SourceDocument>();
  function merge(documents: SourceDocument[]) {
    for (const doc of documents) {
      const key = releaseKey(doc);
      const old = releases.get(key);
      if (!old || !sameRelease(old, doc)) {
        changed.set(key, doc);
        releases.set(key, doc);
      }
    }
  }
  merge(incoming);

  const agent = mode === 'live' ? options.agent ?? new ResearchAgent() : undefined;
  const record = options.record ?? (() => undefined);
  const collected = new Map<Series, { month: string; conversation: ChatMessage[]; activity: ToolActivity[] }>();
  if (agent) {
    for (const series of seriesList) {
      const publisher = series === 'prices' ? 'NBS' : 'PBOC';
      const documents = [...releases.values()].filter((doc) => doc.publisher === publisher);
      const month = documents.map((doc) => doc.month).sort().at(-1);
      if (!month) continue;
      const available = documents.filter((doc) => doc.month === month).flatMap((doc) => doc.observations);
      const missing = seriesDefinitions[series].inputs.filter((item) => !available.some(({ indicator }) => indicator === item));
      const newlyObserved = [...changed.values()].some((doc) => doc.month === month && doc.publisher === publisher);
      const recheck = options.recheck?.has(publisher) && (options.manual || newlyObserved);
      if (!recheck && !(missing.length && (newlyObserved || options.manual))) continue;
      const activity: ToolActivity[] = [];
      const { documents: recovered, conversation } = await agent.completeRelease(series, month, missing, (entry) => {
        activity.push(entry);
        record(entry);
      }, recheck);
      merge(recovered);
      collected.set(series, { month, conversation, activity });
    }
  }

  const documents = [...releases.values()];
  const months = [...new Set(documents.map(({ month }) => month))].sort().reverse();
  const cached = notes.flatMap(({ facts }) => facts.evidence.filter(({ fromTool }) => fromTool));
  const pending = months.flatMap((month) => seriesList.flatMap((series) => {
    const facts = buildFacts(series, month, documents);
    const previous = notes.find((note) => note.period === month && note.series === series);
    return facts && (!previous || !sameResearchInputs(previous.facts, facts)) ? [facts] : [];
  }));
  const prepared: PreparedNote[] = [];
  for (let index = 0; index < pending.length; index += 2) {
    prepared.push(...await Promise.all(pending.slice(index, index + 2).map(async (facts): Promise<PreparedNote> => {
      if (!agent) return { facts, interpretation: templateInterpretation(facts) };
      const collection = collected.get(facts.series);
      const applicable = collection?.month === facts.month ? collection : undefined;
      const note = await agent.write(facts, cached, record, applicable?.conversation);
      if (applicable?.activity.length) {
        note.interpretation.activity = [...applicable.activity, ...note.interpretation.activity];
      }
      return note;
    })));
  }

  if (changed.size || prepared.length) await store.storeBatch(mode, [...changed.values()], prepared);
  return { documents: changed.size, drafts: prepared.length };
}

export class Workflow {
  private activeCheck?: Promise<Awaited<ReturnType<typeof ingest>>>;
  private activeReplay: Promise<unknown> = Promise.resolve();
  constructor(private store: Store, private agent = new ResearchAgent()) {}

  get checking() { return this.activeCheck !== undefined; }

  check(manual = false) {
    this.activeCheck ??= this.checkSources(manual).finally(() => { this.activeCheck = undefined; });
    return this.activeCheck;
  }

  private async checkSources(manual: boolean) {
    const results = await Promise.all(publishers.map((publisher) => this.agent.crawler.collect(publisher)));
    const activity: ToolActivity[] = [];
    try {
      return await ingest(this.store, 'live', results.flatMap((item) => item.documents), {
        agent: this.agent, manual, record: (entry) => activity.push(entry),
        recheck: new Set(results.filter(({ result }) => result.errors.length).map(({ result }) => result.publisher)),
      });
    } finally {
      await this.store.saveChecks(results.map(({ result }) => ({
        ...result, activity: activity.filter(({ publisher }) => publisher === result.publisher),
      })));
    }
  }

  replay(month: string, step: 'cpi-only' | 'complete') {
    const run = this.activeReplay.then(async () => ingest(this.store, 'replay', await loadReplay(month, step)));
    this.activeReplay = run.catch(() => undefined);
    return run;
  }
}
