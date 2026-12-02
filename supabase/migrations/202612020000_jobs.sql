-- Initial schema for a new Supabase project. Existing projects with public.jobs should skip this file.
begin;

create table public.jobs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid()
    references auth.users(id) on delete cascade,

  company text not null
    check (char_length(trim(company)) between 1 and 160),
  position text not null
    check (char_length(trim(position)) between 1 and 240),

  deadline_date date,
  deadline_time time,
  deadline_status text not null default 'unknown'
    check (deadline_status in ('scheduled', 'rolling', 'unknown')),

  source_url text not null,
  source_url_key text not null,

  estimated_hours numeric
    check (estimated_hours > 0 and estimated_hours < 'Infinity'::numeric),
  priority_score bigint
    check (priority_score between 0 and 9007199254740991),

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  unique (user_id, source_url_key),

  check (
    (deadline_status = 'scheduled' and deadline_date is not null)
    or
    (deadline_status in ('rolling', 'unknown')
      and deadline_date is null and deadline_time is null)
  )
);

create function public.route_touch_jobs_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create trigger jobs_updated_at
before update on public.jobs
for each row execute function public.route_touch_jobs_updated_at();

revoke all on function public.route_touch_jobs_updated_at()
from public, anon, authenticated;

revoke all on table public.jobs from public, anon, authenticated;
grant select, insert, update, delete on table public.jobs
to authenticated;

alter table public.jobs enable row level security;

create policy jobs_owner_access
on public.jobs
for all
to authenticated
using ((select auth.uid()) = user_id)
with check ((select auth.uid()) = user_id);

commit;