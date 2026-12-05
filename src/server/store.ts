import { isDeepStrictEqual } from 'node:util';
import { Pool, type PoolClient } from 'pg';
import {
  type AnalysisState, type CheckResult, type DocumentKind, type Interpretation, type Mode, type NoteDetail,
  type NoteVersion, type Paragraph, type PublicationReason, type ReleaseRow, type ReportFacts, type ReportSeries, type SourceDocument,
} from '../domain.ts';
import { supportedReferences } from './deepseek.ts';
import { type MacroReading } from '../macro.ts';
import { parseMacroArticle } from './macro-sources.ts';
import { recordFinancing } from './macro-store.ts';

export class WorkflowError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export interface PreparedNote {
  facts: ReportFacts;
  interpretation: Interpretation;
}

interface VersionRow {
  id: number;
  number: number;
  revision: number;
  created_at: Date;
  approved_at: Date | null;
  facts: ReportFacts;
  interpretation: Interpretation;
  publication_reason?: PublicationReason;
  analysis_state?: AnalysisState;
}

interface NoteRow {
  id: number;
  mode: Mode;
  series: ReportSeries;
  period: string;
}

function toVersion(row: VersionRow): NoteVersion {
  return {
    id: row.id, number: row.number, revision: row.revision, createdAt: row.created_at.toISOString(),
    approvedAt: row.approved_at?.toISOString() ?? null, facts: row.facts, interpretation: row.interpretation,
    publicationReason: row.publication_reason ?? undefined, analysisState: row.analysis_state ?? undefined,
  };
}

export const releaseKey = (value: Pick<SourceDocument, 'month' | 'kind'>) => value.kind + ':' + value.month;

export function sameRelease(left: SourceDocument, right: SourceDocument) {
  return left.url === right.url && left.title === right.title && left.publishedAt === right.publishedAt
    && isDeepStrictEqual(left.observations, right.observations)
    && isDeepStrictEqual(left.background ?? null, right.background ?? null)
    && isDeepStrictEqual(left.commentary ?? null, right.commentary ?? null)
    && (left.kind !== 'money' || isDeepStrictEqual(
      parseMacroArticle('tsf', left.url, left.html, left.publishedAt).values,
      parseMacroArticle('tsf', right.url, right.html, right.publishedAt).values,
    ));
}

export function sameResearchInputs(left: ReportFacts, right: ReportFacts) {
  return isDeepStrictEqual(
    { ...left, evidence: left.evidence.filter((item) => !item.fromTool && !item.supplemental) },
    { ...right, evidence: right.evidence.filter((item) => !item.fromTool && !item.supplemental) },
  );
}

export class Store {
  readonly pool: Pool;
  constructor(url: string) { this.pool = new Pool({ connectionString: url, connectionTimeoutMillis: 5_000 }); }

  async transaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const output = await run(client);
      await client.query('COMMIT');
      return output;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async documents(mode: Mode, history = false): Promise<SourceDocument[]> {
    const { rows } = await this.pool.query<{
      kind: DocumentKind; period: string; url: string; published_at: string; fetched_at: Date; available_at: Date; id: number;
      title: string; html: string; background: SourceDocument['background']; commentary: SourceDocument['commentary'];
      observations: SourceDocument['observations'];
    }>(`
      SELECT r.id, r.kind, r.period, r.url, r.published_at, r.fetched_at, r.available_at, r.title, r.background, r.commentary,
        CASE WHEN r.kind='money' THEN r.html ELSE '' END AS html,
        COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'indicator', o.indicator, 'month', o.period, 'value', o.value::text, 'unit', o.unit,
          'frequency', o.frequency, 'definition', o.definition, 'locator', o.locator, 'excerpt', o.excerpt
        ) ORDER BY o.indicator) FROM observations o WHERE o.release_id = r.id), '[]') AS observations
      FROM (
        SELECT ${history ? '' : 'DISTINCT ON (kind, period)'} *
        FROM releases WHERE mode = $1 AND kind IN ('cpi', 'ppi', 'price-context', 'money') ORDER BY kind, period, id DESC
      ) r ORDER BY r.id
    `, [mode]);
    return rows.map((row) => ({
      kind: row.kind, publisher: row.kind === 'money' ? 'PBOC' : 'NBS',
      month: row.period, url: row.url, title: row.title, publishedAt: row.published_at,
      fetchedAt: row.fetched_at.toISOString(), availableAt: row.available_at.toISOString(), releaseId: row.id,
      html: row.html, observations: row.observations,
      background: row.background ?? undefined,
      commentary: row.commentary ?? undefined,
    }));
  }

  async currentNotes(mode: Mode) {
    const { rows } = await this.pool.query<NoteRow & {
      number: number; version_id: number; approved_at: Date | null; facts: ReportFacts; method: Interpretation['method'];
    }>(`
      SELECT n.*, v.number, v.id AS version_id, v.approved_at, v.facts, v.interpretation->>'method' AS method
      FROM notes n JOIN LATERAL (
        SELECT * FROM note_versions WHERE note_id = n.id ORDER BY number DESC LIMIT 1
      ) v ON true
      WHERE n.mode = $1
    `, [mode]);
    return rows;
  }

  async storeBatch(mode: Mode, changed: SourceDocument[], notes: PreparedNote[],
    financing: ReadonlyMap<string, MacroReading[]> = new Map()) {
    await this.transaction(async (client) => {
      for (const doc of changed) {
        const { rows: [{ id }] } = await client.query<{ id: number }>(`
          INSERT INTO releases (mode, kind, period, url, published_at, fetched_at, title, html, background, commentary, publisher, available_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,release_time($12)) RETURNING id
        `, [mode, doc.kind, doc.month, doc.url, doc.publishedAt, doc.fetchedAt, doc.title, doc.html,
          doc.background ?? null, doc.commentary ? JSON.stringify(doc.commentary) : null, doc.publisher,
          doc.availableAt ?? doc.publishedAt]);
        for (const row of doc.observations) {
          await client.query(`
            INSERT INTO observations (release_id, indicator, period, value, unit, frequency, definition, locator, excerpt)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
          `, [id, row.indicator, row.month, row.value, row.unit, row.frequency, row.definition, row.locator, row.excerpt]);
        }
        const extra = financing.get(releaseKey(doc));
        if (extra) await recordFinancing(client, id, extra);
      }

      for (const { facts, interpretation } of notes) {
        await client.query('INSERT INTO notes (mode, series, period) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
          [mode, facts.series, facts.month]);
        const { rows: [{ id }] } = await client.query<{ id: number }>(`
          SELECT id FROM notes WHERE mode = $1 AND series = $2 AND period = $3 FOR UPDATE
        `, [mode, facts.series, facts.month]);
        const { rows: [current] } = await client.query<VersionRow>(`
          SELECT * FROM note_versions WHERE note_id = $1 ORDER BY number DESC LIMIT 1
        `, [id]);
        if (current && sameResearchInputs(current.facts, facts)) continue;
        await client.query(`
          INSERT INTO note_versions (note_id, number, facts, interpretation) VALUES ($1,$2,$3,$4)
        `, [id, (current?.number ?? 0) + 1, facts, interpretation]);
      }
    });
  }

  async releases(mode: Mode): Promise<ReleaseRow[]> {
    const [documents, notes] = await Promise.all([this.documents(mode), this.currentNotes(mode)]);
    const groups = new Map<string, ReleaseRow>();
    for (const doc of documents) {
      const series = doc.kind === 'money' ? 'money' : 'prices';
      const key = series + ':' + doc.month;
      const note = notes.find((row) => row.series === series && row.period === doc.month);
      const data = groups.get(key) ?? {
        month: doc.month, series, available: [], noteId: note?.id ?? null, approved: Boolean(note?.approved_at),
        gap: note?.facts && note.facts.series !== 'macro' ? note.facts.gap : null, publishedAt: null, method: note?.method,
      };
      if (doc.observations.length) {
        for (const value of doc.observations) {
          if (!data.available.includes(value.indicator)) data.available.push(value.indicator);
        }
        if (!data.publishedAt || Date.parse(doc.publishedAt) > Date.parse(data.publishedAt)) data.publishedAt = doc.publishedAt;
      }
      groups.set(key, data);
    }
    return [...groups.values()].sort((a, b) => b.month.localeCompare(a.month) || b.series.localeCompare(a.series));
  }

  async saveChecks(checks: CheckResult[]) {
    for (const check of checks) {
      await this.pool.query(`
        INSERT INTO source_checks (publisher, checked_at, articles, errors, activity, collection) VALUES ($1,$2,$3,$4,$5,$6)
        ON CONFLICT (publisher) DO UPDATE SET checked_at = EXCLUDED.checked_at,
          articles = EXCLUDED.articles, errors = EXCLUDED.errors, collection = EXCLUDED.collection,
          activity = CASE WHEN EXCLUDED.activity = '[]'::jsonb THEN source_checks.activity ELSE EXCLUDED.activity END
      `, [check.publisher, check.checkedAt, check.articles, JSON.stringify(check.errors), JSON.stringify(check.activity ?? []),
        check.collection ?? null]);
    }
  }

  async checks(): Promise<CheckResult[]> {
    const { rows } = await this.pool.query('SELECT * FROM source_checks ORDER BY publisher');
    return rows.map((row) => ({ publisher: row.publisher, checkedAt: row.checked_at.toISOString(),
      articles: row.articles, errors: row.errors, activity: row.activity, collection: row.collection ?? undefined }));
  }

  async note(id: number, versionId?: number): Promise<NoteDetail> {
    const { rows: [note] } = await this.pool.query<NoteRow>('SELECT * FROM notes WHERE id = $1', [id]);
    if (!note) throw new WorkflowError(404, 'Note not found.');
    const { rows } = await this.pool.query<VersionRow>(`
      SELECT v.*, CASE WHEN j.state IN ('pending', 'unavailable') THEN j.state END AS analysis_state
      FROM note_versions v LEFT JOIN analysis_jobs j ON v.id = j.data_version_id
      WHERE v.note_id = $1 ORDER BY v.number DESC
    `, [id]);
    const versions = rows.map(toVersion);
    const current = versionId ? versions.find((version) => version.id === versionId) : versions[0];
    if (!current) throw new WorkflowError(404, 'Note version not found.');
    return {
      id: note.id, mode: note.mode, series: note.series, month: note.period, current,
      history: versions.map(({ id: version, number, createdAt, approvedAt, publicationReason, interpretation }) =>
        ({ id: version, number, createdAt, approvedAt, publicationReason, method: interpretation.method })),
    };
  }

  async review(noteId: number, versionId: number, revision: number, paragraphs?: Paragraph[]) {
    await this.transaction(async (client) => {
      const { rowCount } = await client.query('SELECT id FROM notes WHERE id = $1 FOR UPDATE', [noteId]);
      if (!rowCount) throw new WorkflowError(404, 'Note not found.');
      const { rows: [current] } = await client.query<VersionRow>(`
        SELECT * FROM note_versions WHERE note_id = $1 ORDER BY number DESC LIMIT 1
      `, [noteId]);
      if (!current || current.id !== versionId || current.revision !== revision || current.approved_at) {
        throw new WorkflowError(409, 'This draft has changed. Reopen the latest version and review it again.');
      }
      if (paragraphs) {
        if (current.interpretation.method === 'Data version') throw new WorkflowError(409, 'This version only contains verified data.');
        if (!supportedReferences(paragraphs, current.facts)) throw new WorkflowError(400, 'Unknown evidence reference.');
        if (current.interpretation.format === 'research'
          && (paragraphs.length !== 3 || !paragraphs[0].evidenceIds.length || !paragraphs[2].evidenceIds.length)) {
          throw new WorkflowError(400, 'A research note requires three sections and evidence for the assessment and outlook.');
        }
        const interpretation = { ...current.interpretation, paragraphs, research: undefined,
          figureChecks: current.interpretation.figureChecks?.filter(({ paragraph }) =>
            isDeepStrictEqual(paragraphs[paragraph], current.interpretation.paragraphs[paragraph])),
        };
        await client.query('UPDATE note_versions SET interpretation = $1, revision = revision + 1 WHERE id = $2',
          [interpretation, versionId]);
      } else {
        await client.query('UPDATE note_versions SET approved_at = now() WHERE id = $1', [versionId]);
      }
    });
    return this.note(noteId, versionId);
  }
}
