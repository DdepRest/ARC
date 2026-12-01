import { ref, readonly } from 'vue';
import { useUIStore } from '../../../stores/ui.store';
import { useSystemStore } from '../../../stores/system.store';
import { useSettingsStore, cloneAdaptiveRuntimeState } from '../stores/settings.store';
import { cloneGraphicsConfig } from '../logic/graphics-presets';
import { tryAcquireDiagnosticExecutionLock } from '../logic/diagnostic-execution-lock';
import { getActiveBottleneckStage, getRegisteredBottleneckRawSampleListenerCount } from './useRenderBottleneckDiag';
import {
  getPendingReactorFrameWaiterCount, getReactorCompletedFrameCount, getReactorGpuAuditBridge,
  getReactorValidationCapturePort, isDiagnosticAbortError, waitForCompletedReactorFrames,
} from '../../../components/reactor/modules/reactor-stage1-diagnostics-registry';
import type { Stage1ManualOverrideSnapshot } from '../../../components/reactor/modules/reactor-diagnostics-types';
import { getRuntimeBuildMetadata } from '../../../../shared/config/build-metadata';
import { sanitizeDiagnosticText } from '../../../../shared/diagnostics/unified-gpu-report-html';
import {
  aggregateChildDiagnosticStatuses, buildUnifiedGpuDiagnosticReport, chooseAdvisoryRecommendedPreset,
  evaluateUnifiedDiagnosticStatusPrecedence, exportUnifiedGpuDiagnosticsHtmlReport,
} from '../logic/unified-gpu-diagnostics-report';
import {
  createInitialAaVerifications, createInitialLightingStages, createInitialPresetBenchmarks,
  PHASE_DEFS, runPresetBenchmarksAndAaPhase,
} from '../logic/unified-gpu-diagnostics-phases';
import { runLightingValidationPhase } from '../logic/unified-gpu-lighting-phase';
import { captureRawGraphicsStorage, executeTransactionalRestorationR1ToR8 } from '../logic/unified-gpu-diagnostics-restoration';
import type {
  RunUnifiedDiagnosticsOptions, UnifiedDiagnosticItemStatus, UnifiedDiagnosticPhaseId,
  UnifiedDiagnosticPhaseResult, UnifiedDiagnosticRunState, UnifiedWindowsGpuDiagnosticReport,
  UserDiagnosticStateSnapshot,
} from '../logic/unified-gpu-diagnostics.types';

export type { RunUnifiedDiagnosticsOptions };

const runState = ref<UnifiedDiagnosticRunState>('idle');
const currentPhaseId = ref<UnifiedDiagnosticPhaseId | null>(null);
const currentStepLabel = ref<string>('');
const progressPercent = ref<number>(0);
const lastReport = ref<UnifiedWindowsGpuDiagnosticReport | null>(null);
const isExporting = ref<boolean>(false);
const lastExportError = ref<string | null>(null);
const lastExportPath = ref<string | null>(null);
let activeAbortController: AbortController | null = null;

function markUnstartedItemsCancelled(params: {
  presetBenchmarks: ReturnType<typeof createInitialPresetBenchmarks>;
  aaVerifications: ReturnType<typeof createInitialAaVerifications>;
  lightingStages: ReturnType<typeof createInitialLightingStages>;
}): void {
  for (const list of [params.presetBenchmarks, params.aaVerifications, params.lightingStages]) {
    for (const item of list) {
      if (item.status === 'SKIPPED' && item.reason === 'Не выполнялось') item.reason = 'Cancelled by user';
    }
  }
}

export function cancelUnifiedGpuDiagnostics(): void {
  if (runState.value === 'running' && activeAbortController) {
    currentStepLabel.value = 'Запрошена отмена — прерывание ожиданий и восстановление...';
    activeAbortController.abort();
  }
}

export async function runUnifiedGpuDiagnostics(
  options: RunUnifiedDiagnosticsOptions = {}
): Promise<UnifiedWindowsGpuDiagnosticReport | null> {
  if (runState.value === 'running' || !tryAcquireDiagnosticExecutionLock('unified-gpu-diag')) {
    return lastReport.value;
  }

  const presetPostPbrFrames = options.presetPostPbrFrames ?? options.presetSettleFrames ?? 2;
  const presetStabilizationMs = options.presetStabilizationMs ?? 650;
  const presetMeasurementMs = options.presetMeasurementMs ?? 2200;
  const lightingSettleFrames = options.lightingSettleFrames ?? 2;
  const pbrTimeoutMs = options.pbrTimeoutMs ?? 15000;
  const pbrPollIntervalMs = options.pbrPollIntervalMs ?? 50;
  const frameTimeoutMs = options.frameTimeoutMs ?? 4500;

  const uiStore = useUIStore();
  const systemStore = useSystemStore();
  const settingsStore = useSettingsStore();

  const startedAtMs = performance.now();
  const generatedAtIso = new Date().toISOString();
  const reportId = `arc068-${Date.now()}`;

  const abortController = new AbortController();
  activeAbortController = abortController;
  const signal = abortController.signal;

  runState.value = 'running';
  progressPercent.value = 2;
  lastExportError.value = null;
  lastExportPath.value = null;

  const phases: UnifiedDiagnosticPhaseResult[] = PHASE_DEFS.map((d) => ({
    id: d.id, index: d.index, titleRu: d.titleRu, status: 'SKIPPED',
    summary: 'Ожидание выполнения', failureReason: null,
    startedAtIso: null, completedAtIso: null, durationMs: 0,
  }));

  const setPhase = (
    id: UnifiedDiagnosticPhaseId,
    status: UnifiedDiagnosticItemStatus,
    durationMs: number,
    summary: string,
    failureReason: string | null = null
  ) => {
    const idx = phases.findIndex((p) => p.id === id);
    if (idx >= 0) {
      const nowIso = new Date().toISOString();
      phases[idx] = {
        ...phases[idx], status, summary, failureReason,
        startedAtIso: phases[idx].startedAtIso ?? nowIso,
        completedAtIso: nowIso,
        durationMs: Math.max(0, Math.round(durationMs)),
      };
    }
  };

  const presetBenchmarks = createInitialPresetBenchmarks();
  const aaVerifications = createInitialAaVerifications();
  const lightingStages = createInitialLightingStages();
  const warnings: string[] = [];

  const capturePort = getReactorValidationCapturePort();
  const gpuBridge = getReactorGpuAuditBridge();

  const snapshot: UserDiagnosticStateSnapshot | null = capturePort
    ? {
        graphicsPreset: settingsStore.graphicsPreset,
        graphicsConfig: cloneGraphicsConfig(settingsStore.graphicsConfig),
        hasUserSelectedGraphicsPreset: Boolean(settingsStore.hasUserSelectedGraphicsPreset),
        graphicsQuality: settingsStore.graphicsQuality,
        renderScale: settingsStore.renderScale,
        adaptiveRuntimeState: cloneAdaptiveRuntimeState(settingsStore.adaptiveRuntimeState),
        rawGraphicsStorage: captureRawGraphicsStorage(),
        showcaseActive: Boolean(settingsStore.showcaseActive),
        showcaseRemainingSec: Number(settingsStore.showcaseRemainingSec || 0),
        showcasePreviousTab: settingsStore.showcasePreviousTab,
        showcaseEmergencyStopGenAtStart: settingsStore.getShowcaseEmergencyStopGeneration(),
        isShowcasePaused: Boolean(settingsStore.isShowcasePaused),
        qualityManagerSnapshot: capturePort.getQualityManagerSnapshot(),
        hadPreRunStage1ManualOverrides: capturePort.isValidationIsolationActive(),
        baselineRawListenerCount: getRegisteredBottleneckRawSampleListenerCount(),
        baselinePendingFrameWaiterCount: getPendingReactorFrameWaiterCount(),
        uiActiveTab: uiStore.activeTab,
        activeBottleneckStage: getActiveBottleneckStage(),
      }
    : null;

  let releaseShowcasePauseToken: (() => void) | null = null;
  let activeRawListenerCleanup: (() => void) | null = null;
  let releaseValidationGate: (() => void) | null = null;
  let activeValidationSnapshot: Stage1ManualOverrideSnapshot | null = null;
  let hasTechnicalException = false;
  let technicalErrorMsg = '';
  let wasCancelledByUser = false;
  let preflightFramesDelta = 0;
  let appVersion: string | null = null;

  try {
    if (snapshot?.showcaseActive) {
      releaseShowcasePauseToken = settingsStore.acquireShowcasePauseToken();
    }

    currentPhaseId.value = 'phase-1-preflight';
    currentStepLabel.value = 'Фаза 1: Проверка окружения Windows / Electron и захват порта...';
    const p1Start = performance.now();

    try { await systemStore.initialize(); } catch {}
    try {
      const api = typeof window !== 'undefined' ? (window as any).api : null;
      if (api && typeof api.getAppVersion === 'function') {
        const ver = await api.getAppVersion();
        appVersion = typeof ver === 'string' && ver.trim().length > 0 ? ver.trim() : null;
      }
    } catch { appVersion = null; }

    if (!capturePort || !gpuBridge || gpuBridge.getWebglState() !== 'available') {
      setPhase(
        'phase-1-preflight', 'FAIL', performance.now() - p1Start,
        'Порт валидации Реактора или WebGL2 контекст недоступен.',
        'WebGL2 / ValidationPort недоступен'
      );
    } else {
      releaseValidationGate = capturePort.acquireValidationRenderGate();
      const f0 = getReactorCompletedFrameCount();
      await waitForCompletedReactorFrames(2, { timeoutMs: frameTimeoutMs, signal });
      preflightFramesDelta = Math.max(0, getReactorCompletedFrameCount() - f0);
      const osText = systemStore.info?.os || 'unavailable';
      const elText = systemStore.info?.electronVersion || 'unavailable';
      setPhase(
        'phase-1-preflight', 'PASS', performance.now() - p1Start,
        `Среда готова (${osText}, Electron ${elText}, +${preflightFramesDelta} кадр.).`
      );
    }
    progressPercent.value = 12;

    if (!signal.aborted && releaseValidationGate && gpuBridge) {
      currentPhaseId.value = 'phase-2-gpu-capabilities';
      currentStepLabel.value = 'Фаза 2: Аудит WebGL2 возможностей и форматов MSAA...';
      const p2Start = performance.now();
      const caps = gpuBridge.capabilities;
      if (caps.isSoftwareGl) warnings.push('Обнаружен программный WebGL-рендерер (Software GL).');
      if (!caps.supportsHalfFloatColorBuffer) {
        warnings.push('Отсутствует аппаратная поддержка HalfFloat color-buffer (EXT_color_buffer_float).');
      }
      const p2Status: UnifiedDiagnosticItemStatus = !caps.isWebGL2
        ? 'FAIL'
        : caps.isSoftwareGl || !caps.supportsHalfFloatColorBuffer ? 'WARN' : 'PASS';
      const hfList = (caps.supportedMsaaTiersHalfFloat ?? []).join(', ') || 'нет';
      const ubList = (caps.supportedMsaaTiersUnsignedByte ?? []).join(', ') || 'нет';
      setPhase(
        'phase-2-gpu-capabilities', p2Status, performance.now() - p2Start,
        `${caps.rendererName} | WebGL2=${caps.isWebGL2} | HalfFloat=${caps.supportsHalfFloatColorBuffer} | RGBA16F MSAA=[${hfList}] | RGBA8 MSAA=[${ubList}]`,
        !caps.isWebGL2 ? 'WebGL2 недоступен' : null
      );
    }
    progressPercent.value = 20;

    if (!signal.aborted && releaseValidationGate && capturePort && gpuBridge) {
      currentPhaseId.value = 'phase-3-preset-benchmarks';
      const p3Start = performance.now();
      await runPresetBenchmarksAndAaPhase({
        capturePort, gpuBridge, presetBenchmarks, aaVerifications,
        presetPostPbrFrames, presetStabilizationMs, presetMeasurementMs,
        pbrTimeoutMs, pbrPollIntervalMs, frameTimeoutMs, signal,
        onProgress: (label, pct) => { currentStepLabel.value = label; progressPercent.value = pct; },
        setActiveRawListenerCleanup: (fn) => { activeRawListenerCleanup = fn; },
      });
      const p3Status = aggregateChildDiagnosticStatuses(presetBenchmarks.map((b) => b.status));
      const p3DoneCount = presetBenchmarks.filter((b) => b.status !== 'SKIPPED').length;
      setPhase(
        'phase-3-preset-benchmarks', p3Status, performance.now() - p3Start,
        `Завершено профилей: ${p3DoneCount}/5 (${p3Status}).`,
        p3Status === 'FAIL' ? 'Ошибка на одном из профилей' : null
      );

      currentPhaseId.value = 'phase-4-aa-verification';
      const p4Status = aggregateChildDiagnosticStatuses(aaVerifications.map((a) => a.status));
      const aaDoneCount = aaVerifications.filter((a) => a.status !== 'SKIPPED').length;
      setPhase(
        'phase-4-aa-verification', p4Status, 12,
        p4Status === 'FAIL'
          ? 'Обнаружено расхождение параметров MSAA/FXAA.'
          : `Проверено ${aaDoneCount}/5 профилей PostFX RT1/RT2 (${p4Status}).`,
        p4Status === 'FAIL' ? 'Инварианты PostFX AA нарушены' : null
      );
    }

    if (!signal.aborted && releaseValidationGate && capturePort && snapshot) {
      currentPhaseId.value = 'phase-5-lighting-validation';
      const p5Start = performance.now();
      const p5Outcome = await runLightingValidationPhase({
        capturePort, gpuBridge: gpuBridge ?? null, storeSource: settingsStore,
        snapshot, lightingStages, lightingSettleFrames,
        pbrTimeoutMs, pbrPollIntervalMs, frameTimeoutMs, signal,
        onProgress: (label, pct) => { currentStepLabel.value = label; progressPercent.value = pct; },
        setActiveValidationSnapshot: (snap) => { activeValidationSnapshot = snap; },
        warnings,
      });

      const p5PassCount = lightingStages.filter((s) => s.status === 'PASS').length;
      const p5Status: UnifiedDiagnosticItemStatus = !p5Outcome.baselineValid
        ? 'FAIL'
        : aggregateChildDiagnosticStatuses(lightingStages.map((s) => s.status));
      const p5FailureReason = !p5Outcome.baselineValid
        ? p5Outcome.baselineFailureReason || 'Невалидный базовый снапшот Stage 1'
        : p5Status === 'FAIL'
          ? lightingStages.find((s) => s.status === 'FAIL')?.reason || 'Ошибка Stage 1 проверки'
          : null;
      setPhase(
        'phase-5-lighting-validation', p5Status, performance.now() - p5Start,
        !p5Outcome.baselineValid
          ? `Базовая телеметрия Stage 1 недоступна: ${p5FailureReason}`
          : `Захвачено стадий освещения: ${p5PassCount}/5 (${p5Status}).`,
        p5FailureReason
      );
    }
  } catch (err: any) {
    if (isDiagnosticAbortError(err) || signal.aborted) {
      wasCancelledByUser = true;
      markUnstartedItemsCancelled({ presetBenchmarks, aaVerifications, lightingStages });
      if (currentPhaseId.value && currentPhaseId.value !== 'phase-6-restoration') {
        const activePh = phases.find((p) => p.id === currentPhaseId.value);
        if (activePh && activePh.status === 'SKIPPED') {
          setPhase(currentPhaseId.value, 'WARN', 0, 'Прервано пользователем');
        }
      }
    } else {
      hasTechnicalException = true;
      technicalErrorMsg = sanitizeDiagnosticText(err?.message || String(err));
    }
  } finally {
    if (signal.aborted && !hasTechnicalException) {
      wasCancelledByUser = true;
      markUnstartedItemsCancelled({ presetBenchmarks, aaVerifications, lightingStages });
    }

    currentPhaseId.value = 'phase-6-restoration';
    currentStepLabel.value = 'Фаза 6: Транзакционное восстановление состояния (R1–R8)...';
    const p6Start = performance.now();

    const { restorationSteps, restorationErrors, restorationStatus, safetyOverrideReason } =
      executeTransactionalRestorationR1ToR8({
        snapshot, capturePort: capturePort ?? null, gpuBridge: gpuBridge ?? null,
        settingsStore, uiStore,
        getActiveRawListenerCleanup: () => activeRawListenerCleanup,
        clearActiveRawListenerCleanup: () => { activeRawListenerCleanup = null; },
        getActiveValidationSnapshot: () => activeValidationSnapshot,
        clearActiveValidationSnapshot: () => { activeValidationSnapshot = null; },
        getReleaseShowcasePauseToken: () => releaseShowcasePauseToken,
        clearReleaseShowcasePauseToken: () => { releaseShowcasePauseToken = null; },
        getReleaseValidationGate: () => releaseValidationGate,
        clearReleaseValidationGate: () => { releaseValidationGate = null; },
        warnings,
      });

    setPhase(
      'phase-6-restoration', restorationStatus, performance.now() - p6Start,
      restorationStatus === 'PASS'
        ? 'Все 8 шагов восстановления (R1–R8) выполнены без утечек.'
        : 'Обнаружена ошибка восстановления в одном из шагов R1–R8.',
      restorationStatus === 'FAIL' ? restorationErrors.join('; ') : null
    );

    const { runState: finalRunState, overallStatus } = evaluateUnifiedDiagnosticStatusPrecedence({
      restorationStatus, restorationSteps, hasTechnicalException, wasCancelledByUser,
      phases, presetBenchmarks, aaVerifications, lightingStages,
    });
    const { recommendedPreset, reason: advisoryReason } = chooseAdvisoryRecommendedPreset(presetBenchmarks);
    const buildMeta = getRuntimeBuildMetadata(appVersion ?? undefined);

    lastReport.value = buildUnifiedGpuDiagnosticReport({
      reportId, generatedAtIso,
      totalDurationMs: Math.max(0, Math.round(performance.now() - startedAtMs)),
      runState: finalRunState, overallStatus, restorationStatus,
      hasTechnicalException, technicalErrorMsg,
      advisoryRecommendedPreset: recommendedPreset,
      advisoryRecommendationReason: advisoryReason,
      userSavedPreset: snapshot?.graphicsPreset ?? settingsStore.graphicsPreset,
      safetyOverride: {
        occurred: safetyOverrideReason !== null,
        reason: safetyOverrideReason,
        initialEmergencyStopGeneration: snapshot?.showcaseEmergencyStopGenAtStart ?? 0,
        finalEmergencyStopGeneration: settingsStore.getShowcaseEmergencyStopGeneration(),
      },
      appVersion, buildMeta, systemInfo: systemStore.info,
      gpuBridge: gpuBridge ?? null, validationPortReady: Boolean(capturePort),
      preflightFramesDelta, phases, presetBenchmarks, aaVerifications,
      lightingStages, restorationSteps, restorationErrors, warnings,
    });

    activeAbortController = null;
    runState.value = finalRunState;
    currentPhaseId.value = null;
    currentStepLabel.value = '';
    progressPercent.value = 100;
  }

  return lastReport.value;
}

export async function exportLastUnifiedGpuReport(): Promise<void> {
  if (!lastReport.value || isExporting.value) return;
  isExporting.value = true;
  lastExportError.value = null;
  lastExportPath.value = null;
  try {
    const res = await exportUnifiedGpuDiagnosticsHtmlReport(lastReport.value);
    if (!res.success && !res.canceled) lastExportError.value = res.error || 'Не удалось экспортировать HTML-отчёт';
    else if (res.success && res.filePath) lastExportPath.value = res.filePath;
  } catch (err: any) {
    lastExportError.value = err?.message || 'Ошибка экспорта HTML-отчёта';
  } finally {
    isExporting.value = false;
  }
}

export function useUnifiedGpuDiagnostics() {
  return {
    runState: readonly(runState), currentPhaseId: readonly(currentPhaseId),
    currentStepLabel: readonly(currentStepLabel), progressPercent: readonly(progressPercent),
    lastReport: readonly(lastReport), isExporting: readonly(isExporting),
    lastExportError: readonly(lastExportError), lastExportPath: readonly(lastExportPath),
    runUnifiedGpuDiagnostics, cancelUnifiedGpuDiagnostics, exportLastUnifiedGpuReport,
  };
}
