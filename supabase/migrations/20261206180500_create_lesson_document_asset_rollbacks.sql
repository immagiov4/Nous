set local lock_timeout = '1s';
set local statement_timeout = '5s';

create table public.lesson_document_asset_rollbacks (
  run_id uuid not null,
  node_instance_id text not null,
  document_assets_json text,
  primary key (run_id, node_instance_id),
  foreign key (run_id, node_instance_id)
    references public.workflow_node_runs(run_id, node_instance_id) on delete cascade
);

alter table public.lesson_document_asset_rollbacks enable row level security;

revoke all on public.lesson_document_asset_rollbacks from public, anon, authenticated;
grant select, insert on public.lesson_document_asset_rollbacks to service_role;
