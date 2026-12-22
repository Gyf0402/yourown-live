import type { CustomLayoutTemplateId, LayoutMode } from '../../shared/types';

export const LAYOUT_GLYPH_RECTS: Record<LayoutMode, [number, number, number, number][]> = {
  '1x1': [[1, 1, 14, 10]],
  '1x2': [[1, 1, 6.5, 10], [8.5, 1, 6.5, 10]],
  '2x1': [[1, 1, 14, 4.5], [1, 6.5, 14, 4.5]],
  '1+2': [[1, 1, 8, 10], [10, 1, 5, 4.5], [10, 6.5, 5, 4.5]],
  '2x2': [[1, 1, 6.5, 4.5], [8.5, 1, 6.5, 4.5], [1, 6.5, 6.5, 4.5], [8.5, 6.5, 6.5, 4.5]],
  stage: [[1, 1, 14, 6.2], [1, 8.2, 4, 2.8], [6, 8.2, 4, 2.8], [11, 8.2, 4, 2.8]],
  custom: [[1, 1, 14, 4.6], [1, 6.6, 6.5, 4.4], [8.5, 6.6, 6.5, 4.4]],
};

export const CUSTOM_TEMPLATE_GLYPH_RECTS: Record<
  CustomLayoutTemplateId,
  [number, number, number, number][]
> = {
  'top-1-bottom-2': [[1, 1, 14, 5], [1, 7, 6.5, 4], [8.5, 7, 6.5, 4]],
  'top-2-bottom-1': [[1, 1, 6.5, 4], [8.5, 1, 6.5, 4], [1, 6, 14, 5]],
  'left-1-right-2': [[1, 1, 8, 10], [10, 1, 5, 4.5], [10, 6.5, 5, 4.5]],
  'left-2-right-1': [[1, 1, 5, 4.5], [1, 6.5, 5, 4.5], [7, 1, 8, 10]],
  'grid-2x2': [[1, 1, 6.5, 4.5], [8.5, 1, 6.5, 4.5], [1, 6.5, 6.5, 4.5], [8.5, 6.5, 6.5, 4.5]],
  'cols-3': [[1, 1, 4, 10], [6, 1, 4, 10], [11, 1, 4, 10]],
  'grid-2x3': [
    [1, 1, 4, 4.5], [6, 1, 4, 4.5], [11, 1, 4, 4.5],
    [1, 6.5, 4, 4.5], [6, 6.5, 4, 4.5], [11, 6.5, 4, 4.5],
  ],
  'grid-3x3': [
    [1, 1, 4, 2.6], [6, 1, 4, 2.6], [11, 1, 4, 2.6],
    [1, 4.7, 4, 2.6], [6, 4.7, 4, 2.6], [11, 4.7, 4, 2.6],
    [1, 8.4, 4, 2.6], [6, 8.4, 4, 2.6], [11, 8.4, 4, 2.6],
  ],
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

export function CustomTemplateGlyph({ templateId }: { templateId: CustomLayoutTemplateId }) {
  return (
    <svg className="layout-glyph" width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
      {CUSTOM_TEMPLATE_GLYPH_RECTS[templateId].map(([x, y, w, h], i) => (
        <rect key={i} x={x} y={y} width={w} height={h} rx={1} />
      ))}
    </svg>
  );
}
