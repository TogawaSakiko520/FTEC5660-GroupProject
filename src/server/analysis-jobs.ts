import type { PoolClient } from 'pg';
import type { Evidence, Interpretation, Mode, PublicationReason, ReportFacts, ToolActivity } from '../domain.ts';
import type { ResearchResult } from './agent.ts';
import { missingModelKey } from './deepseek.ts';
import type { ReportSkill } from './skills.ts';
import { sameResearchInputs, type Store } from './store.ts';

type SnapshotReason = Exclude<PublicationReason, 'analysis-update'>;

export interface AnalysisInput {
  facts: ReportFacts;
  evidence_pool: Evidence[];
  skill: ReportSkill;
  activity: ToolActivity[];
  reason: SnapshotReason;
}

interface Job extends AnalysisInput {
  id: number;
  note_id: number;
  claim: number;
  configuration_claims: number;
  failures: number;
  first_failure_at: Date | null;
  data_version_id: number | null;
}

const maxAttempts = 3;

export async function enqueueAnalysis(store: Store, mode: Mode, input: AnalysisInput) {
  const { facts } = input;
  await store.transaction(async (client) => {
    await client.query('INSERT INTO notes (mode, series, period) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
      [mode, facts.series, facts.month]);
    const { rows: [{ id }] } = await client.query<{ id: number }>(
      'SELECT id FROM notes WHERE mode=$1 AND series=$2 AND period=$3 FOR UPDATE', [mode, facts.series, facts.month]);
    const { rows: [latest] } = await client.query<{ facts: ReportFacts }>(
      'SELECT facts FROM analysis_jobs WHERE note_id=$1 ORDER BY id DESC LIMIT 1', [id]);
    if (latest && sameResearchInputs(latest.facts, facts)) return;
    await client.query("UPDATE analysis_jobs SET state='superseded' WHERE note_id=$1 AND state IN ('pending', 'awaiting-configuration')", [id]);
    await client.query(`
      INSERT INTO analysis_jobs (note_id, facts, evidence_pool, skill, activity, reason)
      VALUES ($1,$2,$3,$4,$5,$6)
    `, [id, facts, JSON.stringify(input.evidence_pool), input.skill, JSON.stringify(input.activity), input.reason]);
  });
}

export async function claimAnalysis(store: Store, mode: Mode, now: Date) {
  const { rows } = await store.pool.query<Job>(`
    WITH due AS (
      SELECT j.id FROM analysis_jobs j JOIN notes n ON n.id=j.note_id
      WHERE n.mode=$1 AND j.state IN ('pending', 'awaiting-configuration') AND j.next_attempt_at <= $2::timestamptz
        AND j.lease_until IS NULL AND j.claim - j.configuration_claims < $3
      ORDER BY n.period DESC, CASE n.series WHEN 'prices' THEN 1 WHEN 'money' THEN 2 ELSE 3 END, j.id
      LIMIT 2 FOR UPDATE OF j SKIP LOCKED
    )
    UPDATE analysis_jobs j SET state='pending', claim=j.claim+1, lease_until=$2::timestamptz + interval '2 minutes'
    FROM due WHERE j.id=due.id RETURNING j.*
  `, [mode, now, maxAttempts]);
  return rows;
}

export async function recoverExpiredAnalysis(store: Store, mode: Mode, now: Date) {
  const { rows } = await store.pool.query<Job>(`
    SELECT j.* FROM analysis_jobs j JOIN notes n ON n.id=j.note_id
    WHERE n.mode=$1 AND j.state='pending' AND (
      j.lease_until <= $2::timestamptz OR (j.lease_until IS NULL AND j.claim - j.configuration_claims >= $3)
    )
  `, [mode, now, maxAttempts]);
  const results = await Promise.all(rows.map((job) => finishAnalysis(store, job, {
    facts: job.facts, pool: job.evidence_pool, activity: job.activity, generationMs: 0,
    error: 'The analysis attempt was interrupted before it could publish.', retryable: true,
  }, now, true)));
  return results.reduce<number>((sum, count) => sum + count, 0);
}

async function publish(client: PoolClient, job: Job, facts: ReportFacts, interpretation: Interpretation, reason: PublicationReason) {
  const { rows: [{ id }] } = await client.query<{ id: number }>(`
    INSERT INTO note_versions (note_id, number, facts, interpretation, publication_reason)
    SELECT $1, COALESCE(MAX(number),0)+1, $2, $3, $4 FROM note_versions WHERE note_id=$1
    RETURNING id
  `, [job.note_id, facts, interpretation, reason]);
  return id;
}

async function publishData(client: PoolClient, job: Job, input: Pick<ResearchResult, 'facts' | 'activity' | 'generationMs' | 'error'>) {
  return job.data_version_id ?? publish(client, job, input.facts, {
    method: 'Data version', paragraphs: [], activity: input.activity, fallbackReason: input.error,
    generationMs: input.generationMs, skill: { id: job.skill.id, version: job.skill.version },
  }, job.reason);
}

export async function awaitModelConfiguration(store: Store, mode: Mode) {
  const { rows } = await store.pool.query<{ id: number; note_id: number }>(`
    SELECT j.id, j.note_id FROM analysis_jobs j JOIN notes n ON n.id=j.note_id
    WHERE n.mode=$1 AND j.state='pending' AND j.lease_until IS NULL AND j.claim - j.configuration_claims < $2
  `, [mode, maxAttempts]);
  const saved = await Promise.all(rows.map(({ id, note_id }) => store.transaction(async (client) => {
    await client.query('SELECT id FROM notes WHERE id=$1 FOR UPDATE', [note_id]);
    const { rows: [job] } = await client.query<Job>(`
      SELECT * FROM analysis_jobs WHERE id=$1 AND state='pending' AND lease_until IS NULL AND claim - configuration_claims < $2 FOR UPDATE
    `, [id, maxAttempts]);
    if (!job) return 0;
    const dataId = await publishData(client, job, { ...job, generationMs: 0, error: missingModelKey });
    await client.query("UPDATE analysis_jobs SET state='awaiting-configuration', data_version_id=$2, last_error=$3 WHERE id=$1",
      [id, dataId, missingModelKey]);
    return job.data_version_id ? 0 : 1;
  })));
  return saved.reduce<number>((total, count) => total + count, 0);
}

export async function finishAnalysis(store: Store, job: Job, result: ResearchResult, now: Date, expired = false) {
  return store.transaction(async (client) => {
    await client.query('SELECT id FROM notes WHERE id=$1 FOR UPDATE', [job.note_id]);
    const { rowCount } = await client.query(`
      SELECT id FROM analysis_jobs WHERE id=$1 AND claim=$2 AND state='pending'
        AND (CASE WHEN $4::boolean THEN lease_until <= $3::timestamptz OR (lease_until IS NULL AND claim - configuration_claims >= $5)
          ELSE lease_until > $3::timestamptz END)
      FOR UPDATE
    `, [job.id, job.claim, now, expired, maxAttempts]);
    if (!rowCount) return 0;
    if (result.interpretation) {
      const id = await publish(client, job, result.facts, result.interpretation, job.data_version_id ? 'analysis-update' : job.reason);
      await client.query(`
        UPDATE analysis_jobs SET state='complete', lease_until=NULL, analysis_version_id=$2,
          facts=$3, evidence_pool=$4, activity=$5, last_error=NULL WHERE id=$1
      `, [job.id, id, result.facts, JSON.stringify(result.pool), JSON.stringify(result.activity)]);
      return 1;
    }

    const failures = job.failures + 1;
    const firstFailure = job.first_failure_at ?? now;
    const delay = failures === 1 ? 5 : 15;
    const retry = result.retryable && job.claim - job.configuration_claims < maxAttempts;
    const next = new Date(firstFailure.getTime() + delay * 60_000);
    const dataId = await publishData(client, job, result);
    await client.query(`
      UPDATE analysis_jobs SET state=$2, failures=$3, first_failure_at=$4, next_attempt_at=$5, lease_until=NULL,
        data_version_id=$6, facts=$7, evidence_pool=$8, activity=$9, last_error=$10 WHERE id=$1
    `, [job.id, retry ? 'pending' : 'unavailable', failures, firstFailure, next, dataId, result.facts,
      JSON.stringify(result.pool), JSON.stringify(result.activity), result.error]);
    return job.data_version_id ? 0 : 1;
  });
}
