import { ModelAnswer, type EvidenceChunk, type Fact, type ModelClaim } from './contracts.js';

// #region validate
export type Rejection = { claim: string; reason: 'numbers_not_in_source' | 'directive_language' | 'unusable_fact' };
export type Validated =
  | { ok: true; headline: ModelClaim; claims: ModelClaim[]; cannotDetermine: string[]; rejected: Rejection[] }
  | { ok: false; reason: 'schema' | 'unknown_citation' | 'model_abstained' | 'nothing_supported' };

// Wording that instructs treatment. The assistant reports what a guideline says, never what to do.
const DIRECTIVE = /\b(you should|i recommend|we recommend|prescribe|administer|start (him|her|them|the patient)|give (him|her|them|the patient)|(she|he|the patient) (is eligible|should|must|needs to))\b/i;
const numbers = (s: string): string[] => s.match(/\d+(?:\.\d+)?/g) ?? [];

/** Deterministic gate between the model and the clinician. It can only remove content, never add it. */
export function validateAnswer(raw: unknown, evidence: EvidenceChunk[], facts: Record<string, Fact>): Validated {
  const parsed = ModelAnswer.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: 'schema' };
  const answer = parsed.data;
  if (!answer.can_answer || !answer.headline) return { ok: false, reason: 'model_abstained' };

  const byId = new Map(evidence.map(e => [e.chunkId, e]));
  const every = [answer.headline, ...answer.claims];
  // An invented citation means the whole output is untrustworthy, so nothing is salvaged from it.
  if (every.some(c => c.chunk_ids.some(id => !byId.has(id)))) return { ok: false, reason: 'unknown_citation' };

  const rejected: Rejection[] = [];
  const keep = (c: ModelClaim): boolean => {
    const drop = (reason: Rejection['reason']) => { rejected.push({ claim: c.text, reason }); return false; };
    if (DIRECTIVE.test(c.text)) return drop('directive_language');
    if (c.fact_keys.some(k => facts[k]?.status !== 'confirmed')) return drop('unusable_fact');
    const source = new Set([
      ...c.chunk_ids.flatMap(id => numbers(byId.get(id)!.content)),
      ...c.fact_keys.flatMap(k => numbers(String(facts[k]!.current?.value ?? ''))),
    ]);
    return numbers(c.text).every(n => source.has(n)) || drop('numbers_not_in_source');
  };
  const headlineOk = keep(answer.headline);
  const claims = answer.claims.filter(keep);
  if (!headlineOk || claims.length === 0) return { ok: false, reason: 'nothing_supported' };
  return { ok: true, headline: answer.headline, claims, cannotDetermine: answer.cannot_determine, rejected };
}
// #endregion validate
