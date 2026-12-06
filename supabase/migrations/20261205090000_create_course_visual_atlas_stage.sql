set lock_timeout = '1s';
set statement_timeout = '5s';

create table public.workflow_course_visual_atlases (
  run_id uuid not null references public.workflow_runs(id) on delete cascade,
  batch_id text not null,
  receipt jsonb not null,
  bytes bytea not null check (octet_length(bytes) > 0),
  primary key (run_id, batch_id)
);

alter table public.workflow_course_visual_atlases enable row level security;
revoke all on public.workflow_course_visual_atlases from public, anon, authenticated;
grant select, insert, delete on public.workflow_course_visual_atlases to service_role;

create function public.reclaim_course_visual_atlases_on_terminal_run()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  delete from public.workflow_course_visual_atlases where run_id = new.id;
  return new;
end;
$$;

revoke all on function public.reclaim_course_visual_atlases_on_terminal_run() from public, anon, authenticated;

create trigger reclaim_course_visual_atlases_on_terminal_run
after update of status on public.workflow_runs
for each row
when (
  new.workflow_id = 'course-visual-bank'
  and new.status in ('completed', 'failed', 'cancelled', 'expired')
  and new.status is distinct from old.status
)
execute function public.reclaim_course_visual_atlases_on_terminal_run();

reset lock_timeout;
reset statement_timeout;
