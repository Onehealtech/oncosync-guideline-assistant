import { ElevenLabsClient } from '@elevenlabs/elevenlabs-js';
import { AGENT_PROMPT, FIRST_MESSAGE } from '../src/agent-prompt.js';
import { buildTools } from '../src/elevenlabs-tools.js';

// npm run voice:setup -- https://your-tunnel-address
// Creates the secret, the four tools and the agent. Run it ONCE per environment. When only the
// tunnel address changes, edit each tool's URL in the ElevenLabs dashboard instead of running it again.
const baseUrl = process.argv[2], { ELEVENLABS_API_KEY: apiKey, TOOL_SECRET: secret } = process.env;
if (!baseUrl?.startsWith('https://') || !apiKey || !secret) throw new Error('use: npm run voice:setup -- https://address   (and set ELEVENLABS_API_KEY and TOOL_SECRET)');
if (process.env.ELEVENLABS_AGENT_ID) throw new Error('ELEVENLABS_AGENT_ID is already set. Remove it from .env if you really want a second agent.');

const ai = new ElevenLabsClient({ apiKey, ...(process.env.ELEVENLABS_BASE_URL ? { environment: process.env.ELEVENLABS_BASE_URL } : {}) }).conversationalAi;
const stored = await ai.secrets.create({ name: `oneheal_tool_secret_${Date.now()}`, value: `Bearer ${secret}` });
const toolIds: string[] = [];
for (const t of buildTools(baseUrl.replace(/\/$/, ''), stored.secretId)) toolIds.push((await ai.tools.create({ toolConfig: { type: 'webhook', ...t } })).id);

const agent = await ai.agents.create({
  name: 'OneHeal guideline assistant (development)',
  conversationConfig: { agent: { firstMessage: FIRST_MESSAGE, prompt: { prompt: AGENT_PROMPT, toolIds, temperature: 0 } } },
  platformSettings: { auth: { enableAuth: true }, privacy: { recordVoice: false } },
});
console.log(`Created ${toolIds.length} tools.\nAdd this line to .env:\nELEVENLABS_AGENT_ID=${agent.agentId}`);
