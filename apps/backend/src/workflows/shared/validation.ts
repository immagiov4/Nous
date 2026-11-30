import { createHash } from 'node:crypto';

import { PERSISTED_VALUE_SETS } from '@shared/account/persistedValueSets';
import type { ZodType } from 'zod';
import { isRecord } from '../../utils/validation.js';
import { repeatDecisionSchema } from '../runtime/repeatDecision.js';
import {
  assertWorkflowExecutionDefaults,
  POSTGRES_INTEGER_MAX,
  resolveWorkflowStepConfig,
} from './config.js';
import {
  canonicalJson,
  createSchemaFingerprinter,
  type SchemaFingerprinter,
} from './schemaFingerprint.js';
import type {
  ErasedWorkflowDefinition,
  RegisteredWorkflow,
  WorkflowDefinition,
  WorkflowManifest,
  WorkflowNode,
  WorkflowNodeKind,
} from './types.js';

type RuntimeEmit = Extract<WorkflowNode, { kind: 'emit' }>;
type RuntimeFanOut = Extract<WorkflowNode, { kind: 'fanOut' }>;
type RuntimeRepeat = Extract<WorkflowNode, { kind: 'repeat' }>;
type RuntimeRoute = Extract<WorkflowNode, { kind: 'routeBy' }>;
type RuntimeSequence = Extract<WorkflowNode, { kind: 'sequence' }>;
type RuntimeStep = Extract<WorkflowNode, { kind: 'step' }>;
type RuntimeWait = Extract<WorkflowNode, { kind: 'waitForSignal' }>;
type RuntimeWorkflow = Extract<WorkflowNode, { kind: 'workflow' }>;
type WorkflowCatalog = Pick<WorkflowDefinition, 'events' | 'signals'>;

export type RegisteredWorkflowHashMode =
  | 'current'
  | 'pre-compatibility-id'
  | 'pre-external-effect'
  | 'pre-compatibility-id-and-external-effect'
  | 'pre-provider-postprocessing';

const registeredWorkflowSnapshots = new WeakMap<object, RegisteredWorkflowHashMode>();

export const attestRegisteredWorkflow = <Definition extends object>(
  definition: Definition,
  hashMode: RegisteredWorkflowHashMode = 'current'
): Definition => {
  registeredWorkflowSnapshots.set(definition, hashMode);
  return definition;
};

const registeredWorkflowHashMode = (definition: object): RegisteredWorkflowHashMode | undefined =>
  registeredWorkflowSnapshots.get(definition);

const WORKFLOW_NODE_KINDS = new Set<WorkflowNodeKind>(
  PERSISTED_VALUE_SETS['workflow_node_runs.kind']
);

// Retain the matching normalizer while runs with an older version remain resumable.
export const WORKFLOW_DEFINITION_HASH_VERSION = 1;

interface NodeValidationContext {
  fingerprints: SchemaFingerprinter;
  configBases: readonly Record<string, unknown>[];
  configSchema: ZodType;
  definition: WorkflowCatalog;
  seenIds: Set<string>;
}

type WorkflowBoundary = ErasedWorkflowDefinition | RuntimeWorkflow;

const compareCodeUnits = (left: string, right: string): number => {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
};

const hasOwn = (record: object, key: string): boolean => Object.hasOwn(record, key);

const assertPositiveInteger = (value: number, path: string): void => {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${path} must be a positive integer.`);
  }
};

const assertPositivePostgresInteger = (value: number, path: string): void => {
  if (!Number.isSafeInteger(value) || value < 1 || value > POSTGRES_INTEGER_MAX) {
    throw new Error(`${path} must be a positive PostgreSQL integer.`);
  }
};

const assertCallback = (value: unknown, message: string): void => {
  if (typeof value !== 'function') throw new TypeError(message);
};

const schemaManifest = (
  schema: ZodType,
  path: string,
  fingerprints: SchemaFingerprinter
): unknown => {
  const manifest = fingerprints.shape(schema, path);
  if (schema.safeParse(undefined).success) {
    throw new Error(`Durable schema at ${path} cannot accept undefined.`);
  }
  return manifest;
};

const validateWorkflowIdentity = (
  definition: WorkflowBoundary,
  compatibilityError: string
): void => {
  if (typeof definition.compatibilityId !== 'string' || !definition.compatibilityId.trim()) {
    throw new Error(compatibilityError);
  }
};

const validateWorkflowConfiguration = (
  definition: WorkflowBoundary,
  defaultsPath: string,
  schemaPath: string,
  fingerprints: SchemaFingerprinter
): void => {
  assertWorkflowExecutionDefaults(definition.executionDefaults, defaultsPath);
  schemaManifest(definition.configSchema, schemaPath, fingerprints);
  if (!definition.configSchema.safeParse(definition.executionDefaults).success) {
    throw new Error(`Workflow ${definition.id} has invalid execution defaults.`);
  }
};

const validateWorkflowRoot = (
  definition: WorkflowBoundary,
  rootPath: string,
  fingerprints: SchemaFingerprinter
): WorkflowNode => {
  const root = assertNodeShape(definition.root, rootPath, fingerprints);
  if (!fingerprints.matches(definition.inputSchema, root.inputSchema)) {
    throw new Error(`Workflow ${definition.id} has an incompatible root input schema.`);
  }
  if (!fingerprints.matches(definition.outputSchema, root.outputSchema)) {
    throw new Error(`Workflow ${definition.id} has an incompatible root output schema.`);
  }
  return root;
};

const assertNodeShape = (
  rawNode: unknown,
  path: string,
  fingerprints: SchemaFingerprinter
): WorkflowNode => {
  if (!isRecord(rawNode)) throw new TypeError(`Invalid workflow node at ${path}.`);
  if (typeof rawNode.id !== 'string' || !rawNode.id.trim()) {
    throw new Error(`Workflow node id is required at ${path}.`);
  }
  if (
    typeof rawNode.kind !== 'string' ||
    !WORKFLOW_NODE_KINDS.has(rawNode.kind as WorkflowNodeKind)
  ) {
    throw new Error(`Unknown workflow node kind "${String(rawNode.kind)}" at ${path}.`);
  }
  schemaManifest(rawNode.inputSchema as ZodType, `${path}.input`, fingerprints);
  schemaManifest(rawNode.outputSchema as ZodType, `${path}.output`, fingerprints);
  return rawNode as unknown as WorkflowNode;
};

const validateStep = (node: RuntimeStep, context: NodeValidationContext, path: string): void => {
  assertCallback(node.run, `Step ${node.id} must define a run callback.`);
  if (
    node.externalEffect !== undefined &&
    node.externalEffect !== 'provider' &&
    node.externalEffect !== 'provider-with-postprocessing'
  ) {
    throw new Error(`Step ${node.id} has an unknown external effect.`);
  }
  if (node.commit !== undefined) {
    assertCallback(node.commit, `Step ${node.id} has an invalid commit callback.`);
  }
  if (node.undo !== undefined) {
    assertCallback(node.undo, `Step ${node.id} has an invalid undo callback.`);
  }
  if (node.maxAttempts !== undefined) {
    assertPositivePostgresInteger(node.maxAttempts, `${path}.maxAttempts`);
  }
  if (node.timeoutMs !== undefined) {
    assertPositivePostgresInteger(node.timeoutMs, `${path}.timeoutMs`);
  }
  for (const baseConfig of context.configBases) {
    try {
      resolveWorkflowStepConfig({
        baseConfig,
        configOverride: node.config,
        configSchema: context.configSchema,
        maxAttempts: node.maxAttempts,
        path: `${path}.config`,
        timeoutMs: node.timeoutMs,
      });
    } catch {
      throw new Error(`Step ${node.id} has an invalid configuration override.`);
    }
  }
};

const validateSequence = (
  node: RuntimeSequence,
  context: NodeValidationContext,
  path: string
): void => {
  const { fingerprints } = context;
  if (!Array.isArray(node.nodes) || node.nodes.length === 0) {
    throw new Error(`Sequence ${node.id} must contain at least one node.`);
  }
  const firstNode = assertNodeShape(node.nodes[0], `${path}.first`, fingerprints);
  const lastNode = assertNodeShape(node.nodes.at(-1), `${path}.last`, fingerprints);
  if (!fingerprints.matches(node.inputSchema, firstNode.inputSchema)) {
    throw new Error(`Sequence ${node.id} has an incompatible input schema.`);
  }
  if (!fingerprints.matches(node.outputSchema, lastNode.outputSchema)) {
    throw new Error(`Sequence ${node.id} has an incompatible output schema.`);
  }

  node.nodes.forEach((child, index) => {
    const childNode = assertNodeShape(child, `${path}.node.${index}`, fingerprints);
    const previousValue = node.nodes[index - 1];
    const previous = previousValue
      ? assertNodeShape(previousValue, `${path}.node.${index - 1}`, fingerprints)
      : undefined;
    if (previous && !fingerprints.matches(previous.outputSchema, childNode.inputSchema)) {
      throw new Error(
        `Sequence ${node.id} connects incompatible schemas between ${previous.id} and ${childNode.id}`
      );
    }
    visitNode(childNode, context, `${path}.${childNode.id}`);
  });
};

const validateEmit = (
  node: RuntimeEmit,
  definition: WorkflowCatalog,
  fingerprints: SchemaFingerprinter
): void => {
  if (typeof node.event !== 'string' || !hasOwn(definition.events, node.event)) {
    throw new Error(`Unknown event "${String(node.event)}" in node ${node.id}`);
  }
  assertCallback(node.payload, `Emit ${node.id} must define a payload callback.`);
  if (!fingerprints.matches(node.inputSchema, node.outputSchema)) {
    throw new Error(`Emit ${node.id} must preserve its input schema.`);
  }
};

const validateWait = (
  node: RuntimeWait,
  definition: WorkflowCatalog,
  fingerprints: SchemaFingerprinter
): void => {
  if (typeof node.signal !== 'string' || !hasOwn(definition.signals, node.signal)) {
    throw new Error(`Unknown signal "${String(node.signal)}" in node ${node.id}`);
  }
  const signal = definition.signals[node.signal];
  if (!signal || !fingerprints.matches(node.payloadSchema, signal.schema)) {
    throw new Error(`Signal wait ${node.id} has an incompatible payload schema.`);
  }
  assertCallback(node.resume, `Signal wait ${node.id} must define a resume callback.`);
  if (node.commit !== undefined)
    assertCallback(node.commit, `Signal wait ${node.id} has an invalid commit callback.`);
};

const validateFanOut = (
  node: RuntimeFanOut,
  context: NodeValidationContext,
  path: string
): void => {
  const { fingerprints } = context;
  if (node.failureMode !== 'collect' && node.failureMode !== 'fail-fast') {
    throw new Error(`Fan-out ${node.id} has an unknown failure mode.`);
  }
  assertCallback(node.inputs, `Fan-out ${node.id} must define an inputs callback.`);
  assertCallback(node.keyBy, `Fan-out ${node.id} must define a keyBy callback.`);
  assertCallback(node.fanIn, `Fan-out ${node.id} must define a fanIn callback.`);
  schemaManifest(node.itemSchema, `${path}.item`, fingerprints);
  const worker = assertNodeShape(node.worker, `${path}.worker`, fingerprints);
  if (!fingerprints.matches(node.itemSchema, worker.inputSchema)) {
    throw new Error(`Fan-out ${node.id} connects an incompatible worker input schema.`);
  }
  visitNode(worker, context, `${path}.${worker.id}`);
};

const validateRoute = (node: RuntimeRoute, context: NodeValidationContext, path: string): void => {
  const { fingerprints } = context;
  assertCallback(node.select, `Route ${node.id} must define a select callback.`);
  if (!isRecord(node.cases) || Object.keys(node.cases).length === 0) {
    throw new Error(`Route ${node.id} must declare at least one case.`);
  }
  Object.entries(node.cases).forEach(([caseName, rawChild]) => {
    const child = assertNodeShape(rawChild, `${path}.${caseName}`, fingerprints);
    if (
      !fingerprints.matches(node.inputSchema, child.inputSchema) ||
      !fingerprints.matches(node.outputSchema, child.outputSchema)
    ) {
      throw new Error(`Route ${node.id} case ${caseName} has incompatible schemas.`);
    }
    visitNode(child, context, `${path}.${caseName}.${child.id}`);
  });
};

const validateRepeat = (
  node: RuntimeRepeat,
  context: NodeValidationContext,
  path: string
): void => {
  const { fingerprints } = context;
  assertPositiveInteger(node.maxIterations, `${path}.maxIterations`);
  assertCallback(node.onExhausted, `Repeat ${node.id} must define an onExhausted callback.`);
  const body = assertNodeShape(node.body, `${path}.body`, fingerprints);
  if (!fingerprints.matches(node.inputSchema, node.outputSchema)) {
    throw new Error(`Repeat ${node.id} must preserve its state schema.`);
  }
  if (!fingerprints.matches(node.inputSchema, body.inputSchema)) {
    throw new Error(`Repeat ${node.id} has an incompatible body input schema.`);
  }
  if (!fingerprints.matches(body.outputSchema, repeatDecisionSchema(node.inputSchema))) {
    throw new Error(`Repeat ${node.id} has an incompatible body output schema.`);
  }
  visitNode(body, context, `${path}.${body.id}`);
};

function validateNestedWorkflow(
  node: RuntimeWorkflow,
  context: NodeValidationContext,
  path: string
): void {
  const { fingerprints } = context;
  validateWorkflowIdentity(node, `compatibilityId is required at ${path}.`);
  if (!fingerprints.matches(context.configSchema, node.configSchema)) {
    throw new Error(`Nested workflow ${node.id} has an incompatible configuration schema.`);
  }
  validateWorkflowConfiguration(node, `${path}.executionDefaults`, `${path}.config`, fingerprints);
  validateEventDefinitions(node, fingerprints);
  validateSignalDefinitions(node, fingerprints);

  const rootPath = `${path}.root.${String((node.root as { id?: unknown }).id)}`;
  const root = validateWorkflowRoot(node, rootPath, fingerprints);
  visitNode(
    root,
    {
      fingerprints,
      configBases: [
        ...context.configBases,
        node.executionDefaults as unknown as Record<string, unknown>,
      ],
      configSchema: node.configSchema,
      definition: node,
      seenIds: new Set(),
    },
    rootPath
  );
}

const visitNode = (rawNode: unknown, context: NodeValidationContext, path: string): void => {
  const { fingerprints } = context;
  const node = assertNodeShape(rawNode, path, fingerprints);
  if (context.seenIds.has(node.id)) throw new Error(`Duplicate workflow node id: ${node.id}`);
  context.seenIds.add(node.id);

  switch (node.kind) {
    case 'step':
      validateStep(node, context, path);
      return;
    case 'sequence':
      validateSequence(node, context, path);
      return;
    case 'emit':
      validateEmit(node, context.definition, fingerprints);
      return;
    case 'waitForSignal':
      validateWait(node, context.definition, fingerprints);
      return;
    case 'fanOut':
      validateFanOut(node, context, path);
      return;
    case 'routeBy':
      validateRoute(node, context, path);
      return;
    case 'repeat':
      validateRepeat(node, context, path);
      return;
    case 'workflow':
      validateNestedWorkflow(node, context, path);
  }
};

const nodeManifest = (
  node: WorkflowNode,
  path: string,
  fingerprints: SchemaFingerprinter
): unknown => {
  const common = {
    id: node.id,
    inputSchema: schemaManifest(node.inputSchema, `${path}.input`, fingerprints),
    kind: node.kind,
    outputSchema: schemaManifest(node.outputSchema, `${path}.output`, fingerprints),
  };
  switch (node.kind) {
    case 'step':
      return {
        ...common,
        ...(node.externalEffect === undefined ? {} : { externalEffect: node.externalEffect }),
        hasCommit: node.commit !== undefined,
        hasUndo: node.undo !== undefined,
      };
    case 'sequence':
      return {
        ...common,
        nodes: node.nodes.map(child => {
          const childNode = assertNodeShape(child, `${path}.child`, fingerprints);
          return nodeManifest(childNode, `${path}.${childNode.id}`, fingerprints);
        }),
      };
    case 'emit':
      return { ...common, event: node.event };
    case 'waitForSignal':
      return {
        ...common,
        signal: node.signal,
        ...(node.commit === undefined ? {} : { hasCommit: true }),
      };
    case 'fanOut': {
      const worker = assertNodeShape(node.worker, `${path}.worker`, fingerprints);
      return {
        ...common,
        failureMode: node.failureMode,
        itemSchema: schemaManifest(node.itemSchema, `${path}.item`, fingerprints),
        worker: nodeManifest(worker, `${path}.${worker.id}`, fingerprints),
      };
    }
    case 'routeBy':
      return {
        ...common,
        cases: Object.fromEntries(
          Object.entries(node.cases)
            .sort(([left], [right]) => compareCodeUnits(left, right))
            .map(([key, child]) => {
              const childNode = assertNodeShape(child, `${path}.${key}`, fingerprints);
              return [key, nodeManifest(childNode, `${path}.${key}.${childNode.id}`, fingerprints)];
            })
        ),
      };
    case 'repeat': {
      const body = assertNodeShape(node.body, `${path}.body`, fingerprints);
      return {
        ...common,
        body: nodeManifest(body, `${path}.${body.id}`, fingerprints),
        maxIterations: node.maxIterations,
      };
    }
    case 'workflow': {
      const root = assertNodeShape(node.root, `${path}.root`, fingerprints);
      return {
        ...common,
        compatibilityId: node.compatibilityId,
        configSchema: schemaManifest(node.configSchema, `${path}.config`, fingerprints),
        definitionHashVersion: WORKFLOW_DEFINITION_HASH_VERSION,
        events: eventManifest(node, `${path}.events`, fingerprints),
        root: nodeManifest(root, `${path}.root.${root.id}`, fingerprints),
        signals: signalManifest(node, `${path}.signals`, fingerprints),
      };
    }
  }
};

const validateEventDefinitions = (
  definition: WorkflowCatalog,
  fingerprints: SchemaFingerprinter
): void => {
  Object.entries(definition.events).forEach(([name, event]) => {
    if (event.durability !== 'durable' && event.durability !== 'transient') {
      throw new Error(`Event ${name} has an unknown durability.`);
    }
    assertPositivePostgresInteger(event.schemaVersion, `events.${name}.schemaVersion`);
    schemaManifest(event.schema, `events.${name}`, fingerprints);
  });
};

const validateSignalDefinitions = (
  definition: WorkflowCatalog,
  fingerprints: SchemaFingerprinter
): void => {
  Object.entries(definition.signals).forEach(([name, signal]) => {
    assertPositivePostgresInteger(signal.schemaVersion, `signals.${name}.schemaVersion`);
    schemaManifest(signal.schema, `signals.${name}`, fingerprints);
  });
};

const eventManifest = (
  definition: WorkflowCatalog,
  path: string,
  fingerprints: SchemaFingerprinter
): WorkflowManifest['events'] =>
  Object.fromEntries(
    Object.entries(definition.events)
      .sort(([left], [right]) => compareCodeUnits(left, right))
      .map(([name, event]) => [
        name,
        {
          durability: event.durability,
          schema: schemaManifest(event.schema, `${path}.${name}`, fingerprints),
          schemaVersion: event.schemaVersion,
        },
      ])
  );

const signalManifest = (
  definition: WorkflowCatalog,
  path: string,
  fingerprints: SchemaFingerprinter
): WorkflowManifest['signals'] =>
  Object.fromEntries(
    Object.entries(definition.signals)
      .sort(([left], [right]) => compareCodeUnits(left, right))
      .map(([name, signal]) => [
        name,
        {
          schema: schemaManifest(signal.schema, `${path}.${name}`, fingerprints),
          schemaVersion: signal.schemaVersion,
        },
      ])
  );

export const validateWorkflowDefinition = (
  definition: ErasedWorkflowDefinition
): WorkflowManifest => {
  const fingerprints = createSchemaFingerprinter();
  if (!definition.id.trim()) throw new Error('Workflow id is required.');
  validateWorkflowIdentity(definition, 'compatibilityId is required.');
  validateWorkflowConfiguration(definition, 'executionDefaults', 'workflow.config', fingerprints);
  schemaManifest(definition.inputSchema, 'workflow.input', fingerprints);
  schemaManifest(definition.outputSchema, 'workflow.output', fingerprints);

  const rootPath = `root.${String((definition.root as { id?: unknown }).id)}`;
  const root = validateWorkflowRoot(definition, rootPath, fingerprints);

  validateEventDefinitions(definition, fingerprints);
  validateSignalDefinitions(definition, fingerprints);
  visitNode(
    root,
    {
      fingerprints,
      configBases: [definition.executionDefaults as unknown as Record<string, unknown>],
      configSchema: definition.configSchema,
      definition,
      seenIds: new Set(),
    },
    rootPath
  );

  return {
    compatibilityId: definition.compatibilityId,
    configSchema: schemaManifest(definition.configSchema, 'workflow.config', fingerprints),
    definitionHashVersion: WORKFLOW_DEFINITION_HASH_VERSION,
    events: eventManifest(definition, 'events', fingerprints),
    id: definition.id,
    inputSchema: schemaManifest(definition.inputSchema, 'workflow.input', fingerprints),
    outputSchema: schemaManifest(definition.outputSchema, 'workflow.output', fingerprints),
    root: nodeManifest(root, rootPath, fingerprints),
    signals: signalManifest(definition, 'signals', fingerprints),
  };
};

export const hashWorkflowManifest = (manifest: WorkflowManifest): string =>
  createHash('sha256').update(canonicalJson(manifest)).digest('hex');

const omitManifestField = (value: unknown, field: string): unknown => {
  if (Array.isArray(value)) return value.map(child => omitManifestField(child, field));
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== field)
      .map(([key, child]) => [key, omitManifestField(child, field)])
  );
};

const mapStepExternalEffects = (
  value: unknown,
  mapEffect: (effect: unknown) => unknown
): unknown => {
  if (!isRecord(value)) return value;
  const node = { ...value };
  if (node.kind === 'step' && 'externalEffect' in node) {
    const mappedEffect = mapEffect(node.externalEffect);
    if (mappedEffect === undefined) delete node.externalEffect;
    else node.externalEffect = mappedEffect;
  }
  switch (node.kind) {
    case 'sequence':
      return {
        ...node,
        nodes: Array.isArray(node.nodes)
          ? node.nodes.map(child => mapStepExternalEffects(child, mapEffect))
          : node.nodes,
      };
    case 'fanOut':
      return { ...node, worker: mapStepExternalEffects(node.worker, mapEffect) };
    case 'routeBy':
      return {
        ...node,
        cases: isRecord(node.cases)
          ? Object.fromEntries(
              Object.entries(node.cases).map(([key, child]) => [
                key,
                mapStepExternalEffects(child, mapEffect),
              ])
            )
          : node.cases,
      };
    case 'repeat':
      return { ...node, body: mapStepExternalEffects(node.body, mapEffect) };
    case 'workflow':
      return { ...node, root: mapStepExternalEffects(node.root, mapEffect) };
    default:
      return node;
  }
};

const omitStepExternalEffects = (value: unknown): unknown =>
  mapStepExternalEffects(value, () => undefined);

const restoreProviderStepBoundary = (value: unknown): unknown =>
  mapStepExternalEffects(value, effect =>
    effect === 'provider-with-postprocessing' ? 'provider' : effect
  );

/** Reconstructs hashes written before compatibility ids became part of workflow manifests. */
const hashPreCompatibilityIdWorkflowManifest = (manifest: WorkflowManifest): string =>
  createHash('sha256')
    .update(canonicalJson(omitManifestField(manifest, 'compatibilityId')))
    .digest('hex');

/** Reconstructs hashes written before provider effects entered step manifests. */
const hashPreExternalEffectWorkflowManifest = (manifest: WorkflowManifest): string =>
  createHash('sha256')
    .update(canonicalJson({ ...manifest, root: omitStepExternalEffects(manifest.root) }))
    .digest('hex');

/** Reconstructs hashes written before compatibility ids and provider effects entered manifests. */
const hashPreCompatibilityIdAndExternalEffectWorkflowManifest = (
  manifest: WorkflowManifest
): string =>
  createHash('sha256')
    .update(
      canonicalJson(
        omitManifestField(
          { ...manifest, root: omitStepExternalEffects(manifest.root) },
          'compatibilityId'
        )
      )
    )
    .digest('hex');

/** Reconstructs hashes written before provider post-processing had its own ledger boundary. */
export const hashPreProviderPostprocessingWorkflowManifest = (manifest: WorkflowManifest): string =>
  createHash('sha256')
    .update(canonicalJson({ ...manifest, root: restoreProviderStepBoundary(manifest.root) }))
    .digest('hex');

export const hashRegisteredWorkflowManifest = (
  manifest: WorkflowManifest,
  hashMode: RegisteredWorkflowHashMode
): string => {
  switch (hashMode) {
    case 'current':
      return hashWorkflowManifest(manifest);
    case 'pre-compatibility-id':
      return hashPreCompatibilityIdWorkflowManifest(manifest);
    case 'pre-external-effect':
      return hashPreExternalEffectWorkflowManifest(manifest);
    case 'pre-compatibility-id-and-external-effect':
      return hashPreCompatibilityIdAndExternalEffectWorkflowManifest(manifest);
    case 'pre-provider-postprocessing':
      return hashPreProviderPostprocessingWorkflowManifest(manifest);
  }
};

export const assertRegisteredWorkflowIntegrity = <Input, Output, Config, Services>(
  definition: RegisteredWorkflow<Input, Output, Config, Services>
): WorkflowManifest => {
  const hashMode = registeredWorkflowHashMode(definition);
  if (
    hashMode === undefined ||
    typeof definition.definitionHash !== 'string' ||
    definition.manifest === undefined
  ) {
    throw new Error('Workflow definition must be registered before materialization.');
  }
  const currentManifest = validateWorkflowDefinition(definition);
  const currentHash = hashRegisteredWorkflowManifest(currentManifest, hashMode);
  if (currentHash !== definition.definitionHash) {
    throw new Error(`Registered workflow definition ${definition.id} changed after registration.`);
  }
  return currentManifest;
};
