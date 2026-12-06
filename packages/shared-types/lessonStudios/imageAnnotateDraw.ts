import { readerStudioViewports, type StudioViewport } from './chartDimensions';
import { buildImageAnnotateLayout, checkImageAnnotateLayout } from './imageAnnotate';
import type { ImageAnnotateSpec } from './imageAnnotateSpec';
import { type LayoutBounds, MIN_TEXT_GAP_PX, MIN_TEXT_PX } from './layoutValidation';
import { DIM } from './motion';
import { svg, VectorNode } from './vectorScene';

function rectangle(bounds: LayoutBounds) {
  return {
    x: bounds.left,
    y: bounds.top,
    width: bounds.right - bounds.left,
    height: bounds.bottom - bounds.top,
  };
}

function outline(bounds: LayoutBounds) {
  const { x, y, width, height } = rectangle(bounds);
  return `M${x} ${y}h${width}v${height}h${-width}Z`;
}

export function checkImageAnnotation(
  spec: ImageAnnotateSpec,
  cues: readonly number[],
  viewport: StudioViewport = readerStudioViewports.desktop
) {
  return checkImageAnnotateLayout(buildImageAnnotateLayout(spec, cues, viewport));
}

/** A viewport-sized vector surface makes measured Inter pixels equal rendered CSS pixels. */
export function drawImageAnnotation(
  spec: ImageAnnotateSpec,
  cues: number[],
  viewport: StudioViewport,
  imageUrl?: string
) {
  const layout = buildImageAnnotateLayout(spec, cues, viewport);
  const surface = new VectorNode(
    'svg',
    {
      class: 'chart image-annotation-chart',
      role: 'img',
      'aria-label': spec.alt,
      viewBox: `0 0 ${viewport.width} ${viewport.height}`,
    },
    viewport
  );
  const { width, height } = rectangle(layout.pictureStage);
  // Keep the SVG coordinate system fixed while the image itself changes size and position.
  const clipped = svg(surface, 'svg', {
    class: 'image-annotation-clip',
    width,
    height,
    style: `width:${width}px;height:${height}px;overflow:hidden`,
  });
  const backdrop = svg(clipped, 'rect', { class: 'image-annotation-backdrop' });
  const image = svg(clipped, 'image', { preserveAspectRatio: 'none', href: imageUrl ?? '' });
  const shade = svg(clipped, 'path', { 'fill-rule': 'evenodd', class: 'image-annotation-shade' });
  const guides =
    spec.overlay?.from.map(() => svg(clipped, 'line', { class: 'image-annotation-guide' })) ?? [];
  const point = svg(clipped, 'circle', { r: 3, class: 'image-annotation-point' });
  // The source can carry labels anywhere. Preserve its pixels beneath every annotation.
  for (const guide of guides) guide.opacity = DIM;
  point.opacity = DIM;
  const labelGroup = svg(surface, 'g', {});
  const label = svg(labelGroup, 'text', { class: 'image-annotation-label' });
  label.label = { style: 'pill-text', size: MIN_TEXT_PX, anchor: 'middle' };

  return {
    surface,
    checks: checkImageAnnotateLayout(layout),
    cuts: cues.map(cue => cue / 1000),
    seek(time: number, reduced: boolean) {
      const frame = layout.frameAt(time, reduced);
      surface.data.imageCreditRight = String(viewport.width - frame.clip.right);
      surface.data.imageCreditTop = String(
        (frame.label?.bounds.bottom ?? frame.clip.bottom) + MIN_TEXT_GAP_PX
      );
      Object.assign(backdrop.attrs, rectangle(frame.clip));
      Object.assign(image.attrs, rectangle(frame.image));
      shade.attrs.d = frame.focus ? outline(frame.clip) + outline(frame.focus) : '';
      shade.opacity = frame.shade;
      guides.forEach((guide, index) => {
        const ray = frame.rays[index];
        guide.attrs.visibility = ray ? 'visible' : 'hidden';
        if (ray)
          Object.assign(guide.attrs, {
            x1: ray.from[0],
            y1: ray.from[1],
            x2: ray.to[0],
            y2: ray.to[1],
          });
      });
      point.attrs.visibility = frame.point ? 'visible' : 'hidden';
      if (frame.point) Object.assign(point.attrs, { cx: frame.point[0], cy: frame.point[1] });
      labelGroup.attrs.visibility = frame.label ? 'visible' : 'hidden';
      if (frame.label) {
        const { text, x, y } = frame.label;
        Object.assign(label.attrs, { x, y });
        label.textContent = text;
      }
    },
  };
}
