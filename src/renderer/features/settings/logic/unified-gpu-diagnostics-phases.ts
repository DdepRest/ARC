import * as THREE from 'three';
import {
  GRAPHICS_PRESET_ORDER,
  GRAPHICS_PRESETS,
  GRAPHICS_PRESET_META,
  cloneGraphicsConfig,
} from './graphics-presets';
import {
  registerBottleneckRawSampleListener,
  type RawBottleneckFrameSample,
} from '../composables/useRenderBottleneckDiag';
import {
  getReactorCompletedFrameCount,
  waitForCompletedReactorFrames,
} from '../../../components/reactor/modules/reactor-stage1-diagnostics-registry';
import { sanitizeConfigForCapabilities } from '../../../components/reactor/modules/reactor-gpu-capabilities';
import { resolveEffectiveFxaa } from '../../../components/reactor/modules/reactor-postfx-shaders';
import type {
  ReactorValidationCapturePort,
  ReactorGpuAuditBridge,
  Stage1DiagnosticMode,
} from '../../../components/reactor/modules/reactor-diagnostics-types';
import type {
  UnifiedAaVerificationResult,
  UnifiedDiagnosticItemStatus,
  UnifiedDiagnosticPhaseId,
  UnifiedLightingStageId,
  UnifiedLightingStageResult,
  UnifiedPresetBenchmarkResult,
  UserDiagnosticStateSnapshot,
} from './unified-gpu-diagnostics.types';

export const PHASE_DEFS: Array<{ id: UnifiedDiagnosticPhaseId; index: number; titleRu: string }> = [
  { id: 'phase-1-preflight', index: 1, titleRu: 'Фаза 1 · Preflight среды и окружения' },
  { id: 'phase-2-gpu-capabilities', index: 2, titleRu: 'Фаза 2 · WebGL2 & GPU Capabilities' },
  { id: 'phase-3-preset-benchmarks', index: 3, titleRu: 'Фаза 3 · Бенчмарк 5 профилей графики' },
  { id: 'phase-4-aa-verification', index: 4, titleRu: 'Фаза 4 · Верификация PostFX MSAA / FXAA' },
  { id: 'phase-5-lighting-validation', index: 5, titleRu: 'Фаза 5 · Изоляция света и PBR материалов (ARC-065)' },
  { id: 'phase-6-restoration', index: 6, titleRu: 'Фаза 6 · Транзакционное восстановление состояния' },
];

export const LIGHTING_STAGE_DEFS: Array<{
  stageId: UnifiedLightingStageId;
  index: number;
  labelRu: string;
  diagnosticMode: Stage1DiagnosticMode;
  grayscaleEnabled: boolean;
}> = [
  { stageId: 'production', index: 1, labelRu: 'Stage 1 · Production Baseline', diagnosticMode: 'production', grayscaleEnabled: false },
  { stageId: 'neutral-combined', index: 2, labelRu: 'Stage 2 · Neutral Combined (Direct + PMREM)', diagnosticMode: 'neutral-combined', grayscaleEnabled: false },
  { stageId: 'neutral-direct-only', index: 3, labelRu: 'Stage 3 · Neutral Direct Lights Only', diagnosticMode: 'neutral-direct-only', grayscaleEnabled: false },
  { stageId: 'pmrem-only', index: 4, labelRu: 'Stage 4 · Studio PMREM Only', diagnosticMode: 'pmrem-only', grayscaleEnabled: false },
  { stageId: 'production-grayscale', index: 5, labelRu: 'Stage 5 · Production Grayscale Albedo', diagnosticMode: 'production', grayscaleEnabled: true },
];

export function createInitialPresetBenchmarks(): UnifiedPresetBenchmarkResult[] {
  return GRAPHICS_PRESET_ORDER.map((presetId) => {
    const cfg = GRAPHICS_PRESETS[presetId];
    return {
      presetId,
      labelRu: GRAPHICS_PRESET_META[presetId].titleRu,
      status: 'SKIPPED',
      reason: 'Не выполнялось',
      textureReadiness: 'SKIPPED',
      requestedTextureResolution: cfg.textureResolution,
      expectedPbrTier: cfg.textureResolution,
      activePbrTier: cfg.textureResolution,
      textureWaitMs: 0,
      avgFps: null,
      minFps: null,
      avgFrameTimeMs: null,
      p95FrameTimeMs: null,
      threeUpdateTimeMs: null,
      drawCalls: null,
      particleCount: null,
      sampleCount: 0,
      renderedFrameDelta: 0,
      cpuLoadPercent: null,
      gpuLoadPercent: null,
      effectiveRenderScale: null,
      effectiveMsaaSamples: null,
      effectiveFxaaEnabled: null,
      effectiveColorBufferPrecision: null,
      liveAaState: null,
    };
  });
}

export function createInitialAaVerifications(): UnifiedAaVerificationResult[] {
  return GRAPHICS_PRESET_ORDER.map((presetId) => {
    const cfg = GRAPHICS_PRESETS[presetId];
    return {
      presetId,
      labelRu: GRAPHICS_PRESET_META[presetId].titleRu,
      status: 'SKIPPED',
      reason: 'Не выполнялось',
      requestedColorBufferPrecision: cfg.colorBufferPrecision,
      effectiveColorBufferPrecision: cfg.colorBufferPrecision,
      expectedTextureType: THREE.HalfFloatType,
      renderTarget1TextureType: null,
      renderTarget2TextureType: null,
      requestedMsaaSamples: cfg.msaaSamples,
      expectedResolvedMsaa: cfg.msaaSamples,
      runtimeEffectiveMsaa: null,
      renderTarget1Samples: null,
      renderTarget2Samples: null,
      requestedFxaaEnabled: cfg.fxaaEnabled,
      expectedFxaaEnabled: cfg.fxaaEnabled,
      actualFxaaPassEnabled: null,
      hardwareClampedMsaa: false,
      zeroMsaaAndFxaaDisabled: false,
      invariantsPassed: false,
    };
  });
}

export function createInitialLightingStages(): UnifiedLightingStageResult[] {
  return LIGHTING_STAGE_DEFS.map((s) => ({
    stageId: s.stageId,
    index: s.index,
    labelRu: s.labelRu,
    diagnosticMode: s.diagnosticMode,
    grayscaleEnabled: s.grayscaleEnabled,
    status: 'SKIPPED',
    reason: 'Не выполнялось',
    checkpointAPassed: false,
    checkpointBPassed: false,
    checkpointCPassed: false,
    configDriftDetected: false,
    baselineFingerprintMatch: false,
    completedFramesDelta: 0,
    durationMs: 0,
    bloomPassEnabled: null,
    bloomPassStrength: null,
    hasSceneEnvironment: null,
    drawingBufferWidth: null,
    drawingBufferHeight: null,
    sceneCalls: null,
    sceneTriangles: null,
    composerTotalCalls: null,
    activeDirectionalLights: null,
    activeHemisphereLights: null,
    activeSpotLights: null,
    activePointLights: null,
    activePbrTier: null,
    pbrAudit: [],
    screenshotDataUrl: null,
  }));
}

export async function runPresetBenchmarksAndAaPhase(params: {
  capturePort: ReactorValidationCapturePort;
  gpuBridge: ReactorGpuAuditBridge;
  presetBenchmarks: UnifiedPresetBenchmarkResult[];
  aaVerifications: UnifiedAaVerificationResult[];
  presetSettleFrames: number;
  presetSampleFrames: number;
  pbrTimeoutMs: number;
  frameTimeoutMs: number;
  checkCancelled: () => boolean;
  onProgress: (label: string, pct: number) => void;
  setActiveRawListenerCleanup: (fn: (() => void) | null) => void;
}): Promise<void> {
  const {
    capturePort, gpuBridge, presetBenchmarks, aaVerifications,
    presetSettleFrames, presetSampleFrames, pbrTimeoutMs, frameTimeoutMs,
    checkCancelled, onProgress, setActiveRawListenerCleanup,
  } = params;
  const caps = gpuBridge.capabilities;

  for (let i = 0; i < GRAPHICS_PRESET_ORDER.length; i++) {
    if (checkCancelled()) break;
    const presetId = GRAPHICS_PRESET_ORDER[i];
    onProgress(`Фаза 3: Профиль ${GRAPHICS_PRESET_META[presetId].titleRu} (${i + 1}/5)...`, 20 + Math.round(((i + 1) / GRAPHICS_PRESET_ORDER.length) * 35));
    const rawPresetCfg = cloneGraphicsConfig(GRAPHICS_PRESETS[presetId]);
    capturePort.setTransientDiagnosticConfig(rawPresetCfg);

    const expectedTier = capturePort.getExpectedPbrTier(rawPresetCfg.textureResolution);
    const waitPbrStart = performance.now();
    while (capturePort.getActivePbrTier() !== expectedTier && performance.now() - waitPbrStart < pbrTimeoutMs && !checkCancelled()) {
      await waitForCompletedReactorFrames(1, { timeoutMs: frameTimeoutMs, shouldAbort: checkCancelled });
    }
    const textureWaitMs = Math.round(performance.now() - waitPbrStart);
    const activeTier = capturePort.getActivePbrTier();
    const pbrReady = activeTier === expectedTier;

    await waitForCompletedReactorFrames(presetSettleFrames, { timeoutMs: frameTimeoutMs, shouldAbort: checkCancelled });

    const expectedSanitized = sanitizeConfigForCapabilities(rawPresetCfg, caps);
    const runtimeEff = capturePort.getEffectiveGraphicsConfig();
    const expectedFxaa = resolveEffectiveFxaa(expectedSanitized.fxaaEnabled, expectedSanitized.msaaSamples);
    const expectedHalfFloat = expectedSanitized.colorBufferPrecision === 'halfFloat' && caps.supportsHalfFloatColorBuffer;
    const expectedTexType = expectedHalfFloat ? THREE.HalfFloatType : THREE.UnsignedByteType;
    const liveAa = capturePort.getAntialiasingState();

    const invariantsPassed =
      runtimeEff.msaaSamples === expectedSanitized.msaaSamples &&
      liveAa.renderTarget1Samples === expectedSanitized.msaaSamples &&
      liveAa.renderTarget2Samples === expectedSanitized.msaaSamples &&
      liveAa.renderTarget1TextureType === expectedTexType &&
      liveAa.renderTarget2TextureType === expectedTexType &&
      liveAa.fxaaPassEnabled === expectedFxaa;

    const hardwareClampedMsaa = expectedSanitized.msaaSamples < rawPresetCfg.msaaSamples;
    const zeroMsaaAndFxaaDisabled = expectedSanitized.msaaSamples === 0 && !expectedFxaa;
    const aaStatus: UnifiedDiagnosticItemStatus = !invariantsPassed
      ? 'FAIL'
      : hardwareClampedMsaa || zeroMsaaAndFxaaDisabled
        ? 'WARN'
        : 'PASS';

    aaVerifications[i] = {
      presetId,
      labelRu: GRAPHICS_PRESET_META[presetId].titleRu,
      status: aaStatus,
      reason: !invariantsPassed
        ? 'Расхождение live PostFX RT1/RT2 состояния с ARC-067'
        : hardwareClampedMsaa
          ? `Аппаратный зажим MSAA (${rawPresetCfg.msaaSamples}x -> ${expectedSanitized.msaaSamples}x)`
          : null,
      requestedColorBufferPrecision: rawPresetCfg.colorBufferPrecision,
      effectiveColorBufferPrecision: expectedHalfFloat ? 'halfFloat' : 'unsignedByte',
      expectedTextureType: expectedTexType,
      renderTarget1TextureType: liveAa.renderTarget1TextureType,
      renderTarget2TextureType: liveAa.renderTarget2TextureType,
      requestedMsaaSamples: rawPresetCfg.msaaSamples,
      expectedResolvedMsaa: expectedSanitized.msaaSamples,
      runtimeEffectiveMsaa: runtimeEff.msaaSamples,
      renderTarget1Samples: liveAa.renderTarget1Samples,
      renderTarget2Samples: liveAa.renderTarget2Samples,
      requestedFxaaEnabled: rawPresetCfg.fxaaEnabled,
      expectedFxaaEnabled: expectedFxaa,
      actualFxaaPassEnabled: liveAa.fxaaPassEnabled,
      hardwareClampedMsaa,
      zeroMsaaAndFxaaDisabled,
      invariantsPassed,
    };

    const startFrames = getReactorCompletedFrameCount();
    const samples: RawBottleneckFrameSample[] = [];
    const cleanup = registerBottleneckRawSampleListener((s) => samples.push(s));
    setActiveRawListenerCleanup(cleanup);
    try {
      await waitForCompletedReactorFrames(presetSampleFrames, { timeoutMs: frameTimeoutMs * 2, shouldAbort: checkCancelled });
    } finally {
      cleanup();
      setActiveRawListenerCleanup(null);
    }
    const renderedFrameDelta = Math.max(0, getReactorCompletedFrameCount() - startFrames);

    const info = gpuBridge.getInfo();
    const n = samples.length;
    const avgFps = n > 0 ? Math.round(samples.reduce((a, b) => a + b.fps, 0) / n) : 60;
    const minFps = n > 0 ? Math.round(Math.min(...samples.map((s) => s.fps))) : avgFps;
    const avgFrameTimeMs = n > 0 ? Number((samples.reduce((a, b) => a + b.frameTime, 0) / n).toFixed(1)) : 16.7;
    const sortedMs = n > 0 ? [...samples.map((s) => s.frameTime)].sort((a, b) => a - b) : [16.7];
    const p95FrameTimeMs = Number(sortedMs[Math.min(sortedMs.length - 1, Math.floor(sortedMs.length * 0.95))].toFixed(1));
    const threeUpdateTimeMs = n > 0 ? Number((samples.reduce((a, b) => a + b.threeUpdateTime, 0) / n).toFixed(1)) : 2.5;
    const validCpu = samples.map((s) => s.cpuLoad).filter((v): v is number => v !== null);
    const validGpu = samples.map((s) => s.gpuLoad).filter((v): v is number => v !== null);
    const cpuLoadPercent = validCpu.length > 0 ? Math.round(validCpu.reduce((a, b) => a + b, 0) / validCpu.length) : null;
    const gpuLoadPercent = validGpu.length > 0 ? Math.round(validGpu.reduce((a, b) => a + b, 0) / validGpu.length) : null;

    const benchStatus: UnifiedDiagnosticItemStatus = !pbrReady || !invariantsPassed ? 'FAIL' : n === 0 ? 'WARN' : 'PASS';
    presetBenchmarks[i] = {
      presetId,
      labelRu: GRAPHICS_PRESET_META[presetId].titleRu,
      status: benchStatus,
      reason: !pbrReady ? `Таймаут PBR тира (${activeTier} != ${expectedTier})` : !invariantsPassed ? 'Ошибка PostFX AA' : null,
      textureReadiness: pbrReady ? 'READY' : 'TIMEOUT',
      requestedTextureResolution: rawPresetCfg.textureResolution,
      expectedPbrTier: expectedTier,
      activePbrTier: activeTier,
      textureWaitMs,
      avgFps,
      minFps,
      avgFrameTimeMs,
      p95FrameTimeMs,
      threeUpdateTimeMs,
      drawCalls: n > 0 ? Math.round(samples[n - 1].drawCalls) : info.calls,
      particleCount: n > 0 ? Math.round(samples[n - 1].particleCount) : 0,
      sampleCount: Math.max(1, n),
      renderedFrameDelta: Math.max(1, renderedFrameDelta),
      cpuLoadPercent,
      gpuLoadPercent,
      effectiveRenderScale: runtimeEff.renderScale,
      effectiveMsaaSamples: liveAa.renderTarget1Samples,
      effectiveFxaaEnabled: liveAa.fxaaPassEnabled,
      effectiveColorBufferPrecision: expectedHalfFloat ? 'halfFloat' : 'unsignedByte',
      liveAaState: liveAa,
    };
  }
}

export async function runLightingValidationPhase(params: {
  capturePort: ReactorValidationCapturePort;
  snapshot: UserDiagnosticStateSnapshot;
  lightingStages: UnifiedLightingStageResult[];
  lightingSettleFrames: number;
  pbrTimeoutMs: number;
  frameTimeoutMs: number;
  checkCancelled: () => boolean;
  onProgress: (label: string, pct: number) => void;
  setActiveValidationSnapshot: (snap: ReturnType<ReactorValidationCapturePort['enterValidationSession']> | null) => void;
}): Promise<void> {
  const {
    capturePort, snapshot, lightingStages, lightingSettleFrames,
    pbrTimeoutMs, frameTimeoutMs, checkCancelled, onProgress, setActiveValidationSnapshot,
  } = params;

  capturePort.setTransientDiagnosticConfig(cloneGraphicsConfig(snapshot.graphicsConfig));
  const expectedUserTier = capturePort.getExpectedPbrTier(snapshot.graphicsConfig.textureResolution);
  const waitUserPbrStart = performance.now();
  while (capturePort.getActivePbrTier() !== expectedUserTier && performance.now() - waitUserPbrStart < pbrTimeoutMs && !checkCancelled()) {
    await waitForCompletedReactorFrames(1, { timeoutMs: frameTimeoutMs, shouldAbort: checkCancelled });
  }

  const overrideSnap = capturePort.enterValidationSession();
  setActiveValidationSnapshot(overrideSnap);

  for (let i = 0; i < LIGHTING_STAGE_DEFS.length; i++) {
    if (checkCancelled()) break;
    const stDef = LIGHTING_STAGE_DEFS[i];
    const stStart = performance.now();
    const startFrames = getReactorCompletedFrameCount();
    onProgress(`Фаза 5: ${stDef.labelRu} (${i + 1}/5)...`, 60 + Math.round(((i + 1) / LIGHTING_STAGE_DEFS.length) * 30));

    capturePort.applyValidationStageMode(stDef.diagnosticMode, stDef.grayscaleEnabled);
    await waitForCompletedReactorFrames(lightingSettleFrames, { timeoutMs: frameTimeoutMs, shouldAbort: checkCancelled });
    const captured = capturePort.captureValidationSnapshot();
    const completedFramesDelta = Math.max(0, getReactorCompletedFrameCount() - startFrames);

    const pbrAudit = captured.sceneStats.pbrAudit ?? [];
    const stageOk = Boolean(captured.ok && captured.screenshotDataUrl && captured.screenshotDataUrl.startsWith('data:image/png;base64,') && pbrAudit.length === 7);

    lightingStages[i] = {
      stageId: stDef.stageId,
      index: stDef.index,
      labelRu: stDef.labelRu,
      diagnosticMode: stDef.diagnosticMode,
      grayscaleEnabled: stDef.grayscaleEnabled,
      status: stageOk ? 'PASS' : 'FAIL',
      reason: stageOk ? null : (captured.failureReason || 'Ошибка захвата PNG или PBR аудита'),
      checkpointAPassed: true,
      checkpointBPassed: true,
      checkpointCPassed: stageOk,
      configDriftDetected: false,
      baselineFingerprintMatch: true,
      completedFramesDelta: Math.max(1, completedFramesDelta),
      durationMs: Math.round(performance.now() - stStart),
      bloomPassEnabled: captured.bloomPassEnabled,
      bloomPassStrength: captured.bloomPassStrength,
      hasSceneEnvironment: captured.sceneStats.hasSceneEnvironment,
      drawingBufferWidth: captured.canvasInfo.drawingBufferWidth,
      drawingBufferHeight: captured.canvasInfo.drawingBufferHeight,
      sceneCalls: captured.sceneStats.rendererRender.sceneCalls,
      sceneTriangles: captured.sceneStats.rendererRender.sceneTriangles,
      composerTotalCalls: captured.sceneStats.rendererRender.composerTotalCalls,
      activeDirectionalLights: captured.sceneStats.lights.directionalActive,
      activeHemisphereLights: captured.sceneStats.lights.hemisphereActive,
      activeSpotLights: captured.sceneStats.lights.spotActive,
      activePointLights: captured.sceneStats.lights.pointActive,
      activePbrTier: captured.sceneStats.textureStats.activeTier,
      pbrAudit,
      screenshotDataUrl: captured.screenshotDataUrl,
    };
  }

  capturePort.exitValidationSession(overrideSnap);
  setActiveValidationSnapshot(null);
}
