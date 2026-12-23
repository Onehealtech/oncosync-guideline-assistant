import type { Fact } from './contracts.js';

// #region applicability
export type Criterion = { factKey: string; result: 'matches' | 'differs' | 'unknown'; reason: string };
export type Applicability = {
  label: 'recorded_facts_match' | 'recorded_facts_differ' | 'cannot_determine' | 'not_assessed';
  criteria: Criterion[];
};

/**
 * Compare a passage's clinician-reviewed tags with the patient's facts. Only a confirmed fact can
 * match or differ. The labels describe recorded facts; none of them says "eligible", because
 * eligibility is a clinical decision and the tags never cover every criterion.
 */
export function assessApplicability(tags: Record<string, string[]>, facts: Record<string, Fact>): Applicability {
  const keys = Object.keys(tags);
  if (keys.length === 0) return { label: 'not_assessed', criteria: [] };
  const criteria = keys.map((factKey): Criterion => {
    const fact = facts[factKey];
    if (!fact || fact.status !== 'confirmed' || !fact.current)
      return { factKey, result: 'unknown', reason: fact?.reason ?? 'No result is recorded.' };
    const value = String(fact.current.value).toLowerCase();
    const allowed = tags[factKey]!.map(v => v.toLowerCase());
    return { factKey, result: allowed.includes(value) ? 'matches' : 'differs', reason: `Recorded as ${value}.` };
  });
  const label = criteria.some(c => c.result === 'differs') ? 'recorded_facts_differ'
    : criteria.some(c => c.result === 'unknown') ? 'cannot_determine' : 'recorded_facts_match';
  return { label, criteria };
}
// #endregion applicability
