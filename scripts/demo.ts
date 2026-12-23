import { DEMO, PATIENTS } from './seed-patients.js';

// npm run demo, while npm run dev is running in another terminal. Asks one question per made-up patient.
const base = `http://127.0.0.1:${process.env.PORT ?? 8787}/v1/assistant`;
const call = async (method: string, path: string, body?: object, clinician = DEMO.clinician) => {
  const r = await fetch(base + path, { method, headers: { 'x-dev-tenant': DEMO.tenant, 'x-dev-clinician': clinician, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text(); return { status: r.status, json: text ? JSON.parse(text) : null };
};
try { await call('GET', '/'); } catch { console.log('The service is not running. Start it in another terminal with: npm run dev'); process.exit(1); }
for (const patient of Object.keys(PATIENTS)) {
  await call('PUT', '/open-workspace', { patient_id: patient });
  const s = await call('POST', '/sessions', { mode: 'text' });
  if (s.status !== 201) { console.log(`${patient}: could not start (${s.json?.error})`); process.exitCode = 1; continue; }
  const a = await call('POST', `/sessions/${s.json.sessionId}/questions`, { question: 'Which pathways apply?', focus: 'treatment_pathways' });
  console.log(`\n${patient}: ${a.json.status}\n  "${a.json.spoken_text}"`);
}
const refused = await call('PUT', '/open-workspace', { patient_id: 'demo-ready' }, DEMO.other);
console.log(`\nA doctor without access: ${refused.status === 403 ? 'refused (403), as it should be' : `UNEXPECTED ${refused.status}`}`);
if (refused.status !== 403) process.exitCode = 1;
