import {
  isValidProjectAssetRef,
  normalizeProjectAssetMediaType,
  type ProjectAssetRef,
} from '@shared/projectAsset';

import { fetchWithSupabaseAuth } from '../auth/supabaseAuth.ts';
import { getBackendUrl } from '../openrouter/config.ts';

type TransportCause = 'TypeError' | 'Error' | 'unknown';
type RequestFailure =
  | { failureKind: 'http'; httpStatus: number; cause?: never }
  | { failureKind: 'transport'; cause: TransportCause; httpStatus?: never };

export class ProjectAssetDownloadError extends Error {
  readonly failureKind?: RequestFailure['failureKind'];
  readonly httpStatus?: number;
  readonly cause?: TransportCause;

  constructor(
    readonly code:
      | 'asset-content-invalid'
      | 'asset-reference-invalid'
      | 'asset-request-failed'
      | 'project-id-missing',
    failure?: RequestFailure
  ) {
    super(`Project asset download failed: ${code}.`);
    this.name = 'ProjectAssetDownloadError';
    this.failureKind = failure?.failureKind;
    this.httpStatus = failure?.httpStatus;
    this.cause = failure?.cause;
  }
}

// Rejection values and their messages can contain request URLs or private content.
const classifyTransportCause = (error: unknown): TransportCause => {
  try {
    if (error instanceof TypeError) return 'TypeError';
    if (error instanceof Error) return 'Error';
  } catch {
    // A rejection can be a proxy that throws during prototype inspection.
  }
  return 'unknown';
};

const sha256 = async (bytes: Uint8Array): Promise<string> => {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', Uint8Array.from(bytes).buffer);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
};

export const downloadProjectAssetBytes = async (
  projectId: string,
  ref: ProjectAssetRef,
  signal?: AbortSignal
): Promise<Uint8Array> => {
  if (!projectId.trim()) throw new ProjectAssetDownloadError('project-id-missing');
  if (!isValidProjectAssetRef(ref)) {
    throw new ProjectAssetDownloadError('asset-reference-invalid');
  }

  let response: Response;
  try {
    response = await fetchWithSupabaseAuth(
      `${getBackendUrl()}/api/projects/${encodeURIComponent(projectId)}/assets/${ref.id}`,
      signal ? { signal } : undefined
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ProjectAssetDownloadError('asset-request-failed', {
      failureKind: 'transport',
      cause: classifyTransportCause(error),
    });
  }
  if (!response.ok) {
    throw new ProjectAssetDownloadError('asset-request-failed', {
      failureKind: 'http',
      httpStatus: response.status,
    });
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (
    bytes.byteLength !== ref.byteSize ||
    normalizeProjectAssetMediaType(response.headers.get('content-type')) !==
      normalizeProjectAssetMediaType(ref.mediaType) ||
    (await sha256(bytes)) !== ref.hash
  ) {
    throw new ProjectAssetDownloadError('asset-content-invalid');
  }
  return bytes;
};
