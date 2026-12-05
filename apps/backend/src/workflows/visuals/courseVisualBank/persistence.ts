import type { Sql } from 'postgres';

import type { ProjectAssetWriter } from '../../../projects/assets/projectAsset.js';
import { WorkflowLeaseLostError } from '../../diagnostics/workflowErrors.js';
import {
  AtlasReceiptSchema,
  BankEntrySchema,
  type BankRecovery,
  BatchResultSchema,
  PlanSchema,
} from './contracts.js';
import type { CourseVisualBankServices } from './services.js';

export function createCourseVisualBankPersistence(
  sql: Sql,
  assets: ProjectAssetWriter
): Pick<
  CourseVisualBankServices,
  'stageAtlas' | 'readAtlasReceipt' | 'readAtlasBytes' | 'commitBank' | 'commitBankEntries'
> & {
  readRecovery(run: {
    id: string;
    projectId?: string;
    userId: string;
  }): Promise<BankRecovery | undefined>;
} {
  const stageAtlas: CourseVisualBankServices['stageAtlas'] = ({ runId, batchId, receipt, bytes }) =>
    sql.begin(async transaction => {
      // Serialize the insert with the terminal-state cleanup trigger.
      const [run] = await transaction`
        select id from public.workflow_runs
        where id = ${runId} and workflow_id = 'course-visual-bank'
          and status = 'running' and not cancellation_requested
        for share
      `;
      if (!run) throw new WorkflowLeaseLostError();
      await transaction`
        insert into public.workflow_course_visual_atlases (run_id, batch_id, receipt, bytes)
        values (${runId}, ${batchId}, ${transaction.json(receipt)}, ${Buffer.from(bytes)})
        on conflict (run_id, batch_id) do nothing
      `;
      const [row] = await transaction<{ receipt: unknown }[]>`
        select receipt from public.workflow_course_visual_atlases
        where run_id = ${runId} and batch_id = ${batchId}
      `;
      return AtlasReceiptSchema.parse(row?.receipt);
    });

  const readAtlasReceipt: CourseVisualBankServices['readAtlasReceipt'] = async ({
    runId,
    batchId,
  }) => {
    const [row] = await sql<{ receipt: unknown }[]>`
      select receipt from public.workflow_course_visual_atlases
      where run_id = ${runId} and batch_id = ${batchId}
    `;
    return row?.receipt;
  };

  const readAtlasBytes: CourseVisualBankServices['readAtlasBytes'] = async ({
    runId,
    batchId,
    receipt,
  }) => {
    const [row] = await sql<{ bytes: Uint8Array }[]>`
      select bytes from public.workflow_course_visual_atlases
      where run_id = ${runId} and batch_id = ${batchId} and receipt = ${sql.json(receipt)}
    `;
    if (!row) throw new Error('Staged atlas was not found.');
    return row.bytes;
  };

  const commitBankEntries: NonNullable<CourseVisualBankServices['commitBankEntries']> = async ({
    target,
    owners,
    runId,
    transaction,
  }) => {
    const { userId, projectId } = target;
    const assetIdsByNode = new Map<string, string[]>();
    for (const { assetId, nodeInstanceId } of owners) {
      const ownedAssets = assetIdsByNode.get(nodeInstanceId) ?? [];
      ownedAssets.push(assetId);
      assetIdsByNode.set(nodeInstanceId, ownedAssets);
    }
    for (const [nodeInstanceId, assetIds] of assetIdsByNode) {
      await assets.adoptNodeAssets(transaction, {
        assetIds,
        nodeInstanceId,
        projectId,
        runId,
        userId,
      });
    }
  };

  const commitBank: CourseVisualBankServices['commitBank'] = async ({
    state,
    runId,
    transaction,
  }) => {
    await commitBankEntries({
      target: state.target,
      runId,
      transaction,
      owners: [...state.owners, ...state.results.flatMap(batch => batch.owners)],
    });
    await transaction`
      delete from public.workflow_course_visual_atlases where run_id = ${runId}
    `;
  };

  const readRecovery = async ({
    id,
    projectId,
    userId,
  }: {
    id: string;
    projectId?: string;
    userId: string;
  }) => {
    if (!projectId) return undefined;
    const rows = await sql<{ node_definition_id: string; output: unknown }[]>`
      select node.node_definition_id, node.output from public.workflow_node_runs node
      join public.workflow_runs run on run.id = node.run_id
      where run.id = ${id} and run.user_id = ${userId} and run.project_id = ${projectId}
        and run.workflow_id = 'course-visual-bank'
        and node.status = 'completed' and node.node_definition_id in
          ('plan-visual-briefs', 'render-and-review-atlas')
      order by node.completion_sequence
    `;
    const plan = PlanSchema.safeParse(
      rows.find(row => row.node_definition_id === 'plan-visual-briefs')?.output
    );
    const planned = plan.success ? plan.data.entries : [];
    const rendered = rows.flatMap(({ output }) => {
      const result = BatchResultSchema.safeParse(output);
      return result.success ? result.data.entries : [];
    });
    const assetIds = [...planned, ...rendered].flatMap(entry =>
      entry.status === 'ready' ? [entry.approved.asset.id] : []
    );
    const active = assetIds.length
      ? await sql<{ id: string }[]>`
        select id from public.project_assets where project_id = ${projectId}
          and user_id = ${userId} and state = 'active' and id in ${sql(assetIds)}
      `
      : [];
    const available = new Set(active.map(asset => asset.id));
    const partialDrops = await sql<{ entry: unknown }[]>`
      select rejected.entry from public.workflow_course_visual_rejections rejected
      join public.workflow_runs run on run.id = rejected.run_id
      where run.id = ${id} and run.user_id = ${userId} and run.project_id = ${projectId}
      order by rejected.brief_id
    `;
    const entries = new Map(
      planned
        .filter(entry => entry.status !== 'ready' || available.has(entry.approved.asset.id))
        .map(entry => [entry.briefId, entry])
    );
    for (const { entry } of partialDrops) {
      const parsed = BankEntrySchema.safeParse(entry);
      if (parsed.success) entries.set(parsed.data.briefId, parsed.data);
    }
    for (const entry of rendered) {
      if (
        entry.status === 'dropped' ||
        (entry.status === 'ready' && available.has(entry.approved.asset.id))
      ) {
        entries.set(entry.briefId, entry);
      }
    }
    return {
      entries: [...entries.values()],
      complete: plan.success && planned.every(entry => entries.has(entry.briefId)),
    };
  };

  return {
    stageAtlas,
    readAtlasReceipt,
    readAtlasBytes,
    commitBank,
    commitBankEntries,
    readRecovery,
  };
}
