import { ElevenLabsClient } from '@elevenlabs/elevenlabs-js';
import type { VoiceProvider } from '../session.js';

/** The API key stays on the server. The response carries the conversation id with the token. */
export function elevenLabsVoice(apiKey: string, agentId: string, environment?: string): VoiceProvider {
  const client = new ElevenLabsClient({ apiKey, ...(environment ? { environment } : {}) });
  return { async mintToken() {
    const r = await client.conversationalAi.conversations.getWebrtcToken({ agentId });
    if (!r.token || !r.conversationId) throw new Error('ElevenLabs did not return a token and conversation id');
    return { token: r.token, conversationId: r.conversationId };
  } };
}
