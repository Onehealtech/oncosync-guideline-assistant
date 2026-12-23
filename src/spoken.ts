import type { Fact } from './contracts.js';

// #region spoken
const LABEL: Record<string, string> = {
  er_status: 'E R status', pr_status: 'P R status', her2_status: 'HER2 status',
  stage_clinical: 'clinical stage', stage_pathological: 'pathological stage', menopausal_status: 'menopausal status',
};
export const say = (keys: string[]) => {
  const names = keys.slice(0, 3).map(k => LABEL[k] ?? k.replaceAll('_', ' '));
  const extra = keys.length - names.length;
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]!;
  return extra > 0 ? `${list}, plus ${extra} more on screen` : list;
};

/** Built by code, not by a model: fixed order, bounded length, and gaps named but never values. */
export function buildSpoken(headline: string, facts: Record<string, Fact>, guideline: string, discreet: boolean): string {
  if (discreet) return 'Your answer is on screen.';
  const by = (s: Fact['status']) => Object.values(facts).filter(f => f.status === s).map(f => f.key);
  const parts = [`From ${guideline}: ${headline.replace(/\.?$/, '.')}`];
  const conflicting = by('conflicting'), missing = by('missing');
  if (conflicting.length) parts.push(`There are conflicting records for ${say(conflicting)}.`);
  if (missing.length) parts.push(`Not recorded: ${say(missing)}.`);
  parts.push('The sources are on screen for your review.');
  return parts.join(' ');
}
// #endregion spoken
