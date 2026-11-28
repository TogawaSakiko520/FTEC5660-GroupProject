import { runner } from 'node-pg-migrate';
import { requireDatabaseUrl } from './config.ts';

export async function migrate(databaseUrl: string) {
  await runner({
    databaseUrl,
    dir: 'migrations',
    direction: 'up',
    migrationsTable: 'schema_migrations',
    log: () => undefined,
  });
}

if (import.meta.main) {
  await migrate(requireDatabaseUrl('DATABASE_URL'));
  console.log('Database migrations are current.');
}
