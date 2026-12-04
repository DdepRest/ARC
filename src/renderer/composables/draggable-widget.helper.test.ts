import { describe, it, expect } from 'vitest';
import {
  type WidgetRegistryRect,
  resolveViewportDimensions,
  resolveInitialWidgetAnchor,
  computeTopSafeMargin,
  computeAbsoluteWidgetPosition,
  computeAnchorFromAbsolutePosition,
  clampWidgetPosition,
  resolveWidgetCollision,
  applyWidgetSnapping,
  calculateDefaultWidgetPosition,
  getLegacyWidgetStorageKeys,
  buildWidgetPositionStyle
} from './draggable-widget.helper';

describe('draggable-widget.helper', () => {
  const viewport = { width: 1920, height: 1080 };

  it('resolves viewport dimensions with 1920x1080 fallback', () => {
    expect(resolveViewportDimensions()).toEqual({ width: 1920, height: 1080 });
    expect(resolveViewportDimensions(undefined, 900)).toEqual({ width: 1920, height: 900 });
    expect(resolveViewportDimensions(1440, undefined)).toEqual({ width: 1440, height: 1080 });
    expect(resolveViewportDimensions(2560, 1440)).toEqual({ width: 2560, height: 1440 });
  });

  it('resolves initial widget anchor for all corner flags', () => {
    expect(resolveInitialWidgetAnchor({})).toBe('tl');
    expect(resolveInitialWidgetAnchor({ isRight: true, isBottom: false })).toBe('tr');
    expect(resolveInitialWidgetAnchor({ isRight: false, isBottom: true })).toBe('bl');
    expect(resolveInitialWidgetAnchor({ isRight: true, isBottom: true })).toBe('br');
  });

  it('computes top safe margin for top and non-top tabBarPosition', () => {
    expect(computeTopSafeMargin('top')).toBe(96);
    expect(computeTopSafeMargin('bottom')).toBe(48);
    expect(computeTopSafeMargin(undefined)).toBe(48);
  });

  it('converts all four anchors to absolute positions and back with strict > midpoint comparison', () => {
    const w = 320;
    const h = 150;

    expect(computeAbsoluteWidgetPosition('tl', 24, 64, w, h, viewport)).toEqual({ x: 24, y: 64 });
    expect(computeAbsoluteWidgetPosition('tr', 24, 64, w, h, viewport)).toEqual({ x: 1576, y: 64 });
    expect(computeAbsoluteWidgetPosition('bl', 24, 64, w, h, viewport)).toEqual({ x: 24, y: 866 });
    expect(computeAbsoluteWidgetPosition('br', 24, 64, w, h, viewport)).toEqual({ x: 1576, y: 866 });

    expect(computeAnchorFromAbsolutePosition(24, 64, w, h, viewport)).toEqual({
      anchor: 'tl',
      offsetX: 24,
      offsetY: 64
    });
    expect(computeAnchorFromAbsolutePosition(1576, 64, w, h, viewport)).toEqual({
      anchor: 'tr',
      offsetX: 24,
      offsetY: 64
    });
    expect(computeAnchorFromAbsolutePosition(24, 866, w, h, viewport)).toEqual({
      anchor: 'bl',
      offsetX: 24,
      offsetY: 64
    });
    expect(computeAnchorFromAbsolutePosition(1576, 866, w, h, viewport)).toEqual({
      anchor: 'br',
      offsetX: 24,
      offsetY: 64
    });

    // Exact center (absX + w/2 === 960, absY + h/2 === 540) stays in 'tl' due to strict >
    expect(computeAnchorFromAbsolutePosition(800, 465, w, h, viewport).anchor).toBe('tl');
    expect(computeAnchorFromAbsolutePosition(801, 466, w, h, viewport).anchor).toBe('br');
  });

  it('clamps widget coordinates within 8px edges and topSafeMargin', () => {
    expect(clampWidgetPosition(-20, 10, 320, 150, 48, viewport)).toEqual({ x: 8, y: 48 });
    expect(clampWidgetPosition(2000, 1200, 320, 150, 96, viewport)).toEqual({ x: 1592, y: 922 });
  });

  it('resolves AABB collisions respecting own-key exclusion, insertion order, direction, and 10-try limit', () => {
    const registry = new Map<string, WidgetRegistryRect>([
      ['self', { x: 32, y: 64, w: 320, h: 150 }],
      ['first', { x: 32, y: 64, w: 320, h: 150 }],
      ['second', { x: 32, y: 230, w: 320, h: 150 }]
    ]);

    // Own key alone does not collide; touching edges (x = 352) do not overlap due to strict < and >
    expect(
      resolveWidgetCollision({
        targetX: 352,
        targetY: 64,
        width: 320,
        height: 150,
        storageKey: 'self',
        isBottom: false,
        topSafeMargin: 48,
        viewport,
        registry
      })
    ).toEqual({ x: 352, y: 64 });

    // Downward chain: collides with 'first' (y -> 230), then 'second' (y -> 396)
    expect(
      resolveWidgetCollision({
        targetX: 32,
        targetY: 64,
        width: 320,
        height: 150,
        storageKey: 'self',
        isBottom: false,
        topSafeMargin: 48,
        viewport,
        registry
      })
    ).toEqual({ x: 32, y: 396 });

    // Upward direction when isBottom is true: rect.y (500) - height (150) - 16 = 334
    const bottomRegistry = new Map<string, WidgetRegistryRect>([
      ['other', { x: 32, y: 500, w: 320, h: 150 }]
    ]);
    expect(
      resolveWidgetCollision({
        targetX: 32,
        targetY: 500,
        width: 320,
        height: 150,
        storageKey: 'self',
        isBottom: true,
        topSafeMargin: 48,
        viewport,
        registry: bottomRegistry
      })
    ).toEqual({ x: 32, y: 334 });

    // 10-iteration limit stops after 10 jumps even if a cyclic/dense stack remains
    const stacked = new Map<string, WidgetRegistryRect>();
    for (let i = 0; i < 12; i++) {
      stacked.set(`w${i}`, { x: 32, y: 64 + i * 66, w: 320, h: 50 });
    }
    expect(
      resolveWidgetCollision({
        targetX: 32,
        targetY: 64,
        width: 320,
        height: 50,
        storageKey: 'probe',
        isBottom: false,
        topSafeMargin: 48,
        viewport,
        registry: stacked
      })
    ).toEqual({ x: 32, y: 64 + 10 * 66 });
  });

  it('applies magnetic 16px grid, strict <24px widget snapping, 16px spacing, and screen-edge override', () => {
    const emptyRegistry = new Map<string, WidgetRegistryRect>();
    expect(
      applyWidgetSnapping({
        rawX: 35,
        rawY: 69,
        width: 320,
        height: 150,
        storageKey: 'w1',
        topSafeMargin: 48,
        viewport,
        registry: emptyRegistry
      })
    ).toEqual({ x: 32, y: 64, snapped: true });

    const registry = new Map<string, WidgetRegistryRect>([
      ['anchor', { x: 400, y: 300, w: 200, h: 100 }]
    ]);

    // Distance 23 (< 24) snaps left edge to anchor right edge + 16 (600 + 16 = 616)
    // Distance 24 (not < 24) on Y uses magnetic grid (Math.round(424 / 16) * 16 = 416)
    expect(
      applyWidgetSnapping({
        rawX: 623,
        rawY: 424,
        width: 320,
        height: 150,
        storageKey: 'w1',
        topSafeMargin: 48,
        viewport,
        registry
      })
    ).toEqual({ x: 616, y: 416, snapped: true });

    // Screen-edge snapping overrides widget/grid values near edges
    expect(
      applyWidgetSnapping({
        rawX: 4,
        rawY: 48,
        width: 320,
        height: 150,
        storageKey: 'w1',
        topSafeMargin: 48,
        viewport,
        registry: emptyRegistry
      })
    ).toEqual({ x: 16, y: 56, snapped: true });
  });

  it('calculates default widget position with topSafeMargin floor, collision, and snapping', () => {
    const registry = new Map<string, WidgetRegistryRect>();
    expect(
      calculateDefaultWidgetPosition({
        defaultPos: { x: 24, y: 20, isRight: true, isBottom: false },
        width: 320,
        height: 150,
        storageKey: 'hud',
        topSafeMargin: 96,
        viewport,
        registry
      })
    ).toEqual({ x: 1584, y: 104, snapped: true });
  });

  it('returns the exact eight legacy storage keys in deletion order', () => {
    expect(getLegacyWidgetStorageKeys('telemetry')).toEqual([
      'arc_widget_v7_telemetry',
      'arc_widget_v6_telemetry',
      'arc_widget_v5_telemetry',
      'arc_widget_v4_telemetry',
      'arc_widget_v3_telemetry',
      'arc_widget_v2_telemetry',
      'arc_widget_telemetry',
      'telemetry'
    ]);
  });

  it('builds exact dock and floating position style objects', () => {
    expect(
      buildWidgetPositionStyle({
        layoutMode: 'dock',
        x: 100,
        y: 200,
        isDragging: false,
        widgetsLocked: false
      })
    ).toEqual({
      position: 'relative',
      width: '100%',
      zIndex: 25,
      userSelect: 'none',
      pointerEvents: 'auto'
    });

    expect(
      buildWidgetPositionStyle({
        layoutMode: 'float',
        x: 120,
        y: 240,
        isDragging: false,
        widgetsLocked: true,
        customZIndex: 42
      })
    ).toEqual({
      position: 'fixed',
      left: 0,
      top: 0,
      transform: 'translate(120px, 240px)',
      willChange: 'auto',
      cursor: 'default',
      userSelect: 'none',
      zIndex: 42
    });

    expect(
      buildWidgetPositionStyle({
        layoutMode: 'float',
        x: 120,
        y: 240,
        isDragging: true,
        widgetsLocked: false,
        customZIndex: 42
      })
    ).toEqual({
      position: 'fixed',
      left: 0,
      top: 0,
      transform: 'translate(120px, 240px)',
      willChange: 'transform',
      cursor: 'grabbing',
      userSelect: 'none',
      zIndex: 60
    });
  });
});
