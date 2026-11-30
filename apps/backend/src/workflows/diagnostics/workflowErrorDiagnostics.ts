import { APICallError } from 'ai';
import * as z from 'zod';
import {
  type GlobalModelConfig,
  isAiProvider,
  isTextModelSlot,
  resolveAiProviderForSlot,
  resolveCodexServiceTierForSlot,
  resolveTextModelConfig,
  type TextModelSlot,
} from '../../config/modelConfig.js';
import {
  type LessonReviewDiagnostic,
  LessonReviewDiagnosticSchema,
} from '../../services/lesson-generation/lessonGenerationCorrection.js';
import {
  sanitizeDiagnosticPayload,
  sanitizeDiagnosticText,
} from '../../utils/sanitizeDiagnosticText.js';
import { isRecord } from '../../utils/validation.js';
import type { JsonValue } from '../shared/types.js';
import { ModelCallDiagnosticSchema, modelCallErrorDiagnostic } from './modelCallDiagnostics.js';

const MAX_ERROR_CAUSE_DEPTH = 3;
const MAX_TECHNICAL_IDENTIFIER_LENGTH = 128;
const MAX_ORIGINAL_ERROR_MESSAGE_LENGTH = 8_192;
const MAX_PROVIDER_RESPONSE_LENGTH = 65_536;
const DIAGNOSTIC_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/u;
const TECHNICAL_IDENTIFIER_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]*$/u;
const MODEL_IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u;

export type WorkflowErrorDiagnostic = Readonly<Record<string, JsonValue>>;
export type WorkflowModelDiagnostic = Readonly<Record<string, JsonValue>>;
const TechnicalDiagnosticFieldsSchema = z.object({
  code: z.union([z.number(), z.string()]).optional(),
  parameter: z.string().optional(),
  providerCode: z.union([z.number(), z.string()]).optional(),
  providerErrorType: z.string().optional(),
  status: z.number().optional(),
  type: z.string(),
});

// Mirror the projection's bounded cause depth without lazy schemas in durable definitions.
let technicalDiagnosticSchema = TechnicalDiagnosticFieldsSchema;
for (let depth = 1; depth < MAX_ERROR_CAUSE_DEPTH; depth += 1) {
  technicalDiagnosticSchema = TechnicalDiagnosticFieldsSchema.extend({
    cause: technicalDiagnosticSchema.optional(),
  });
}
export const WorkflowTechnicalDiagnosticSchema: z.ZodType<WorkflowErrorDiagnostic> =
  technicalDiagnosticSchema;
// Historical definitions retain the legacy schema; current checkpoints keep observations.
const ObservedTechnicalFieldsSchema = TechnicalDiagnosticFieldsSchema.extend({
  errorStage: z.string().optional(),
  modelCall: ModelCallDiagnosticSchema.optional(),
});
let observedTechnicalSchema = ObservedTechnicalFieldsSchema;
for (let depth = 1; depth < MAX_ERROR_CAUSE_DEPTH; depth += 1) {
  observedTechnicalSchema = ObservedTechnicalFieldsSchema.extend({
    cause: observedTechnicalSchema.optional(),
  });
}
export const WorkflowObservedTechnicalDiagnosticSchema: z.ZodType<WorkflowErrorDiagnostic> =
  observedTechnicalSchema;

type DiagnosticCode = number | string;

const readTechnicalIdentifier = (value: unknown): string | undefined =>
  typeof value === 'string' &&
  value.length <= MAX_TECHNICAL_IDENTIFIER_LENGTH &&
  TECHNICAL_IDENTIFIER_PATTERN.test(value)
    ? value
    : undefined;

const readDiagnosticCode = (value: unknown): DiagnosticCode | undefined => {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  }
  return typeof value === 'string' &&
    value.length <= MAX_TECHNICAL_IDENTIFIER_LENGTH &&
    DIAGNOSTIC_CODE_PATTERN.test(value)
    ? value
    : undefined;
};

const readModelIdentifier = (value: unknown): string | undefined =>
  typeof value === 'string' &&
  value.length <= MAX_TECHNICAL_IDENTIFIER_LENGTH &&
  MODEL_IDENTIFIER_PATTERN.test(value)
    ? value
    : undefined;

const readDiagnosticMessage = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  return sanitizeDiagnosticText(value, MAX_TECHNICAL_IDENTIFIER_LENGTH) || undefined;
};

interface ProviderDiagnosticFields {
  readonly code?: DiagnosticCode;
  readonly parameter?: string;
  readonly providerCode?: DiagnosticCode;
  readonly providerErrorType?: string;
  readonly providerResponse?: string;
}

const readThrownProviderFields = (value: unknown): ProviderDiagnosticFields => {
  if (!APICallError.isInstance(value) || !isRecord(value.data)) return {};
  const providerError = isRecord(value.data.error) ? value.data.error : value.data;
  const metadata = isRecord(providerError.metadata) ? providerError.metadata : {};
  const code = readDiagnosticCode(providerError.code);
  const parameter = readTechnicalIdentifier(providerError.param);
  const providerCode = readDiagnosticCode(metadata.provider_error_code ?? metadata.provider_code);
  const providerErrorType = readTechnicalIdentifier(
    metadata.error_type ?? providerError.error_type ?? providerError.type
  );
  const providerResponse =
    typeof value.responseBody === 'string'
      ? sanitizeDiagnosticPayload(value.responseBody, MAX_PROVIDER_RESPONSE_LENGTH) || undefined
      : undefined;
  return {
    ...(code === undefined ? {} : { code }),
    ...(parameter ? { parameter } : {}),
    ...(providerCode === undefined ? {} : { providerCode }),
    ...(providerErrorType ? { providerErrorType } : {}),
    ...(providerResponse ? { providerResponse } : {}),
  };
};

const readPersistedProviderFields = (value: Record<string, unknown>): ProviderDiagnosticFields => {
  const parameter = readTechnicalIdentifier(value.parameter);
  const providerCode = readDiagnosticCode(value.providerCode);
  const providerErrorType = readTechnicalIdentifier(value.providerErrorType);
  const providerResponse =
    typeof value.providerResponse === 'string'
      ? sanitizeDiagnosticPayload(value.providerResponse, MAX_PROVIDER_RESPONSE_LENGTH) || undefined
      : undefined;
  return {
    ...(parameter ? { parameter } : {}),
    ...(providerCode === undefined ? {} : { providerCode }),
    ...(providerErrorType ? { providerErrorType } : {}),
    ...(providerResponse ? { providerResponse } : {}),
  };
};

const providerDiagnosticMessage = (fields: ProviderDiagnosticFields): string | undefined => {
  const reason = fields.providerErrorType ?? fields.providerCode ?? fields.code;
  return reason === undefined ? undefined : `Provider error: ${reason}.`;
};

const readStatus = (record: Record<string, unknown>): number | undefined => {
  const status = record.status ?? record.statusCode;
  return typeof status === 'number' && Number.isSafeInteger(status) && status >= 0
    ? status
    : undefined;
};

const errorType = (error: Record<string, unknown>): string => {
  const declared = readTechnicalIdentifier(error.name);
  if (declared) return declared;
  return error instanceof Error ? 'Error' : 'UnknownError';
};

const safeProviderDiagnosticMessage = (
  type: string,
  code: DiagnosticCode | undefined,
  providerFields: ProviderDiagnosticFields
): string | undefined =>
  providerDiagnosticMessage(
    type === 'AI_APICallError' && code !== undefined ? { ...providerFields, code } : providerFields
  );

const readProjectedMessage = (input: {
  depth: number;
  persisted: boolean;
  providerMessage: string | undefined;
  storedMessage: unknown;
  trustedMessage: string | undefined;
}): string | undefined => {
  if (input.depth !== 1) return input.providerMessage;
  if (input.persisted) return readDiagnosticMessage(input.storedMessage);
  return readDiagnosticMessage(input.trustedMessage) ?? input.providerMessage;
};

const createDiagnosticProjection = (input: {
  cause: WorkflowErrorDiagnostic | undefined;
  code: DiagnosticCode | undefined;
  message: string | undefined;
  originalMessage: string | undefined;
  providerFields: ProviderDiagnosticFields;
  status: number | undefined;
  type: string;
  validation?: LessonReviewDiagnostic;
  errorStage?: string;
  modelCall?: z.infer<typeof ModelCallDiagnosticSchema>;
}): WorkflowErrorDiagnostic => ({
  ...(input.cause ? { cause: input.cause } : {}),
  ...(input.code === undefined ? {} : { code: input.code }),
  ...(input.message ? { message: input.message } : {}),
  ...(input.originalMessage ? { originalMessage: input.originalMessage } : {}),
  ...(input.providerFields.parameter ? { parameter: input.providerFields.parameter } : {}),
  ...(input.providerFields.providerCode === undefined
    ? {}
    : { providerCode: input.providerFields.providerCode }),
  ...(input.providerFields.providerErrorType
    ? { providerErrorType: input.providerFields.providerErrorType }
    : {}),
  ...(input.providerFields.providerResponse
    ? { providerResponse: input.providerFields.providerResponse }
    : {}),
  ...(input.status === undefined ? {} : { status: input.status }),
  type: input.type,
  ...(input.errorStage ? { errorStage: input.errorStage } : {}),
  ...(input.modelCall ? { modelCall: input.modelCall } : {}),
  ...(input.validation ? { validation: input.validation } : {}),
});

const readErrorStage = (value: Record<string, unknown>, persisted: boolean) =>
  readModelIdentifier(persisted ? value.errorStage : value.stage);

const createDiagnostic = (
  value: unknown,
  depth: number,
  persisted: boolean,
  trustedMessage?: string
): WorkflowErrorDiagnostic | undefined => {
  if (!isRecord(value)) {
    if (persisted) return undefined;
    return {
      ...(typeof value === 'string'
        ? { originalMessage: sanitizeDiagnosticText(value, MAX_ORIGINAL_ERROR_MESSAGE_LENGTH) }
        : {}),
      type: 'UnknownError',
    };
  }
  const type = readTechnicalIdentifier(persisted ? value.type : errorType(value));
  if (!type) return undefined;
  const providerFields = persisted
    ? readPersistedProviderFields(value)
    : readThrownProviderFields(value);
  const code = readDiagnosticCode(value.code) ?? providerFields.code;
  const providerMessage = safeProviderDiagnosticMessage(type, code, providerFields);
  const message = readProjectedMessage({
    depth,
    persisted,
    providerMessage,
    storedMessage: value.message,
    trustedMessage,
  });
  let originalMessage: unknown;
  if (persisted) {
    originalMessage = value.originalMessage;
  } else {
    originalMessage = value.message;
  }
  const status = readStatus(value);
  const cause =
    depth < MAX_ERROR_CAUSE_DEPTH && value.cause !== undefined
      ? createDiagnostic(value.cause, depth + 1, persisted)
      : undefined;
  const validation = LessonReviewDiagnosticSchema.safeParse(value.validation);
  const modelCall = ModelCallDiagnosticSchema.safeParse(
    value.modelCall ?? modelCallErrorDiagnostic(value)
  );
  return createDiagnosticProjection({
    ...(modelCall.success ? { modelCall: modelCall.data } : {}),
    errorStage: readErrorStage(value, persisted),
    ...(validation.success ? { validation: validation.data } : {}),
    cause,
    code,
    message,
    originalMessage:
      typeof originalMessage === 'string'
        ? sanitizeDiagnosticText(originalMessage, MAX_ORIGINAL_ERROR_MESSAGE_LENGTH) || undefined
        : undefined,
    providerFields,
    status,
    type,
  });
};

/** Projects a thrown value onto a bounded allowlist suitable for durable private diagnostics. */
export const toWorkflowErrorDiagnostic = (
  error: unknown,
  options: { trustedMessage?: string; includeContent?: boolean } = {}
): WorkflowErrorDiagnostic => {
  const diagnostic = createDiagnostic(error, 1, false, options.trustedMessage) ?? {
    type: 'UnknownError',
  };
  if (options.includeContent !== false) return diagnostic;
  // Keep the exported durable workflow schema stable; review metadata is runtime-only.
  return {
    ...observedTechnicalSchema.parse(diagnostic),
    ...(diagnostic.validation ? { validation: diagnostic.validation } : {}),
  };
};

/** Revalidates stored diagnostics before they cross into structured operational logs. */
export const readWorkflowErrorDiagnostic = (value: unknown): WorkflowErrorDiagnostic | undefined =>
  createDiagnostic(value, 1, true);

/** Resolves the exact provider/model choice without retaining the surrounding secret-bearing config. */
export const createWorkflowModelDiagnostic = (
  config: GlobalModelConfig,
  slot: TextModelSlot
): WorkflowModelDiagnostic => {
  const provider = resolveAiProviderForSlot(config, slot);
  const serviceTier =
    provider === 'codex' ? resolveCodexServiceTierForSlot(config, slot) : undefined;
  return {
    model: resolveTextModelConfig(config, slot).model,
    provider,
    ...(serviceTier ? { serviceTier } : {}),
    slot,
  };
};

/** Revalidates the persisted model projection before exposing it to operational logs. */
export const readWorkflowModelDiagnostic = (
  value: unknown
): WorkflowModelDiagnostic | undefined => {
  if (!isRecord(value)) return undefined;
  const model = readModelIdentifier(value.model);
  const provider = value.provider;
  const slot = value.slot;
  if (!model || !isAiProvider(provider) || !isTextModelSlot(slot)) {
    return undefined;
  }
  if (value.serviceTier !== undefined && value.serviceTier !== 'fast') return undefined;
  return {
    model,
    provider,
    ...(value.serviceTier === 'fast' ? { serviceTier: value.serviceTier } : {}),
    slot,
  };
};
