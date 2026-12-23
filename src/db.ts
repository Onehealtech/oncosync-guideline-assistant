import pg from 'pg';

export type Tx = pg.PoolClient;

// #region tenant
/** Every query runs in here. The tenant setting is transaction-local, so a pooled connection cannot leak it. */
export async function withTenant<T>(pool: pg.Pool, tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const tx = await pool.connect();
  try {
    await tx.query('begin');
    await tx.query(`select set_config('app.tenant_id', $1, true), set_config('statement_timeout', '2000', true)`, [tenantId]);
    const out = await fn(tx);
    await tx.query('commit');
    return out;
  } catch (e) {
    await tx.query('rollback').catch(() => {});
    throw e;
  } finally { tx.release(); }
}
// #endregion tenant

// #region guideline
/** Read-only access to the guideline database. No tenant is needed: it holds no patient data. */
export async function readGuideline<T>(pool: pg.Pool, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const tx = await pool.connect();
  try {
    await tx.query('begin read only');
    await tx.query(`select set_config('statement_timeout', '2000', true)`);
    const out = await fn(tx);
    await tx.query('commit');
    return out;
  } catch (e) {
    await tx.query('rollback').catch(() => {});
    throw e;
  } finally { tx.release(); }
}
// #endregion guideline

export interface Databases { patient: pg.Pool; guideline: pg.Pool }

export interface AuditInput {
  traceId: string; tenantId: string; actorId: string | null; actorType: 'clinician' | 'voice_agent' | 'service' | 'system';
  action: string; objectType: string; objectId: string; outcome: 'allowed' | 'denied' | 'error';
  purpose?: string; detail?: Record<string, unknown>;
}
export const audit = (tx: Tx, a: AuditInput) => tx.query(
  `insert into assistant.audit_event (trace_id, tenant_id, actor_id, actor_type, action, object_type, object_id, purpose_of_use, outcome, detail)
   values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
  [a.traceId, a.tenantId, a.actorId, a.actorType, a.action, a.objectType, a.objectId, a.purpose ?? null, a.outcome, a.detail ?? {}]);
