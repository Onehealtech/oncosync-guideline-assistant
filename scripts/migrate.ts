import { readFileSync } from 'node:fs';
import pg from 'pg';

// npm run db:patient | npm run db:guideline. Everything runs in one transaction: all or nothing.
const FILES = {
  patient: ['001_assistant', '002_security', '003_clinical_dev_tables'],
  'patient-real': ['001_assistant', '002_security'],            // RDS: no made-up tables
  guideline: ['001_knowledge', '002_functions'],
} as const;
const PASSWORDS = { patient: { app_api: 'APP_API_PASSWORD' }, 'patient-real': { app_api: 'APP_API_PASSWORD' },
  guideline: { guideline_reader: 'GUIDELINE_READER_PASSWORD', guideline_loader: 'GUIDELINE_LOADER_PASSWORD' } } as const;

export async function migrate(target: keyof typeof FILES, connectionString: string, passwords = true) {
  const c = new pg.Client({ connectionString }); await c.connect();
  const dir = target === 'guideline' ? 'guideline' : 'patient', marker = target === 'guideline' ? 'knowledge.chunk' : 'assistant.session';
  try {
    if ((await c.query('select to_regclass($1) as t', [marker])).rows[0].t) { console.log(`${target}: already set up, nothing changed`); return; }
    await c.query('begin');
    for (const f of FILES[target]) await c.query(readFileSync(new URL(`../sql/${dir}/${f}.sql`, import.meta.url), 'utf8'));
    if (passwords) for (const [role, key] of Object.entries(PASSWORDS[target])) {
      const pw = process.env[key]; if (!pw) throw new Error(`Set ${key} in .env`);
      await c.query(`alter role ${role} password ${c.escapeLiteral(pw)}`);
    }
    await c.query('commit'); console.log(`${target}: ready`);
  } catch (e) { await c.query('rollback').catch(() => {}); throw e; } finally { await c.end(); }
}
if (process.argv[1]?.endsWith('migrate.ts')) {
  const t = process.argv[2] as keyof typeof FILES;
  if (!(t in FILES)) throw new Error('use: patient | patient-real | guideline');
  const key = t === 'guideline' ? 'GUIDELINE_DB_ADMIN_URL' : 'PATIENT_DB_ADMIN_URL', url = process.env[key];
  if (!url) throw new Error(`Set ${key} in .env`);
  await migrate(t, url);
}
