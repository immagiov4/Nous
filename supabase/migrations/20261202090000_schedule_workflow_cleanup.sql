-- Let index builds finish at the size of the deployed tables. Bound lock acquisition separately.
-- squawk-ignore-file require-statement-timeout
set local lock_timeout = '1s';

create index project_assets_owner_project_idx
  on public.project_assets (user_id, project_id);

create index project_assets_staged_run_idx
  on public.project_assets (workflow_run_id)
  where origin_kind = 'workflow' and state = 'staged';

alter table public.project_source_deletions
  -- Keep the attempt count type aligned with project_asset_deletions.
  -- squawk-ignore prefer-bigint-over-int
  add column attempt_count integer not null default 0,
  add column cleanup_worker_id text,
  add column cleanup_lease_expires_at timestamptz,
  add column cleanup_fencing_token bigint not null default 0,
  add column last_error text,
  add constraint project_source_deletions_attempt_count_check
    check (attempt_count >= 0) not valid,
  add constraint project_source_deletions_fencing_token_check
    check (cleanup_fencing_token >= 0) not valid,
  add constraint project_source_deletions_lease_pair_check
    check ((cleanup_worker_id is null) = (cleanup_lease_expires_at is null)) not valid;

create index project_source_deletions_claim_idx
  on public.project_source_deletions (attempt_count, created_at, object_path);

create function public.notify_workflow_asset_cleanup() returns trigger
  language plpgsql set search_path = ''
  as $$
begin
  perform pg_notify('workflow_asset_cleanup', '');
  return null;
end;
$$;

create trigger project_source_deletions_ready
  after insert on public.project_source_deletions
  for each statement execute function public.notify_workflow_asset_cleanup();

create trigger project_asset_deletions_ready
  after insert on public.project_asset_deletions
  for each statement execute function public.notify_workflow_asset_cleanup();

create trigger project_assets_cleanup_ready
  after update of state on public.project_assets
  for each row when (new.state = 'deletion-pending' and old.state <> new.state)
  execute function public.notify_workflow_asset_cleanup();

create trigger workflow_assets_terminal_cleanup_ready
  after update of status on public.workflow_runs
  for each row when (old.status <> new.status and new.status in ('cancelled', 'completed', 'expired', 'failed'))
  execute function public.notify_workflow_asset_cleanup();

create function public.notify_workflow_deadline() returns trigger
  language plpgsql set search_path = ''
  as $$
begin
  perform pg_notify(tg_argv[0], '');
  return null;
end;
$$;

create trigger workflow_node_lease_started
  after update of status on public.workflow_node_runs
  for each row when (new.status = 'running' and old.status <> new.status)
  execute function public.notify_workflow_deadline('workflow_step_recovery');

create trigger workflow_undo_lease_started
  after update of status on public.workflow_undo_runs
  for each row when (new.status = 'running' and old.status <> new.status)
  execute function public.notify_workflow_deadline('workflow_undo_recovery');

create trigger workflow_wait_deadline_added
  after insert on public.workflow_waits
  for each row when (new.status = 'waiting')
  execute function public.notify_workflow_deadline('workflow_wait_expiry');
