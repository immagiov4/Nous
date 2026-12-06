import type { SectionPatch } from '@shared/project/projectContract';
import type { LearningPlan, ProjectSnapshot, WorkspaceDomainState } from '../../../types';

// Optional fields can disappear in JSON and return at a different insertion position.
// Signature equality follows stored values, not object construction order.
const stringifySignaturePart = (value: unknown): string =>
  JSON.stringify(value, (_key, nested: unknown) =>
    nested && typeof nested === 'object' && !Array.isArray(nested)
      ? Object.fromEntries(
          Object.entries(nested).sort(([left], [right]) => left.localeCompare(right))
        )
      : nested
  );

const objectSignatureCache = new WeakMap<object, string>();
const buildObjectSignature = (value: object): string => {
  const cachedSignature = objectSignatureCache.get(value);
  if (cachedSignature) {
    return cachedSignature;
  }

  const signature = stringifySignaturePart(value);
  objectSignatureCache.set(value, signature);
  return signature;
};

const buildSignaturePart = <T>(value: T): T | string =>
  value && typeof value === 'object' ? buildObjectSignature(value) : value;

type SignatureInput =
  | Pick<
      ProjectSnapshot,
      | 'source'
      | 'learningPlan'
      | 'documentAssets'
      | 'documentIndex'
      | 'isLearnMode'
      | 'userProfile'
      | 'syllabus'
      | 'researchCoursePlan'
      | 'researchDossiersBySectionId'
      | 'activeSectionId'
    >
  | WorkspaceDomainState;

export const buildPersistenceSignature = (snapshotLike: SignatureInput): string =>
  JSON.stringify({
    source: buildSignaturePart(snapshotLike.source),
    learningPlan: buildSignaturePart(snapshotLike.learningPlan),
    documentAssets: buildSignaturePart(snapshotLike.documentAssets ?? null),
    documentIndex: buildSignaturePart(snapshotLike.documentIndex ?? null),
    isLearnMode: snapshotLike.isLearnMode,
    userProfile: buildSignaturePart(snapshotLike.userProfile),
    syllabus: buildSignaturePart(snapshotLike.syllabus),
    researchCoursePlan: buildSignaturePart(snapshotLike.researchCoursePlan ?? null),
    researchDossiersBySectionId: buildSignaturePart(snapshotLike.researchDossiersBySectionId ?? {}),
    activeSectionId: snapshotLike.activeSectionId,
  });

// Reference-identity token used by the autosave-fast-path signature: avoids
// JSON.stringifying a possibly huge `source` (PDF base64) on every domainState
// change — that cost hundreds of ms per render even with the WeakMap cache,
// because any object spread invalidated it.
const sourceTokens = new WeakMap<object, number>();
let nextSourceToken = 1;
const sourceIdentityToken = (source: unknown): number => {
  if (!source || typeof source !== 'object') return 0;
  let token = sourceTokens.get(source);
  if (token === undefined) {
    token = nextSourceToken++;
    sourceTokens.set(source, token);
  }
  return token;
};

interface PlanSignature {
  structure: string;
  sectionIndexes: ReadonlyMap<string, number>;
  sections: readonly string[];
}

const planSignatureCache = new WeakMap<LearningPlan, PlanSignature>();
const buildPlanSignature = (plan: LearningPlan): PlanSignature => {
  const cached = planSignatureCache.get(plan);
  if (cached) return cached;

  const sections: string[] = [];
  const sectionIndexes = new Map<string, number>();
  const seenIds = new Set<string>();
  const modules = plan.modules.map(module => ({
    ...module,
    children: module.children.map(child => {
      const firstWithId = child.id && !seenIds.has(child.id);
      seenIds.add(child.id);
      if (child.kind !== 'lesson') return child;
      if (firstWithId) sectionIndexes.set(child.id, sections.length);
      sections.push(buildObjectSignature(child));
      return null;
    }),
  }));
  const signature = {
    structure: stringifySignaturePart({ ...plan, modules }),
    sectionIndexes,
    sections,
  };
  planSignatureCache.set(plan, signature);
  return signature;
};

export interface AutosaveSignature {
  workspace: string;
  activeSectionId: SignatureInput['activeSectionId'];
  plan: PlanSignature | null;
  acknowledgedSections?: Map<number, string>;
}

// Source identity is sufficient within one autosave session. Plan signatures share
// the serialization of lessons that retain their identity across edits.
export const buildAutosaveSignature = (snapshotLike: SignatureInput): AutosaveSignature => ({
  workspace: JSON.stringify({
    sourceRef: sourceIdentityToken(snapshotLike.source),
    documentAssets: buildSignaturePart(snapshotLike.documentAssets ?? null),
    documentIndex: buildSignaturePart(snapshotLike.documentIndex ?? null),
    isLearnMode: snapshotLike.isLearnMode,
    userProfile: buildSignaturePart(snapshotLike.userProfile),
    syllabus: buildSignaturePart(snapshotLike.syllabus),
    researchCoursePlan: buildSignaturePart(snapshotLike.researchCoursePlan ?? null),
    researchDossiersBySectionId: buildSignaturePart(snapshotLike.researchDossiersBySectionId ?? {}),
  }),
  activeSectionId: snapshotLike.activeSectionId,
  plan: snapshotLike.learningPlan ? buildPlanSignature(snapshotLike.learningPlan) : null,
});

const patchedSectionSignature = (section: string, patch: SectionPatch): string => {
  const lesson: Record<string, unknown> = JSON.parse(section);
  for (const [field, value] of Object.entries(patch)) {
    if (field !== 'sectionId' && value !== undefined) lesson[field] = value;
  }
  return stringifySignaturePart(lesson);
};

export const sameAutosaveSignature = (
  current: AutosaveSignature | null,
  baseline: AutosaveSignature | null,
  patch?: SectionPatch
): boolean => {
  if (current === baseline && !patch) return true;
  if (
    current?.workspace !== baseline?.workspace ||
    current?.activeSectionId !== baseline?.activeSectionId
  )
    return false;
  if (current?.plan?.structure !== baseline?.plan?.structure) return false;
  if (!current?.plan || !baseline?.plan) return true;
  const { plan, acknowledgedSections } = baseline;
  if (current.plan === plan && !acknowledgedSections && !patch) return true;

  const patchedIndex = patch && plan.sectionIndexes.get(patch.sectionId);
  return current.plan.sections.every((section, index) => {
    const saved = acknowledgedSections?.get(index) ?? plan.sections[index];
    const expected =
      patch && index === patchedIndex ? patchedSectionSignature(saved, patch) : saved;
    return (current.acknowledgedSections?.get(index) ?? section) === expected;
  });
};

/** Advances one saved section on the caller-owned baseline, leaving its shared plan intact. */
export const acknowledgeSectionPatch = (
  baseline: AutosaveSignature | null,
  patch: SectionPatch
): void => {
  const plan = baseline?.plan;
  const index = plan?.sectionIndexes.get(patch.sectionId);
  if (!baseline || !plan || index === undefined) return;
  baseline.acknowledgedSections ??= new Map();
  const sections = baseline.acknowledgedSections;
  const saved = sections.get(index) ?? plan.sections[index];
  sections.set(index, patchedSectionSignature(saved, patch));
};
