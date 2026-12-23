import type { ElevenLabs } from '@elevenlabs/elevenlabs-js';

// #region config
// The agent is configured from code, reviewed like code, and applied by CI.

const FOCUS = ['treatment_pathways', 'workup', 'follow_up', 'missing_information'];
const focus: ElevenLabs.LiteralJsonSchemaProperty = { type: 'string', enum: FOCUS,
  description: 'The part of care the clinician is asking about. If two could apply, ask which one they mean.' };

export const buildTools = (base: string, toolSecretId: string) => {
const tool = (name: string, path: string, description: string,
  properties: Record<string, ElevenLabs.LiteralJsonSchemaProperty>, timeout = 15): ElevenLabs.WebhookToolConfigInput => ({
  name, description,
  responseTimeoutSecs: timeout,                 // above the 9 s voice budget, so Node always answers first
  preToolSpeech: 'force',                       // the clinician hears an acknowledgement at once
  interruptionMode: 'allow',
  toolErrorHandlingMode: 'hide',                // a stack trace or upstream error must never be spoken
  executionMode: 'immediate',
  apiSchema: {
    url: `${base}/v1/tools/${path}`, method: 'POST',
    requestHeaders: {
      Authorization: { secretId: toolSecretId },
      'X-Conversation-Id': { variableName: 'system__conversation_id' },
      'X-Session-Handle': { variableName: 'secret__session_handle' },
    },
    requestBodySchema: { type: 'object', required: Object.keys(properties), properties },
  },
});

return [
  tool('ask_guideline_question', 'ask-guideline-question',
    'Look up the licensed guideline for the case that is open on screen. Use it for every question about pathways, workup, follow-up or evidence. Never answer such a question without it.',
    { question: { type: 'string', description: 'The clinician\'s question in their own words. Leave out patient names and record numbers.' }, focus }),
  tool('get_case_readiness', 'get-case-readiness',
    'List which results are missing, unverified, out of date or conflicting for the case on screen. Use it when asked what is missing.', { focus }, 8),
  tool('get_latest_answer', 'get-latest-answer',
    'Fetch the last answer in this session if it was still being prepared. Call it only after a "pending" result, and only when asked.', {}, 8),
  tool('explain_evidence_item', 'explain-evidence-item',
    'Say which guideline section and page a numbered evidence item comes from.',
    { item_number: { type: 'integer', description: 'The number shown beside the evidence item on screen.' } }, 8),
];
};
// #endregion config
