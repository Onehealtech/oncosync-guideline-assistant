import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { z } from 'zod';
import type { Ports } from '../src/answer.js';
import { Focus } from '../src/contracts.js';
import { FAKE_MODEL_ID, fakePorts } from '../src/providers/fake.js';

// The simple replacement for the deferred publishing workflow: one reviewed file in, one version live.
const Tags = z.record(z.string(), z.array(z.string().min(1)).min(1));
const Text = z.string().trim().min(1);
export const GuidelineFile = z.object({
  document: z.object({ publisher: Text, title: Text, cancer_type: Text }).strict(),
  version: z.object({ label: Text, published_on: z.iso.date(), page_count: z.number().int().positive(), source_file: Text }).strict(),
  licence: z.object({ agreement_ref: Text, valid_from: z.iso.date(), valid_to: z.iso.date(), max_excerpt_chars: z.number().int().min(0),
    permits: z.object({ extraction: z.boolean(), embedding: z.boolean(), llm_processing: z.boolean(), commercial_retrieval: z.boolean(), derivative_storage: z.boolean() }).strict() }).strict(),
  reviewed_by: Text,
  sections: z.array(z.object({ key: Text, heading: Text, page_start: z.number().int().positive(), page_end: z.number().int().positive(),
    chunks: z.array(z.object({ key: Text, type: z.enum(['recommendation', 'algorithm_node', 'table', 'footnote', 'discussion', 'reference']),
      text: Text, tags: Tags.optional(), footnotes: z.array(Text).optional() }).strict()).min(1) }).strict()).min(1),
  coverage_rules: z.array(z.object({ focus: Focus, when: Tags, section: Text }).strict()),
}).strict();
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const unique = (xs: string[], what: string) => { if (new Set(xs).size !== xs.length) throw new Error(`${what} keys must be unique`); };

export async function loadGuideline(connectionString: string, raw: string, publishedBy: string, embed: Ports['embed'], model = { id: FAKE_MODEL_ID, provider: 'fake', name: 'fake' }) {
  const g = GuidelineFile.parse(JSON.parse(raw));
  const refused = Object.entries(g.licence.permits).filter(([, ok]) => !ok).map(([k]) => k);
  if (refused.length) throw new Error(`The licence does not permit: ${refused.join(', ')}. Nothing was loaded or sent to a provider.`);
  if (model.provider === 'fake' && g.document.publisher !== 'Synthetic') throw new Error('Real guidelines need the real embedding provider.');
  const chunks = g.sections.flatMap(s => s.chunks.map(c => ({ ...c, s, header: `${g.document.title} > ${s.heading}` })));
  unique(g.sections.map(s => s.key), 'section'); unique(chunks.map(c => c.key), 'chunk');
  for (const s of g.sections) if (s.page_end < s.page_start || s.page_end > g.version.page_count) throw new Error(`Section ${s.key} has impossible pages`);
  const keys = new Set(chunks.map(c => c.key));
  for (const c of chunks) for (const f of c.footnotes ?? []) if (!keys.has(f)) throw new Error(`Chunk ${c.key} cites a footnote that is not in the file: ${f}`);

  const texts = chunks.map(c => `${c.header}\n${c.text}`), vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += 64) {
    const r = await embed(texts.slice(i, i + 64), AbortSignal.timeout(60_000));
    if (r.modelId !== model.id) throw new Error('embedding model id does not match');
    vectors.push(...r.vectors);
  }
  if (vectors.length !== texts.length || vectors.some(v => v.length !== 1024)) throw new Error('every chunk needs one 1024-number vector');

  const c = new pg.Client({ connectionString }); await c.connect();
  const id = async (sql: string, p: unknown[]) => (await c.query<{ id: string }>(sql, p)).rows[0]!.id;
  try {
    await c.query('begin');
    await c.query('update knowledge.embedding_model set is_active = false where is_active and id <> $1', [model.id]);
    await c.query('insert into knowledge.embedding_model values ($1,$2,$3,1024,true) on conflict (id) do update set is_active = true', [model.id, model.provider, model.name]);
    const p = g.licence.permits;
    const licence = await id(`insert into knowledge.licence_grant (publisher, agreement_ref, permits_extraction, permits_embedding, permits_llm_processing, permits_commercial_retrieval, permits_derivative_storage, max_excerpt_chars, valid_from, valid_to)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`, [g.document.publisher, g.licence.agreement_ref, p.extraction, p.embedding, p.llm_processing, p.commercial_retrieval, p.derivative_storage, g.licence.max_excerpt_chars, g.licence.valid_from, g.licence.valid_to]);
    await c.query('insert into knowledge.guideline_document (publisher, title, cancer_type) values ($1,$2,$3) on conflict do nothing', [g.document.publisher, g.document.title, g.document.cancer_type]);
    const doc = await id('select id from knowledge.guideline_document where publisher=$1 and title=$2', [g.document.publisher, g.document.title]);
    const version = await id(`insert into knowledge.guideline_version (document_id, licence_id, version_label, published_on, source_sha256, source_file, page_count, extractor_version)
      values ($1,$2,$3,$4,$5,$6,$7,'load-script-1') returning id`, [doc, licence, g.version.label, g.version.published_on, sha(raw), g.version.source_file, g.version.page_count]);
    const sections = new Map<string, string>(), ids = new Map<string, string>();
    for (const [i, s] of g.sections.entries()) sections.set(s.key, await id(`insert into knowledge.section (version_id, heading, heading_path, ordinal, page_start, page_end) values ($1,$2,$3,$4,$5,$6) returning id`,
      [version, s.heading, [g.document.title, s.heading], i, s.page_start, s.page_end]));
    for (const [i, x] of chunks.entries()) {
      const cid = await id(`insert into knowledge.chunk (version_id, section_id, ordinal, content_type, context_header, content, content_sha256, page_start, page_end, clinical_tags, tags_reviewed_by, review_status)
        values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'accepted') returning id`, [version, sections.get(x.s.key), i, x.type, x.header, x.text, sha(x.text), x.s.page_start, x.s.page_end, x.tags ?? {}, g.reviewed_by]);
      ids.set(x.key, cid);
      await c.query('insert into knowledge.chunk_embedding_1024 values ($1,$2,$3,$4,$5::extensions.halfvec(1024))', [cid, model.id, version, sha(texts[i]!), `[${vectors[i]!.join(',')}]`]);
    }
    for (const x of chunks) for (const f of x.footnotes ?? []) await c.query(`insert into knowledge.chunk_link (from_chunk, to_chunk, kind) values ($1,$2,'footnote')`, [ids.get(x.key), ids.get(f)]);
    for (const r of g.coverage_rules) {
      if (!sections.has(r.section)) throw new Error(`A coverage rule names an unknown section: ${r.section}`);
      await c.query('insert into knowledge.coverage_rule (version_id, focus, when_facts, section_id, approved_by) values ($1,$2,$3,$4,$5)', [version, r.focus, r.when, sections.get(r.section), g.reviewed_by]);
    }
    await c.query(`update knowledge.guideline_version set status = 'approved', approved_by = $2, approved_at = now() where id = $1`, [version, g.reviewed_by]);
    await c.query('select knowledge.publish_version($1, $2)', [version, publishedBy]);      // refuses if both names are the same
    await c.query('commit');
    return { version, chunks: chunks.length };
  } catch (e) { await c.query('rollback').catch(() => {}); throw e; } finally { await c.end(); }
}
if (process.argv[1]?.endsWith('load-guideline.ts')) {
  const [file, by] = process.argv.slice(2), url = process.env.GUIDELINE_LOADER_URL;
  if (!file || !by || !url) throw new Error('use: npm run guideline:load -- <file.json> <your-name>   (and set GUIDELINE_LOADER_URL)');
  const r = await loadGuideline(url, readFileSync(file, 'utf8'), by, fakePorts.embed);
  console.log(`published version ${r.version} with ${r.chunks} chunks`);
}
