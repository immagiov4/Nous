import { readFileSync } from 'node:fs';

let bytes: Uint8Array<ArrayBuffer> | undefined;

/** Unmodified Inter Variable 4.001 (git-9221beed3), distributed under the SIL OFL. */
export function readStudioInterFont(): Uint8Array<ArrayBuffer> {
  bytes ??= Uint8Array.from(readFileSync(new URL('./InterVariable.woff2', import.meta.url)));
  return bytes;
}

export async function loadStudioInterFont() {
  return readStudioInterFont();
}
