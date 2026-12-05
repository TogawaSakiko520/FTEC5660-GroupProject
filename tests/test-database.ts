import { Pool } from 'pg';
import { testDatabaseUrl } from '../src/server/config.ts';
import { migrate } from '../src/server/migrate.ts';

export async function cleanTestDatabase() {
  const databaseUrl = testDatabaseUrl();
  await migrate(databaseUrl);
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const { rows } = await pool.query('SELECT current_database() AS name');
    if (!String(rows[0].name).endsWith('_test')) throw new Error('The connection is not a test database.');
    await pool.query('TRUNCATE analysis_jobs, source_checks, note_versions, notes, observations, macro_readings, releases RESTART IDENTITY');
  } finally { await pool.end(); }
  return databaseUrl;
}
