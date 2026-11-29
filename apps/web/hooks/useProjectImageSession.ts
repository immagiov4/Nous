import { useSyncExternalStore } from 'react';
import {
  getSupabaseSessionGeneration,
  subscribeToSupabaseSession,
} from '../services/auth/supabaseAuth.ts';

const noSession = () => 0;
const unsubscribe = () => {};
const noSubscription = () => unsubscribe;

export function useProjectImageSession(usesStoredImage: boolean) {
  return useSyncExternalStore(
    usesStoredImage ? subscribeToSupabaseSession : noSubscription,
    usesStoredImage ? getSupabaseSessionGeneration : noSession,
    noSession
  );
}
