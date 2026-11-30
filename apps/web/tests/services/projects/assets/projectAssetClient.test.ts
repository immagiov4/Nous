import type { ProjectAssetRef } from '@shared/project/projectAsset';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { fetchWithSupabaseAuth } from '../../../../services/auth/supabaseAuth.ts';
import {
  downloadProjectAssetBytes,
  ProjectAssetDownloadError,
} from '../../../../services/projects/assets/projectAssetClient.ts';

vi.mock('../../../../services/auth/supabaseAuth.ts', () => ({
  fetchWithSupabaseAuth: vi.fn(),
}));

const PROJECT_ID = 'project/with scope';
const bytes = new TextEncoder().encode('project asset');
const PRIVATE_URL = 'https://example.invalid/asset?token=synthetic-secret';
const PRIVATE_CONTENT = 'synthetic private content';
const REQUEST_FAILURE = {
  code: 'asset-request-failed',
  message: 'Project asset download failed: asset-request-failed.',
};

const hashBytes = async (value: Uint8Array): Promise<string> => {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', Uint8Array.from(value).buffer);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
};

const createAssetRef = async (): Promise<ProjectAssetRef> => ({
  byteSize: bytes.byteLength,
  hash: await hashBytes(bytes),
  id: 'a'.repeat(64),
  mediaType: 'image/png',
});

describe('projectAssetClient', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('authenticates and verifies project asset bytes', async () => {
    const ref = await createAssetRef();
    const signal = new AbortController().signal;
    vi.mocked(fetchWithSupabaseAuth).mockResolvedValue(
      new Response(bytes, { headers: { 'Content-Type': 'image/png; charset=binary' }, status: 200 })
    );

    await expect(downloadProjectAssetBytes(PROJECT_ID, ref, signal)).resolves.toEqual(bytes);
    expect(fetchWithSupabaseAuth).toHaveBeenCalledWith(
      `http://127.0.0.1:3301/api/projects/project%2Fwith%20scope/assets/${ref.id}`,
      { signal }
    );
  });

  test('rejects an invalid durable reference before making a request', async () => {
    const ref = { ...(await createAssetRef()), id: '../asset' };

    await expect(downloadProjectAssetBytes(PROJECT_ID, ref)).rejects.toMatchObject({
      code: 'asset-reference-invalid',
    });
    expect(fetchWithSupabaseAuth).not.toHaveBeenCalled();
  });

  test.each([400, 404, 503])('reports HTTP %i without retaining the response', async status => {
    const ref = await createAssetRef();
    const response = new Response(bytes, { status, statusText: PRIVATE_CONTENT });
    Object.defineProperty(response, 'url', { value: PRIVATE_URL });
    vi.mocked(fetchWithSupabaseAuth).mockResolvedValue(response);

    const error: unknown = await downloadProjectAssetBytes(PROJECT_ID, ref).catch(
      (failure: unknown) => failure
    );

    expect(error).toBeInstanceOf(ProjectAssetDownloadError);
    expect(error).toMatchObject({
      ...REQUEST_FAILURE,
      cause: undefined,
      failureKind: 'http',
      httpStatus: status,
    });
    const diagnostics = JSON.stringify(Object.getOwnPropertyDescriptors(error));
    expect(diagnostics).not.toContain(PRIVATE_URL);
    expect(diagnostics).not.toContain(PRIVATE_CONTENT);
    expect(diagnostics).not.toContain(JSON.stringify(bytes));
    expect(response.bodyUsed).toBe(false);
  });

  test.each([
    new TypeError(`${PRIVATE_URL}: ${PRIVATE_CONTENT}`),
    new Error(`${PRIVATE_URL}: ${PRIVATE_CONTENT}`),
    { url: PRIVATE_URL, content: PRIVATE_CONTENT, bytes },
  ])('reports a bounded cause for a transport rejection (%#)', async rejection => {
    const ref = await createAssetRef();
    vi.mocked(fetchWithSupabaseAuth).mockRejectedValue(rejection);

    const error: unknown = await downloadProjectAssetBytes(PROJECT_ID, ref).catch(
      (failure: unknown) => failure
    );

    expect(error).toBeInstanceOf(ProjectAssetDownloadError);
    expect(error).toMatchObject({
      ...REQUEST_FAILURE,
      cause: 'authenticated-fetch-rejected',
      failureKind: 'transport',
      httpStatus: undefined,
    });
    const diagnostics = JSON.stringify(Object.getOwnPropertyDescriptors(error));
    expect(diagnostics).not.toContain(PRIVATE_URL);
    expect(diagnostics).not.toContain(PRIVATE_CONTENT);
    expect(diagnostics).not.toContain(JSON.stringify(bytes));
  });

  test('preserves the transport diagnostic when the rejection cannot be inspected', async () => {
    const getPrototypeOf = vi.fn(() => {
      throw new Error(PRIVATE_CONTENT);
    });
    vi.mocked(fetchWithSupabaseAuth).mockRejectedValue(new Proxy({}, { getPrototypeOf }));

    await expect(
      downloadProjectAssetBytes(PROJECT_ID, await createAssetRef())
    ).rejects.toMatchObject({
      ...REQUEST_FAILURE,
      cause: 'authenticated-fetch-rejected',
      failureKind: 'transport',
    });
    expect(getPrototypeOf).not.toHaveBeenCalled();
  });

  test('propagates the original rejection when the signal aborts', async () => {
    const controller = new AbortController();
    const cancellation = new DOMException('Request aborted', 'AbortError');
    vi.mocked(fetchWithSupabaseAuth).mockImplementationOnce(async () => {
      controller.abort(cancellation);
      throw cancellation;
    });

    await expect(
      downloadProjectAssetBytes(PROJECT_ID, await createAssetRef(), controller.signal)
    ).rejects.toBe(cancellation);
  });

  test('reports a bounded transport failure when the response body breaks after headers', async () => {
    const ref = await createAssetRef();
    const rejection = Object.assign(new TypeError(`${PRIVATE_URL}: ${PRIVATE_CONTENT}`), { bytes });
    const body = new ReadableStream(
      { pull: stream => stream.error(rejection) },
      { highWaterMark: 0 }
    );
    vi.mocked(fetchWithSupabaseAuth).mockResolvedValue(new Response(body));

    const error: unknown = await downloadProjectAssetBytes(PROJECT_ID, ref).catch(
      (failure: unknown) => failure
    );

    expect(error).toBeInstanceOf(ProjectAssetDownloadError);
    expect(error).toMatchObject({
      ...REQUEST_FAILURE,
      cause: 'response-body-read-failed',
      failureKind: 'transport',
      httpStatus: undefined,
    });
    const diagnostics = JSON.stringify(Object.getOwnPropertyDescriptors(error));
    expect(diagnostics).not.toContain(PRIVATE_URL);
    expect(diagnostics).not.toContain(PRIVATE_CONTENT);
    expect(diagnostics).not.toContain(JSON.stringify(bytes));
  });

  test('propagates the original body rejection when the signal aborts during the read', async () => {
    const controller = new AbortController();
    const cancellation = new DOMException('Request aborted', 'AbortError');
    const body = new ReadableStream(
      {
        pull: stream => {
          controller.abort(cancellation);
          stream.error(cancellation);
        },
      },
      { highWaterMark: 0 }
    );
    vi.mocked(fetchWithSupabaseAuth).mockResolvedValue(new Response(body));

    await expect(
      downloadProjectAssetBytes(PROJECT_ID, await createAssetRef(), controller.signal)
    ).rejects.toBe(cancellation);
  });

  test('rejects bytes that do not match the durable reference', async () => {
    const ref = { ...(await createAssetRef()), hash: 'f'.repeat(64) };
    vi.mocked(fetchWithSupabaseAuth).mockResolvedValue(
      new Response(bytes, { headers: { 'Content-Type': 'image/png' }, status: 200 })
    );

    await expect(downloadProjectAssetBytes(PROJECT_ID, ref)).rejects.toMatchObject({
      code: 'asset-content-invalid',
    });
  });
});
