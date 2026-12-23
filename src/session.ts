import { audit, readGuideline, withTenant, type Databases, type Tx } from './db.js';
import type pg from 'pg';
import { newHandle, sha256 } from './security.js';

export interface Who { tenantId: string; clinicianId: string; scopes: string[] }
export interface SessionRow {
  session_id: string; tenant_id: string; clinician_id: string; patient_id: string;
  purpose_of_use: 'treatment' | 'mdt_review'; version_ids: string[];
}
export class Denied extends Error {}
export class NotReady extends Error {}

export async function hasPatientAccess(tx: Tx, clinicianId: string, patientId: string): Promise<boolean> {
  const { rowCount } = await tx.query(
    `select 1 from assistant_clinical.patient_access
     where clinician_id = $1 and patient_id = $2 and valid_from <= now() and (valid_to is null or valid_to > now()) limit 1`,
    [clinicianId, patientId]);
  return rowCount === 1;
}

export interface VoiceProvider { mintToken(): Promise<{ token: string; conversationId: string }> }

// #region openworkspace
/**
 * The frontend calls this when a patient workspace is opened. It is the only place a patient id is accepted,
 * and access is checked before it is stored. Opening another workspace ends the previous session.
 */
export async function openWorkspace(db: Databases, who: Who, patientId: string, traceId: string): Promise<void> {
  const ok = await withTenant(db.patient, who.tenantId, async tx => {
    const allowed = await hasPatientAccess(tx, who.clinicianId, patientId);
    if (allowed) {
      await tx.query(
        `insert into assistant.open_workspace (tenant_id, clinician_id, patient_id) values ($1,$2,$3)
         on conflict (tenant_id, clinician_id) do update set patient_id = excluded.patient_id, opened_at = now()`,
        [who.tenantId, who.clinicianId, patientId]);
      await tx.query(`update assistant.session set status = 'closed' where clinician_id = $1 and patient_id <> $2 and status = 'active'`,
        [who.clinicianId, patientId]);
    }
    await audit(tx, { traceId, tenantId: who.tenantId, actorId: who.clinicianId, actorType: 'clinician',
      action: 'workspace.open', objectType: 'patient', objectId: patientId, outcome: allowed ? 'allowed' : 'denied' });
    return allowed;
  });
  if (!ok) throw new Denied('no patient access');
}
// #endregion openworkspace

// #region start
/**
 * tenantId and clinicianId come from the verified login token. The patient comes from open_workspace and
 * is authorised again here. For voice, ElevenLabs returns the conversation id to this server together
 * with the token, so the link to the patient is stored before the browser holds anything.
 */
export async function startSession(db: Databases, voice: VoiceProvider | null, who: Who, mode: 'text' | 'voice',
  purpose: SessionRow['purpose_of_use'], traceId: string) {
  const patientId = await withTenant(db.patient, who.tenantId, async tx => {
    const { rows } = await tx.query<{ patient_id: string }>('select patient_id from assistant.open_workspace where clinician_id = $1', [who.clinicianId]);
    const id = rows[0]?.patient_id;
    if (!id) throw new NotReady('open_a_patient_first');
    return await hasPatientAccess(tx, who.clinicianId, id) ? id : null;
  });
  if (!patientId) throw new Denied('no patient access');

  const versionIds = await readGuideline(db.guideline, async tx =>
    (await tx.query<{ id: string }>(`select id from knowledge.searchable_version where cancer_type = 'breast'`)).rows.map(r => r.id));
  if (versionIds.length === 0) throw new NotReady('no_guideline_loaded');

  let minted: { token: string; conversationId: string } | null = null, handle: string | null = null;
  if (mode === 'voice') {
    if (!voice) throw new NotReady('voice_not_configured');
    minted = await voice.mintToken();
    handle = newHandle();
  }
  const sessionId = await withTenant(db.patient, who.tenantId, async tx => {
    const { rows } = await tx.query<{ id: string }>(
      `insert into assistant.session (tenant_id, clinician_id, patient_id, purpose_of_use, mode, provider_conversation_id, handle_sha256, version_ids, expires_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8, now() + interval '30 minutes') returning id`,
      [who.tenantId, who.clinicianId, patientId, purpose, mode, minted?.conversationId ?? null, handle && sha256(handle), versionIds]);
    await audit(tx, { traceId, tenantId: who.tenantId, actorId: who.clinicianId, actorType: 'clinician',
      action: 'session.start', objectType: 'session', objectId: rows[0]!.id, outcome: 'allowed', purpose, detail: { mode } });
    return rows[0]!.id;
  });
  // patientId goes back so the page can check that it shows the same workspace before it continues.
  return { sessionId, patientId, ...(minted ? { conversationToken: minted.token, handle } : {}) };
}
// #endregion start

// #region resolve
/** Every voice tool call: both identifiers must match one live session, and access is checked again now. */
export async function resolveToolCaller(pool: pg.Pool, conversationId: string | undefined, handle: string | undefined): Promise<SessionRow> {
  if (!conversationId || !handle) throw new Denied('missing session identifiers');
  const { rows } = await pool.query<SessionRow>('select * from assistant.resolve_session($1, $2)', [conversationId, sha256(handle)]);
  const s = rows[0];
  if (!s) throw new Denied('no matching live session');
  if (!await withTenant(pool, s.tenant_id, tx => hasPatientAccess(tx, s.clinician_id, s.patient_id)))
    throw new Denied('patient access was withdrawn');
  return s;
}

/** Every typed question: the session must be live and belong to the logged-in clinician. */
export async function ownSession(pool: pg.Pool, who: Who, sessionId: string): Promise<SessionRow> {
  return withTenant(pool, who.tenantId, async tx => {
    const { rows } = await tx.query<SessionRow>(
      `select id as session_id, tenant_id, clinician_id, patient_id, purpose_of_use, version_ids from assistant.session
       where id = $1 and clinician_id = $2 and status = 'active' and expires_at > now()`, [sessionId, who.clinicianId]);
    const s = rows[0];
    if (!s || !await hasPatientAccess(tx, s.clinician_id, s.patient_id)) throw new Denied('no live session');
    return s;
  });
}
// #endregion resolve
