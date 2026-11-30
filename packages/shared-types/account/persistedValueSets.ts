const appFeedbackCategories = ['bug', 'enhancement'] as const;

/** Closed application values written to constrained PostgreSQL columns. */
export const PERSISTED_VALUE_SETS = {
  'account_setup.status': ['completed', 'skipped'],
  'feedback_reports.category (app)': appFeedbackCategories,
  'feedback_reports.category (GitHub)': [...appFeedbackCategories, 'other'],
  'feedback_reports.github_issue_state': ['closed', 'missing', 'open'],
  'feedback_reports.screenshot_mime_type': ['image/jpeg', 'image/webp'],
  'feedback_reports.source': ['app', 'github'],
  'feedback_reports.status': ['failed', 'pending', 'processing', 'submitted'],
  'library_export_runs.phase': [
    'preparing',
    'project-archive',
    'library-archive',
    'integrity-check',
    'ready',
    'failed',
  ],
  'library_export_runs.status': ['cancelled', 'completed', 'downloaded', 'failed', 'running'],
  'model_config.ai_provider': ['codex', 'openrouter'],
  'model_config.*_reasoning_effort': ['none', 'minimal', 'low', 'medium', 'high'],
  'project_assets.origin_kind': ['archive-import', 'workflow'],
  'project_assets.state': ['active', 'deletion-pending', 'staged'],
  'project_source_entries.content_kind': ['binary', 'text'],
  'project_source_entries.kind': ['directory', 'file'],
  'project_source_entries.warning_reason': [
    'no-usable-text',
    'parser-failed',
    'safety-limit',
    'timeout',
  ],
  'project_sources.source_kind': ['archive', 'file'],
  'workflow_node_runs.kind': [
    'emit',
    'fanOut',
    'repeat',
    'routeBy',
    'sequence',
    'step',
    'workflow',
    'waitForSignal',
  ],
  'workflow_node_runs.status (initial)': ['completed', 'queued', 'waiting'],
  'workflow_outbox.status': ['dead-letter', 'delivered', 'delivering', 'pending'],
} as const satisfies Record<string, readonly [string, ...string[]]>;

export type PersistedValue<Column extends keyof typeof PERSISTED_VALUE_SETS> =
  (typeof PERSISTED_VALUE_SETS)[Column][number];
