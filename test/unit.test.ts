import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { assessApplicability } from '../src/applicability.js';
import { AskGuidelineInput, type EvidenceChunk, type Fact } from '../src/contracts.js';
import { resolveFact, type FactRecord } from '../src/facts.js';
import { verifyWebhook } from '../src/security.js';
import { buildSpoken } from '../src/spoken.js';
import { validateAnswer } from '../src/validate.js';
import { buildQueries, topSections } from '../src/retrieval.js';

const NOW = new Date('2026-12-22T00:00:00Z');
let n = 0;
const rec = (value: string, o: Partial<FactRecord['provenance']> & { status?: FactRecord['recordStatus']; supersedes?: string } = {}): FactRecord => ({
  key: 'her2_status', value, unit: null, recordStatus: o.status ?? 'final', supersedesId: o.supersedes ?? null,
  provenance: { recordId: o.recordId ?? `r${++n}`, origin: 'manual', reportId: null, specimenId: 'biopsy-1', bodySite: null, observedAt: '2026-10-01', recordedAt: '2026-10-02', verified: true, ...o } });
const go = (rs: FactRecord[], maxAgeDays: number | null = null) => resolveFact('her2_status', rs, { maxAgeDays }, NOW);
const F = (key: string, value: string, status: Fact['status'] = 'confirmed'): Fact => { const f = go([rec(value)]); return { ...f, key, status, current: status === 'confirmed' ? f.current : null }; };

test('no record is missing', () => assert.equal(go([]).status, 'missing'));
test('a verified result is confirmed', () => assert.equal(go([rec('positive')]).status, 'confirmed'));
test('biopsy and resection that differ are a conflict, never "latest wins"', () => {
  const f = go([rec('positive', { specimenId: 'biopsy-1', observedAt: '2026-01-01' }), rec('negative', { specimenId: 'resection-1', observedAt: '2026-10-01' })]);
  assert.equal(f.status, 'conflicting'); assert.equal(f.current, null); assert.equal(f.all.length, 2); });
test('an explicit amendment replaces the original', () => {
  const f = go([rec('positive', { recordId: 'a' }), rec('negative', { recordId: 'b', supersedes: 'a', status: 'amended' })]);
  assert.equal(f.status, 'confirmed'); assert.equal(f.current?.value, 'negative'); });
test('an unverified AI-extracted result that disagrees raises a conflict', () =>
  assert.equal(go([rec('positive'), rec('negative', { origin: 'ai_extracted', verified: false })]).status, 'conflicting'));
test('only unverified', () => assert.equal(go([rec('positive', { origin: 'ai_extracted', verified: false })]).status, 'unverified'));
test('preliminary is not confirmed', () => assert.equal(go([rec('positive', { status: 'preliminary' })]).status, 'unverified'));
test('entered in error is ignored', () => assert.equal(go([rec('positive', { status: 'entered_in_error' })]).status, 'missing'));
test('future and missing dates are not trusted', () => {
  assert.equal(go([rec('positive', { observedAt: '2027-05-01' })]).status, 'unverified');
  assert.equal(go([rec('positive', { observedAt: null })]).status, 'unverified'); });
test('stale keeps the value but not the confirmed status', () => { const f = go([rec('positive')], 30); assert.equal(f.status, 'stale'); assert.equal(f.current?.value, 'positive'); });

test('applicability: match, differ, unknown, untagged', () => {
  const facts = { her2_status: F('her2_status', 'positive'), er_status: F('er_status', 'x', 'conflicting') };
  assert.equal(assessApplicability({ her2_status: ['positive'] }, facts).label, 'recorded_facts_match');
  assert.equal(assessApplicability({ her2_status: ['negative'] }, facts).label, 'recorded_facts_differ');
  assert.equal(assessApplicability({ her2_status: ['positive'], er_status: ['negative'] }, facts).label, 'cannot_determine');
  assert.equal(assessApplicability({}, facts).label, 'not_assessed'); });

const ev: EvidenceChunk[] = [{ chunkId: 'c1', versionId: 'v', sectionId: 's', headingPath: ['A'], sourceLabel: null, contentType: 'recommendation', content: 'Synthetic: consider option A for 18 weeks.', pageStart: 1, pageEnd: 1, clinicalTags: {} }];
const facts = { her2_status: F('her2_status', 'positive'), er_status: F('er_status', 'x', 'conflicting') };
const claim = (text: string, chunk_ids = ['c1'], fact_keys: string[] = []) => ({ text, chunk_ids, fact_keys });
const ans = (...claims: unknown[]) => ({ can_answer: true, headline: claim('The guideline lists option A.'), claims, cannot_determine: [] });
test('a supported claim passes', () => assert.equal(validateAnswer(ans(claim('Option A is listed for 18 weeks.')), ev, facts).ok, true));
test('an invented citation rejects the whole answer', () => assert.deepEqual(validateAnswer(ans(claim('ok'), claim('x', ['c9'])), ev, facts), { ok: false, reason: 'unknown_citation' }));
test('a number that is not in the source is removed', () => { const v = validateAnswer(ans(claim('Option A is listed.'), claim('Option A for 12 weeks.')), ev, facts); assert.ok(v.ok); assert.equal(v.rejected[0]?.reason, 'numbers_not_in_source'); });
test('directive wording is removed', () => { for (const t of ['You should start option A.', 'The patient is eligible for option A.', 'Prescribe option A.']) { const v = validateAnswer(ans(claim('Option A is listed.'), claim(t)), ev, facts); assert.ok(v.ok); assert.equal(v.rejected.length, 1, t); } });
test('a claim resting on a conflicting fact is removed', () => { const v = validateAnswer(ans(claim('Option A is listed.'), claim('Relevant here.', ['c1'], ['er_status'])), ev, facts); assert.ok(v.ok); assert.equal(v.rejected[0]?.reason, 'unusable_fact'); });
test('extra fields and prose are rejected', () => { assert.equal(validateAnswer({ ...ans(claim('a')), order: 'x' }, ev, facts).ok, false); assert.equal(validateAnswer('hello', ev, facts).ok, false); });

test('tool input refuses a smuggled patient id', () => assert.equal(AskGuidelineInput.safeParse({ question: 'What pathways apply?', focus: 'workup', patient_id: 'x' }).success, false));
test('spoken text names gaps, not values', () => { const s = buildSpoken('Option A is listed', { her2_status: facts.her2_status, er_status: facts.er_status }, 'the guideline', false); assert.match(s, /conflicting records for E R status/); assert.doesNotMatch(s, /positive/); assert.equal(buildSpoken('x', facts, 'g', true), 'Your answer is on screen.'); });
test('unconfirmed facts never enter a query', () => assert.doesNotMatch(JSON.stringify(buildQueries('workup', { her2_status: F('her2_status', 'positive', 'unverified') }, [])), /positive/));
test('a long section does not win on chunk count alone', () => {
  const h = (section_id: string, rrf_score: number, query_index = 0) => ({ chunk_id: '', version_id: '', section_id, vector_rank: 1, text_rank: 1, rrf_score, query_index });
  assert.equal(topSections([h('long', .02), h('long', .02), h('long', .02), h('best', .03)], 1)[0], 'best'); });

const sign = (body: string, t: number, k = 'k') => `t=${t},v0=${createHmac('sha256', k).update(`${t}.${body}`).digest('hex')}`;
test('webhook signature', () => { const now = 1_800_000_000_000, t = now / 1000, b = '{"a":1}';
  assert.equal(verifyWebhook(b, sign(b, t), 'k', now), true);
  assert.equal(verifyWebhook(b + ' ', sign(b, t), 'k', now), false);
  assert.equal(verifyWebhook(b, sign(b, t, 'other'), 'k', now), false);
  assert.equal(verifyWebhook(b, sign(b, t - 31 * 60), 'k', now), false);
  assert.equal(verifyWebhook(b, sign(b, t + 6 * 60), 'k', now), false);
  for (const h of [undefined, '', 't=,v0=', 'v0=abc', 't=abc,v0=1']) assert.equal(verifyWebhook(b, h, 'k', now), false); });
