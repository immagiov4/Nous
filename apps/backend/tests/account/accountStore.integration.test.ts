import { randomUUID } from 'node:crypto';
import { EMPTY_ACCOUNT_PREFERENCES } from '@shared/account/accountPreferences.js';
import postgres, { type Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { PostgresAccountStore } from '../../src/account/accountStore.js';
import { summarizeAccountUsage } from '../../src/account/accountUsage.js';

const runWorkflowContract = process.env.RUN_WORKFLOW_INTEGRATION_TESTS === '1';
const shouldRun = process.env.RUN_SUPABASE_LOCAL_TESTS === '1' || runWorkflowContract;
let databaseUrl =
  process.env.DATABASE_URL || 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
if (runWorkflowContract) {
  if (!process.env.WORKFLOW_INTEGRATION_DATABASE_URL) {
    throw new Error(
      'WORKFLOW_INTEGRATION_DATABASE_URL is required for workflow integration tests.'
    );
  }
  databaseUrl = process.env.WORKFLOW_INTEGRATION_DATABASE_URL;
}
const context = {
  enabled: shouldRun,
  projectId: `account-usage-${randomUUID()}`,
  sql: shouldRun ? postgres(databaseUrl, { max: 4 }) : null,
  userId: randomUUID(),
};
describe.skipIf(!context.enabled)('account Postgres persistence and ownership', () => {
  const otherUserId = randomUUID();
  const preferences = {
    interfaceLocale: 'it' as const,
    contentLanguage: 'English',
    teachingPreferences: 'One concept at a time.',
  };
  let sql: Sql;
  let store: PostgresAccountStore;
  beforeAll(async () => {
    if (!context.sql) throw new Error('Integration database is required.');
    sql = context.sql;
    store = new PostgresAccountStore(sql);
    await sql`insert into auth.users (id, aud, role) values
      (${context.userId}, 'authenticated', 'authenticated'),
      (${otherUserId}, 'authenticated', 'authenticated')`;
    await sql`insert into public.projects (user_id, id, meta, updated_at, last_opened_at)
      values (${context.userId}, ${context.projectId}, '{}', now(), now())`;
  });
  afterAll(async () => {
    if (!context.sql) return;
    await context.sql`delete from auth.users where id in (${context.userId}, ${otherUserId})`;
    await context.sql.end();
  });

  test('persists across store instances, isolates users and clears the saved row', async () => {
    expect(await store.readPreferences(context.userId)).toEqual(EMPTY_ACCOUNT_PREFERENCES);
    await store.savePreferences(context.userId, preferences);
    expect(await new PostgresAccountStore(sql).readPreferences(context.userId)).toEqual(
      preferences
    );
    expect(await store.readPreferences(otherUserId)).toEqual(EMPTY_ACCOUNT_PREFERENCES);
    await store.clearPreferences(otherUserId);
    expect(await store.readPreferences(context.userId)).toEqual(preferences);
    const updated = { ...preferences, teachingPreferences: 'Use a worked example.' };
    await store.savePreferences(context.userId, updated);
    expect(await store.readPreferences(context.userId)).toEqual(updated);
    await store.clearPreferences(context.userId);
    expect(await store.readPreferences(context.userId)).toEqual(EMPTY_ACCOUNT_PREFERENCES);
  });

  test('RLS permits owner reads and denies cross-account and anonymous reads', async () => {
    await store.savePreferences(context.userId, preferences);
    await sql.begin(async transaction => {
      await transaction`select set_config('request.jwt.claim.sub', ${context.userId}, true)`;
      await transaction`set local role authenticated`;
      expect(await transaction`select user_id from public.account_preferences`).toEqual([
        { user_id: context.userId },
      ]);
    });
    await sql.begin(async transaction => {
      await transaction`select set_config('request.jwt.claim.sub', ${otherUserId}, true)`;
      await transaction`set local role authenticated`;
      expect(await transaction`select * from public.account_preferences`).toHaveLength(0);
    });
    await expect(
      sql.begin(async transaction => {
        await transaction`set local role anon`;
        await transaction`select * from public.account_preferences`;
      })
    ).rejects.toMatchObject({ code: '42501' });
    expect(await store.readPreferences(context.userId)).toEqual(preferences);
  });

  test.each([
    'insert',
    'update',
    'upsert',
    'delete',
  ] as const)('denies direct authenticated %s for both the owner and another account', async operation => {
    if (operation === 'insert') await store.clearPreferences(context.userId);
    else await store.savePreferences(context.userId, preferences);
    for (const actorId of [context.userId, otherUserId]) {
      await expect(
        sql.begin(async transaction => {
          await transaction`select set_config('request.jwt.claim.sub', ${actorId}, true)`;
          await transaction`set local role authenticated`;
          if (operation === 'insert') {
            await transaction`insert into public.account_preferences (user_id, preferences) values (${context.userId}, '{}')`;
          } else if (operation === 'upsert') {
            await transaction`insert into public.account_preferences (user_id, preferences) values (${context.userId}, '{}') on conflict (user_id) do update set preferences = excluded.preferences`;
          } else if (operation === 'update') {
            await transaction`update public.account_preferences set preferences = '{}' where user_id = ${context.userId}`;
          } else {
            await transaction`delete from public.account_preferences where user_id = ${context.userId}`;
          }
        })
      ).rejects.toMatchObject({ code: '42501' });
    }
    expect(await store.readPreferences(context.userId)).toEqual(
      operation === 'insert' ? EMPTY_ACCOUNT_PREFERENCES : preferences
    );
  });

  test('aggregates owned reported and estimated usage even after a course is deleted', async () => {
    const runId = randomUUID();
    await sql`insert into public.workflow_runs (id, user_id, project_id, workflow_id, definition_hash, definition_hash_version, request_key, input, resolved_config, step_policies)
      values (${runId}, ${context.userId}, ${context.projectId}, 'account-usage-test', ${'a'.repeat(64)}, 1, ${runId}, '{}', '{}', '{}')`;
    await sql`insert into public.workflow_node_runs (run_id, node_instance_id, node_definition_id, kind, input, max_attempts, timeout_ms)
      values (${runId}, 'step', 'step', 'step', '{}', 1, 1000)`;
    await sql`insert into public.workflow_node_attempts (run_id, node_instance_id, attempt_number, fencing_token, worker_id)
      values (${runId}, 'step', 1, 1, 'test')`;
    await sql`insert into public.workflow_ai_usage (run_id, node_instance_id, attempt_number, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, provider_cost, estimated_cost_usd)
      values (${runId}, 'step', 1, 'openrouter', 'test', 100, 20, 30, 0, 0.1, 0.9),
      (${runId}, 'step', 1, 'openrouter', 'test', 100, 20, 30, 0, 0.2, null),
      (${runId}, 'step', 1, 'openrouter', 'test', 100, 20, 30, 0, null, null),
      (${runId}, 'step', 1, 'codex', 'test', null, null, null, null, null, null),
      (${runId}, 'step', 1, 'openai', 'gpt-image-2.6-sunburst', 10, 20, null, null, null, 0.1),
      (${runId}, 'step', 1, 'openai', 'gpt-image-2.6-sunburst', 10, 30, null, null, null, 0.2),
      (${runId}, 'step', 1, 'openai', 'gpt-image-2.6-sunburst', 10, 20, null, null, null, null)`;
    for (const column of [
      'input_text_tokens',
      'input_image_tokens',
      'output_image_tokens',
      'estimated_cost_usd',
    ]) {
      await expect(
        sql`update public.workflow_ai_usage set ${sql(column)} = -1 where run_id = ${runId}`
      ).rejects.toMatchObject({ code: '23514' });
    }
    const usage = await store.readUsage(context.userId);
    const openrouter = usage.filter(row => row.provider === 'openrouter');
    expect(openrouter).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ calls: 2, reportedCostUsd: 0.3, estimatedCostUsd: null }),
        expect.objectContaining({ calls: 1, reportedCostUsd: null, estimatedCostUsd: null }),
      ])
    );
    expect(openrouter).toHaveLength(2);
    const result = summarizeAccountUsage(usage, [], null);
    const recorded = await store.readUsageSummary(context.userId);
    const expected = {
      recordedCalls: 7,
      tokens: 460,
      missingTokenCalls: 1,
      missingCostCalls: 3,
      reportedCostUsd: 0.3,
      estimatedCostUsd: 0.3,
    };
    expect.soft(recorded, 'recorded usage reader').toMatchObject(expected);
    expect.soft(result, 'grouped usage reader').toMatchObject(expected);
    expect(recorded).toEqual(result);
    expect(await store.readUsage(otherUserId)).toEqual([]);
    expect(await store.readUsageSummary(otherUserId)).toEqual(summarizeAccountUsage([], [], null));
    await sql`delete from public.projects where user_id = ${context.userId} and id = ${context.projectId}`;
    expect(summarizeAccountUsage(await store.readUsage(context.userId), [], null)).toEqual(result);
  });
});
