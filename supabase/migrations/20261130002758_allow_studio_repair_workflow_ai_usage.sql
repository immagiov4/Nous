alter table public.workflow_ai_usage
  drop constraint workflow_ai_usage_decision_attribution_check,
  add constraint workflow_ai_usage_decision_attribution_check check (
    (decision_id is null and call_role is null)
    or (
      decision_id is not null and call_role is not null
      and call_role in ('catalog-fallback', 'catalog-repair', 'studio-repair', 'studio-selection')
    )
  ) not valid;
