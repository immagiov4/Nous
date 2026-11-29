alter table public.workflow_node_attempts
  add column eligible_at timestamptz,
  add column playback_observation jsonb;

alter table public.workflow_runs
  add column playback_cancellation_cause text,
  add column playback_cancellation_requested_at timestamptz;

create index workflow_playback_attempt_targets_idx
  on public.workflow_node_attempts using gin ((playback_observation -> 'targets'))
  where playback_observation is not null;

create table public.lesson_playback_decisions (
  user_id uuid not null,
  project_id text not null,
  section_id text not null,
  incarnation_id text not null,
  lesson_key text not null,
  block_id text not null,
  run_id uuid,
  session_id uuid not null,
  epoch bigint not null,
  block_index bigint not null,
  received_at timestamptz not null default clock_timestamp(),
  lead_time_ms double precision,
  horizon_seconds double precision not null,
  concurrency bigint not null,
  queue_wait_ms double precision not null,
  unique nulls not distinct (user_id, project_id, session_id, epoch, block_index, run_id)
);

create index lesson_playback_decisions_received_at_idx
  on public.lesson_playback_decisions (received_at);

create table public.lesson_playback_stalls (
  user_id uuid not null,
  project_id text not null,
  section_id text not null,
  incarnation_id text not null,
  lesson_key text not null,
  block_id text not null,
  session_id uuid not null,
  epoch bigint not null,
  block_index bigint not null,
  received_at timestamptz not null default clock_timestamp(),
  boundary_at_ms bigint not null,
  ready_ahead_seconds double precision not null,
  blocked_run_id uuid,
  client_stage text,
  primary key (user_id, session_id, epoch, block_index)
);

create index lesson_playback_stalls_project_idx
  on public.lesson_playback_stalls (user_id, project_id, received_at desc);
create index lesson_playback_stalls_received_at_idx on public.lesson_playback_stalls (received_at);

alter table public.lesson_playback_decisions enable row level security;
alter table public.lesson_playback_stalls enable row level security;
revoke all on public.lesson_playback_decisions, public.lesson_playback_stalls from anon, authenticated;

-- Match the existing project diagnostic retention and schedule.
select cron.schedule(
  'cleanup-lesson-playback-observations',
  '0 3 * * *',
  $cleanup$
    delete from public.lesson_playback_decisions where received_at < now() - interval '30 days';
    delete from public.lesson_playback_stalls where received_at < now() - interval '30 days';
  $cleanup$
);
