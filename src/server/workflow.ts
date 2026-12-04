import { seriesDefinitions, buildFacts, releaseEvidence, shiftMonth, type CheckResult, type Mode, type Publisher,
  type ReportFacts, type Series, type SourceDocument, type ToolActivity } from '../domain.ts';
import { chinaDate, contextReadings, macroEvidence, macroSnapshot, monthDeadline, publicationTime,
  type MacroReading } from '../macro.ts';
import { ResearchAgent } from './agent.ts';
import { templateInterpretation, type ChatMessage } from './deepseek.ts';
import { loadReplay } from './sources.ts';
import { loadMacroReplay, MacroCrawler } from './macro-crawler.ts';
import { archiveMacro, backfillFinancing, coreMacroReadings, readMacro, readMacroContext } from './macro-store.ts';
import { releaseKey, sameRelease, sameResearchInputs, Store, type PreparedNote } from './store.ts';

const publishers = ['NBS', 'PBOC'] as const;
const seriesList = ['prices', 'money'] as const;

interface IngestOptions {
  agent?: ResearchAgent;
  recheck?: ReadonlySet<Publisher>;
  manual?: boolean;
  record?: (activity: ToolActivity) => void;
  macro?: { asOf: string; reviewMonths: string[] };
}

export async function ingest(store: Store, mode: Mode, incoming: SourceDocument[], options: IngestOptions = {}) {
  const [existing, notes] = await Promise.all([store.documents(mode), store.currentNotes(mode)]);
  const previousReleases = new Map(existing.map((entry) => [releaseKey(entry), entry]));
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
  const financing = new Map<string, MacroReading[]>();
  for (const [key, doc] of changed) {
    const prior = previousReleases.get(key);
    const availableAt = mode === 'live' && prior && publicationTime(doc.publishedAt) <= publicationTime(prior.publishedAt)
      ? doc.fetchedAt : doc.publishedAt;
    financing.set(key, coreMacroReadings(doc, availableAt));
  }
  const macro = options.macro;
  await backfillFinancing(store, mode);
  const [savedReadings, sourceContext] = await Promise.all([readMacro(store, mode), readMacroContext(store, mode)]);
  const readings = [...savedReadings, ...[...financing.values()].flat()];
  const scopedContext = (month: string, cutoff: string) => {
    const entries = sourceContext.filter(({ evidence, availableAt }) =>
      evidence.month === month && publicationTime(availableAt) <= publicationTime(cutoff));
    return [...new Map(entries.map((entry) => [entry.evidence.id, entry])).values()];
  };
  const pending: ReportFacts[] = months.flatMap((month) => seriesList.flatMap((series) => {
    const facts = buildFacts(series, month, documents);
    if (!facts) return [];
    const previous = notes.find((note) => note.period === month && note.series === series)?.facts;
    const priorFlash = previous?.series === series ? previous : undefined;
    const headlines = priorFlash?.evidence ?? facts.evidence;
    const cutoff = priorFlash?.asOf ?? headlines.filter(({ id }) => id === facts.left.indicator || id === facts.right.indicator)
      .map(({ publishedAt }) => publishedAt).sort((a, b) => publicationTime(a) - publicationTime(b)).at(-1)!;
    facts.asOf = cutoff;
    facts.macroReadings = contextReadings(series, macroSnapshot(month, cutoff, readings));
    facts.evidence = [
      ...facts.evidence.filter(({ kind, publishedAt }) => kind === 'reading' || publicationTime(publishedAt) <= publicationTime(cutoff)),
      ...macroEvidence(facts.macroReadings),
      ...(series === 'prices' ? scopedContext(month, cutoff).map(({ evidence }) => evidence) : []),
    ];
    return !previous || !sameResearchInputs(previous, facts) ? [facts] : [];
  }));
  const reviewMonths = macro ? new Set([
    ...macro.reviewMonths, ...(mode === 'live' ? notes.filter(({ series }) => series === 'macro').map(({ period }) => period) : []),
  ]) : [];
  const monthlyPending: ReportFacts[] = [];
  for (const month of reviewMonths) {
    const snapshot = macroSnapshot(month, macro!.asOf, readings);
    const deadline = monthDeadline(month);
    const due = publicationTime(snapshot.asOf) >= publicationTime(deadline);
    if ((!due && snapshot.missing.length) || !snapshot.readings.some(({ periodEnd }) => periodEnd.startsWith(month))) continue;
    const background = scopedContext(month, snapshot.asOf);
    const commentaries = documents.filter((doc) => doc.month === month && publicationTime(doc.publishedAt) <= publicationTime(snapshot.asOf))
      .flatMap((doc) => (doc.commentary ?? []).map((item) => releaseEvidence(doc, item, 'commentary')));
    const lastRelease = [...snapshot.readings, ...background].map(({ availableAt }) => availableAt)
      .concat(commentaries.map(({ publishedAt }) => publishedAt)).sort((a, b) => publicationTime(a) - publicationTime(b)).at(-1)!;
    const asOf = snapshot.missing.length && publicationTime(deadline) > publicationTime(lastRelease) ? deadline : lastRelease;
    const facts: ReportFacts = { ...snapshot, asOf, series: 'macro',
      evidence: [...macroEvidence(snapshot.readings), ...background.map(({ evidence }) => evidence), ...commentaries] };
    const previous = notes.find((note) => note.period === month && note.series === 'macro')?.facts;
    if (!previous || !sameResearchInputs(previous, facts)) monthlyPending.push(facts);
  }
  const save = async (facts: ReportFacts): Promise<PreparedNote> => {
    const start = performance.now();
    const collection = facts.series === 'macro' ? undefined : collected.get(facts.series);
    const applicable = collection?.month === facts.month ? collection : undefined;
    const note = agent ? await agent.write(facts, cached, record, applicable?.conversation)
      : { facts, interpretation: templateInterpretation(facts) };
    if (applicable?.activity.length) {
      note.interpretation.activity = [...applicable.activity, ...note.interpretation.activity ?? []];
    }
    note.interpretation.generationMs = Math.round(performance.now() - start);
    return note;
  };
  async function prepare(reports: ReportFacts[]) {
    const prepared: PreparedNote[] = [];
    for (let index = 0; index < reports.length; index += 2) {
      prepared.push(...await Promise.all(reports.slice(index, index + 2).map(save)));
    }
    return prepared;
  }
  const prepared = await prepare(pending);
  if (changed.size || prepared.length) await store.storeBatch(mode, [...changed.values()], prepared, financing);
  const reviews = await prepare(monthlyPending);
  if (reviews.length) await store.storeBatch(mode, [], reviews);
  return { documents: changed.size, drafts: prepared.length + reviews.length };
}

export class Workflow {
  private activeCheck?: Promise<Awaited<ReturnType<typeof ingest>>>;
  private activeReplay: Promise<unknown> = Promise.resolve();
  constructor(private store: Store, private agent = new ResearchAgent(),
    private macroCrawler: Pick<MacroCrawler, 'check'> = new MacroCrawler()) {}

  get checking() { return this.activeCheck !== undefined; }

  check(manual = false) {
    this.activeCheck ??= this.checkSources(manual).finally(() => { this.activeCheck = undefined; });
    return this.activeCheck;
  }

  private async checkSources(manual: boolean) {
    const [results, macro] = await Promise.all([
      Promise.all(publishers.map((publisher) => this.agent.crawler.collect(publisher))),
      this.macroCrawler.check(manual),
    ]);
    const checks = new Map<Publisher, CheckResult>(results.map(({ result }) => [result.publisher, result]));
    for (const result of macro.checks) {
      const current = checks.get(result.publisher);
      checks.set(result.publisher, current ? {
        ...current, articles: current.articles + result.articles, errors: [...current.errors, ...result.errors],
      } : result);
    }
    const activity: ToolActivity[] = [];
    try {
      await archiveMacro(this.store, 'live', macro.releases);
      const now = new Date();
      const thisMonth = chinaDate(now).slice(0, 7);
      return await ingest(this.store, 'live', results.flatMap((item) => item.documents), {
        agent: this.agent, manual, record: (entry) => activity.push(entry),
        recheck: new Set(results.filter(({ result }) => result.errors.length).map(({ result }) => result.publisher)),
        macro: { asOf: now.toISOString(), reviewMonths: [shiftMonth(thisMonth, -2), shiftMonth(thisMonth, -1), thisMonth] },
      });
    } finally {
      await this.store.saveChecks([...checks.values()].map((result) => ({
        ...result, activity: activity.filter(({ publisher }) => publisher === result.publisher),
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
