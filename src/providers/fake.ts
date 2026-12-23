import { createHash } from 'node:crypto';
import type { Ports } from '../answer.js';
import { assessApplicability } from '../applicability.js';
import type { Fact } from '../contracts.js';
import { extractTerms } from '../dictionary.js';

/**
 * FAKE AI, for development. It needs no key and no network, and it only repeats a sentence that is
 * already in the synthetic guideline. It shows that the plumbing works, not that answers are good.
 */
export const FAKE_MODEL_ID = 1;
export function fakeVector(text: string): number[] {
  const v = new Array<number>(1024).fill(0);
  for (const w of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) v[createHash('md5').update(w).digest().readUInt16BE(0) % 1024]! += 1;
  const len = Math.hypot(...v) || 1;
  return v.map(x => x / len);
}
export const fakePorts: Ports = {
  extractTerms,
  embed: async texts => ({ modelId: FAKE_MODEL_ID, vectors: texts.map(fakeVector) }),
  synthesise: async ({ facts, evidence }) => {
    const asFacts = Object.fromEntries(facts.map(f => [f.key, { key: f.key, status: f.status, all: [], reason: '',
      current: f.value === null ? null : { value: f.value, unit: f.unit, provenance: null as never } } satisfies Fact]));
    const main = evidence.filter(e => e.contentType === 'recommendation');
    const hit = main.find(e => assessApplicability(e.clinicalTags, asFacts).label === 'recorded_facts_match') ?? main[0];
    const note = evidence.find(e => e.contentType === 'footnote');
    const claim = (e: typeof evidence[number]) => ({ text: e.content.split(/(?<=\.)\s/)[0]!, chunk_ids: [e.chunkId],
      fact_keys: Object.keys(e.clinicalTags).filter(k => asFacts[k]?.status === 'confirmed') });
    return { modelRef: 'fake', promptVersion: 'fake', output: hit
      ? { can_answer: true, headline: claim(hit), claims: [claim(hit), ...(note ? [claim(note)] : [])], cannot_determine: [] }
      : { can_answer: false, headline: null, claims: [], cannot_determine: [] } };
  },
};
