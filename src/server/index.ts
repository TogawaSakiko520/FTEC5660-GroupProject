import { createApp } from './app.ts';
import { requireDatabaseUrl } from './config.ts';
import { migrate } from './migrate.ts';

const databaseUrl = requireDatabaseUrl('DATABASE_URL');
await migrate(databaseUrl);
const app = await createApp({ databaseUrl, dev: process.argv.includes('--dev'), logger: true });
await app.listen({ host: '127.0.0.1', port: Number(process.env.PORT ?? 3000) });
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => { void app.close(); });
}
