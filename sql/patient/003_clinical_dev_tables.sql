-- DEVELOPMENT AND TESTS ONLY. Made-up stand-ins for your real clinical tables.
-- In the phase "Connect your real tables" you replace these two tables with two VIEWS of the same
-- name and columns: see 004_clinical_views.template.sql. Never run this file on RDS.
create schema if not exists assistant_clinical;

-- #region clinical
create table assistant_clinical.patient_access (
  tenant_id    text not null,
  patient_id   text not null,
  clinician_id text not null,
  relation     text not null check (relation in ('treating','mdt_member','covering')),
  valid_from   timestamptz not null default now(),
  valid_to     timestamptz,
  primary key (tenant_id, patient_id, clinician_id, relation)
);

-- One row per reported result. Rows are never overwritten: an amended report adds a row
-- that points at the one it replaces through supersedes_id.
create table assistant_clinical.fact_record (
  id            text primary key default gen_random_uuid()::text,
  tenant_id     text not null,
  patient_id    text not null,
  fact_key      text not null,             -- 'er_status', 'her2_status', 'stage_clinical', ...
  value         jsonb not null,
  unit          text,
  specimen_id   text,                      -- biopsy, resection and metastasis stay separate
  body_site     text,
  observed_at   timestamptz,               -- when it was true (collection date)
  recorded_at   timestamptz not null default now(),
  record_status text not null default 'final'
                check (record_status in ('preliminary','final','amended','entered_in_error')),
  origin        text not null check (origin in ('manual','interface','ai_extracted')),
  report_id     text,
  verified_by   text,
  verified_at   timestamptz,
  supersedes_id text references assistant_clinical.fact_record(id),
  check ((verified_by is null) = (verified_at is null))
);
create index on assistant_clinical.fact_record (tenant_id, patient_id, fact_key, observed_at desc);
-- #endregion clinical

do $$ declare t text; begin
  foreach t in array array['patient_access','fact_record'] loop
    execute format('alter table assistant_clinical.%I enable row level security', t);
    execute format('alter table assistant_clinical.%I force row level security', t);
    execute format('create policy tenant_isolation on assistant_clinical.%I using (tenant_id = assistant.current_tenant())', t);
  end loop;
end $$;
revoke all on schema assistant_clinical from public;
grant usage on schema assistant_clinical to app_api;
grant select on assistant_clinical.patient_access, assistant_clinical.fact_record to app_api;
