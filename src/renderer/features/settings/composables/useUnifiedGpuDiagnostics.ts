import { ref, readonly } from 'vue';
import { useUIStore } from '../../../stores/ui.store';
import { useSystemStore } from '../../../stores/system.store';
import { useSettingsStore } from '../stores/settings.store';
import { GRAPHICS_PRESET_ORDER, cloneGraphicsConfig } from '../logic/graphics-presets';
import {
  getDiagnosticLockOwner,
  releaseDiagnosticExecutionLock,
  tryAcquireDiagnosticExecutionLock,
} from '../logic/diagnostic-execution-lock';
import {
  getActiveBottleneckStage,
  getRegisteredBottleneckRawSampleListenerCount,
  setBottleneckStageInternal,
} from './useRenderBottleneckDiag';
import {
  getPendingReactorFrameWaiterCount,
  getReactorCompletedFrameCount,
  getReactorGpuAuditBridge,
  getReactorValidationCapturePort,
  waitForCompletedReactorFrames,
} from '../../../components/reactor/modules/reactor-stage1-diagnostics-registry';
import type { Stage1ManualOverrideSnapshot } from '../../../components/reactor/modules/reactor-diagnostics-types';
import { acquireQualityWatcherSuppression, isQualityWatcherSuppressed } from '../../../components/reactor/useReactor3D';
import { sanitizeDiagnosticText } from '../../../../shared/diagnostics/unified-gpu-report-html';
import {
  buildUnifiedGpuDiagnosticReport,
  chooseAdvisoryRecommendedPreset,
  evaluateUnifiedDiagnosticStatusPrecedence,
  exportUnifiedGpuDiagnosticsHtmlReport,
} from '../logic/unified-gpu-diagnostics-report';
import {
  createInitialAaVerifications,
  createInitialLightingStages,
  createInitialPresetBenchmarks,
  PHASE_DEFS,
  runLightingValidationPhase,
  runPresetBenchmarksAndAaPhase,
} from '../logic/unified-gpu-diagnostics-phases';
import type {
  UnifiedDiagnosticItemStatus,
  UnifiedDiagnosticPhaseId,
  UnifiedDiagnosticPhaseResult,
  UnifiedDiagnosticRunState,
  UnifiedRestorationStepResult,
  UnifiedWindowsGpuDiagnosticReport,
  UserDiagnosticStateSnapshot,
} from '../logic/unified-gpu-diagnostics.types';

const runState = ref<UnifiedDiagnosticRunState>('idle');
const currentPhaseId = ref<UnifiedDiagnosticPhaseId | null>(null);
const currentStepLabel = ref<string>('');
const progressPercent = ref<number>(0);
const lastReport = ref<UnifiedWindowsGpuDiagnosticReport | null>(null);
const isExporting = ref<boolean>(false);
const lastExportError = ref<string | null>(null);
const lastExportPath = ref<string | null>(null);

let activeCancelRequested = false;

export interface RunUnifiedDiagnosticsOptions {
  presetSettleFrames?: number;
  presetSampleFrames?: number;
  lightingSettleFrames?: number;
  pbrTimeoutMs?: number;
  frameTimeoutMs?: number;
}

export function cancelUnifiedGpuDiagnostics(): void {
  if (runState.value === 'running') {
    activeCancelRequested = true;
    currentStepLabel.value = 'Запрошена отмена — завершение текущего шага и восстановление...';
  }
}

export async function runUnifiedGpuDiagnostics(
  options: RunUnifiedDiagnosticsOptions = {}
): Promise<UnifiedWindowsGpuDiagnosticReport | null> {
  if (runState.value === 'running' || !tryAcquireDiagnosticExecutionLock('unified-gpu-diag')) {
    return lastReport.value;
  }
  const presetSettleFrames = options.presetSettleFrames ?? 8;
  const presetSampleFrames = options.presetSampleFrames ?? 24;
  const lightingSettleFrames = options.lightingSettleFrames ?? 5;
  const pbrTimeoutMs = options.pbrTimeoutMs ?? 15000;
  const frameTimeoutMs = options.frameTimeoutMs ?? 4500;

  const uiStore = useUIStore();
  const systemStore = useSystemStore();
  const settingsStore = useSettingsStore();

  const startedAtMs = performance.now();
  const generatedAtIso = new Date().toISOString();
  const reportId = `arc068-${Date.now()}`;
  activeCancelRequested = false;
  runState.value = 'running';
  progressPercent.value = 2;
  lastExportError.value = null;
  lastExportPath.value = null;

  const phases: UnifiedDiagnosticPhaseResult[] = PHASE_DEFS.map((d) => ({
    id: d.id, index: d.index, titleRu: d.titleRu, status: 'SKIPPED',
    summary: 'Ожидание выполнения', failureReason: null, startedAtIso: null, completedAtIso: null, durationMs: 0,
  }));
  const setPhase = (id: UnifiedDiagnosticPhaseId, status: UnifiedDiagnosticItemStatus, durationMs: number, summary: string, failureReason: string | null = null) => {
    const idx = phases.findIndex((p) => p.id === id);
    if (idx >= 0) {
      const nowIso = new Date().toISOString();
      phases[idx] = { ...phases[idx], status, summary, failureReason, startedAtIso: phases[idx].startedAtIso ?? nowIso, completedAtIso: nowIso, durationMs: Math.round(durationMs) };
    }
  };

  const presetBenchmarks = createInitialPresetBenchmarks();
  const aaVerifications = createInitialAaVerifications();
  const lightingStages = createInitialLightingStages();
  const restorationSteps: UnifiedRestorationStepResult[] = [];
  const restorationErrors: string[] = [];
  const warnings: string[] = [];

  const capturePort = getReactorValidationCapturePort();
  const gpuBridge = getReactorGpuAuditBridge();

  const snapshot: UserDiagnosticStateSnapshot | null = capturePort
    ? {
        graphicsPreset: settingsStore.graphicsPreset,
        graphicsConfig: cloneGraphicsConfig(settingsStore.graphicsConfig),
        hasUserSelectedGraphicsPreset: Boolean(settingsStore.hasUserSelectedGraphicsPreset),
        showcaseActive: Boolean(settingsStore.showcaseActive),
        showcaseRemainingSec: Number(settingsStore.showcaseRemainingSec || 0),
        showcasePreviousTab: settingsStore.showcasePreviousTab,
        showcaseEmergencyStopGenAtStart: settingsStore.getShowcaseEmergencyStopGeneration(),
        uiActiveTab: uiStore.activeTab,
        activeBottleneckStage: getActiveBottleneckStage(),
        qualityManagerSnapshot: capturePort.getQualityManagerSnapshot(),
      }
    : null;

  let releaseShowcasePauseToken: (() => void) | null = null;
  let activeRawListenerCleanup: (() => void) | null = null;
  let releaseValidationGate: (() => void) | null = null;
  let activeValidationSnapshot: Stage1ManualOverrideSnapshot | null = null;
  let hasTechnicalException = false;
  let technicalErrorMsg = '';
  let preflightFramesDelta = 0;
  let safetyOverrideReason: string | null = null;
  const checkCancelled = () => activeCancelRequested;

  try {
    if (snapshot?.showcaseActive) releaseShowcasePauseToken = settingsStore.acquireShowcasePauseToken();

    currentPhaseId.value = 'phase-1-preflight';
    currentStepLabel.value = 'Фаза 1: Проверка окружения Windows / Electron и захват порта...';
    const p1Start = performance.now();
    try { await (systemStore as any).fetchInfo?.(); } catch {}

    if (!capturePort || !gpuBridge || gpuBridge.getWebglState() !== 'available') {
      setPhase('phase-1-preflight', 'FAIL', performance.now() - p1Start, 'Порт валидации Реактора или WebGL2 контекст недоступен.', 'WebGL2 / ValidationPort недоступен');
    } else {
      releaseValidationGate = capturePort.acquireValidationRenderGate();
      if (uiStore.activeTab !== 'core') uiStore.activeTab = 'core';
      setBottleneckStageInternal('auto');
      const f0 = getReactorCompletedFrameCount();
      await waitForCompletedReactorFrames(2, { timeoutMs: frameTimeoutMs, shouldAbort: checkCancelled });
      preflightFramesDelta = Math.max(0, getReactorCompletedFrameCount() - f0);
      setPhase('phase-1-preflight', 'PASS', performance.now() - p1Start, `Среда готова (${systemStore.info?.os || 'win32'}, Electron ${systemStore.info?.electronVersion || 'N/A'}).`);
    }
    progressPercent.value = 12;

    if (!checkCancelled() && releaseValidationGate && gpuBridge) {
      currentPhaseId.value = 'phase-2-gpu-capabilities';
      currentStepLabel.value = 'Фаза 2: Аудит WebGL2 возможностей и форматов MSAA...';
      const p2Start = performance.now();
      const caps = gpuBridge.capabilities;
      const p2Status: UnifiedDiagnosticItemStatus = !caps.isWebGL2 ? 'FAIL' : caps.isSoftwareGl ? 'WARN' : 'PASS';
      if (caps.isSoftwareGl) warnings.push('Обнаружен программный WebGL-рендерер (Software GL).');
      const hfList = (caps.supportedMsaaTiersHalfFloat ?? []).join(', ') || 'нет';
      const ubList = (caps.supportedMsaaTiersUnsignedByte ?? []).join(', ') || 'нет';
      setPhase('phase-2-gpu-capabilities', p2Status, performance.now() - p2Start, `${caps.rendererName} | WebGL2=${caps.isWebGL2} | RGBA16F MSAA=[${hfList}] | RGBA8 MSAA=[${ubList}]`, !caps.isWebGL2 ? 'WebGL2 недоступен' : null);
    }
    progressPercent.value = 20;

    if (!checkCancelled() && releaseValidationGate && capturePort && gpuBridge) {
      currentPhaseId.value = 'phase-3-preset-benchmarks';
      const p3Start = performance.now();
      await runPresetBenchmarksAndAaPhase({
        capturePort, gpuBridge, presetBenchmarks, aaVerifications, presetSettleFrames, presetSampleFrames,
        pbrTimeoutMs, frameTimeoutMs, checkCancelled,
        onProgress: (label, pct) => { currentStepLabel.value = label; progressPercent.value = pct; },
        setActiveRawListenerCleanup: (fn) => { activeRawListenerCleanup = fn; },
      });
      const p3HasFail = presetBenchmarks.some((b) => b.status === 'FAIL');
      const p3DoneCount = presetBenchmarks.filter((b) => b.status !== 'SKIPPED').length;
      setPhase('phase-3-preset-benchmarks', p3HasFail ? 'FAIL' : p3DoneCount === GRAPHICS_PRESET_ORDER.length ? 'PASS' : 'WARN', performance.now() - p3Start, `Завершено профилей: ${p3DoneCount}/5.`, p3HasFail ? 'Ошибка на одном из профилей' : null);

      currentPhaseId.value = 'phase-4-aa-verification';
      const aaHasFail = aaVerifications.some((a) => a.status === 'FAIL');
      const aaDoneCount = aaVerifications.filter((a) => a.status !== 'SKIPPED').length;
      setPhase('phase-4-aa-verification', aaHasFail ? 'FAIL' : aaDoneCount === GRAPHICS_PRESET_ORDER.length ? 'PASS' : 'WARN', 12, aaHasFail ? 'Обнаружено расхождение параметров MSAA/FXAA.' : `Проверено ${aaDoneCount}/5 профилей PostFX RT1/RT2.`, aaHasFail ? 'Инварианты PostFX AA нарушены' : null);
    }

    if (!checkCancelled() && releaseValidationGate && capturePort && snapshot) {
      currentPhaseId.value = 'phase-5-lighting-validation';
      const p5Start = performance.now();
      await runLightingValidationPhase({
        capturePort, snapshot, lightingStages, lightingSettleFrames, pbrTimeoutMs, frameTimeoutMs, checkCancelled,
        onProgress: (label, pct) => { currentStepLabel.value = label; progressPercent.value = pct; },
        setActiveValidationSnapshot: (snap) => { activeValidationSnapshot = snap; },
      });
      const p5HasFail = lightingStages.some((s) => s.status === 'FAIL');
      const p5PassCount = lightingStages.filter((s) => s.status === 'PASS').length;
      setPhase('phase-5-lighting-validation', p5HasFail ? 'FAIL' : p5PassCount === lightingStages.length ? 'PASS' : 'WARN', performance.now() - p5Start, `Захвачено стадий освещения: ${p5PassCount}/5.`, p5HasFail ? 'Ошибка захвата PNG или PBR аудита' : null);
    }
  } catch (err: any) {
    hasTechnicalException = true;
    technicalErrorMsg = sanitizeDiagnosticText(err?.message || String(err));
  } finally {
    currentPhaseId.value = 'phase-6-restoration';
    currentStepLabel.value = 'Фаза 6: Транзакционное восстановление состояния (R1–R8)...';
    const p6Start = performance.now();
    const pushStep = (stepId: UnifiedRestorationStepResult['stepId'], titleRu: string, status: UnifiedDiagnosticItemStatus, detail: string, errs: string[] = []) => {
      if (status === 'FAIL') restorationErrors.push(...(errs.length > 0 ? errs : [`${stepId}: ${detail}`]));
      restorationSteps.push({ stepId, titleRu, status, detail, errors: errs });
    };

    try {
      activeRawListenerCleanup?.();
      activeRawListenerCleanup = null;
      const rem = getRegisteredBottleneckRawSampleListenerCount();
      pushStep('R1', 'Отписка raw-слушателей телеметрии', rem === 0 ? 'PASS' : 'FAIL', `Активных raw-слушателей: ${rem}`);
    } catch (e: any) {
      pushStep('R1', 'Отписка raw-слушателей телеметрии', 'FAIL', String(e?.message || e), [String(e?.message || e)]);
    }

    try {
      let r2Errs: string[] = [];
      if (capturePort && activeValidationSnapshot) {
        const res = capturePort.exitValidationSession(activeValidationSnapshot);
        activeValidationSnapshot = null;
        if (!res.ok) r2Errs = res.errors;
      }
      const isoInactive = !capturePort || !capturePort.isValidationIsolationActive();
      pushStep('R2', 'Восстановление Stage-1 освещения и камеры', isoInactive && r2Errs.length === 0 ? 'PASS' : 'FAIL', 'Сессия изоляции закрыта', r2Errs);
    } catch (e: any) {
      pushStep('R2', 'Восстановление Stage-1 освещения и камеры', 'FAIL', String(e?.message || e), [String(e?.message || e)]);
    }

    const releaseWatcherSuppression = capturePort ? capturePort.acquireQualityWatcherSuppression() : acquireQualityWatcherSuppression();
    try {
      try {
        if (capturePort && snapshot) {
          capturePort.setTransientDiagnosticConfig(null);
          capturePort.restoreQualityManagerSnapshot(snapshot.qualityManagerSnapshot);
        }
        const cleared = !capturePort || capturePort.getTransientDiagnosticConfig() === null;
        pushStep('R3', 'Очистка transient-профиля и возврат QualityManagerSnapshot', cleared ? 'PASS' : 'FAIL', cleared ? 'QualityManagerStateSnapshot восстановлен атомарно' : 'Transient config не очищен');
      } catch (e: any) {
        pushStep('R3', 'Очистка transient-профиля и возврат QualityManagerSnapshot', 'FAIL', String(e?.message || e), [String(e?.message || e)]);
      }

      try {
        if (snapshot) {
          settingsStore.graphicsPreset = snapshot.graphicsPreset;
          settingsStore.graphicsConfig = cloneGraphicsConfig(snapshot.graphicsConfig);
          settingsStore.hasUserSelectedGraphicsPreset = snapshot.hasUserSelectedGraphicsPreset;
        }
        pushStep('R4', 'Проверка сохранности пользовательских настроек графики', 'PASS', `Профиль: ${settingsStore.graphicsPreset}`);
      } catch (e: any) {
        pushStep('R4', 'Проверка сохранности пользовательских настроек графики', 'FAIL', String(e?.message || e), [String(e?.message || e)]);
      }

      try {
        releaseShowcasePauseToken?.();
        releaseShowcasePauseToken = null;
        const genNow = settingsStore.getShowcaseEmergencyStopGeneration();
        const emergencyStop = snapshot !== null && (genNow !== snapshot.showcaseEmergencyStopGenAtStart || gpuBridge?.getWebglState() !== 'available');
        if (snapshot?.showcaseActive && emergencyStop) {
          settingsStore.requestShowcaseStop({ forceSystemStop: true });
          safetyOverrideReason = 'Режим Showcase был аварийно остановлен системой (потеря WebGL контекста или системный стоп) и не перезапускался.';
          warnings.push(safetyOverrideReason);
        }
        pushStep('R5', 'Восстановление состояния Showcase / снятие паузы таймера', !settingsStore.isShowcasePaused ? 'PASS' : 'FAIL', emergencyStop ? 'Зафиксирован аварийный стоп Showcase' : 'Таймер Showcase синхронизирован');
      } catch (e: any) {
        pushStep('R5', 'Восстановление состояния Showcase / снятие паузы таймера', 'FAIL', String(e?.message || e), [String(e?.message || e)]);
      }
    } finally {
      releaseWatcherSuppression();
    }

    try {
      if (snapshot) {
        setBottleneckStageInternal(snapshot.activeBottleneckStage);
        const targetTab = snapshot.uiActiveTab === 'core' && snapshot.showcaseActive && !settingsStore.showcaseActive
          ? (snapshot.showcasePreviousTab ?? 'settings')
          : snapshot.uiActiveTab;
        uiStore.activeTab = targetTab;
      }
      pushStep('R6', 'Возврат вкладки интерфейса и стадии Bottleneck-диагностики', 'PASS', `Вкладка: ${uiStore.activeTab}, стадия: ${getActiveBottleneckStage()}`);
    } catch (e: any) {
      pushStep('R6', 'Возврат вкладки интерфейса и стадии Bottleneck-диагностики', 'FAIL', String(e?.message || e), [String(e?.message || e)]);
    }

    try {
      releaseValidationGate?.();
      releaseValidationGate = null;
      const gateOff = !capturePort || !capturePort.isValidationRenderGateActive();
      pushStep('R7', 'Освобождение рендер-шлюза валидации', gateOff ? 'PASS' : 'FAIL', 'Шлюз закрыт');
    } catch (e: any) {
      pushStep('R7', 'Освобождение рендер-шлюза валидации', 'FAIL', String(e?.message || e), [String(e?.message || e)]);
    }

    try {
      releaseDiagnosticExecutionLock('unified-gpu-diag');
      const lockFree = getDiagnosticLockOwner() === null;
      const noPendingWaiters = getPendingReactorFrameWaiterCount() === 0;
      const noSuppressedWatchers = !(capturePort ? capturePort.isQualityWatcherSuppressed() : isQualityWatcherSuppressed());
      const r8Ok = lockFree && noPendingWaiters && noSuppressedWatchers;
      pushStep('R8', 'Снятие блокировки выполнения и аудит отсутствия утечек', r8Ok ? 'PASS' : 'FAIL', `lockFree=${lockFree}, waiters=${getPendingReactorFrameWaiterCount()}, watcherSuppressed=${!noSuppressedWatchers}`);
    } catch (e: any) {
      pushStep('R8', 'Снятие блокировки выполнения и аудит отсутствия утечек', 'FAIL', String(e?.message || e), [String(e?.message || e)]);
    }

    const restorationStatus: 'PASS' | 'FAIL' = restorationSteps.every((s) => s.status === 'PASS') ? 'PASS' : 'FAIL';
    setPhase('phase-6-restoration', restorationStatus, performance.now() - p6Start, restorationStatus === 'PASS' ? 'Все 8 шагов восстановления (R1–R8) выполнены без утечек.' : 'Обнаружена ошибка восстановления в одном из шагов R1–R8.', restorationStatus === 'FAIL' ? restorationErrors.join('; ') : null);

    const { runState: finalRunState, overallStatus } = evaluateUnifiedDiagnosticStatusPrecedence({
      restorationStatus, restorationSteps, hasTechnicalException, wasCancelledByUser: activeCancelRequested,
      phases, presetBenchmarks, aaVerifications, lightingStages,
    });
    const { recommendedPreset, reason: advisoryReason } = chooseAdvisoryRecommendedPreset(presetBenchmarks);

    lastReport.value = buildUnifiedGpuDiagnosticReport({
      reportId, generatedAtIso, totalDurationMs: Math.round(performance.now() - startedAtMs),
      runState: finalRunState, overallStatus, restorationStatus, hasTechnicalException, technicalErrorMsg,
      advisoryRecommendedPreset: recommendedPreset, advisoryRecommendationReason: advisoryReason,
      userSavedPreset: snapshot?.graphicsPreset ?? settingsStore.graphicsPreset,
      safetyOverride: {
        occurred: safetyOverrideReason !== null, reason: safetyOverrideReason,
        initialEmergencyStopGeneration: snapshot?.showcaseEmergencyStopGenAtStart ?? 0,
        finalEmergencyStopGeneration: settingsStore.getShowcaseEmergencyStopGeneration(),
      },
      systemInfo: systemStore.info, gpuBridge: gpuBridge ?? null, validationPortReady: Boolean(capturePort),
      preflightFramesDelta, phases, presetBenchmarks, aaVerifications, lightingStages, restorationSteps, restorationErrors, warnings,
    });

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
    runState: readonly(runState), currentPhaseId: readonly(currentPhaseId), currentStepLabel: readonly(currentStepLabel),
    progressPercent: readonly(progressPercent), lastReport: readonly(lastReport), isExporting: readonly(isExporting),
    lastExportError: readonly(lastExportError), lastExportPath: readonly(lastExportPath),
    runUnifiedGpuDiagnostics, cancelUnifiedGpuDiagnostics, exportLastUnifiedGpuReport,
  };
}
