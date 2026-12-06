set lock_timeout = '1s';
set statement_timeout = '5s';

alter table public.workflow_ai_usage
  add constraint workflow_ai_usage_input_text_tokens_nonnegative
    check (input_text_tokens >= 0) not valid,
  add constraint workflow_ai_usage_input_image_tokens_nonnegative
    check (input_image_tokens >= 0) not valid,
  add constraint workflow_ai_usage_output_image_tokens_nonnegative
    check (output_image_tokens >= 0) not valid,
  add constraint workflow_ai_usage_estimated_cost_usd_nonnegative
    check (estimated_cost_usd >= 0) not valid;

reset lock_timeout;
reset statement_timeout;
