import { ImageProvenanceSchema } from '../lesson/imageProvenance';
import {
  buildLearningArtifactId,
  isLearningArtifactKind,
  LEARNING_ARTIFACT_ID_SEPARATOR,
  type LearningArtifactKind,
} from '../lesson/learningArtifact';
import { playbackSceneImageAssets } from '../playback/lessonPlayback';
import { isValidLessonPlayback } from '../playback/lessonPlaybackSchema';
import { isLessonScene } from '../playback/lessonScene';
import {
  buildProjectAssetPlaceholder,
  isProjectAssetId,
  isValidProjectAssetRef,
  lessonSceneImageAsset,
  type ProjectAssetRef,
  projectAssetRefsMatch,
  validateProjectAssetHtmlReferences,
} from './projectAsset';

const PROJECT_ASSET_IMPORT_ID_VERSION = 'project-asset-import-v1';

export class InvalidProjectBackupAssetError extends Error {
  constructor() {
    super('Project backup contains invalid asset references.');
    this.name = 'InvalidProjectBackupAssetError';
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isUnambiguousArtifactScopeId = (value: unknown): value is string =>
  typeof value === 'string' &&
  Boolean(value) &&
  value === value.trim() &&
  !value.includes(LEARNING_ARTIFACT_ID_SEPARATOR);

export const assertValidProjectArtifactScope = (project: unknown): void => {
  if (!isRecord(project) || !isUnambiguousArtifactScopeId(project.id)) {
    throw new InvalidProjectBackupAssetError();
  }
};

const readAssetRef = (value: unknown): ProjectAssetRef => {
  if (!isValidProjectAssetRef(value)) {
    throw new InvalidProjectBackupAssetError();
  }
  return {
    byteSize: value.byteSize,
    hash: value.hash,
    id: value.id,
    mediaType: value.mediaType,
  };
};

const readRasterRef = (render: Record<string, unknown>): ProjectAssetRef => {
  if (
    render.provenance !== undefined &&
    !ImageProvenanceSchema.safeParse(render.provenance).success
  ) {
    throw new InvalidProjectBackupAssetError();
  }
  return readAssetRef(render.asset);
};

const collectRenderRefs = (visual: unknown): ProjectAssetRef[] => {
  if (!isRecord(visual) || visual.render === undefined) return [];
  if (!isRecord(visual.render)) throw new InvalidProjectBackupAssetError();
  if (visual.render.kind === 'image') return [readRasterRef(visual.render)];
  if (visual.render.kind === 'html') {
    if (typeof visual.render.code !== 'string' || !Array.isArray(visual.render.embeddedAssets)) {
      throw new InvalidProjectBackupAssetError();
    }
    const refs = visual.render.embeddedAssets.map(readAssetRef);
    if (!validateProjectAssetHtmlReferences(visual.render.code, refs).valid) {
      throw new InvalidProjectBackupAssetError();
    }
    return refs;
  }
  if (visual.render.kind === 'scene') {
    if (!isLessonScene(visual.render.scene)) throw new InvalidProjectBackupAssetError();
    const ref = lessonSceneImageAsset(visual.render.scene);
    return ref ? [readAssetRef(ref)] : [];
  }
  if (visual.render.kind === 'mermaid' || visual.render.kind === 'svg') return [];
  throw new InvalidProjectBackupAssetError();
};

const readProjectSections = (project: Record<string, unknown>): Record<string, unknown>[] => {
  if (!isRecord(project.learningPlan)) return [];
  const directSections = Array.isArray(project.learningPlan.sections)
    ? project.learningPlan.sections.filter(isRecord)
    : [];
  const moduleSections = Array.isArray(project.learningPlan.modules)
    ? project.learningPlan.modules
        .filter(isRecord)
        .flatMap(module => (Array.isArray(module.children) ? module.children.filter(isRecord) : []))
    : [];
  return [...moduleSections, ...directSections];
};

/** Prepared playback can be regenerated and does not belong in portable backups. */
export const omitProjectPlayback = <T>(project: T): T => {
  const portable = structuredClone(project);
  if (!isRecord(portable)) throw new InvalidProjectBackupAssetError();
  for (const section of readProjectSections(portable)) {
    delete section.playback;
  }
  return portable;
};

const collectStructuredPdfRefs = (project: Record<string, unknown>): ProjectAssetRef[] => {
  if (!isRecord(project.documentAssets) || !Array.isArray(project.documentAssets.usedImages)) {
    return [];
  }
  return project.documentAssets.usedImages.flatMap(image =>
    isRecord(image) && image.asset !== undefined ? [readAssetRef(image.asset)] : []
  );
};

const playbackBlocks = (section: Record<string, unknown>) => {
  if (section.playback === undefined) return [];
  if (!isValidLessonPlayback(section.playback)) throw new InvalidProjectBackupAssetError();
  return section.playback.blocks;
};

export const collectProjectAssetReferences = (project: unknown): readonly ProjectAssetRef[] => {
  if (!isRecord(project)) throw new InvalidProjectBackupAssetError();
  const refs = [
    ...readProjectSections(project).flatMap(section =>
      playbackBlocks(section).flatMap(block => [
        ...block.audio.map(audio => readAssetRef(audio.asset)),
        ...playbackSceneImageAssets(block.prepared).map(readAssetRef),
      ])
    ),
    ...readProjectSections(project).flatMap(section =>
      Array.isArray(section.generatedVisuals)
        ? section.generatedVisuals.flatMap(collectRenderRefs)
        : []
    ),
    ...collectStructuredPdfRefs(project),
  ];
  const refsById = new Map<string, ProjectAssetRef>();
  for (const ref of refs) {
    const existing = refsById.get(ref.id);
    if (existing && !projectAssetRefsMatch(existing, ref)) {
      throw new InvalidProjectBackupAssetError();
    }
    refsById.set(ref.id, ref);
  }
  return Object.freeze(
    [...refsById.values()].sort((left, right) => left.id.localeCompare(right.id))
  );
};

const readReplacementId = (idMap: ReadonlyMap<string, string>, sourceId: string): string => {
  const replacement = idMap.get(sourceId);
  if (!isProjectAssetId(replacement)) {
    throw new InvalidProjectBackupAssetError();
  }
  return replacement;
};

const remapRef = (value: unknown, idMap: ReadonlyMap<string, string>): ProjectAssetRef => {
  const ref = readAssetRef(value);
  return { ...ref, id: readReplacementId(idMap, ref.id) };
};

const remapVisual = (visual: Record<string, unknown>, idMap: ReadonlyMap<string, string>): void => {
  if (visual.render === undefined) return;
  if (!isRecord(visual.render)) throw new InvalidProjectBackupAssetError();
  if (visual.render.kind === 'image') {
    visual.render.asset = remapRef(visual.render.asset, idMap);
    return;
  }
  if (visual.render.kind === 'html') {
    const sourceRefs = collectRenderRefs(visual);
    if (typeof visual.render.code !== 'string') throw new InvalidProjectBackupAssetError();
    let code = visual.render.code;
    for (const sourceRef of sourceRefs) {
      const replacementId = readReplacementId(idMap, sourceRef.id);
      code = code
        .split(buildProjectAssetPlaceholder(sourceRef.id))
        .join(buildProjectAssetPlaceholder(replacementId));
    }
    visual.render.code = code;
    visual.render.embeddedAssets = sourceRefs.map(ref => remapRef(ref, idMap));
    collectRenderRefs(visual);
    return;
  }
  if (visual.render.kind === 'scene') {
    visual.render.scene = remapScene(visual.render.scene, idMap);
    return;
  }
  if (visual.render.kind !== 'mermaid' && visual.render.kind !== 'svg') {
    throw new InvalidProjectBackupAssetError();
  }
};

function remapScene(scene: unknown, idMap: ReadonlyMap<string, string>) {
  if (!isLessonScene(scene)) throw new InvalidProjectBackupAssetError();
  if (scene.type !== 'geometry' || scene.geometryStudio?.id !== 'image-annotate') return scene;
  const studio = scene.geometryStudio;
  return { ...scene, geometryStudio: { ...studio, asset: remapRef(studio.asset, idMap) } };
}

const remapDocumentAssetReferences = (
  project: Record<string, unknown>,
  idMap: ReadonlyMap<string, string>
): void => {
  if (!isRecord(project.documentAssets) || !Array.isArray(project.documentAssets.usedImages)) {
    return;
  }
  for (const image of project.documentAssets.usedImages) {
    if (isRecord(image) && image.asset !== undefined) {
      image.asset = remapRef(image.asset, idMap);
    }
  }
};

const isProjectScopedAnnotationArtifactRef = (
  value: unknown
): value is Record<string, unknown> & {
  artifactId: string;
  kind: LearningArtifactKind;
} => isRecord(value) && typeof value.artifactId === 'string' && isLearningArtifactKind(value.kind);

const addOwnedArtifactId = ({
  artifactId,
  artifactIds,
  kind,
  lessonId,
  sourceProjectId,
  targetProjectId,
}: {
  artifactId: string;
  artifactIds: Map<string, string>;
  kind: LearningArtifactKind;
  lessonId: string;
  sourceProjectId: string;
  targetProjectId: string;
}): void => {
  const identity = { artifactId, kind, lessonId };
  artifactIds.set(
    buildLearningArtifactId({ ...identity, projectId: sourceProjectId }),
    buildLearningArtifactId({ ...identity, projectId: targetProjectId })
  );
};

interface OwnedArtifactScope {
  artifactIds: Map<string, string>;
  lessonId: string;
  sourceProjectId: string;
  targetProjectId: string;
}

const addGeneratedVisualArtifactIds = (
  section: Record<string, unknown>,
  scope: OwnedArtifactScope
): void => {
  if (!Array.isArray(section.generatedVisuals)) return;
  for (const visual of section.generatedVisuals) {
    if (!isRecord(visual) || typeof visual.id !== 'string') continue;
    addOwnedArtifactId({ ...scope, artifactId: visual.id, kind: 'generated-visual' });
  }
};

const addPdfImageArtifactIds = (
  section: Record<string, unknown>,
  pdfImageIds: ReadonlySet<string>,
  scope: OwnedArtifactScope
): void => {
  if (!Array.isArray(section.imageRefs)) return;
  for (const imageRef of section.imageRefs) {
    if (
      !isRecord(imageRef) ||
      typeof imageRef.assetId !== 'string' ||
      !pdfImageIds.has(imageRef.assetId)
    ) {
      continue;
    }
    addOwnedArtifactId({ ...scope, artifactId: imageRef.assetId, kind: 'pdf-image' });
  }
};

const buildOwnedAnnotationArtifactIdMap = (
  project: Record<string, unknown>,
  sourceProjectId: string,
  targetProjectId: string
): ReadonlyMap<string, string> => {
  const artifactIds = new Map<string, string>();
  const pdfImageIds = new Set(
    isRecord(project.documentAssets) && Array.isArray(project.documentAssets.usedImages)
      ? project.documentAssets.usedImages.flatMap(image =>
          isRecord(image) && typeof image.id === 'string' ? [image.id] : []
        )
      : []
  );
  for (const section of readProjectSections(project)) {
    if (section.kind === 'exercise') continue;
    if (typeof section.id !== 'string') continue;
    if (!isUnambiguousArtifactScopeId(section.id)) {
      throw new InvalidProjectBackupAssetError();
    }
    const scope = {
      artifactIds,
      lessonId: section.id,
      sourceProjectId,
      targetProjectId,
    };
    addGeneratedVisualArtifactIds(section, scope);
    addPdfImageArtifactIds(section, pdfImageIds, scope);
  }
  return artifactIds;
};

const remapAnnotationArtifactReferences = (
  project: Record<string, unknown>,
  sourceProjectId: string,
  targetProjectId: string
): void => {
  const sections = readProjectSections(project);
  const artifactIds = buildOwnedAnnotationArtifactIdMap(project, sourceProjectId, targetProjectId);
  for (const section of sections) {
    if (!Array.isArray(section.annotations)) continue;
    for (const annotation of section.annotations) {
      if (!isRecord(annotation) || !Array.isArray(annotation.artifactRefs)) continue;
      for (const artifactRef of annotation.artifactRefs) {
        if (!isProjectScopedAnnotationArtifactRef(artifactRef)) continue;
        artifactRef.artifactId = artifactIds.get(artifactRef.artifactId) ?? artifactRef.artifactId;
      }
    }
  }
};

export const remapProjectAssetReferences = <T>(
  project: T,
  idMap: ReadonlyMap<string, string>,
  targetProjectId?: string
): T => {
  collectProjectAssetReferences(project);
  const remapped = structuredClone(project);
  if (!isRecord(remapped)) throw new InvalidProjectBackupAssetError();
  const remappedProject: Record<string, unknown> = remapped;
  if (targetProjectId !== undefined) {
    if (
      !isUnambiguousArtifactScopeId(remappedProject.id) ||
      !isUnambiguousArtifactScopeId(targetProjectId)
    ) {
      throw new InvalidProjectBackupAssetError();
    }
    remapAnnotationArtifactReferences(remappedProject, remappedProject.id, targetProjectId);
    remappedProject.id = targetProjectId;
  }
  for (const section of readProjectSections(remappedProject)) {
    if (section.playback !== undefined) {
      section.playback = {
        ...(section.playback as Record<string, unknown>),
        blocks: playbackBlocks(section).map(block => ({
          ...block,
          audio: block.audio.map(audio => ({ ...audio, asset: remapRef(audio.asset, idMap) })),
          ...(block.prepared && {
            prepared: {
              ...block.prepared,
              ...(block.prepared.scene && { scene: remapScene(block.prepared.scene, idMap) }),
              ...(block.prepared.sections && {
                sections: block.prepared.sections.map(section => ({
                  ...section,
                  scene: remapScene(section.scene, idMap),
                })),
              }),
            },
          }),
        })),
      };
    }
    if (!Array.isArray(section.generatedVisuals)) continue;
    for (const visual of section.generatedVisuals) {
      if (!isRecord(visual)) continue;
      remapVisual(visual, idMap);
    }
  }
  remapDocumentAssetReferences(remappedProject, idMap);
  collectProjectAssetReferences(remappedProject);
  return remapped as T;
};

const sha256 = async (value: string): Promise<string> => {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
};

export const buildImportedProjectAssetIdentity = async (input: {
  contentHash: string;
  projectId: string;
  sourceAssetId: string;
  userId: string;
}): Promise<{ id: string; objectPath: string }> => {
  if (
    !isProjectAssetId(input.contentHash) ||
    !isProjectAssetId(input.sourceAssetId) ||
    !input.projectId.trim() ||
    !input.userId.trim()
  ) {
    throw new InvalidProjectBackupAssetError();
  }
  const id = await sha256(
    JSON.stringify([
      PROJECT_ASSET_IMPORT_ID_VERSION,
      input.userId.trim(),
      input.projectId.trim(),
      input.sourceAssetId,
      input.contentHash,
    ])
  );
  return {
    id,
    objectPath: [
      'users',
      input.userId.trim(),
      'projects',
      await sha256(input.projectId.trim()),
      'assets',
      'archive',
      id,
      input.contentHash,
    ].join('/'),
  };
};
