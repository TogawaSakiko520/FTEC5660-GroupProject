import { isDeepStrictEqual } from 'node:util';
import { seriesDefinitions, buildFacts, shiftMonth, type CheckResult, type CollectionProgress, type Mode, type Observation, type Publisher,
  type NoteFacts, type ReportFacts, type SourceDocument, type ToolActivity } from '../domain.ts';
import { chinaDate, contextReadings, macroEvidence, macroSnapshot, monthDeadline, publicationTime,
  type MacroReading } from '../macro.ts';
import { ResearchAgent } from './agent.ts';
import { claimAnalysis, enqueueAnalysis, finishAnalysis, type AnalysisInput } from './analysis-jobs.ts';
import { archivePassages, readEvidence } from './context.ts';
import { templateInterpretation } from './deepseek.ts';
import { loadReplay, sourceLists } from './sources.ts';
import { loadMacroReplay, MacroCrawler } from './macro-crawler.ts';
import { archiveMacro, backfillFinancing, coreMacroReadings, readMacro } from './macro-store.ts';
import { reportSkill } from './skills.ts';
import { releaseKey, sameRelease, Store } from './store.ts';

const publishers = ['NBS', 'PBOC'] as const;
const seriesList = ['prices', 'money'] as const;

interface IngestOptions {
  agent?: ResearchAgent;
  collectionActivity?: ToolActivity[];
  onAnalysisStart?: () => void;
  record?: (activity: ToolActivity) => void;
  macro?: { asOf?: string; reviewMonths: string[] };
  now?: () => Date;
}

const availability = (doc: SourceDocument) => doc.availableAt ?? doc.publishedAt;
function documentsAt(documents: SourceDocument[], cutoff: string) {
  const selected = documents.filter((doc) => publicationTime(availability(doc)) <= publicationTime(cutoff));
  return new Map(selected.map((doc) => [releaseKey(doc), doc]));
}
function inputValue({ indicator, value, unit, frequency, definition }: Observation) {
  return [indicator, value, unit, frequency, definition];
}

function reviseFlash(previous: NoteFacts, history: SourceDocument[], latest: Map<string, SourceDocument>) {
  const byId = new Map(history.map((doc) => [doc.releaseId, doc]));
  const originals = documentsAt(history, previous.asOf ?? previous.evidence[0].publishedAt);
  const selected = new Map<string, SourceDocument>();
  for (const point of previous.trend.filter(({ value }) => value !== null)) {
    for (const indicator of seriesDefinitions[previous.series].inputs) {
      const kind = indicator === 'M1' || indicator === 'M2' ? 'money' : indicator.toLowerCase();
      const key = kind + ':' + point.month;
      const id = point.sources?.find((source) => source.indicator === indicator)?.releaseId;
      const original = (id ? byId.get(id) : undefined) ?? originals.get(key);
      const current = latest.get(key);
      if (!original || !current) continue;
      const changed = !isDeepStrictEqual(original.observations.map(inputValue), current.observations.map(inputValue));
      selected.set(key, changed ? current : original);
    }
  }
  const corrected = buildFacts(previous.series, previous.month, [...selected.values()]);
  if (!corrected) return;
  const priorValues = [inputValue(previous.left), inputValue(previous.right), previous.trend.map(({ value, definition }) => [value, definition])];
  const newValues = [inputValue(corrected.left), inputValue(corrected.right), corrected.trend.map(({ value, definition }) => [value, definition])];
  if (isDeepStrictEqual(priorValues, newValues)) return;
  return { ...corrected, asOf: previous.asOf, macroReadings: previous.macroReadings, evidence: [
    ...corrected.evidence.filter(({ id }) => id === corrected.left.indicator || id === corrected.right.indicator),
    ...previous.evidence.filter(({ id }) => id !== previous.left.indicator && id !== previous.right.indicator),
  ] };
}

function readingValues(readings: MacroReading[]) {
  return readings.map(({ indicator, value, periodStart, periodEnd, basis, cadence, unit, detail, excerpt }) =>
    [indicator, value, periodStart, periodEnd, basis, cadence, unit, detail ?? null, excerpt]);
}

async function archiveCore(store: Store, mode: Mode, incoming: SourceDocument[], known: Map<string, SourceDocument>) {
  const changed = new Map<string, SourceDocument>();
  for (const doc of incoming) {
    const key = releaseKey(doc);
    const old = changed.get(key) ?? known.get(key);
    if (old && sameRelease(old, doc)) continue;
    const availableAt = mode === 'live' && old && publicationTime(doc.publishedAt) <= publicationTime(old.publishedAt)
      ? new Date(Math.max(publicationTime(doc.publishedAt), publicationTime(doc.fetchedAt))).toISOString() : doc.publishedAt;
    changed.set(key, { ...doc, availableAt });
  }
  if (changed.size) {
    const financing = new Map([...changed].map(([key, doc]) => [key, coreMacroReadings(doc, availability(doc))]));
    await store.storeBatch(mode, [...changed.values()], [], financing);
    for (const [key, doc] of changed) known.set(key, doc);
  }
  return changed;
}

export async function ingest(store: Store, mode: Mode, incoming: SourceDocument[], options: IngestOptions = {}) {
  const clock = options.now ?? (() => new Date());
  const agent = mode === 'live' ? options.agent ?? new ResearchAgent() : undefined;
  const record = options.record ?? (() => undefined);
  const [existing, notes] = await Promise.all([store.documents(mode, true), store.currentNotes(mode)]);
  const changed = await archiveCore(store, mode, incoming, new Map(existing.map((doc) => [releaseKey(doc), doc])));
  await backfillFinancing(store, mode);
  const [history, readings] = await Promise.all([changed.size ? store.documents(mode, true) : existing, readMacro(store, mode)]);
  const cutoffNow = options.macro?.asOf ?? clock().toISOString();
  const latest = documentsAt(history, cutoffNow);
  const documents = [...latest.values()];
  const months = [...new Set(documents.map(({ month }) => month))].sort().reverse();
  const pending: { facts: ReportFacts; pool: ReportFacts['evidence']; reason: AnalysisInput['reason'] }[] = [];

  for (const month of months) {
    for (const series of seriesList) {
      const previous = notes.find((note) => note.period === month && note.series === series)?.facts;
      if (previous?.series === series) {
        const facts = reviseFlash(previous, history, latest);
        if (facts) pending.push({ facts, pool: facts.evidence.filter(({ kind }) => kind !== 'reading'), reason: 'correction' });
        continue;
      }
      const ready = buildFacts(series, month, documents);
      if (!ready) continue;
      const eligible = ready.evidence.filter(({ id }) => id === ready.left.indicator || id === ready.right.indicator);
      const latestHeadline = eligible.sort((a, b) =>
        publicationTime(b.availableAt ?? b.publishedAt) - publicationTime(a.availableAt ?? a.publishedAt))[0];
      const cutoff = publicationTime(latestHeadline.publishedAt) === publicationTime(latestHeadline.availableAt ?? latestHeadline.publishedAt)
        ? latestHeadline.publishedAt : latestHeadline.availableAt!;
      const facts = buildFacts(series, month, [...documentsAt(history, cutoff).values()]);
      if (!facts) continue;
      facts.asOf = cutoff;
      facts.macroReadings = contextReadings(series, macroSnapshot(month, cutoff, readings));
      const pool = await readEvidence(store, mode, { series, month, cutoff });
      facts.evidence = [...facts.evidence.filter(({ kind }) => kind === 'reading'), ...macroEvidence(facts.macroReadings),
        ...pool.filter(({ kind }) => kind === 'commentary' || kind === 'release-status')];
      pending.push({ facts, pool, reason: 'initial' });
    }
  }

  const reviewMonths = options.macro ? new Set([
    ...options.macro.reviewMonths, ...(mode === 'live' ? notes.filter(({ series }) => series === 'macro').map(({ period }) => period) : []),
  ]) : [];
  for (const month of reviewMonths) {
    const snapshot = macroSnapshot(month, cutoffNow, readings);
    const deadline = monthDeadline(month);
    const due = publicationTime(cutoffNow) >= publicationTime(deadline);
    if ((!due && snapshot.missing.length) || !snapshot.readings.length) continue;
    const previous = notes.find((note) => note.period === month && note.series === 'macro')?.facts;
    if (previous?.series === 'macro' && isDeepStrictEqual(readingValues(previous.readings), readingValues(snapshot.readings))) continue;
    const lastReading = snapshot.readings.map(({ availableAt }) => availableAt)
      .sort((a, b) => publicationTime(b) - publicationTime(a))[0];
    const asOf = snapshot.missing.length && publicationTime(deadline) > publicationTime(lastReading) ? deadline : lastReading;
    const pool = await readEvidence(store, mode, { series: 'macro', month, cutoff: asOf });
    const facts: ReportFacts = { ...snapshot, asOf, series: 'macro',
      evidence: [...macroEvidence(snapshot.readings), ...pool.filter(({ kind }) => kind === 'commentary' || kind === 'release-status')] };
    const reason = previous?.series !== 'macro' ? 'initial'
      : snapshot.readings.some((row) => !previous.readings.some(({ indicator }) => row.indicator === indicator)) ? 'coverage' : 'correction';
    pending.push({ facts, pool, reason });
  }

  if (!agent) {
    if (pending.length) await store.storeBatch(mode, [], pending.map(({ facts }) => ({ facts, interpretation: templateInterpretation(facts) })));
    return { documents: changed.size, drafts: pending.length };
  }

  for (const { facts, pool, reason } of pending) {
    const activity = (options.collectionActivity ?? []).filter((entry) =>
      entry.month === facts.month && entry.publisher === (facts.series === 'money' ? 'PBOC' : 'NBS'));
    await enqueueAnalysis(store, mode, { facts, evidence_pool: pool, reason, skill: await reportSkill(facts.series),
      activity });
  }
  const jobs = await claimAnalysis(store, mode, clock());
  if (jobs.length) options.onAnalysisStart?.();
  const published = await Promise.all(jobs.map(async (job) => {
    const result = await agent.write({ facts: job.facts, pool: job.evidence_pool, skill: job.skill, activity: job.activity, record,
      ...(!job.failures && job.reason !== 'correction' && { archive: (passages) => archivePassages(store, mode, passages) }) });
    return finishAnalysis(store, job, result, clock());
  }));
  return { documents: changed.size, drafts: published.reduce<number>((total, count) => total + count, 0) };
}

export class Workflow {
  private activeCheck?: Promise<Awaited<ReturnType<typeof ingest>>>;
  private progress = new Map<Publisher, CollectionProgress>();
  private writing = false;
  private activeReplay: Promise<unknown> = Promise.resolve();
  constructor(private store: Store, private agent = new ResearchAgent(),
    private macroCrawler: Pick<MacroCrawler, 'check'> = new MacroCrawler(), private clock = () => new Date()) {}

  get checking() { return this.activeCheck !== undefined; }
  get collectionProgress() { return [...this.progress.values()]; }
  get analyzing() { return this.writing; }

  check(manual = false) {
    this.activeCheck ??= this.checkSources(manual).finally(() => {
      this.activeCheck = undefined;
      this.progress.clear();
      this.writing = false;
    });
    return this.activeCheck;
  }

  private async checkSources(manual: boolean) {
    const thisMonth = chinaDate(this.clock()).slice(0, 7);
    const months = [shiftMonth(thisMonth, -2), shiftMonth(thisMonth, -1)];
    const sources = (Object.keys(sourceLists) as Publisher[]).filter((publisher) => publisher !== 'TMA' || process.env.CNH_TMA_DATA_FILE?.trim());
    for (const publisher of sources) this.progress.set(publisher, { publisher, phase: 'checking', items: [] });
    const known = await this.store.documents('live');
    const saved = new Map(known.map((doc) => [releaseKey(doc), doc]));
    let archived = 0;
    const completed = new Set<Publisher>();
    const macroCompleted = new Set<Publisher>();
    const markSaving = (publisher: Publisher) => {
      const current = this.progress.get(publisher);
      if (current) this.progress.set(publisher, { ...current, phase: 'saving' });
    };
    const [results, macro] = await Promise.all([
      Promise.all(publishers.map(async (publisher) => {
        const result = await this.agent.crawler.collect(publisher, {
          months, known,
          progress: (items) => this.progress.set(publisher, { publisher, phase: 'checking', items }),
          archive: async (documents) => {
            const changed = await archiveCore(this.store, 'live', documents, saved);
            archived += changed.size;
          },
        });
        completed.add(publisher);
        if (macroCompleted.has(publisher)) markSaving(publisher);
        return result;
      })),
      this.macroCrawler.check(manual, ({ publisher }) => {
        macroCompleted.add(publisher);
        if (!(publishers as readonly Publisher[]).includes(publisher) || completed.has(publisher)) markSaving(publisher);
      }),
    ]);
    const checks = new Map<Publisher, CheckResult>(results.map(({ result }) => [result.publisher, result]));
    for (const result of macro.checks) {
      const current = checks.get(result.publisher);
      if (!current) {
        checks.set(result.publisher, result);
        continue;
      }
      const errors = [...current.errors, ...result.errors];
      const failed = current.collection?.state === 'failed' && result.collection?.state === 'failed';
      checks.set(result.publisher, { ...current, articles: current.articles + result.articles, errors,
        collection: { state: failed ? 'failed' : errors.length ? 'partial' : 'complete', items: current.collection?.items ?? [] } });
    }
    await archiveMacro(this.store, 'live', macro.releases);
    await this.store.saveChecks([...checks.values()]);
    this.progress.clear();

    const activity: ToolActivity[] = [];
    try {
      const result = await ingest(this.store, 'live', [], {
        agent: this.agent, now: this.clock, record: (entry) => activity.push(entry),
        collectionActivity: results.flatMap(({ result }) => result.activity ?? []),
        onAnalysisStart: () => { this.writing = true; },
        macro: { reviewMonths: [...months, thisMonth] },
      });
      return { ...result, documents: archived + result.documents };
    } finally {
      if (activity.length) await this.store.saveChecks([...checks.values()].map((result) => ({
        ...result, activity: [...result.activity ?? [], ...activity.filter(({ publisher }) => publisher === result.publisher)],
      })));
    }
  }

  replay(month: string, step: 'cpi-only' | 'complete') {
    const run = this.activeReplay.then(async () => {
      const documents = await loadReplay(month, step);
      if (step === 'complete') await archiveMacro(this.store, 'replay', await loadMacroReplay(month));
      return ingest(this.store, 'replay', documents, {
        macro: { asOf: monthDeadline(month), reviewMonths: step === 'complete' ? [month] : [] },
      });
    });
    this.activeReplay = run.catch(() => undefined);
    return run;
  }
}
