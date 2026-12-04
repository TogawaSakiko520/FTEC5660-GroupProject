import { z } from 'zod';
import { type Evidence, type Indicator, type Publisher, type ReportFacts, type Series, type SourceDocument,
  type ToolActivity } from '../domain.ts';
import { contextPayload, macroEvidence, macroGroups, macroIndicators } from '../macro.ts';
import { getContext, type ContextTopic, type ReadOfficial, type Search } from './context.ts';
import { OfficialCrawler } from './crawler.ts';
import {
  chatDeepSeek, draftMessages, researchInterpretation, templateInterpretation, type Chat, type ChatMessage, type ChatTool,
} from './deepseek.ts';

const crawlTool: ChatTool = { type: 'function', function: {
  name: 'crawl_official_releases',
  description: 'Run the official release crawler for the publisher and reference month in the current task.',
  parameters: {
    type: 'object', additionalProperties: false, required: ['publisher', 'month'],
    properties: {
      publisher: { type: 'string', enum: ['NBS', 'PBOC'] },
      month: { type: 'string', description: 'The reference month as YYYY-MM' },
    },
  },
} };
const contextTool: ChatTool = { type: 'function', function: {
  name: 'get_context',
  description: 'Retrieve official excerpts or validated macro readings for the current note. The application supplies the scope and dates.',
  parameters: {
    type: 'object', additionalProperties: false, required: ['topic'],
    properties: {
      topic: { type: 'string', enum: ['definitions', 'release_drivers', 'policy_context', 'macro_indicators'] },
      group: { type: 'string', enum: macroGroups, description: 'Optional group for macro_indicators' },
    },
  },
} };
const crawlArgs = z.object({ publisher: z.enum(['NBS', 'PBOC']), month: z.string() }).strict();
const contextArgs = z.object({
  topic: z.enum(['definitions', 'release_drivers', 'policy_context', 'macro_indicators']),
  group: z.enum(macroGroups).optional(),
}).strict();

function readArguments(value: string): unknown {
  try { return JSON.parse(value); } catch { return undefined; }
}

export interface ResearchAgentOptions {
  crawler?: OfficialCrawler;
  chat?: Chat;
  search?: Search;
  readOfficial?: ReadOfficial;
}

export class ResearchAgent {
  readonly crawler: OfficialCrawler;
  private readonly chat: Chat;

  constructor(private options: ResearchAgentOptions = {}) {
    this.crawler = options.crawler ?? new OfficialCrawler();
    this.chat = options.chat ?? chatDeepSeek;
  }

  async completeRelease(series: Series, month: string, missing: Indicator[], record: (activity: ToolActivity) => void,
    recheck = false) {
    const publisher: Publisher = series === 'prices' ? 'NBS' : 'PBOC';
    const messages: ChatMessage[] = [
      { role: 'system', content: 'You are the release collection step of a China macro research agent. Call crawl_official_releases for the scoped publisher and month when a reading is missing or the task requests a recheck. Leave calculations to the host. If there is no collection to perform, return the JSON object {}.' },
      { role: 'user', content: JSON.stringify({ series, publisher, month, missing, recheck }) },
    ];
    try {
      const choice = await this.chat(messages, { tools: [crawlTool] });
      const calls = choice.finish_reason === 'tool_calls' ? choice.message.tool_calls ?? [] : [];
      if (calls.length) messages.push({ role: 'assistant', ...choice.message });
      let scoped: SourceDocument[] | undefined;
      for (const call of calls) {
        const args = crawlArgs.safeParse(readArguments(call.function.arguments));
        if (call.function.name !== crawlTool.function.name || !args.success
          || args.data.publisher !== publisher || args.data.month !== month || (!missing.length && !recheck)) {
          record({ tool: 'crawl_official_releases', month, publisher, request: 'Check the scoped release',
            result: 'The request did not match the active publisher and month.', sourceIds: [], calledAt: new Date().toISOString() });
          messages.push({ role: 'tool', tool_call_id: call.id, content: '{"status":"Outside the active release scope."}' });
          continue;
        }
        if (!scoped) {
          const calledAt = new Date().toISOString();
          const { documents, result } = await this.crawler.collect(publisher);
          scoped = documents.filter((document) => document.month === month);
          const sourceIds = [...new Set(scoped.flatMap((document) => document.observations.map(({ indicator }) => indicator)))];
          record({ tool: 'crawl_official_releases', month, publisher, calledAt,
            request: missing.length ? 'Find ' + missing.join(' and ') : 'Recheck the official readings',
            result: sourceIds.length ? 'Retrieved ' + sourceIds.join(', ') + '.'
              + (missing.some((item) => !sourceIds.includes(item)) ? ' Some requested readings are still unavailable.' : '')
              : result.errors[0] ?? 'The requested readings are still unavailable.',
            sourceIds,
          });
        }
        const readings = scoped.flatMap(({ url, publishedAt, observations }) =>
          observations.map(({ indicator, value, frequency, unit }) => ({ indicator, value, frequency, unit, url, publishedAt })));
        messages.push({
          role: 'tool', tool_call_id: call.id, content: JSON.stringify({ month, readings,
            missing: missing.filter((item) => !readings.some(({ indicator }) => indicator === item)) }),
        });
      }
      return { documents: scoped ?? [], conversation: calls.length ? messages : [] };
    } catch (error) {
      record({ tool: 'crawl_official_releases', month, publisher, request: 'Plan an official release check',
        result: error instanceof Error ? error.message : 'The Agent could not request collection.',
        sourceIds: [], calledAt: new Date().toISOString() });
    }
    return { documents: [], conversation: [] };
  }

  async write(input: ReportFacts, cached: Evidence[], record: (activity: ToolActivity) => void,
    collection: ChatMessage[] = []) {
    const facts: ReportFacts = { ...input, evidence: [...input.evidence] };
    const activity: ToolActivity[] = [];
    const tools = [contextTool];
    const [instructions, researchInput] = draftMessages(facts);
    const messages = [instructions, ...collection.filter(({ role }) => role !== 'system'), researchInput];
    try {
      let choice = await this.chat(messages, { tools });
      if (choice.finish_reason === 'tool_calls' && choice.message.tool_calls?.length) {
        messages.push({ role: 'assistant', ...choice.message });
        const results = new Map<ContextTopic, Awaited<ReturnType<typeof getContext>>>();
        for (const call of choice.message.tool_calls) {
          const args = contextArgs.safeParse(readArguments(call.function.arguments));
          let output: unknown = { status: 'Unknown context request.' };
          if (call.function.name === contextTool.function.name && args.success) {
            const { topic, group } = args.data;
            if (topic === 'macro_indicators') {
              const scoped = facts.series === 'macro' ? facts.readings : facts.macroReadings ?? [];
              const readings = group ? scoped.filter(({ indicator }) => macroIndicators[indicator][1] === group) : scoped;
              const explanation = !group || group === 'FX'
                ? facts.evidence.filter(({ id }) => id === 'FX_RESERVES_CONTEXT') : [];
              const evidence = [...macroEvidence(readings), ...explanation];
              const result = readings.length ? 'Loaded validated readings available at the report cutoff.'
                : 'No readings for this request were available at the report cutoff.';
              const entry: ToolActivity = { tool: 'get_context', month: facts.month, publisher: evidence[0]?.publisher ?? 'NBS',
                request: group ? 'macro indicators, ' + group : 'macro indicators', result,
                sourceIds: evidence.map(({ id }) => id), calledAt: new Date().toISOString() };
              activity.push(entry);
              record(entry);
              output = { status: result, readings: contextPayload(readings), evidence };
            } else if (facts.series === 'macro') {
              output = { status: 'Use macro_indicators to retrieve the official evidence for the monthly review.' };
            } else {
              let found = results.get(topic);
              if (!found) {
                const calledAt = new Date().toISOString();
                found = await getContext(topic, facts, cached, this.options.search, this.options.readOfficial);
                results.set(topic, found);
                const entry: ToolActivity = {
                  tool: 'get_context', month: facts.month, publisher: found.publisher, calledAt,
                  request: topic.replaceAll('_', ' '), result: found.result, sourceIds: found.evidence.map(({ id }) => id),
                };
                activity.push(entry);
                record(entry);
                for (const item of found.evidence) {
                  if (!facts.evidence.some(({ id }) => id === item.id)) facts.evidence.push({ ...item, fromTool: true });
                }
              }
              output = {
                status: found.result,
                evidence: found.evidence.map((item) => {
                  const { id, publisher, excerpt, summary, kind } = facts.evidence.find(({ id }) => id === item.id)!;
                  return { id, publisher, excerpt, summary, kind };
                }),
              };
            }
          }
          messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(output) });
        }
        choice = await this.chat(messages, { tools, finish: true });
      }
      try {
        return { facts, interpretation: { ...researchInterpretation(choice, facts), activity } };
      } catch (error) {
        const invalidParagraphs = error instanceof z.ZodError && error.issues[0]?.path[0] === 'paragraphs';
        const incomplete = choice.finish_reason === 'length' || choice.finish_reason === 'tool_calls'
          || (choice.finish_reason === 'stop' && !choice.message.content?.trim());
        if (!invalidParagraphs && !incomplete) throw error;
        const previous: ChatMessage[] = invalidParagraphs && choice.message.content
          ? [{ role: 'assistant', content: choice.message.content }] : [];
        const revision = await this.chat([...draftMessages(facts),
          ...previous,
          { role: 'user', content: 'Return the complete JSON in under 230 words of prose. Use three paragraphs and one to three provided evidence IDs per paragraph. Focus each paragraph on claims that those citations support.' },
        ]);
        return { facts, interpretation: { ...researchInterpretation(revision, facts), activity } };
      }
    } catch (error) {
      const issue = error instanceof z.ZodError ? error.issues[0] : undefined;
      return { facts, interpretation: {
        ...templateInterpretation(facts), activity,
        fallbackReason: issue ? 'The model returned an invalid value at ' + issue.path.join('.') + '.'
          : error instanceof Error ? error.message : 'The model returned an invalid research note.',
      } };
    }
  }
}
