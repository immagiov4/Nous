import { MIN_TEXT_GAP_PX } from './layoutValidation';
import { studioTextShape } from './studioTypography';
import type { Point } from './vectorScene';

const CHIP_INSET = 3;

const measure = (label: string) => studioTextShape(label, 'diagram-label', 'middle').bounds;

function wrapLabel(label: string, width: number) {
  const lines: string[] = [];
  for (const row of label.split('\n')) {
    let current = '';
    for (const word of row.split(/\s+/u)) {
      const candidate = current ? `${current} ${word}` : word;
      const bounds = measure(candidate);
      if (current && bounds.right - bounds.left > width) {
        lines.push(current);
        current = word;
      } else current = candidate;
    }
    lines.push(current);
  }
  return lines.join('\n');
}

export function placeCompactLane(
  nodes: readonly { id: string; label: string }[],
  { width, top, bottom }: { width: number; top: number; bottom: number }
) {
  const gap = MIN_TEXT_GAP_PX;
  const availableWidth = width - 2 * gap;
  const chips = nodes.map(node => {
    const label = wrapLabel(node.label, availableWidth - 2 * CHIP_INSET);
    const bounds = measure(label);
    return {
      ...node,
      label,
      width: bounds.right - bounds.left + 2 * CHIP_INSET,
      height: bounds.bottom - bounds.top + 2 * CHIP_INSET,
    };
  });
  const rows: (typeof chips)[] = [[]];
  let rowWidth = 0;
  for (const chip of chips) {
    if (rowWidth && rowWidth + gap + chip.width > availableWidth) {
      rows.push([]);
      rowWidth = 0;
    }
    rows[rows.length - 1].push(chip);
    rowWidth += chip.width + (rowWidth ? gap : 0);
  }
  const heights = rows.map(row => Math.max(...row.map(chip => chip.height)));
  const height = heights.reduce((sum, item) => sum + item, 0) + (rows.length - 1) * gap;
  let y = Math.max(top, top + (bottom - top - height) / 2);
  return new Map(
    rows.flatMap((row, index) => {
      const span = row.reduce((sum, chip) => sum + chip.width, 0) + (row.length - 1) * gap;
      let x = Math.max(gap, (width - span) / 2);
      const rowY = y + heights[index] / 2;
      y += heights[index] + gap;
      return row.map(chip => {
        const at: Point = [x + chip.width / 2, rowY];
        x += chip.width + gap;
        return [chip.id, { label: chip.label, at, size: 0, chip }] as const;
      });
    })
  );
}
