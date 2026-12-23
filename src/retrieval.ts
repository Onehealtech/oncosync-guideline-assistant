import type { EvidenceChunk, Fact, Focus } from './contracts.js';
import type { Tx } from './db.js';

export interface FocusedQuery { text: string; terms: string[] }

// #region queries
// Reviewed by the clinical lead and versioned with the code. Extend it from real query logs.
const SYNONYMS: Record<string, string[]> = {
  her2: ['HER2', 'ERBB2'], er: ['estrogen receptor', 'ER'], pr: ['progesterone receptor', 'PR'],
};
const FOCUS_TERMS: Record<Focus, string[]> = {
  treatment_pathways: ['systemic therapy', 'preoperative', 'adjuvant'],
  workup: ['workup', 'imaging', 'genetic counseling'],
  follow_up: ['follow-up', 'surveillance'],
  missing_information: ['workup', 'testing'],
};

/**
 * Several narrow queries, built from templates. Only confirmed facts are used, so an unverified
 * HER2 result can never steer retrieval, and no identifier can reach the embedding provider.
 */
export function buildQueries(focus: Focus, facts: Record<string, Fact>, questionTerms: string[]): FocusedQuery[] {
  const known = (k: string) => facts[k]?.status === 'confirmed' ? String(facts[k]!.current!.value) : null;
  const out: FocusedQuery[] = [];
  const profile: string[] = [];
  for (const [key, syn] of [['her2_status', 'her2'], ['er_status', 'er'], ['pr_status', 'pr']] as const) {
    const v = known(key);
    if (v) profile.push(`${SYNONYMS[syn]![0]} ${v}`);
  }
  const stage = known('stage_clinical');
  if (stage) profile.push(`clinical stage ${stage}`);
  const focusText = focus.replaceAll('_', ' ');
  out.push({ text: `${focusText} for breast cancer: ${profile.join(', ') || 'unspecified subtype'}`,
             terms: [...profile, ...FOCUS_TERMS[focus]] });
  for (const p of profile) out.push({ text: `${focusText}, ${p} breast cancer`, terms: [p, ...FOCUS_TERMS[focus].slice(0, 1)] });
  if (questionTerms.length) out.push({ text: `breast cancer ${questionTerms.join(' ')}`, terms: questionTerms });
  return out.slice(0, 6);
}
// #endregion queries

export interface Hit { chunk_id: string; version_id: string; section_id: string; vector_rank: number | null; text_rank: number | null; rrf_score: number; query_index: number }

export async function search(tx: Tx, versionIds: string[], modelId: number, queries: FocusedQuery[], vectors: number[][]): Promise<Hit[]> {
  const hits: Hit[] = [];
  for (const [i, q] of queries.entries()) {      // one connection, so sequential; each query is a few ms
    const { rows } = await tx.query<Omit<Hit, 'query_index'>>(
      `select chunk_id, version_id, section_id, vector_rank, text_rank, rrf_score
       from knowledge.hybrid_search($1::uuid[], $2::smallint, $3::extensions.halfvec(1024), $4::text[])`,
      [versionIds, modelId, `[${vectors[i]!.join(',')}]`, q.terms]);
    hits.push(...rows.map(r => ({ ...r, query_index: i })));
  }
  return hits;
}

/** Fuse across queries by section, because whole sections are what the model reads. */
export function topSections(hits: Hit[], limit: number): string[] {
  const score = new Map<string, number>();
  const bestPerQuery = new Map<string, number>();  // one long section must not win by chunk count alone
  for (const h of hits) {
    const k = `${h.query_index}|${h.section_id}`;
    bestPerQuery.set(k, Math.max(bestPerQuery.get(k) ?? 0, h.rrf_score));
  }
  for (const [k, s] of bestPerQuery) { const id = k.split('|')[1]!; score.set(id, (score.get(id) ?? 0) + s); }
  return [...score].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit).map(([id]) => id);
}

// #region coverage
/**
 * Sections a clinician has said must be read for this focus and these facts. A rule whose facts are
 * unknown still applies: the reader must see the branch that cannot be ruled out.
 */
export async function requiredSections(tx: Tx, versionIds: string[], focus: Focus, facts: Record<string, Fact>): Promise<string[]> {
  const { rows } = await tx.query<{ section_id: string; when_facts: Record<string, string[]> }>(
    `select section_id, when_facts from knowledge.coverage_rule where version_id = any($1::uuid[]) and focus = $2`, [versionIds, focus]);
  return [...new Set(rows.filter(r => Object.entries(r.when_facts).every(([k, allowed]) => {
    const f = facts[k];
    return f?.status !== 'confirmed' || allowed.includes(String(f.current!.value).toLowerCase());
  })).map(r => r.section_id))];
}
// #endregion coverage

export async function loadEvidence(tx: Tx, sectionIds: string[]): Promise<EvidenceChunk[]> {
  const { rows } = await tx.query('select * from knowledge.evidence_for_sections($1::uuid[])', [sectionIds]);
  return rows.map(r => ({ chunkId: r.chunk_id, versionId: r.version_id, sectionId: r.section_id, headingPath: r.heading_path,
    sourceLabel: r.source_label, contentType: r.content_type, content: r.content, pageStart: r.page_start,
    pageEnd: r.page_end, clinicalTags: r.clinical_tags }));
}
