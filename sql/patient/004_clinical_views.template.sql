-- TEMPLATE. Claude Code fills this in with you, using YOUR real table names, and saves the result
-- as 004_clinical_views.sql. Nothing here changes your existing tables: these are read-only views.
--
-- The names after "from" are EXAMPLES, not your real tables.
--
-- Rules
--   1. Column names and order must match 003_clinical_dev_tables.sql.
--   2. Cast every id with ::text.
--   3. Keep the tenant filter in both views. Views do not get row-level security of their own,
--      so this line is what keeps hospitals apart.
--   4. One row per result. Never pick "the latest" here: the code must see conflicts.
--   5. verified_by stays NULL unless a clinician really verified the value. Values that AI
--      extracted from a report use origin 'ai_extracted'.
--   6. If a real column does not exist, return NULL and write it down. Do not invent a value.

create schema if not exists assistant_clinical;
drop table if exists assistant_clinical.fact_record, assistant_clinical.patient_access;  -- the made-up ones only

create view assistant_clinical.patient_access with (security_barrier = true) as
select h.hospital_id::text as tenant_id, ct.patient_id::text, ct.user_id::text as clinician_id,
       'treating'::text as relation, ct.created_at as valid_from, ct.removed_at as valid_to
from public.example_care_team ct
join public.example_patient h on h.id = ct.patient_id
where h.hospital_id::text = assistant.current_tenant();

create view assistant_clinical.fact_record with (security_barrier = true) as
select 'er-' || p.id::text        as id,            -- prefix keeps ids unique across the union
       h.hospital_id::text        as tenant_id,
       p.patient_id::text         as patient_id,
       'er_status'::text          as fact_key,
       to_jsonb(lower(p.er_result)) as value,       -- map to: positive / negative / equivocal
       null::text                 as unit,
       p.specimen_no::text        as specimen_id,
       null::text                 as body_site,
       p.collected_on::timestamptz as observed_at,
       p.created_at               as recorded_at,
       'final'::text              as record_status,
       'manual'::text             as origin,
       p.report_id::text          as report_id,
       p.verified_by::text        as verified_by,
       p.verified_at              as verified_at,
       null::text                 as supersedes_id
from public.example_pathology p
join public.example_patient h on h.id = p.patient_id
where h.hospital_id::text = assistant.current_tenant() and p.er_result is not null
-- union all ... one block each for pr_status, her2_status, stage_clinical, menopausal_status
;

revoke all on schema assistant_clinical from public;
grant usage on schema assistant_clinical to app_api;
grant select on assistant_clinical.patient_access, assistant_clinical.fact_record to app_api;
