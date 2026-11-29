import { useSyncExternalStore } from 'react';
import {
  readSupabaseSessionGeneration,
  subscribeToSupabaseSession,
} from '../services/auth/supabaseAuth.ts';

export function useProjectImageSession() {
  return useSyncExternalStore(subscribeToSupabaseSession, readSupabaseSessionGeneration, () => 0);
}
