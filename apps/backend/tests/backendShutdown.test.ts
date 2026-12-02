import { get, type Server } from 'node:http';
import { describe, expect, test, vi } from 'vitest';
import { closeBackendResources } from '../src/backendShutdown.ts';
import { createApp } from '../src/index.js';

describe('closeBackendResources', () => {
  test('ends project revision streams while closing the HTTP listener', async () => {
    vi.stubEnv('AUTH_MODE', 'local-bypass');
    vi.stubEnv('LOCAL_AUTH_BYPASS', 'true');
    vi.stubEnv('LOCAL_DEV_PROFILE', 'true');
    vi.stubEnv('NODE_ENV', 'development');
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const clearInterval = vi.spyOn(globalThis, 'clearInterval');
    const app = createApp();
    const server = await new Promise<Server>(resolve => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP listener.');
    const ended = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    const client = get(`http://127.0.0.1:${address.port}/api/projects/events`, response => {
      response.once('data', () => ready.resolve());
      response.once('end', () => ended.resolve());
      response.resume();
    });
    const close = vi.fn();
    let closed = false;
    try {
      await ready.promise;
      const heartbeat = intervals.mock.results.find(
        (_result, index) => intervals.mock.calls[index]?.[1] === 25_000
      );
      expect(heartbeat?.value).toBeDefined();
      const closing = closeBackendResources({
        closeAccountStore: close,
        closeCodex: close,
        closeHttpServer: () =>
          new Promise<void>(resolve => {
            server.close(() => {
              closed = true;
              resolve();
            });
          }),
        closeLibraryExports: close,
        closeProjectRevisionStreams: () =>
          app.closeProjectRevisionStreams(() => server.closeIdleConnections()),
        closeWorkflow: close,
        stopFeedback: close,
      });
      await vi.waitFor(() => expect(closed).toBe(true));
      await ended.promise;
      await closing;
      expect(clearInterval).toHaveBeenCalledWith(heartbeat?.value);
    } finally {
      client.destroy();
      server.closeAllConnections();
      server.close();
      intervals.mockRestore();
      clearInterval.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  test('starts closing HTTP before awaiting a pending export cleanup', async () => {
    const exportsClosed = Promise.withResolvers<void>();
    const closeHttpServer = vi.fn(async () => undefined);
    const closeLibraryExports = vi.fn(() => exportsClosed.promise);
    const closing = closeBackendResources({
      closeAccountStore: vi.fn(async () => undefined),
      closeHttpServer,
      closeLibraryExports,
      closeProjectRevisionStreams: () => 0,
      closeCodex: vi.fn(async () => undefined),
      closeWorkflow: vi.fn(async () => undefined),
      stopFeedback: vi.fn(),
    });
    try {
      await vi.waitFor(() => expect(closeLibraryExports).toHaveBeenCalledOnce());
      expect(closeHttpServer).toHaveBeenCalledOnce();
    } finally {
      exportsClosed.resolve();
      await closing;
    }
  });

  test('closes every resource even when an earlier cleanup fails', async () => {
    const workflowFailure = new Error('worker stop failed');
    const stopFeedback = vi.fn();
    const closeCodex = vi.fn(async () => undefined);
    const closeWorkflow = vi.fn(async () => {
      throw workflowFailure;
    });
    const closeHttpServer = vi.fn(async () => undefined);
    const closeLibraryExports = vi.fn(async () => undefined);
    const closeAccountStore = vi.fn(async () => undefined);

    await expect(
      closeBackendResources({
        closeAccountStore,
        closeCodex,
        closeHttpServer,
        closeLibraryExports,
        closeProjectRevisionStreams: () => 0,
        closeWorkflow,
        stopFeedback,
      })
    ).rejects.toMatchObject({ errors: [workflowFailure] });

    expect(stopFeedback).toHaveBeenCalledOnce();
    expect(closeCodex).toHaveBeenCalledOnce();
    expect(closeWorkflow).toHaveBeenCalledOnce();
    expect(closeHttpServer).toHaveBeenCalledOnce();
    expect(closeLibraryExports).toHaveBeenCalledOnce();
    expect(closeAccountStore).toHaveBeenCalledOnce();
  });
});
