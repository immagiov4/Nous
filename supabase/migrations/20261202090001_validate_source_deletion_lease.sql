-- Validation must be able to scan the entire queue. Bound lock acquisition separately.
-- squawk-ignore-file require-statement-timeout
set local lock_timeout = '1s';

alter table public.project_source_deletions
  validate constraint project_source_deletions_lease_pair_check,
  validate constraint project_source_deletions_attempt_count_check,
  validate constraint project_source_deletions_fencing_token_check;
