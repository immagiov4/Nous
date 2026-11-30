import type { FeedbackProductContext } from '@shared/account/feedbackDiagnosticsContract';
import type { ModelProfileCatalog, ModelProfiles } from '@shared/account/modelProfiles';
import type { YouTubeTranscriptSegment } from '@shared/source/youtubeTranscript';
import { fetchWithSupabaseAuth } from '../auth/supabaseAuth.ts';
import { getBackendUrl } from '../openrouter/transport/config.ts';

export type AdminAiProvider = 'codex' | 'openrouter';
export type AdminModelProviderSlot =
  | 'artifact'
  | 'artifactInteractive'
  | 'assessment'
  | 'context'
  | 'course'
  | 'image'
  | 'lesson'
  | 'progress'
  | 'playbackPreparation'
  | 'scene'
  | 'sceneIcon'
  | 'research';
export type AdminModelProviderOverrides = Partial<Record<AdminModelProviderSlot, AdminAiProvider>>;

export interface AdminUser {
  banned_until?: string | null;
  email?: string;
  id: string;
  app_metadata?: {
    ai_provider?: AdminAiProvider;
    ai_provider_overrides?: AdminModelProviderOverrides;
    modelProfileId?: string;
    password_setup_required?: boolean;
    role?: string;
  };
}

export interface AdminUserCreateInput {
  aiProvider?: AdminAiProvider;
  email: string;
  modelProfileId?: string | null;
  password: string;
  role: 'admin' | 'user';
}

export interface AdminUserPatch {
  aiProvider?: AdminAiProvider | null;
  aiProviderOverrides?: AdminModelProviderOverrides;
  disabled?: boolean;
  modelProfileId?: string | null;
  password?: string;
  role?: 'admin' | 'user';
}

export interface AdminUserPage {
  hasMore: boolean;
  page: number;
  pageSize: number;
  users: AdminUser[];
}

export type AdminAccessEmailDelivery = 'access' | 'invitation' | 'setup';

export type AdminFeedbackStatus = 'failed' | 'pending' | 'processing' | 'submitted';

export interface AdminFeedbackConsoleEntry {
  level: 'debug' | 'error' | 'info' | 'warn';
  message: string;
  timestamp?: string;
}

export interface AdminFeedbackDiagnostics {
  appVersion?: string;
  consoleEntries?: AdminFeedbackConsoleEntry[];
  correlationIds?: string[];
  pageUrl?: string;
  productContext?: FeedbackProductContext;
  requestId?: string;
  userAgent?: string;
}

export interface AdminFeedbackReport {
  attemptCount: number;
  category: 'bug' | 'enhancement' | 'other';
  createdAt: string;
  description: string;
  diagnostics: AdminFeedbackDiagnostics;
  githubIssueNumber?: number;
  githubIssueState?: 'closed' | 'missing' | 'open';
  githubIssueUrl?: string;
  githubLabels: string[];
  hasScreenshot: boolean;
  id: string;
  reporterEmail?: string;
  source: 'app' | 'github';
  status: AdminFeedbackStatus;
  title?: string;
  updatedAt: string;
  userId?: string;
}

export interface AdminFeedbackPage {
  page: number;
  pageSize: number;
  reports: AdminFeedbackReport[];
  total: number;
}

export interface AdminFeedbackSyncResult {
  issueCount: number;
  synchronizedAt: string;
}

export type CourseCoverRegenerationResultStatus = 'failed' | 'regenerated' | 'skipped';

export interface CourseCoverRegenerationJob {
  completedAt?: string;
  error?: string;
  id: string;
  promptVersion: number;
  results: Array<{
    coverName?: string;
    message?: string;
    projectId: string;
    status: CourseCoverRegenerationResultStatus;
    title: string;
  }>;
  startedAt: string;
  status: 'completed' | 'failed' | 'running';
  summary: {
    failed: number;
    pending: number;
    regenerated: number;
    skipped: number;
    total: number;
  };
  updatedAt: string;
}

export type AdminYouTubeResearchDecision =
  | 'context-included'
  | 'no-transcript'
  | 'playlist-expanded'
  | 'playlist-expansion-failed'
  | 'transcript-budget'
  | 'transcript-not-requested';

export interface AdminYouTubeResearchCandidate {
  channelTitle: string;
  channelVerified: boolean;
  decision: AdminYouTubeResearchDecision;
  durationSeconds?: number;
  estimatedTokens?: number;
  id: string;
  kind: 'playlist' | 'video';
  origins: Array<'playlist' | 'search'>;
  playlistId?: string;
  playlistPosition?: number;
  includedTokens?: number;
  title: string;
  transcript?: {
    characterCount: number;
    kind: 'automatic' | 'manual' | 'translated';
    language: string;
    segments: YouTubeTranscriptSegment[];
    segmentCount: number;
  };
  transcriptAttempts: AdminYouTubeTranscriptAttempt[];
  transcriptCached?: boolean;
  transcriptLookupMs?: number;
  url: string;
  viewCount?: number;
}

export interface AdminYouTubeTranscriptAttempt {
  durationMs: number;
  kind: 'automatic' | 'manual' | 'translated';
  language: string;
  outcome: 'available' | 'empty' | 'unavailable';
}

export interface AdminYouTubeResearchLabResult {
  diagnostic: {
    budget: {
      contextWindowTokens: number;
      nonYouTubePromptTokens: number;
      perTranscriptMaxTokens: number;
      remainingTokens: number;
      reservedOutputTokens: number;
      residualTokens: number;
      transcriptBudgetTokens: number;
      usedTokens: number;
    };
    bundle: {
      context: string;
      videoCandidates: Array<{
        segments: YouTubeTranscriptSegment[];
        title: string;
        url: string;
      }>;
    };
    candidates: AdminYouTubeResearchCandidate[];
    errors: Array<'playlist-expansion-failed' | 'provider-item-unavailable'>;
    limits: {
      discoveryVideos: number;
      playlistResults: number;
      transcriptConcurrency: number;
    };
    operations: {
      discoveryRequests: number;
      playlistPreviewsExpanded: number;
      transcriptRequests: number;
      transcriptLookups: number;
    };
    preferredLanguages: string[];
    query: string;
    timings: {
      discoveryMs: number;
      playlistExpansionMs: number;
      totalMs: number;
      transcriptsMs: number;
    };
  };
  productionVideoClipsEnabled: boolean;
}

const ADMIN_AI_PROVIDERS = new Set<AdminAiProvider>(['codex', 'openrouter']);
const ADMIN_MODEL_PROVIDER_SLOTS = new Set<AdminModelProviderSlot>([
  'artifact',
  'artifactInteractive',
  'assessment',
  'context',
  'course',
  'image',
  'lesson',
  'progress',
  'research',
]);

const readAiProviderOverrides = (value: unknown): AdminModelProviderOverrides => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [AdminModelProviderSlot, AdminAiProvider] =>
        ADMIN_MODEL_PROVIDER_SLOTS.has(entry[0] as AdminModelProviderSlot) &&
        ADMIN_AI_PROVIDERS.has(entry[1] as AdminAiProvider)
    )
  );
};

const normalizeAdminUser = (user: AdminUser): AdminUser => {
  if (!user.app_metadata) return user;

  const { ai_provider, ai_provider_overrides, ...metadata } = user.app_metadata;
  return {
    ...user,
    app_metadata: {
      ...metadata,
      ...(ADMIN_AI_PROVIDERS.has(ai_provider as AdminAiProvider) ? { ai_provider } : {}),
      ...(ai_provider_overrides === undefined
        ? {}
        : { ai_provider_overrides: readAiProviderOverrides(ai_provider_overrides) }),
    },
  };
};

const readAdminResponse = async <T>(response: Response): Promise<T> => {
  const data = (await response.json().catch(() => ({}))) as { error?: string } & T;
  if (!response.ok) {
    throw new Error(data.error || response.statusText || 'Richiesta admin non riuscita.');
  }
  return data;
};

const requestAdmin = async <T>(path: string, init: RequestInit = {}): Promise<T> =>
  readAdminResponse<T>(
    await fetchWithSupabaseAuth(`${getBackendUrl()}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...init.headers,
      },
    })
  );

export const listAdminUsers = async (page = 1, pageSize = 8): Promise<AdminUserPage> => {
  const response = await requestAdmin<AdminUserPage>(
    `/api/admin/users?page=${encodeURIComponent(page)}&pageSize=${encodeURIComponent(pageSize)}`
  );
  return { ...response, users: response.users.map(normalizeAdminUser) };
};

export const listAdminFeedback = async (
  page: number,
  pageSize: number
): Promise<AdminFeedbackPage> =>
  requestAdmin<AdminFeedbackPage>(
    `/api/feedback/admin?page=${encodeURIComponent(page)}&pageSize=${encodeURIComponent(pageSize)}`
  );

export const loadAdminFeedbackScreenshot = async (feedbackId: string): Promise<Blob> => {
  const response = await fetchWithSupabaseAuth(
    `${getBackendUrl()}/api/feedback/admin/${encodeURIComponent(feedbackId)}/screenshot`
  );
  if (!response.ok) throw new Error('Screenshot non disponibile.');
  return response.blob();
};

export const retryAdminFeedback = async (feedbackId: string): Promise<void> => {
  await requestAdmin(`/api/feedback/admin/${encodeURIComponent(feedbackId)}/retry`, {
    method: 'POST',
  });
};

export const syncAdminFeedback = async (): Promise<AdminFeedbackSyncResult> =>
  requestAdmin<AdminFeedbackSyncResult>('/api/feedback/admin/sync', { method: 'POST' });

export const loadCourseCoverRegenerationStatus =
  async (): Promise<CourseCoverRegenerationJob | null> => {
    const response = await requestAdmin<{ job: CourseCoverRegenerationJob | null }>(
      '/api/projects/covers/regenerate/status'
    );
    return response.job;
  };

export const startCourseCoverRegeneration = async (): Promise<CourseCoverRegenerationJob> => {
  const response = await requestAdmin<{ job: CourseCoverRegenerationJob }>(
    '/api/projects/covers/regenerate'
  );
  return response.job;
};

export const runAdminYouTubeResearchLab = async (input: {
  contextWindowTokens: number;
  language: string;
  nonYouTubePromptTokens: number;
  query: string;
  reservedOutputTokens: number;
}): Promise<AdminYouTubeResearchLabResult> =>
  requestAdmin<AdminYouTubeResearchLabResult>('/api/youtube/admin/research-lab', {
    method: 'POST',
    body: JSON.stringify(input),
  });

export const createAdminUser = async (input: AdminUserCreateInput): Promise<AdminUser> => {
  const response = await requestAdmin<{ user: AdminUser }>('/api/admin/users', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return normalizeAdminUser(response.user);
};

export const sendAdminMagicLink = async (userId: string): Promise<AdminAccessEmailDelivery> => {
  const response = await requestAdmin<{ delivery: AdminAccessEmailDelivery }>(
    `/api/admin/users/${encodeURIComponent(userId)}/magic-link`,
    { method: 'POST' }
  );
  return response.delivery;
};

export const sendAdminAccessEmail = async (email: string): Promise<AdminAccessEmailDelivery> => {
  const response = await requestAdmin<{ delivery: AdminAccessEmailDelivery }>(
    '/api/admin/users/access-email',
    {
      method: 'POST',
      body: JSON.stringify({ email }),
    }
  );
  return response.delivery;
};

export const updateAdminUser = async (
  userId: string,
  patch: AdminUserPatch
): Promise<AdminUser> => {
  const response = await requestAdmin<{ user: AdminUser }>(
    `/api/admin/users/${encodeURIComponent(userId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }
  );
  return normalizeAdminUser(response.user);
};

export interface AdminModelProfiles extends ModelProfiles {
  updatedAt: string;
  assignedProfileIds: string[];
  legacyRouting?: { provider: AdminAiProvider; overrides: AdminModelProviderOverrides };
}

export const getAdminModelProfiles = () =>
  requestAdmin<AdminModelProfiles>('/api/admin/model-profiles');

export const saveAdminModelProfiles = ({
  profiles,
  defaultProfileId,
  updatedAt,
}: AdminModelProfiles) =>
  requestAdmin<AdminModelProfiles>('/api/admin/model-profiles', {
    method: 'PATCH',
    body: JSON.stringify({ profiles, defaultProfileId, updatedAt }),
  });

export const getAdminModelProfileCatalog = async () =>
  (await requestAdmin<{ catalog: ModelProfileCatalog }>('/api/admin/model-profile-catalog'))
    .catalog;
