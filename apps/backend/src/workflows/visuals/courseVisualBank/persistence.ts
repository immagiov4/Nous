import type { Sql } from 'postgres';

import type { ProjectAssetWriter } from '../../../projects/assets/projectAsset.js';
import { WorkflowLeaseLostError } from '../../diagnostics/workflowErrors.js';
import { AtlasReceiptSchema } from './contracts.js';
import type { CourseVisualBankServices } from './services.js';

export function createCourseVisualBankPersistence(
  sql: Sql,
  assets: ProjectAssetWriter
): Pick<
  CourseVisualBankServices,
  'stageAtlas' | 'readAtlasReceipt' | 'readAtlasBytes' | 'commitBank'
> {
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

  const commitBank: CourseVisualBankServices['commitBank'] = async ({
    state,
    runId,
    transaction,
  }) => {
    const { userId, projectId } = state.target;
    const assetIdsByNode = new Map<string, string[]>();
    for (const { assetId, nodeInstanceId } of [
      ...state.owners,
      ...state.results.flatMap(batch => batch.owners),
    ]) {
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
    await transaction`
      delete from public.workflow_course_visual_atlases where run_id = ${runId}
    `;
  };

  return { stageAtlas, readAtlasReceipt, readAtlasBytes, commitBank };
}
