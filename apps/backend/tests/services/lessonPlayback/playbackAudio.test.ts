import * as childProcesses from 'node:child_process';
import { once } from 'node:events';
import { Mp3Encoder } from '@breezystack/lamejs';
import { MPEGDecoder } from 'mpg123-decoder';
import { beforeEach, expect, test, vi } from 'vitest';
import { synthesizeSpeech } from '../../../src/services/speech/speechPreparation.js';
import { buildConformingSpeechMp3 } from '../../fixtures/speechMp3.js';

vi.mock('node:child_process', { spy: true });

const { generateSpeech, getConfig } = vi.hoisted(() => ({
  generateSpeech: vi.fn(),
  getConfig: vi.fn(),
}));
vi.mock('../../../src/services/speech/ttsClient.js', () => ({
  MAX_TTS_TEXT_CHARS: 10_000,
  ttsClient: { generateSpeech },
}));
vi.mock('../../../src/config/modelConfig.js', () => ({ getResolvedGlobalModelConfig: getConfig }));

import { preparePlaybackAudio } from '../../../src/services/lessonPlayback/playbackAudio.js';
import { encodeSpeechAudio } from '../../../src/services/speech/speechAudio.js';
import { MAX_TTS_TEXT_CHARS } from '../../../src/services/speech/ttsClient.js';
import { mp3DurationSeconds } from '../../../src/utils/mp3Duration.js';
import { createWorkflowSubstageDiagnostics } from '../../../src/workflows/diagnostics/workflowSubstageDiagnostics.js';

beforeEach(() => {
  vi.resetAllMocks();
  getConfig.mockResolvedValue({ ttsModel: 'google/gemini-3.8-flash-tts' });
});

const pcmWav = (channels = 1) => {
  const sampleRate = 24000;
  const sampleCount = sampleRate;
  const wav = Buffer.alloc(44 + sampleCount * channels * 2);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(channels, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * channels * 2, 28);
  wav.writeUInt16LE(channels * 2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  for (let index = 0; index < sampleCount * channels; index += 1) {
    wav.writeInt16LE(
      Math.round(Math.sin((Math.floor(index / channels) * 2 * Math.PI * 440) / sampleRate) * 12000),
      44 + index * 2
    );
  }
  return Uint8Array.from(wav).buffer;
};

const request = () => ({ text: 'Una frase.', voice: 'Kore', signal: new AbortController().signal });

test.each([
  'stream',
  'single frame',
])('keeps an already conforming MP3 %s byte for byte', async input => {
  const mp3 = buildConformingSpeechMp3();
  const bytes = input === 'single frame' ? mp3.slice(0, 192) : mp3;
  generateSpeech.mockResolvedValue({
    audioBuffer: bytes.buffer,
    contentType: 'audio/mpeg',
    model: 'tts-model',
    voice: 'Kore',
  });
  const result = await preparePlaybackAudio(request());
  expect(result.bytes).toEqual(Buffer.from(bytes));
  expect(result.durationSeconds).toBe(mp3DurationSeconds(bytes));
});

test.each([
  'default',
  'worker',
])('rejects an MP3 with valid headers and corrupt Layer III payloads (%s)', async mode => {
  const bytes = Buffer.from(buildConformingSpeechMp3());
  for (let offset = 0; offset < bytes.length; offset += 192 + ((bytes[offset + 2] >>> 1) & 1)) {
    bytes.fill(0xff, offset + 4, offset + 13);
  }
  expect(mp3DurationSeconds(bytes)).toBeGreaterThan(0);
  const actual = await vi.importActual<typeof childProcesses>('node:child_process');
  const spawn = vi.spyOn(childProcesses, 'spawn');
  if (mode === 'worker') {
    spawn.mockImplementation((...params) =>
      actual.spawn(
        params[0] === 'ffmpeg' ? 'nous-test-missing-ffmpeg' : params[0],
        params[1],
        params[2]
      )
    );
  }
  try {
    await expect(
      encodeSpeechAudio({ audioBuffer: Uint8Array.from(bytes).buffer, contentType: 'audio/mpeg' })
    ).rejects.toThrow();
  } finally {
    spawn.mockRestore();
  }
});

test('encodes on a responsive event loop when ffmpeg is unavailable', async () => {
  const actual = await vi.importActual<typeof childProcesses>('node:child_process');
  const spawn = vi
    .spyOn(childProcesses, 'spawn')
    .mockImplementation((...params) =>
      actual.spawn(
        params[0] === 'ffmpeg' ? 'nous-test-missing-ffmpeg' : params[0],
        params[1],
        params[2]
      )
    );
  try {
    let completed = false;
    const encoding = encodeSpeechAudio({ audioBuffer: pcmWav(2), contentType: 'audio/wav' }).then(
      result => {
        completed = true;
        return result;
      }
    );
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(completed).toBe(false);
    const result = await encoding;
    expect(result.bytes.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xf3, 0x84]));
    expect(result.durationSeconds).toBe(1);
    expect(mp3DurationSeconds(result.bytes)).toBeGreaterThanOrEqual(1);
  } finally {
    spawn.mockRestore();
  }
});

test('passes cancellation through playback and reaps the encoder before rejecting', async () => {
  const actual = await vi.importActual<typeof childProcesses>('node:child_process');
  const { promise: spawned, resolve } = Promise.withResolvers<childProcesses.ChildProcess>();
  const spawn = vi.spyOn(childProcesses, 'spawn').mockImplementation((...params) => {
    const child = actual.spawn(params[0], params[1], params[2]);
    child.once('spawn', () => resolve(child));
    return child;
  });
  const controller = new AbortController();
  const reason = new Error('Stopped playback encoding');
  try {
    generateSpeech.mockResolvedValue({
      audioBuffer: pcmWav(2),
      contentType: 'audio/wav',
      model: 'tts-model',
      voice: 'Kore',
    });
    const encoding = preparePlaybackAudio({ ...request(), signal: controller.signal });
    const rejected = expect(encoding).rejects.toBe(reason);
    const child = await Promise.race([
      spawned,
      encoding.then(() => {
        throw new Error('Encoding completed without launching a process.');
      }),
    ]);
    const closed = once(child, 'close');
    controller.abort(reason);
    await rejected;
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    await closed;
  } finally {
    controller.abort();
    spawn.mockRestore();
  }
});

test('observes separate provider and encoding stages and content-free speech counts', async () => {
  generateSpeech.mockResolvedValue({
    audioBuffer: pcmWav(),
    contentType: 'audio/wav',
    model: 'google/gemini-3.8-flash-tts',
    voice: 'Kore',
  });
  const diagnostics = createWorkflowSubstageDiagnostics(new AbortController().signal);
  await preparePlaybackAudio({ ...request(), diagnostics });
  expect(diagnostics.playbackSnapshot()).toMatchObject({
    stages: [
      { name: 'playback-tts', outcome: 'succeeded', durationMs: expect.any(Number) },
      { name: 'playback-encoding', outcome: 'succeeded', durationMs: expect.any(Number) },
    ],
    spokenCharacters: 10,
    spokenSeconds: 1,
  });
  expect(JSON.stringify(diagnostics.playbackSnapshot())).not.toContain('Una frase.');
});

test.each([
  1, 2,
])('encodes %i-channel PCM as valid mono 64 kb/s MP3 with PCM duration', async channels => {
  generateSpeech.mockResolvedValue({
    audioBuffer: pcmWav(channels),
    contentType: 'audio/wav',
    model: 'google/gemini-3.8-flash-tts',
    voice: 'Kore',
  });
  const input = request();
  const result = await preparePlaybackAudio(input);
  expect(generateSpeech).toHaveBeenCalledWith({
    ...input,
    model: 'google/gemini-3.8-flash-tts',
    speed: 1,
  });
  expect(result).toMatchObject({ mediaType: 'audio/mpeg', durationSeconds: 1, voice: 'Kore' });
  // Independently inspect every MPEG-2 Layer III frame: 24 kHz, 64 kb/s, mono, 576 samples.
  const bytes = Buffer.from(result.bytes);
  let offset = 0;
  let frames = 0;
  while (offset < bytes.length) {
    const header = bytes.readUInt32BE(offset);
    expect(header >>> 21).toBe(0x7ff);
    expect((header >>> 19) & 3).toBe(2);
    expect((header >>> 17) & 3).toBe(1);
    expect((header >>> 12) & 15).toBe(8);
    expect((header >>> 10) & 3).toBe(1);
    expect((header >>> 6) & 3).toBe(3);
    offset += 192 + ((header >>> 9) & 1);
    frames += 1;
  }
  expect(offset).toBe(bytes.length);
  expect((frames * 576) / 24000).toBeGreaterThanOrEqual(1);
  // Encoder delay and padding occupy fewer than three extra frames for this fixture.
  expect((frames * 576) / 24000).toBeLessThan(1 + (3 * 576) / 24000);
});

// Three complete MPEG-1 Layer III silent frame payloads: 128 kb/s, 44.1 kHz.
const mp3Frames = () => {
  const frames = Buffer.alloc(417 * 3);
  for (let offset = 0; offset < frames.length; offset += 417)
    frames.writeUInt32BE(0xfffb90c0, offset);
  return frames;
};

test.each([
  'audio/mpeg',
  'audio/mp3',
])('re-encodes provider %s stereo as mono at the WAV bitrate', async contentType => {
  const sampleRate = 24000;
  const left = Int16Array.from({ length: sampleRate }, (_, index) =>
    Math.round(Math.sin((index * 2 * Math.PI * 440) / sampleRate) * 12000)
  );
  const right = Int16Array.from(left, sample => Math.round(sample / 2));
  const encoder = new Mp3Encoder(2, sampleRate, 128);
  const bytes = Buffer.concat(
    [encoder.encodeBuffer(left, right), encoder.flush()].map(chunk =>
      Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    )
  );
  generateSpeech.mockResolvedValue({
    audioBuffer: pcmWav(),
    contentType: 'audio/wav',
    model: 'wav-provider',
    voice: 'Kore',
  });
  const wavResult = await preparePlaybackAudio(request());
  const wavHeader = Buffer.from(wavResult.bytes).readUInt32BE();
  getConfig.mockResolvedValue({ ttsModel: 'x-ai/grok-voice-tts-1.0' });
  generateSpeech.mockResolvedValue({
    audioBuffer: Uint8Array.from(bytes).buffer,
    contentType,
    model: 'x-ai/grok-voice-tts-1.0',
    voice: 'Ara',
  });
  const result = await preparePlaybackAudio(request());
  const encoded = Buffer.from(result.bytes);
  expect(encoded).not.toEqual(bytes);
  expect(encoded.length).toBeLessThan(bytes.length);
  let offset = 0;
  while (offset < encoded.length) {
    const header = encoded.readUInt32BE(offset);
    expect((header >>> 12) & 15).toBe((wavHeader >>> 12) & 15);
    expect((header >>> 10) & 3).toBe((wavHeader >>> 10) & 3);
    expect((header >>> 6) & 3).toBe(3);
    offset += 192 + ((header >>> 9) & 1);
  }
  expect(offset).toBe(encoded.length);
  expect(result.durationSeconds).toBe(mp3DurationSeconds(encoded));
  expect(result.durationSeconds).toBeGreaterThanOrEqual(1);
  expect(result).toMatchObject({ model: 'x-ai/grok-voice-tts-1.0', voice: 'Ara' });
});

test('skips ID3 metadata and counts variable bitrate frames', () => {
  const tag = Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 4, 0, 0, 0, 0]);
  const highBitrateFrame = Buffer.alloc(626);
  highBitrateFrame.writeUInt32BE(0xfffbb0c0);
  const trailingTag = Buffer.alloc(128);
  trailingTag.write('TAG');
  expect(
    mp3DurationSeconds(Buffer.concat([tag, mp3Frames(), highBitrateFrame, trailingTag]))
  ).toBeCloseTo((4 * 1152) / 44100, 10);
});

test.each([
  Buffer.alloc(0),
  Buffer.from('not mp3'),
  mp3Frames().subarray(0, 100),
])('rejects missing or truncated MP3 frames', bytes => {
  expect(() => mp3DurationSeconds(bytes)).toThrow();
});

test('fails permanently without speech work when the text exceeds the request limit', async () => {
  await expect(
    preparePlaybackAudio({ ...request(), text: 'a'.repeat(MAX_TTS_TEXT_CHARS + 1) })
  ).rejects.toMatchObject({
    failure: { kind: 'permanent', code: 'lesson_playback_text_too_long' },
  });
  expect(generateSpeech).not.toHaveBeenCalled();
});

test('propagates cancellation before requesting speech', async () => {
  await expect(
    preparePlaybackAudio({ ...request(), signal: AbortSignal.abort() })
  ).rejects.toThrow();
  expect(generateSpeech).not.toHaveBeenCalled();
});

test('discards speech returned after cancellation', async () => {
  const controller = new AbortController();
  generateSpeech.mockImplementation(async () => {
    controller.abort();
    return { audioBuffer: pcmWav(), contentType: 'audio/wav' };
  });
  await expect(preparePlaybackAudio({ ...request(), signal: controller.signal })).rejects.toThrow();
});

test.each([
  'audio/ogg',
  'audio/wav',
  'audio/mpeg',
])('rejects unsupported or malformed %s audio', async contentType => {
  generateSpeech.mockResolvedValue({ audioBuffer: new ArrayBuffer(0), contentType });
  await expect(preparePlaybackAudio(request())).rejects.toThrow();
});

test('keeps a long standard-reader paragraph within provider request bounds and returns playable audio', async () => {
  generateSpeech.mockResolvedValue({
    audioBuffer: buildConformingSpeechMp3().buffer,
    contentType: 'audio/mpeg',
    model: 'tts-model',
    voice: 'Kore',
  });
  const text = 'Una lunga spiegazione matematica. '.repeat(400);
  const audio = await synthesizeSpeech({ text, model: 'tts-model', voice: 'Kore' });
  expect(generateSpeech.mock.calls.length).toBeGreaterThan(1);
  expect(
    generateSpeech.mock.calls.every(([request]) => request.text.length <= MAX_TTS_TEXT_CHARS)
  ).toBe(true);
  expect(generateSpeech.mock.calls.map(([request]) => request.text).join(' ')).toBe(text.trim());
  expect(audio.contentType).toBe('audio/mpeg');
  expect(mp3DurationSeconds(new Uint8Array(audio.audioBuffer))).toBeGreaterThan(1);
  const decoder = new MPEGDecoder();
  await decoder.ready;
  try {
    const decoded = decoder.decode(new Uint8Array(audio.audioBuffer));
    expect(decoded.errors).toEqual([]);
    expect(decoded.samplesDecoded).toBeGreaterThan(decoded.sampleRate);
  } finally {
    decoder.free();
  }
});
