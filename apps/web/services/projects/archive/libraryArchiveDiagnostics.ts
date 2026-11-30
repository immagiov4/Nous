import { fetchWithSupabaseAuth } from '../../auth/supabaseAuth.ts';
import { getBackendUrl } from '../../openrouter/transport/config.ts';
import { ProjectStorageError } from '../repository/projectRepository.ts';
import { LibraryArchiveError } from './libraryArchive.ts';

export const reportLibraryArchiveImportFailure = async (
  error: unknown,
  fileBytes: number
): Promise<string | null> => {
  const correlationId = crypto.randomUUID();
  const archiveError = error instanceof LibraryArchiveError ? error : null;

  try {
    const response = await fetchWithSupabaseAuth(
      `${getBackendUrl()}/api/projects/import-diagnostics`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          correlationId,
          code: archiveError?.code || 'LIBRARY_ARCHIVE_UNEXPECTED',
          stage: archiveError?.stage || 'unknown',
          fileBytes,
          projectIndex: archiveError?.projectIndex,
          projectCount: archiveError?.projectCount,
          limitBytes: archiveError?.limitBytes,
        }),
      }
    );
    return response.ok ? correlationId : null;
  } catch (reportError) {
    console.warn('[Nous][Account] Library import diagnostic reporting failed.', reportError);
    return null;
  }
};

/** Describe archive operation failures without response bodies, user content or credentials. */
export const getArchiveOperationErrorDiagnostic = (error: unknown) => {
  if (error instanceof ProjectStorageError) {
    return { code: error.code, httpStatus: error.httpStatus };
  }
  let errorType = 'Error';
  if (error instanceof TypeError) errorType = 'TypeError';
  else if (error instanceof SyntaxError) errorType = 'SyntaxError';
  return { code: 'unknown', errorType };
};

export const warnImportRefreshFailed = (error: unknown): void => {
  console.warn(
    '[Projects] Library reload failed after committed import.',
    getArchiveOperationErrorDiagnostic(error)
  );
};
