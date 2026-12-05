import { isDeepStrictEqual } from 'node:util';
import { seriesDefinitions, buildFacts, livePublishers, shiftMonth, type CheckResult, type CollectionInput, type CollectionProgress, type CollectionReading,
  type LivePublisher, type Mode, type MonthRange, type Observation, type Publisher, type NoteFacts, type ReportFacts, type ReplayResult, type ReplayStep, type SavedReplay, type Series,
  type SourceDocument } from '../domain.ts';
import { chinaDate, contextReadings, endOfMonth, macroEvidence, macroSnapshot, monthDeadline, publicationTime,
  type MacroReading } from '../macro.ts';
import { ResearchAgent } from './agent.ts';
import { awaitModelConfiguration, claimAnalysis, enqueueAnalysis, finishAnalysis, recoverExpiredAnalysis, type AnalysisInput } from './analysis-jobs.ts';
import { archivePassages, readEvidence } from './context.ts';
import { templateInterpretation } from './deepseek.ts';
import { loadReplay, OfficialCheck } from './sources.ts';
import { loadMacroReplay, MacroCrawler, type CollectionScope } from './macro-crawler.ts';
import type { MacroRelease } from './macro-sources.ts';
import { archiveMacro, backfillFinancing, coreMacroReadings, readMacro } from './macro-store.ts';
import { reportSkill } from './skills.ts';
import { releaseKey, sameRelease, Store, WorkflowError } from './store.ts';

const publishers = ['NBS', 'PBOC'] as const;
const seriesList = ['prices', 'money'] as const;

interface IngestOptions {
  agent?: ResearchAgent;
  onAnalysisStart?: () => void;
  macro?: { asOf?: string; reviewMonths: string[] };
  now?: () => Date;
  replayMonth?: string;
  historicalMonths?: readonly string[];
}

export function collectionScope(now: Date, range?: MonthRange): CollectionScope {
  const current = chinaDate(now).slice(0, 7);
  if (!range) return { now, months: [shiftMonth(current, -2), shiftMonth(current, -1), current] };
  const month = /^20\d{2}-(?:0[1-9]|1[0-2])$/;
  if (!month.test(range.from) || !month.test(range.to) || range.from > range.to || range.to > current) {
    throw new WorkflowError(400, 'Choose an ordered month range ending no later than the current month.');
  }
  const months: string[] = [];
  for (let period = range.from; period <= range.to; period = shiftMonth(period, 1)) months.push(period);
  return { now, months, historical: true };
}

const availability = (doc: SourceDocument) => doc.availableAt ?? doc.publishedAt;
function documentsAt(documents: SourceDocument[], cutoff: string) {
  const selected = documents.filter((doc) => publicationTime(availability(doc)) <= publicationTime(cutoff))
    .sort((a, b) => publicationTime(availability(a)) - publicationTime(availability(b)) || (a.releaseId ?? 0) - (b.releaseId ?? 0));
  return new Map(selected.map((doc) => [releaseKey(doc), doc]));
}
function inputValue({ indicator, value, unit, frequency, definition }: Observation) {
  return [indicator, value, unit, frequency, definition];
}

function reviseFlash(previous: NoteFacts, history: SourceDocument[], latest: Map<string, SourceDocument>, fillHistory: boolean) {
  const byId = new Map(history.map((doc) => [doc.releaseId, doc]));
  const originals = documentsAt(history, previous.asOf ?? previous.evidence[0].publishedAt);
  const selected = new Map<string, SourceDocument>();
  let officialChange = false;
  for (const point of previous.trend) {
    if (point.value === null && !fillHistory) continue;
    for (const indicator of seriesDefinitions[previous.series].inputs) {
      const kind = indicator === 'M1' || indicator === 'M2' ? 'money' : indicator.toLowerCase();
      const key = kind + ':' + point.month;
      const id = point.sources?.find((source) => source.indicator === indicator)?.releaseId;
      const original = (id ? byId.get(id) : undefined) ?? originals.get(key);
      if (point.value === null) {
        if (original) selected.set(key, original);
        continue;
      }
      const current = latest.get(key);
      if (!original || !current) continue;
      const changed = !isDeepStrictEqual(original.observations.map(inputValue), current.observations.map(inputValue));
      officialChange ||= changed;
      selected.set(key, changed ? current : original);
    }
  }
  const corrected = buildFacts(previous.series, previous.month, [...selected.values()]);
  if (!corrected) return;
  const priorValues = [inputValue(previous.left), inputValue(previous.right), previous.trend.map(({ value, definition }) => [value, definition])];
  const newValues = [inputValue(corrected.left), inputValue(corrected.right), corrected.trend.map(({ value, definition }) => [value, definition])];
  if (isDeepStrictEqual(priorValues, newValues)) return;
  const facts = { ...corrected, asOf: previous.asOf, macroReadings: previous.macroReadings, evidence: [
    ...corrected.evidence.filter(({ id }) => id === corrected.left.indicator || id === corrected.right.indicator),
    ...previous.evidence.filter(({ id }) => id !== previous.left.indicator && id !== previous.right.indicator),
  ] };
  return { facts, reason: officialChange ? 'correction' as const : 'coverage' as const };
}

function readingValues(readings: MacroReading[]) {
  return readings.map(({ indicator, value, periodStart, periodEnd, basis, cadence, unit, detail }) =>
    [indicator, value, periodStart, periodEnd, basis, cadence, unit, detail ?? null]);
}

function collectedReadings(documents: SourceDocument[], releases: MacroRelease[], month?: string) {
  const readings = new Map<Publisher, Map<string, CollectionReading>>();
  const collect = (publisher: Publisher, url: string, values: Omit<CollectionReading, 'url'>[]) => {
    const unique = readings.get(publisher) ?? new Map<string, CollectionReading>();
    for (const { indicator, value, periodStart, periodEnd } of values) {
      if (month && !periodEnd.startsWith(month)) continue;
      const key = [indicator, periodStart, periodEnd, value].join(':');
      if (!unique.has(key)) unique.set(key, { indicator, value, periodStart, periodEnd, url });
    }
    readings.set(publisher, unique);
  };
  for (const doc of documents) {
    if (!month || doc.month === month) collect(doc.publisher, doc.url, coreMacroReadings(doc, availability(doc)));
  }
  for (const release of releases) collect(release.publisher, release.url, release.values);
  return readings;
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
  const [existing, notes] = await Promise.all([store.documents(mode, true), store.currentNotes(mode)]);
  const changed = await archiveCore(store, mode, incoming, new Map(existing.map((doc) => [releaseKey(doc), doc])));
  await backfillFinancing(store, mode);
  const [history, readings] = await Promise.all([changed.size ? store.documents(mode, true) : existing, readMacro(store, mode)]);
  const cutoffNow = options.macro?.asOf ?? clock().toISOString();
  const latest = documentsAt(history, cutoffNow);
  const documents = [...latest.values()];
  const months = options.replayMonth ? [options.replayMonth]
    : [...new Set(documents.map(({ month }) => month))].sort().reverse();
  const pending: { facts: ReportFacts; pool: ReportFacts['evidence']; reason: AnalysisInput['reason'] }[] = [];

  for (const month of months) {
    for (const series of seriesList) {
      const previous = notes.find((note) => note.period === month && note.series === series)?.facts;
      if (previous?.series === series) {
        const fillHistory = mode === 'replay' && options.replayMonth === month
          || options.historicalMonths?.some((period) => previous.trend.some((point) => point.month === period && point.value === null));
        const update = reviseFlash(previous, history, latest, Boolean(fillHistory));
        if (update) pending.push({ ...update, pool: update.facts.evidence.filter(({ kind }) => kind !== 'reading') });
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

  const reviewMonths = new Set(options.macro?.reviewMonths);
  for (const month of reviewMonths) {
    const deadline = monthDeadline(month);
    const historical = options.historicalMonths?.includes(month);
    const previous = notes.find((note) => note.period === month && note.series === 'macro')?.facts;
    const archiveCutoff = previous?.series === 'macro' && publicationTime(previous.asOf) > publicationTime(deadline) ? previous.asOf : deadline;
    const cutoff = historical && publicationTime(archiveCutoff) < publicationTime(cutoffNow) ? archiveCutoff : cutoffNow;
    const snapshot = macroSnapshot(month, cutoff, readings);
    const due = publicationTime(cutoffNow) >= publicationTime(deadline);
    if ((!due && snapshot.missing.length) || !snapshot.readings.length) continue;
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
    if (pending.length) await store.storeBatch(mode, [], pending.map(({ facts, reason }) =>
      ({ facts, publicationReason: reason, interpretation: templateInterpretation(facts) })));
    return { documents: changed.size, drafts: pending.length };
  }

  for (const { facts, pool, reason } of pending) {
    await enqueueAnalysis(store, mode, { facts, evidence_pool: pool, reason, skill: await reportSkill(facts.series),
      activity: [] });
  }
  const analysisAt = clock();
  let drafts = await recoverExpiredAnalysis(store, mode, analysisAt);
  if (!agent.configured) return { documents: changed.size, drafts: drafts + await awaitModelConfiguration(store, mode) };

  let jobs = await claimAnalysis(store, mode, analysisAt);
  if (jobs.length) options.onAnalysisStart?.();
  while (jobs.length) {
    const published = await Promise.all(jobs.map(async (job) => {
      const result = await agent.write({ facts: job.facts, pool: job.evidence_pool, skill: job.skill, activity: job.activity,
        ...(!job.data_version_id && job.reason !== 'correction' && { archive: (passages) => archivePassages(store, mode, passages) }) });
      return finishAnalysis(store, job, result, clock());
    }));
    drafts = published.reduce<number>((total, count) => total + count, drafts);
    jobs = await claimAnalysis(store, mode, clock());
  }
  return { documents: changed.size, drafts };
}

export class Workflow {
  private activeCheck?: Promise<Awaited<ReturnType<typeof ingest>>>;
  private activeRange?: MonthRange;
  private progress = new Map<Publisher, CollectionProgress>();
  private writing = false;
  private activeReplay: Promise<unknown> = Promise.resolve();
  private replayRuns = new Map<string, Promise<ReplayResult>>();
  constructor(private store: Store, private agent = new ResearchAgent(),
    private macroCrawler: Pick<MacroCrawler, 'check'> = new MacroCrawler(), private clock = () => new Date(),
    private demo?: { sources: readonly LivePublisher[]; inputs: (publisher: Publisher) => CollectionInput[] }) {}

  get checking() { return this.activeCheck !== undefined; }
  get collectionProgress() { return [...this.progress.values()]; }
  get analyzing() { return this.writing; }
  get demoSources() { return this.demo?.sources; }
  get collectionRange() { return this.activeRange; }

  replayArchiveMonths() { return this.store.replayArchiveMonths(chinaDate(this.clock()).slice(0, 7)); }

  check(manual = false, range?: MonthRange): Promise<Awaited<ReturnType<typeof ingest>>> {
    if (this.activeCheck) {
      if (!range || range.from === this.activeRange?.from && range.to === this.activeRange?.to) return this.activeCheck;
      return this.activeCheck.catch(() => undefined).then(() => this.check(manual, range));
    }
    const scope = collectionScope(this.clock(), range);
    this.activeRange = { from: scope.months[0], to: scope.months.at(-1)! };
    this.activeCheck = this.checkSources(manual, scope).finally(() => {
      this.activeCheck = undefined;
      this.activeRange = undefined;
      this.progress.clear();
      this.writing = false;
    });
    return this.activeCheck;
  }

  private async checkSources(manual: boolean, scope: CollectionScope) {
    const { months } = scope;
    const sources = this.demoSources ?? livePublishers;
    const coreSources = publishers.filter((publisher) => sources.includes(publisher));
    const startedAt = new Date().toISOString();
    for (const publisher of sources) this.progress.set(publisher, { publisher, startedAt, phase: 'checking', items: [] });
    const [known, priorChecks] = await Promise.all([this.store.documents('live'), this.store.checks()]);
    const requests = new OfficialCheck();
    const saved = new Map(known.map((doc) => [releaseKey(doc), doc]));
    let archived = 0;
    const completed = new Set<Publisher>();
    const macroCompleted = new Set<Publisher>();
    const markSaving = (publisher: Publisher) => {
      const current = this.progress.get(publisher);
      if (current) this.progress.set(publisher, { ...current, phase: 'saving' });
    };
    const [results, macro] = await Promise.all([
      Promise.all(coreSources.map(async (publisher) => {
        const result = await this.agent.crawler.collect(publisher, {
          months, known, requests,
          progress: (items) => this.progress.set(publisher, { publisher, startedAt, phase: 'checking', items }),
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
        if (!(coreSources as readonly Publisher[]).includes(publisher) || completed.has(publisher)) markSaving(publisher);
      }, requests, scope),
    ]);
    const checks = new Map<Publisher, CheckResult>(results.map(({ result }) => [result.publisher, result]));
    for (const result of macro.checks) {
      const current = checks.get(result.publisher);
      if (!current) {
        checks.set(result.publisher, result);
        continue;
      }
      const errors = [...new Set([...current.errors, ...result.errors])];
      const failed = current.collection?.state === 'failed' && result.collection?.state === 'failed';
      checks.set(result.publisher, { ...current, articles: current.articles + result.articles, errors,
        collection: { state: failed ? 'failed' : errors.length ? 'partial' : 'complete', items: current.collection?.items ?? [] } });
    }
    const archivedMacro = await archiveMacro(this.store, 'live', macro.releases);
    const readings = collectedReadings(results.flatMap(({ documents }) => documents), macro.releases);
    await this.store.saveChecks([...checks.values()].map((check) => {
      const prior = priorChecks.find(({ publisher }) => publisher === check.publisher);
      const lastVerified = prior?.collection?.readings?.length
        && (prior.collection.state === 'complete' || !prior.collection.lastVerified)
        ? { checkedAt: prior.checkedAt, readings: prior.collection.readings } : prior?.collection?.lastVerified;
      return { ...check, range: this.activeRange, collection: check.collection && { ...check.collection,
        readings: [...(readings.get(check.publisher)?.values() ?? [])], lastVerified, inputs: this.demo?.inputs(check.publisher) } };
    }));
    this.progress.clear();

    const result = await ingest(this.store, 'live', [], {
      agent: this.agent, now: this.clock, onAnalysisStart: () => { this.writing = true; },
      macro: { reviewMonths: this.demoSources ? [] : [...months] },
      ...(scope.historical && { historicalMonths: months }),
    });
    return { ...result, documents: archived + archivedMacro + result.documents };
  }

  replay(month: string, step: ReplayStep): Promise<ReplayResult> {
    if (step === 'complete') {
      const existing = this.replayRuns.get(month);
      if (existing) return existing;
    }
    const run = this.activeReplay.then(async (): Promise<ReplayResult> => {
      const documents = await loadReplay(month, step);
      const releases = step === 'complete' ? await loadMacroReplay(month) : [];
      const readings = collectedReadings(documents, releases, month);
      const checkedAt = new Date().toISOString();
      const checks = livePublishers.map((publisher): CheckResult => {
        const values = [...(readings.get(publisher)?.values() ?? [])];
        return { publisher, checkedAt, articles: new Set(values.map(({ url }) => url)).size, errors: [],
          collection: { state: 'complete', readings: values, items: step === 'cpi-only' && publisher === 'NBS'
            ? [{ indicator: 'PPI', month, state: 'waiting', stage: 'list', reason: 'Run the full replay to load PPI.' }] : [] } };
      });
      if (step === 'cpi-only') return { month, step, checks, documents: 0, drafts: 0,
        rows: [{ month, series: 'prices', available: ['CPI'], noteId: null, approved: false, gap: null,
          publishedAt: documents.find((doc) => doc.kind === 'cpi' && doc.month === month)?.publishedAt ?? null }] };
      await archiveMacro(this.store, 'replay', releases);
      const known = await this.store.documents('replay', true);
      const bundled = await archiveCore(this.store, 'replay', documents.filter((doc) =>
        !known.some((saved) => releaseKey(saved) === releaseKey(doc) && sameRelease(saved, doc))),
        new Map(known.map((doc) => [releaseKey(doc), doc])));
      const imported = await this.store.importReplayEvidence(shiftMonth(month, -5) + '-01', endOfMonth(month), monthDeadline(month));
      const result = await ingest(this.store, 'replay', [], {
        macro: { asOf: monthDeadline(month), reviewMonths: [month] }, replayMonth: month,
      });
      const saved = await this.savedReplay(month, []);
      return { month, step, checks: saved.checks, rows: saved.rows, ...result, documents: bundled.size + imported + result.documents };
    });
    this.activeReplay = run.finally(() => {
      if (step === 'complete') this.replayRuns.delete(month);
    }).catch(() => undefined);
    if (step === 'complete') this.replayRuns.set(month, run);
    return run;
  }

  async savedReplay(month: string, expected: Series[]): Promise<SavedReplay> {
    const rows = (await this.store.releases('replay')).filter((row) => row.month === month);
    const published = expected.length > 0 && expected.every((series) => rows.some((row) => row.series === series && row.noteId));
    const loaded = published && !(await this.store.replayEvidencePending(shiftMonth(month, -5) + '-01', endOfMonth(month), monthDeadline(month)));
    if (!published && expected.length) return { month, loaded, rows, checks: [] };
    const cutoff = publicationTime(monthDeadline(month));
    const readings = (await readMacro(this.store, 'replay', endOfMonth(month))).filter((reading) =>
      reading.periodEnd.startsWith(month) && publicationTime(reading.availableAt) <= cutoff);
    const checks = livePublishers.flatMap((publisher): CheckResult[] => {
      const values = new Map<string, CollectionReading>();
      let checkedAt = '';
      for (const { indicator, value, periodStart, periodEnd, sources } of readings) {
        const source = sources.find((entry) => entry.publisher === publisher);
        if (!source) continue;
        values.set([indicator, periodStart, periodEnd].join(':'), { indicator, value, periodStart, periodEnd, url: source.url });
        const captured = source.fetchedAt ?? source.publishedAt;
        if (!checkedAt || publicationTime(captured) > publicationTime(checkedAt)) checkedAt = captured;
      }
      const collected = [...values.values()];
      return collected.length ? [{ publisher, checkedAt, articles: new Set(collected.map(({ url }) => url)).size,
        errors: [], collection: { state: 'complete', items: [], readings: collected } }] : [];
    });
    return { month, loaded, rows, checks };
  }
}
