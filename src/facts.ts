import type { Fact, FactValue } from './contracts.js';

export interface FactRecord extends FactValue {
  key: string;
  recordStatus: 'preliminary' | 'final' | 'amended' | 'entered_in_error';
  supersedesId: string | null;
}

// Owned and signed off by the clinical lead, versioned like code. null means "does not expire".
export interface FactPolicy { maxAgeDays: number | null }

const DAY = 86_400_000;

// #region resolve
/**
 * Decide what may be said about one fact. The rule that matters: a newer result does NOT silently
 * replace an older one. Only an explicit amendment (supersedesId) does. Two live results that
 * differ are a conflict for the clinician to settle, even when the dates make one look obvious.
 */
export function resolveFact(key: string, records: FactRecord[], policy: FactPolicy, asOf: Date): Fact {
  const usable = records.filter(r => r.key === key && r.recordStatus !== 'entered_in_error');
  const replaced = new Set(usable.map(r => r.supersedesId).filter((id): id is string => id !== null));
  const live = usable
    .filter(r => !replaced.has(r.provenance.recordId))
    .sort((a, b) => (b.provenance.observedAt ?? '').localeCompare(a.provenance.observedAt ?? ''));
  const all: FactValue[] = live.map(({ value, unit, provenance }) => ({ value, unit, provenance }));
  const fact = (status: Fact['status'], reason: string, current: FactValue | null = null): Fact =>
    ({ key, status, current, all, reason });

  if (live.length === 0) return fact('missing', 'No result is recorded.');

  const distinct = new Set(live.map(r => `${String(r.value).trim().toLowerCase()}|${r.unit ?? ''}`));
  if (distinct.size > 1) {
    const specimens = new Set(live.map(r => r.provenance.specimenId));
    return fact('conflicting', specimens.size > 1
      ? 'Results differ between specimens.' : 'Results differ for the same specimen.');
  }

  const newest = live.find(r => r.provenance.verified && r.recordStatus !== 'preliminary');
  if (!newest) return fact('unverified', 'Recorded, but not yet verified by a clinician.');

  const observed = newest.provenance.observedAt ? Date.parse(newest.provenance.observedAt) : NaN;
  if (Number.isNaN(observed)) return fact('unverified', 'The result has no valid date.');
  if (observed > asOf.getTime()) return fact('unverified', 'The result is dated in the future.');

  const current: FactValue = { value: newest.value, unit: newest.unit, provenance: newest.provenance };
  if (policy.maxAgeDays !== null && asOf.getTime() - observed > policy.maxAgeDays * DAY)
    return fact('stale', `Older than the agreed ${policy.maxAgeDays}-day window.`, current);
  return fact('confirmed', 'Verified and current.', current);
}
// #endregion resolve
