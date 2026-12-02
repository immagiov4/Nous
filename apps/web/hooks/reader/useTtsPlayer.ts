import {
  type LessonPlaybackBlock,
  type PlaybackContentBlock,
  resolvePlaybackNarration,
  segmentLessonPlayback,
} from '@shared/playback/lessonPlayback';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { translateUiMessage as t } from '../../i18n/uiMessages.ts';
import {
  DEFAULT_TTS_MODEL,
  DEFAULT_TTS_VOICE,
  DEFAULT_VOICE_OPTIONS,
} from '../../services/audio/voiceProfile';
import * as OpenRouterService from '../../services/openrouter';
import { TtsRequestError } from '../../services/openrouter/speech/ttsClient';
import type { AudioChunk, AudioState, TtsModelSummary, VoiceProfileId } from '../../types';
import { projectReadableSpeech } from '../../utils/reader/readingText';

const CHUNK_LABEL_MAX_CHARACTERS = 72;
const CHUNK_CROSSFADE_SECONDS = 0.035;
const TTS_GENERATION_MAX_RETRIES = 1;
const TTS_GENERATION_RETRY_DELAY_MS = 750;
const DEBUG_TTS_PLAYER = false;

const isRetryableTtsError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object' || !('status' in error)) {
    return false;
  }

  const status = (error as { status?: unknown }).status;
  return (
    typeof status === 'number' &&
    (status === 408 || status === 425 || status === 429 || status >= 500)
  );
};

const ttsRetryDelay = (error: unknown, remainingRetries: number): number | undefined => {
  if (remainingRetries <= 0 || !isRetryableTtsError(error)) return undefined;
  const retry = error instanceof TtsRequestError ? error.retry : {};
  const delayMs = Math.max(TTS_GENERATION_RETRY_DELAY_MS, retry.retryAfterMs ?? 0);
  return retry.maxRetryDelayMs !== undefined && delayMs > retry.maxRetryDelayMs
    ? undefined
    : delayMs;
};

const waitForTtsRetry = (
  milliseconds: number,
  signal: AbortSignal,
  onCancel: () => void
): Promise<boolean> =>
  new Promise(resolve => {
    if (signal.aborted) {
      onCancel();
      resolve(false);
      return;
    }
    const finish = (retry: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      if (!retry) onCancel();
      resolve(retry);
    };
    const cancel = () => finish(false);
    const timer = setTimeout(() => finish(true), milliseconds);
    signal.addEventListener('abort', cancel, { once: true });
  });

interface UseTtsPlayerParams {
  readerActive?: boolean;
  projectId?: string | null;
  contentBlocks?: readonly PlaybackContentBlock[];
  activeSectionId: string | null;
  sectionContent: string;
}

interface UseTtsPlayerResult {
  availableModels: TtsModelSummary[];
  availableVoices: Array<{ id: VoiceProfileId; label: string; language: string }>;
  audioState: AudioState;
  chunkOptions: Array<{ index: number; label: string }>;
  chunkTexts: string[];
  errorMessage: string | null;
  handleModelChange: (model: string) => void;
  handleSeek: (time: number) => void;
  handleSelectChunk: (chunkIndex: number) => void;
  handleSkipChunk: (direction: 'prev' | 'next') => void;
  handleSpeedChange: (speed: number) => void;
  handleVoiceChange: (voice: VoiceProfileId) => void;
  playerCurrentTime: number;
  playerDuration: number;
  stopAudio: (clearChunks?: boolean) => void;
  togglePlayPause: () => void;
  ttsConnected: boolean;
}

type PlaybackStatus = 'idle' | 'starting' | 'playing' | 'crossfading' | 'paused' | 'stopping';

interface PlaybackRun {
  runId: number;
  status: PlaybackStatus;
  currentChunkIndex: number;
  currentAudio: HTMLAudioElement | null;
  pendingAudio: HTMLAudioElement | null;
  crossfadeIntervalId: number | null;
  cancelled: boolean;
}

const sourceChunkText = (block: LessonPlaybackBlock): string =>
  resolvePlaybackNarration(
    block,
    block.spans.flatMap(span => (span.math ? [{ formula: span.math, spoken: span.math }] : []))
  ).speech.trim();

const createAudioChunks = (chunks: string[]): AudioChunk[] =>
  chunks.map((text, index) => ({
    text,
    index,
    blobUrl: null,
    duration: 0,
    isLoading: false,
  }));

const buildChunkOptionLabel = (text: string, index: number): string => {
  const normalizedText = text.replaceAll(/\s+/g, ' ').trim();
  const preview =
    normalizedText.length > CHUNK_LABEL_MAX_CHARACTERS
      ? `${normalizedText.slice(0, CHUNK_LABEL_MAX_CHARACTERS - 1).trimEnd()}…`
      : normalizedText;
  return `${t('Parte {partNumber}', { partNumber: index + 1 })} — ${preview}`;
};

const createIdlePlaybackRun = (): PlaybackRun => ({
  runId: 0,
  status: 'idle',
  currentChunkIndex: 0,
  currentAudio: null,
  pendingAudio: null,
  crossfadeIntervalId: null,
  cancelled: false,
});

export const useTtsPlayer = ({
  readerActive = true,
  projectId,
  contentBlocks,
  activeSectionId,
  sectionContent,
}: UseTtsPlayerParams): UseTtsPlayerResult => {
  const sourceContent = useMemo(
    () =>
      contentBlocks?.length
        ? contentBlocks
        : [{ type: 'markdown' as const, markdown: sectionContent }],
    [contentBlocks, sectionContent]
  );
  const sourceBlocks = useMemo(() => segmentLessonPlayback(sourceContent), [sourceContent]);
  const preparedChunkTexts = useMemo(() => sourceBlocks.map(sourceChunkText), [sourceBlocks]);
  const selectionChunkTexts = useMemo(
    () => projectReadableSpeech(sourceBlocks, sourceContent),
    [sourceBlocks, sourceContent]
  );
  const chunkOptions = useMemo(
    () =>
      preparedChunkTexts.map((text, index) => ({
        index,
        label: buildChunkOptionLabel(text, index),
      })),
    [preparedChunkTexts]
  );
  const [availableVoices, setAvailableVoices] = useState<
    Array<{ id: VoiceProfileId; label: string; language: string }>
  >([{ id: DEFAULT_TTS_VOICE, label: DEFAULT_TTS_VOICE, language: 'it-IT' }]);
  const [availableModels, setAvailableModels] = useState<TtsModelSummary[]>([]);
  const [audioState, setAudioState] = useState<AudioState>({
    isPlaying: false,
    currentVoice: DEFAULT_TTS_VOICE,
    currentModel: DEFAULT_TTS_MODEL,
    playbackRate: 1,
    chunks: [],
    currentChunkIndex: 0,
    audioElement: null,
  });
  const [playerCurrentTime, setPlayerCurrentTime] = useState(0);
  const [playerDuration, setPlayerDuration] = useState(0);
  const [ttsConnected, setTtsConnected] = useState(false);
  const loadedTtsCatalogs = useRef({ models: false, voices: false });
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const audioStateRef = useRef(audioState);
  const shouldPlayRef = useRef(false);
  const chunkRequestsRef = useRef<
    Partial<Record<number, { promise: Promise<string | null>; retry: { signal: AbortSignal } }>>
  >({});
  const failedChunkIndexesRef = useRef<Set<number>>(new Set());
  const playbackSessionRef = useRef(0);
  const audioGenerationRef = useRef(0);
  const retryControllerRef = useRef(new AbortController());
  const playbackRunIdRef = useRef(0);
  const playRequestIdRef = useRef(0);
  const generatedObjectUrlsRef = useRef<Set<string>>(new Set());
  const playbackRunRef = useRef<PlaybackRun>(createIdlePlaybackRun());
  const pausedTimeRef = useRef(0);
  const sourceIdentity = useMemo(
    () => JSON.stringify([projectId, activeSectionId, sourceBlocks]),
    [projectId, activeSectionId, sourceBlocks]
  );
  const sourceIdentityRef = useRef(sourceIdentity);

  // Source changes release recordings and invalidate pending playback requests.
  useEffect(() => {
    if (sourceIdentityRef.current === sourceIdentity) return;
    sourceIdentityRef.current = sourceIdentity;
    retryControllerRef.current.abort();
    retryControllerRef.current = new AbortController();
    audioGenerationRef.current += 1;

    // Abort any in-flight playback and drop stale chunks so the next
    // togglePlayPause() call will re-chunk from the fresh content.
    // We manipulate refs directly here instead of calling abortCurrentRun()
    // because this useEffect is declared before abortCurrentRun (a const
    // defined via useCallback below) and would hit a TDZ error otherwise.
    const run = playbackRunRef.current;
    run.cancelled = true;
    run.status = 'idle';
    if (run.currentAudio) {
      run.currentAudio.onended = null;
      run.currentAudio.onerror = null;
      run.currentAudio.pause();
      run.currentAudio.src = '';
      run.currentAudio.load();
      run.currentAudio = null;
    }
    if (run.pendingAudio) {
      run.pendingAudio.onended = null;
      run.pendingAudio.onerror = null;
      run.pendingAudio.pause();
      run.pendingAudio.src = '';
      run.pendingAudio.load();
      run.pendingAudio = null;
    }
    if (run.crossfadeIntervalId !== null) {
      globalThis.clearInterval(run.crossfadeIntervalId);
      run.crossfadeIntervalId = null;
    }

    shouldPlayRef.current = false;
    playRequestIdRef.current += 1;
    playbackSessionRef.current += 1;
    chunkRequestsRef.current = {};
    failedChunkIndexesRef.current.clear();
    for (const url of generatedObjectUrlsRef.current) URL.revokeObjectURL(url);
    generatedObjectUrlsRef.current.clear();
    pausedTimeRef.current = 0;

    // Use setAudioState directly instead of setTrackedAudioState (defined
    // later via useCallback) to avoid a TDZ reference error.
    setAudioState(previousState => ({
      ...previousState,
      chunks: [],
      currentChunkIndex: 0,
      audioElement: null,
      isPlaying: false,
    }));
    audioStateRef.current = {
      ...audioStateRef.current,
      chunks: [],
      currentChunkIndex: 0,
      audioElement: null,
      isPlaying: false,
    };
    setPlayerCurrentTime(0);
    setPlayerDuration(0);
  }, [sourceIdentity]);

  const logPlayback = useCallback((event: string, details: Record<string, unknown> = {}) => {
    if (!DEBUG_TTS_PLAYER) {
      return;
    }

    console.log('[tts-player]', event, details);
  }, []);

  const setTrackedAudioState = useCallback(
    (updater: AudioState | ((previousState: AudioState) => AudioState)) => {
      const nextState =
        typeof updater === 'function'
          ? (updater as (previousState: AudioState) => AudioState)(audioStateRef.current)
          : updater;

      audioStateRef.current = nextState;
      setAudioState(nextState);
    },
    []
  );

  const syncReactAudioStateFromRun = useCallback(
    (run: PlaybackRun) => {
      const isPlaying = run.status === 'playing' || run.status === 'crossfading';
      setTrackedAudioState(previousState => ({
        ...previousState,
        isPlaying,
        currentChunkIndex: run.currentChunkIndex,
        audioElement: run.currentAudio,
      }));
    },
    [setTrackedAudioState]
  );

  const revokeTrackedUrl = useCallback((url: string | null | undefined) => {
    if (!url) {
      return;
    }

    if (generatedObjectUrlsRef.current.has(url)) {
      URL.revokeObjectURL(url);
      generatedObjectUrlsRef.current.delete(url);
    }
  }, []);

  const disposeAudioElement = useCallback((audio: HTMLAudioElement | null) => {
    if (!audio) {
      return;
    }

    audio.onended = null;
    audio.onerror = null;
    audio.pause();
    audio.src = '';
    audio.load();
  }, []);

  const stopAndDisposeAudio = useCallback(
    (audio: HTMLAudioElement | null, label: 'current' | 'pending') => {
      if (!audio) {
        return;
      }

      logPlayback(`dispose ${label}`, {
        runId: playbackRunRef.current.runId,
        status: playbackRunRef.current.status,
        chunkIndex: playbackRunRef.current.currentChunkIndex,
      });
      disposeAudioElement(audio);
    },
    [disposeAudioElement, logPlayback]
  );

  const clearCrossfadeInterval = useCallback((run: PlaybackRun) => {
    if (run.crossfadeIntervalId !== null) {
      globalThis.clearInterval(run.crossfadeIntervalId);
      run.crossfadeIntervalId = null;
    }
  }, []);

  const abortCurrentRun = useCallback(
    (reason: 'stop' | 'pause' | 'skip' | 'replace' | 'ended' | 'error' | 'unmount') => {
      retryControllerRef.current.abort();
      retryControllerRef.current = new AbortController();
      const run = playbackRunRef.current;
      if (run.runId === 0 && !run.currentAudio && !run.pendingAudio) {
        return;
      }

      logPlayback('abort', {
        reason,
        runId: run.runId,
        status: run.status,
        chunkIndex: run.currentChunkIndex,
      });

      if (reason === 'pause') {
        pausedTimeRef.current = run.currentAudio?.currentTime ?? pausedTimeRef.current;
        setPlayerCurrentTime(pausedTimeRef.current);
      } else {
        pausedTimeRef.current = 0;
      }

      run.cancelled = true;
      run.status = 'stopping';
      clearCrossfadeInterval(run);
      stopAndDisposeAudio(run.pendingAudio, 'pending');
      stopAndDisposeAudio(run.currentAudio, 'current');
      run.pendingAudio = null;
      run.currentAudio = null;
      run.status = reason === 'pause' ? 'paused' : 'idle';
      syncReactAudioStateFromRun(run);
    },
    [clearCrossfadeInterval, logPlayback, stopAndDisposeAudio, syncReactAudioStateFromRun]
  );

  const beginNewRun = useCallback(
    (startChunkIndex: number) => {
      playbackSessionRef.current += 1;
      playbackRunIdRef.current += 1;

      const run: PlaybackRun = {
        runId: playbackRunIdRef.current,
        status: 'starting',
        currentChunkIndex: startChunkIndex,
        currentAudio: null,
        pendingAudio: null,
        crossfadeIntervalId: null,
        cancelled: false,
      };

      playbackRunRef.current = run;
      logPlayback('run start', {
        runId: run.runId,
        status: run.status,
        chunkIndex: run.currentChunkIndex,
      });
      syncReactAudioStateFromRun(run);
      return run;
    },
    [logPlayback, syncReactAudioStateFromRun]
  );

  const registerCurrentAudio = useCallback(
    (audio: HTMLAudioElement, chunkIndex: number, runId: number) => {
      const run = playbackRunRef.current;
      if (run.runId !== runId || run.cancelled) {
        stopAndDisposeAudio(audio, 'current');
        return false;
      }

      if (run.currentAudio && run.currentAudio !== audio) {
        stopAndDisposeAudio(run.currentAudio, 'current');
      }

      run.currentAudio = audio;
      run.currentChunkIndex = chunkIndex;
      run.status = 'starting';
      logPlayback('current registered', {
        runId,
        status: run.status,
        chunkIndex,
      });
      syncReactAudioStateFromRun(run);
      return true;
    },
    [logPlayback, stopAndDisposeAudio, syncReactAudioStateFromRun]
  );

  const registerPendingAudio = useCallback(
    (audio: HTMLAudioElement, runId: number) => {
      const run = playbackRunRef.current;
      if (run.runId !== runId || run.cancelled) {
        stopAndDisposeAudio(audio, 'pending');
        return false;
      }

      if (run.pendingAudio && run.pendingAudio !== audio) {
        stopAndDisposeAudio(run.pendingAudio, 'pending');
      }

      run.pendingAudio = audio;
      run.status = 'crossfading';
      logPlayback('pending registered', {
        runId,
        status: run.status,
        chunkIndex: run.currentChunkIndex,
      });
      syncReactAudioStateFromRun(run);
      return true;
    },
    [logPlayback, stopAndDisposeAudio, syncReactAudioStateFromRun]
  );

  const promotePendingAudio = useCallback(
    (runId: number, nextChunkIndex: number) => {
      const run = playbackRunRef.current;
      if (run.runId !== runId || run.cancelled || !run.pendingAudio) {
        return false;
      }

      run.currentAudio = run.pendingAudio;
      run.pendingAudio = null;
      run.currentChunkIndex = nextChunkIndex;
      run.status = 'playing';
      pausedTimeRef.current = 0;
      logPlayback('promote pending', {
        runId,
        status: run.status,
        chunkIndex: nextChunkIndex,
      });
      syncReactAudioStateFromRun(run);
      return true;
    },
    [logPlayback, syncReactAudioStateFromRun]
  );

  const clearChunkLoading = useCallback(
    (index: number) => {
      delete chunkRequestsRef.current[index];
      setTrackedAudioState(previous => ({
        ...previous,
        chunks: previous.chunks.map((chunk, chunkIndex) =>
          chunkIndex === index ? { ...chunk, isLoading: false } : chunk
        ),
      }));
    },
    [setTrackedAudioState]
  );

  const generateChunkAudio = useCallback(
    async (index: number, retries = TTS_GENERATION_MAX_RETRIES): Promise<string | null> => {
      const requestedSource = sourceIdentity;
      const generationId = audioGenerationRef.current;
      const retryContext = { signal: retryControllerRef.current.signal };
      // Pausing preserves recordings; source/profile changes and unmount invalidate them.
      const isCurrentGeneration = () =>
        requestedSource === sourceIdentityRef.current &&
        generationId === audioGenerationRef.current;
      const generateChunkAudioWithRetries = async (
        retryIndex: number,
        remainingRetries: number
      ): Promise<string | null> => {
        if (!isCurrentGeneration()) return null;
        const chunk = audioStateRef.current.chunks[retryIndex];
        if (!chunk?.text.trim()) {
          // Empty chunk (e.g. produced from an image-only section). Skip the
          // TTS API call entirely and signal the caller to advance.
          return null;
        }

        setTrackedAudioState(previousState => {
          const nextChunks = [...previousState.chunks];
          if (nextChunks[retryIndex]) {
            nextChunks[retryIndex] = { ...nextChunks[retryIndex], isLoading: true };
          }

          return { ...previousState, chunks: nextChunks };
        });

        try {
          const requestedVoice = audioStateRef.current.currentVoice;
          const requestedText = chunk.text;
          const requestedModel = audioStateRef.current.currentModel;
          if (!projectId || !activeSectionId)
            throw new Error('Lesson speech requires a saved project and section.');
          const speechAudio = await OpenRouterService.generateSpeech({
            text: requestedText,
            voice: requestedVoice,
            model: requestedModel,
            block: sourceBlocks[retryIndex],
            target: { projectId, sectionId: activeSectionId },
          });
          if (!isCurrentGeneration()) return null;
          const audioBlob = new Blob([speechAudio.audioBuffer], { type: speechAudio.contentType });
          const url = URL.createObjectURL(audioBlob);
          generatedObjectUrlsRef.current.add(url);

          const latestChunk = audioStateRef.current.chunks[retryIndex];
          if (
            !latestChunk ||
            latestChunk.text !== requestedText ||
            audioStateRef.current.currentVoice !== requestedVoice ||
            audioStateRef.current.currentModel !== requestedModel
          ) {
            revokeTrackedUrl(url);
            delete chunkRequestsRef.current[retryIndex];
            return null;
          }

          const previousUrl = latestChunk.blobUrl;
          if (previousUrl && previousUrl !== url) {
            revokeTrackedUrl(previousUrl);
          }

          setTrackedAudioState(previousState => {
            const nextChunks = [...previousState.chunks];
            if (nextChunks[retryIndex]) {
              nextChunks[retryIndex] = {
                ...nextChunks[retryIndex],
                blobUrl: url,
                isLoading: false,
              };
            }

            return { ...previousState, chunks: nextChunks };
          });

          delete chunkRequestsRef.current[retryIndex];
          failedChunkIndexesRef.current.delete(retryIndex);
          setErrorMessage(null);
          return url;
        } catch (error) {
          if (!isCurrentGeneration()) return null;
          const delayMs = ttsRetryDelay(error, remainingRetries);
          if (delayMs !== undefined) return retryChunkAudio(retryIndex, remainingRetries, delayMs);

          console.error(`[Nous] TTS generation failed for chunk ${retryIndex}`, error);
          failedChunkIndexesRef.current.add(retryIndex);
          setErrorMessage(t('Non sono riuscito a generare l’audio. Riprova tra poco.'));

          clearChunkLoading(retryIndex);
          return null;
        }
      };

      const retryChunkAudio = async (
        retryIndex: number,
        remainingRetries: number,
        delayMs: number
      ) => {
        const retry = await waitForTtsRetry(delayMs, retryContext.signal, () =>
          clearChunkLoading(retryIndex)
        );
        return retry && !retryContext.signal.aborted
          ? generateChunkAudioWithRetries(retryIndex, remainingRetries - 1)
          : null;
      };

      if (audioStateRef.current.chunks[index]?.blobUrl) {
        return audioStateRef.current.chunks[index].blobUrl;
      }

      if (failedChunkIndexesRef.current.has(index)) {
        return null;
      }

      const pending = chunkRequestsRef.current[index];
      if (pending) {
        // Reusing a pending recording authorizes retries for the new listening run.
        pending.retry.signal = retryContext.signal;
        return pending.promise;
      }

      const promise = (async () => {
        return generateChunkAudioWithRetries(index, retries);
      })();

      chunkRequestsRef.current[index] = { promise, retry: retryContext };
      return promise;
    },
    [
      clearChunkLoading,
      revokeTrackedUrl,
      sourceBlocks,
      sourceIdentity,
      setTrackedAudioState,
      projectId,
      activeSectionId,
    ]
  );

  const playAudioRef = useRef<(startIndex?: number, startTime?: number) => Promise<void>>(
    async () => {}
  );

  const handleChunkEnded = useCallback(
    (chunkIndex: number, requestId: number, sessionId: number, runId: number) => {
      const run = playbackRunRef.current;
      if (
        requestId !== playRequestIdRef.current ||
        sessionId !== playbackSessionRef.current ||
        runId !== run.runId ||
        run.cancelled
      ) {
        return;
      }

      const followingIndex = chunkIndex + 1;
      if (followingIndex < audioStateRef.current.chunks.length) {
        if (shouldPlayRef.current) {
          void playAudioRef.current(followingIndex, 0);
        }
        return;
      }

      pausedTimeRef.current = 0;
      abortCurrentRun('ended');
      setTrackedAudioState(previousState => ({
        ...previousState,
        isPlaying: false,
        currentChunkIndex: 0,
        audioElement: null,
      }));
      setPlayerCurrentTime(0);
      setPlayerDuration(0);
      shouldPlayRef.current = false;
      playbackRunRef.current.currentChunkIndex = 0;
    },
    [abortCurrentRun, setTrackedAudioState]
  );

  const attachAudioLifecycle = useCallback(
    (
      audio: HTMLAudioElement,
      chunkIndex: number,
      requestId: number,
      sessionId: number,
      runId: number
    ) => {
      audio.onended = () => {
        const run = playbackRunRef.current;
        if (run.runId === runId && run.status === 'crossfading' && run.currentAudio === audio) {
          return;
        }

        handleChunkEnded(chunkIndex, requestId, sessionId, runId);
      };

      audio.onerror = () => {
        const run = playbackRunRef.current;
        if (
          requestId !== playRequestIdRef.current ||
          sessionId !== playbackSessionRef.current ||
          runId !== run.runId ||
          run.cancelled
        ) {
          return;
        }

        shouldPlayRef.current = false;
        abortCurrentRun('error');
        setTrackedAudioState(previousState => ({
          ...previousState,
          isPlaying: false,
          audioElement: null,
        }));
      };
    },
    [abortCurrentRun, handleChunkEnded, setTrackedAudioState]
  );

  const playAudio = useCallback(
    async (startIndex = 0, startTime = 0): Promise<void> => {
      const run = playbackRunRef.current;
      if (run.runId === 0 || run.cancelled) {
        return;
      }

      const requestId = ++playRequestIdRef.current;
      const sessionId = playbackSessionRef.current;
      const runId = run.runId;
      const chunk = audioStateRef.current.chunks[startIndex];
      if (!chunk) {
        return;
      }

      let url = chunk.blobUrl;
      if (!url) {
        url = await generateChunkAudio(startIndex);
        if (
          !shouldPlayRef.current ||
          requestId !== playRequestIdRef.current ||
          sessionId !== playbackSessionRef.current ||
          runId !== playbackRunRef.current.runId ||
          playbackRunRef.current.cancelled
        ) {
          return;
        }
        if (!url) {
          shouldPlayRef.current = false;
          abortCurrentRun('error');
          setTrackedAudioState(previousState => ({
            ...previousState,
            isPlaying: false,
            audioElement: null,
          }));
          return;
        }
      }

      if (
        !shouldPlayRef.current ||
        requestId !== playRequestIdRef.current ||
        sessionId !== playbackSessionRef.current ||
        runId !== playbackRunRef.current.runId ||
        playbackRunRef.current.cancelled
      ) {
        return;
      }

      const audio = new Audio(url);
      audio.playbackRate = audioStateRef.current.playbackRate;
      audio.volume = 1;

      if (!registerCurrentAudio(audio, startIndex, runId)) {
        return;
      }

      attachAudioLifecycle(audio, startIndex, requestId, sessionId, runId);

      if (startTime > 0) {
        try {
          audio.currentTime = startTime;
        } catch (error) {
          console.error('Resume seek failed', error);
        }
      }

      const nextIndex = startIndex + 1;
      if (nextIndex < audioStateRef.current.chunks.length) {
        void generateChunkAudio(nextIndex);
      }

      try {
        await audio.play();
      } catch (error) {
        console.error('Play failed', error);
        if (
          requestId === playRequestIdRef.current &&
          sessionId === playbackSessionRef.current &&
          runId === playbackRunRef.current.runId &&
          !playbackRunRef.current.cancelled &&
          playbackRunRef.current.currentAudio === audio
        ) {
          stopAndDisposeAudio(audio, 'current');
          playbackRunRef.current.currentAudio = null;
          playbackRunRef.current.status = 'paused';
          syncReactAudioStateFromRun(playbackRunRef.current);
        }
        return;
      }

      const latestRun = playbackRunRef.current;
      if (
        requestId !== playRequestIdRef.current ||
        sessionId !== playbackSessionRef.current ||
        runId !== latestRun.runId ||
        latestRun.cancelled ||
        latestRun.currentAudio !== audio
      ) {
        stopAndDisposeAudio(audio, 'current');
        return;
      }

      latestRun.status = 'playing';
      pausedTimeRef.current = 0;
      syncReactAudioStateFromRun(latestRun);
    },
    [
      attachAudioLifecycle,
      abortCurrentRun,
      generateChunkAudio,
      registerCurrentAudio,
      setTrackedAudioState,
      stopAndDisposeAudio,
      syncReactAudioStateFromRun,
    ]
  );

  useEffect(() => {
    playAudioRef.current = playAudio;
  }, [playAudio]);

  const startFromScratch = useCallback(
    async (chunks: AudioChunk[]) => {
      shouldPlayRef.current = false;
      playRequestIdRef.current += 1;
      abortCurrentRun('replace');

      setTrackedAudioState(previousState => ({
        ...previousState,
        chunks,
        currentChunkIndex: 0,
        audioElement: null,
        isPlaying: false,
      }));

      chunkRequestsRef.current = {};
      failedChunkIndexesRef.current.clear();
      setErrorMessage(null);
      pausedTimeRef.current = 0;
      shouldPlayRef.current = true;
      beginNewRun(0);
      await playAudio(0, 0);
    },
    [abortCurrentRun, beginNewRun, playAudio, setTrackedAudioState]
  );

  const stopAudio = useCallback(
    (clearChunks = false) => {
      shouldPlayRef.current = false;
      playbackSessionRef.current += 1;
      playRequestIdRef.current += 1;
      abortCurrentRun('stop');
      chunkRequestsRef.current = {};
      if (clearChunks) {
        audioGenerationRef.current += 1;
        failedChunkIndexesRef.current.clear();
      }

      if (clearChunks) {
        audioStateRef.current.chunks.forEach(chunk => {
          revokeTrackedUrl(chunk.blobUrl);
        });
      }

      setTrackedAudioState(previousState => ({
        ...previousState,
        isPlaying: false,
        currentChunkIndex: 0,
        audioElement: null,
        chunks: clearChunks ? [] : previousState.chunks,
      }));
      playbackRunRef.current = createIdlePlaybackRun();
      setPlayerCurrentTime(0);
      setPlayerDuration(0);
    },
    [abortCurrentRun, revokeTrackedUrl, setTrackedAudioState]
  );

  const togglePlayPause = useCallback(() => {
    const currentState = audioStateRef.current;

    if (shouldPlayRef.current) {
      shouldPlayRef.current = false;
      playbackSessionRef.current += 1;
      playRequestIdRef.current += 1;
      abortCurrentRun('pause');
      return;
    }

    // An explicit Play starts a new attempt; automatic playback keeps failed chunks blocked.
    failedChunkIndexesRef.current.clear();

    if (currentState.chunks.length === 0) {
      const audioChunks = createAudioChunks(preparedChunkTexts);

      setTrackedAudioState(previousState => ({ ...previousState, chunks: audioChunks }));
      globalThis.setTimeout(() => {
        void startFromScratch(audioChunks);
      }, 0);
      return;
    }

    shouldPlayRef.current = true;
    beginNewRun(currentState.currentChunkIndex);
    void playAudio(currentState.currentChunkIndex, pausedTimeRef.current);
  }, [
    abortCurrentRun,
    beginNewRun,
    playAudio,
    preparedChunkTexts,
    setTrackedAudioState,
    startFromScratch,
  ]);

  const handleVoiceChange = useCallback(
    (voice: VoiceProfileId) => {
      const trimmedVoice = voice.trim() || DEFAULT_TTS_VOICE;
      if (audioStateRef.current.currentVoice === trimmedVoice) {
        return;
      }

      stopAudio(true);
      setTrackedAudioState(previousState => ({ ...previousState, currentVoice: trimmedVoice }));
    },
    [setTrackedAudioState, stopAudio]
  );

  const handleModelChange = useCallback(
    (model: string) => {
      const trimmedModel = model.trim() || DEFAULT_TTS_MODEL;
      if (audioStateRef.current.currentModel === trimmedModel) {
        return;
      }

      stopAudio(true);
      setTrackedAudioState(previousState => ({ ...previousState, currentModel: trimmedModel }));
    },
    [setTrackedAudioState, stopAudio]
  );

  const handleSpeedChange = useCallback(
    (speed: number) => {
      if (audioStateRef.current.playbackRate === speed) {
        return;
      }

      setTrackedAudioState(previousState => ({ ...previousState, playbackRate: speed }));
    },
    [setTrackedAudioState]
  );

  const handleSeek = (time: number) => {
    const currentAudio = playbackRunRef.current.currentAudio;
    if (currentAudio) {
      retryControllerRef.current.abort();
      retryControllerRef.current = new AbortController();
      currentAudio.currentTime = time;
      setPlayerCurrentTime(time);
      return;
    }

    if (playbackRunRef.current.status !== 'paused') {
      return;
    }

    pausedTimeRef.current = time;
    setPlayerCurrentTime(time);
  };

  const handleSelectChunk = useCallback(
    (nextIndex: number) => {
      if (nextIndex < 0 || nextIndex >= preparedChunkTexts.length) {
        return;
      }
      shouldPlayRef.current = false;
      playbackSessionRef.current += 1;
      playRequestIdRef.current += 1;
      abortCurrentRun('skip');
      pausedTimeRef.current = 0;
      const chunks =
        audioStateRef.current.chunks.length === preparedChunkTexts.length
          ? audioStateRef.current.chunks
          : createAudioChunks(preparedChunkTexts);

      setTrackedAudioState(previousState => ({
        ...previousState,
        chunks,
        currentChunkIndex: nextIndex,
        audioElement: null,
        isPlaying: false,
      }));

      shouldPlayRef.current = true;
      beginNewRun(nextIndex);
      void playAudio(nextIndex, 0);
    },
    [abortCurrentRun, beginNewRun, playAudio, preparedChunkTexts, setTrackedAudioState]
  );

  const handleSkipChunk = (direction: 'prev' | 'next') => {
    const currentIndex = audioStateRef.current.currentChunkIndex;
    handleSelectChunk(direction === 'next' ? currentIndex + 1 : currentIndex - 1);
  };

  useEffect(() => {
    audioStateRef.current = audioState;
  }, [audioState]);

  useEffect(() => {
    if (!readerActive) return;
    let isActive = true;
    let isLoadingTtsVoices = false;

    const refreshTtsVoices = async () => {
      if (loadedTtsCatalogs.current.voices || isLoadingTtsVoices) {
        return;
      }

      isLoadingTtsVoices = true;
      try {
        const voices = await OpenRouterService.getTTSVoices();
        if (!isActive) {
          return;
        }

        loadedTtsCatalogs.current.voices = voices !== null;
        const voiceOptions = voices ?? DEFAULT_VOICE_OPTIONS;
        if (voiceOptions.length === 0) {
          return;
        }

        setAvailableVoices(voiceOptions);
        // Keep the current voice while the player has chunks for it.
        if (
          audioStateRef.current.chunks.length === 0 &&
          !voiceOptions.some(voice => voice.id === audioStateRef.current.currentVoice)
        ) {
          handleVoiceChange(voiceOptions[0].id);
        }
      } finally {
        isLoadingTtsVoices = false;
      }
    };

    const refreshTtsModels = async () => {
      if (loadedTtsCatalogs.current.models) {
        return;
      }

      const modelCatalog = await OpenRouterService.getTTSModels();
      if (!isActive || !modelCatalog) {
        return;
      }

      loadedTtsCatalogs.current.models = true;
      setAvailableModels(modelCatalog.models);
      if (!audioStateRef.current.currentModel) {
        setTrackedAudioState(previousState => ({
          ...previousState,
          currentModel: modelCatalog.defaultModel || DEFAULT_TTS_MODEL,
        }));
      }
    };

    const refreshTtsState = async () => {
      try {
        const status = await OpenRouterService.checkTTSStatus();
        if (!isActive) {
          return;
        }
        setTtsConnected(status.isReady);
        await Promise.all([refreshTtsVoices(), refreshTtsModels()]);
      } catch (error) {
        if (!isActive) {
          return;
        }
        console.warn('[Nous] TTS status/voices refresh failed', error);
        setTtsConnected(false);
      }
    };

    void refreshTtsState();
    const interval = setInterval(refreshTtsState, 10000);

    return () => {
      isActive = false;
      clearInterval(interval);
      setTtsConnected(false);
    };
  }, [handleVoiceChange, readerActive, setTrackedAudioState]);

  const hasAudio = audioState.audioElement !== null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: this polling loop intentionally uses refs to read fresh playback state without recreating the interval on every render.
  useEffect(() => {
    if (!hasAudio) return;
    const interval = globalThis.setInterval(() => {
      const currentState = audioStateRef.current;
      const run = playbackRunRef.current;
      const audio = run.currentAudio;
      if (!audio) {
        return;
      }

      if (audio.playbackRate !== currentState.playbackRate) {
        audio.playbackRate = currentState.playbackRate;
      }

      if (run.pendingAudio && run.pendingAudio.playbackRate !== currentState.playbackRate) {
        run.pendingAudio.playbackRate = currentState.playbackRate;
      }

      setPlayerCurrentTime(audio.currentTime);
      setPlayerDuration(audio.duration);

      if (audio.paused) {
        return;
      }

      if (
        shouldPlayRef.current &&
        run.status === 'playing' &&
        !run.pendingAudio &&
        run.crossfadeIntervalId === null &&
        audio.duration > 0 &&
        run.currentChunkIndex + 1 < currentState.chunks.length &&
        audio.duration - audio.currentTime <= CHUNK_CROSSFADE_SECONDS
      ) {
        const nextIndex = run.currentChunkIndex + 1;
        const requestId = playRequestIdRef.current;
        const sessionId = playbackSessionRef.current;
        const runId = run.runId;

        void (async () => {
          let nextUrl = currentState.chunks[nextIndex]?.blobUrl;
          if (!nextUrl) {
            nextUrl = await generateChunkAudio(nextIndex);
          }

          const latestRun = playbackRunRef.current;
          if (
            !nextUrl ||
            requestId !== playRequestIdRef.current ||
            sessionId !== playbackSessionRef.current ||
            runId !== latestRun.runId ||
            latestRun.cancelled ||
            latestRun.currentAudio !== audio ||
            latestRun.pendingAudio ||
            !shouldPlayRef.current
          ) {
            return;
          }

          const nextAudio = new Audio(nextUrl);
          nextAudio.playbackRate = currentState.playbackRate;
          nextAudio.volume = 0;
          if (!registerPendingAudio(nextAudio, runId)) {
            return;
          }

          attachAudioLifecycle(nextAudio, nextIndex, requestId, sessionId, runId);
          logPlayback('crossfade start', {
            runId,
            status: 'crossfading',
            chunkIndex: nextIndex,
          });

          try {
            await nextAudio.play();
          } catch (error) {
            console.error('Chunk crossfade start failed', error);
            const failedRun = playbackRunRef.current;
            if (failedRun.runId === runId && failedRun.pendingAudio === nextAudio) {
              stopAndDisposeAudio(nextAudio, 'pending');
              failedRun.pendingAudio = null;
              failedRun.status = failedRun.currentAudio ? 'playing' : 'paused';
              syncReactAudioStateFromRun(failedRun);
            } else {
              stopAndDisposeAudio(nextAudio, 'pending');
            }
            return;
          }

          const validatedRun = playbackRunRef.current;
          if (
            requestId !== playRequestIdRef.current ||
            sessionId !== playbackSessionRef.current ||
            runId !== validatedRun.runId ||
            validatedRun.cancelled ||
            validatedRun.currentAudio !== audio ||
            validatedRun.pendingAudio !== nextAudio ||
            !shouldPlayRef.current
          ) {
            stopAndDisposeAudio(nextAudio, 'pending');
            if (validatedRun.runId === runId && validatedRun.pendingAudio === nextAudio) {
              validatedRun.pendingAudio = null;
              validatedRun.status = validatedRun.currentAudio ? 'playing' : 'paused';
              syncReactAudioStateFromRun(validatedRun);
            }
            return;
          }

          const fadeStart = performance.now();
          validatedRun.crossfadeIntervalId = globalThis.window.setInterval(() => {
            const activeRun = playbackRunRef.current;
            if (
              activeRun.runId !== runId ||
              activeRun.cancelled ||
              activeRun.currentAudio !== audio ||
              activeRun.pendingAudio !== nextAudio
            ) {
              clearCrossfadeInterval(activeRun);
              return;
            }

            const crossfadeProgress = Math.min(
              1,
              (performance.now() - fadeStart) / (CHUNK_CROSSFADE_SECONDS * 1000)
            );

            audio.volume = 1 - crossfadeProgress;
            nextAudio.volume = crossfadeProgress;

            if (crossfadeProgress < 1) {
              return;
            }

            clearCrossfadeInterval(activeRun);
            audio.volume = 1;
            nextAudio.volume = 1;
            stopAndDisposeAudio(audio, 'current');

            if (!promotePendingAudio(runId, nextIndex)) {
              stopAndDisposeAudio(nextAudio, 'pending');
              return;
            }

            const followingIndex = nextIndex + 1;
            if (followingIndex < audioStateRef.current.chunks.length) {
              void generateChunkAudio(followingIndex);
            }
          }, 10);
        })();
      }
    }, 50);

    return () => {
      clearInterval(interval);
    };
  }, [hasAudio]); // eslint-disable-line react-hooks/exhaustive-deps -- the interval intentionally reads fresh state from refs; recreating it on every callback change would interrupt crossfades.

  useEffect(
    () => () => {
      shouldPlayRef.current = false;
      playbackSessionRef.current += 1;
      playRequestIdRef.current += 1;
      abortCurrentRun('unmount');
      audioGenerationRef.current += 1;
      playbackRunRef.current = createIdlePlaybackRun();
      generatedObjectUrlsRef.current.forEach(url => {
        URL.revokeObjectURL(url);
      });
      generatedObjectUrlsRef.current.clear();
      chunkRequestsRef.current = {};
      failedChunkIndexesRef.current.clear();
    },
    [abortCurrentRun]
  );

  return {
    availableModels,
    availableVoices,
    audioState,
    chunkOptions,
    chunkTexts: selectionChunkTexts,
    errorMessage,
    handleModelChange,
    handleSeek,
    handleSelectChunk,
    handleSkipChunk,
    handleSpeedChange,
    handleVoiceChange,
    playerCurrentTime,
    playerDuration,
    stopAudio,
    togglePlayPause,
    ttsConnected,
  };
};
