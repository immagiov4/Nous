import { type ModelProfile, OPENAI_IMAGE_MODELS } from '@shared/account/modelProfiles';
import { getResolvedGlobalModelConfig } from '../../config/modelConfig.js';
import { isRecord } from '../../utils/validation.js';
import {
  currentWorkflowAttempt,
  recordWorkflowAiUsage,
  type WorkflowAiUsage,
} from '../../workflows/diagnostics/workflowAiMetering.js';
import { startModelExchange } from '../../workflows/shared/modelExchanges.js';
import { generateCodexAppServerImage } from '../providers/codexAppServer.js';
import {
  getOpenRouterJsonHeaders,
  OPENROUTER_API_BASE_URL,
  readOpenRouterErrorDetails,
} from '../providers/openRouterApi.js';

export { DEFAULT_IMAGE_MODEL } from '../../config/modelConfig.js';

type GeneratedImageMediaType = 'image/jpeg' | 'image/png' | 'image/webp';

interface GenerateImageRequest {
  model?: string;
  prompt: string;
  openAIOptions?: { quality: 'high'; size: '1536x1024' };
  provider?: ModelProfile['image']['provider'];
  signal?: AbortSignal;
}

export interface GeneratedImageResult {
  bytes: Uint8Array;
  generationId?: string;
  mediaType: GeneratedImageMediaType;
  usage?: Record<string, unknown>;
  meteredUsage?: WorkflowAiUsage;
}

export const toGeneratedImageDataUrl = (
  image: Pick<GeneratedImageResult, 'bytes' | 'mediaType'>
): string => `data:${image.mediaType};base64,${Buffer.from(image.bytes).toString('base64')}`;

interface ImageGenerationModel {
  id: string;
  name: string;
}

const ALLOWED_IMAGE_MEDIA_TYPES = new Set<GeneratedImageMediaType>([
  'image/jpeg',
  'image/png',
  'image/webp',
]);
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
export const MAX_GENERATED_IMAGE_BYTES = 12 * 1024 * 1024;
const IMAGE_GENERATION_TIMEOUT_MS = 90_000;
const isValidImageBase64 = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length % 4 === 0 &&
  BASE64_PATTERN.test(value) &&
  Buffer.byteLength(value, 'base64') <= MAX_GENERATED_IMAGE_BYTES;

const normalizeImageMediaType = (value: unknown): GeneratedImageMediaType | null =>
  typeof value === 'string' && ALLOWED_IMAGE_MEDIA_TYPES.has(value as GeneratedImageMediaType)
    ? (value as GeneratedImageMediaType)
    : null;

const usageNumber = (usage: Record<string, unknown> | undefined, ...names: string[]) => {
  const value = names.map(name => usage?.[name]).find(candidate => candidate !== undefined);
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
};

function openAIImageTokenUsage(
  model: string,
  usage: Record<string, unknown> | undefined,
  outputImageTokens: number | undefined
) {
  const details = isRecord(usage?.input_tokens_details) ? usage.input_tokens_details : undefined;
  const inputTextTokens = usageNumber(details, 'text_tokens');
  const inputImageTokens = usageNumber(details, 'image_tokens');
  const providerCost = usageNumber(usage, 'cost');
  const canEstimate =
    OPENAI_IMAGE_MODELS.some(imageModel => imageModel === model) &&
    inputTextTokens !== undefined &&
    inputImageTokens !== undefined &&
    outputImageTokens !== undefined;
  // OpenAI standard direct Images rates in USD per million tokens.
  const estimatedCostUsd =
    providerCost === undefined && canEstimate
      ? (5 * inputTextTokens + 8 * inputImageTokens + 30 * outputImageTokens) / 1_000_000
      : undefined;
  return {
    ...(inputTextTokens === undefined ? {} : { inputTextTokens }),
    ...(inputImageTokens === undefined ? {} : { inputImageTokens }),
    ...(outputImageTokens === undefined ? {} : { outputImageTokens }),
    ...(estimatedCostUsd === undefined
      ? {}
      : { estimatedCostUsd, costSource: 'estimated' as const }),
  };
}

const normalizeImageUsage = (
  provider: 'openrouter' | 'openai',
  model: string,
  usage: Record<string, unknown> | undefined
): WorkflowAiUsage => {
  const inputTokens = usageNumber(usage, 'input_tokens', 'prompt_tokens');
  const outputTokens = usageNumber(usage, 'output_tokens', 'completion_tokens');
  const providerCost = usageNumber(usage, 'cost');
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    model,
    ...(outputTokens === undefined ? {} : { outputTokens }),
    provider,
    ...(providerCost === undefined ? {} : { providerCost }),
    ...(provider === 'openai' ? openAIImageTokenUsage(model, usage, outputTokens) : {}),
  };
};

export const OPENAI_IMAGE_REQUIRES_WORKFLOW = 'OPENAI_IMAGE_REQUIRES_WORKFLOW';
type OpenAIImageConfigurationCode =
  | 'OPENAI_IMAGE_DISABLED'
  | 'OPENAI_IMAGE_MISSING_KEY'
  | typeof OPENAI_IMAGE_REQUIRES_WORKFLOW;

class OpenAIImageConfigurationError extends Error {
  constructor(readonly code: OpenAIImageConfigurationCode) {
    super('Il servizio immagini OpenAI non è disponibile.');
    this.name = 'OpenAIImageConfigurationError';
  }
}

export class ImageProviderHttpError extends Error {
  readonly responseHeaders: Record<string, string>;

  constructor(
    readonly status: number,
    headers?: Headers
  ) {
    super('Il servizio immagini non ha completato la richiesta. Riprova tra poco.');
    this.name = 'ImageProviderHttpError';
    this.responseHeaders = {};
    for (const name of ['retry-after', 'retry-after-ms']) {
      const value = headers?.get(name);
      if (value) this.responseHeaders[name] = value;
    }
  }

  get definitelyRejected(): boolean {
    // A timeout or closed connection can occur after the provider starts generating.
    return this.status >= 400 && this.status < 500 && this.status !== 408 && this.status !== 499;
  }
}

export const openAIImageAvailability = (): 'enabled' | 'disabled' | 'missing-key' => {
  if (process.env.OPENAI_IMAGE_ENABLED !== 'true') return 'disabled';
  return process.env.OPENAI_API_KEY?.trim() ? 'enabled' : 'missing-key';
};

const getOpenAIImageApiKey = (): string => {
  const availability = openAIImageAvailability();
  if (availability === 'disabled') throw new OpenAIImageConfigurationError('OPENAI_IMAGE_DISABLED');
  const key = process.env.OPENAI_API_KEY?.trim();
  if (!key) throw new OpenAIImageConfigurationError('OPENAI_IMAGE_MISSING_KEY');
  return key;
};

const requestOpenAIImage = (model: string, request: GenerateImageRequest) => {
  const { prompt, signal, openAIOptions } = request;
  const timeout = AbortSignal.timeout(IMAGE_GENERATION_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  requestSignal.throwIfAborted();
  const key = getOpenAIImageApiKey();
  if (!currentWorkflowAttempt()) {
    throw new OpenAIImageConfigurationError(OPENAI_IMAGE_REQUIRES_WORKFLOW);
  }
  return fetch('https://api.openai.com/v1/images/generations', {
    method: 'POST',
    signal: requestSignal,
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ model, prompt, output_format: 'png', ...openAIOptions }),
  });
};

const requestOpenRouterImage = (model: string, prompt: string, signal?: AbortSignal) =>
  fetch(`${OPENROUTER_API_BASE_URL}/images`, {
    method: 'POST',
    signal: signal ?? AbortSignal.timeout(IMAGE_GENERATION_TIMEOUT_MS),
    headers: getOpenRouterJsonHeaders(),
    body: JSON.stringify({ aspect_ratio: '16:9', model, n: 1, prompt, resolution: '1K' }),
  });

class ImageClient {
  async listModels(): Promise<ImageGenerationModel[]> {
    const response = await fetch(`${OPENROUTER_API_BASE_URL}/images/models`, {
      headers: getOpenRouterJsonHeaders(),
    });
    if (!response.ok) {
      throw new Error('Impossibile verificare i modelli immagini disponibili.');
    }

    const payload: unknown = await response.json().catch(() => null);
    if (!isRecord(payload) || !Array.isArray(payload.data)) {
      throw new Error('Il catalogo dei modelli immagini non è valido.');
    }

    return payload.data.flatMap(model => {
      if (!isRecord(model) || typeof model.id !== 'string' || !model.id.trim()) {
        return [];
      }

      return [
        { id: model.id.trim(), name: typeof model.name === 'string' ? model.name : model.id },
      ];
    });
  }

  async assertModelSupportsImage(modelId: string): Promise<void> {
    const models = await this.listModels();
    if (!models.some(model => model.id === modelId)) {
      throw new Error('Il modello selezionato non supporta la generazione immagini.');
    }
  }

  async generateImage(request: GenerateImageRequest): Promise<GeneratedImageResult> {
    const modelConfig =
      request.provider && (request.model || request.provider === 'openai')
        ? undefined
        : await getResolvedGlobalModelConfig();
    const requestedProvider = request.provider ?? modelConfig?.aiProvider;
    if (!requestedProvider) {
      throw new Error('Il provider immagini non è configurato.');
    }
    if (requestedProvider === 'codex') {
      const model = request.model || modelConfig?.codexArtifactModel;
      if (!model) throw new Error('Il modello immagini non è configurato.');
      const result = await generateCodexAppServerImage({
        model,
        prompt: request.prompt,
        signal: request.signal ?? AbortSignal.timeout(IMAGE_GENERATION_TIMEOUT_MS),
      });
      const imageBase64 = result.startsWith('data:image/png;base64,')
        ? result.slice('data:image/png;base64,'.length)
        : result;
      if (!isValidImageBase64(imageBase64)) {
        throw new Error('Codex non ha restituito un risultato immagine valido.');
      }
      return {
        bytes: new Uint8Array(Buffer.from(imageBase64, 'base64')),
        mediaType: 'image/png',
      };
    }

    const model = request.model || modelConfig?.imageModel;
    if (!model) {
      throw new Error('Il modello immagini non è configurato.');
    }
    if (requestedProvider === 'openrouter') {
      return this.generateHttpImage(model, request, requestedProvider);
    }

    const capture = startModelExchange(() => ({
      provider: 'openai',
      model,
      serviceTier: 'default',
      workflow: currentWorkflowAttempt(),
      request: {
        prompt: request.prompt,
        quality: request.openAIOptions?.quality,
        size: request.openAIOptions?.size,
      },
    }));
    try {
      const result = await this.generateHttpImage(model, request, requestedProvider);
      if (capture) {
        capture.exchange.usage = result.meteredUsage;
        capture.finish('completed');
      }
      return result;
    } catch (error) {
      capture?.finish('failed', error);
      throw error;
    }
  }

  private async generateHttpImage(
    model: string,
    request: GenerateImageRequest,
    requestedProvider: 'openai' | 'openrouter'
  ): Promise<GeneratedImageResult> {
    const directOpenAI = requestedProvider === 'openai';
    const response = await (directOpenAI
      ? requestOpenAIImage(model, request)
      : requestOpenRouterImage(model, request.prompt, request.signal));
    const generationId = response.headers.get(directOpenAI ? 'x-request-id' : 'x-generation-id');

    if (!response.ok) {
      console.warn('[Nous] Image request failed', {
        status: response.status,
        model,
        provider: requestedProvider,
        ...(directOpenAI
          ? { generationId }
          : { details: await readOpenRouterErrorDetails(response) }),
      });
      throw new ImageProviderHttpError(response.status, response.headers);
    }

    const payload: unknown = await response.json().catch((error: unknown) => {
      if (directOpenAI) {
        request.signal?.throwIfAborted();
        if (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)) {
          throw error;
        }
      }
      return null;
    });
    const payloadRecord = isRecord(payload) ? payload : null;
    const firstImage =
      payloadRecord && Array.isArray(payloadRecord.data) && isRecord(payloadRecord.data[0])
        ? payloadRecord.data[0]
        : null;
    const mediaType = directOpenAI ? 'image/png' : normalizeImageMediaType(firstImage?.media_type);
    const imageBase64 = firstImage?.b64_json;

    if (!mediaType || !isValidImageBase64(imageBase64)) {
      throw new Error('Il servizio immagini non ha restituito un risultato valido.');
    }

    const usage = isRecord(payloadRecord?.usage) ? payloadRecord.usage : undefined;
    const meteredUsage = normalizeImageUsage(requestedProvider, model, usage);
    await recordWorkflowAiUsage(meteredUsage);

    return {
      bytes: new Uint8Array(Buffer.from(imageBase64, 'base64')),
      generationId: generationId || undefined,
      mediaType,
      usage,
      meteredUsage,
    };
  }
}

export const imageClient = new ImageClient();
