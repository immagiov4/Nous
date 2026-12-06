import type { PlaybackAudio } from '@shared/playback/lessonPlayback';

import { getResolvedGlobalModelConfig } from '../../config/modelConfig.js';
import type { WorkflowSubstageDiagnostics } from '../../workflows/diagnostics/workflowSubstageDiagnostics.js';
import { failPermanently } from '../../workflows/runtime/retryPolicy.js';
import { encodeSpeechAudio } from '../speech/speechAudio.js';
import { normalizeSpeechText, synthesizeSpeech } from '../speech/speechPreparation.js';
import { MAX_TTS_TEXT_CHARS } from '../speech/ttsClient.js';

export type PreparedPlaybackAudio = Omit<PlaybackAudio, 'asset'> & {
  readonly bytes: Uint8Array;
  readonly mediaType: 'audio/mpeg';
};

/** Reject oversized speech before either audio or visual provider work can begin. */
export const validatePlaybackText = (text: string): void => {
  if (text.length > MAX_TTS_TEXT_CHARS) {
    throw failPermanently({
      code: 'lesson_playback_text_too_long',
      message: 'Playback text exceeds the speech request limit.',
    });
  }
};

/** Prepares one utterance as mono MP3 using the shared speech encoder settings. */
export const preparePlaybackAudio = async ({
  text,
  voice,
  signal,
  model: requestedModel,
  diagnostics,
}: {
  readonly diagnostics?: WorkflowSubstageDiagnostics;
  readonly model?: string;
  readonly text: string;
  readonly voice: string;
  readonly signal: AbortSignal;
}): Promise<PreparedPlaybackAudio> => {
  signal.throwIfAborted();
  validatePlaybackText(text);
  const model = requestedModel ?? (await getResolvedGlobalModelConfig()).ttsModel;
  signal.throwIfAborted();
  diagnostics?.observePlayback?.({ spokenCharacters: normalizeSpeechText(text).length });
  const requestAudio = () => synthesizeSpeech({ model, signal, text, voice });
  const audio = await (diagnostics?.run('playback-tts', requestAudio) ?? requestAudio());
  signal.throwIfAborted();
  const encode = () => encodeSpeechAudio(audio, signal);
  const prepared = await (diagnostics?.run('playback-encoding', encode) ?? encode());
  signal.throwIfAborted();
  diagnostics?.observePlayback?.({ spokenSeconds: prepared.durationSeconds });
  return {
    ...prepared,
    mediaType: 'audio/mpeg',
    model: audio.model,
    voice: audio.voice,
  };
};
