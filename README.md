# OneHeal guideline assistant: code kit 2.0

Start with **`docs/BUILD_GUIDE.md`**. It takes you through everything, step by step.
`docs/ARCHITECTURE.md` explains why it is built this way. Claude Code reads `CLAUDE.md` by itself.

Tested: 43 automated tests against two PostgreSQL 16 databases, one with pgvector 0.8.1, using made-up
patients, a made-up guideline and a fake AI.

Not tested: real Supabase, AWS RDS, ElevenLabs, n8n or any real AI provider. `AssistantPanel.tsx`,
`setup-elevenlabs.ts` and `elevenlabs-voice.ts` are type-checked only.

| Folder | Contents |
|---|---|
| `sql/patient` | New schema for your PostgreSQL. Views template for your real tables |
| `sql/guideline` | Schema for Supabase |
| `src` | The service, and the React panel |
| `scripts` | Set up, seed, load a guideline, demo, create the voice agent |
| `guidelines` | A made-up example of the guideline format |
| `test` | The tests |
