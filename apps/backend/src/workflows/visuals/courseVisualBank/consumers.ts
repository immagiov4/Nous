import { randomUUID } from 'node:crypto';
import type { ProjectSnapshot } from '../../../projects/persistence/types.js';
import { annotateCourseBankPanel } from '../../../services/lessonScenes/lessonImageAnnotation.js';
import { toWorkflowErrorDiagnostic } from '../../diagnostics/workflowErrorDiagnostics.js';
import type { PostgresWorkflowStore } from '../../persistence/postgresWorkflowStore.js';
import type { createCourseVisualBankApi } from './api.js';
import type { BankConfig, BankEntry } from './contracts.js';
import { projectVisualBankInput } from './projectPlan.js';
import { lunaVisualModel } from './services.js';

interface LessonTarget {
  userId: string;
  projectId: string;
  sectionId: string;
}

export type ReadLessonBank = (
  target: LessonTarget,
  project?: ProjectSnapshot
) => Promise<BankEntry[]>;
export type AnnotateBankPanel = (input: {
  target: LessonTarget;
  entry: Extract<BankEntry, { status: 'ready' }>;
  narration: string;
  visualTarget: string;
  provider: BankConfig['textProvider'];
  consumerRunId?: string;
  signal: AbortSignal;
}) => Promise<
  | Awaited<ReturnType<typeof annotateCourseBankPanel>>
  | { aligned: false; unavailable: true; scene?: never }
>;

export function createCourseBankConsumers(
  api: ReturnType<typeof createCourseVisualBankApi>,
  assets: Pick<PostgresWorkflowStore['projectAssets'], 'readActive'>,
  projectReader: { loadProject(userId: string, projectId: string): Promise<ProjectSnapshot | null> }
) {
  const readLessonBank: ReadLessonBank = async (target, snapshot) => {
    try {
      const project =
        snapshot ?? (await projectReader.loadProject(target.userId, target.projectId));
      if (!project) return [];
      const identity = projectVisualBankInput(project, target.userId);
      const bank = await api.lookup(identity);
      const entries =
        bank.output?.entries.filter(entry => entry.lessonId === target.sectionId) ?? [];
      console.info('[course-visual-bank] Consumer lookup', {
        projectId: target.projectId,
        sectionId: target.sectionId,
        planRevision: identity.planRevision,
        runId: bank.runId,
        status: bank.status,
        readyAtVisualTime: entries.some(entry => entry.status === 'ready'),
        fallbackReasons: entries.flatMap(entry =>
          entry.fallbackReason ? [entry.fallbackReason] : []
        ),
        lunaDrop: entries.some(entry => entry.luna?.verdict === 'drop'),
      });
      return entries;
    } catch (error) {
      console.warn('[course-visual-bank] Consumer lookup failed', {
        projectId: target.projectId,
        sectionId: target.sectionId,
        cause: toWorkflowErrorDiagnostic(error, { includeContent: false }),
      });
      return [];
    }
  };

  const annotateBankPanel: AnnotateBankPanel = async ({
    target,
    entry,
    narration,
    visualTarget,
    provider,
    consumerRunId,
    signal,
  }) => {
    const { userId, projectId, sectionId } = target;
    const decisionId = randomUUID();
    const diagnostic = {
      runId: consumerRunId,
      decisionId,
      projectId,
      sectionId,
      briefId: entry.briefId,
      assetId: entry.approved.asset.id,
    };
    try {
      const raster = await assets.readActive({
        assetId: entry.approved.asset.id,
        projectId,
        userId,
      });
      signal.throwIfAborted();
      if (!raster) {
        console.info('[course-visual-bank] Panel skipped', {
          ...diagnostic,
          reason: 'asset-unavailable',
        });
        return { aligned: false };
      }
      const result = await annotateCourseBankPanel({
        approved: entry.approved,
        raster,
        narration,
        target: visualTarget,
        decisionId,
        language: entry.targetLanguage,
        model: lunaVisualModel(provider),
        signal,
      });
      console.info('[course-visual-bank] Panel alignment', {
        ...diagnostic,
        aligned: result.aligned,
        annotated: Boolean(result.scene),
      });
      return result;
    } catch (error) {
      signal.throwIfAborted();
      console.warn('[course-visual-bank] Panel skipped', {
        ...diagnostic,
        reason: 'alignment-unavailable',
        cause: toWorkflowErrorDiagnostic(error, { includeContent: false }),
      });
      return { aligned: false, unavailable: true };
    }
  };
  return { readLessonBank, annotateBankPanel };
}

export function bankPassageDecision(
  entries: readonly BankEntry[],
  passageNames: readonly (string | undefined)[]
) {
  const identities = passageNames.flatMap(name => (name?.trim() ? [name.trim()] : []));
  const matches = entries.filter(entry =>
    identities.some(
      name =>
        name === entry.subjectEn.trim() ||
        (entry.subjectTarget && containsPassageSubject(name, entry.subjectTarget))
    )
  );
  // A terminal decision requires an unambiguous brief for this passage.
  if (matches.length !== 1) return undefined;
  const [entry] = matches;
  if (entry.status !== 'dropped' || entry.fallbackReason === 'source-image') return undefined;
  if (entry.luna?.verdict === 'drop') {
    return { briefId: entry.briefId, medium: entry.luna.suggestedMedium, reason: 'luna-drop' };
  }
  if (entry.route === 'none' || entry.route === 'simple_diagram') {
    return { briefId: entry.briefId, medium: entry.route, reason: 'planner-route' };
  }
  return undefined;
}

function normalizedPassageWords(text: string) {
  return (
    text
      .normalize('NFC')
      .toLowerCase()
      .match(/[\p{L}\p{M}\p{N}]+/gu)
      ?.join(' ') ?? ''
  );
}

function containsPassageSubject(passage: string, subject: string) {
  const anchor = normalizedPassageWords(subject);
  return Boolean(anchor) && ` ${normalizedPassageWords(passage)} `.includes(` ${anchor} `);
}

export const approvedBankPanels = (entries: readonly BankEntry[]) =>
  entries.filter(
    (entry): entry is Extract<BankEntry, { status: 'ready' }> => entry.status === 'ready'
  );
