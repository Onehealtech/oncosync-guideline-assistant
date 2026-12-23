import pg from 'pg';

// Made-up patients for development. Refuses to run once the real views have replaced the dev tables.
export const DEMO = { tenant: 'demo-hospital', clinician: 'demo-doctor', other: 'other-doctor' };
export const PATIENTS: Record<string, [string, string, string?][]> = {
  'demo-ready': [['er_status', 'positive'], ['pr_status', 'negative'], ['her2_status', 'positive'], ['stage_clinical', 'II']],
  'demo-conflict': [['er_status', 'positive'], ['stage_clinical', 'II'], ['her2_status', 'positive', 'biopsy'], ['her2_status', 'negative', 'resection']],
  'demo-incomplete': [['er_status', 'positive']],
};
export async function seed(connectionString: string) {
  const c = new pg.Client({ connectionString }); await c.connect();
  try {
    const kind = (await c.query(`select relkind from pg_class where oid = to_regclass('assistant_clinical.fact_record')`)).rows[0]?.relkind;
    if (kind !== 'r') throw new Error('the development tables are not here, so nothing was seeded');
    await c.query('begin');
    await c.query(`select set_config('app.tenant_id', $1, true)`, [DEMO.tenant]);
    await c.query('delete from assistant_clinical.fact_record where tenant_id = $1', [DEMO.tenant]);
    await c.query('delete from assistant_clinical.patient_access where tenant_id = $1', [DEMO.tenant]);
    for (const [patient, facts] of Object.entries(PATIENTS)) {
      await c.query(`insert into assistant_clinical.patient_access (tenant_id, patient_id, clinician_id, relation) values ($1,$2,$3,'treating')`, [DEMO.tenant, patient, DEMO.clinician]);
      for (const [key, value, specimen] of facts) await c.query(
        `insert into assistant_clinical.fact_record (tenant_id, patient_id, fact_key, value, specimen_id, observed_at, origin, verified_by, verified_at)
         values ($1,$2,$3,$4,$5, now() - interval '30 days', 'manual', 'demo-pathologist', now())`, [DEMO.tenant, patient, key, JSON.stringify(value), specimen ?? 'biopsy']);
    }
    await c.query('commit'); console.log(`seeded ${Object.keys(PATIENTS).length} made-up patients`);
  } catch (e) { await c.query('rollback').catch(() => {}); throw e; } finally { await c.end(); }
}
if (process.argv[1]?.endsWith('seed-patients.ts')) {
  if (!process.env.PATIENT_DB_ADMIN_URL) throw new Error('Set PATIENT_DB_ADMIN_URL in .env');
  await seed(process.env.PATIENT_DB_ADMIN_URL);
}
