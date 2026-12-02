import fontUrl from '@shared/lessonStudios/InterVariable.woff2?url';

let bytes: Uint8Array<ArrayBuffer> | undefined;
let loading: Promise<Uint8Array<ArrayBuffer>> | undefined;

export function isStudioInterFontLoaded() {
  return bytes !== undefined;
}

// Studio entry waits for the asset before synchronous layout and glyph shaping begin.
export function loadStudioInterFont() {
  loading ??= fetch(fontUrl, {
    cache: process.env.NODE_ENV === 'production' ? 'force-cache' : 'default',
  })
    .then(async response => {
      if (!response.ok) throw new Error(`Studio font load failed (${response.status})`);
      bytes = new Uint8Array(await response.arrayBuffer());
      return bytes;
    })
    .catch((error: unknown) => {
      loading = undefined;
      throw error;
    });
  return loading;
}

export function readStudioInterFont(): Uint8Array<ArrayBuffer> {
  if (!bytes) throw new Error('Studio font must be loaded before text layout');
  return bytes;
}
