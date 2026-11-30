import { sliceSourceText } from '@shared/source/sourceTextSlice';
import type { GlobalModelConfig } from '../../../config/modelConfig.js';
import type { ProjectStore } from '../../../projects/persistence/types.js';
import {
  type ProjectSourceMaterial,
  readPreparedProjectPdfText,
  readProjectSourceMaterial,
} from '../../../services/sources/projectSourceText.js';
import { failPermanently } from '../../runtime/retryPolicy.js';
import type { DeepReadonly } from '../../shared/types.js';
import type { CoursePreparationState } from '../generation/courseGenerationWorkflowContract.js';

type CourseSourceDescriptor = CoursePreparationState['context']['sources'][number];
type CourseSourceState = Pick<CoursePreparationState, 'context' | 'projectRevision' | 'request'>;

export interface CourseSourceMaterial extends ProjectSourceMaterial {
  readonly descriptor: CourseSourceDescriptor;
}

type ReadSourceMaterial = typeof readProjectSourceMaterial;

const compareSourceNames = (left: CourseSourceMaterial, right: CourseSourceMaterial): number => {
  const normalizedLeft = left.descriptor.name.normalize('NFKC').toLowerCase();
  const normalizedRight = right.descriptor.name.normalize('NFKC').toLowerCase();
  if (normalizedLeft !== normalizedRight) return normalizedLeft < normalizedRight ? -1 : 1;
  return left.descriptor.name.localeCompare(right.descriptor.name);
};

export const sortCourseSourceMaterials = (
  materials: readonly CourseSourceMaterial[]
): CourseSourceMaterial[] => [...materials].sort(compareSourceNames);

const sampleSourceText = (text: string, maxChars: number): string => {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  const separator = '\n\n[…]\n\n';
  if (maxChars <= separator.length * 2 + 3) return sliceSourceText(text, 0, maxChars);
  const availableChars = maxChars - separator.length * 2;
  const partChars = Math.floor(availableChars / 3);
  const finalPartChars = availableChars - partChars * 2;
  const middleStart = Math.floor((text.length - partChars) / 2);
  return [
    sliceSourceText(text, 0, partChars),
    sliceSourceText(text, middleStart, middleStart + partChars),
    sliceSourceText(text, text.length - finalPartChars),
  ].join(separator);
};

const formatOutline = (material: CourseSourceMaterial): string => {
  const nodes = material.pdf?.outline ?? [];
  const lines: string[] = [];
  const appendNodes = (entries: typeof nodes): void => {
    for (const entry of entries) {
      const page = entry.page ? ` (pag. ${entry.page})` : '';
      lines.push(`${'  '.repeat(Math.max(0, entry.level - 1))}- ${entry.title}${page}`);
      appendNodes(entry.children);
    }
  };
  appendNodes(nodes);
  return lines.join('\n');
};

export const formatCourseSourceMaterials = (
  materials: readonly CourseSourceMaterial[],
  totalTextChars: number
): string => {
  const sorted = sortCourseSourceMaterials(materials);
  if (sorted.length === 0) return '';
  const baseTextChars = Math.floor(totalTextChars / sorted.length);
  const extraChars = totalTextChars % sorted.length;
  return sorted
    .map((material, index) => {
      const outline = formatOutline(material);
      const excerpt = sampleSourceText(material.text, baseTextChars + (index < extraChars ? 1 : 0));
      const outlineBlock = outline ? `<outline>\n${outline}\n</outline>\n` : '';
      const transcribedPages =
        material.pdf?.pages.filter(page => page.provenance).map(page => page.pageNumber) || [];
      const provenanceBlock = transcribedPages.length
        ? `<source-provenance>${JSON.stringify({ kind: 'vision-transcription', transcribedPages })}</source-provenance>\n`
        : '';
      return `<source id="${material.descriptor.id}" name="${material.descriptor.name}">
${outlineBlock}${provenanceBlock}<excerpt>
${excerpt}
</excerpt>
</source>`;
    })
    .join('\n\n');
};

export const createCourseSourceMaterialReader =
  ({
    loadProjectSources,
    loadProjectSourceById,
    loadProjectWithRevision,
    readSourceMaterial = readProjectSourceMaterial,
  }: {
    readonly loadProjectSources: ProjectStore['loadProjectSources'];
    readonly loadProjectSourceById: ProjectStore['loadProjectSourceById'];
    readonly loadProjectWithRevision: ProjectStore['loadProjectWithRevision'];
    readonly readSourceMaterial?: ReadSourceMaterial;
  }) =>
  async (
    state: CourseSourceState,
    signal?: AbortSignal,
    _models?: DeepReadonly<GlobalModelConfig>
  ): Promise<CourseSourceMaterial[]> => {
    signal?.throwIfAborted();
    const project = await loadProjectWithRevision(state.request.userId, state.request.projectId);
    if (project?.revision !== state.projectRevision) {
      throw failPermanently({
        code: 'course_source_changed',
        message: 'The course source changed after generation started.',
      });
    }

    const storedSources = await loadProjectSources(state.request.userId, state.request.projectId, {
      includeData: false,
    });
    const storedById = new Map(storedSources.map(source => [source.ref.id, source]));
    const materials: CourseSourceMaterial[] = [];
    for (const descriptor of state.context.sources) {
      signal?.throwIfAborted();
      const stored = storedById.get(descriptor.id);
      if (stored?.ref.hash !== descriptor.hash) {
        throw failPermanently({
          code: 'course_source_changed',
          message: 'The course source changed after generation started.',
        });
      }
      const pdf = readPreparedProjectPdfText(
        project.snapshot.source,
        descriptor.id,
        descriptor.hash
      );
      let material: ProjectSourceMaterial;
      if (pdf) material = { pdf, text: pdf.text };
      else {
        const file = await loadProjectSourceById(
          state.request.userId,
          state.request.projectId,
          descriptor.id
        );
        const currentProject = await loadProjectWithRevision(
          state.request.userId,
          state.request.projectId
        );
        if (!file || currentProject?.revision !== state.projectRevision)
          throw failPermanently({
            code: 'course_source_changed',
            message: 'The course source changed after generation started.',
          });
        material = await readSourceMaterial(file);
      }
      signal?.throwIfAborted();
      if (!material.text.trim()) {
        throw failPermanently({
          code: 'course_source_text_missing',
          message: 'The course source does not contain readable text.',
        });
      }
      materials.push({ ...material, descriptor });
    }
    return materials;
  };

export type ReadCourseSourceMaterials = ReturnType<typeof createCourseSourceMaterialReader>;
