import * as z from 'zod';
import {
  studioCueOffset,
  studioCueStartsWord,
  studioNarrationDuration,
  studioReaderCues,
} from '../playback/lessonSceneAnimation';
import { ProjectAssetRefSchema } from '../project/projectAssetRefSchema';
import { AlgorithmDataSchema } from './algorithm';
import { DIAGRAM_STUDIO_ID, DiagramSpecSchema, isPlayableDiagram } from './diagramSpec';
import { checkFunctionPlotSpec, FunctionPlotSpecSchema } from './functionPlotSpec';
import {
  checkGraphSpec,
  GraphSpecSchema,
  PreBankGraphSpecSchema,
  PrePrimGraphSpecSchema,
} from './graphSpec';
import {
  CommonsImageAnnotateStoredSpecSchema,
  ImageAnnotateStoredSpecSchema,
  isValidImageAnnotation,
  NonemptyImageAnnotationBeatsSchema,
} from './imageAnnotateSpec';
import { checkMusicSpec, MusicSpecSchema } from './musicSpec';
import { checkPlaneSpec, PlaneSpecSchema } from './planeSpec';
import { checkSpace3dSpec, Space3dSpecSchema } from './space3dSpec';
import { validateStudioCues } from './studioCueValidation';
import { checkTrajectoriesSpec, TrajectoriesSpecSchema } from './trajectoriesSpec';

const { studio: _algorithm, ...narratedShape } = AlgorithmDataSchema.shape;
const initialGeometryStudios = [
  z.object({ id: z.literal('graph'), spec: PrePrimGraphSpecSchema }),
  z.object({ id: z.literal('function-plot'), spec: FunctionPlotSpecSchema }),
  z.object({ id: z.literal('plane'), spec: PlaneSpecSchema }),
  z.object({ id: z.literal('trajectories'), spec: TrajectoriesSpecSchema }),
] as const;
export const InitialGeometryStudioSchema = z.discriminatedUnion('id', initialGeometryStudios);
export const Space3dGeometryStudioSchema = z.discriminatedUnion('id', [
  ...initialGeometryStudios,
  z.object({ id: z.literal('space-3d'), spec: Space3dSpecSchema }),
]);

const commonsImageStudio = z.object({
  id: z.literal('image-annotate'),
  spec: CommonsImageAnnotateStoredSpecSchema,
  asset: ProjectAssetRefSchema.extend({
    id: z.string().regex(/^[a-f0-9]{64}$/u),
    hash: z.string().regex(/^[a-f0-9]{64}$/u),
    mediaType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
  }),
});
export const ImageAnnotationGeometryStudioSchema = z.discriminatedUnion('id', [
  ...Space3dGeometryStudioSchema.options,
  commonsImageStudio,
]);

const musicStudio = z.object({ id: z.literal('music'), spec: MusicSpecSchema });
const graphStudio = initialGeometryStudios[0].extend({ spec: GraphSpecSchema });
const preBankGraphStudio = initialGeometryStudios[0].extend({ spec: PreBankGraphSpecSchema });
const [, ...spaceAndPlaneStudios] = Space3dGeometryStudioSchema.options;
const [, ...imageAndPlaneStudios] = ImageAnnotationGeometryStudioSchema.options;
export const PrePrimGeometrySelectionSchema = z.discriminatedUnion('id', [
  ...Space3dGeometryStudioSchema.options,
  musicStudio,
]);
export const GeometrySelectionSchema = z.discriminatedUnion('id', [
  preBankGraphStudio,
  ...spaceAndPlaneStudios,
  musicStudio,
]);
export const PrePrimGeometryStudioSchema = z.discriminatedUnion('id', [
  ...ImageAnnotationGeometryStudioSchema.options,
  musicStudio,
]);
export const PreBankGeometryStudioSchema = z.discriminatedUnion('id', [
  preBankGraphStudio,
  ...imageAndPlaneStudios,
  musicStudio,
]);
export const PreDiagramGeometryStudioSchema = z.discriminatedUnion('id', [
  graphStudio,
  ...imageAndPlaneStudios,
  musicStudio,
]);
const diagramStudio = z.object({ id: z.literal(DIAGRAM_STUDIO_ID), spec: DiagramSpecSchema });
export const CommonsGeometryStudioSchema = z.discriminatedUnion('id', [
  ...PreDiagramGeometryStudioSchema.options,
  diagramStudio,
]);
const currentImageStudio = commonsImageStudio.extend({ spec: ImageAnnotateStoredSpecSchema });
const frozenImageStudio = currentImageStudio.extend({
  spec: ImageAnnotateStoredSpecSchema.extend({ beats: NonemptyImageAnnotationBeatsSchema }),
});
const GeometryStudioSchema = z.discriminatedUnion('id', [
  graphStudio,
  ...spaceAndPlaneStudios,
  currentImageStudio,
  musicStudio,
  diagramStudio,
]);
export const NonemptyAnnotationGeometryStudioSchema = z.discriminatedUnion('id', [
  graphStudio,
  ...spaceAndPlaneStudios,
  frozenImageStudio,
  musicStudio,
  diagramStudio,
]);

export const supportsStaticImageAnnotations = (schema: typeof GeometryStudioSchema | undefined) =>
  schema?.options.some(studio => studio.shape.spec === ImageAnnotateStoredSpecSchema) ?? false;
export type GeometryStudioId = z.infer<typeof GeometryStudioSchema>['id'];

export const GeometryDataSchema = z.object({
  ...narratedShape,
  geometryStudio: GeometryStudioSchema,
});

function checkDiagramSpec(
  spec: z.infer<typeof DiagramSpecSchema>,
  data: z.infer<typeof GeometryDataSchema>
) {
  if (!isPlayableDiagram(spec)) throw new Error('Invalid diagram references or beats.');
  const invalidCue = data.studioCues.some(
    cue => !studioCueStartsWord(data.narration, studioCueOffset(data.narration, cue))
  );
  if (invalidCue) throw new Error('Each diagram cue must start on a spoken word.');
  const lastCue = studioReaderCues(data).at(-1);
  if (lastCue !== undefined && lastCue >= studioNarrationDuration(data))
    throw new Error('Every diagram cue needs time to play.');
}

export function findGeometryProblems(scene: unknown, narration?: string): string[] {
  const data = GeometryDataSchema.parse(scene);
  const { geometryStudio } = data;
  const beats =
    geometryStudio.id === 'function-plot'
      ? geometryStudio.spec.keyframes
      : geometryStudio.spec.beats;
  const sharedCues =
    geometryStudio.id === DIAGRAM_STUDIO_ID && geometryStudio.spec.kind === 'whiteboard';
  return validateStudioCues(data, {
    beatCount: beats.length,
    narration,
    distinctTimes: !sharedCues,
    sharedCues,
    checkSpec() {
      if (geometryStudio.id === 'graph') checkGraphSpec(geometryStudio.spec);
      if (geometryStudio.id === DIAGRAM_STUDIO_ID) checkDiagramSpec(geometryStudio.spec, data);
      if (geometryStudio.id === 'function-plot') checkFunctionPlotSpec(geometryStudio.spec);
      if (geometryStudio.id === 'plane') checkPlaneSpec(geometryStudio.spec);
      if (geometryStudio.id === 'music') checkMusicSpec(geometryStudio.spec);
      if (geometryStudio.id === 'space-3d') checkSpace3dSpec(geometryStudio.spec);
      if (geometryStudio.id === 'trajectories') checkTrajectoriesSpec(geometryStudio.spec);
      if (geometryStudio.id === 'image-annotate' && !isValidImageAnnotation(geometryStudio.spec))
        throw new Error('Invalid image annotations.');
    },
  });
}
