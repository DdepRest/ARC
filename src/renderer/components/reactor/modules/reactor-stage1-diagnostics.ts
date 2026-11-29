import * as THREE from 'three';
import type { ReactorMaterials } from './reactor-materials';
import type { ReactorLighting } from './reactor-lighting';
import type { ReactorPostFX } from './reactor-postfx';
import type { ReactorTextureRegistry } from './reactor-texture-registry';
import {
  createStage1IsolationHelper,
  type Stage1DiagnosticMode,
} from './reactor-neutral-only-diagnostic';

export type { Stage1DiagnosticMode };
export type Stage1ViewPreset = 'default' | 'front' | 'oblique' | 'chamber' | 'materials';

export const DEFAULT_REACTOR_CAMERA = {
  fov: 24,
  position: [2.2, 1.6, 41.2] as const,
  target: [0, 0, 0.05] as const,
};

export interface Stage1DiagnosticsDeps {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  renderer: THREE.WebGLRenderer;
  materials: ReactorMaterials;
  lighting: ReactorLighting;
  postfx: ReactorPostFX;
  textureRegistry: ReactorTextureRegistry;
}

export interface Stage1DiagnosticsController {
  applyPostUpdateAndRender: () => void;
  setDiagnosticMode: (mode: Stage1DiagnosticMode) => Stage1DiagnosticMode;
  getDiagnosticMode: () => Stage1DiagnosticMode;
  setNeutralOnlyLightingMode: (enabled: boolean) => boolean;
  setGrayscaleMode: (enabled: boolean) => boolean;
  isGrayscaleMode: () => boolean;
  dispose: () => void;
}

const VALID_DIAGNOSTIC_MODES = new Set<Stage1DiagnosticMode>([
  'production',
  'neutral-combined',
  'neutral-direct-only',
  'pmrem-only',
]);

export function attachStage1Diagnostics(deps: Stage1DiagnosticsDeps): Stage1DiagnosticsController {
  const { scene, camera, renderer, materials, lighting, postfx, textureRegistry } = deps;

  let activeView: Stage1ViewPreset = 'default';
  let bloomOverride: boolean | null = null;
  let neutralStudioEnabled = false;
  let activeDiagnosticMode: Stage1DiagnosticMode = 'production';
  let grayscaleEnabled = false;
  let swatchesVisible = false;

  const helper = createStage1IsolationHelper(scene, lighting, materials, postfx);

  const hasActiveOverride = () =>
    activeView !== 'default' ||
    bloomOverride !== null ||
    neutralStudioEnabled ||
    activeDiagnosticMode !== 'production' ||
    grayscaleEnabled;

  const applyCameraPreset = () => {
    if (activeView === 'default') {
      camera.fov = DEFAULT_REACTOR_CAMERA.fov;
      camera.position.set(...DEFAULT_REACTOR_CAMERA.position);
      camera.lookAt(...DEFAULT_REACTOR_CAMERA.target);
    } else if (activeView === 'front') {
      camera.fov = 24;
      camera.position.set(0, 0, 41.5);
      camera.lookAt(0, 0, 0);
    } else if (activeView === 'oblique') {
      camera.fov = 24;
      camera.position.set(18.5, 11.2, 34.0);
      camera.lookAt(0, 0, -0.2);
    } else if (activeView === 'chamber') {
      camera.fov = 22;
      camera.position.set(3.4, 2.5, 15.8);
      camera.lookAt(0, 0, -0.15);
    } else if (activeView === 'materials') {
      camera.fov = 22;
      camera.position.set(7.4, 5.8, 16.5);
      camera.lookAt(3.8, 2.6, -0.15);
    }
    camera.updateProjectionMatrix();
  };

  const applyPostUpdateAndRender = () => {
    if (!hasActiveOverride()) return;

    applyCameraPreset();
    if (neutralStudioEnabled) {
      helper.applyLegacyStudio(swatchesVisible);
    } else if (activeDiagnosticMode !== 'production') {
      helper.applyIsolation(activeDiagnosticMode);
    }

    if (bloomOverride !== null) {
      postfx.bloomPass.enabled = bloomOverride;
      if (!bloomOverride) {
        postfx.bloomPass.strength = 0;
      }
    }

    if (grayscaleEnabled) {
      helper.applyGrayscale();
    }

    postfx.composer.render();
  };

  const getSceneStats = () => {
    const prevAutoReset = renderer.info.autoReset;
    const prevTarget = renderer.getRenderTarget();

    renderer.info.autoReset = false;
    renderer.info.reset();
    renderer.setRenderTarget(postfx.composer.renderTarget1 ?? null);
    renderer.render(scene, camera);
    const sceneRenderCalls = renderer.info.render.calls;
    const sceneRenderTriangles = renderer.info.render.triangles;
    const sceneRenderPoints = renderer.info.render.points;
    const sceneRenderLines = renderer.info.render.lines;

    renderer.setRenderTarget(prevTarget);
    renderer.info.reset();
    postfx.composer.render();
    const composerTotalCalls = renderer.info.render.calls;
    const composerTotalTriangles = renderer.info.render.triangles;
    renderer.info.autoReset = prevAutoReset;

    let totalMeshes = 0;
    let instancedMeshes = 0;
    let totalInstances = 0;
    let pointLights = 0;

    scene.traverse((obj) => {
      if (obj instanceof THREE.PointLight) pointLights++;
      if (obj instanceof THREE.InstancedMesh) {
        instancedMeshes++;
        totalInstances += obj.count;
        totalMeshes++;
      } else if (obj instanceof THREE.Mesh) {
        totalMeshes++;
      }
    });

    const pbrAudit = (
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
      hasMap: Boolean(m.map),
      mapColorSpace: m.map?.colorSpace ?? null,
      hasNormalMap: Boolean(m.normalMap),
      hasRoughnessMap: Boolean(m.roughnessMap),
      roughnessColorSpace: m.roughnessMap?.colorSpace ?? null,
      hasAoMap: Boolean(m.aoMap),
    }));

    return {
      rendererRender: {
        sceneCalls: sceneRenderCalls,
        sceneTriangles: sceneRenderTriangles,
        scenePoints: sceneRenderPoints,
        sceneLines: sceneRenderLines,
        composerTotalCalls,
        composerTotalTriangles,
      },
      totalMeshes,
      instancedMeshes,
      totalInstances,
      pointLights,
      rendererMemory: {
        geometries: renderer.info.memory.geometries,
        textures: renderer.info.memory.textures,
      },
      textureStats: textureRegistry.getTextureStats(),
      pbrAudit,
    };
  };

  const setDiagnosticMode = (mode: Stage1DiagnosticMode): Stage1DiagnosticMode => {
    const nextMode: Stage1DiagnosticMode = VALID_DIAGNOSTIC_MODES.has(mode) ? mode : 'production';

    if (neutralStudioEnabled) {
      neutralStudioEnabled = false;
      swatchesVisible = false;
      helper.restoreLegacyStudio();
    }

    if (nextMode !== activeDiagnosticMode) {
      helper.restoreIsolation();
      activeDiagnosticMode = nextMode;
    }

    if (activeDiagnosticMode !== 'production') {
      helper.applyIsolation(activeDiagnosticMode);
    }

    if (hasActiveOverride()) {
      applyPostUpdateAndRender();
    } else {
      postfx.composer.render();
    }
    return activeDiagnosticMode;
  };

  const getDiagnosticMode = (): Stage1DiagnosticMode => activeDiagnosticMode;

  const setNeutralOnlyLightingMode = (enabled: boolean): boolean => {
    setDiagnosticMode(enabled ? 'neutral-combined' : 'production');
    return activeDiagnosticMode === 'neutral-combined';
  };

  const setGrayscaleMode = (enabled: boolean): boolean => {
    grayscaleEnabled = Boolean(enabled);
    if (grayscaleEnabled) {
      helper.applyGrayscale();
      applyPostUpdateAndRender();
    } else {
      helper.restoreGrayscale();
      if (hasActiveOverride()) {
        applyPostUpdateAndRender();
      } else {
        postfx.composer.render();
      }
    }
    return grayscaleEnabled;
  };

  const isGrayscaleMode = (): boolean => grayscaleEnabled;

  if (typeof window !== 'undefined' && import.meta.env?.DEV) {
    (window as any).__reactorStage1Debug = {
      setView: (preset: Stage1ViewPreset) => {
        activeView = preset;
        applyCameraPreset();
        applyPostUpdateAndRender();
        return activeView;
      },
      setBloomOverride: (enabled: boolean | null) => {
        bloomOverride = enabled;
        applyPostUpdateAndRender();
        return bloomOverride;
      },
      setNeutralStudioMode: (enabled: boolean, showSwatches = true) => {
        if (enabled && activeDiagnosticMode !== 'production') {
          activeDiagnosticMode = 'production';
          helper.restoreIsolation();
        }
        neutralStudioEnabled = enabled;
        swatchesVisible = showSwatches;
        if (enabled) {
          helper.applyLegacyStudio(swatchesVisible);
          applyPostUpdateAndRender();
        } else {
          helper.restoreLegacyStudio();
          if (hasActiveOverride()) applyPostUpdateAndRender();
          else postfx.composer.render();
        }
        return { neutralStudioEnabled, swatchesVisible };
      },
      setDiagnosticMode,
      getDiagnosticMode,
      setNeutralOnlyLightingMode,
      setGrayscaleMode,
      isGrayscaleMode,
      getSceneStats,
      reset: () => {
        activeView = 'default';
        bloomOverride = null;
        neutralStudioEnabled = false;
        activeDiagnosticMode = 'production';
        grayscaleEnabled = false;
        swatchesVisible = false;
        helper.restoreLegacyStudio();
        helper.restoreIsolation();
        helper.restoreGrayscale();
        applyCameraPreset();
        postfx.composer.render();
      },
    };
  }

  const dispose = () => {
    bloomOverride = null;
    neutralStudioEnabled = false;
    activeDiagnosticMode = 'production';
    grayscaleEnabled = false;
    helper.disposeLegacyStudio();
    helper.restoreIsolation();
    helper.restoreGrayscale();
    if (typeof window !== 'undefined') {
      delete (window as any).__reactorStage1Debug;
    }
  };

  return {
    applyPostUpdateAndRender,
    setDiagnosticMode,
    getDiagnosticMode,
    setNeutralOnlyLightingMode,
    setGrayscaleMode,
    isGrayscaleMode,
    dispose,
  };
}
