import { assessApplicability } from './applicability.js';
import { buildContext } from './context.js';
import type { EvidenceChunk, Fact, Focus, ToolReply } from './contracts.js';
import { audit, readGuideline, withTenant, type Databases } from './db.js';
import { buildQueries, loadEvidence, requiredSections, search, topSections, type Hit } from './retrieval.js';
import { sha256 } from './security.js';
import type { SessionRow } from './session.js';
import { buildSpoken } from './spoken.js';
import { validateAnswer } from './validate.js';

// #region modelfacts
// All that leaves for the LLM about the patient: no record, report or specimen IDs, and no dates.
export interface ModelFact { key: string; status: Fact['status']; value: string | number | boolean | null; unit: string | null }
export const toModelFacts = (facts: Record<string, Fact>): ModelFact[] => Object.values(facts).map(f => ({
  key: f.key, status: f.status,
  value: f.status === 'confirmed' ? f.current!.value : null, unit: f.status === 'confirmed' ? f.current!.unit : null }));
// #endregion modelfacts

export interface Ports {
  embed(texts: string[], signal: AbortSignal): Promise<{ modelId: number; vectors: number[][] }>;
  synthesise(input: { question: string; facts: ModelFact[]; evidence: EvidenceChunk[] }, signal: AbortSignal):
    Promise<{ output: unknown; modelRef: string; promptVersion: string }>;
  extractTerms(question: string): string[];            // dictionary lookup, never free text
}
export interface Budget { voiceMs: number; totalMs: number; maxEvidenceChars: number }
export const BUDGET: Budget = { voiceMs: 9_000, totalMs: 30_000, maxEvidenceChars: 60_000 };

const ABSTAIN: Record<string, string> = {
  blocking_facts: 'I can\'t relate the guideline to this case yet, because key results are missing, conflicting or unverified. They are listed on screen.',
  no_evidence: 'I couldn\'t find a passage in the licensed guideline that answers that. Please check the source directly.',
  evidence_too_large: 'That question covers too much of the guideline to answer safely. Could you narrow it?',
  version_changed: 'The guideline was updated during this session. Please restart the assistant.',
  unsupported: 'I couldn\'t produce an answer that the guideline text fully supports. The relevant pages are on screen.',
};

// #region orchestrate
/**
 * Voice waits at most voiceMs. After that the agent says the answer will appear on screen, and the
 * same run carries on to totalMs. The screen polls for the stored answer, so nothing is lost.
 */
export async function askGuideline(db: Databases, ports: Ports, s: SessionRow, question: string, focus: Focus,
  traceId: string, discreet = false, budget = BUDGET): Promise<ToolReply> {
  const run = produce(db, ports, s, question, focus, traceId, discreet, budget);
  run.catch(() => {});                                 // a late failure is recorded inside produce()
  const late = new Promise<ToolReply>(r => setTimeout(() => r({ status: 'pending', on_screen: true,
    spoken_text: 'This is taking longer than usual. The answer will appear on screen.' }), budget.voiceMs).unref());
  try { return await Promise.race([run, late]); }
  catch { return { status: 'unavailable', on_screen: false, spoken_text: 'The guideline service isn\'t available. Please use the source guideline directly.' }; }
}

async function produce(db: Databases, ports: Ports, s: SessionRow, question: string, focus: Focus,
  traceId: string, discreet: boolean, budget: Budget): Promise<ToolReply> {
  const started = Date.now(), signal = AbortSignal.timeout(budget.totalMs);
  const inTx = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db.patient, s.tenant_id, fn);

  const ctx = await inTx(tx => buildContext(tx, s, focus));
  const factHash = sha256(JSON.stringify(ctx.facts));
  const requestKey = sha256([focus, question.toLowerCase().replace(/\s+/g, ' ').trim(), factHash].join('|'));

  // The same question on an unchanged patient record returns the stored answer, so tool retries are harmless.
  const claim = await inTx(async tx => {
    const ins = await tx.query<{ id: string }>(
      `insert into assistant.answer (tenant_id, session_id, snapshot_id, request_key, question, focus, status)
       values ($1,$2,$3,$4,$5,$6,'pending') on conflict (session_id, request_key) do nothing returning id`,
      [s.tenant_id, s.session_id, ctx.snapshotId, requestKey, question, focus]);
    if (ins.rows[0]) return { id: ins.rows[0].id, fresh: true as const };
    const old = await tx.query<{ id: string; status: ToolReply['status'] | 'failed'; spoken_text: string | null }>(
      'select id, status, spoken_text from assistant.answer where session_id = $1 and request_key = $2', [s.session_id, requestKey]);
    return { ...old.rows[0]!, fresh: false as const };
  });
  if (!claim.fresh) return { status: claim.status === 'failed' ? 'unavailable' : claim.status, on_screen: true,
    spoken_text: claim.spoken_text ?? 'I\'m still working on that. It will appear on screen.' };

  const finish = async (status: 'ready' | 'abstained' | 'failed', spoken: string,
    extra: { reason?: string; body?: unknown; modelRef?: string; promptVersion?: string } = {}): Promise<ToolReply> => {
    await inTx(async tx => {
      await tx.query(`update assistant.answer set status=$2, spoken_text=$3, abstain_reason=$4, body=$5, model_ref=$6, prompt_version=$7, latency_ms=$8 where id=$1`,
        [claim.id, status, spoken, extra.reason ?? null, extra.body ?? null, extra.modelRef ?? null, extra.promptVersion ?? null, Date.now() - started]);
      await audit(tx, { traceId, tenantId: s.tenant_id, actorId: s.clinician_id, actorType: 'voice_agent', action: 'answer.create',
        objectType: 'answer', objectId: claim.id, purpose: s.purpose_of_use, outcome: status === 'failed' ? 'error' : 'allowed',
        detail: { status, reason: extra.reason, snapshotId: ctx.snapshotId, factHash, versionIds: s.version_ids, modelRef: extra.modelRef, promptVersion: extra.promptVersion } });
    });
    return { status: status === 'failed' ? 'unavailable' : status, spoken_text: spoken, on_screen: true };
  };
  const abstain = (reason: keyof typeof ABSTAIN, body?: unknown) =>
    finish('abstained', ABSTAIN[reason]!, { reason, body: body ?? { facts: ctx.facts } });

  try {
    if (ctx.blocking.length) return await abstain('blocking_facts', { facts: ctx.facts, blocking: ctx.blocking });

    const queries = buildQueries(focus, ctx.facts, ports.extractTerms(question));
    const { modelId, vectors } = await ports.embed(queries.map(q => q.text), signal);
    // 1. Guideline database: search and read. 2. Patient database: record what was considered.
    const found = await readGuideline(db.guideline, async tx => {
      const live = await tx.query('select 1 from knowledge.searchable_version where id = any($1::uuid[])', [s.version_ids]);
      if (s.version_ids.length === 0 || live.rowCount !== s.version_ids.length) return null;
      const hits: Hit[] = await search(tx, s.version_ids, modelId, queries, vectors);
      const required = await requiredSections(tx, s.version_ids, focus, ctx.facts);
      const sections = [...new Set([...required, ...topSections(hits, 6)])];
      return { hits, required, evidence: await loadEvidence(tx, sections) };
    });
    if (!found) return await abstain('version_changed');
    const { hits, required, evidence } = found;
    await inTx(async tx => {
      for (const h of hits) await tx.query(
        `insert into assistant.retrieval_audit (tenant_id, answer_id, query_index, query_text, chunk_id, version_id, vector_rank, text_rank, rrf_score, sent_to_model)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [s.tenant_id, claim.id, h.query_index, queries[h.query_index]!.text, h.chunk_id, h.version_id, h.vector_rank, h.text_rank, h.rrf_score, evidence.some(e => e.chunkId === h.chunk_id)]);
    });
    const loaded = new Set(evidence.map(e => e.sectionId));
    if (evidence.length === 0 || required.some(id => !loaded.has(id))) return await abstain('no_evidence');
    // Never trim silently: dropping a required page is exactly the failure this design exists to prevent.
    if (evidence.reduce((n, e) => n + e.content.length, 0) > budget.maxEvidenceChars) return await abstain('evidence_too_large');

    const { output, modelRef, promptVersion } = await ports.synthesise({ question, facts: toModelFacts(ctx.facts), evidence }, signal);
    const v = validateAnswer(output, evidence, ctx.facts);
    const cards = evidence.map((e, i) => ({ item: i + 1, chunkId: e.chunkId, versionId: e.versionId, headingPath: e.headingPath,
      sourceLabel: e.sourceLabel, pages: [e.pageStart, e.pageEnd], contentType: e.contentType, applicability: assessApplicability(e.clinicalTags, ctx.facts) }));
    if (!v.ok) return await finish('abstained', ABSTAIN.unsupported!, { reason: v.reason, body: { facts: ctx.facts, evidence: cards }, modelRef, promptVersion });

    const cited = [...new Set([v.headline, ...v.claims].flatMap(c => c.chunk_ids))];
    await inTx(tx => tx.query('update assistant.retrieval_audit set cited = true where answer_id = $1 and chunk_id = any($2::uuid[])', [claim.id, cited]));
    return await finish('ready', buildSpoken(v.headline.text, ctx.facts, 'the published guideline', discreet), { modelRef, promptVersion,
      body: { headline: v.headline, claims: v.claims, cannotDetermine: v.cannotDetermine, removed: v.rejected.length, facts: ctx.facts, evidence: cards } });
  } catch (e) {
    await finish('failed', 'The guideline service isn\'t available. Please use the source guideline directly.', { reason: e instanceof Error ? e.name : 'error' });
    throw e;
  }
}
// #endregion orchestrate
