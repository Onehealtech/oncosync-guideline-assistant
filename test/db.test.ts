// Creates two throwaway databases, runs everything against them, then deletes them.
// TEST_PATIENT_ADMIN_URL:   your local PostgreSQL.
// TEST_GUIDELINE_ADMIN_URL: local Supabase (it has pgvector).
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { askGuideline, type Ports } from '../src/answer.js';
import { withTenant, type Databases } from '../src/db.js';
import { fakePorts, fakeVector } from '../src/providers/fake.js';
import { sha256 } from '../src/security.js';
import { buildServer } from '../src/server.js';
import { openWorkspace, startSession, type SessionRow } from '../src/session.js';
import { loadGuideline } from '../scripts/load-guideline.js';
import { migrate } from '../scripts/migrate.js';

const P_URL = process.env.TEST_PATIENT_ADMIN_URL, G_URL = process.env.TEST_GUIDELINE_ADMIN_URL;
if (!P_URL || !G_URL) throw new Error('Set TEST_PATIENT_ADMIN_URL and TEST_GUIDELINE_ADMIN_URL in .env');
for (const u of [P_URL, G_URL]) if (!/^(localhost|127\.0\.0\.1|\[::1\]|)$/.test(new URL(u).hostname)) throw new Error('Tests only run against databases on this computer.');
const suffix = randomUUID().slice(0, 8), P_DB = `oneheal_test_p_${suffix}`, G_DB = `oneheal_test_g_${suffix}`;
const at = (url: string, db: string) => { const u = new URL(url); u.pathname = `/${db}`; return u.toString(); };
const as = (url: string, db: string, role: string) => new pg.Pool({ connectionString: at(url, db), options: `-c role=${role}`, max: 4 });
const admin = new pg.Pool({ connectionString: at(P_URL, P_DB) }), gAdmin = new pg.Pool({ connectionString: at(G_URL, G_DB) });
const api = as(P_URL, P_DB, 'app_api'), reader = as(G_URL, G_DB, 'guideline_reader');
const db: Databases = { patient: api, guideline: reader };
const T1 = 'hospital-one', T2 = 'hospital-two', C1 = 'doctor-one', C2 = 'doctor-two', P1 = 'patient-one', P2 = 'patient-two';
const FILE = readFileSync(new URL('../guidelines/synthetic-breast.json', import.meta.url), 'utf8');
const edit = (f: (g: any) => void) => { const g = JSON.parse(FILE); f(g); return JSON.stringify(g); };
const LOADER = () => at(G_URL, G_DB);
const run = async (url: string, sql: string[]) => { const c = new pg.Client({ connectionString: url }); await c.connect(); try { for (const q of sql) await c.query(q); } finally { await c.end(); } };

const seedFact = (t: string, p: string, key: string, value: string, specimen = 'b1', verified = true) => withTenant(admin, t, tx => tx.query(
  `insert into assistant_clinical.fact_record (tenant_id, patient_id, fact_key, value, observed_at, origin, specimen_id, verified_by, verified_at)
   values ($1,$2,$3,$4,'2026-11-01','manual',$5,$6::text,case when $6::text is null then null else now() end)`, [t, p, key, JSON.stringify(value), specimen, verified ? 'VERIFIER' : null]));
const grantAccess = (t: string, p: string, c: string) => withTenant(admin, t, tx => tx.query(
  `insert into assistant_clinical.patient_access (tenant_id,patient_id,clinician_id,relation) values ($1,$2,$3,'treating')`, [t, p, c]));
const read = async (t: string, sql: string, p: unknown[] = []) => withTenant(admin, t, async tx => (await tx.query(sql, p)).rows);

let calls = 0, conv = 0; const seen: string[] = [];
const ports: Ports = { ...fakePorts, synthesise: async (i, sig) => { calls++; seen.push(JSON.stringify({ facts: i.facts, evidence: i.evidence })); return fakePorts.synthesise(i, sig); } };
const voice = { mintToken: async () => ({ token: 'tok', conversationId: `conv_${++conv}` }) };
const who = (tenantId = T1, clinicianId = C1) => ({ tenantId, clinicianId, scopes: ['assistant:use'] });
const open = async (w = who(), p = P1) => { await openWorkspace(db, w, p, 'trace'); return startSession(db, voice, w, 'voice', 'mdt_review', 'trace'); };
const row = async (id: string, t = T1): Promise<SessionRow & { provider_conversation_id: string }> => (await read(t, 'select id as session_id, * from assistant.session where id=$1', [id]))[0];
const ask = async (q: string, p = ports, s?: SessionRow, budget?: Parameters<typeof askGuideline>[7]) => {
  const session = s ?? await row((await open()).sessionId);
  return { session, reply: await askGuideline(db, p, session, q, 'treatment_pathways', 't', false, budget) };
};
const answerOf = async (s: SessionRow) => (await read(T1, 'select * from assistant.answer where session_id=$1', [s.session_id]))[0];

before(async () => {
  await run(P_URL, [`create database ${P_DB}`]); await run(G_URL, [`create database ${G_DB}`]);
  await migrate('patient', at(P_URL, P_DB), false); await migrate('guideline', at(G_URL, G_DB), false);
  await admin.query('grant app_api to current_user'); await gAdmin.query('grant guideline_reader, guideline_loader to current_user');
  await loadGuideline(LOADER(), FILE, 'publisher', fakePorts.embed);
  await grantAccess(T1, P1, C1); await grantAccess(T2, P2, C2);
  for (const [t, p] of [[T1, P1], [T2, P2]] as const) for (const [k, v] of [['er_status', 'positive'], ['pr_status', 'negative'], ['her2_status', 'positive'], ['stage_clinical', 'II']] as const) await seedFact(t, p, k, v);
});
after(async () => {
  for (const p of [admin, gAdmin, api, reader]) await p.end();
  await run(P_URL, [`drop database if exists ${P_DB} with (force)`]); await run(G_URL, [`drop database if exists ${G_DB} with (force)`]);
});

test('happy path across both databases: grounded, spoken, audited, footnote included', async () => {
  const { session, reply } = await ask('What pathways apply?');
  assert.equal(reply.status, 'ready'); assert.match(reply.spoken_text, /option Alpha/); assert.match(reply.spoken_text, /Not recorded: menopausal status/);
  const a = await answerOf(session);
  assert.equal(a.body.evidence.find((e: any) => e.headingPath[1].startsWith('HER2 positive')).applicability.label, 'recorded_facts_match');
  assert.ok(a.body.claims.some((c: any) => /cardiac/.test(c.text)));
  assert.ok((await read(T1, 'select 1 from assistant.retrieval_audit where answer_id=$1 and cited', [a.id])).length >= 1);
  assert.equal((await read(T1, 'select 1 from assistant.audit_event where object_id=$1', [a.id])).length, 1);
});
test('a repeated tool call returns the stored answer without a second model call', async () => {
  const n = calls, { session } = await ask('Same question?'); await ask(' same  QUESTION? ', ports, session); assert.equal(calls - n, 1);
});
test('two simultaneous identical calls run the model once', async () => {
  const s = await row((await open()).sessionId), n = calls; await Promise.all([1, 2].map(() => ask('Race question?', ports, s))); assert.equal(calls - n, 1);
});
test('conflicting HER2 between specimens: abstains and never calls the model', async () => {
  await grantAccess(T1, 'patient-conflict', C1); await seedFact(T1, 'patient-conflict', 'stage_clinical', 'II');
  await seedFact(T1, 'patient-conflict', 'her2_status', 'positive', 'b1'); await seedFact(T1, 'patient-conflict', 'her2_status', 'negative', 'r1');
  const s = await row((await open(who(), 'patient-conflict')).sessionId), n = calls; assert.equal((await ask('What pathways apply?', ports, s)).reply.status, 'abstained'); assert.equal(calls, n);
});
test('a made-up citation is never shown', async () => {
  const bad: Ports = { ...ports, synthesise: async () => ({ modelRef: 'f', promptVersion: 'p', output: { can_answer: true, headline: { text: 'x', chunk_ids: [randomUUID()], fact_keys: [] }, claims: [], cannot_determine: [] } }) };
  const { session, reply } = await ask('Another question?', bad); assert.equal(reply.status, 'abstained'); assert.equal((await answerOf(session)).abstain_reason, 'unknown_citation');
});
test('slow model: voice gets "pending" in time and the answer still lands', async () => {
  const t0 = Date.now(), slow: Ports = { ...ports, synthesise: async (i, sig) => { await new Promise(r => setTimeout(r, 800)); return ports.synthesise(i, sig); } };
  const s = await row((await open()).sessionId), { reply } = await ask('Slow question?', slow, s, { voiceMs: 250, totalMs: 5000, maxEvidenceChars: 60000 });
  assert.equal(reply.status, 'pending'); assert.ok(Date.now() - t0 < 750);
  await new Promise(r => setTimeout(r, 1200)); assert.equal((await answerOf(s)).status, 'ready');
});
test('AI outage and guideline database outage: safe reply, failure recorded', async () => {
  const s = await row((await open()).sessionId), down = await ask('Outage question?', { ...ports, synthesise: async () => { throw new Error('503 secret detail'); } }, s);
  assert.equal(down.reply.status, 'unavailable'); assert.doesNotMatch(down.reply.spoken_text, /secret/); assert.equal((await answerOf(s)).status, 'failed');
  const s2 = await row((await open()).sessionId), dead = new pg.Pool({ host: '127.0.0.1', port: 1, connectionTimeoutMillis: 300 });
  assert.equal((await askGuideline({ patient: api, guideline: dead }, ports, s2, 'Database down?', 'treatment_pathways', 't')).status, 'unavailable'); assert.equal((await answerOf(s2)).status, 'failed'); await dead.end();
});

test('a clinician cannot open a workspace they have no access to, and the denial is audited', async () => {
  await assert.rejects(openWorkspace(db, who(), P2, 't')); assert.equal((await read(T1, `select 1 from assistant.audit_event where object_id=$1 and outcome='denied'`, [P2])).length, 1);
});
test('opening another workspace ends the running session', async () => {
  await grantAccess(T1, 'patient-next', C1); const s = await open(); await openWorkspace(db, who(), 'patient-next', 't');
  assert.equal((await read(T1, 'select status from assistant.session where id=$1', [s.sessionId]))[0].status, 'closed');
});
test('tenant isolation in the database', async () => {
  assert.equal((await withTenant(api, T1, tx => tx.query('select * from assistant_clinical.fact_record where patient_id=$1', [P2]))).rowCount, 0);
  assert.equal((await api.query('select * from assistant_clinical.fact_record')).rowCount, 0, 'no tenant set means no rows');
  await assert.rejects(withTenant(api, T1, tx => tx.query(`insert into assistant.audit_event (trace_id,tenant_id,actor_type,action,object_type,object_id,outcome) values ('t',$1,'service','a','b','c','allowed')`, [T2])), /row-level security/);
});
test('a session cannot be re-pointed at another patient or revived', async () => {
  const id = (await open()).sessionId;
  await assert.rejects(withTenant(api, T1, tx => tx.query('update assistant.session set patient_id=$2 where id=$1', [id, P2])), /immutable/);
  await withTenant(api, T1, tx => tx.query(`update assistant.session set status='revoked' where id=$1`, [id]));
  await assert.rejects(withTenant(api, T1, tx => tx.query(`update assistant.session set status='active' where id=$1`, [id])), /immutable/);
});
test('audit is append-only, even for the owner', async () => { await assert.rejects(withTenant(admin, T1, tx => tx.query('delete from assistant.audit_event')), /append-only/); });
test('least privilege: the service reads patient records but cannot change them, and cannot write guidelines', async () => {
  await assert.rejects(api.query('update assistant_clinical.fact_record set value=null'), /permission denied/);
  await assert.rejects(reader.query('select * from knowledge.chunk'), /permission denied/);
  await assert.rejects(reader.query(`update knowledge.guideline_version set status='withdrawn'`), /permission denied/);
});

const SECRETS = { toolSecret: 'tool', webhookSecret: 'hook', internalSecret: 'internal' };
const server = (w = who(), p = ports) => buildServer({ db, ports: p, voice, ...SECRETS, authenticate: async () => w });
test('HTTP, voice: forged tool calls are refused and all four tools work', async () => {
  const b = await open(who(T2, C2), P2), a = await open(), ca = (await row(a.sessionId)).provider_conversation_id, cb = (await row(b.sessionId, T2)).provider_conversation_id, app = server();
  const call = (h: Record<string, string>, body: object = { question: 'What pathways apply?', focus: 'treatment_pathways' }, tool = 'ask-guideline-question') => app.inject({ method: 'POST', url: `/v1/tools/${tool}`, headers: h, payload: body });
  const ok = { authorization: 'Bearer tool', 'x-conversation-id': ca, 'x-session-handle': a.handle! };
  const first = await call(ok); assert.equal(first.json().status, 'ready'); assert.deepEqual(Object.keys(first.json()).sort(), ['on_screen', 'spoken_text', 'status']);
  const ready = (await call(ok, { focus: 'missing_information' }, 'get-case-readiness')).json(); assert.match(ready.spoken_text, /Not recorded: menopausal status/); assert.equal(ready.facts, undefined);
  assert.equal((await call(ok, {}, 'get-latest-answer')).json().status, 'ready');
  assert.match((await call(ok, { item_number: 1 }, 'explain-evidence-item')).json().spoken_text, /page 1/);
  assert.equal((await call(ok, { item_number: 19 }, 'explain-evidence-item')).json().status, 'needs_clarification');
  assert.equal((await call({ ...ok, authorization: 'Bearer wrong' })).statusCode, 401);
  assert.equal((await call({ ...ok, 'x-conversation-id': cb })).statusCode, 403, 'own handle with another conversation');
  assert.equal((await call({ ...ok, 'x-session-handle': 'guess' })).statusCode, 403);
  assert.equal((await call(ok, { question: 'What pathways apply?', focus: 'workup', patient_id: P2 })).json().status, 'needs_clarification');
  await withTenant(admin, T1, tx => tx.query('update assistant_clinical.patient_access set valid_to=now() where patient_id=$1', [P1]));
  assert.equal((await call(ok)).statusCode, 403, 'access withdrawn in mid-session');
  await withTenant(admin, T1, tx => tx.query('update assistant_clinical.patient_access set valid_to=null where patient_id=$1', [P1])); await app.close();
});
test('HTTP, typed: open workspace, ask, read, review, and no one else can see it', async () => {
  const app = server(), other = server(who(T1, 'doctor-three')), j = (method: any, url: string, payload?: object, a = app) => a.inject({ method, url, ...(payload ? { payload } : {}) });
  assert.equal((await j('POST', '/v1/assistant/sessions', {}, other)).json().error, 'open_a_patient_first');
  assert.equal((await j('PUT', '/v1/assistant/open-workspace', { patient_id: P2 })).statusCode, 403);
  assert.equal((await j('PUT', '/v1/assistant/open-workspace', { patient_id: P1 })).statusCode, 204);
  const s = (await j('POST', '/v1/assistant/sessions', { mode: 'text' })).json(); assert.equal(s.patientId, P1); assert.equal(s.handle, undefined);
  const url = `/v1/assistant/sessions/${s.sessionId}`, q = { question: 'What pathways apply?', focus: 'treatment_pathways' };
  assert.equal((await j('POST', `${url}/questions`, q)).json().status, 'ready'); assert.equal((await j('POST', `${url}/questions`, q, other)).statusCode, 403);
  const list = (await j('GET', `${url}/answers`)).json(); assert.equal(list.length, 1); assert.equal((await j('GET', `${url}/answers`, undefined, other)).json().length, 0);
  const rv = `/v1/assistant/answers/${list[0].id}/reviews`; assert.equal((await j('POST', rv, { verdict: 'useful' })).statusCode, 201); assert.equal((await j('POST', rv, { verdict: 'useful' }, other)).statusCode, 403);
  assert.equal((await j('POST', `${url}/questions`, { ...q, patient_id: P2 })).statusCode, 400);
  assert.equal((await j('POST', `${url}/close`)).statusCode, 204); assert.equal((await j('POST', `${url}/questions`, q)).statusCode, 403); await app.close(); await other.close();
});
test('HTTP, background: webhook replay, housekeeping and health', async () => {
  const app = server(), body = JSON.stringify({ type: 'post_call_transcription', data: { conversation_id: 'c1', transcript: [{ message: 'PHI' }] } }), t = Math.floor(Date.now() / 1000);
  const hook = (sig: string) => app.inject({ method: 'POST', url: '/v1/webhooks/elevenlabs', headers: { 'content-type': 'application/json', 'elevenlabs-signature': sig }, payload: body });
  const sig = `t=${t},v0=${createHmac('sha256', 'hook').update(`${t}.${body}`).digest('hex')}`;
  assert.equal((await hook('t=1,v0=bad')).statusCode, 401); assert.equal((await hook(sig)).statusCode, 200); assert.equal((await hook(sig)).statusCode, 200);
  const got = (await admin.query('select * from assistant.webhook_receipt')).rows; assert.equal(got.length, 1); assert.doesNotMatch(JSON.stringify(got), /PHI/); assert.equal(got[0].body_sha256, sha256(body));
  const { session } = await ask('Will time out?'); await withTenant(admin, T1, tx => tx.query(`update assistant.answer set status='pending', created_at=now()-interval '5 minutes' where session_id=$1`, [session.session_id]));
  await withTenant(admin, T1, tx => tx.query(`update assistant.context_snapshot set created_at=now()-interval '91 days' where session_id=$1`, [session.session_id]));
  const auth = { authorization: 'Bearer internal' };
  assert.equal((await app.inject({ method: 'POST', url: '/internal/housekeeping' })).statusCode, 403);
  const h = (await app.inject({ method: 'POST', url: '/internal/housekeeping', headers: auth })).json(); assert.equal(h.answers_failed, 1); assert.equal(h.snapshots_cleared, 1);
  assert.equal((await answerOf(session)).status, 'failed'); assert.equal((await app.inject({ url: '/internal/health', headers: auth })).json().healthy, true); await app.close();
});

test('OR-ed phrases find text that a whole question would miss', async () => {
  const q = 'Which systemic therapy options should the board consider for HER2 positive disease';
  assert.equal((await gAdmin.query(`select 1 from knowledge.chunk where fts @@ websearch_to_tsquery('english',$1)`, [q])).rowCount, 0);
  const r = await reader.query(`select text_rank from knowledge.hybrid_search((select array_agg(id) from knowledge.searchable_version),1::smallint,$1::extensions.halfvec(1024),array['HER2 positive','systemic therapy'])`, [`[${fakeVector('zzz')}]`]);
  assert.ok(r.rows.some(x => x.text_rank === 1));
});
test('the load script refuses bad files and changes nothing', async () => {
  const bad: [RegExp, string, string][] = [
    [/does not permit: embedding/, edit(g => { g.version.label = 'x'; g.licence.permits.embedding = false; }), 'publisher'],
    [/different people/, edit(g => { g.version.label = 'x'; }), 'synthetic-reviewer'],
    [/real embedding provider/, edit(g => { g.document.publisher = 'NCCN'; }), 'publisher'],
    [/footnote that is not in the file/, edit(g => { g.sections[0].chunks[0].footnotes = ['nope']; }), 'publisher'],
    [/unknown section/, edit(g => { g.version.label = 'x'; g.coverage_rules[0].section = 'nope'; }), 'publisher'],
    [/impossible pages/, edit(g => { g.sections[0].page_end = 99; }), 'publisher'],
    [/duplicate key/, FILE, 'publisher']];
  for (const [why, file, by] of bad) await assert.rejects(loadGuideline(LOADER(), file, by, fakePorts.embed), why);
  assert.equal((await gAdmin.query('select 1 from knowledge.guideline_version')).rowCount, 1);
});
test('a new version replaces the old one, and running sessions ask for a restart', async () => {
  const s = await row((await open()).sessionId);
  await loadGuideline(LOADER(), edit(g => { g.version.label = '0.2'; }), 'publisher', fakePorts.embed);
  assert.deepEqual((await gAdmin.query('select status from knowledge.guideline_version order by version_label')).rows.map(r => r.status), ['superseded', 'published']);
  await assert.rejects(gAdmin.query(`update knowledge.chunk set content='x'`), /immutable/);
  assert.match((await ask('After the update?', ports, s)).reply.spoken_text, /restart/);
});
test('an expired licence switches retrieval off', async () => {
  const s = await row((await open()).sessionId); await gAdmin.query(`update knowledge.licence_grant set valid_to='2026-01-02'`);
  assert.equal((await ask('After expiry?', ports, s)).reply.status, 'abstained'); await assert.rejects(open(), /no_guideline_loaded/);
  await gAdmin.query(`update knowledge.licence_grant set valid_to='2099-01-01'`);
});
test('no patient identifier reaches the model or the guideline search', async () => {
  assert.ok(seen.length); for (const s of seen) for (const id of [P1, T1, C1, 'VERIFIER', 'specimen', 'observedAt', '2026-11-01']) assert.ok(!s.includes(id), id);
  assert.equal((await read(T1, 'select 1 from assistant.retrieval_audit where query_text ilike any($1)', [[P1, T1, C1].map(x => `%${x}%`)])).length, 0);
  assert.deepEqual(fakePorts.extractTerms('For Priya Sharma, is adjuvant radiotherapy listed?'), ['radiotherapy', 'adjuvant']);
});
