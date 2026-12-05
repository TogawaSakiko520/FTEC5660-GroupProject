import { z } from 'zod';
import {
  paragraphLimit, type Interpretation, type Paragraph, type ReportFacts, seriesDefinitions,
} from '../domain.ts';
import { macroEvidence, macroIndicators, macroValueLabel } from '../macro.ts';

const paragraphSchema = z.object({
  text: z.string().trim().min(1).max(paragraphLimit),
  evidenceIds: z.array(z.string().min(1)).max(9),
});
export const paragraphsSchema = z.array(paragraphSchema).min(1).max(3);

export function supportedReferences(paragraphs: Paragraph[], facts: Pick<ReportFacts, 'evidence'>) {
  const known = new Set(facts.evidence.map((source) => source.id));
  return paragraphs.every((paragraph) => paragraph.evidenceIds.every((id) => known.has(id)));
}

export function templateInterpretation(facts: ReportFacts): Interpretation {
  if (facts.series === 'macro') {
    const activity = facts.readings.filter(({ indicator }) => ['PMI_MANUFACTURING', 'RETAIL_YOY', 'TSF_YOY'].includes(indicator));
    const context = facts.readings.filter(({ indicator }) => ['PMI_INPUTS', 'BUDGET_GAP', 'CFETS_RMB'].includes(indicator));
    const references = (rows: typeof activity) => {
      const sources = macroEvidence(rows);
      return (sources.length ? sources : facts.evidence).slice(0, 3).map(({ id }) => id);
    };
    return { method: 'Template-generated', format: 'research', paragraphs: [
      { text: activity.length
        ? 'The main activity and credit releases show ' + activity.map((row) =>
            macroIndicators[row.indicator][0] + ' at ' + macroValueLabel(row)).join(', ') + '.'
        : 'The available releases provide a preliminary picture of activity and credit.',
        evidenceIds: references(activity) },
      { text: 'The official releases show how activity, costs, financing and the exchange rate evolved. The readings alone leave the relative contribution of each driver uncertain.',
        evidenceIds: references(context) },
      { text: 'Over the next 1–3 months, look for confirmation in new orders, household spending and the composition of financing before updating the growth outlook.',
        evidenceIds: references(activity) },
    ] };
  }
  const evidenceIds = [...seriesDefinitions[facts.series].inputs];
  const commentary = facts.evidence.filter(({ kind }) => kind === 'commentary');
  const status = facts.evidence.find(({ kind }) => kind === 'release-status');
  const macroContext = facts.macroReadings?.filter(({ indicator }) => facts.series === 'prices'
    ? ['PMI_ORDERS', 'PMI_INPUTS', 'CFETS_RMB'].includes(indicator)
    : ['TSF_YOY', 'TSF_LOANS', 'TSF_GOV_BONDS'].includes(indicator)) ?? [];
  return {
    method: 'Template-generated',
    format: 'research',
    paragraphs: [
      { text: facts.signal?.summary ?? 'The spread measures the difference between the two published annual growth rates.',
        evidenceIds },
      { text: macroContext.length
        ? 'The releases available at the time put ' + macroContext.map((row) =>
          macroIndicators[row.indicator][0] + ' at ' + macroValueLabel(row)).join(', ')
          + '. These indicators help assess the divergence and leave its causes open to further evidence.'
        : commentary.length
        ? 'The available official commentary provides the starting point for assessing the drivers of this spread.'
        : status ? 'The PBOC describes the current readings as preliminary. The release provides limited detail on the causes of the divergence.'
          : 'The available headline releases establish the readings. They provide limited detail on the causes of the spread.',
      evidenceIds: macroContext.length ? macroEvidence(macroContext).slice(0, 3).map(({ id }) => id)
        : commentary.length ? commentary.slice(0, 3).map(({ id }) => id) : status ? [status.id] : evidenceIds },
      { text: facts.series === 'prices'
        ? 'Over the next 1–3 months, monitor whether the divergence persists and whether producer-price pressure reaches consumer prices. The next CPI and PPI releases offer the first check.'
        : 'Over the next 1–3 months, monitor whether the gap closes and whether any improvement in narrow money is accompanied by stronger credit activity.',
      evidenceIds },
    ],
  };
}

const callSchema = z.object({
  id: z.string().min(1),
  type: z.literal('function'),
  function: z.object({ name: z.string().min(1), arguments: z.string() }),
});
const choiceSchema = z.object({
  finish_reason: z.enum(['stop', 'tool_calls', 'length', 'content_filter', 'insufficient_system_resource', 'aborted']),
  message: z.object({ content: z.string().nullish(), tool_calls: z.array(callSchema).optional() }),
});
export type ToolCall = z.infer<typeof callSchema>;
export type Choice = z.infer<typeof choiceSchema>;
export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content?: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };
export interface ChatTool {
  type: 'function';
  function: { name: string; description: string; parameters: object };
}
export type Chat = (messages: ChatMessage[], options?: { tools?: ChatTool[]; finish?: boolean; force?: string; signal?: AbortSignal }) => Promise<Choice>;

export class ModelUnavailable extends Error {
  constructor(message: string, readonly retryable: boolean) { super(message); }
}

export const deepSeekUrl = 'https://api.deepseek.com';
export const missingModelKey = 'DeepSeek API key is not configured.';
export const deepSeekConfigured = () => Boolean(process.env.DEEPSEEK_API_KEY?.trim());

export function deepSeekHeaders() {
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) throw new ModelUnavailable(missingModelKey, false);
  return { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json' };
}

export const chatDeepSeek: Chat = async (messages, { tools, finish, force, signal } = {}) => {
  const response = await fetch(deepSeekUrl + '/chat/completions', {
    method: 'POST',
    headers: deepSeekHeaders(),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(25_000)]) : AbortSignal.timeout(25_000),
    body: JSON.stringify({
      model: process.env.DEEPSEEK_MODEL?.trim() || 'deepseek-flash',
      thinking: { type: 'disabled' },
      ...(!force && { response_format: { type: 'json_object' } }),
      stream: false,
      max_tokens: 1500,
      messages,
      ...(tools?.length ? { tools, tool_choice: force ? { type: 'function', function: { name: force } } : finish ? 'none' : 'auto' } : {}),
    }),
  });
  if (!response.ok) throw new ModelUnavailable('DeepSeek returned HTTP ' + response.status + '.',
    response.status === 408 || response.status === 429 || response.status >= 500);
  return z.object({ choices: z.array(choiceSchema).min(1) }).parse(await response.json()).choices[0];
};
