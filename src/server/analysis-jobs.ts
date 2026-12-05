import type { PoolClient } from 'pg';
import type { Evidence, Interpretation, Mode, PublicationReason, ReportFacts, ToolActivity } from '../domain.ts';
import type { ResearchResult } from './agent.ts';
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
  failures: number;
  first_failure_at: Date | null;
  data_version_id: number | null;
}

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
    await client.query("UPDATE analysis_jobs SET state='superseded' WHERE note_id=$1 AND state='pending'", [id]);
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
      WHERE n.mode=$1 AND j.state='pending' AND j.next_attempt_at <= $2::timestamptz
        AND (j.lease_until IS NULL OR j.lease_until <= $2::timestamptz)
      ORDER BY j.next_attempt_at, j.id FOR UPDATE OF j SKIP LOCKED
    )
    UPDATE analysis_jobs j SET claim=j.claim+1, lease_until=$2::timestamptz + interval '2 minutes'
    FROM due WHERE j.id=due.id RETURNING j.*
  `, [mode, now]);
  return rows;
}

async function publish(client: PoolClient, job: Job, facts: ReportFacts, interpretation: Interpretation, reason: PublicationReason) {
  const { rows: [{ id }] } = await client.query<{ id: number }>(`
    INSERT INTO note_versions (note_id, number, facts, interpretation, publication_reason)
    SELECT $1, COALESCE(MAX(number),0)+1, $2, $3, $4 FROM note_versions WHERE note_id=$1
    RETURNING id
  `, [job.note_id, facts, interpretation, reason]);
  return id;
}

export async function finishAnalysis(store: Store, job: Job, result: ResearchResult, now: Date) {
  return store.transaction(async (client) => {
    await client.query('SELECT id FROM notes WHERE id=$1 FOR UPDATE', [job.note_id]);
    const { rowCount } = await client.query(
      "SELECT id FROM analysis_jobs WHERE id=$1 AND claim=$2 AND state='pending' FOR UPDATE", [job.id, job.claim]);
    if (!rowCount) return 0;
    if (result.interpretation) {
      const id = await publish(client, job, result.facts, result.interpretation, job.data_version_id ? 'analysis-update' : job.reason);
      await client.query(`
        UPDATE analysis_jobs SET state='complete', lease_until=NULL, analysis_version_id=$2,
          facts=$3, evidence_pool=$4, activity=$5 WHERE id=$1
      `, [job.id, id, result.facts, JSON.stringify(result.pool), JSON.stringify(result.activity)]);
      return 1;
    }

    const failures = job.failures + 1;
    const firstFailure = job.first_failure_at ?? now;
    const delay = failures === 1 ? 5 : 15;
    const retry = result.retryable && failures < 3;
    const next = new Date(firstFailure.getTime() + delay * 60_000);
    const dataId = job.data_version_id ?? await publish(client, job, result.facts, {
      method: 'Data version', paragraphs: [], activity: result.activity, fallbackReason: result.error,
      generationMs: result.generationMs, skill: { id: job.skill.id, version: job.skill.version },
    }, job.reason);
    await client.query(`
      UPDATE analysis_jobs SET state=$2, failures=$3, first_failure_at=$4, next_attempt_at=$5, lease_until=NULL,
        data_version_id=$6, facts=$7, evidence_pool=$8, activity=$9, last_error=$10 WHERE id=$1
    `, [job.id, retry ? 'pending' : 'unavailable', failures, firstFailure, next, dataId, result.facts,
      JSON.stringify(result.pool), JSON.stringify(result.activity), result.error]);
    return job.data_version_id ? 0 : 1;
  });
}
