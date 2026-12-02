import { buffer } from 'node:stream/consumers';
import { Mp3Encoder } from '@breezystack/lamejs';
import { MPEGDecoder } from 'mpg123-decoder';

const PCM_BYTES_PER_SAMPLE = Int16Array.BYTES_PER_ELEMENT;
const PCM16_MAGNITUDE = 2 ** (PCM_BYTES_PER_SAMPLE * 8 - 1);

const decodeWav = (wav, headerBytes) => {
  const channels = wav.readUInt16LE(22);
  const sampleRate = wav.readUInt32LE(24);
  const blockAlign = channels * PCM_BYTES_PER_SAMPLE;
  const samples = new Int16Array((wav.length - headerBytes) / blockAlign);
  for (let frame = 0; frame < samples.length; frame += 1) {
    let sum = 0;
    for (let channel = 0; channel < channels; channel += 1) {
      sum += wav.readInt16LE(headerBytes + frame * blockAlign + channel * PCM_BYTES_PER_SAMPLE);
    }
    samples[frame] = Math.round(sum / channels);
  }
  return { samples, sampleRate };
};

const decodeMp3 = async (input, verifyOnly) => {
  const decoder = new MPEGDecoder();
  await decoder.ready;
  try {
    const { channelData, samplesDecoded, sampleRate, errors } = decoder.decode(input);
    if (errors.length || !samplesDecoded || !sampleRate || !channelData.length) {
      throw new Error('Invalid TTS MP3 audio.');
    }
    if (verifyOnly) return null;
    const samples = new Int16Array(samplesDecoded);
    for (let frame = 0; frame < samples.length; frame += 1) {
      let sum = 0;
      for (const channel of channelData) sum += channel[frame];
      const mono = Math.max(-1, Math.min(1, sum / channelData.length));
      samples[frame] = Math.round(mono * (mono < 0 ? PCM16_MAGNITUDE : PCM16_MAGNITUDE - 1));
    }
    return { samples, sampleRate };
  } finally {
    decoder.free();
  }
};

const assertMonoMp3SideInfo = (input, sampleRate, bitrate) => {
  const mpeg1 = ((input[1] >>> 3) & 3) === 3;
  const frameSamples = mpeg1 ? 1152 : 576;
  const frameBytes = Math.floor((frameSamples * bitrate * 125) / sampleRate);
  // mpg123 can conceal invalid granules. Each big_values field describes pairs of spectral lines.
  const bigValuesBits = mpeg1 ? [30, 89] : [21];
  for (
    let offset = 0;
    offset < input.length;
    offset += frameBytes + ((input[offset + 2] >>> 1) & 1)
  ) {
    const sideInfo = offset + 4 + (input[offset + 1] & 1 ? 0 : 2);
    for (const bit of bigValuesBits) {
      const field = input.readUIntBE(sideInfo + (bit >>> 3), 3);
      if (((field >>> (15 - (bit & 7))) & 0x1ff) > 288) {
        throw new Error('Invalid TTS MP3 audio.');
      }
    }
  }
};

const [format, channels, bitrate, headerBytes, sampleRate] = process.argv.slice(2);
const input = await buffer(process.stdin);
if (format === 'verify-mp3') assertMonoMp3SideInfo(input, Number(sampleRate), Number(bitrate));
const decoded =
  format === 'wav'
    ? decodeWav(input, Number(headerBytes))
    : await decodeMp3(input, format === 'verify-mp3');
if (decoded) {
  const { samples, sampleRate } = decoded;
  const encoder = new Mp3Encoder(Number(channels), sampleRate, Number(bitrate));
  for (const chunk of [encoder.encodeBuffer(samples), encoder.flush()]) {
    process.stdout.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
  }
}
