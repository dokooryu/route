-- Run once in Supabase SQL Editor after creating public.jobs.
-- One transaction validates and locks the entire batch before any preparation value changes.
begin;

create or replace function public.route_save_job_preparation(items jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  owner_id uuid := auth.uid();
  requested_count integer;
  distinct_count integer;
  locked_count integer;
begin
  if owner_id is null then
    raise exception using errcode = '42501', message = 'ROUTE_AUTH_REQUIRED';
  end if;
  if jsonb_typeof(items) is distinct from 'array' then
    raise exception using errcode = 'P0001', message = 'ROUTE_INVALID_PREPARATION';
  end if;
  requested_count := jsonb_array_length(items);
  if requested_count > 1000 then
    raise exception using errcode = 'P0001', message = 'ROUTE_INVALID_PREPARATION';
  end if;
  if exists (
    select 1 from jsonb_array_elements(items) item
    where jsonb_typeof(item) is distinct from 'object'
      or jsonb_typeof(item -> 'id') is distinct from 'string'
      or jsonb_typeof(item -> 'updated_at') is distinct from 'string'
      or jsonb_typeof(item -> 'estimated_hours') is distinct from 'number'
      or jsonb_typeof(item -> 'priority_score') is distinct from 'number'
  ) then
    raise exception using errcode = 'P0001', message = 'ROUTE_INVALID_PREPARATION';
  end if;

  if exists (
    select 1 from jsonb_to_recordset(items)
      as item(id uuid, updated_at timestamptz, estimated_hours numeric, priority_score numeric)
    where item.id is null or item.updated_at is null
      or not isfinite(item.updated_at)
      or item.estimated_hours is null or item.estimated_hours <= 0
      or item.estimated_hours >= 'Infinity'::numeric
      or round(item.estimated_hours * 60) < 1
      or round(item.estimated_hours * 60) > 9007199254740991
      or abs(item.estimated_hours * 60 - round(item.estimated_hours * 60)) > 0.0000001
      or item.priority_score is null or item.priority_score < 0
      or item.priority_score > 9007199254740991
      or item.priority_score <> trunc(item.priority_score)
  ) then
    raise exception using errcode = 'P0001', message = 'ROUTE_INVALID_PREPARATION';
  end if;
  select count(distinct item.id) into distinct_count
    from jsonb_to_recordset(items) as item(id uuid);
  if distinct_count <> requested_count then
    raise exception using errcode = 'P0001', message = 'ROUTE_DUPLICATE_JOB';
  end if;

  -- Deterministic locking also prevents two overlapping batches from deadlocking.
  perform job.id
    from public.jobs job
    join jsonb_to_recordset(items) as item(id uuid) on item.id = job.id
    where job.user_id = owner_id
    order by job.id
    for update of job;
  get diagnostics locked_count = row_count;
  if locked_count <> requested_count then
    raise exception using errcode = 'P0001', message = 'ROUTE_STALE_JOB';
  end if;
  if exists (
    select 1 from public.jobs job
    join jsonb_to_recordset(items) as item(id uuid, updated_at timestamptz) on item.id = job.id
    where job.user_id = owner_id and job.updated_at is distinct from item.updated_at
  ) then
    raise exception using errcode = 'P0001', message = 'ROUTE_STALE_JOB';
  end if;

  update public.jobs job
    set estimated_hours = item.estimated_hours, priority_score = item.priority_score::bigint
    from jsonb_to_recordset(items) as item(id uuid, estimated_hours numeric, priority_score numeric)
    where job.id = item.id and job.user_id = owner_id
      and (job.estimated_hours, job.priority_score) is distinct from (item.estimated_hours, item.priority_score);

  -- JSON aggregation avoids PostgREST's default 1,000-row limit for set-returning RPCs.
  return (select coalesce(jsonb_agg(to_jsonb(job) order by job.created_at, job.id), '[]'::jsonb)
    from public.jobs job where job.user_id = owner_id);
end;
$$;

revoke all on function public.route_save_job_preparation(jsonb) from public, anon;
grant execute on function public.route_save_job_preparation(jsonb) to authenticated;

commit;