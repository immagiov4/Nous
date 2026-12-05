set lock_timeout = '1s';
set statement_timeout = '5s';

create table public.workflow_course_visual_rejections (
  run_id uuid not null references public.workflow_runs(id) on delete cascade,
  brief_id text not null,
  entry jsonb not null,
  primary key (run_id, brief_id)
);

alter table public.workflow_course_visual_rejections enable row level security;
revoke all on public.workflow_course_visual_rejections from public, anon, authenticated;
grant select, insert on public.workflow_course_visual_rejections to service_role;

create function public.retain_interrupted_visual_bank_rejections()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  insert into public.workflow_course_visual_rejections (run_id, brief_id, entry)
  select new.run_id, brief ->> 'briefId',
    brief || jsonb_build_object(
      'status', 'dropped',
      'fallbackRoute', effect.output ->> 'suggestedMedium',
      'luna', effect.output
    )
  from public.workflow_provider_effect_results effect
  cross join lateral (
    select new.input #> array['batch', 'briefs', substring(effect.idempotency_key from ':provider:review:([0-9]+)$')] as brief
  ) review
  where effect.run_id = new.run_id
    and effect.node_instance_id = new.node_instance_id
    and effect.output ->> 'verdict' = 'drop'
    and brief ->> 'briefId' is not null
  on conflict (run_id, brief_id) do nothing;
  return new;
end;
$$;

revoke all on function public.retain_interrupted_visual_bank_rejections() from public, anon, authenticated;

-- Copy terminal editorial decisions before the normal provider-effect cleanup clears the payload.
create trigger retain_interrupted_visual_bank_rejections
before update of status on public.workflow_node_runs
for each row
when (
  new.node_definition_id = 'render-and-review-atlas'
  and new.status in ('failed', 'cancelled')
  and new.status is distinct from old.status
)
execute function public.retain_interrupted_visual_bank_rejections();

reset lock_timeout;
reset statement_timeout;
