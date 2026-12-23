-- GUIDELINE DATABASE (Supabase). Guideline text only. Never put patient data here.
-- Needs PostgreSQL 15+ and pgvector 0.7+ (0.8+ if you later add an HNSW index).

-- #region setup
create schema if not exists extensions;
create extension if not exists vector with schema extensions;
create schema if not exists knowledge;

-- guideline_reader: used by the running assistant. guideline_loader: used only by the load script.
do $$ begin
  if not exists (select from pg_roles where rolname='guideline_reader') then create role guideline_reader login; end if;
  if not exists (select from pg_roles where rolname='guideline_loader') then create role guideline_loader login; end if;
end $$;
-- #endregion setup

-- #region knowledge
create type knowledge.version_status as enum
  ('staged','in_review','approved','published','superseded','withdrawn');
create type knowledge.content_type as enum
  ('recommendation','algorithm_node','table','footnote','discussion','reference');

-- The licence is data that the search function enforces, not a note in a contract folder.
-- Every permission defaults to false.
create table knowledge.licence_grant (
  id                          uuid primary key default gen_random_uuid(),
  publisher                   text not null,
  agreement_ref               text not null,
  permits_extraction          boolean not null default false,
  permits_embedding           boolean not null default false,
  permits_llm_processing      boolean not null default false,
  permits_commercial_retrieval boolean not null default false,
  permits_derivative_storage  boolean not null default false,
  max_excerpt_chars           integer not null default 0,
  valid_from                  date not null,
  valid_to                    date not null
);

create table knowledge.guideline_document (
  id          uuid primary key default gen_random_uuid(),
  publisher   text not null,
  title       text not null,
  cancer_type text not null,
  unique (publisher, title)
);

create table knowledge.guideline_version (
  id             uuid primary key default gen_random_uuid(),
  document_id    uuid not null references knowledge.guideline_document(id),
  licence_id     uuid not null references knowledge.licence_grant(id),
  version_label  text not null,
  published_on   date not null,
  source_sha256  text not null,
  source_file    text not null,            -- where the original is kept; the PDF never enters a table
  page_count     integer not null check (page_count > 0),
  extractor_version text not null,
  status         knowledge.version_status not null default 'staged',
  approved_by    text,
  approved_at    timestamptz,
  activated_by   text,
  activated_at   timestamptz,
  unique (document_id, version_label, extractor_version)
);
-- At most one live version per document, enforced by the database.
create unique index one_published_version
  on knowledge.guideline_version (document_id) where status = 'published';

create table knowledge.section (
  id           uuid primary key default gen_random_uuid(),
  version_id   uuid not null references knowledge.guideline_version(id) on delete cascade,
  parent_id    uuid references knowledge.section(id),
  heading      text not null,
  heading_path text[] not null,
  source_label text,                       -- the page code printed on the source page
  ordinal      integer not null,
  page_start   integer not null,
  page_end     integer not null check (page_end >= page_start),
  unique (version_id, ordinal)
);

create table knowledge.chunk (
  id             uuid primary key default gen_random_uuid(),
  version_id     uuid not null references knowledge.guideline_version(id) on delete cascade,
  section_id     uuid not null references knowledge.section(id) on delete cascade,
  ordinal        integer not null,
  content_type   knowledge.content_type not null,
  context_header text not null,            -- "Document > Section > Subsection", prepended when embedding
  content        text not null,
  content_sha256 text not null,
  page_start     integer not null,
  page_end       integer not null check (page_end >= page_start),
  clinical_tags  jsonb not null default '{}',  -- {"her2_status":["positive"]}: drives applicability
  tags_reviewed_by text,                   -- tags are ignored until a clinician has reviewed them
  review_status  text not null default 'pending'
                 check (review_status in ('pending','accepted','rejected')),
  fts tsvector generated always as (
    setweight(to_tsvector('english', context_header), 'A') ||
    setweight(to_tsvector('english', content), 'B')) stored,
  unique (version_id, ordinal)
);
create index chunk_fts_idx on knowledge.chunk using gin (fts);
create index chunk_version_idx on knowledge.chunk (version_id, content_type);

-- Footnotes and "see page X" jumps are edges, so they travel with the text that cites them.
create table knowledge.chunk_link (
  from_chunk uuid not null references knowledge.chunk(id) on delete cascade,
  to_chunk   uuid not null references knowledge.chunk(id) on delete cascade,
  kind       text not null check (kind in ('footnote','continues','see_page','flow_next')),
  label      text,
  primary key (from_chunk, to_chunk, kind)
);

create table knowledge.embedding_model (
  id         smallint primary key,
  provider   text not null,
  model      text not null,
  dimensions integer not null,
  is_active  boolean not null default false
);
create unique index one_active_model on knowledge.embedding_model (is_active) where is_active;

-- The dimension is part of the table name. A model with another size gets its own table.
create table knowledge.chunk_embedding_1024 (
  chunk_id   uuid not null references knowledge.chunk(id) on delete cascade,
  model_id   smallint not null references knowledge.embedding_model(id),
  version_id uuid not null references knowledge.guideline_version(id) on delete cascade,
  input_sha256 text not null,              -- hash of the exact text embedded
  embedding  extensions.halfvec(1024) not null,
  primary key (chunk_id, model_id)
);
create index chunk_embedding_version_idx on knowledge.chunk_embedding_1024 (version_id, model_id);

-- Clinician-approved: "for this question type and these facts, this section must be read".
-- It turns a silent retrieval miss into a visible one.
create table knowledge.coverage_rule (
  id           uuid primary key default gen_random_uuid(),
  version_id   uuid not null references knowledge.guideline_version(id) on delete cascade,
  focus        text not null,
  when_facts   jsonb not null default '{}',
  section_id   uuid not null references knowledge.section(id) on delete cascade,
  approved_by  text not null
);
-- #endregion knowledge
