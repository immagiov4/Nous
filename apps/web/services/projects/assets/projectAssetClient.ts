import {
  isValidProjectAssetRef,
  normalizeProjectAssetMediaType,
  type ProjectAssetRef,
} from '@shared/project/projectAsset';

import { fetchWithSupabaseAuth } from '../../auth/supabaseAuth.ts';
import { getBackendUrl } from '../../openrouter/transport/config.ts';

type TransportFailureCause = 'authenticated-fetch-rejected' | 'response-body-read-failed';

type RequestFailure =
  | { failureKind: 'http'; httpStatus: number; cause?: never }
  | { failureKind: 'transport'; cause: TransportFailureCause; httpStatus?: never };

export class ProjectAssetDownloadError extends Error {
  readonly failureKind?: RequestFailure['failureKind'];
  readonly httpStatus?: number;
  readonly cause?: RequestFailure['cause'];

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

function throwTransportFailure(
  error: unknown,
  signal: AbortSignal | undefined,
  cause: TransportFailureCause
): never {
  if (signal?.aborted) throw error;
  // Rejection values can contain request URLs or private content.
  throw new ProjectAssetDownloadError('asset-request-failed', { failureKind: 'transport', cause });
}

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
    throwTransportFailure(error, signal, 'authenticated-fetch-rejected');
  }
  if (!response.ok) {
    throw new ProjectAssetDownloadError('asset-request-failed', {
      failureKind: 'http',
      httpStatus: response.status,
    });
  }
  let buffer: ArrayBuffer;
  try {
    buffer = await response.arrayBuffer();
  } catch (error) {
    throwTransportFailure(error, signal, 'response-body-read-failed');
  }
  const bytes = new Uint8Array(buffer);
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
