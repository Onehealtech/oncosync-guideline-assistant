import pg from 'pg';
import { elevenLabsVoice } from './providers/elevenlabs-voice.js';
import { fakePorts } from './providers/fake.js';
import { buildServer } from './server.js';
import { Denied } from './session.js';

// DEVELOPMENT ENTRY POINT. The login below is fake: it believes whatever the x-dev-* headers say.
// It refuses to start in production, and it listens on this computer only.
if (process.env.NODE_ENV === 'production') throw new Error('dev.ts must never run in production');
const need = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`Set ${k} in .env`); return v; };
const { ELEVENLABS_API_KEY: key, ELEVENLABS_AGENT_ID: agent, ELEVENLABS_BASE_URL: base } = process.env;

const app = buildServer({
  db: { patient: new pg.Pool({ connectionString: need('PATIENT_DB_URL'), max: 10 }),
        guideline: new pg.Pool({ connectionString: need('GUIDELINE_DB_URL'), max: 5 }) },
  ports: fakePorts,                                           // replaced in the phase "Connect real AI"
  voice: key && agent ? elevenLabsVoice(key, agent, base) : null,
  toolSecret: need('TOOL_SECRET'), internalSecret: need('INTERNAL_SECRET'), webhookSecret: process.env.ELEVENLABS_WEBHOOK_SECRET ?? '',
  authenticate: async req => {
    const t = req.headers['x-dev-tenant'], c = req.headers['x-dev-clinician'];
    // Requests that came through a tunnel must never use the fake login.
    if (req.headers['x-forwarded-for'] || typeof t !== 'string' || typeof c !== 'string') throw new Denied('dev login');
    return { tenantId: t, clinicianId: c, scopes: ['assistant:use'] };
  },
  logger: true,
});
// Through a tunnel, only the two paths that ElevenLabs needs are reachable.
app.addHook('onRequest', async (req, reply) => {
  if ((req.headers['x-forwarded-for'] || req.headers['cf-connecting-ip']) && !/^\/v1\/(tools|webhooks)\//.test(req.url)) return reply.code(404).send();
});
const port = Number(process.env.PORT ?? 8787);
await app.listen({ port, host: '127.0.0.1' });
console.log(`Assistant service on http://127.0.0.1:${port} (fake AI, voice ${key && agent ? 'on' : 'off'})`);
