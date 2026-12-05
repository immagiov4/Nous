import { type ImageProvenance, ImageProvenanceSchema } from '../lesson/imageProvenance';
import type { PlaybackRange } from '../playback/lessonPlayback';
import { isLessonScene, type LessonScene } from '../playback/lessonScene';

export interface ProjectAssetRef {
  readonly byteSize: number;
  readonly hash: string;
  readonly id: string;
  readonly mediaType: string;
}

const PROJECT_ASSET_ID_PATTERN = /^[a-f0-9]{64}$/u;
const PROJECT_ASSET_PLACEHOLDER_PATTERN = /\{\{PROJECT_ASSET:([a-f0-9]{64})\}\}/gu;
const PROJECT_ASSET_PLACEHOLDER_PREFIX = '{{PROJECT_ASSET:';
const PROJECT_ASSET_PLACEHOLDER_SUFFIX = '}}';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const isProjectAssetId = (value: unknown): value is string =>
  typeof value === 'string' && PROJECT_ASSET_ID_PATTERN.test(value);

export const buildProjectAssetPlaceholder = (assetId: string): string =>
  `${PROJECT_ASSET_PLACEHOLDER_PREFIX}${assetId}${PROJECT_ASSET_PLACEHOLDER_SUFFIX}`;

export const normalizeProjectAssetMediaType = (value: string | null | undefined): string =>
  (value ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';

export const isValidProjectAssetRef = (value: unknown): value is ProjectAssetRef =>
  isRecord(value) &&
  Number.isSafeInteger(value.byteSize) &&
  (value.byteSize as number) >= 0 &&
  isProjectAssetId(value.hash) &&
  isProjectAssetId(value.id) &&
  typeof value.mediaType === 'string' &&
  Boolean(normalizeProjectAssetMediaType(value.mediaType));

export const projectAssetRefsMatch = (left: ProjectAssetRef, right: ProjectAssetRef): boolean =>
  left.byteSize === right.byteSize &&
  left.hash === right.hash &&
  left.id === right.id &&
  left.mediaType === right.mediaType;

export type ProjectAssetHtmlReferenceValidation =
  | {
      readonly reason: 'asset-reference-invalid' | 'placeholder-invalid';
      readonly valid: false;
    }
  | {
      readonly refsById: ReadonlyMap<string, ProjectAssetRef>;
      readonly valid: true;
    };

export const validateProjectAssetHtmlReferences = (
  code: string,
  embeddedAssets: readonly unknown[]
): ProjectAssetHtmlReferenceValidation => {
  const refsById = new Map<string, ProjectAssetRef>();
  for (const value of embeddedAssets) {
    if (!isValidProjectAssetRef(value)) {
      return { reason: 'asset-reference-invalid', valid: false };
    }
    const existing = refsById.get(value.id);
    if (existing && !projectAssetRefsMatch(existing, value)) {
      return { reason: 'asset-reference-invalid', valid: false };
    }
    refsById.set(value.id, value);
  }

  const placeholderIds = new Set(
    Array.from(code.matchAll(PROJECT_ASSET_PLACEHOLDER_PATTERN), match => match[1] ?? '')
  );
  const malformedPlaceholder = code
    .replaceAll(PROJECT_ASSET_PLACEHOLDER_PATTERN, '')
    .includes(PROJECT_ASSET_PLACEHOLDER_PREFIX);
  if (
    malformedPlaceholder ||
    placeholderIds.size !== refsById.size ||
    [...placeholderIds].some(id => !refsById.has(id))
  ) {
    return { reason: 'placeholder-invalid', valid: false };
  }
  return { refsById, valid: true };
};

export interface ProjectDocumentImageAsset {
  readonly asset: ProjectAssetRef;
  readonly caption?: string;
  readonly id: string;
  readonly intrinsicHeight?: number;
  readonly intrinsicWidth?: number;
  readonly pageNumber?: number;
  readonly sourceHash?: string;
  readonly sourceId?: string;
  readonly sourceOrder: number;
  readonly textAfter: string;
  readonly textBefore: string;
  readonly textCurrent?: string;
}

export type ProjectVisual =
  | {
      readonly asset: ProjectAssetRef;
      readonly kind: 'image';
      readonly provenance?: ImageProvenance;
    }
  | {
      readonly code: string;
      readonly embeddedAssets: readonly ProjectAssetRef[];
      readonly kind: 'html';
    }
  | {
      readonly kind: 'scene';
      readonly scene: LessonScene;
    }
  // Legacy kinds: still readable, never produced by new generation.
  | {
      readonly code: string;
      readonly kind: 'svg';
    }
  | {
      readonly code: string;
      readonly kind: 'mermaid';
    };

export function lessonSceneImageAsset(scene: LessonScene): ProjectAssetRef | undefined {
  const studio = scene.geometryStudio;
  if (scene.type === 'geometry' && studio?.id === 'image-annotate') return studio.asset;
  return undefined;
}

export interface ProjectLessonVisual {
  readonly altText?: string;
  readonly anchorHeading?: string;
  readonly createdAt: string;
  readonly id: string;
  readonly playbackPassage?: {
    readonly key: string;
    /** Narration offsets in older saved panels. */
    readonly range?: PlaybackRange;
    readonly sourceRange?: PlaybackPanelSourceRange;
  };
  readonly render: ProjectVisual;
  readonly slotId: string;
  readonly title?: string;
}

interface PlaybackSourcePosition {
  readonly sourceBlockIndex: number;
  readonly offset: number;
}

/** UTF-16 offsets in the authored content blocks, with an exclusive end. */
export interface PlaybackPanelSourceRange {
  readonly start: PlaybackSourcePosition;
  readonly end: PlaybackSourcePosition;
}

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

const isValidProjectVisual = (value: unknown): value is ProjectVisual => {
  if (!isRecord(value)) return false;
  if (value.kind === 'image') {
    return (
      isValidProjectAssetRef(value.asset) &&
      (value.provenance === undefined || ImageProvenanceSchema.safeParse(value.provenance).success)
    );
  }
  if (value.kind === 'html') {
    return (
      isNonEmptyString(value.code) &&
      Array.isArray(value.embeddedAssets) &&
      validateProjectAssetHtmlReferences(value.code, value.embeddedAssets).valid
    );
  }
  if (value.kind === 'scene') return isLessonScene(value.scene);
  return (value.kind === 'mermaid' || value.kind === 'svg') && isNonEmptyString(value.code);
};

const isOptionalNonEmptyString = (value: unknown): boolean =>
  value === undefined || isNonEmptyString(value);

const isSourcePosition = (value: unknown): value is PlaybackSourcePosition =>
  isRecord(value) &&
  typeof value.sourceBlockIndex === 'number' &&
  Number.isSafeInteger(value.sourceBlockIndex) &&
  value.sourceBlockIndex >= 0 &&
  typeof value.offset === 'number' &&
  Number.isSafeInteger(value.offset) &&
  value.offset >= 0;

const isSourceRange = (value: unknown): boolean =>
  isRecord(value) &&
  isSourcePosition(value.start) &&
  isSourcePosition(value.end) &&
  (value.start.sourceBlockIndex < value.end.sourceBlockIndex ||
    (value.start.sourceBlockIndex === value.end.sourceBlockIndex &&
      value.start.offset <= value.end.offset));

const isPlaybackPassage = (value: unknown): boolean =>
  isRecord(value) &&
  isProjectAssetId(value.key) &&
  (value.sourceRange === undefined ||
    (value.range === undefined && isSourceRange(value.sourceRange))) &&
  (value.range === undefined ||
    (isRecord(value.range) &&
      typeof value.range.start === 'number' &&
      Number.isSafeInteger(value.range.start) &&
      typeof value.range.end === 'number' &&
      Number.isSafeInteger(value.range.end) &&
      value.range.start >= 0 &&
      value.range.end > value.range.start));

export const isValidProjectLessonVisual = (value: unknown): value is ProjectLessonVisual =>
  isRecord(value) &&
  isNonEmptyString(value.createdAt) &&
  isNonEmptyString(value.id) &&
  (value.playbackPassage === undefined || isPlaybackPassage(value.playbackPassage)) &&
  isValidProjectVisual(value.render) &&
  isNonEmptyString(value.slotId) &&
  isOptionalNonEmptyString(value.altText) &&
  isOptionalNonEmptyString(value.anchorHeading) &&
  isOptionalNonEmptyString(value.title);
