import * as z from 'zod';
import { AccountPreferencesSchema } from './accountPreferences';
import { PERSISTED_VALUE_SETS } from './persistedValueSets';

const ACCOUNT_SETUP_FINISH_STATUSES = PERSISTED_VALUE_SETS['account_setup.status'];
export const AccountSetupStatusSchema = z.enum([
  'pending',
  ...ACCOUNT_SETUP_FINISH_STATUSES,
  'not-required',
]);
export type AccountSetupStatus = z.infer<typeof AccountSetupStatusSchema>;
export const FinishAccountSetupSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal(ACCOUNT_SETUP_FINISH_STATUSES[0]),
      preferences: AccountPreferencesSchema,
    })
    .strict(),
  z.object({ status: z.literal(ACCOUNT_SETUP_FINISH_STATUSES[1]) }).strict(),
]);
export type FinishAccountSetup = z.infer<typeof FinishAccountSetupSchema>;
