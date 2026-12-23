import type { Fact, Focus, PatientContext } from './contracts.js';
import type { Tx } from './db.js';
import { resolveFact, type FactPolicy, type FactRecord } from './facts.js';
import { sha256 } from './security.js';

// #region policy
// PLACEHOLDERS. The clinical lead must set and sign these lists and windows before any pilot use.
const NEEDED: Record<Focus, string[]> = {
  treatment_pathways: ['er_status', 'pr_status', 'her2_status', 'stage_clinical', 'menopausal_status'],
  workup: ['stage_clinical'],
  follow_up: ['stage_pathological'],
  missing_information: ['er_status', 'pr_status', 'her2_status', 'stage_clinical', 'menopausal_status'],
};
const BLOCKING: Record<Focus, string[]> = {
  treatment_pathways: ['her2_status', 'stage_clinical'], workup: [], follow_up: [], missing_information: [],
};
const POLICY: Record<string, FactPolicy> = { menopausal_status: { maxAgeDays: 365 } };
// #endregion policy

export async function buildContext(tx: Tx, s: { session_id: string; tenant_id: string; patient_id: string }, focus: Focus): Promise<PatientContext> {
  const { rows } = await tx.query(
    `select id, fact_key, value, unit, specimen_id, body_site, observed_at, recorded_at, record_status, origin, report_id, verified_by, supersedes_id
     from assistant_clinical.fact_record where patient_id = $1 and fact_key = any($2)`, [s.patient_id, NEEDED[focus]]);
  const records: FactRecord[] = rows.map(r => ({
    key: r.fact_key, value: r.value, unit: r.unit, recordStatus: r.record_status, supersedesId: r.supersedes_id,
    provenance: { recordId: r.id, origin: r.origin, reportId: r.report_id, specimenId: r.specimen_id, bodySite: r.body_site,
      observedAt: r.observed_at?.toISOString() ?? null, recordedAt: r.recorded_at.toISOString(), verified: r.verified_by !== null } }));
  const asOf = new Date();
  const facts: Record<string, Fact> = Object.fromEntries(
    NEEDED[focus].map(k => [k, resolveFact(k, records, POLICY[k] ?? { maxAgeDays: null }, asOf)]));
  const body = { asOf: asOf.toISOString(), focus, ageYears: null, facts,
    blocking: BLOCKING[focus].filter(k => facts[k]!.status !== 'confirmed') };
  const ins = await tx.query<{ id: string }>(
    `insert into assistant.context_snapshot (tenant_id, session_id, payload, payload_sha256) values ($1,$2,$3,$4) returning id`,
    [s.tenant_id, s.session_id, body, sha256(JSON.stringify(facts))]);
  return { snapshotId: ins.rows[0]!.id, ...body };
}
