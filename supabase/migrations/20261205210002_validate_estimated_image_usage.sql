-- Validation must be able to scan the entire usage table. Bound lock acquisition separately.
-- squawk-ignore-file require-statement-timeout
set local lock_timeout = '1s';

alter table public.workflow_ai_usage
  validate constraint workflow_ai_usage_input_text_tokens_nonnegative,
  validate constraint workflow_ai_usage_input_image_tokens_nonnegative,
  validate constraint workflow_ai_usage_output_image_tokens_nonnegative,
  validate constraint workflow_ai_usage_estimated_cost_usd_nonnegative;
