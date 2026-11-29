import * as THREE from 'three';
import type { ReactorMaterials } from './reactor-materials';
import type { ReactorLighting } from './reactor-lighting';
import type { ReactorPostFX } from './reactor-postfx';
import type { ReactorTextureRegistry } from './reactor-texture-registry';
import {
  createStage1IsolationHelper,
  type Stage1DiagnosticMode,
} from './reactor-neutral-only-diagnostic';
import {
  captureStage1FrameSnapshot,
  collectStage1SceneStats,
} from './reactor-diagnostics-snapshot';
import {
  getStage1AutomationController,
  registerStage1AutomationController,
} from './reactor-stage1-diagnostics-registry';
import type {
  ReactorStage1DebugBridge,
  Stage1AutomationController,
  Stage1CapturedFrameSnapshot,
  Stage1ManualOverrideSnapshot,
  Stage1RestorationResult,
  Stage1SceneStats,
  Stage1ViewPreset,
} from './reactor-diagnostics-types';

export type { Stage1DiagnosticMode, Stage1ViewPreset };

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
  onRenderLeaseChange?: (active: boolean) => void;
}

export interface Stage1DiagnosticsController {
  applyPostUpdateAndRender: () => boolean;
  isRenderLeaseActive: () => boolean;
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
  let automatedRunActive = false;
  let renderLeaseActive = false;
  let diagRenderErrorLogged = false;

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

  const applyPostUpdateAndRender = (): boolean => {
    if (!hasActiveOverride()) {
      diagRenderErrorLogged = false;
      return true;
    }
    try {
      const gl = renderer && typeof renderer.getContext === 'function' ? renderer.getContext() : null;
      if (gl && typeof gl.isContextLost === 'function' && gl.isContextLost()) return false;

      applyCameraPreset();
      if (neutralStudioEnabled) helper.applyLegacyStudio(swatchesVisible);
      else if (activeDiagnosticMode !== 'production') helper.applyIsolation(activeDiagnosticMode);

      if (bloomOverride !== null) {
        postfx.bloomPass.enabled = bloomOverride;
        if (!bloomOverride) postfx.bloomPass.strength = 0;
      }
      if (grayscaleEnabled) helper.applyGrayscale();

      postfx.composer.render();
      diagRenderErrorLogged = false;
      return true;
    } catch (err) {
      if (!diagRenderErrorLogged) {
        diagRenderErrorLogged = true;
        console.warn('[A.R.C. Stage1Diagnostics] Diagnostic override render failed:', err);
      }
      return false;
    }
  };

  const getSceneStats = (): Stage1SceneStats =>
    collectStage1SceneStats({ scene, camera, renderer, materials, lighting, postfx, textureRegistry });

  const applyDiagnosticModeInternal = (
    mode: Stage1DiagnosticMode,
    renderImmediately: boolean
  ): Stage1DiagnosticMode => {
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
    if (activeDiagnosticMode !== 'production') helper.applyIsolation(activeDiagnosticMode);
    if (renderImmediately) {
      if (hasActiveOverride()) applyPostUpdateAndRender();
      else postfx.composer.render();
    }
    return activeDiagnosticMode;
  };

  const setDiagnosticMode = (mode: Stage1DiagnosticMode): Stage1DiagnosticMode => {
    if (automatedRunActive) return activeDiagnosticMode;
    return applyDiagnosticModeInternal(mode, true);
  };

  const getDiagnosticMode = (): Stage1DiagnosticMode => activeDiagnosticMode;

  const setNeutralOnlyLightingMode = (enabled: boolean): boolean => {
    if (automatedRunActive) return activeDiagnosticMode === 'neutral-combined';
    setDiagnosticMode(enabled ? 'neutral-combined' : 'production');
    return activeDiagnosticMode === 'neutral-combined';
  };

  const applyGrayscaleInternal = (enabled: boolean, renderImmediately: boolean): boolean => {
    grayscaleEnabled = Boolean(enabled);
    if (grayscaleEnabled) {
      helper.applyGrayscale();
      if (renderImmediately) applyPostUpdateAndRender();
    } else {
      helper.restoreGrayscale();
      if (renderImmediately) {
        if (hasActiveOverride()) applyPostUpdateAndRender();
        else postfx.composer.render();
      }
    }
    return grayscaleEnabled;
  };

  const setGrayscaleMode = (enabled: boolean): boolean => {
    if (automatedRunActive) return grayscaleEnabled;
    return applyGrayscaleInternal(enabled, true);
  };

  const isGrayscaleMode = (): boolean => grayscaleEnabled;

  const getOverrideSnapshot = (): Stage1ManualOverrideSnapshot => ({
    activeView,
    bloomOverride,
    neutralStudioEnabled,
    swatchesVisible,
    diagnosticMode: activeDiagnosticMode,
    grayscaleEnabled,
  });

  const restoreAutomatedRun = (snapshot: Stage1ManualOverrideSnapshot): Stage1RestorationResult => {
    const errors: string[] = [];
    automatedRunActive = false;

    try { helper.restoreLegacyStudio(); } catch (e: any) { errors.push(`Category 1 (Legacy Studio): ${e?.message || String(e)}`); }
    try { helper.restoreIsolation(); } catch (e: any) { errors.push(`Category 2 (Isolation): ${e?.message || String(e)}`); }
    try { helper.restoreGrayscale(); } catch (e: any) { errors.push(`Category 3 (Grayscale): ${e?.message || String(e)}`); }

    try {
      activeView = snapshot.activeView;
      bloomOverride = snapshot.bloomOverride;
      neutralStudioEnabled = snapshot.neutralStudioEnabled;
      swatchesVisible = snapshot.swatchesVisible;
      activeDiagnosticMode = snapshot.diagnosticMode;
      grayscaleEnabled = snapshot.grayscaleEnabled;

      applyCameraPreset();
      if (neutralStudioEnabled) helper.applyLegacyStudio(swatchesVisible);
      else if (activeDiagnosticMode !== 'production') helper.applyIsolation(activeDiagnosticMode);
      if (bloomOverride !== null) {
        postfx.bloomPass.enabled = bloomOverride;
        if (!bloomOverride) postfx.bloomPass.strength = 0;
      }
      if (grayscaleEnabled) helper.applyGrayscale();
    } catch (e: any) {
      errors.push(`Category 4 (Manual Overrides): ${e?.message || String(e)}`);
    }

    try { postfx.composer.render(); } catch (e: any) { errors.push(`Category 6 (Final Render): ${e?.message || String(e)}`); }
    return { ok: errors.length === 0, errors };
  };

  const beginAutomatedRun = (): Stage1ManualOverrideSnapshot => {
    const snap = getOverrideSnapshot();
    automatedRunActive = true;
    try {
      activeView = 'default';
      bloomOverride = null;
      neutralStudioEnabled = false;
      swatchesVisible = false;
      activeDiagnosticMode = 'production';
      grayscaleEnabled = false;
      helper.restoreLegacyStudio();
      helper.restoreIsolation();
      helper.restoreGrayscale();
      applyCameraPreset();
      return snap;
    } catch (err) {
      restoreAutomatedRun(snap);
      throw err;
    }
  };

  const applyAutomatedStageMode = (mode: Stage1DiagnosticMode, grayscale: boolean): void => {
    if (!automatedRunActive) return;
    applyDiagnosticModeInternal(mode, false);
    applyGrayscaleInternal(grayscale, false);
  };

  const captureStageSnapshot = (): Stage1CapturedFrameSnapshot =>
    captureStage1FrameSnapshot(
      { scene, camera, renderer, materials, lighting, postfx, textureRegistry },
      { diagnosticMode: activeDiagnosticMode, grayscaleEnabled }
    );

  const releaseRenderLease = (): void => {
    if (!renderLeaseActive) return;
    renderLeaseActive = false;
    deps.onRenderLeaseChange?.(false);
  };

  const acquireRenderLease = (): (() => void) => {
    if (!renderLeaseActive) {
      renderLeaseActive = true;
      deps.onRenderLeaseChange?.(true);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseRenderLease();
    };
  };

  const isRenderLeaseActive = (): boolean => renderLeaseActive;

  const automationController: Stage1AutomationController = {
    acquireRenderLease,
    releaseRenderLease,
    isRenderLeaseActive,
    getOverrideSnapshot,
    beginAutomatedRun,
    applyAutomatedStageMode,
    captureStageSnapshot,
    restoreAutomatedRun,
  };

  if (import.meta.env?.DEV) registerStage1AutomationController(automationController);

  if (typeof window !== 'undefined' && import.meta.env?.DEV) {
    const publicDebugBridge: ReactorStage1DebugBridge = {
      setView: (preset: Stage1ViewPreset) => {
        if (automatedRunActive) return activeView;
        activeView = preset;
        applyCameraPreset();
        applyPostUpdateAndRender();
        return activeView;
      },
      setBloomOverride: (enabled: boolean | null) => {
        if (automatedRunActive) return bloomOverride;
        bloomOverride = enabled;
        applyPostUpdateAndRender();
        return bloomOverride;
      },
      setNeutralStudioMode: (enabled: boolean, showSwatches = true) => {
        if (automatedRunActive) return { neutralStudioEnabled, swatchesVisible };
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
        if (automatedRunActive) return;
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
    (window as any).__reactorStage1Debug = publicDebugBridge;
  }

  const dispose = () => {
    automatedRunActive = false;
    if (renderLeaseActive) {
      renderLeaseActive = false;
      deps.onRenderLeaseChange?.(false);
    }
    if (getStage1AutomationController() === automationController) {
      registerStage1AutomationController(null);
    }
    bloomOverride = null;
    neutralStudioEnabled = false;
    activeDiagnosticMode = 'production';
    grayscaleEnabled = false;
    helper.disposeLegacyStudio();
    helper.restoreIsolation();
    helper.restoreGrayscale();
    if (typeof window !== 'undefined') delete (window as any).__reactorStage1Debug;
  };

  return {
    applyPostUpdateAndRender,
    isRenderLeaseActive,
    setDiagnosticMode,
    getDiagnosticMode,
    setNeutralOnlyLightingMode,
    setGrayscaleMode,
    isGrayscaleMode,
    dispose,
  };
}
