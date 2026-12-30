export type AnchorRect = { left: number; top: number; right: number; bottom: number; width: number; height: number };

export function computeMenuPosition(input: {
  anchor: AnchorRect;
  menuWidth: number;
  menuHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  preferAbove?: boolean;
  gap?: number;
}): { left: number; top: number; width: number } {
  const gap = input.gap ?? 6;
  const margin = 8;
  const maxWidth = Math.max(120, Math.min(input.viewportWidth - margin * 2, 420));
  const minWidth = Math.min(Math.max(input.anchor.width, 180), maxWidth);
  const width = Math.max(minWidth, Math.min(Math.max(input.menuWidth, input.anchor.width), maxWidth));
  const height = Math.min(input.menuHeight, input.viewportHeight - margin * 2);

  const spaceAbove = input.anchor.top - gap - margin;
  const spaceBelow = input.viewportHeight - input.anchor.bottom - gap - margin;
  const preferAbove = input.preferAbove !== false;
  const openAbove = preferAbove
    ? spaceAbove >= height || spaceAbove >= spaceBelow
    : spaceBelow < height && spaceAbove > spaceBelow;

  const desiredTop = openAbove ? input.anchor.top - height - gap : input.anchor.bottom + gap;
  const top = Math.max(margin, Math.min(desiredTop, input.viewportHeight - height - margin));
  const left = Math.max(margin, Math.min(input.anchor.left, input.viewportWidth - width - margin));
  return { left: Math.round(left), top: Math.round(top), width: Math.round(width) };
}
