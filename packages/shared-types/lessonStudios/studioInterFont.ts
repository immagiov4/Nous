import { readFileSync } from 'node:fs';
import { join } from 'node:path';

let bytes: Uint8Array<ArrayBuffer> | undefined;

export function isStudioInterFontLoaded() {
  return bytes !== undefined;
}

/** Unmodified Inter Variable 4.001 (git-9221beed3), distributed under the SIL OFL. */
export function readStudioInterFont(): Uint8Array<ArrayBuffer> {
  // Vitest's JSDOM transform can give asset URLs a browser origin.
  bytes ??= Uint8Array.from(readFileSync(join(import.meta.dirname, 'InterVariable.woff2')));
  return bytes;
}

export async function loadStudioInterFont() {
  return readStudioInterFont();
}
