import devFontUrl from '@shared/lessonStudios/InterVariable.woff2?inline';
import builtFontUrl from '@shared/lessonStudios/InterVariable.woff2?url';

// Vite's Windows /@fs/ asset server strips the drive letter from paths outside the app root.
const fontUrl = import.meta.env.DEV ? devFontUrl : builtFontUrl;

let bytes: Uint8Array<ArrayBuffer> | undefined;
let loading: Promise<Uint8Array<ArrayBuffer>> | undefined;
let previousLoadFailed = false;

export function isStudioInterFontLoaded() {
  return bytes !== undefined;
}

// Studio entry waits for the asset before synchronous layout and glyph shaping begin.
export function loadStudioInterFont() {
  const initialCache = process.env.NODE_ENV === 'production' ? 'force-cache' : 'default';
  loading ??= fetch(fontUrl, {
    cache: previousLoadFailed ? 'reload' : initialCache,
  })
    .then(async response => {
      if (!response.ok) throw new Error(`Studio font load failed (${response.status})`);
      const font = new Uint8Array(await response.arrayBuffer());
      const [w, o, f, two] = font;
      if (w !== 0x77 || o !== 0x4f || f !== 0x46 || two !== 0x32) {
        throw new Error('Studio font response does not have a WOFF2 signature');
      }
      bytes = font;
      return bytes;
    })
    .catch((error: unknown) => {
      previousLoadFailed = true;
      loading = undefined;
      throw error;
    });
  return loading;
}

export function readStudioInterFont(): Uint8Array<ArrayBuffer> {
  if (!bytes) throw new Error('Studio font must be loaded before text layout');
  return bytes;
}
