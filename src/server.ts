import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { askGuideline, type Ports } from './answer.js';
import { AskGuidelineInput, CaseReadinessInput, EmptyInput, ExplainEvidenceInput, type ToolReply } from './contracts.js';
import { withTenant, type Databases } from './db.js';
import { caseReadiness, explainEvidence, latestAnswer } from './readouts.js';
import { safeEqual, sha256, verifyWebhook } from './security.js';
import { Denied, NotReady, openWorkspace, ownSession, resolveToolCaller, startSession, type SessionRow, type VoiceProvider, type Who } from './session.js';

export interface Deps {
  db: Databases; ports: Ports; voice: VoiceProvider | null;
  toolSecret: string; webhookSecret: string; internalSecret: string;
  authenticate(req: FastifyRequest): Promise<Who>;          // your existing OneHeal login token. Throws Denied.
  logger?: boolean;
}

export function buildServer(d: Deps) {
  const app = Fastify({ bodyLimit: 5_000_000, genReqId: () => randomUUID(), logger: d.logger ?? false });
  // Keep the exact bytes: the webhook signature covers them.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    (req as FastifyRequest & { raw_body: string }).raw_body = body as string;
    try { done(null, body === '' ? {} : JSON.parse(body as string)); }
    catch { done(Object.assign(new Error('invalid JSON'), { statusCode: 400 }), undefined); }
  });
  app.setErrorHandler((e, req, reply) => {
    if (e instanceof Denied) return reply.code(403).send({ error: 'forbidden', trace_id: req.id });
    if (e instanceof NotReady) return reply.code(409).send({ error: e.message, trace_id: req.id });
    if (e instanceof z.ZodError) return reply.code(400).send({ error: 'invalid_input', trace_id: req.id });
    const status = (e as { statusCode?: number }).statusCode ?? 500;
    req.log.error({ name: (e as Error).name }, 'request failed');       // never log the message: it may hold clinical text
    return reply.code(status).send({ error: status < 500 ? 'bad_request' : 'internal', trace_id: req.id });
  });

  // #region browser
  // ---- Browser -> service. Every route needs the clinician's own login token.
  const user = async (req: FastifyRequest) => {
    const who = await d.authenticate(req);
    if (!who.scopes.includes('assistant:use')) throw new Denied('scope');
    return who;
  };
  const Id = z.object({ id: z.uuid() });

  app.put('/v1/assistant/open-workspace', async (req, reply) => {
    const { patient_id } = z.object({ patient_id: z.string().min(1).max(100) }).strict().parse(req.body);
    await openWorkspace(d.db, await user(req), patient_id, req.id);
    return reply.code(204).send();
  });
  app.post('/v1/assistant/sessions', async (req, reply) => {
    const who = await user(req);
    const { mode } = z.object({ mode: z.enum(['text', 'voice']).default('text') }).strict().parse(req.body ?? {});
    return reply.code(201).send(await startSession(d.db, d.voice, who, mode, 'mdt_review', req.id));
  });
  app.post('/v1/assistant/sessions/:id/questions', async req => {
    const who = await user(req), input = AskGuidelineInput.parse(req.body);
    const s = await ownSession(d.db.patient, who, Id.parse(req.params).id);
    return askGuideline(d.db, d.ports, s, input.question, input.focus, req.id);
  });
  // The page polls this, so a slow or voice-started answer still appears.
  app.get('/v1/assistant/sessions/:id/answers', async req => {
    const who = await user(req), { id } = Id.parse(req.params);
    return withTenant(d.db.patient, who.tenantId, async tx => (await tx.query(
      `select a.id, a.question, a.focus, a.status, a.abstain_reason, a.body, a.created_at from assistant.answer a
       join assistant.session s on s.id = a.session_id where s.id = $1 and s.clinician_id = $2 order by a.created_at desc limit 20`,
      [id, who.clinicianId])).rows);
  });
  app.post('/v1/assistant/answers/:id/reviews', async (req, reply) => {
    const who = await user(req), { id } = Id.parse(req.params);
    const r = z.object({ verdict: z.enum(['useful', 'incomplete', 'incorrect', 'unsafe']), comment: z.string().max(2000).optional() }).strict().parse(req.body);
    const n = await withTenant(d.db.patient, who.tenantId, async tx => (await tx.query(
      `insert into assistant.answer_review (tenant_id, answer_id, reviewer_id, verdict, comment)
       select a.tenant_id, a.id, $2, $3, $4 from assistant.answer a join assistant.session s on s.id = a.session_id
       where a.id = $1 and s.clinician_id = $2`, [id, who.clinicianId, r.verdict, r.comment ?? null])).rowCount);
    if (!n) throw new Denied('not your answer');
    return reply.code(201).send({ status: 'stored' });
  });
  app.post('/v1/assistant/sessions/:id/close', async (req, reply) => {
    const who = await user(req);
    await withTenant(d.db.patient, who.tenantId, tx => tx.query(
      `update assistant.session set status = 'closed' where id = $1 and clinician_id = $2 and status = 'active'`, [Id.parse(req.params).id, who.clinicianId]));
    return reply.code(204).send();
  });
  // #endregion browser

  // #region tools
  // ---- ElevenLabs -> service. The three headers are filled in by configuration, never by its LLM.
  const tool = <T>(path: string, schema: z.ZodType<T>, run: (s: SessionRow, input: T, traceId: string) => Promise<ToolReply>) =>
    app.post(`/v1/tools/${path}`, async (req: FastifyRequest, reply: FastifyReply) => {
      const h = req.headers as Record<string, string | undefined>;
      if (!safeEqual(h.authorization ?? '', `Bearer ${d.toolSecret}`)) return reply.code(401).send({ error: 'unauthorised' });
      let s: SessionRow;
      try { s = await resolveToolCaller(d.db.patient, h['x-conversation-id'], h['x-session-handle']); }
      catch (e) {
        if (!(e instanceof Denied)) throw e;                            // one neutral reply for every refusal
        return reply.code(403).send({ status: 'unavailable', on_screen: false, spoken_text: 'This session has ended. Please restart the assistant.' });
      }
      const input = schema.safeParse(req.body ?? {});
      if (!input.success) return { status: 'needs_clarification', on_screen: false, spoken_text: 'Could you rephrase the question?' };
      const { status, spoken_text, on_screen } = await run(s, input.data, req.id);
      return { status, spoken_text, on_screen };                        // nothing else ever leaves for ElevenLabs
    });
  tool('ask-guideline-question', AskGuidelineInput, (s, i, t) => askGuideline(d.db, d.ports, s, i.question, i.focus, t));
  tool('get-case-readiness', CaseReadinessInput, (s, i) => caseReadiness(d.db.patient, s, i.focus));
  tool('get-latest-answer', EmptyInput, s => latestAnswer(d.db.patient, s));
  tool('explain-evidence-item', ExplainEvidenceInput, (s, i) => explainEvidence(d.db.patient, s, i.item_number));
  // #endregion tools

  // #region background
  // ---- Post-call webhook: verify, record once, answer 200. The transcript is never stored.
  app.post('/v1/webhooks/elevenlabs', async (req, reply) => {
    const raw = (req as FastifyRequest & { raw_body: string }).raw_body ?? '';
    if (!d.webhookSecret || !verifyWebhook(raw, req.headers['elevenlabs-signature'] as string | undefined, d.webhookSecret)) return reply.code(401).send();
    const e = req.body as { type?: string; data?: { conversation_id?: string } };
    if (e.type && e.data?.conversation_id) await d.db.patient.query(
      `insert into assistant.webhook_receipt (provider, event_key, body_sha256) values ('elevenlabs',$1,$2) on conflict do nothing`,
      [`${e.type}:${e.data.conversation_id}`, sha256(raw)]);
    return reply.code(200).send();
  });

  // ---- n8n -> service. Counts only: n8n never sees patient data.
  const internal = (req: FastifyRequest) => { if (!d.internalSecret || !safeEqual(req.headers.authorization ?? '', `Bearer ${d.internalSecret}`)) throw new Denied('internal'); };
  app.post('/internal/housekeeping', async req => {
    internal(req);
    const { rows } = await d.db.patient.query('select * from assistant.housekeeping()');
    return { answers_failed: Number(rows[0].answers_failed), sessions_closed: Number(rows[0].sessions_closed), snapshots_cleared: Number(rows[0].snapshots_cleared) };
  });
  app.get('/internal/health', async req => {
    internal(req);
    const ok = (p: Promise<unknown>) => p.then(() => true, () => false);
    const [patient_db, guideline_db, guideline_loaded] = await Promise.all([ok(d.db.patient.query('select 1')), ok(d.db.guideline.query('select 1')),
      d.db.guideline.query('select count(*)::int n from knowledge.searchable_version').then(r => r.rows[0].n > 0, () => false)]);
    return { healthy: patient_db && guideline_db && guideline_loaded, patient_db, guideline_db, guideline_loaded };
  });
  // #endregion background
  return app;
}
