import type { Fact, Focus, ToolReply } from './contracts.js';
import { buildContext } from './context.js';
import { withTenant } from './db.js';
import type pg from 'pg';
import type { SessionRow } from './session.js';
import { say } from './spoken.js';

interface Card { item: number; headingPath: string[]; pages: [number, number] }
const reply = (status: ToolReply['status'], spoken_text: string, on_screen = true): ToolReply => ({ status, spoken_text, on_screen });

/** "What's missing?" Reads the patient record only. No guideline search and no AI model. */
export async function caseReadiness(pool: pg.Pool, s: SessionRow, focus: Focus): Promise<ToolReply & { facts: Record<string, Fact> }> {
  const { facts } = await withTenant(pool, s.tenant_id, tx => buildContext(tx, s, focus));
  const parts = (['missing', 'conflicting', 'unverified', 'stale'] as const).flatMap(st => {
    const keys = Object.values(facts).filter(f => f.status === st).map(f => f.key);
    const lead = { missing: 'Not recorded', conflicting: 'Conflicting', unverified: 'Not yet verified', stale: 'Out of date' }[st];
    return keys.length ? [`${lead}: ${say(keys)}.`] : [];
  });
  return { ...reply('ready', parts.length ? parts.join(' ') : 'The key facts for this question are recorded and verified.'), facts };
}

async function latest(pool: pg.Pool, s: SessionRow) {
  return withTenant(pool, s.tenant_id, async tx => (await tx.query<{ status: string; spoken_text: string | null; body: { evidence?: Card[] } | null }>(
    'select status, spoken_text, body from assistant.answer where session_id = $1 order by created_at desc limit 1', [s.session_id])).rows[0]);
}

export async function latestAnswer(pool: pg.Pool, s: SessionRow): Promise<ToolReply> {
  const a = await latest(pool, s);
  if (!a) return reply('unavailable', 'There is no answer in this session yet.', false);
  if (a.status === 'pending') return reply('pending', 'I\'m still working on that. It will appear on screen.');
  return reply(a.status === 'failed' ? 'unavailable' : a.status as ToolReply['status'], a.spoken_text ?? 'That answer isn\'t available.');
}

export async function explainEvidence(pool: pg.Pool, s: SessionRow, item: number): Promise<ToolReply> {
  const card = (await latest(pool, s))?.body?.evidence?.find(e => e.item === item);
  if (!card) return reply('needs_clarification', 'I can\'t find that item number. Which number is shown on screen?', false);
  const [a, b] = card.pages;
  return reply('ready', `Item ${item} is from the section ${card.headingPath.at(-1)}, ${a === b ? `page ${a}` : `pages ${a} to ${b}`}.`);
}
