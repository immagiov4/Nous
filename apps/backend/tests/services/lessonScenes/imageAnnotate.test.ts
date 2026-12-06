import { readerStudioViewports } from '@shared/lessonStudios/chartDimensions';
import {
  buildImageAnnotateLayout,
  checkImageAnnotateLayout,
} from '@shared/lessonStudios/imageAnnotate';
import { drawImageAnnotation } from '@shared/lessonStudios/imageAnnotateDraw';
import {
  ImageAnnotateSpecSchema,
  ImageAnnotationSchema,
} from '@shared/lessonStudios/imageAnnotateSpec';
import { MOVE } from '@shared/lessonStudios/motion';
import { boxDistance } from '@shared/lessonStudios/vectorBounds';
import { assert, expect, test } from 'vitest';
import { imageAnnotateGold } from './imageAnnotateGold';

test('draws a zero-beat illustration at the same bounds throughout playback', () => {
  const spec = ImageAnnotateSpecSchema.parse({ ...imageAnnotateGold[0], beats: [] });
  const drawing = drawImageAnnotation(spec, [], readerStudioViewports.desktop, 'blob:illustration');
  const [clip] = drawing.surface.children;
  const image = clip.children.find(node => node.tag === 'image');
  const shade = clip.children.find(node => node.tag === 'path');
  expect(drawing.checks).toEqual([]);
  expect(drawing.cuts).toEqual([]);
  drawing.seek(0, false);
  const initial = { ...image?.attrs };
  expect(initial).toMatchObject({ href: 'blob:illustration', width: expect.any(Number) });
  for (const time of [16, 500, 3000, 0]) {
    drawing.seek(time, false);
    expect(image?.attrs).toEqual(initial);
    expect(shade?.attrs.d).toBe('');
    expect(shade?.opacity).toBe(0);
    for (const mark of clip.children.filter(node => ['line', 'circle'].includes(node.tag)))
      expect(mark.attrs.visibility).toBe('hidden');
  }
});

test('zooms out monotonically inside one raster viewport', () => {
  const spec = ImageAnnotateSpecSchema.parse({
    ...imageAnnotateGold[0],
    beats: [
      { at: 'b1', region: { x: 0.1, y: 0.2, w: 0.3, h: 0.3 } },
      { at: 'b2', label: 'Overview' },
    ],
  });
  const viewport = readerStudioViewports.desktop;
  const overviewAt = 2000;
  const drawing = drawImageAnnotation(spec, [0, overviewAt], viewport);
  const [clip] = drawing.surface.children;
  const image = clip.children.find(node => node.tag === 'image');
  assert(image);
  drawing.seek(-1, false);
  const overview = { ...image.attrs };
  const viewportBefore = { ...clip.attrs };
  drawing.seek(overviewAt, false);
  const zoomed = { ...image.attrs };
  expect(Number(zoomed.width)).toBeGreaterThan(Number(overview.width));
  let previous = zoomed;
  const duration = MOVE.duration * 1000;
  for (let frame = 1; frame <= 32; frame++) {
    drawing.seek(overviewAt + (duration * frame) / 32, false);
    for (const coordinate of ['x', 'y', 'width', 'height']) {
      const direction = Math.sign(Number(overview[coordinate]) - Number(zoomed[coordinate]));
      expect(
        direction * (image.number(coordinate) - Number(previous[coordinate]))
      ).toBeGreaterThanOrEqual(0);
    }
    expect(clip.attrs).toEqual(viewportBefore);
    previous = { ...image.attrs };
  }
  expect(image.attrs).toEqual(overview);
});

test('preserves legacy Commons specs and draws generated panels without a Commons link', () => {
  const legacy = imageAnnotateGold[0];
  expect(ImageAnnotationSchema.parse(legacy)).toEqual(legacy);
  expect(ImageAnnotateSpecSchema.parse(legacy)).toEqual(legacy);
  const image = {
    kind: 'generated',
    provider: 'openrouter',
    model: 'example/image-model',
    atlasId: 'atlas-1',
    panelIndex: 0,
    width: legacy.image.width,
    height: legacy.image.height,
  };
  const spec = ImageAnnotateSpecSchema.parse({ ...legacy, image });
  expect(spec.image).toEqual({ ...image, credit: 'AI illustration' });
  expect(ImageAnnotationSchema.parse({ ...legacy, image })).toEqual(spec);
  expect(
    checkImageAnnotateLayout(
      buildImageAnnotateLayout(spec, [250, 2250, 4250], readerStudioViewports.desktop)
    )
  ).toEqual([]);
  expect(
    ImageAnnotateSpecSchema.safeParse({ ...legacy, image: { ...image, model: ' ' } }).success
  ).toBe(false);
  expect(
    ImageAnnotateSpecSchema.safeParse({
      ...legacy,
      image: { ...legacy.image, kind: 'commons', source: 'https://example.com/image' },
    }).success
  ).toBe(false);
});

test.each(
  Object.entries({
    ...readerStudioViewports,
    wideDesktop: { width: 650, height: 330 },
    widePhone: { width: 350, height: 178 },
  })
)('%s maintains the gold picture, highlights and guide marks at any seek', (_, viewport) => {
  for (const raw of imageAnnotateGold) {
    const spec = ImageAnnotateSpecSchema.parse(raw);
    const times = spec.beats.map((_, index) => 250 + index * 2000);
    const layout = buildImageAnnotateLayout(spec, times, viewport);
    expect(checkImageAnnotateLayout(layout)).toEqual([]);
    const intro = layout.frameAt(0);
    expect(intro.image).toEqual(intro.clip);
    expect(intro.focus).toBeUndefined();
    for (const [index, beat] of spec.beats.entries()) {
      const time = times[index];
      const settled = layout.frameAt(time, true);
      expect(layout.frameAt(time + 500)).toEqual(settled);
      expect(Boolean(settled.focus)).toBe(Boolean(beat.region));
      expect(settled.label?.text).toBe(beat.label);
      expect(settled.rays).toHaveLength(beat.showOverlay ? (spec.overlay?.from.length ?? 0) : 0);
      expect(Boolean(settled.point)).toBe(Boolean(beat.showOverlay));
      for (let offset = 0; offset <= 600; offset += 25) {
        const frame = layout.frameAt(time + offset);
        expect(frame.clip.right).toBeGreaterThan(frame.clip.left);
        expect(frame.clip.bottom).toBeGreaterThan(frame.clip.top);
        for (const ray of frame.rays) {
          for (const [x, y] of [ray.from, ray.to]) {
            expect(x).toBeGreaterThanOrEqual(frame.clip.left);
            expect(x).toBeLessThanOrEqual(frame.clip.right);
            expect(y).toBeGreaterThanOrEqual(frame.clip.top);
            expect(y).toBeLessThanOrEqual(frame.clip.bottom);
          }
        }
        if (frame.label) {
          expect(frame.label.fontPx).toBeGreaterThanOrEqual(14);
          expect(boxDistance(frame.label.bounds, frame.clip)).toBeGreaterThanOrEqual(8);
        }
      }
      expect(layout.frameAt(time + 500)).toEqual(settled);
    }
  }
});

test('rejects a stage that cannot fit an authored annotation', () => {
  const raw = imageAnnotateGold[0];
  const viewport = readerStudioViewports.phone;
  const spec = ImageAnnotateSpecSchema.parse({
    ...raw,
    image: { ...raw.image, width: 100, height: 300 },
    overlay: undefined,
    beats: [{ at: 'b1', region: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 }, label: 'Il centro' }],
  });
  const layout = buildImageAnnotateLayout(spec, [0], viewport);
  const frame = layout.frameAt(500);
  assert(frame.label);
  expect(frame.label.shape.glyphs.length).toBeGreaterThan(0);
  expect(boxDistance(frame.label.bounds, frame.clip)).toBeGreaterThanOrEqual(8);
  const long = {
    ...spec,
    beats: [{ ...spec.beats[0], label: 'Precipitazioni particolarmente intense' }],
  };
  const crowded = buildImageAnnotateLayout(long, [0], { width: 110, height: viewport.height });
  expect(checkImageAnnotateLayout(crowded)).toContain('label-placement');
  expect(crowded.frameAt(500).focus).toBeDefined();
});

test('a brief guided beat shows its label and guides before the next cue', () => {
  const spec = ImageAnnotateSpecSchema.parse(imageAnnotateGold[0]);
  const layout = buildImageAnnotateLayout(spec, [0, 100, 200], readerStudioViewports.phone);
  const frame = layout.frameAt(150);
  expect(frame.label?.text).toBe(spec.beats[1].label);
  expect(frame.rays).toHaveLength(spec.overlay?.from.length ?? 0);
  expect(layout.frameAt(200).label?.text).toBe(spec.beats[2].label);
});

test.each([0, 1])('keeps source pixels visible beneath annotations in gold %s', gold => {
  const spec = ImageAnnotateSpecSchema.parse(imageAnnotateGold[gold]);
  const cues = spec.beats.map((_, index) => index * 2000);
  const drawing = drawImageAnnotation(spec, cues, readerStudioViewports.desktopTall);
  const [clip] = drawing.surface.children;
  const sourceIndex = clip.children.findIndex(node => node.tag === 'image');
  expect(sourceIndex).toBeGreaterThanOrEqual(0);

  for (const [index, beat] of spec.beats.entries()) {
    if (!beat.region) continue;
    drawing.seek(cues[index], true);
    const overlays = clip.children
      .slice(sourceIndex + 1)
      .filter(node => node.attrs.visibility !== 'hidden');
    expect(overlays.some(node => node.tag === 'path' && node.attrs.d)).toBe(true);
    for (const overlay of overlays) {
      expect(overlay.opacity ?? 1).toBeGreaterThan(0);
      expect(overlay.opacity ?? 1).toBeLessThan(1);
    }
  }
});

test('rejects regions outside the image and an overlay reference without data', () => {
  const raw = imageAnnotateGold[0];
  for (const beat of [{ region: { x: 0.8, y: 0, w: 0.5, h: 0.5 } }, { showOverlay: true }]) {
    expect(
      ImageAnnotateSpecSchema.safeParse({
        ...raw,
        overlay: undefined,
        beats: [{ at: 'b1', ...beat }],
      }).success
    ).toBe(false);
  }
});
