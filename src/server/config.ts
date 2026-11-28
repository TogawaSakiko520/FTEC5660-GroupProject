export const sampleMonth = '2026-10';

export function requireDatabaseUrl(name: 'DATABASE_URL' | 'TEST_DATABASE_URL'): string {
  const value = process.env[name];
  if (!value) throw new Error(name + ' is required. See README.md for local database setup.');
  return value;
}

export function testDatabaseUrl(): string {
  const url = requireDatabaseUrl('TEST_DATABASE_URL');
  const parsed = new URL(url);
  if (!decodeURIComponent(parsed.pathname).endsWith('_test') || url === process.env.DATABASE_URL) {
    throw new Error('Use a separate test database whose name ends in _test.');
  }
  return url;
}
