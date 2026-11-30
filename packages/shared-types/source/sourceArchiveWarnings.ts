import { PERSISTED_VALUE_SETS } from '../account/persistedValueSets';

const SOURCE_ARCHIVE_PDF_WARNING_REASONS =
  PERSISTED_VALUE_SETS['project_source_entries.warning_reason'];

export type SourceArchivePdfWarningReason = (typeof SOURCE_ARCHIVE_PDF_WARNING_REASONS)[number];

export interface SourceArchivePdfWarningDetail {
  path: string;
  reason: SourceArchivePdfWarningReason;
}

const sourceArchivePdfWarningReasons = new Set<string>(SOURCE_ARCHIVE_PDF_WARNING_REASONS);

export const isSourceArchivePdfWarningReason = (
  value: unknown
): value is SourceArchivePdfWarningReason =>
  typeof value === 'string' && sourceArchivePdfWarningReasons.has(value);
