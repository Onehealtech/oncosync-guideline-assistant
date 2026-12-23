-- #region guards
-- Audit rows cannot be changed or removed by application roles.
create or replace function assistant.refuse_change() returns trigger language plpgsql as
$$ begin raise exception '% is append-only', tg_table_name; end $$;
create trigger audit_append_only before update or delete on assistant.audit_event
  for each row execute function assistant.refuse_change();

-- A session can never be re-pointed at another patient, clinician or tenant.
create or replace function assistant.freeze_session_binding() returns trigger language plpgsql as $$
begin
  if (new.tenant_id, new.clinician_id, new.patient_id, new.mode, new.handle_sha256, new.version_ids)
     is distinct from
     (old.tenant_id, old.clinician_id, old.patient_id, old.mode, old.handle_sha256, old.version_ids)
     or (old.provider_conversation_id is not null
         and new.provider_conversation_id is distinct from old.provider_conversation_id)
     or (old.status <> 'active' and new.status = 'active') then
    raise exception 'session binding is immutable';
  end if;
  return new;
end $$;
create trigger session_binding_frozen before update on assistant.session
  for each row execute function assistant.freeze_session_binding();

-- #endregion guards

-- #region rls
-- Tenant isolation. The service sets app.tenant_id as the first statement of every transaction.
-- If it forgets, the setting is null and every query returns zero rows.
create or replace function assistant.current_tenant() returns text language sql stable as
$$ select nullif(current_setting('app.tenant_id', true), '') $$;

do $$ declare t text; begin
  foreach t in array array['open_workspace','session','context_snapshot','answer','retrieval_audit',
                           'answer_review','audit_event'] loop
    execute format('alter table assistant.%I enable row level security', t);
    execute format('alter table assistant.%I force row level security', t);
    execute format('create policy tenant_isolation on assistant.%I using (tenant_id = assistant.current_tenant())
                    with check (tenant_id = assistant.current_tenant())', t);
  end loop;
end $$;
-- #endregion rls

-- #region narrow
-- A voice tool call arrives with no user token, so the tenant is not known yet. This is the one
-- narrow way to find it: the conversation id and the secret must both match one live session.
create or replace function assistant.resolve_session(p_conversation_id text, p_handle_sha256 text)
returns table (session_id uuid, tenant_id text, clinician_id text, patient_id text,
               purpose_of_use text, version_ids uuid[])
language sql stable security definer set search_path = assistant, pg_temp as $$
  select id, tenant_id, clinician_id, patient_id, purpose_of_use, version_ids
  from session
  where provider_conversation_id = p_conversation_id and handle_sha256 = p_handle_sha256
    and status = 'active' and expires_at > now();
$$;

-- Called every minute by n8n, through the service. Returns counts only.
create or replace function assistant.housekeeping(p_snapshot_days integer default 90)
returns table (answers_failed bigint, sessions_closed bigint, snapshots_cleared bigint)
language sql security definer set search_path = assistant, pg_temp as $$
  with a as (update answer set status = 'failed', abstain_reason = 'timed_out'
             where status = 'pending' and created_at < now() - interval '2 minutes' returning 1),
       s as (update session set status = 'closed'
             where status = 'active' and expires_at < now() returning 1),
       c as (update context_snapshot set payload = '{"cleared": true}'
             where created_at < now() - make_interval(days => greatest(p_snapshot_days, 1))
               and payload <> '{"cleared": true}' returning 1)
  select (select count(*) from a), (select count(*) from s), (select count(*) from c);
$$;

-- PostgreSQL 16 and later: a non-superuser must be a member of a role before handing it a function.
do $$ begin execute format('grant assistant_resolver, assistant_housekeeper to %I', current_user); end $$;

grant usage, create on schema assistant to assistant_resolver, assistant_housekeeper;
grant select on assistant.session to assistant_resolver;
create policy resolver_read on assistant.session for select to assistant_resolver using (true);
grant select, update on assistant.answer, assistant.session, assistant.context_snapshot to assistant_housekeeper;
create policy housekeeping on assistant.answer           to assistant_housekeeper using (true) with check (true);
create policy housekeeping on assistant.session          to assistant_housekeeper using (true) with check (true);
create policy housekeeping on assistant.context_snapshot to assistant_housekeeper using (true) with check (true);
alter function assistant.resolve_session(text, text) owner to assistant_resolver;
alter function assistant.housekeeping(integer) owner to assistant_housekeeper;
revoke create on schema assistant from assistant_resolver, assistant_housekeeper;
-- #endregion narrow

-- #region grants
revoke all on schema assistant from public;
revoke execute on all functions in schema assistant from public;
grant usage on schema assistant to app_api;
grant select, insert, update on assistant.open_workspace, assistant.session, assistant.answer to app_api;
grant select, insert on assistant.context_snapshot, assistant.retrieval_audit, assistant.answer_review,
                        assistant.audit_event, assistant.webhook_receipt to app_api;
grant update (cited, sent_to_model) on assistant.retrieval_audit to app_api;
grant execute on function assistant.resolve_session, assistant.housekeeping, assistant.current_tenant to app_api;
-- #endregion grants
