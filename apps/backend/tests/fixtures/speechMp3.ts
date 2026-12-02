import { Mp3Encoder } from '@breezystack/lamejs';

/** A playable one-second provider response that needs no transcoding. */
export const buildConformingSpeechMp3 = (): Uint8Array<ArrayBuffer> => {
  const encoder = new Mp3Encoder(1, 24000, 64);
  const bytes = Buffer.concat(
    [encoder.encodeBuffer(new Int16Array(24000)), encoder.flush()].map(chunk =>
      Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    )
  );
  return Uint8Array.from(bytes);
};
