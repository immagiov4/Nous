import {
  PLAYBACK_DECISION_HEADER,
  PlaybackDecisionSchema,
  PlaybackStallSchema,
} from '@shared/playback/lessonPlaybackObservations';
import { Router } from 'express';
import * as z from 'zod';

import { getCurrentUser } from '../../auth/currentUser.js';
import {
  type LessonPlaybackApi,
  LessonPlaybackStaleError,
  LessonPlaybackTargetError,
  LessonPlaybackVoiceError,
} from '../../workflows/playback/lessonPlaybackApi.js';
import { createWorkflowAsyncRoute } from '../workflow/workflows.js';

const targetSchema = z.object({
  projectId: z.string().trim().min(1),
  sectionId: z.string().trim().min(1),
});
const prepareParametersSchema = targetSchema.extend({ blockId: z.string().trim().min(1) });
const prepareBodySchema = z
  .object({
    lessonKey: z.string().length(64),
    voice: z.string().trim().min(1),
    visualOnly: z.boolean().optional(),
  })
  .strict();
const INVALID_REQUEST = {
  success: false,
  code: 'lesson_playback_request_invalid',
  error: 'Richiesta di ascolto non valida.',
};

function readDecision(header: string | undefined) {
  if (!header) return undefined;
  try {
    return PlaybackDecisionSchema.safeParse(JSON.parse(header)).data;
  } catch {
    return undefined;
  }
}

export const createLessonPlaybackRouter = (api: LessonPlaybackApi): Router => {
  const router = Router();
  const asyncRoute = createWorkflowAsyncRoute((response, error) => {
    if (error instanceof LessonPlaybackVoiceError) {
      response.status(400).json(INVALID_REQUEST);
      return true;
    }
    if (error instanceof LessonPlaybackTargetError) {
      response
        .status(404)
        .json({ success: false, code: 'lesson_playback_not_found', error: 'Lezione non trovata.' });
      return true;
    }
    if (error instanceof LessonPlaybackStaleError) {
      response.status(409).json({
        success: false,
        code: 'lesson_playback_stale',
        error: 'La lezione è cambiata. Riaprila per ascoltarla.',
      });
      return true;
    }
    return false;
  });
  router.get(
    '/:projectId/sections/:sectionId/playback',
    asyncRoute(async (request, response) => {
      response.setHeader('Cache-Control', 'private, no-store');
      const params = targetSchema.safeParse(request.params);
      if (!params.success) return response.status(400).json(INVALID_REQUEST);
      return response.json(await api.get({ ...params.data, userId: getCurrentUser(request).id }));
    })
  );
  router.post(
    '/:projectId/sections/:sectionId/playback/stalls',
    asyncRoute(async (request, response) => {
      const params = targetSchema.safeParse(request.params);
      const body = PlaybackStallSchema.safeParse(request.body);
      if (!params.success || !body.success) return response.status(400).json(INVALID_REQUEST);
      await api.reportStall({ ...params.data, ...body.data, userId: getCurrentUser(request).id });
      return response.status(204).end();
    })
  );
  router.post(
    '/:projectId/sections/:sectionId/playback/blocks/:blockId/prepare',
    asyncRoute(async (request, response) => {
      response.setHeader('Cache-Control', 'private, no-store');
      const params = prepareParametersSchema.safeParse(request.params);
      const body = prepareBodySchema.safeParse(request.body);
      if (!params.success || !body.success) return response.status(400).json(INVALID_REQUEST);
      const user = getCurrentUser(request);
      const result = await api.prepare({
        ...params.data,
        ...body.data,
        decision: readDecision(request.get(PLAYBACK_DECISION_HEADER)),
        userId: user.id,
        ...(user.modelProfileId === undefined ? {} : { modelProfileId: user.modelProfileId }),
        ...(user.aiProvider === undefined ? {} : { aiProvider: user.aiProvider }),
        ...(user.aiProviderOverrides === undefined
          ? {}
          : { aiProviderOverrides: user.aiProviderOverrides }),
      });
      return response.status('block' in result ? 200 : 202).json(result);
    })
  );
  return router;
};
