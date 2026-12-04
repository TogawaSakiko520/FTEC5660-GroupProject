import { isDeepStrictEqual } from 'node:util';
import { type PoolClient } from 'pg';
import { type Evidence, type Mode, type Publisher, type SourceDocument } from '../domain.ts';
import { endOfMonth, macroBasis, publicationTime, type MacroReading, type MacroValue } from '../macro.ts';
import { parseMacroArticle, type MacroRelease } from './macro-sources.ts';
import { type Store } from './store.ts';

type Provenance = { publisher: Publisher; url: string; title: string; publishedAt: string };

function noteReading({ detail, ...row }: MacroValue, source: Provenance, availableAt = source.publishedAt,
  dimensions: Pick<MacroReading, 'unit' | 'basis' | 'cadence'> = macroBasis(row.indicator)): MacroReading {
  return {
    ...row, ...dimensions, ...(detail ? { detail } : {}), availableAt,
    sources: [{ ...source, id: 'MACRO_' + row.indicator, locator: row.locator,
      month: row.periodEnd.slice(0, 7), excerpt: row.excerpt, kind: 'reading' }],
  };
}

function sameReading(left: MacroValue, right: MacroValue) {
  return isDeepStrictEqual(
    [left.indicator, left.periodEnd, left.periodStart, left.value, left.locator, left.excerpt, left.detail ?? null],
    [right.indicator, right.periodEnd, right.periodStart, right.value, right.locator, right.excerpt, right.detail ?? null],
  );
}

export function coreMacroReadings(doc: SourceDocument, availableAt: string) {
  const { publisher, url, title, publishedAt } = doc;
  const readings: MacroValue[] = doc.observations.map(({ indicator, value, month, locator, excerpt }) => ({
    indicator, value, periodStart: month + '-01', periodEnd: endOfMonth(month), locator, excerpt,
  }));
  if (doc.kind === 'money' && doc.html) readings.push(...parseMacroArticle('tsf', url, doc.html, publishedAt).values);
  return readings.map((value) => noteReading(value, { publisher, url, title, publishedAt }, availableAt));
}

export async function recordFinancing(client: PoolClient, releaseId: number, readings: MacroReading[]) {
  for (const item of readings.filter(({ indicator }) => indicator.startsWith('TSF_'))) await client.query(`
    INSERT INTO macro_readings (release_id, indicator, period_start, period_end, value, unit, basis, cadence, locator, excerpt, available_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING
  `, [releaseId, item.indicator, item.periodStart, item.periodEnd, item.value, item.unit, item.basis, item.cadence,
    item.locator, item.excerpt, item.availableAt]);
}

export async function archiveMacro(store: Store, mode: Mode, releases: MacroRelease[]) {
  if (!releases.some(({ values, context }) => values.length || context)) return;
  await store.transaction(async (client) => {
    for (const release of releases) {
      const period = release.context ? endOfMonth(release.context.month) : release.values.map((row) => row.periodEnd).sort().at(-1);
      if (!period) continue;
      const kind = 'macro:' + release.kind;
      const { rows: [previous] } = await client.query<{
        id: number; published_at: string; url: string; commentary: Evidence | null;
      }>(
        'SELECT id, published_at, url, commentary FROM releases WHERE mode=$1 AND kind=$2 AND period=$3 ORDER BY id DESC LIMIT 1',
        [mode, kind, period]);
      const { rows: old } = previous ? await client.query<MacroValue & { availableAt: string }>(`
        SELECT indicator, value::text, period_start AS "periodStart", period_end AS "periodEnd",
          locator, excerpt, detail, available_at AS "availableAt" FROM macro_readings WHERE release_id=$1
      `, [previous.id]) : { rows: [] };
      if (previous?.url === release.url && previous.published_at === release.publishedAt
        && isDeepStrictEqual(previous.commentary, release.context ?? null)
        && old.length === release.values.length && release.values.every((row) => old.some((prior) => sameReading(prior, row)))) continue;
      const { rows: [{ id }] } = await client.query<{ id: number }>(`
        INSERT INTO releases (mode, kind, period, publisher, url, published_at, fetched_at, title, html, commentary)
        VALUES ($1,$2,$3,$4,$5,$6,now(),$7,$8,$9) RETURNING id
      `, [mode, kind, period, release.publisher, release.url, release.publishedAt, release.title, release.html, release.context ?? null]);
      for (const row of release.values) {
        const prior = old.find((item) => item.indicator === row.indicator && item.periodEnd === row.periodEnd);
        const unchanged = prior && sameReading(prior, row);
        const availableAt = unchanged ? prior.availableAt
          : mode === 'live' && prior && publicationTime(release.publishedAt) <= publicationTime(previous.published_at)
            ? new Date().toISOString() : release.publishedAt;
        const { unit, basis, cadence } = macroBasis(row.indicator);
        await client.query(`
          INSERT INTO macro_readings (release_id, indicator, period_start, period_end, value, unit, basis, cadence,
            locator, excerpt, detail, available_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
        `, [id, row.indicator, row.periodStart, row.periodEnd, row.value, unit, basis, cadence,
          row.locator, row.excerpt, row.detail ?? null, availableAt]);
      }
    }
  });
}

export async function backfillFinancing(store: Store, mode: Mode) {
  const { rows } = await store.pool.query<{
    id: number; url: string; html: string; title: string; published_at: string; available_at: string;
  }>(`
    SELECT r.id, r.url, r.html, r.title, r.published_at,
      CASE WHEN r.mode='live' AND EXISTS (
        SELECT 1 FROM releases prior WHERE prior.mode=r.mode AND prior.kind=r.kind AND prior.period=r.period
          AND prior.id < r.id AND prior.published_at=r.published_at
      ) THEN to_char(r.fetched_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE r.published_at END AS available_at
    FROM releases r
    WHERE r.mode=$1 AND r.kind='money' AND NOT EXISTS (SELECT 1 FROM macro_readings m WHERE m.release_id=r.id)
    ORDER BY r.id
  `, [mode]);
  for (const doc of rows) {
    if (!doc.html) continue;
    const { values } = parseMacroArticle('tsf', doc.url, doc.html, doc.published_at);
    if (!values.length) continue;
    const source = { publisher: 'PBOC' as const, url: doc.url, title: doc.title, publishedAt: doc.published_at };
    await store.transaction((client) => recordFinancing(client, doc.id, values.map((row) => noteReading(row, source, doc.available_at))));
  }
}

export async function readMacro(store: Store, mode: Mode, through?: string): Promise<MacroReading[]> {
  const { rows } = await store.pool.query<MacroValue & {
    availableAt: string; url: string; title: string; publishedAt: string; publisher: Publisher;
  } & Pick<MacroReading, 'unit' | 'basis' | 'cadence'>>(`
    SELECT m.indicator, m.value::text, m.period_start AS "periodStart", m.period_end AS "periodEnd",
      m.locator, m.excerpt, m.detail, m.unit, m.basis, m.cadence, m.available_at AS "availableAt", r.url, r.title,
      r.published_at AS "publishedAt", r.publisher
    FROM macro_readings m JOIN releases r ON r.id=m.release_id WHERE r.mode=$1
      AND ($2::text IS NULL OR m.period_end <= $2)
    UNION ALL
    SELECT o.indicator, o.value::text, o.period || '-01', to_char((o.period || '-01')::date + interval '1 month' - interval '1 day', 'YYYY-MM-DD'),
      o.locator, o.excerpt, NULL, '%', 'YoY', 'monthly',
      CASE WHEN r.mode='live' AND EXISTS (
        SELECT 1 FROM releases prior WHERE prior.mode=r.mode AND prior.kind=r.kind AND prior.period=r.period
          AND prior.id < r.id AND prior.published_at=r.published_at
      ) THEN to_char(r.fetched_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ELSE r.published_at END,
      r.url, r.title, r.published_at, COALESCE(r.publisher, CASE WHEN r.kind='money' THEN 'PBOC' ELSE 'NBS' END)
    FROM observations o JOIN releases r ON r.id=o.release_id WHERE r.mode=$1 AND ($2::text IS NULL OR o.period <= left($2,7))
    ORDER BY "periodEnd", "availableAt"
  `, [mode, through ?? null]);
  return rows.map(({ publisher, url, title, publishedAt, availableAt, unit, basis, cadence, ...row }) =>
    noteReading(row, { publisher, url, title, publishedAt }, availableAt, { unit, basis, cadence }));
}

export async function macroMonths(store: Store, mode: Mode) {
  const { rows } = await store.pool.query<{ month: string }>(`
    SELECT DISTINCT left(m.period_end, 7) AS month FROM macro_readings m JOIN releases r ON r.id=m.release_id
    WHERE r.mode=$1 ORDER BY month DESC
  `, [mode]);
  return rows.map(({ month }) => month);
}

export async function readMacroContext(store: Store, mode: Mode) {
  const { rows } = await store.pool.query<{ evidence: Evidence; fetched_at: Date }>(`
    SELECT commentary AS evidence, fetched_at FROM releases
    WHERE mode=$1 AND kind='macro:reserves-context' AND commentary IS NOT NULL ORDER BY id
  `, [mode]);
  const seen = new Set<string>();
  return rows.map(({ evidence, fetched_at }) => {
    const key = evidence.month + ':' + evidence.publishedAt;
    const availableAt = mode === 'live' && seen.has(key) ? fetched_at.toISOString() : evidence.publishedAt;
    seen.add(key);
    return { evidence, availableAt };
  });
}
