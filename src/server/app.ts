import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { z, ZodError } from 'zod';
import { endOfMonth, macroGroups, macroIndicators, macroSnapshot, monthDeadline, publicationTime, type MacroView } from '../macro.ts';
import { paragraphsSchema } from './deepseek.ts';
import { Exporter } from './exports.ts';
import { macroMonths, readMacro } from './macro-store.ts';
import { replayArticles } from './sources.ts';
import { livePublishers, type Series } from '../domain.ts';
import { Store, WorkflowError } from './store.ts';
import { Workflow } from './workflow.ts';

const idSchema = z.coerce.number().int().positive();
const versionSchema = z.object({ versionId: idSchema, revision: idSchema });
const modeSchema = z.enum(['live', 'replay']).default('live');

interface Options {
  databaseUrl: string;
  dev?: boolean;
  scheduled?: boolean;
  logger?: boolean;
  workflow?: (store: Store) => Workflow;
}

export async function createApp(options: Options) {
  const app = Fastify({ logger: options.logger ?? false });
  const store = new Store(options.databaseUrl);
  const workflow = options.workflow?.(store) ?? new Workflow(store);
  const exporter = new Exporter();
  const archives = await replayArticles();
  const bundledMonths = [...new Set(archives.map((article) => article.month))];
  const replayMonthSchema = z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/);
  const replaySeries = async (month: string): Promise<Series[]> => {
    if (!bundledMonths.includes(month)) {
      if ((await workflow.replayArchiveMonths()).includes(month)) return ['prices', 'money'];
      throw new WorkflowError(400, 'No verified replay archive is available for this month.');
    }
    const kinds = new Set(archives.filter((article) => article.month === month).map(({ kind }) => kind));
    const expected: Series[] = [];
    if (kinds.has('cpi') && kinds.has('ppi')) expected.push('prices');
    if (kinds.has('money')) expected.push('money');
    return expected;
  };
  let schedule: ReturnType<typeof setInterval> | undefined;
  let closeVite: (() => Promise<void>) | undefined;

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) return reply.code(400).send({ error: 'Invalid request.' });
    if (error instanceof WorkflowError) return reply.code(error.status).send({ error: error.message });
    request.log.error({ err: error }, 'Request failed.');
    return reply.code(500).send({ error: 'The request could not be completed.' });
  });

  app.addHook('onRequest', async (request, reply) => {
    const origin = request.headers.origin;
    if (request.method !== 'GET' && origin && origin !== 'http://' + request.headers.host) {
      return reply.code(403).send({ error: 'Open the application directly on this computer.' });
    }
  });

  app.get('/api/releases', async (request) => {
    const { mode } = z.object({ mode: modeSchema }).parse(request.query);
    const [rows, checks, catalog, monthlyReportMonths, archivedMonths] = await Promise.all([
      store.releases(mode), mode === 'live' ? store.checks() : [], macroMonths(store, mode), store.monthlyReportMonths(mode),
      workflow.replayArchiveMonths(),
    ]);
    const months = [...new Set([...bundledMonths, ...archivedMonths])].sort().reverse();
    return { rows, checks: checks.filter(({ publisher }) => livePublishers.some((source) => source === publisher)),
      checking: mode === 'live' && workflow.checking, replayMonths: months, macroMonths: catalog, monthlyReportMonths, demoSources: workflow.demoSources,
      collectionProgress: mode === 'live' ? workflow.collectionProgress : [], analyzing: mode === 'live' && workflow.analyzing,
      collectionRange: mode === 'live' ? workflow.collectionRange : undefined };
  });

  app.get('/api/macro', async (request): Promise<MacroView> => {
    const { month, mode, asOf } = z.object({
      month: z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/), mode: modeSchema,
      asOf: z.union([z.iso.date(), z.iso.datetime({ offset: true })]).optional(),
    }).parse(request.query);
    const cutoff = asOf ?? (mode === 'replay' ? monthDeadline(month) : new Date().toISOString());
    const [readings, notes] = await Promise.all([readMacro(store, mode, endOfMonth(month)), store.currentNotes(mode)]);
    const note = notes.find(({ series, period, facts }) => series === 'macro' && period === month
      && facts.series === 'macro' && publicationTime(facts.asOf) <= publicationTime(cutoff));
    const snapshot = macroSnapshot(month, cutoff, readings);
    const groups = macroGroups.map((group) => ({
      group, readings: snapshot.readings.filter(({ indicator }) => macroIndicators[indicator][1] === group),
    }));
    return { month, asOf: cutoff, missing: snapshot.missing, groups, noteId: note?.id ?? null,
      approved: Boolean(note?.approved_at), method: note?.method };
  });

  app.post('/api/checks', async (request) => {
    const range = z.object({ from: z.string(), to: z.string() }).optional().parse(request.body);
    return workflow.check(true, range);
  });

  app.get('/api/replays', async (request) => {
    const { month } = z.object({ month: replayMonthSchema }).parse(request.query);
    return workflow.savedReplay(month, await replaySeries(month));
  });

  app.post('/api/replays', async (request) => {
    const { month, step } = z.object({
      month: replayMonthSchema,
      step: z.enum(['cpi-only', 'complete']).default('complete'),
    }).parse(request.body);
    await replaySeries(month);
    return workflow.replay(month, step);
  });

  app.get('/api/notes/:id', async (request) => {
    const { id } = z.object({ id: idSchema }).parse(request.params);
    const { versionId } = z.object({ versionId: idSchema.optional() }).parse(request.query);
    return store.note(id, versionId);
  });

  app.patch('/api/notes/:id', async (request) => {
    const { id } = z.object({ id: idSchema }).parse(request.params);
    const body = versionSchema.extend({ paragraphs: paragraphsSchema }).parse(request.body);
    return store.review(id, body.versionId, body.revision, body.paragraphs);
  });

  app.post('/api/notes/:id/approve', async (request) => {
    const { id } = z.object({ id: idSchema }).parse(request.params);
    const { versionId, revision } = versionSchema.parse(request.body);
    return store.review(id, versionId, revision);
  });

  app.get('/api/notes/:id/export', async (request, reply) => {
    const { id } = z.object({ id: idSchema }).parse(request.params);
    const { versionId, revision, format } = z.object({
      versionId: idSchema, revision: idSchema.optional(), format: z.enum(['pdf', 'markdown']),
    }).parse(request.query);
    const note = await store.note(id, versionId);
    if (revision !== undefined && revision !== note.current.revision) {
      throw new WorkflowError(409, 'This version has changed. Reopen it before exporting.');
    }
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('The export server address is unavailable.');
    const { body, type, name } = await exporter.render('http://127.0.0.1:' + address.port, note, format);
    return reply.header('content-disposition', 'attachment; filename="' + name + '"').type(type).send(body);
  });

  if (options.dev) {
    const { createServer } = await import('vite');
    const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' });
    closeVite = () => vite.close();
    app.setNotFoundHandler(async (request, reply) => {
      if (request.method !== 'GET' || request.url.startsWith('/api/')) return reply.code(404).send({ error: 'Not found.' });
      const handled = await new Promise<boolean>((done) => {
        reply.raw.once('finish', () => done(true));
        vite.middlewares(request.raw, reply.raw, () => done(false));
      });
      if (handled) return reply.hijack();
      const document = await vite.transformIndexHtml(request.url, readFileSync('index.html', 'utf8'));
      return reply.type('text/html').send(document);
    });
  } else {
    const root = resolve('dist/web');
    if (!existsSync(root)) throw new Error('Web assets are missing. Run npm run build first.');
    await app.register(staticFiles, { root });
    app.setNotFoundHandler((request, reply) => (
      request.method === 'GET' && /^\/print\/\d+\/\d+$/.test(request.url)
        ? reply.sendFile('index.html') : reply.code(404).send({ error: 'Not found.' })
    ));
  }

  app.addHook('onClose', async () => {
    if (schedule) clearInterval(schedule);
    await exporter.close();
    await closeVite?.();
    await store.pool.end();
  });

  if (options.scheduled !== false) {
    app.addHook('onListen', () => {
      const check = () => workflow.check().catch((err) => app.log.error({ err }, 'Source check failed.'));
      void check();
      schedule = setInterval(check, 5 * 60_000);
      schedule.unref();
    });
  }
  return app;
}
