import * as THREE from 'three';
import type { ReactorLighting } from './reactor-lighting';
import type { ReactorMaterials } from './reactor-materials';
import type { Stage1DiagnosticMode } from './reactor-neutral-only-diagnostic';
import type { ReactorPostFX } from './reactor-postfx';
import type { ReactorTextureRegistry } from './reactor-texture-registry';
import type {
  Stage1CapturedFrameSnapshot,
  Stage1LightCounts,
  Stage1PbrAuditEntry,
  Stage1SceneStats,
} from './reactor-diagnostics-types';

export interface SnapshotCollectorDeps {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  renderer: THREE.WebGLRenderer;
  materials: ReactorMaterials;
  lighting: ReactorLighting;
  postfx: ReactorPostFX;
  textureRegistry: ReactorTextureRegistry;
}

const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';
const BASE64_REGEX = /^[A-Za-z0-9+/]+={0,2}$/;
const PNG_MAGIC_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

export function isObjectVisibleInHierarchy(obj: THREE.Object3D): boolean {
  let cur: THREE.Object3D | null = obj;
  while (cur) {
    if (!cur.visible) return false;
    cur = cur.parent;
  }
  return true;
}

function decodeBase64PrefixBytes(b64: string, byteCount: number): number[] | null {
  try {
    const charsNeeded = Math.ceil(byteCount / 3) * 4;
    if (b64.length < charsNeeded || typeof atob !== 'function') return null;
    const bin = atob(b64.slice(0, charsNeeded));
    const out: number[] = [];
    for (let i = 0; i < Math.min(byteCount, bin.length); i++) out.push(bin.charCodeAt(i) & 0xff);
    return out;
  } catch {
    return null;
  }
}

export function isValidPngDataUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith(PNG_DATA_URL_PREFIX)) return false;
  const payload = value.slice(PNG_DATA_URL_PREFIX.length);
  if (payload.length < 32 || payload.length % 4 !== 0 || !BASE64_REGEX.test(payload)) return false;
  const headerBytes = decodeBase64PrefixBytes(payload, 8);
  if (!headerBytes || headerBytes.length < 8) return false;
  for (let i = 0; i < PNG_MAGIC_BYTES.length; i++) {
    if (headerBytes[i] !== PNG_MAGIC_BYTES[i]) return false;
  }
  return true;
}

export function collectStage1SceneStats(deps: SnapshotCollectorDeps): Stage1SceneStats {
  const { scene, camera, renderer, materials, postfx, textureRegistry } = deps;
  const hasInfo = Boolean(renderer && renderer.info && renderer.info.render);
  const prevAutoReset = hasInfo ? renderer.info.autoReset : true;
  const prevTarget =
    renderer && typeof renderer.getRenderTarget === 'function' ? renderer.getRenderTarget() : null;
  const prevCounters = hasInfo
    ? {
        calls: renderer.info.render.calls,
        triangles: renderer.info.render.triangles,
        points: renderer.info.render.points,
        lines: renderer.info.render.lines,
        frame: renderer.info.render.frame,
      }
    : null;

  let sceneCalls = 0;
  let sceneTriangles = 0;
  let scenePoints = 0;
  let sceneLines = 0;
  let composerTotalCalls = 0;
  let composerTotalTriangles = 0;

  try {
    if (hasInfo) {
      renderer.info.autoReset = false;
      if (typeof renderer.info.reset === 'function') renderer.info.reset();
    }
    if (renderer && typeof renderer.render === 'function') {
      try {
        if (typeof renderer.setRenderTarget === 'function') {
          renderer.setRenderTarget(postfx.composer.renderTarget1 ?? null);
        }
        renderer.render(scene, camera);
        if (hasInfo) {
          sceneCalls = renderer.info.render.calls;
          sceneTriangles = renderer.info.render.triangles;
          scenePoints = renderer.info.render.points;
          sceneLines = renderer.info.render.lines;
        }
      } finally {
        if (typeof renderer.setRenderTarget === 'function') renderer.setRenderTarget(prevTarget);
      }
    }
    if (hasInfo && typeof renderer.info.reset === 'function') renderer.info.reset();
    postfx.composer.render();
    if (hasInfo) {
      composerTotalCalls = renderer.info.render.calls;
      composerTotalTriangles = renderer.info.render.triangles;
    }
  } finally {
    if (renderer && typeof renderer.setRenderTarget === 'function') {
      try {
        renderer.setRenderTarget(prevTarget);
      } catch {}
    }
    if (hasInfo && prevCounters) {
      renderer.info.autoReset = prevAutoReset;
      renderer.info.render.calls = prevCounters.calls;
      renderer.info.render.triangles = prevCounters.triangles;
      renderer.info.render.points = prevCounters.points;
      renderer.info.render.lines = prevCounters.lines;
      renderer.info.render.frame = prevCounters.frame;
    }
  }

  let totalMeshes = 0;
  let instancedMeshes = 0;
  let totalInstances = 0;
  const lights: Stage1LightCounts = {
    directionalTotal: 0,
    directionalActive: 0,
    hemisphereTotal: 0,
    hemisphereActive: 0,
    spotTotal: 0,
    spotActive: 0,
    pointTotal: 0,
    pointActive: 0,
    rectAreaTotal: 0,
    rectAreaActive: 0,
  };

  scene.traverse((obj) => {
    if (obj instanceof THREE.Light) {
      const isActive = isObjectVisibleInHierarchy(obj) && obj.intensity > 0;
      if (obj instanceof THREE.DirectionalLight) {
        lights.directionalTotal++;
        if (isActive) lights.directionalActive++;
      } else if (obj instanceof THREE.HemisphereLight) {
        lights.hemisphereTotal++;
        if (isActive) lights.hemisphereActive++;
      } else if (obj instanceof THREE.SpotLight) {
        lights.spotTotal++;
        if (isActive) lights.spotActive++;
      } else if (obj instanceof THREE.PointLight) {
        lights.pointTotal++;
        if (isActive) lights.pointActive++;
      } else if (obj instanceof THREE.RectAreaLight) {
        lights.rectAreaTotal++;
        if (isActive) lights.rectAreaActive++;
      }
    }
    if (obj instanceof THREE.InstancedMesh) {
      instancedMeshes++;
      totalInstances += obj.count;
      totalMeshes++;
    } else if (obj instanceof THREE.Mesh) {
      totalMeshes++;
    }
  });

  const pbrAudit: Stage1PbrAuditEntry[] = (
    [
      ['anodizedBlack', materials.anodizedBlack],
      ['brushedTitanium', materials.brushedTitanium],
      ['darkCeramic', materials.darkCeramic],
      ['darkCarbon', materials.darkCarbon],
      ['copperWinding', materials.copperWinding],
      ['heatTintedMetal', materials.heatTintedMetal],
      ['opticGlass', materials.opticGlass],
    ] as Array<[string, THREE.MeshStandardMaterial]>
  ).map(([name, m]) => ({
    name,
    metalness: m.metalness,
    roughness: m.roughness,
    envMapIntensity: m.envMapIntensity,
    hasMap: Boolean(m.map),
    mapColorSpace: m.map?.colorSpace ?? null,
    hasNormalMap: Boolean(m.normalMap),
    hasRoughnessMap: Boolean(m.roughnessMap),
    roughnessColorSpace: m.roughnessMap?.colorSpace ?? null,
    hasAoMap: Boolean(m.aoMap),
  }));

  return {
    rendererRender: {
      sceneCalls,
      sceneTriangles,
      scenePoints,
      sceneLines,
      composerTotalCalls,
      composerTotalTriangles,
    },
    totalMeshes,
    instancedMeshes,
    totalInstances,
    pointLights: lights.pointTotal,
    lights,
    rendererMemory: {
      geometries: renderer?.info?.memory?.geometries ?? 0,
      textures: renderer?.info?.memory?.textures ?? 0,
    },
    textureStats: textureRegistry.getTextureStats(),
    hasSceneEnvironment: Boolean(scene.environment),
    pbrAudit,
  };
}

export function captureStage1FrameSnapshot(
  deps: SnapshotCollectorDeps,
  state: { diagnosticMode: Stage1DiagnosticMode; grayscaleEnabled: boolean }
): Stage1CapturedFrameSnapshot {
  const { renderer, postfx } = deps;
  let sceneStats: Stage1SceneStats | null = null;
  const winDpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
  const rDpr = typeof renderer?.getPixelRatio === 'function' ? renderer.getPixelRatio() : 1;

  const buildResult = (
    ok: boolean,
    screenshotDataUrl: string | null,
    failureReason: string | null,
    canvasInfo: Stage1CapturedFrameSnapshot['canvasInfo'],
    stats: Stage1SceneStats
  ): Stage1CapturedFrameSnapshot => ({
    ok,
    screenshotDataUrl,
    failureReason,
    diagnosticMode: state.diagnosticMode,
    grayscaleEnabled: state.grayscaleEnabled,
    bloomPassEnabled: Boolean(postfx.bloomPass.enabled),
    bloomPassStrength: Number(postfx.bloomPass.strength ?? 0),
    canvasInfo,
    sceneStats: stats,
  });

  try {
    const isLostFlag = Boolean((globalThis as any).__isWebglContextLost?.value);
    const gl = renderer && typeof renderer.getContext === 'function' ? renderer.getContext() : null;
    if (!gl || isLostFlag || (typeof gl.isContextLost === 'function' && gl.isContextLost())) {
      sceneStats = collectStage1SceneStats(deps);
      return buildResult(
        false,
        null,
        'WebGL context is unavailable or lost during frame capture',
        {
          cssWidth: 0,
          cssHeight: 0,
          drawingBufferWidth: 0,
          drawingBufferHeight: 0,
          windowDpr: winDpr,
          rendererPixelRatio: rDpr,
          effectiveDpr: postfx.getEffectiveDpr(),
          effectiveRenderScale: postfx.getEffectiveRenderScale(),
        },
        sceneStats
      );
    }

    sceneStats = collectStage1SceneStats(deps);
    const drawingBufferWidth = Number(gl.drawingBufferWidth || 0);
    const drawingBufferHeight = Number(gl.drawingBufferHeight || 0);
    const canvas = renderer.domElement;
    const canvasInfo = {
      cssWidth: Number(canvas?.clientWidth || canvas?.width || 0),
      cssHeight: Number(canvas?.clientHeight || canvas?.height || 0),
      drawingBufferWidth,
      drawingBufferHeight,
      windowDpr: winDpr,
      rendererPixelRatio: rDpr,
      effectiveDpr: postfx.getEffectiveDpr(),
      effectiveRenderScale: postfx.getEffectiveRenderScale(),
    };

    if (drawingBufferWidth <= 0 || drawingBufferHeight <= 0) {
      return buildResult(
        false,
        null,
        `WebGL drawing buffer has zero dimensions (${drawingBufferWidth}x${drawingBufferHeight})`,
        canvasInfo,
        sceneStats
      );
    }
    if (!canvas || typeof canvas.toDataURL !== 'function') {
      return buildResult(
        false,
        null,
        'Renderer canvas element does not support toDataURL()',
        canvasInfo,
        sceneStats
      );
    }
    const dataUrl = canvas.toDataURL('image/png');
    if (!isValidPngDataUrl(dataUrl)) {
      return buildResult(
        false,
        null,
        'Captured Data URL failed PNG MIME, Base64, or 8-byte PNG header validation',
        canvasInfo,
        sceneStats
      );
    }
    return buildResult(true, dataUrl, null, canvasInfo, sceneStats);
  } catch (err: any) {
    const fallbackStats: Stage1SceneStats = sceneStats ?? {
      rendererRender: {
        sceneCalls: 0,
        sceneTriangles: 0,
        scenePoints: 0,
        sceneLines: 0,
        composerTotalCalls: 0,
        composerTotalTriangles: 0,
      },
      totalMeshes: 0,
      instancedMeshes: 0,
      totalInstances: 0,
      pointLights: 0,
      lights: {
        directionalTotal: 0,
        directionalActive: 0,
        hemisphereTotal: 0,
        hemisphereActive: 0,
        spotTotal: 0,
        spotActive: 0,
        pointTotal: 0,
        pointActive: 0,
        rectAreaTotal: 0,
        rectAreaActive: 0,
      },
      rendererMemory: { geometries: 0, textures: 0 },
      textureStats: deps.textureRegistry.getTextureStats(),
      hasSceneEnvironment: Boolean(deps.scene.environment),
      pbrAudit: [],
    };
    return buildResult(
      false,
      null,
      `Exception during frame snapshot capture: ${err?.message || String(err)}`,
      {
        cssWidth: 0,
        cssHeight: 0,
        drawingBufferWidth: 0,
        drawingBufferHeight: 0,
        windowDpr: 1,
        rendererPixelRatio: 1,
        effectiveDpr: 1,
        effectiveRenderScale: 1,
      },
      fallbackStats
    );
  }
}
