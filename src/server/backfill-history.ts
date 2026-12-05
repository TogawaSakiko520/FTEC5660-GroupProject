import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { from: { type: 'string' }, to: { type: 'string' } } });
if (!values.from || !values.to) throw new Error('Usage: npm run backfill:history -- --from YYYY-MM --to YYYY-MM');

const response = await fetch('http://127.0.0.1:' + Number(process.env.PORT ?? 3000) + '/api/checks', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(values),
});
const result = await response.json();
if (!response.ok) throw new Error(result.error ?? 'The application could not complete the source check.');
console.log(JSON.stringify(result));
