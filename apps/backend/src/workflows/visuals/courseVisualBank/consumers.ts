import { randomUUID } from 'node:crypto';
import type {
  ProjectSnapshotWithRevision,
  ProjectStore,
} from '../../../projects/persistence/types.js';
import { annotateCourseBankPanel } from '../../../services/lessonScenes/lessonImageAnnotation.js';
import { toWorkflowErrorDiagnostic } from '../../diagnostics/workflowErrorDiagnostics.js';
import type { PostgresWorkflowStore } from '../../persistence/postgresWorkflowStore.js';
import type { createCourseVisualBankApi } from './api.js';
import { type BankConfig, type BankEntry, isImageUnavailable } from './contracts.js';
import { projectVisualBankInput } from './projectPlan.js';
import { lunaVisualModel } from './services.js';

interface LessonTarget {
  userId: string;
  projectId: string;
  sectionId: string;
}

export type ReadLessonBank = (
  target: LessonTarget,
  project: ProjectSnapshotWithRevision
) => Promise<{ entries: BankEntry[]; completed: boolean } | undefined>;
export type AnnotateBankPanel = (input: {
  target: LessonTarget;
  entry: Extract<BankEntry, { status: 'ready' }>;
  narration: string;
  visualTarget?: string;
  provider: BankConfig['textProvider'];
  consumerRunId?: string;
  signal: AbortSignal;
  supportsStaticImageAnnotations?: boolean;
}) => Promise<
  | Awaited<ReturnType<typeof annotateCourseBankPanel>>
  | { aligned: false; unavailable: true; scene?: never }
>;

export function createCourseBankConsumers(
  api: ReturnType<typeof createCourseVisualBankApi>,
  assets: Pick<PostgresWorkflowStore['projectAssets'], 'readActive'>,
  projectReader: Pick<ProjectStore, 'loadProjectWithRevision'>
) {
  const lookupLesson = async (target: LessonTarget, project: ProjectSnapshotWithRevision) => {
    const identity = projectVisualBankInput(project, target.userId);
    if (!identity.lessons.some(lesson => lesson.lessonId === target.sectionId)) return null;
    const bank = await api.lookup(identity);
    const entries = bank.output?.entries.filter(entry => entry.lessonId === target.sectionId) ?? [];
    return { bank, entries, planRevision: identity.planRevision };
  };

  const readReaderLessonBank = async (target: LessonTarget) => {
    const project = await projectReader.loadProjectWithRevision(target.userId, target.projectId);
    const result = project && (await lookupLesson(target, project));
    if (!result) return { entries: [], pending: false };
    const { bank, entries, planRevision } = result;
    const pending = ['missing', 'queued', 'running', 'waiting'].includes(bank.status);
    console.info('[course-visual-bank] Reader lookup', {
      projectId: target.projectId,
      sectionId: target.sectionId,
      planRevision,
      runId: bank.runId,
      status: bank.status,
      readyPanels: entries.filter(entry => entry.status === 'ready').length,
    });
    return { entries, pending };
  };

  const readLessonBank: ReadLessonBank = async (target, project) => {
    try {
      const result = await lookupLesson(target, project);
      if (!result) return undefined;
      const { bank, entries, planRevision } = result;
      console.info('[course-visual-bank] Consumer lookup', {
        projectId: target.projectId,
        sectionId: target.sectionId,
        planRevision,
        runId: bank.runId,
        status: bank.status,
        readyAtVisualTime: entries.some(entry => entry.status === 'ready'),
        fallbackReasons: entries.flatMap(entry =>
          entry.fallbackReason ? [entry.fallbackReason] : []
        ),
        lunaDrop: entries.some(entry => entry.luna?.verdict === 'drop'),
      });
      return { entries, completed: bank.status === 'completed' };
    } catch (error) {
      console.warn('[course-visual-bank] Consumer lookup failed', {
        projectId: target.projectId,
        sectionId: target.sectionId,
        cause: toWorkflowErrorDiagnostic(error, { includeContent: false }),
      });
      return undefined;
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
    supportsStaticImageAnnotations,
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
        supportsStaticImageAnnotations,
      });
      console.info('[course-visual-bank] Panel alignment', {
        ...diagnostic,
        aligned: result.aligned,
        annotated: Boolean(result.scene),
        annotationBeats:
          result.scene?.geometryStudio.id === 'image-annotate'
            ? result.scene.geometryStudio.spec.beats.length
            : undefined,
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
  return { readLessonBank, readReaderLessonBank, annotateBankPanel };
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
        containsPassageSubject(name, entry.subjectTarget ?? entry.subjectEn)
    )
  );
  // A terminal decision requires an unambiguous brief for this passage.
  if (matches.length !== 1) return undefined;
  const [entry] = matches;
  if (entry.status !== 'dropped' || entry.fallbackReason === 'source-image') return undefined;
  if (entry.luna?.verdict === 'drop') {
    return { briefId: entry.briefId, medium: entry.luna.suggestedMedium, reason: 'luna-drop' };
  }
  if (isImageUnavailable(entry.fallbackReason) || entry.fallbackReason === 'commons-unavailable') {
    return { briefId: entry.briefId, medium: entry.fallbackRoute, reason: entry.fallbackReason };
  }
  if (entry.route === 'none' || entry.route === 'simple_diagram') {
    return { briefId: entry.briefId, medium: entry.route, reason: 'planner-route' };
  }
  return undefined;
}

const passageWords = new Intl.Segmenter(undefined, { granularity: 'word' });

function normalizedPassageWords(text: string) {
  const normalized = text
    .normalize('NFC')
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{M}\p{N}]+/gu, ' ');
  return [...passageWords.segment(normalized)]
    .filter(word => word.isWordLike)
    .map(word => word.segment)
    .join(' ');
}

function containsPassageSubject(passage: string, subject: string) {
  const anchor = normalizedPassageWords(subject);
  return Boolean(anchor) && ` ${normalizedPassageWords(passage)} `.includes(` ${anchor} `);
}

export const approvedBankPanels = (entries: readonly BankEntry[]) =>
  entries.filter(
    (entry): entry is Extract<BankEntry, { status: 'ready' }> => entry.status === 'ready'
  );
