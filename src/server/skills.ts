import { readFile } from 'node:fs/promises';
import type { ReportSeries } from '../domain.ts';

export const skillIds = { prices: 'price-flash', money: 'money-flash', macro: 'macro-monthly' } as const;

export interface ReportSkill {
  id: typeof skillIds[ReportSeries];
  version: string;
  text: string;
}

export async function reportSkill(series: ReportSeries): Promise<ReportSkill> {
  const id = skillIds[series];
  const text = await readFile(new URL('../../skills/' + id + '/SKILL.md', import.meta.url), 'utf8');
  const version = /^version: (\S+)$/m.exec(text)?.[1];
  if (!version) throw new Error('The report skill is missing its version: ' + id);
  return { id, version, text };
}
