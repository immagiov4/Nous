import { createHash, randomUUID } from 'node:crypto';
import { EMPTY_ACCOUNT_PREFERENCES } from '@shared/accountPreferences';
import { PERSISTED_VALUE_SETS, type PersistedValue } from '@shared/persistedValueSets';
import type { JSONValue } from 'postgres';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { PostgresAccountStore } from '../../src/account/accountStore.js';
import {
  type GlobalModelConfigPatch,
  patchAndPersistGlobalModelConfig,
  resetModelConfigForTesting,
} from '../../src/config/modelConfig.js';
import { PostgresLibraryExportRunStore } from '../../src/projects/libraryExportRunStore.js';
import { PostgresProjectAssetStore } from '../../src/projects/postgresProjectAssetStore.js';
import { PostgresProjectStore } from '../../src/projects/postgresProjectStore.js';
import { publishImportedProjectAssets } from '../../src/projects/projectAssetImport.js';
import * as sourceArchive from '../../src/projects/sourceArchive.js';
import type { ProjectSnapshot } from '../../src/projects/types.js';
import {
  type AppFeedbackCategory,
  type FeedbackScreenshot,
  type FeedbackStatus,
  type GithubIssueState,
  PostgresFeedbackStore,
} from '../../src/services/feedbackStore.js';
import { WORKFLOW_AI_CALL_ATTRIBUTION_ROLES } from '../../src/workflows/modelExchanges.js';
import {
  insertMaterializedNode,
  insertOutboxEvents,
} from '../../src/workflows/postgresWorkflowPersistence.js';
import {
  claimNextStep,
  createPostgresWorkflowIntegrationContext,
  createStore,
  registeredStepWorkflow,
  setupPostgresWorkflowIntegrationContext,
  stepMaterialization,
  teardownPostgresWorkflowIntegrationContext,
} from '../workflows/postgresWorkflowStore.integration.fixture.js';

const isCi = process.env.GITHUB_ACTIONS === 'true';
const isIsolatedProof = !isCi && Boolean(process.env.NOUS_PROOF_SUPABASE_WORKDIR);
const databaseEndpoint = isIsolatedProof
  ? process.env.DATABASE_URL
  : process.env.WORKFLOW_INTEGRATION_DATABASE_URL;
const context = createPostgresWorkflowIntegrationContext(databaseEndpoint);
const issueUrlPrefix = `https://example.invalid/persisted-values/${context.userId}/`;
const pendingModelConfigWrites = new Set<ReturnType<typeof patchAndPersistGlobalModelConfig>>();
let modelConfigWriteStarted = false;
let nextIssueNumber = 1;

function database() {
  if (!context.sql) throw new Error('Persisted values require a migrated test database.');
  return context.sql;
}

async function createRun() {
  const { projectId, userId } = context;
  const store = createStore(database());
  const definition = registeredStepWorkflow(`persisted-values-${randomUUID()}`, 'generate');
  const input = { content: 'test' };
  const run = await store.createRun({
    config: definition.executionDefaults,
    definitionHash: definition.definitionHash,
    definitionHashVersion: definition.definitionHashVersion,
    id: randomUUID(),
    input,
    materialization: stepMaterialization(input, 'generate'),
    projectId,
    requestKey: randomUUID(),
    userId,
    workflowId: definition.id,
  });
  return { definition, runId: run.run.id, store };
}

async function writeAiRole(role: (typeof WORKFLOW_AI_CALL_ATTRIBUTION_ROLES)[number]) {
  const { definition, store } = await createRun();
  const claim = await claimNextStep(store, definition, 'persisted-values-worker');
  if (!claim) throw new Error('Expected a step attempt for the attribution write.');
  const id = randomUUID();
  await store.recordAiUsage({
    attemptNumber: claim.attemptNumber,
    attribution: { decisionId: randomUUID(), role },
    id,
    model: 'contract-test-model',
    nodeInstanceId: claim.nodeInstanceId,
    provider: 'codex',
    runId: claim.runId,
  });
  expect(await database()`select call_role from public.workflow_ai_usage where id = ${id}`).toEqual(
    [{ call_role: role }]
  );
}

async function createFeedback(
  category: AppFeedbackCategory = 'bug',
  screenshot?: FeedbackScreenshot
) {
  const store = new PostgresFeedbackStore(undefined, database());
  const description = randomUUID();
  const { created, report } = await store.create({
    category,
    contentHash: createHash('sha256').update(description).digest('hex'),
    description,
    diagnostics: {},
    screenshot,
    userId: context.userId,
  });
  expect(created).toBe(true);
  return { report, store };
}

async function mirrorFeedback(state: GithubIssueState, labels: string[] = []) {
  const store = new PostgresFeedbackStore(undefined, database());
  const number = nextIssueNumber++;
  const now = new Date().toISOString();
  const issue = {
    body: 'Synthetic feedback',
    createdAt: now,
    labels,
    number,
    state: state === 'missing' ? ('open' as const) : state,
    title: 'Synthetic feedback',
    updatedAt: now,
    url: `${issueUrlPrefix}${number}`,
  };
  await store.upsertGithubIssues([issue]);
  if (state === 'missing') {
    const retainedNumber = nextIssueNumber++;
    const retainedIssue = {
      ...issue,
      number: retainedNumber,
      url: `${issueUrlPrefix}${retainedNumber}`,
    };
    await store.upsertGithubIssues([retainedIssue]);
  }
  const [row] = await database()`
    select category, github_issue_state, source
    from public.feedback_reports where github_issue_number = ${number}
  `;
  return row;
}

const feedbackTransitions = {
  failed: async (store, id) => {
    const now = new Date(0);
    // Drive retries through the delivery methods until the store exhausts its retry budget.
    for (let attempt = 0; attempt < 8; attempt += 1) {
      expect(await store.claimForDelivery(id)).toMatchObject({ status: 'processing' });
      await store.markDeliveryFailed(id, 'test-delivery-error', now);
    }
  },
  pending: async () => {},
  processing: async (store, id) => {
    expect(await store.claimForDelivery(id)).toMatchObject({ status: 'processing' });
  },
  submitted: async (store, id) => {
    const number = nextIssueNumber++;
    await store.markSubmitted(id, number, `${issueUrlPrefix}${number}`);
  },
} satisfies Record<FeedbackStatus, (store: PostgresFeedbackStore, id: string) => Promise<void>>;

async function createExport(
  status: PersistedValue<'library_export_runs.status'>,
  phase: PersistedValue<'library_export_runs.phase'>
) {
  const sql = database();
  const store = new PostgresLibraryExportRunStore(undefined, sql);
  const id = randomUUID();
  try {
    expect(
      await store.createRun({
        bytesWritten: 0,
        correlationId: randomUUID(),
        expectedProjects: [],
        folders: [],
        id,
        phase,
        placements: [],
        status,
        userId: context.userId,
      })
    ).toMatchObject({ id, phase, status });
    if (status === 'running') {
      const differentPhase = phase === 'preparing' ? 'project-archive' : 'preparing';
      await store.markRunning(id, differentPhase);
      expect(await store.getRun(context.userId, id)).toMatchObject({
        id,
        phase: differentPhase,
        status,
      });
      await store.markRunning(id, phase);
      expect(await store.getRun(context.userId, id)).toMatchObject({ id, phase, status });
    }
  } finally {
    await sql`delete from public.library_export_runs where id = ${id}`;
  }
}

const sourceBytes = Buffer.from('test contents');
const sourceEntry = {
  byteSize: sourceBytes.length,
  content: sourceBytes,
  hash: createHash('sha256').update(sourceBytes).digest('hex'),
  kind: 'file',
} as const;

async function stageAsset() {
  const sql = database();
  const { definition, store: workflow } = await createRun();
  const claim = await claimNextStep(workflow, definition, 'asset-test-worker');
  if (!claim) throw new Error('Expected an asset producer claim.');
  const assets = new PostgresProjectAssetStore(sql, {
    delete: async () => {},
    download: async () => sourceBytes,
    upload: async () => {},
  });
  const scope = {
    nodeInstanceId: claim.nodeInstanceId,
    projectId: context.projectId,
    runId: claim.runId,
    userId: context.userId,
  };
  const asset = await assets.stage({
    ...scope,
    bytes: sourceBytes,
    idempotencyKey: 'contract-asset',
    mediaType: 'image/png',
    signal: new AbortController().signal,
  });
  return { asset, assets, scope };
}

const writeAssetOrigin = {
  'archive-import': async () => {
    const sql = database();
    const id = createHash('sha256').update(randomUUID()).digest('hex');
    await sql.begin(transaction =>
      publishImportedProjectAssets(transaction, {
        assets: [
          {
            byteSize: sourceEntry.byteSize,
            hash: sourceEntry.hash,
            id,
            idempotencyKey: id,
            mediaType: 'image/png',
            objectPath: `contract/${id}`,
          },
        ],
        projectId: context.projectId,
        userId: context.userId,
      })
    );
    return id;
  },
  workflow: async () => (await stageAsset()).asset.id,
} satisfies Record<PersistedValue<'project_assets.origin_kind'>, () => Promise<string>>;

const assetStateAdoption = {
  active: true,
  'deletion-pending': false,
  staged: undefined,
} satisfies Record<PersistedValue<'project_assets.state'>, boolean | undefined>;

async function writeOutboxStatus(status: PersistedValue<'workflow_outbox.status'>) {
  const sql = database();
  const { runId, store } = await createRun();
  await sql.begin(transaction =>
    insertOutboxEvents(transaction, runId, 1n, [
      {
        eventType: 'persisted-values.outbox',
        payload: {},
        schemaVersion: 1,
      },
    ])
  );
  try {
    const claim = await store.outbox.claimNext({ leaseMs: 60_000, workerId: 'outbox-contract' });
    expect(claim?.runId).toBe(runId);
    if (!claim) throw new Error('Expected the notification claim.');
    if (status === 'delivered') await store.outbox.markDelivered(claim);
    if (status === 'pending' || status === 'dead-letter') {
      await store.outbox.recordFailure({
        claim,
        failure: {
          code: 'contract_notification_failure',
          kind: status === 'pending' ? 'operational' : 'permanent',
          message: 'Synthetic notification failure.',
        },
        retryDelayMs: 0,
      });
    }
    expect(await sql`select status from public.workflow_outbox where run_id = ${runId}`).toEqual([
      { status },
    ]);
  } finally {
    await sql`delete from public.workflow_runs where id = ${runId}`;
  }
}

async function saveSource(
  kind: PersistedValue<'project_sources.source_kind'>,
  entries: readonly sourceArchive.SourceArchiveEntry[] = []
) {
  const sql = database();
  const id = randomUUID();
  const timestamp = new Date().toISOString();
  const name = kind === 'archive' ? 'source.zip' : 'source.txt';
  const file = {
    data: sourceBytes.toString('base64'),
    mimeType: kind === 'archive' ? 'application/zip' : 'text/plain',
    name,
    sourceId: randomUUID(),
  };
  const snapshot: ProjectSnapshot = {
    activeSectionId: null,
    createdAt: timestamp,
    id,
    isLearnMode: false,
    lastOpenedAt: timestamp,
    learningPlan: { sections: [], title: 'Source contract' },
    source:
      kind === 'archive'
        ? { file, index: { entries: [] }, kind, name }
        : { file, kind: 'document' },
    sourceKind: kind === 'archive' ? 'codebase' : 'document',
    state: 'READING',
    syllabus: [],
    updatedAt: timestamp,
    userProfile: null,
    version: '4.1',
  };
  const store = new PostgresProjectStore(undefined, sql, {
    delete: async () => {},
    download: async () => sourceBytes,
    downloadRange: async () => sourceBytes,
    upload: async () => {},
  });
  // The contract starts with the extractor's typed output, so the test needs no PDF parser failures or timeouts.
  const extract = vi
    .spyOn(sourceArchive, 'streamSourceArchive')
    .mockImplementation(async function* () {
      yield { ...sourceEntry, path: 'readme.txt', text: 'test contents' };
      yield* entries;
    });
  try {
    await store.saveProject(context.userId, snapshot);
  } finally {
    extract.mockRestore();
  }
  return {
    sources: await sql`select source_kind from public.project_sources where project_id = ${id}`,
    entries: await sql`
      select content_kind, kind, path, warning_reason
      from public.project_source_entries where project_id = ${id}
    `,
  };
}

const reasoningColumns = {
  artifactInteractiveReasoningEffort: 'artifact_interactive_reasoning_effort',
  artifactReasoningEffort: 'artifact_reasoning_effort',
  assessmentReasoningEffort: 'assessment_reasoning_effort',
  contextReasoningEffort: 'context_reasoning_effort',
  courseReasoningEffort: 'course_reasoning_effort',
  lessonReasoningEffort: 'lesson_reasoning_effort',
  playbackPreparationReasoningEffort: 'playback_preparation_reasoning_effort',
  progressReasoningEffort: 'progress_reasoning_effort',
  researchReasoningEffort: 'research_reasoning_effort',
  sceneIconReasoningEffort: 'scene_icon_reasoning_effort',
  sceneReasoningEffort: 'scene_reasoning_effort',
} satisfies Record<Extract<keyof GlobalModelConfigPatch, `${string}ReasoningEffort`>, string>;

async function writeModelConfig(patch: GlobalModelConfigPatch, columns: Record<string, string>) {
  const request = globalThis.fetch;
  const directRest = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation((input, init) => request(input, { ...init, redirect: 'error' }));
  modelConfigWriteStarted = true;
  const write = patchAndPersistGlobalModelConfig(patch);
  pendingModelConfigWrites.add(write);
  try {
    await write;
  } finally {
    pendingModelConfigWrites.delete(write);
    directRest.mockRestore();
  }
  const [row] = await database()`select * from public.model_config where id = 'global'`;
  expect(row).toMatchObject(columns);
}

// Use the write owners' runtime sets, with one required writer for every registered contract.
const persistedValues = {
  ...PERSISTED_VALUE_SETS,
  'workflow_ai_usage.call_role': WORKFLOW_AI_CALL_ATTRIBUTION_ROLES,
} as const;

type PersistedValues = typeof persistedValues;
type Contract = keyof PersistedValues;

async function writeNode(fields: Partial<Parameters<typeof insertMaterializedNode>[2]>) {
  const sql = database();
  const { runId } = await createRun();
  const instanceId = randomUUID();
  const node = {
    definitionId: instanceId,
    hasUndo: false,
    input: {},
    instanceId,
    kind: 'step',
    maxAttempts: 1,
    output: {},
    parentInstanceId: undefined,
    runtimeState: undefined,
    status: 'queued',
    timeoutMs: 1_000,
    ...fields,
  } as const;
  await sql.begin(transaction => insertMaterializedNode(transaction, runId, node));
  expect(
    await sql`
    select kind, status from public.workflow_node_runs
    where run_id = ${runId} and node_instance_id = ${instanceId}
  `
  ).toEqual([{ kind: node.kind, status: node.status }]);
}

const writers: { [Key in Contract]: (value: PersistedValues[Key][number]) => Promise<void> } = {
  'account_setup.status': async status => {
    const store = new PostgresAccountStore(database());
    await store.finishSetup(
      context.userId,
      status === 'completed' ? { preferences: EMPTY_ACCOUNT_PREFERENCES, status } : { status }
    );
    expect(await store.readSetupStatus(context.userId)).toBe(status);
  },
  'feedback_reports.category (app)': async category => {
    const { report } = await createFeedback(category);
    expect(report.category).toBe(category);
  },
  'feedback_reports.category (GitHub)': async category => {
    expect(await mirrorFeedback('open', category === 'other' ? [] : [category])).toMatchObject({
      category,
    });
  },
  'feedback_reports.github_issue_state': async state => {
    expect(await mirrorFeedback(state)).toMatchObject({ github_issue_state: state });
  },
  'feedback_reports.screenshot_mime_type': async mimeType => {
    const { report, store } = await createFeedback('bug', { bytes: Buffer.from([1]), mimeType });
    expect(await store.getScreenshot(report.id)).toMatchObject({ mimeType });
  },
  'feedback_reports.source': async source => {
    if (source === 'github') {
      expect(await mirrorFeedback('open')).toMatchObject({ source });
    } else {
      expect((await createFeedback()).report.source).toBe(source);
    }
  },
  'feedback_reports.status': async status => {
    const { report, store } = await createFeedback();
    await feedbackTransitions[status](store, report.id);
    const rows =
      await database()`select status from public.feedback_reports where id = ${report.id}`;
    expect(rows).toEqual([{ status }]);
  },
  'library_export_runs.phase': phase => createExport('running', phase),
  'library_export_runs.status': status => createExport(status, 'preparing'),
  'model_config.ai_provider': aiProvider =>
    writeModelConfig({ aiProvider }, { ai_provider: aiProvider }),
  'model_config.*_reasoning_effort': effort =>
    writeModelConfig(
      Object.fromEntries(Object.keys(reasoningColumns).map(field => [field, effort])),
      Object.fromEntries(Object.values(reasoningColumns).map(column => [column, effort]))
    ),
  'project_assets.origin_kind': async origin => {
    const id = await writeAssetOrigin[origin]();
    expect(
      await database()`select origin_kind from public.project_assets where id = ${id}`
    ).toEqual([{ origin_kind: origin }]);
  },
  'project_assets.state': async state => {
    const sql = database();
    const { asset, assets, scope } = await stageAsset();
    const adopt = assetStateAdoption[state];
    if (adopt !== undefined) {
      await sql.begin(transaction =>
        assets.adoptNodeAssets(transaction, {
          ...scope,
          assetIds: adopt ? [asset.id] : [],
        })
      );
    }
    expect(await sql`select state from public.project_assets where id = ${asset.id}`).toEqual([
      { state },
    ]);
  },
  'project_sources.source_kind': async kind => {
    expect((await saveSource(kind)).sources).toEqual([{ source_kind: kind }]);
  },
  'project_source_entries.content_kind': async contentKind => {
    const text = contentKind === 'text' ? 'test contents' : undefined;
    const { entries } = await saveSource('archive', [{ ...sourceEntry, path: 'entry.dat', text }]);
    expect(entries).toContainEqual(
      expect.objectContaining({ content_kind: contentKind, path: 'entry.dat' })
    );
  },
  'project_source_entries.kind': async kind => {
    const entry =
      kind === 'directory'
        ? { explicit: true, kind, path: 'docs' }
        : { ...sourceEntry, path: 'docs.txt' };
    const { entries } = await saveSource('archive', [entry]);
    expect(entries).toContainEqual(expect.objectContaining({ kind, path: entry.path }));
  },
  'project_source_entries.warning_reason': async warningReason => {
    const { entries } = await saveSource('archive', [
      { ...sourceEntry, path: 'manual.pdf', warningReason },
    ]);
    expect(entries).toContainEqual(
      expect.objectContaining({ path: 'manual.pdf', warning_reason: warningReason })
    );
  },
  'workflow_ai_usage.call_role': writeAiRole,
  'workflow_node_runs.kind': kind => writeNode({ kind }),
  'workflow_node_runs.status (initial)': status => writeNode({ status }),
  'workflow_outbox.status': writeOutboxStatus,
};

function casesFor<Key extends Contract>(key: Key) {
  const values: readonly PersistedValues[Key][number][] = persistedValues[key];
  return values.map(value => ({ contract: key, value, write: () => writers[key](value) }));
}

const cases = (Object.keys(persistedValues) as Contract[]).flatMap(casesFor);

function localProofUrl(value: string | undefined) {
  const url = value && URL.canParse(value) ? new URL(value) : undefined;
  if (!url || !['localhost', '127.0.0.1'].includes(url.hostname)) {
    throw new Error('The persisted values contract requires disposable local Supabase endpoints.');
  }
  return url;
}

async function confirmRestUsesFixtureDatabase(apiUrl: URL, serviceRoleKey: string) {
  const project = new URL('/rest/v1/projects', apiUrl);
  project.searchParams.set('id', `eq.${context.projectId}`);
  project.searchParams.set('select', 'id');
  const response = await fetch(project, {
    redirect: 'error',
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
    },
  });
  if (!response.ok)
    throw new Error(`The disposable Supabase REST probe returned HTTP ${response.status}.`);
  const rows: unknown = await response.json();
  expect(rows, 'PostgreSQL and REST must point to the same disposable Supabase stack.').toEqual([
    { id: context.projectId },
  ]);
}

describe.skipIf(!context.enabled)('Persisted application values', () => {
  let baselineModelConfig: JSONValue | undefined;
  let fixtureStarted = false;

  beforeAll(async () => {
    if (!isIsolatedProof && !isCi) {
      throw new Error(
        'Run bun run test:persisted-values to start a dedicated local Supabase stack.'
      );
    }
    const databaseUrl = localProofUrl(databaseEndpoint);
    const apiUrl = localProofUrl(process.env.SUPABASE_URL);
    if (!['http:', 'https:'].includes(apiUrl.protocol) || apiUrl.href !== `${apiUrl.origin}/`) {
      throw new Error('Use the disposable Supabase API origin without a path, query, or fragment.');
    }
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
    if (!serviceRoleKey) {
      throw new Error('The persisted values contract requires the disposable Supabase REST API.');
    }
    const sql = database();
    if (
      sql.options.path ||
      sql.options.host.length !== 1 ||
      sql.options.host[0] !== databaseUrl.hostname
    ) {
      throw new Error('Use a single local PostgreSQL host for the persisted values contract.');
    }
    const [feedback] = await sql<Array<{ exists: boolean }>>`
      select exists(select 1 from public.feedback_reports)
    `;
    if (feedback?.exists !== false) {
      throw new Error(
        'The disposable database must have an empty feedback table before the contract runs.'
      );
    }
    fixtureStarted = true;
    await setupPostgresWorkflowIntegrationContext(context);
    await confirmRestUsesFixtureDatabase(apiUrl, serviceRoleKey);
    vi.stubEnv('SUPABASE_URL', apiUrl.origin);
    const [row] = await sql<Array<{ config: JSONValue }>>`
      select to_jsonb(config) as config from public.model_config config where id = 'global'
    `;
    if (!row) throw new Error('The migrated database must contain the global model config.');
    baselineModelConfig = row.config;
  });

  afterAll(async () => {
    const sql = database();
    if (!fixtureStarted) {
      await sql.end();
      return;
    }
    try {
      await Promise.allSettled(pendingModelConfigWrites);
      if (modelConfigWriteStarted && baselineModelConfig !== undefined) {
        const config = baselineModelConfig;
        await sql.begin(async transaction => {
          await transaction`delete from public.model_config where id = 'global'`;
          await transaction`
            insert into public.model_config
            select * from jsonb_populate_record(null::public.model_config, ${transaction.json(config)})
          `;
        });
      }
    } finally {
      vi.unstubAllEnvs();
      resetModelConfigForTesting();
      try {
        await sql`delete from public.project_assets where user_id = ${context.userId}`;
        await sql`
          delete from public.feedback_reports
          where user_id = ${context.userId} or starts_with(github_issue_url, ${issueUrlPrefix})
        `;
      } finally {
        await teardownPostgresWorkflowIntegrationContext(context);
      }
    }
  });

  test.each(cases)('$contract writes $value', async ({ write }) => {
    await write();
  });
});
