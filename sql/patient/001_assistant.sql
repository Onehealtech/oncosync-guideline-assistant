-- PATIENT DATABASE (local PostgreSQL now, AWS RDS later). Needs PostgreSQL 15+. No pgvector needed.
-- Adds one new schema called "assistant". It does not touch any existing table.

-- #region setup
create schema if not exists assistant;

-- app_api: used by the running service. It is not a superuser and cannot bypass row-level security.
-- The other two cannot log in. Each owns one narrow function that has to look across tenants.
do $$ begin
  if not exists (select from pg_roles where rolname='app_api')               then create role app_api login; end if;
  if not exists (select from pg_roles where rolname='assistant_resolver')    then create role assistant_resolver nologin; end if;
  if not exists (select from pg_roles where rolname='assistant_housekeeper') then create role assistant_housekeeper nologin; end if;
end $$;
-- #endregion setup

-- #region assistant
-- Which patient workspace each clinician has open now. The assistant uses this, never an id from a question.
create table assistant.open_workspace (
  tenant_id    text not null,
  clinician_id text not null,
  patient_id   text not null,
  opened_at    timestamptz not null default now(),
  primary key (tenant_id, clinician_id)
);

create table assistant.session (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       text not null,
  clinician_id    text not null,
  patient_id      text not null,           -- set once from server-side context, see trigger
  purpose_of_use  text not null check (purpose_of_use in ('treatment','mdt_review')),
  mode            text not null default 'text' check (mode in ('text','voice')),
  provider_conversation_id text unique,    -- voice only: returned to our server with the token
  handle_sha256   text unique,             -- voice only: hash of the one-session secret
  version_ids     uuid[] not null,         -- guideline versions pinned (ids from the guideline database)
  status          text not null default 'active' check (status in ('active','closed','revoked')),
  created_at      timestamptz not null default now(),
  expires_at      timestamptz not null,
  check (mode = 'text' or (provider_conversation_id is not null and handle_sha256 is not null))
);

create table assistant.context_snapshot (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   text not null,
  session_id  uuid not null references assistant.session(id),
  payload     jsonb not null,              -- PHI: short retention, see section 12
  payload_sha256 text not null,
  created_at  timestamptz not null default now()
);

create table assistant.answer (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     text not null,
  session_id    uuid not null references assistant.session(id),
  snapshot_id   uuid not null references assistant.context_snapshot(id),
  request_key   text not null,             -- idempotency: the same request returns the same answer
  question      text not null,
  focus         text not null,
  status        text not null check (status in ('pending','ready','abstained','failed')),
  abstain_reason text,
  body          jsonb,
  spoken_text   text,
  model_ref     text,
  prompt_version text,
  latency_ms    integer,
  created_at    timestamptz not null default now(),
  unique (session_id, request_key)
);

-- Every candidate considered, not only the ones cited: this is how a miss is investigated.
create table assistant.retrieval_audit (
  id            bigint generated always as identity primary key,
  tenant_id     text not null,
  answer_id     uuid not null references assistant.answer(id),
  query_index   smallint not null,
  query_text    text not null,             -- built from templates and must be PHI-free
  chunk_id      uuid not null,
  version_id    uuid not null,
  vector_rank   integer,
  text_rank     integer,
  rrf_score     double precision,
  rerank_score  double precision,
  sent_to_model boolean not null default false,
  cited         boolean not null default false
);
create index on assistant.retrieval_audit (answer_id);

create table assistant.answer_review (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   text not null,
  answer_id   uuid not null references assistant.answer(id),
  reviewer_id text not null,
  verdict     text not null check (verdict in ('useful','incomplete','incorrect','unsafe')),
  comment     text,
  created_at  timestamptz not null default now()
);

create table assistant.audit_event (
  id          bigint generated always as identity primary key,
  occurred_at timestamptz not null default now(),
  trace_id    text not null,
  tenant_id   text not null,
  actor_id    text,
  actor_type  text not null check (actor_type in ('clinician','voice_agent','service','system')),
  action      text not null,
  object_type text not null,
  object_id   text not null,
  purpose_of_use text,
  outcome     text not null check (outcome in ('allowed','denied','error')),
  detail      jsonb not null default '{}'  -- identifiers and hashes only, no clinical text
);
create index on assistant.audit_event (tenant_id, occurred_at desc);
create table assistant.webhook_receipt (
  provider     text not null,
  event_key    text not null,              -- event type + conversation id
  received_at  timestamptz not null default now(),
  body_sha256  text not null,
  primary key (provider, event_key)        -- a replay or retry fails here and is acknowledged
);
-- #endregion assistant
