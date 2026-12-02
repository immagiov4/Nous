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

const decodeMp3 = async input => {
  const decoder = new MPEGDecoder();
  await decoder.ready;
  try {
    const { channelData, samplesDecoded, sampleRate, errors } = decoder.decode(input);
    if (errors.length || !samplesDecoded || !sampleRate || !channelData.length) {
      throw new Error('Invalid TTS MP3 audio.');
    }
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

const [format, channels, bitrate, headerBytes] = process.argv.slice(2);
const input = await buffer(process.stdin);
const { samples, sampleRate } =
  format === 'wav' ? decodeWav(input, Number(headerBytes)) : await decodeMp3(input);
const encoder = new Mp3Encoder(Number(channels), sampleRate, Number(bitrate));
for (const chunk of [encoder.encodeBuffer(samples), encoder.flush()]) {
  process.stdout.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
}
