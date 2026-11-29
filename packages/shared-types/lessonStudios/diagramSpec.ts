import * as z from 'zod';
import { isPlayableDrawing, WhiteboardDrawingSpecSchema } from './whiteboardDrawingSpec';
import { isPlayableWhiteboard } from './whiteboardPlan';
import { WhiteboardSpecSchema } from './whiteboardSpec';

export type { WhiteboardDraft as DiagramDraft } from './whiteboardSpec';
export const DiagramSpecSchema = z.discriminatedUnion('kind', [
  WhiteboardSpecSchema,
  WhiteboardDrawingSpecSchema,
]);
export type DiagramSpec = z.infer<typeof DiagramSpecSchema>;
export const DIAGRAM_STUDIO_ID = 'diagram';

export const isPlayableDiagram = (spec: DiagramSpec) =>
  spec.kind === 'drawing' ? isPlayableDrawing(spec) : isPlayableWhiteboard(spec);
