// Reference component. Copy it into the OneHeal frontend and restyle it with your own tokens.
import { ConversationProvider, useConversation } from '@elevenlabs/react';
import { useCallback, useEffect, useState, type ComponentProps, type FormEvent } from 'react';

type Api = (path: string, init?: RequestInit) => Promise<Response>;   // your existing fetch wrapper: adds the login token
type Focus = 'treatment_pathways' | 'workup' | 'follow_up' | 'missing_information';
interface Fact { key: string; status: string; reason: string; current: { value: unknown } | null; all: { value: unknown; provenance: { observedAt: string | null; specimenId: string | null } }[] }
interface Claim { text: string; chunk_ids: string[] }
interface Card { item: number; chunkId: string; headingPath: string[]; pages: [number, number]; applicability: { label: string } }
interface Answer { id: string; question: string; status: 'pending' | 'ready' | 'abstained' | 'failed'; abstain_reason: string | null;
  body: { headline?: Claim; claims?: Claim[]; cannotDetermine?: string[]; removed?: number; facts?: Record<string, Fact>; evidence?: Card[] } | null }
interface Started { sessionId: string; patientId: string; conversationToken?: string; handle?: string }
const FOCUS: Record<Focus, string> = { treatment_pathways: 'Treatment pathways', workup: 'Workup', follow_up: 'Follow-up', missing_information: 'Missing information' };
const LABEL: Record<string, string> = { recorded_facts_match: 'Recorded facts match the listed criteria. Other criteria may apply.', recorded_facts_differ: 'Recorded facts differ from the listed criteria.',
  cannot_determine: 'Cannot be determined from the confirmed facts.', not_assessed: 'Criteria have not been checked for this passage.' };
const json = (body: object): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

// #region react
function Panel({ api, patientId, voiceEnabled }: { api: Api; patientId: string; voiceEnabled: boolean }) {
  const [session, setSession] = useState<Started | null>(null);
  const [answers, setAnswers] = useState<Answer[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [question, setQuestion] = useState(''), [focus, setFocus] = useState<Focus>('treatment_pathways'), [busy, setBusy] = useState(false);
  const { startSession, endSession, status } = useConversation({ onError: () => setError('Voice is unavailable. You can type your question.') });

  const start = async (mode: 'text' | 'voice'): Promise<Started | null> => {
    setError(null);
    const opened = await api('/v1/assistant/open-workspace', { ...json({ patient_id: patientId }), method: 'PUT' });
    const res = opened.ok ? await api('/v1/assistant/sessions', json({ mode })) : opened;
    if (!res.ok) { setError('The assistant could not start for this workspace.'); return null; }
    const s = await res.json() as Started;
    // Another browser tab may have opened a different workspace. Never continue with the wrong patient.
    if (s.patientId !== patientId) { setError('Another workspace is open in a different tab. Reload this page.'); return null; }
    setSession(s); setAnswers([]);
    return s;
  };
  const talk = async () => {
    const s = await start('voice');
    if (s?.conversationToken && s.handle) startSession({ conversationToken: s.conversationToken, dynamicVariables: { secret__session_handle: s.handle } });
  };
  const refresh = useCallback(async () => {
    if (!session) return;
    const r = await api(`/v1/assistant/sessions/${session.sessionId}/answers`);
    if (r.ok) setAnswers(await r.json() as Answer[]);
  }, [api, session]);
  const ask = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true);
    try {
      const s = session ?? await start('text');
      if (!s) return;
      const r = await api(`/v1/assistant/sessions/${s.sessionId}/questions`, json({ question, focus }));
      if (!r.ok) { setError('That session has ended. Ask again to start a new one.'); setSession(null); }
      else { const list = await api(`/v1/assistant/sessions/${s.sessionId}/answers`); if (list.ok) setAnswers(await list.json() as Answer[]); }
    } finally { setBusy(false); }
  };
  // Poll while voice is live or an answer is still being prepared.
  const waiting = status === 'connected' || answers.some(a => a.status === 'pending');
  useEffect(() => { if (!waiting) return; const t = setInterval(() => void refresh(), 1500); return () => clearInterval(t); }, [waiting, refresh]);

  return (
    <section aria-label="Guideline assistant">
      <form onSubmit={ask}>
        <label>Question <textarea value={question} onChange={e => setQuestion(e.target.value)} minLength={5} maxLength={500} required /></label>
        <label>About <select value={focus} onChange={e => setFocus(e.target.value as Focus)}>{Object.entries(FOCUS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
        <button type="submit" disabled={busy}>{busy ? 'Checking…' : 'Ask'}</button>
        {voiceEnabled && <button type="button" onClick={status === 'connected' ? () => endSession() : talk}>{status === 'connected' ? 'Stop talking' : 'Talk'}</button>}
      </form>
      {error && <p role="alert">{error}</p>}
      <div aria-live="polite">{answers.map(a => <AnswerView key={a.id} a={a} api={api} />)}</div>
    </section>
  );
}

function AnswerView({ a, api }: { a: Answer; api: Api }) {
  const [rated, setRated] = useState(false);
  const cards = a.body?.evidence ?? [], number = (id: string) => cards.find(c => c.chunkId === id)?.item;
  const attention = Object.values(a.body?.facts ?? {}).filter(f => f.status !== 'confirmed');
  const rate = async (verdict: string) => { if ((await api(`/v1/assistant/answers/${a.id}/reviews`, json({ verdict }))).ok) setRated(true); };
  return (
    <article>
      <p>I heard: “{a.question}”</p>
      {a.status === 'pending' && <p>Preparing the answer…</p>}
      {a.status === 'failed' && <p>The guideline service was unavailable. Please use the source guideline.</p>}
      {a.status === 'abstained' && <p><strong>No answer was given.</strong> Reason: {a.abstain_reason?.replaceAll('_', ' ')}</p>}
      {a.body?.headline && <h3>{a.body.headline.text}</h3>}
      <ul>{a.body?.claims?.map((c, i) => <li key={i}>{c.text} {c.chunk_ids.map(id => <sup key={id}>[{number(id)}]</sup>)}</li>)}</ul>
      {attention.length > 0 && <><h4>Facts that need attention</h4><ul>{attention.map(f => <li key={f.key}>{f.key.replaceAll('_', ' ')}: {f.status}. {f.reason}
        {f.status === 'conflicting' && <ul>{f.all.map((v, i) => <li key={i}>{String(v.value)}, {v.provenance.specimenId ?? 'specimen not recorded'}, {v.provenance.observedAt?.slice(0, 10) ?? 'no date'}</li>)}</ul>}</li>)}</ul></>}
      {!!a.body?.cannotDetermine?.length && <><h4>Could not be determined</h4><ul>{a.body.cannotDetermine.map((t, i) => <li key={i}>{t}</li>)}</ul></>}
      {!!a.body?.removed && <p>{a.body.removed} statement(s) were removed because the source did not support them.</p>}
      {cards.length > 0 && <><h4>Sources</h4><ol>{cards.map(c => <li key={c.chunkId} value={c.item}>{c.headingPath.join(' › ')}, page {c.pages[0]}. {LABEL[c.applicability.label]}</li>)}</ol></>}
      {(a.status === 'ready' || a.status === 'abstained') && (rated ? <p>Thank you. Your rating is stored.</p>
        : <p>{['useful', 'incomplete', 'incorrect', 'unsafe'].map(v => <button key={v} type="button" onClick={() => void rate(v)}>{v}</button>)}</p>)}
    </article>
  );
}

// key={patientId} throws the whole panel away when the workspace changes, so nothing carries over.
export const AssistantPanel = ({ serverLocation, ...p }: { api: Api; patientId: string; voiceEnabled: boolean; serverLocation?: ComponentProps<typeof ConversationProvider>['serverLocation'] }) =>
  <ConversationProvider {...(serverLocation ? { serverLocation } : {})}><Panel key={p.patientId} {...p} /></ConversationProvider>;
// #endregion react
