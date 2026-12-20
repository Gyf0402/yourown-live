import type { LayoutMode } from '../../shared/types';

export const LAYOUT_GLYPH_RECTS: Record<LayoutMode, [number, number, number, number][]> = {
  '1x1': [[1, 1, 14, 10]],
  '1x2': [[1, 1, 6.5, 10], [8.5, 1, 6.5, 10]],
  '2x1': [[1, 1, 14, 4.5], [1, 6.5, 14, 4.5]],
  '1+2': [[1, 1, 8, 10], [10, 1, 5, 4.5], [10, 6.5, 5, 4.5]],
  '2x2': [[1, 1, 6.5, 4.5], [8.5, 1, 6.5, 4.5], [1, 6.5, 6.5, 4.5], [8.5, 6.5, 6.5, 4.5]],
  stage: [[1, 1, 14, 6.2], [1, 8.2, 4, 2.8], [6, 8.2, 4, 2.8], [11, 8.2, 4, 2.8]],
};

export function LayoutGlyph({ mode }: { mode: LayoutMode }) {
  return (
    <svg className="layout-glyph" width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
      {LAYOUT_GLYPH_RECTS[mode].map(([x, y, w, h], i) => (
        <rect key={i} x={x} y={y} width={w} height={h} rx={1.6} />
      ))}
    </svg>
  );
}
