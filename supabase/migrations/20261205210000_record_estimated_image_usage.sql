set lock_timeout = '1s';
set statement_timeout = '5s';

alter table public.workflow_ai_usage
  add column input_text_tokens bigint,
  add column input_image_tokens bigint,
  add column output_image_tokens bigint,
  add column estimated_cost_usd numeric(20, 12);

reset lock_timeout;
reset statement_timeout;
