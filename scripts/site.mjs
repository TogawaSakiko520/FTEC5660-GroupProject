import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(import.meta.url);
const log = '.local/app.log';
const serverFile = '.local/server.json';

function running(server) {
  // A stale PID can belong to another process after a reboot.
  const command = spawnSync('ps', ['-ww', '-p', String(server.pid), '-o', 'command='], { encoding: 'utf8' }).stdout;
  return command?.trimEnd().endsWith(`--serve ${server.token}`) && command.includes(script);
}

function runningServer() {
  try {
    const server = JSON.parse(readFileSync(serverFile, 'utf8'));
    if (Number.isSafeInteger(server.pid) && server.pid > 1 && typeof server.token === 'string' && running(server)) return server;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function serve(token) {
  const { startServer } = await import('../src/server/index.ts');
  const { address, close } = await startServer();
  const temporary = serverFile + '.' + process.pid;
  try {
    writeFileSync(temporary, JSON.stringify({ pid: process.pid, token, address }), { mode: 0o600 });
    renameSync(temporary, serverFile);
  } catch (error) {
    await close();
    throw error;
  }
  process.send?.(address, () => undefined);
}

async function start() {
  const existing = runningServer();
  if (existing) {
    console.log(`Macro Flash is already running at ${existing.address}`);
    return;
  }

  mkdirSync('.local', { recursive: true, mode: 0o700 });
  const logFile = openSync(log, 'a', 0o600);
  const child = spawn(process.execPath, ['--import', 'tsx', script, '--serve', randomUUID()], {
    detached: true,
    stdio: ['ignore', logFile, logFile, 'ipc'],
  });
  closeSync(logFile);
  try {
    const address = await new Promise((resolve, reject) => {
      child.once('message', resolve);
      child.once('error', reject);
      child.once('exit', () => reject(new Error(`Macro Flash could not start. See ${log}.`)));
    });
    console.log(`Macro Flash is running at ${address}`);
  } finally {
    if (child.connected) child.disconnect();
    child.unref();
  }
}

async function stop() {
  const server = runningServer();
  if (!server) {
    console.log('Macro Flash is stopped.');
    return;
  }
  try {
    process.kill(server.pid, 'SIGTERM');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
  for (let attempt = 0; attempt < 60; attempt++) {
    if (!running(server)) {
      console.log('Macro Flash is stopped.');
      return;
    }
    await delay(250);
  }
  throw new Error(`Macro Flash is still closing its requests. See ${log}.`);
}

try {
  const [action, token] = process.argv.slice(2);
  if (action === '--serve') await serve(token);
  else if (action === '--stop') await stop();
  else await start();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
