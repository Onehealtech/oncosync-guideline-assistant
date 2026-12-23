# OneHeal guideline assistant service

Answers a clinician's question about the open patient workspace, using a licensed guideline, with sources.
It only looks things up. It never recommends, prescribes, orders or writes to the patient record.

Build one step at a time from `docs/BUILD_GUIDE.md`. Background and reasons: `docs/ARCHITECTURE.md`.

## Commands
- `npm run check`: type-check
- `npm run test:unit`: fast tests, no database
- `npm test`: everything. Needs both local databases
- `npm run dev`, then `npm run demo` in a second terminal

## Two databases
- **Patient database** (local PostgreSQL now, AWS RDS later): patient records, sessions, answers, audit. SQL in `sql/patient`.
- **Guideline database** (Supabase): guideline text and vectors only. SQL in `sql/guideline`.
- Node reads each one separately. Never join them, link them or copy patient data into Supabase.

## Rules that must not be broken
1. A patient id is accepted only by `PUT /v1/assistant/open-workspace`, which checks access. Never add one to a tool or question.
2. Every patient-database query runs inside `withTenant`. Every guideline read runs inside `readGuideline`.
3. Two results that differ are a conflict. Never "use the latest". Only an explicit amendment replaces a result.
4. AI output goes through `validateAnswer` before anyone sees it. Never loosen that file to make a test pass.
5. Only `toModelFacts` output goes to the AI provider: no names, ids or dates.
6. Voice tools return `status`, `spoken_text` and `on_screen`. Nothing else goes to ElevenLabs.
7. n8n receives counts only. It never receives patient data.
8. Never print, log or commit `.env`, patient data or licensed guideline text.
9. Lists marked PLACEHOLDER are clinical decisions. Ask; do not fill them in.

## Working style
- Plan first. Wait for approval before changing more than one file.
- Do not edit existing OneHeal tables or run SQL against RDS. Write the SQL file and explain it.
- When inspecting an existing database, read table and column names only, never patient rows.
- After each change run `npm run check` and `npm test`, and show the result. If a test fails, fix the code, not the test.
- Look up a provider's current official documentation before writing code against it.
