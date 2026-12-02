import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { GeneratedSpeechAudio } from '../../types/index.js';
import { mp3DurationSeconds } from '../../utils/mp3Duration.js';

const MP3_BITRATE_KBPS = 64;
const MP3_MONO_CHANNELS = 1;
const PCM_BYTES_PER_SAMPLE = 2;
const PCM_WAV_HEADER_BYTES = 44;

const readSpeechWav = (wav: Buffer) => {
  if (
    wav.length <= PCM_WAV_HEADER_BYTES ||
    wav.toString('ascii', 0, 4) !== 'RIFF' ||
    wav.toString('ascii', 8, 16) !== 'WAVEfmt ' ||
    wav.readUInt32LE(16) !== 16 ||
    wav.readUInt16LE(20) !== 1 ||
    wav.readUInt16LE(34) !== 16 ||
    wav.toString('ascii', 36, 40) !== 'data' ||
    wav.readUInt32LE(40) !== wav.length - PCM_WAV_HEADER_BYTES
  ) {
    throw new Error('Expected the TTS client PCM16 WAV format.');
  }
  const channels = wav.readUInt16LE(22);
  const sampleRate = wav.readUInt32LE(24);
  const blockAlign = channels * PCM_BYTES_PER_SAMPLE;
  const pcmBytes = wav.length - PCM_WAV_HEADER_BYTES;
  if (!channels || !sampleRate || pcmBytes % blockAlign !== 0) {
    throw new Error('Invalid TTS PCM sample layout.');
  }
  return { sampleRate, durationSeconds: pcmBytes / blockAlign / sampleRate, conformingFrames: 0 };
};

const countRawMonoSpeechMp3Frames = (
  bytes: Buffer,
  first: number,
  version: number,
  sampleRate: number
): number => {
  const frameSamples = version === 3 ? 1152 : 576;
  const frameBytes = Math.floor((frameSamples * MP3_BITRATE_KBPS * 125) / sampleRate);
  const bitrateIndex = version === 3 ? 5 : 8;
  const headerMask = 0xfffefcc0; // Sync, MPEG version/layer, bitrate, sample rate and channel mode.
  const expected = (first & 0xfffe0c00) | (bitrateIndex << 12) | (3 << 6);
  if ((first & headerMask) !== expected) return 0;
  const sideInfoEnd = 4 + ((first >>> 16) & 1 ? 0 : 2) + (version === 3 ? 17 : 9);
  if (['Info', 'Xing'].includes(bytes.toString('ascii', sideInfoEnd, sideInfoEnd + 4))) return 0;
  let offset = 0;
  let frameCount = 0;
  while (offset + 4 <= bytes.length) {
    const header = bytes.readUInt32BE(offset);
    if ((header & headerMask) !== expected) return 0;
    offset += frameBytes + ((header >>> 9) & 1);
    frameCount += 1;
  }
  return offset === bytes.length ? frameCount : 0;
};

const readSpeechMp3 = (bytes: Buffer) => {
  const durationSeconds = mp3DurationSeconds(bytes);
  const tagged = bytes.toString('ascii', 0, 3) === 'ID3';
  const footerBytes = tagged && bytes[3] === 4 && bytes[5] & 0x10 ? 10 : 0;
  const start = tagged
    ? 10 + bytes.subarray(6, 10).reduce((size, byte) => size * 128 + byte, 0) + footerBytes
    : 0;
  const first = bytes.readUInt32BE(start);
  const version = (first >>> 19) & 3;
  const sampleRate = [44100, 48000, 32000][(first >>> 10) & 3] / [4, 0, 2, 1][version];
  return {
    sampleRate,
    durationSeconds,
    conformingFrames: tagged ? 0 : countRawMonoSpeechMp3Frames(bytes, first, version, sampleRate),
  };
};

const runEncoder = (
  executable: string,
  args: string[],
  input: Buffer,
  signal?: AbortSignal
): Promise<Buffer> => {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const chunks: Buffer[] = [];
    let processError: Error | undefined;
    const abort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', abort, { once: true });
    child.on('error', error => {
      processError = error;
    });
    child.stdin.on('error', error => {
      processError ??= error;
    });
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.once('close', code => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) reject(signal.reason);
      else if (processError) reject(processError);
      else if (code !== 0) reject(new Error('Speech encoder process failed.'));
      else resolve(Buffer.concat(chunks));
    });
    if (signal?.aborted) abort();
    else child.stdin.end(input);
  });
};

const isMissingExecutable = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT';

/** Normalize provider WAV or MP3 into the shared mono speech format. */
export const encodeSpeechAudio = async (
  audio: Pick<GeneratedSpeechAudio, 'contentType' | 'audioBuffer'>,
  signal?: AbortSignal
) => {
  signal?.throwIfAborted();
  const started = performance.now();
  const input = Buffer.from(audio.audioBuffer);
  const mediaType = audio.contentType.split(';', 1)[0].trim().toLowerCase();
  const wav = mediaType === 'audio/wav';
  if (!wav && mediaType !== 'audio/mp3' && mediaType !== 'audio/mpeg') {
    throw new Error('Unsupported TTS audio format.');
  }
  const metadata = wav ? readSpeechWav(input) : readSpeechMp3(input);
  const track = (path: 'passthrough' | 'ffmpeg' | 'worker', bytes: Buffer) => {
    const durationSeconds =
      wav || path === 'passthrough' ? metadata.durationSeconds : mp3DurationSeconds(bytes);
    console.info('[Nous][Speech] MP3 encoding', {
      path,
      durationMs: Math.round(performance.now() - started),
      audioDurationSeconds: durationSeconds,
    });
    return { bytes, durationSeconds };
  };

  const { conformingFrames } = metadata;
  const passthrough = conformingFrames > 0;
  const format = wav ? 'wav' : 'mp3';
  const ffmpegOutput = passthrough
    ? ['-f', 'null', 'pipe:1']
    : [
        '-c:a',
        'libmp3lame',
        '-ar',
        String(metadata.sampleRate),
        '-ac',
        String(MP3_MONO_CHANNELS),
        '-b:a',
        `${MP3_BITRATE_KBPS}k`,
        '-write_xing',
        '0',
        '-id3v2_version',
        '0',
        '-f',
        'mp3',
        'pipe:1',
      ];
  // The FFmpeg MP3 demuxer needs two frames to probe. mpg123 can validate a single frame.
  if (conformingFrames !== 1) {
    try {
      const encoded = await runEncoder(
        'ffmpeg',
        [
          '-v',
          'error',
          '-xerror',
          '-err_detect',
          'explode',
          '-f',
          format,
          '-i',
          'pipe:0',
          ...ffmpegOutput,
        ],
        input,
        signal
      );
      return passthrough ? track('passthrough', input) : track('ffmpeg', encoded);
    } catch (error) {
      signal?.throwIfAborted();
      if (!isMissingExecutable(error)) throw error;
    }
  }

  const encoded = await runEncoder(
    process.execPath,
    [
      fileURLToPath(new URL('./speechAudioEncoder.mjs', import.meta.url)),
      passthrough ? 'verify-mp3' : format,
      String(MP3_MONO_CHANNELS),
      String(MP3_BITRATE_KBPS),
      String(PCM_WAV_HEADER_BYTES),
      String(metadata.sampleRate),
    ],
    input,
    signal
  );
  return passthrough ? track('passthrough', input) : track('worker', encoded);
};
