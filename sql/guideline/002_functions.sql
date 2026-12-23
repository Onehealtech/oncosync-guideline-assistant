-- #region searchable
-- The only door to guideline text: published, and licensed for this use today.
create view knowledge.searchable_version as
select v.id, v.document_id, v.version_label, v.published_on, d.publisher, d.title,
       d.cancer_type, l.max_excerpt_chars
from knowledge.guideline_version v
join knowledge.guideline_document d on d.id = v.document_id
join knowledge.licence_grant l on l.id = v.licence_id
where v.status = 'published'
  and l.permits_extraction and l.permits_embedding and l.permits_llm_processing
  and l.permits_commercial_retrieval and l.permits_derivative_storage
  and current_date between l.valid_from and l.valid_to;
-- #endregion searchable

-- #region hybrid
-- Hybrid search: exact vector ranking and full-text ranking, merged by reciprocal rank fusion.
-- p_terms is a list of phrases joined with OR. Passing a whole question to
-- websearch_to_tsquery joins its words with AND, and long clinical questions then match nothing.
create or replace function knowledge.hybrid_search(
  p_version_ids     uuid[],
  p_model_id        smallint,
  p_query_embedding extensions.halfvec(1024),
  p_terms           text[],
  p_content_types   knowledge.content_type[] default null,
  p_candidates      integer default 40,
  p_limit           integer default 20,
  p_rrf_k           integer default 50,
  p_text_weight     real default 1.0,
  p_vector_weight   real default 1.0
) returns table (
  chunk_id uuid, version_id uuid, section_id uuid, content_type knowledge.content_type,
  vector_rank integer, text_rank integer, cosine_distance double precision, rrf_score double precision
)
language sql stable security definer
set search_path = knowledge, extensions, pg_temp
as $$
with allowed as (                       -- fail closed: unlicensed or retired versions vanish here
  select sv.id from searchable_version sv where sv.id = any (p_version_ids)
),
q as (
  select string_agg('(' || phraseto_tsquery('english', t)::text || ')', ' | ')::tsquery as tsq
  from unnest(p_terms) as t
  where phraseto_tsquery('english', t)::text <> ''
),
vec as materialized (
  select c.id, (e.embedding <=> p_query_embedding)::float8 as dist
  from chunk_embedding_1024 e
  join allowed a on a.id = e.version_id
  join chunk c on c.id = e.chunk_id
  where e.model_id = p_model_id
    and c.review_status = 'accepted'
    and (p_content_types is null or c.content_type = any (p_content_types))
  order by e.embedding <=> p_query_embedding
  limit p_candidates
),
vec_ranked as (select id, dist, row_number() over (order by dist, id) as rnk from vec),
txt as materialized (
  select c.id, ts_rank_cd(c.fts, q.tsq) as score
  from chunk c join allowed a on a.id = c.version_id cross join q
  where c.fts @@ q.tsq
    and c.review_status = 'accepted'
    and (p_content_types is null or c.content_type = any (p_content_types))
  order by score desc, c.id
  limit p_candidates
),
txt_ranked as (select id, row_number() over (order by score desc, id) as rnk from txt),
fused as (
  select coalesce(v.id, t.id) as id, v.rnk as vrnk, t.rnk as trnk, v.dist,
         coalesce(p_vector_weight / (p_rrf_k + v.rnk), 0)
       + coalesce(p_text_weight   / (p_rrf_k + t.rnk), 0) as score
  from vec_ranked v full outer join txt_ranked t on t.id = v.id
)
select c.id, c.version_id, c.section_id, c.content_type,
       f.vrnk::int, f.trnk::int, f.dist, f.score::float8
from fused f join chunk c on c.id = f.id
order by f.score desc, c.id
limit p_limit;
$$;
-- #endregion hybrid

-- #region evidence
-- Expand hits to whole sections plus the footnotes they cite. Search picks the pages;
-- the model then reads complete sections, not isolated fragments.
create or replace function knowledge.evidence_for_sections(p_section_ids uuid[])
returns table (
  chunk_id uuid, version_id uuid, section_id uuid, heading_path text[], source_label text,
  content_type knowledge.content_type, content text, page_start integer, page_end integer,
  clinical_tags jsonb, via text
)
language sql stable security definer
set search_path = knowledge, extensions, pg_temp
as $$
with base as (
  select c.id from chunk c join searchable_version sv on sv.id = c.version_id
  where c.section_id = any (p_section_ids) and c.review_status = 'accepted'
),
linked as (
  select l.to_chunk as id from chunk_link l join base b on b.id = l.from_chunk
  where l.kind in ('footnote','continues')
),
ids as (
  select id, 'section' as via from base
  union all
  select id, 'linked' from linked where id not in (select id from base)
)
select distinct on (c.version_id, c.ordinal)
       c.id, c.version_id, c.section_id, s.heading_path, s.source_label, c.content_type,
       c.content, c.page_start, c.page_end,
       case when c.tags_reviewed_by is not null then c.clinical_tags else '{}'::jsonb end,
       ids.via
from ids join chunk c on c.id = ids.id join section s on s.id = c.section_id
join searchable_version sv on sv.id = c.version_id
where c.review_status = 'accepted'
order by c.version_id, c.ordinal;
$$;
-- #endregion evidence

-- #region publish
-- Publication is one transaction: either the new version is live and complete, or nothing changed.
create or replace function knowledge.publish_version(p_version_id uuid, p_actor text)
returns void language plpgsql security definer
set search_path = knowledge, extensions, pg_temp
as $$
declare v knowledge.guideline_version; v_model smallint; v_missing int; v_pending int;
begin
  select * into v from guideline_version where id = p_version_id for update;
  if not found then raise exception 'version not found'; end if;
  if v.status <> 'approved' then raise exception 'version is %, expected approved', v.status; end if;
  if v.approved_by is null or v.approved_by = p_actor then raise exception 'approver and publisher must be different people'; end if;

  perform 1 from licence_grant l where l.id = v.licence_id
    and l.permits_extraction and l.permits_embedding and l.permits_llm_processing
    and l.permits_commercial_retrieval and l.permits_derivative_storage
    and current_date between l.valid_from and l.valid_to;
  if not found then raise exception 'licence does not permit publication'; end if;

  select count(*) into v_pending from chunk where version_id = p_version_id and review_status = 'pending';
  if v_pending > 0 then raise exception '% chunks still await review', v_pending; end if;

  select id into strict v_model from embedding_model where is_active;
  select count(*) into v_missing from chunk c
   where c.version_id = p_version_id and c.review_status = 'accepted'
     and not exists (select 1 from chunk_embedding_1024 e where e.chunk_id = c.id and e.model_id = v_model);
  if v_missing > 0 then raise exception '% chunks have no embedding for the active model', v_missing; end if;
  if not exists (select 1 from chunk where version_id = p_version_id and review_status = 'accepted') then
    raise exception 'version has no accepted chunks'; end if;

  update guideline_version set status = 'superseded'
   where document_id = v.document_id and status = 'published';
  update guideline_version set status = 'published', activated_by = p_actor, activated_at = now()
   where id = p_version_id;
end $$;
-- #endregion publish

-- #region freeze
-- Guideline text cannot change once its version has left review.
create or replace function knowledge.freeze_reviewed_content() returns trigger language plpgsql
security definer set search_path = knowledge, pg_temp as $$
begin
  if exists (select 1 from guideline_version v
             where v.id = coalesce(new.version_id, old.version_id)
               and v.status not in ('staged','in_review')) then
    raise exception 'content of a reviewed version is immutable; create a new version';
  end if;
  return coalesce(new, old);
end $$;
create trigger chunk_frozen before insert or update or delete on knowledge.chunk
  for each row execute function knowledge.freeze_reviewed_content();
-- #endregion freeze

-- #region grants
revoke all on schema knowledge from public;
revoke execute on all functions in schema knowledge from public;

-- The assistant can search. It cannot read the chunk table directly or change anything.
grant usage on schema extensions, knowledge to guideline_reader;
grant select on knowledge.searchable_version, knowledge.coverage_rule, knowledge.embedding_model to guideline_reader;
grant execute on function knowledge.hybrid_search, knowledge.evidence_for_sections to guideline_reader;

-- The load script writes a version and publishes it.
grant usage on schema extensions, knowledge to guideline_loader;
grant select, insert on all tables in schema knowledge to guideline_loader;
grant update on knowledge.guideline_version, knowledge.embedding_model to guideline_loader;
grant execute on all functions in schema knowledge to guideline_loader;
-- #endregion grants
