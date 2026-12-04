export type WidgetAnchor = 'tl' | 'tr' | 'bl' | 'br';

export interface WidgetPositionData {
  anchor: WidgetAnchor;
  offsetX: number;
  offsetY: number;
  width?: number;
  height?: number;
  version?: number;
}

export interface WidgetDefaultPosition {
  x: number;
  y: number;
  isRight?: boolean;
  isBottom?: boolean;
}

export interface WidgetRegistryRect {
  x: number;
  y: number;
  w: number;
  h: number;
  isRight?: boolean;
  isBottom?: boolean;
}

export interface ViewportDimensions {
  width: number;
  height: number;
}

export interface WidgetCoordinates {
  x: number;
  y: number;
}

export interface WidgetAnchorResolution {
  anchor: WidgetAnchor;
  offsetX: number;
  offsetY: number;
}

export interface WidgetSnappingResult {
  x: number;
  y: number;
  snapped: boolean;
}

export interface WidgetCollisionOptions {
  targetX: number;
  targetY: number;
  width: number;
  height: number;
  storageKey: string;
  isBottom?: boolean;
  topSafeMargin: number;
  viewport: ViewportDimensions;
  registry: ReadonlyMap<string, WidgetRegistryRect>;
}

export interface WidgetSnappingOptions {
  rawX: number;
  rawY: number;
  width: number;
  height: number;
  storageKey: string;
  topSafeMargin: number;
  viewport: ViewportDimensions;
  registry: ReadonlyMap<string, WidgetRegistryRect>;
}

export interface DefaultWidgetPositionOptions {
  defaultPos: WidgetDefaultPosition;
  width: number;
  height: number;
  storageKey: string;
  topSafeMargin: number;
  viewport: ViewportDimensions;
  registry: ReadonlyMap<string, WidgetRegistryRect>;
}

export interface WidgetPositionStyleOptions {
  layoutMode: string;
  x: number;
  y: number;
  isDragging: boolean;
  widgetsLocked: boolean;
  customZIndex?: number;
}

export interface DockWidgetPositionStyle {
  position: 'relative';
  width: '100%';
  zIndex: number;
  userSelect: 'none';
  pointerEvents: 'auto';
}

export interface FloatingWidgetPositionStyle {
  position: 'fixed';
  left: 0;
  top: 0;
  transform: string;
  willChange: 'transform' | 'auto';
  cursor: 'default' | 'grabbing' | 'grab';
  userSelect: 'none';
  zIndex: number;
}

export type WidgetPositionStyle = DockWidgetPositionStyle | FloatingWidgetPositionStyle;

export function resolveViewportDimensions(innerWidth?: number, innerHeight?: number): ViewportDimensions {
  return {
    width: typeof innerWidth === 'number' ? innerWidth : 1920,
    height: typeof innerHeight === 'number' ? innerHeight : 1080
  };
}

export function resolveInitialWidgetAnchor(
  defaultPos: Pick<WidgetDefaultPosition, 'isRight' | 'isBottom'>
): WidgetAnchor {
  return defaultPos.isRight
    ? defaultPos.isBottom ? 'br' : 'tr'
    : defaultPos.isBottom ? 'bl' : 'tl';
}

export function computeTopSafeMargin(tabBarPosition?: string): number {
  return tabBarPosition === 'top' ? 96 : 48;
}

export function computeAbsoluteWidgetPosition(
  anchor: WidgetAnchor,
  offsetX: number,
  offsetY: number,
  width: number,
  height: number,
  viewport: ViewportDimensions = resolveViewportDimensions()
): WidgetCoordinates {
  const screenW = viewport.width;
  const screenH = viewport.height;
  switch (anchor) {
    case 'tl':
      return { x: offsetX, y: offsetY };
    case 'tr':
      return { x: screenW - offsetX - width, y: offsetY };
    case 'bl':
      return { x: offsetX, y: screenH - offsetY - height };
    case 'br':
      return { x: screenW - offsetX - width, y: screenH - offsetY - height };
  }
}

export function computeAnchorFromAbsolutePosition(
  absX: number,
  absY: number,
  width: number,
  height: number,
  viewport: ViewportDimensions = resolveViewportDimensions()
): WidgetAnchorResolution {
  const screenW = viewport.width;
  const screenH = viewport.height;
  const isRight = absX + width / 2 > screenW / 2;
  const isBottom = absY + height / 2 > screenH / 2;

  let anchor: WidgetAnchor = 'tl';
  let offsetX = absX;
  let offsetY = absY;

  if (isRight && !isBottom) {
    anchor = 'tr';
    offsetX = screenW - absX - width;
    offsetY = absY;
  } else if (!isRight && isBottom) {
    anchor = 'bl';
    offsetX = absX;
    offsetY = screenH - absY - height;
  } else if (isRight && isBottom) {
    anchor = 'br';
    offsetX = screenW - absX - width;
    offsetY = screenH - absY - height;
  }

  return { anchor, offsetX, offsetY };
}

export function clampWidgetPosition(
  currentX: number,
  currentY: number,
  width: number,
  height: number,
  topSafeMargin: number,
  viewport: ViewportDimensions = resolveViewportDimensions()
): WidgetCoordinates {
  const minY = topSafeMargin;
  const maxY = Math.max(minY, viewport.height - height - 8);
  const clampedX = Math.max(8, Math.min(currentX, Math.max(8, viewport.width - width - 8)));
  const clampedY = Math.max(minY, Math.min(currentY, maxY));
  return { x: clampedX, y: clampedY };
}

export function resolveWidgetCollision(options: WidgetCollisionOptions): WidgetCoordinates {
  const { targetX, targetY, width, height, storageKey, isBottom, topSafeMargin, viewport, registry } = options;
  let finalX = targetX;
  let finalY = targetY;
  let hasOverlap = true;
  let maxTries = 10;

  while (hasOverlap && maxTries > 0) {
    hasOverlap = false;
    for (const [key, rect] of registry.entries()) {
      if (key === storageKey) continue;
      const overlapX = finalX < rect.x + rect.w && finalX + width > rect.x;
      const overlapY = finalY < rect.y + rect.h && finalY + height > rect.y;
      if (overlapX && overlapY) {
        hasOverlap = true;
        finalY = isBottom ? rect.y - height - 16 : rect.y + rect.h + 16;
        break;
      }
    }
    maxTries--;
  }

  return clampWidgetPosition(finalX, finalY, width, height, topSafeMargin, viewport);
}

export function applyWidgetSnapping(options: WidgetSnappingOptions): WidgetSnappingResult {
  const { rawX, rawY, width, height, storageKey, topSafeMargin, viewport, registry } = options;
  const screenW = viewport.width;
  const screenH = viewport.height;
  const minY = topSafeMargin;
  const maxY = Math.max(minY, screenH - height - 8);

  const MAGNETIC_GRID = 16;
  let snX = Math.round(rawX / MAGNETIC_GRID) * MAGNETIC_GRID;
  let snY = Math.round(rawY / MAGNETIC_GRID) * MAGNETIC_GRID;
  const snappedAny = true;
  const SNAP_THRESHOLD = 24;

  for (const [key, rect] of registry.entries()) {
    if (key === storageKey) continue;

    if (Math.abs(rawX - (rect.x + rect.w)) < SNAP_THRESHOLD) {
      snX = rect.x + rect.w + 16;
    } else if (Math.abs((rawX + width) - rect.x) < SNAP_THRESHOLD) {
      snX = rect.x - width - 16;
    } else if (Math.abs(rawX - rect.x) < SNAP_THRESHOLD) {
      snX = rect.x;
    } else if (Math.abs((rawX + width) - (rect.x + rect.w)) < SNAP_THRESHOLD) {
      snX = rect.x + rect.w - width;
    }

    if (Math.abs(rawY - (rect.y + rect.h)) < SNAP_THRESHOLD) {
      snY = rect.y + rect.h + 16;
    } else if (Math.abs((rawY + height) - rect.y) < SNAP_THRESHOLD) {
      snY = rect.y - height - 16;
    } else if (Math.abs(rawY - rect.y) < SNAP_THRESHOLD) {
      snY = rect.y;
    } else if (Math.abs((rawY + height) - (rect.y + rect.h)) < SNAP_THRESHOLD) {
      snY = rect.y + rect.h - height;
    }
  }

  if (snX < 16) {
    snX = 16;
  } else if (snX + width > screenW - 16) {
    snX = screenW - width - 16;
  }

  if (snY < minY + 8) {
    snY = minY + 8;
  } else if (snY > maxY - 16) {
    snY = maxY - 16;
  }

  return { x: snX, y: snY, snapped: snappedAny };
}

export function calculateDefaultWidgetPosition(options: DefaultWidgetPositionOptions): WidgetSnappingResult {
  const { defaultPos, width, height, storageKey, topSafeMargin, viewport, registry } = options;
  const targetX = defaultPos.isRight ? viewport.width - defaultPos.x - width : defaultPos.x;
  const targetY = defaultPos.isBottom
    ? viewport.height - defaultPos.y - height
    : Math.max(topSafeMargin, defaultPos.y);

  const resolved = resolveWidgetCollision({
    targetX,
    targetY,
    width,
    height,
    storageKey,
    isBottom: defaultPos.isBottom,
    topSafeMargin,
    viewport,
    registry
  });

  return applyWidgetSnapping({
    rawX: resolved.x,
    rawY: resolved.y,
    width,
    height,
    storageKey,
    topSafeMargin,
    viewport,
    registry
  });
}

export function getLegacyWidgetStorageKeys(storageKey: string): string[] {
  return [
    'arc_widget_v7_' + storageKey,
    'arc_widget_v6_' + storageKey,
    'arc_widget_v5_' + storageKey,
    'arc_widget_v4_' + storageKey,
    'arc_widget_v3_' + storageKey,
    'arc_widget_v2_' + storageKey,
    'arc_widget_' + storageKey,
    storageKey
  ];
}

export function buildWidgetPositionStyle(options: WidgetPositionStyleOptions): WidgetPositionStyle {
  if (options.layoutMode === 'dock') {
    return {
      position: 'relative',
      width: '100%',
      zIndex: options.customZIndex ?? 25,
      userSelect: 'none',
      pointerEvents: 'auto'
    };
  }

  const baseZ = options.customZIndex !== undefined ? options.customZIndex : 25;
  return {
    position: 'fixed',
    left: 0,
    top: 0,
    transform: `translate(${options.x}px, ${options.y}px)`,
    willChange: options.isDragging ? 'transform' : 'auto',
    cursor: options.widgetsLocked ? 'default' : options.isDragging ? 'grabbing' : 'grab',
    userSelect: 'none',
    zIndex: options.isDragging ? 60 : baseZ
  };
}
