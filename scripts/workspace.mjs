import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';

const workspace = resolve('.local');
const data = join(workspace, 'postgres');
const versionFile = join(data, 'PG_VERSION');
const log = join(workspace, 'postgres.log');
const setup = process.argv.includes('--setup');

function postgresBin() {
  const existingVersion = existsSync(versionFile) ? Number(readFileSync(versionFile, 'utf8').trim()) : undefined;
  const version = spawnSync('pg_ctl', ['--version'], { encoding: 'utf8' }).stdout?.match(/PostgreSQL\) (\d+)/)?.[1];
  if (version && Number(version) >= 16 && (!existingVersion || existingVersion === Number(version))) return '';

  const formula = 'postgresql@' + (existingVersion ?? 16);
  const prefix = spawnSync('brew', ['--prefix', formula], { encoding: 'utf8' });
  if (prefix.status === 0) {
    const bin = join(prefix.stdout.trim(), 'bin');
    if (existsSync(join(bin, 'pg_ctl'))) return bin;
  }
  throw new Error(existingVersion
    ? `Install PostgreSQL ${existingVersion} to open this workspace database.`
    : 'Install PostgreSQL 16 or newer. On macOS, run brew install postgresql@16.');
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command.split('/').at(-1)} failed.`);
  return result.stdout;
}

function createDatabase(bin, url) {
  const name = decodeURIComponent(url.pathname.slice(1));
  const args = ['--host', workspace, '--port', url.port];
  if (url.username) args.push('--username', decodeURIComponent(url.username));
  const env = url.password ? { ...process.env, PGPASSWORD: decodeURIComponent(url.password) } : process.env;
  const result = run(join(bin, 'psql'), [
    ...args, '-XAt', '--dbname', 'postgres', '--no-password',
    '--set=ON_ERROR_STOP=1', '--set=name=' + name,
  ], { stdio: ['pipe', 'pipe', 'inherit'], input: "SELECT 1 FROM pg_database WHERE datname = :'name';\n", encoding: 'utf8', env });
  if (!result.trim()) run(join(bin, 'createdb'), [...args, '--no-password', '--', name], { env });
}

function startWorkspace(bin, port) {
  const pgCtl = join(bin, 'pg_ctl');
  const status = () => spawnSync(pgCtl, ['-D', 'postgres', 'status'], { cwd: workspace, stdio: 'ignore' }).status;
  if (status() === 0) return;
  // pg_ctl passes its server options through a shell on Unix.
  const socketPath = "'" + workspace.replaceAll("'", "'\\''") + "'";
  try {
    run(pgCtl, ['-D', 'postgres', '-l', 'postgres.log', '-o', `-h '' -k ${socketPath} -p ${port} -c unix_socket_permissions=0700`, '-w', 'start'],
      { cwd: workspace });
  } catch {
    if (status() !== 0) throw new Error(`PostgreSQL could not start. See ${log}.`);
  }
}

function configurePostgres(settings, hasEnvFile) {
  const configured = process.env.DATABASE_URL ?? settings.DATABASE_URL;
  if (!configured && !setup) throw new Error('Run npm run setup first, or set DATABASE_URL in .env.');

  const url = new URL(configured || 'postgresql://localhost:55432/china_macro_flash');
  if (!configured) url.searchParams.set('host', workspace);
  if (url.searchParams.get('host') !== workspace) return;
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error('Use a PostgreSQL DATABASE_URL.');
  const port = url.port || '5432';
  url.port = port;

  const bin = postgresBin();
  if (!existsSync(versionFile)) {
    if (!setup) throw new Error('The workspace database is missing. Run npm run setup to create it.');
    mkdirSync(workspace, { recursive: true, mode: 0o700 });
    console.log('Initializing the workspace PostgreSQL database.');
    run(join(bin, 'initdb'), ['-D', data, '--auth-local=peer', '--auth-host=scram-sha-256', '--encoding=UTF8'],
      { stdio: ['ignore', 'ignore', 'inherit'] });
  }
  startWorkspace(bin, port);
  if (!setup) return;

  createDatabase(bin, url);
  if (configured) return;
  const test = new URL(url);
  test.pathname = '/china_macro_flash_test';
  const configuredTest = process.env.TEST_DATABASE_URL ?? settings.TEST_DATABASE_URL;
  if (!configuredTest) createDatabase(bin, test);

  const databaseSetting = `DATABASE_URL=${url.href}\n`;
  const testSetting = configuredTest ? '' : `TEST_DATABASE_URL=${test.href}\n`;
  if (hasEnvFile) {
    appendFileSync('.env', '\n' + databaseSetting + testSetting);
  } else {
    const defaults = readFileSync('.env.example', 'utf8').replace(/^(DATABASE_URL|TEST_DATABASE_URL)=.*\n/gm, '');
    writeFileSync('.env', databaseSetting + testSetting + defaults, { flag: 'wx', mode: 0o600 });
  }
}

try {
  const hasEnvFile = existsSync('.env');
  const settings = hasEnvFile ? parseEnv(readFileSync('.env', 'utf8')) : {};
  configurePostgres(settings, hasEnvFile);
  if (setup) {
    run('npm', ['ci']);
    if (!(process.env.CHROMIUM_EXECUTABLE_PATH ?? settings.CHROMIUM_EXECUTABLE_PATH)) {
      run('npm', ['exec', '--', 'playwright', 'install', 'chromium', '--only-shell']);
    }
    run('npm', ['run', 'build']);
    run('npm', ['start']);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
