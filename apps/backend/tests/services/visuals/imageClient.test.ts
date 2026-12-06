import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { runWithWorkflowAttemptMetering } from '../../../src/workflows/diagnostics/workflowAiMetering.js';
import { toWorkflowErrorDiagnostic } from '../../../src/workflows/diagnostics/workflowErrorDiagnostics.js';
import {
  type ModelExchange,
  withModelExchanges,
} from '../../../src/workflows/shared/modelExchanges.js';

const modelConfigMocks = vi.hoisted(() => ({
  getResolvedGlobalModelConfig: vi.fn(),
}));
const codexMocks = vi.hoisted(() => ({
  generateCodexAppServerImage: vi.fn(),
}));

vi.mock('../../../src/config/modelConfig.js', () => ({
  DEFAULT_IMAGE_MODEL: 'google/gemini-3.1-flash-lite-image',
  getResolvedGlobalModelConfig: modelConfigMocks.getResolvedGlobalModelConfig,
}));

vi.mock('../../../src/services/providers/codexAppServer.js', () => codexMocks);

const { imageClient } = await import('../../../src/services/visuals/imageClient.js');

const ORIGINAL_ENV = { ...process.env };

describe('ImageClient', () => {
  beforeEach(() => {
    process.env.OPENROUTER_API_KEY = 'test-openrouter-key';
    modelConfigMocks.getResolvedGlobalModelConfig.mockReset();
    modelConfigMocks.getResolvedGlobalModelConfig.mockResolvedValue({
      aiProvider: 'openrouter',
      codexArtifactModel: 'gpt-codex-artifact',
      imageModel: 'google/configured-image-model',
    });
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.unstubAllGlobals();
  });

  test('uses the image model selected by the backend configuration', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            data: [{ b64_json: 'ZmFrZS1pbWFnZQ==', media_type: 'image/png' }],
            usage: { cost: 0.02, input_tokens: 11, output_tokens: 7 },
          }),
          { status: 200 }
        )
    );
    vi.stubGlobal('fetch', fetchMock);

    const recordAiUsage = vi.fn(async () => undefined);
    const result = await runWithWorkflowAttemptMetering(
      {
        attemptNumber: 1,
        nodeInstanceId: 'root/image',
        record: recordAiUsage,
        runId: '11111111-1111-4111-8111-111111111111',
      },
      () => imageClient.generateImage({ prompt: 'Schema didattico' })
    );

    expect(result).toMatchObject({
      bytes: new TextEncoder().encode('fake-image'),
      mediaType: 'image/png',
    });
    expect(result).not.toHaveProperty('dataUrl');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://openrouter.ai/api/v1/images',
      expect.objectContaining({
        body: expect.any(String),
        method: 'POST',
      })
    );
    const requestBody = JSON.parse(
      String((fetchMock.mock.calls[0]?.[1] as RequestInit | undefined)?.body)
    ) as Record<string, unknown>;
    expect((fetchMock.mock.calls[0]?.[1] as RequestInit | undefined)?.signal).toBeInstanceOf(
      AbortSignal
    );
    expect(requestBody).toMatchObject({
      model: 'google/configured-image-model',
      prompt: 'Schema didattico',
    });
    expect(recordAiUsage).toHaveBeenCalledWith({
      attemptNumber: 1,
      id: expect.any(String),
      inputTokens: 11,
      model: 'google/configured-image-model',
      nodeInstanceId: 'root/image',
      outputTokens: 7,
      provider: 'openrouter',
      providerCost: 0.02,
      runId: '11111111-1111-4111-8111-111111111111',
    });
  });

  test('does not reload mutable global configuration for an explicitly resolved request', async () => {
    modelConfigMocks.getResolvedGlobalModelConfig.mockRejectedValue(
      new Error('configuration store unavailable')
    );
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            data: [{ b64_json: 'ZmFrZS1pbWFnZQ==', media_type: 'image/png' }],
          }),
          { status: 200 }
        )
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      imageClient.generateImage({
        model: 'google/frozen-image-model',
        prompt: 'Schema didattico',
        provider: 'openrouter',
      })
    ).resolves.toMatchObject({ mediaType: 'image/png' });

    expect(modelConfigMocks.getResolvedGlobalModelConfig).not.toHaveBeenCalled();
    const options = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(String(options.body))).toMatchObject({
      model: 'google/frozen-image-model',
    });
  });

  test('accepts only models returned by the image-specific catalog', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              data: [
                { id: 'google/image-capable', name: 'Image capable' },
                { id: '', name: 'Invalid' },
              ],
            }),
            { status: 200 }
          )
      )
    );

    await expect(
      imageClient.assertModelSupportsImage('google/image-capable')
    ).resolves.toBeUndefined();
    await expect(imageClient.assertModelSupportsImage('google/text-only')).rejects.toThrow(
      'Il modello selezionato non supporta la generazione immagini.'
    );
  });

  test.each([
    ['false', 'test-openai-key', 'OPENAI_IMAGE_DISABLED'],
    ['true', ' ', 'OPENAI_IMAGE_MISSING_KEY'],
  ])('blocks direct OpenAI before dispatch (%s, %s)', async (enabled, key, code) => {
    process.env.OPENAI_IMAGE_ENABLED = enabled;
    process.env.OPENAI_API_KEY = key;
    const fetchMock = vi.fn(async () => Response.json({}, { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);
    const exchanges: ModelExchange[] = [];
    const diagnostic = await withModelExchanges(exchanges, () =>
      imageClient.generateImage({
        provider: 'openai',
        model: 'gpt-image-2.6-flare',
        prompt: 'A diagram',
      })
    ).then(
      () => null,
      (error: unknown) => toWorkflowErrorDiagnostic(error)
    );
    expect(diagnostic).toMatchObject({ code, type: 'OpenAIImageConfigurationError' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(exchanges).toMatchObject([{ status: 'failed', error: 'OpenAIImageConfigurationError' }]);
  });

  test.each([
    undefined,
    0.02,
  ])('meters a direct OpenAI response with reported cost %s', async cost => {
    process.env.OPENAI_IMAGE_ENABLED = 'true';
    process.env.OPENAI_API_KEY = 'test-openai-key';
    const fetchMock = vi.fn(async (_url: string, _options: RequestInit) =>
      Response.json(
        {
          data: [{ b64_json: 'ZmFrZS1pbWFnZQ==' }],
          usage: {
            input_tokens: 11,
            output_tokens: 7,
            input_tokens_details: { text_tokens: 8, image_tokens: 3 },
            cost,
          },
        },
        { headers: { 'x-request-id': 'req_image' } }
      )
    );
    vi.stubGlobal('fetch', fetchMock);
    const record = vi.fn(async (_usage: unknown) => undefined);
    const caller = new AbortController();
    const exchanges: ModelExchange[] = [];
    const result = await runWithWorkflowAttemptMetering(
      { attemptNumber: 1, nodeInstanceId: 'root/image', record, runId: 'run-image' },
      () =>
        withModelExchanges(exchanges, () =>
          imageClient.generateImage({
            provider: 'openai',
            model: 'gpt-image-2.6-sunburst',
            prompt: 'A diagram',
            openAIOptions: { size: '1536x1024', quality: 'high' },
            signal: caller.signal,
          })
        )
    );
    expect(result).toMatchObject({
      bytes: new TextEncoder().encode('fake-image'),
      mediaType: 'image/png',
      generationId: 'req_image',
    });
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.openai.com/v1/images/generations');
    expect(new Headers(options.headers).get('authorization')).toBe('Bearer test-openai-key');
    expect(JSON.parse(String(options.body))).toMatchObject({
      model: 'gpt-image-2.6-sunburst',
      prompt: 'A diagram',
      output_format: 'png',
    });
    caller.abort();
    expect(options.signal?.aborted).toBe(true);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'openai',
        model: 'gpt-image-2.6-sunburst',
        inputTokens: 11,
        outputTokens: 7,
        inputTextTokens: 8,
        inputImageTokens: 3,
        outputImageTokens: 7,
      })
    );
    if (cost === undefined)
      expect(record.mock.calls[0][0]).toMatchObject({
        estimatedCostUsd: 0.000274,
        costSource: 'estimated',
      });
    else expect(record.mock.calls[0][0]).toHaveProperty('providerCost', cost);
    expect(exchanges).toHaveLength(1);
    expect(exchanges[0]).toMatchObject({
      provider: 'openai',
      model: 'gpt-image-2.6-sunburst',
      request: { prompt: 'A diagram', size: '1536x1024', quality: 'high' },
      workflow: { runId: 'run-image', nodeInstanceId: 'root/image', attemptNumber: 1 },
      status: 'completed',
      usage: {
        inputTokens: 11,
        outputTokens: 7,
        ...(cost === undefined
          ? { estimatedCostUsd: 0.000274, costSource: 'estimated' }
          : { providerCost: cost }),
      },
    });
    expect(JSON.stringify(exchanges)).not.toMatch(/b64_json|ZmFrZS1pbWFnZQ==|test-openai-key/);
  });

  test('does not send a direct OpenAI request without workflow metering', async () => {
    process.env.OPENAI_IMAGE_ENABLED = 'true';
    process.env.OPENAI_API_KEY = 'test-openai-key';
    const fetchMock = vi.fn(async () => Response.json({}, { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      imageClient.generateImage({ provider: 'openai', model: 'gpt-image-2', prompt: 'A diagram' })
    ).rejects.toMatchObject({ code: 'OPENAI_IMAGE_REQUIRES_WORKFLOW' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test.each([
    'openai',
    'openrouter',
  ] as const)('records %s usage when a successful response contains an invalid raster', async provider => {
    process.env.OPENAI_IMAGE_ENABLED = 'true';
    process.env.OPENAI_API_KEY = 'test-openai-key';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          data: [{ b64_json: '???', media_type: 'image/png' }],
          usage: { cost: 0.02, input_tokens: 11, output_tokens: 7 },
        })
      )
    );
    const record = vi.fn(async () => undefined);

    await expect(
      runWithWorkflowAttemptMetering(
        { attemptNumber: 1, nodeInstanceId: 'root/image', record, runId: 'run-image' },
        () => imageClient.generateImage({ provider, model: 'gpt-image-2', prompt: 'A diagram' })
      )
    ).rejects.toThrow('Il servizio immagini non ha restituito un risultato valido.');
    expect(record).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ provider, inputTokens: 11, outputTokens: 7, providerCost: 0.02 })
    );
  });

  test('uses the authenticated Codex image capability without an API fetch', async () => {
    modelConfigMocks.getResolvedGlobalModelConfig.mockResolvedValue({
      aiProvider: 'codex',
      codexArtifactModel: 'gpt-codex-artifact',
      imageModel: 'google/configured-image-model',
    });
    codexMocks.generateCodexAppServerImage.mockResolvedValueOnce('ZmFrZS1pbWFnZQ==');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();

    const result = await imageClient.generateImage({
      prompt: 'Personaggio da più prospettive',
      signal: controller.signal,
    });

    expect(result).toEqual({
      bytes: new TextEncoder().encode('fake-image'),
      mediaType: 'image/png',
    });
    expect(codexMocks.generateCodexAppServerImage).toHaveBeenCalledWith({
      model: 'gpt-codex-artifact',
      prompt: 'Personaggio da più prospettive',
      signal: controller.signal,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
