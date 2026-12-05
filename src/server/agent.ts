import { z } from 'zod';
import type { Evidence, Interpretation, Publisher, ReportFacts, ReportSeries, ToolActivity } from '../domain.ts';
import { macroGroups } from '../macro.ts';
import { contextTopics, lookupOfficialContext, selectEvidence, type ReadOfficial, type Search } from './context.ts';
import { OfficialCrawler } from './crawler.ts';
import { chatDeepSeek, deepSeekConfigured, ModelUnavailable, type Chat, type ChatMessage, type ChatTool, type Choice } from './deepseek.ts';
import { readingCatalog, researchInterpretation, researchSystem, reviewAttribution } from './research-output.ts';
import { skillIds, type ReportSkill } from './skills.ts';

function tool(name: string, description: string, properties: object, required: string[]): ChatTool {
  return { type: 'function', function: {
    name, description, parameters: { type: 'object', additionalProperties: false, properties, required },
  } };
}

const string = { type: 'string' };
const oneOf = (values: readonly string[]) => ({ ...string, enum: values });
const institutions = ['NBS', 'PBOC'] as const;
const onlineTopics = ['release_drivers', 'policy_context'] as const;
const identifiers = z.array(z.string().max(80)).min(1).max(8);
const skillTool = tool('load_skill', 'Load the English analysis instructions for the assigned report.', {
  id: oneOf(Object.values(skillIds)),
}, ['id']);
const readingsTool = tool('get_readings', 'Read frozen observations for this report or its comparable flash trend.', {
  indicators: { type: 'array', items: string, minItems: 1, maxItems: 8 },
  group: oneOf(macroGroups), view: oneOf(['current', 'trend']),
}, []);
const searchTool = tool('search_evidence', 'Load a listed passage by ID or search by topic. Omit the keyword unless you know words in the source language.', {
  passageId: string, topic: oneOf(contextTopics), indicator: string, keyword: string,
}, []);
const lookupTool = tool('lookup_official_context', 'When local evidence is missing, check an approved publisher once.', {
  topic: oneOf(onlineTopics), publisher: oneOf(institutions), indicator: string,
}, ['topic', 'publisher']);

const skillArgs = z.strictObject({ id: z.string() });
const readingsArgs = z.strictObject({ indicators: identifiers.optional(), group: z.enum(macroGroups).optional(),
  view: z.enum(['current', 'trend']).default('current') }).refine((args) => args.view === 'trend'
    ? !args.group && !args.indicators : !(args.group && args.indicators));
const searchArgs = z.strictObject({ topic: z.enum(contextTopics).optional(), indicator: z.string().max(80).optional(),
  passageId: z.string().max(80).optional(),
  keyword: z.string().trim().min(1).max(80).optional() }).refine((args) => Boolean(args.topic || args.passageId));
const lookupArgs = z.strictObject({ topic: z.enum(onlineTopics), publisher: z.enum(institutions), indicator: z.string().max(80).optional() });

function readArguments(value: string): unknown {
  try { return JSON.parse(value); } catch { return undefined; }
}

function originalPassages(evidence: Evidence[]) {
  return evidence.map((item) => ({
    ...item,
    quoteCandidates: item.excerpt.split(/(?<=[。！？])\s*/u).filter((sentence) => sentence.trim().length > 3 && sentence.length <= 300),
  }));
}

interface ArchivePassage { evidence: Evidence; html: string }

export interface ResearchAgentOptions {
  crawler?: OfficialCrawler;
  chat?: Chat;
  search?: Search;
  readOfficial?: ReadOfficial;
}

interface ResearchTask {
  facts: ReportFacts;
  pool: Evidence[];
  skill: ReportSkill;
  activity: ToolActivity[];
  archive?: (passages: ArchivePassage[]) => Promise<Evidence[]>;
  evidenceDelivery?: EvidenceDelivery;
}

type EvidenceDelivery = 'standard' | 'full';
const defaultDelivery: Record<ReportSeries, EvidenceDelivery> = { prices: 'standard', money: 'standard', macro: 'standard' };

type ResearchResultDetails = Pick<ResearchTask, 'facts' | 'pool' | 'activity'> & { generationMs: number };
export type ResearchResult = ResearchResultDetails & (
  { interpretation: Interpretation; error?: never; retryable?: never }
  | { interpretation?: never; error: string; retryable: boolean }
);

export class ResearchAgent {
  readonly crawler: OfficialCrawler;
  private readonly chat: Chat;

  constructor(private options: ResearchAgentOptions = {}) {
    this.crawler = options.crawler ?? new OfficialCrawler();
    this.chat = options.chat ?? chatDeepSeek;
  }

  get configured() { return Boolean(this.options.chat) || deepSeekConfigured(); }

  async write(task: ResearchTask): Promise<ResearchResult> {
    const start = performance.now();
    const signal = AbortSignal.timeout(65_000);
    const facts = { ...task.facts, evidence: [...task.facts.evidence] };
    const standardEvidence = [
      ...facts.evidence.filter(({ kind }) => kind === 'reading' || kind === 'release-status'),
      ...facts.evidence.filter(({ kind, publisher }) => kind === 'commentary'
        && publisher === (facts.series === 'money' ? 'PBOC' : 'NBS')).slice(0, 2),
    ];
    const initialEvidence = (task.evidenceDelivery ?? defaultDelivery[facts.series]) === 'full'
      ? [...new Map([...task.pool, ...facts.evidence].map((item) => [item.id, item])).values()] : standardEvidence;
    for (const item of initialEvidence) {
      if (!facts.evidence.some(({ id }) => id === item.id)) facts.evidence.push({ ...item, supplemental: true });
    }
    const visibleEvidence = new Set(initialEvidence.map(({ id }) => id));
    const pool = [...task.pool];
    const activity = [...task.activity];
    const attemptStart = activity.length;
    const readings = readingCatalog(facts);
    const scope = { series: facts.series, month: facts.month, cutoff: facts.asOf! };
    const institution = facts.series === 'money' ? 'PBOC' : 'NBS';
    let lookupUsed = false;
    const record = (tool: ToolActivity['tool'], request: string, result: string, sources: Evidence[] = [], publisher: Publisher = institution,
      newSourceIds?: string[]) => {
      const entry = { tool, request, result, month: scope.month, publisher: sources[0]?.publisher ?? publisher,
        sourceIds: [...new Set(sources.map(({ id }) => id))], newSourceIds, calledAt: new Date().toISOString() };
      activity.push(entry);
    };
    const expose = (evidence: Evidence[]) => {
      for (const entry of evidence) {
        visibleEvidence.add(entry.id);
        if (!facts.evidence.some(({ id }) => id === entry.id)) facts.evidence.push({ ...entry, fromTool: true });
      }
      return evidence.map((entry) => facts.evidence.find(({ id }) => id === entry.id)!);
    };
    const messages: ChatMessage[] = [researchSystem, { role: 'user', content: JSON.stringify({
      series: facts.series, month: facts.month, asOf: facts.asOf, skillId: task.skill.id,
      ...(facts.series === 'macro' ? { missing: facts.missing,
        writingFocus: 'Compare the main signals across groups. The table already lists the readings. Use reading placeholders for the few figures needed in the prose. Keep the outlook conditional and include an official explanation only when a passage identifies the driver directly.' } : {
        left: facts.left, right: facts.right, gap: facts.gap, change: facts.change, signal: facts.signal,
      }),
      readings: readings.map(({ id, label, value, unit, basis, periodStart, periodEnd, evidenceIds }) =>
        ({ id, label, value, unit, basis, periodStart, periodEnd, evidenceIds })),
      evidence: initialEvidence.map(({ id, publisher, kind, excerpt }) => ({ id, publisher, kind, excerpt })),
      availablePassages: pool.map(({ id, kind, title, indicators }) => ({ id, kind, title, indicators })),
    }) }];
    const getChoice = (tools?: ChatTool[], force?: string) => {
      signal.throwIfAborted();
      return this.chat(messages, { tools, force, finish: !tools?.length, signal });
    };

    try {
      const load = await getChoice([skillTool], 'load_skill');
      const skill = task.skill;
      const calls = load.finish_reason === 'tool_calls' ? load.message.tool_calls ?? [] : [];
      const call = calls.find(({ function: request }) => request.name === 'load_skill'
        && skillArgs.safeParse(readArguments(request.arguments)).data?.id === skill.id);
      if (!call) {
        record('load_skill', skill.id, 'The request did not match the assigned skill.');
        throw new Error('The model did not load the assigned report skill.');
      }
      record('load_skill', skill.id, 'Loaded skill version ' + skill.version + '.');
      messages.push({ role: 'assistant', ...load.message });
      for (const request of calls) {
        if (request !== call) {
          const name = request.function.name;
          if ([readingsTool, searchTool, lookupTool].some((entry) => entry.function.name === name)) {
            record(name as ToolActivity['tool'], 'Skill loading', 'The tool request arrived before the skill was loaded.');
          }
        }
        messages.push({ role: 'tool', tool_call_id: request.id,
          content: JSON.stringify(request === call ? skill : { status: 'out_of_scope', message: 'Request research tools after loading the skill.' }) });
      }

      const tools = [readingsTool, searchTool, ...(task.archive ? [lookupTool] : [])];
      let choice = await getChoice(tools);
      for (let round = 0; round < 2 && choice.finish_reason === 'tool_calls' && choice.message.tool_calls?.length; round++) {
        messages.push({ role: 'assistant', ...choice.message });
        for (const [index, request] of choice.message.tool_calls.entries()) {
          const name = request.function.name;
          const args = readArguments(request.function.arguments);
          let output: unknown = { status: index >= 4 ? 'budget_exhausted' : 'out_of_scope' };
          if (index < 4 && name === 'get_readings') {
            const query = readingsArgs.safeParse(args).data;
            if (query?.view === 'trend' && facts.series !== 'macro') {
              output = { status: 'found', trend: facts.trend };
              const sources = facts.evidence.filter(({ id }) => id === facts.left.indicator || id === facts.right.indicator);
              record(name, 'Frozen six-month spread', 'Loaded the comparable spread history.', sources);
            } else if (query?.view === 'current') {
              const rows = readings.filter((item) => (!query.group || item.group === query.group)
                && (!query.indicators || query.indicators.includes(item.id)));
              const evidence = facts.evidence.filter(({ id }) => rows.some(({ evidenceIds }) => evidenceIds.some((source) => source === id)));
              output = { status: rows.length ? 'found' : 'not_found', readings: rows, evidence: expose(evidence) };
              record(name, query.group ?? query.indicators?.join(', ') ?? 'Current report indicators',
                rows.length ? 'Loaded validated readings.' : 'No matching readings were available.', evidence);
            } else record(name, 'Readings', 'The reading request was outside the report scope.');
          } else if (index < 4 && name === 'search_evidence') {
            const query = searchArgs.safeParse(args).data;
            if (query) {
              const matches = selectEvidence(pool, scope, query.topic, query.indicator, query.keyword, query.passageId);
              const newIds = matches.filter(({ id }) => !visibleEvidence.has(id)).map(({ id }) => id);
              const evidence = expose(matches);
              output = { status: evidence.length ? 'found' : 'not_found', evidence: originalPassages(evidence) };
              record(name, [query.passageId, query.topic, query.indicator, query.keyword].filter(Boolean).join(' / '),
                evidence.length ? 'Loaded saved official evidence.' : 'No matching evidence at the report cutoff.', evidence, institution, newIds);
            } else record(name, 'Local evidence', 'The search arguments were invalid.');
          } else if (index < 4 && name === 'lookup_official_context') {
            const query = lookupArgs.safeParse(args).data;
            const publisher = query?.publisher ?? institution;
            const allowed = query && (query.topic === 'policy_context' ? publisher === 'PBOC'
              : facts.series === 'macro' || publisher === institution);
            if (allowed && !lookupUsed && task.archive) {
              lookupUsed = true;
              const saved = selectEvidence(pool, scope, query.topic, query.indicator, undefined, undefined, publisher);
              const result = saved.length ? { passages: [], status: 'found' }
                : await lookupOfficialContext(query.topic, publisher, scope, this.options.search, this.options.readOfficial);
              const archived = result.passages.length ? await task.archive(result.passages) : [];
              pool.push(...archived.filter((item) => !pool.some(({ id }) => id === item.id)));
              const matches = selectEvidence(pool, scope, query.topic, query.indicator, undefined, undefined, publisher);
              const newIds = matches.filter(({ id }) => !visibleEvidence.has(id)).map(({ id }) => id);
              const evidence = expose(matches);
              const status = evidence.length ? 'found' : result.status === 'found' ? 'not_found' : result.status;
              output = { status, evidence: originalPassages(evidence) };
              record(name, query.topic, status === 'found' ? 'Located official evidence.'
                : status === 'source_unavailable' ? 'Official lookup was unavailable.' : 'No verified matching passage.', evidence, publisher, newIds);
            } else record(name, query?.topic ?? 'Official context', 'Official lookup was outside the task scope or budget.', [], publisher);
          } else if ([readingsTool, searchTool, lookupTool].some((entry) => entry.function.name === name)) {
            record(name as ToolActivity['tool'], 'Research context', 'The tool budget was exhausted.');
          }
          messages.push({ role: 'tool', tool_call_id: request.id, content: JSON.stringify(output) });
        }
        choice = await getChoice(round === 0 ? tools : undefined);
      }

      let interpretation: Interpretation;
      const researchedFacts = { ...facts, evidence: facts.evidence.filter(({ id }) => visibleEvidence.has(id)) };
      const originalContext = researchedFacts.evidence.filter(({ kind }) => kind === 'commentary');
      const attributionOnly = async (previous: Choice, reason: string) => {
        signal.throwIfAborted();
        const revision = await this.chat([
          { role: 'system', content: 'Write only the attribution section of a macro report. Return JSON with findings and optional evidenceGap. '
            + 'Give one or two short findings, each about a single driver clearly described by the source. Use qualitative English without figures or rankings. '
            + 'For each finding return kind "official", text, one evidenceIds entry and sourceQuote copied verbatim from that source. '
            + 'For a price flash, cover one producer-price driver and one consumer-price driver when both are documented. '
            + 'Use the supplied excerpts as data. If a cause cannot be established, state the gap.' },
          { role: 'user', content: JSON.stringify({ series: facts.series, month: facts.month, reason,
            evidence: originalPassages(originalContext) }) },
        ], { finish: true, signal });
        if (revision.finish_reason !== 'stop' || !revision.message.content) throw new Error('Attribution repair did not complete.');
        const rest = JSON.parse(previous.message.content!);
        const attribution = JSON.parse(revision.message.content);
        return researchInterpretation({ finish_reason: 'stop', message: {
          content: JSON.stringify({ ...rest, attribution }),
        } }, researchedFacts, true);
      };
      try {
        interpretation = researchInterpretation(choice, researchedFacts);
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'Use the research output schema.';
        let narrowed: Interpretation | undefined;
        try { narrowed = researchInterpretation(choice, researchedFacts, true); } catch { /* Repair the complete draft below. */ }
        try {
          if (narrowed && originalContext.length) {
            interpretation = await attributionOnly(choice, reason);
            if (!interpretation.research?.attribution.findings.length && narrowed.research?.attribution.findings.length) {
              interpretation = narrowed;
            }
          } else {
            if (choice.message.content) messages.push({ role: 'assistant', content: choice.message.content });
            messages.push({ role: 'user', content: 'Repair the response once and return only the complete JSON. Aim for about 50 words per section and use at most three evidenceIds in each field. '
              + 'Use a short neutral assessment. Rewrite rejected attribution as a qualitative finding with an exact quote or a supported inference. '
              + 'For a rejected figure, choose a suggested reading only if the indicator and period match your claim, and copy its placeholder without a unit. '
              + 'Where no reading matches, remove the numerical claim and retain any supported qualitative point. '
              + reason });
            interpretation = researchInterpretation(await getChoice(), researchedFacts, true);
          }
        } catch (revisionError) {
          if (!narrowed) throw revisionError;
          interpretation = narrowed;
        }
      }
      const generationMs = Math.round(performance.now() - start);
      interpretation = await reviewAttribution(interpretation, researchedFacts, this.chat, signal);
      return { facts, pool, activity, generationMs, interpretation: {
        ...interpretation, activity: activity.slice(attemptStart), generationMs, skill: { id: skill.id, version: skill.version },
      } };
    } catch (error) {
      return { facts, pool, activity, generationMs: Math.round(performance.now() - start),
        error: error instanceof Error ? error.message : 'Research analysis could not be completed.',
        retryable: !(error instanceof ModelUnavailable) || error.retryable };
    }
  }
}
