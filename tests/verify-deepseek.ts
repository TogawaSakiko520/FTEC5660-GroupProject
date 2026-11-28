import { buildFacts } from '../src/domain.ts';
import { requestDeepSeek } from '../src/server/deepseek.ts';
import { loadReplay } from '../src/server/sources.ts';

const facts = buildFacts('prices', '2026-10', await loadReplay('2026-10', 'complete'));
if (!facts) throw new Error('The October price replay is incomplete.');
const result = await requestDeepSeek(facts);
console.log(result.method + ' returned ' + result.paragraphs.length + ' validated English paragraph(s).');
for (const paragraph of result.paragraphs) console.log(paragraph.text + ' [' + paragraph.evidenceIds.join(', ') + ']');
