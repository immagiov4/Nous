-- Supabase commits each migration separately, releasing the exclusive lock before this scan.
alter table public.workflow_ai_usage
  validate constraint workflow_ai_usage_decision_attribution_check;
