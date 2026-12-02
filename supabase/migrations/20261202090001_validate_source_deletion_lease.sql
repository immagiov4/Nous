set local lock_timeout = '1s';
set local statement_timeout = '5s';

alter table public.project_source_deletions
  validate constraint project_source_deletions_lease_pair_check;
