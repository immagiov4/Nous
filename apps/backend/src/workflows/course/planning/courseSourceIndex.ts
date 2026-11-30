import { PDF_TEXT_SOURCE_CHUNK_CHARS } from '@shared/pdf/pdfDocumentPolicy';
import { buildPdfTextIndex } from '@shared/pdf/pdfTextIndex';
import { sourceTextEndOffset } from '@shared/source/sourceTextSlice';
import type { CourseDocumentIndex } from '../generation/courseGenerationWorkflowContract.js';
import { type CourseSourceMaterial, sortCourseSourceMaterials } from './courseGenerationSources.js';

const buildTextSourceIndex = (
  material: CourseSourceMaterial,
  now: () => string
): CourseDocumentIndex => {
  const chunks: CourseDocumentIndex['chunks'] = [];
  for (let offset = 0; offset < material.text.length; ) {
    const startOffset = offset;
    const endOffset = sourceTextEndOffset(material.text, offset + PDF_TEXT_SOURCE_CHUNK_CHARS);
    const text = material.text.slice(startOffset, endOffset).trim();
    offset = endOffset;
    if (!text) continue;
    chunks.push({
      endOffset,
      headingPath: [material.descriptor.name],
      id: `${material.descriptor.id}:chunk-${String(chunks.length + 1).padStart(3, '0')}`,
      sequence: chunks.length,
      sourceId: material.descriptor.id,
      startOffset,
      text,
    });
  }
  return {
    chunks,
    documentTitle: material.descriptor.name,
    kind: 'pdf-text-index',
    parsedAt: now(),
    sourceHash: material.descriptor.hash,
    sourceIds: [material.descriptor.id],
  };
};

const buildSourceIndex = (
  material: CourseSourceMaterial,
  now: () => string
): CourseDocumentIndex => {
  if (!material.pdf) return buildTextSourceIndex(material, now);
  const index = buildPdfTextIndex(
    material.text,
    material.descriptor.hash,
    material.descriptor.name,
    material.pdf.pages,
    material.descriptor.id,
    now
  );
  return {
    ...index,
    pageCount: material.pdf.pageCount ?? index.pageCount,
  };
};

export const buildCourseDocumentIndex = (
  materials: readonly CourseSourceMaterial[],
  now: () => string
): CourseDocumentIndex | null => {
  const sources = sortCourseSourceMaterials(materials).map(material => ({
    index: buildSourceIndex(material, now),
    material,
  }));
  if (sources.length === 0) return null;
  if (sources.length === 1) return sources[0].index;
  const chunks = sources.flatMap(({ index, material }) =>
    index.chunks.map(chunk => ({
      ...chunk,
      headingPath:
        chunk.headingPath[0] === material.descriptor.name
          ? chunk.headingPath
          : [material.descriptor.name, ...chunk.headingPath],
    }))
  );
  return {
    chunks: chunks.map((chunk, sequence) => ({ ...chunk, sequence })),
    documentTitle: sources.map(({ material }) => material.descriptor.name).join(', '),
    kind: 'pdf-text-index',
    parsedAt: now(),
    sourceHash: sources.map(({ material }) => material.descriptor.hash).join(':'),
    sourceIds: sources.map(({ material }) => material.descriptor.id),
  };
};
