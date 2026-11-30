import {
  renderUnifiedGpuDiagnosticHtmlReport,
  sanitizeDiagnosticText,
  sanitizeReportFilename,
  UNIFIED_GPU_REPORT_TITLE,
  validateUnifiedGpuReportPayload,
} from '../../../../shared/diagnostics/unified-gpu-report-html';
import type {
  ExportDiagnosticsResponse,
  UnifiedAaVerificationResult,
  UnifiedDiagnosticOverallStatus,
  UnifiedDiagnosticPhaseResult,
  UnifiedDiagnosticRunState,
  UnifiedLightingStageResult,
  UnifiedPresetBenchmarkResult,
  UnifiedPresetId,
  UnifiedRestorationStepResult,
  UnifiedSafetyOverrideInfo,
  UnifiedWindowsGpuDiagnosticReport,
  UserDiagnosticStateSnapshot,
} from './unified-gpu-diagnostics.types';
import type { ReactorGpuAuditBridge } from '../../../components/reactor/modules/reactor-diagnostics-types';
import { GRAPHICS_PRESET_META } from './graphics-presets';

export {
  UNIFIED_GPU_REPORT_TITLE,
  renderUnifiedGpuDiagnosticHtmlReport,
  validateUnifiedGpuReportPayload,
  sanitizeReportFilename,
};

export interface StatusPrecedenceEvaluationInput {
  restorationStatus: 'PASS' | 'FAIL';
  restorationSteps: UnifiedRestorationStepResult[];
  hasTechnicalException: boolean;
  wasCancelledByUser: boolean;
  phases: UnifiedDiagnosticPhaseResult[];
  presetBenchmarks: UnifiedPresetBenchmarkResult[];
  aaVerifications: UnifiedAaVerificationResult[];
  lightingStages: UnifiedLightingStageResult[];
}

export interface StatusPrecedenceEvaluationResult {
  runState: UnifiedDiagnosticRunState;
  overallStatus: UnifiedDiagnosticOverallStatus;
}

export function evaluateUnifiedDiagnosticStatusPrecedence(
  input: StatusPrecedenceEvaluationInput
): StatusPrecedenceEvaluationResult {
  const phase6 = input.phases.find((p) => p.id === 'phase-6-restoration');
  const hasRestorationFail =
    input.restorationStatus === 'FAIL' ||
    phase6?.status === 'FAIL' ||
    input.restorationSteps.some((s) => s.status === 'FAIL');

  const runState: UnifiedDiagnosticRunState = input.hasTechnicalException
    ? 'failed'
    : input.wasCancelledByUser
      ? 'cancelled'
      : 'completed';

  if (hasRestorationFail) {
    return { runState: input.hasTechnicalException ? 'failed' : runState, overallStatus: 'FAIL' };
  }
  if (input.hasTechnicalException) {
    return { runState: 'failed', overallStatus: 'FAIL' };
  }

  const phases1To5 = input.phases.filter((p) => p.id !== 'phase-6-restoration');
  const hasValidationFail =
    phases1To5.some((p) => p.status === 'FAIL') ||
    input.presetBenchmarks.some((b) => b.status === 'FAIL') ||
    input.aaVerifications.some((a) => a.status === 'FAIL') ||
    input.lightingStages.some((s) => s.status === 'FAIL');

  if (hasValidationFail) {
    return { runState, overallStatus: 'FAIL' };
  }

  const completedBenchmarks = input.presetBenchmarks.filter((b) => b.status !== 'SKIPPED');
  const completedLightingStages = input.lightingStages.filter((s) => s.status !== 'SKIPPED');

  if (!input.wasCancelledByUser && (completedBenchmarks.length === 0 || completedLightingStages.length === 0)) {
    return { runState: 'completed', overallStatus: 'FAIL' };
  }
  if (input.wasCancelledByUser) {
    return { runState: 'cancelled', overallStatus: 'WARN' };
  }

  const hasWarnOrSkipped =
    input.phases.some((p) => p.status === 'WARN' || p.status === 'SKIPPED') ||
    input.presetBenchmarks.some((b) => b.status === 'WARN' || b.status === 'SKIPPED') ||
    input.aaVerifications.some((a) => a.status === 'WARN' || a.status === 'SKIPPED') ||
    input.lightingStages.some((s) => s.status === 'WARN' || s.status === 'SKIPPED');

  return { runState: 'completed', overallStatus: hasWarnOrSkipped ? 'WARN' : 'PASS' };
}

export function chooseAdvisoryRecommendedPreset(
  benchmarks: UnifiedPresetBenchmarkResult[]
): { recommendedPreset: UnifiedPresetId | null; reason: string } {
  const valid = benchmarks.filter(
    (b) => b.status !== 'FAIL' && b.status !== 'SKIPPED' && b.sampleCount > 0 && b.avgFps !== null && b.minFps !== null
  );
  if (valid.length === 0) {
    return {
      recommendedPreset: null,
      reason: 'Рекомендация недоступна: нет успешно завершённых замеров профилей графики.',
    };
  }

  const byPreset = new Map<UnifiedPresetId, UnifiedPresetBenchmarkResult>();
  for (const item of valid) byPreset.set(item.presetId, item);

  const ultra = byPreset.get('Ultra');
  if (ultra && (ultra.avgFps ?? 0) >= 57 && (ultra.minFps ?? 0) >= 48) {
    return {
      recommendedPreset: 'Ultra',
      reason: `Рекомендуемый профиль: «${GRAPHICS_PRESET_META.Ultra.titleRu}» — ${ultra.avgFps} FPS (${ultra.avgFrameTimeMs} ms) с максимальным качеством (консультативно, настройки не изменены).`,
    };
  }
  const cinematic = byPreset.get('Cinematic');
  if (cinematic && (cinematic.avgFps ?? 0) >= 55 && (cinematic.minFps ?? 0) >= 45) {
    return {
      recommendedPreset: 'Cinematic',
      reason: `Рекомендуемый профиль: «${GRAPHICS_PRESET_META.Cinematic.titleRu}» — ${cinematic.avgFps} FPS (${cinematic.avgFrameTimeMs} ms) с полным кинематографичным конвейером (консультативно).`,
    };
  }
  const highFidelity = byPreset.get('HighFidelity');
  if (highFidelity && (highFidelity.avgFps ?? 0) >= 52 && (highFidelity.minFps ?? 0) >= 42) {
    return {
      recommendedPreset: 'HighFidelity',
      reason: `Рекомендуемый профиль: «${GRAPHICS_PRESET_META.HighFidelity.titleRu}» — ${highFidelity.avgFps} FPS (${highFidelity.avgFrameTimeMs} ms) (консультативно).`,
    };
  }
  const balanced = byPreset.get('Balanced');
  if (balanced && (balanced.avgFps ?? 0) >= 45 && (balanced.minFps ?? 0) >= 36) {
    return {
      recommendedPreset: 'Balanced',
      reason: `Оптимальный повседневный профиль: «${GRAPHICS_PRESET_META.Balanced.titleRu}» (${balanced.avgFps} FPS / ${balanced.avgFrameTimeMs} ms) (консультативно).`,
    };
  }
  const eco = byPreset.get('Eco');
  if (eco) {
    return {
      recommendedPreset: 'Eco',
      reason: `Приоритет плавности для текущей GPU: профиль «${GRAPHICS_PRESET_META.Eco.titleRu}» (${eco.avgFps} FPS / ${eco.avgFrameTimeMs} ms) (консультативно).`,
    };
  }
  const fallback = valid[0];
  return {
    recommendedPreset: fallback.presetId,
    reason: `Консультативный выбор из доступных замеров: «${fallback.labelRu}» (${fallback.avgFps} FPS / ${fallback.avgFrameTimeMs} ms).`,
  };
}

export function buildUnifiedGpuDiagnosticReport(params: {
  reportId: string;
  generatedAtIso: string;
  totalDurationMs: number;
  runState: UnifiedDiagnosticRunState;
  overallStatus: UnifiedDiagnosticOverallStatus;
  restorationStatus: 'PASS' | 'FAIL';
  hasTechnicalException: boolean;
  technicalErrorMsg: string;
  advisoryRecommendedPreset: UnifiedPresetId | null;
  advisoryRecommendationReason: string;
  userSavedPreset: UnifiedPresetId;
  safetyOverride: UnifiedSafetyOverrideInfo;
  systemInfo: Record<string, any> | null | undefined;
  gpuBridge: ReactorGpuAuditBridge | null;
  validationPortReady: boolean;
  preflightFramesDelta: number;
  phases: UnifiedDiagnosticPhaseResult[];
  presetBenchmarks: UnifiedPresetBenchmarkResult[];
  aaVerifications: UnifiedAaVerificationResult[];
  lightingStages: UnifiedLightingStageResult[];
  restorationSteps: UnifiedRestorationStepResult[];
  restorationErrors: string[];
  warnings: string[];
}): UnifiedWindowsGpuDiagnosticReport {
  const {
    reportId, generatedAtIso, totalDurationMs, runState, overallStatus, restorationStatus,
    hasTechnicalException, technicalErrorMsg, advisoryRecommendedPreset, advisoryRecommendationReason,
    userSavedPreset, safetyOverride, systemInfo, gpuBridge, validationPortReady, preflightFramesDelta,
    phases, presetBenchmarks, aaVerifications, lightingStages, restorationSteps, restorationErrors, warnings,
  } = params;
  const sys = systemInfo ?? {};
  const caps = gpuBridge?.capabilities ?? null;
  return {
    schemaVersion: 'arc-068-v1',
    reportId,
    generatedAtIso,
    totalDurationMs,
    runState,
    overallStatus,
    restorationStatus,
    summaryRu: hasTechnicalException && technicalErrorMsg
      ? `Проверка завершилась с технической ошибкой: ${technicalErrorMsg}`
      : `Единая диагностика ARC-068 завершена (${overallStatus} / ${runState}).`,
    advisoryRecommendedPreset,
    advisoryRecommendationReason,
    userSavedPreset,
    userGraphicsModified: false,
    safetyOverride,
    runtimeInfo: {
      appVersion: sanitizeDiagnosticText(sys.appVersion || '1.0.12'),
      buildCommit: 'arc-068',
      buildCommitSource: 'runtime',
      platform: sanitizeDiagnosticText(sys.platform || sys.os || 'win32'),
      osRelease: sanitizeDiagnosticText(sys.osRelease || sys.distro || 'Windows'),
      arch: sanitizeDiagnosticText(sys.arch || 'x64'),
      electronVersion: sanitizeDiagnosticText(sys.electronVersion || 'N/A'),
      chromeVersion: sanitizeDiagnosticText(sys.chromeVersion || 'N/A'),
      nodeVersion: sanitizeDiagnosticText(sys.nodeVersion || 'N/A'),
      webglState: gpuBridge?.getWebglState() ?? 'unavailable',
      gpuAuditBridgeReady: Boolean(gpuBridge),
      validationPortReady,
      renderGateFramesVerified: preflightFramesDelta > 0,
      completedFramesDelta: preflightFramesDelta,
    },
    gpuCapabilities: caps
      ? {
          vendor: sanitizeDiagnosticText(caps.vendor || 'Unknown'),
          rendererName: sanitizeDiagnosticText(caps.rendererName || 'Unknown'),
          isWebGL2: Boolean(caps.isWebGL2),
          isSoftwareGl: Boolean(caps.isSoftwareGl),
          supportsHalfFloatColorBuffer: Boolean(caps.supportsHalfFloatColorBuffer),
          supportsDisjointTimerQuery: Boolean(caps.supportsDisjointTimerQuery),
          supportsShadows: Boolean(caps.supportsShadows),
          maxTextureSize: Number(caps.maxTextureSize ?? 0),
          maxAnisotropy: Number(caps.maxAnisotropy ?? 1),
          maxSamples: Number(caps.maxSamples ?? 0),
          supportedMsaaTiersHalfFloat: [...(caps.supportedMsaaTiersHalfFloat ?? [])],
          supportedMsaaTiersUnsignedByte: [...(caps.supportedMsaaTiersUnsignedByte ?? [])],
        }
      : null,
    phases,
    presetBenchmarks,
    aaVerifications,
    lightingStages,
    restorationSteps,
    restorationErrors,
    warnings,
  };
}

export function buildDefaultUnifiedReportFilename(generatedAtIso?: string): string {
  const stamp = (generatedAtIso || new Date().toISOString())
    .replace(/[:.]/g, '-')
    .replace(/[^A-Za-z0-9_-]/g, '')
    .slice(0, 19);
  return sanitizeReportFilename(`arc-gpu-validation-report-${stamp}.html`, new Date());
}

export async function exportUnifiedGpuDiagnosticsHtmlReport(
  report: UnifiedWindowsGpuDiagnosticReport
): Promise<ExportDiagnosticsResponse> {
  const defaultFilename = buildDefaultUnifiedReportFilename(report.generatedAtIso);
  const api = typeof window !== 'undefined' ? (window as any).api : null;

  if (api && typeof api.exportDiagnostics === 'function') {
    const res = await api.exportDiagnostics({
      format: 'html',
      reportData: report,
      defaultFilename,
    });
    return {
      success: Boolean(res?.success),
      exportedFormat: 'html',
      canceled: Boolean(res?.canceled),
      filePath: typeof res?.filePath === 'string' ? res.filePath : typeof res?.path === 'string' ? res.path : undefined,
      error: typeof res?.error === 'string' ? res.error : undefined,
    };
  }

  if (typeof document !== 'undefined' && typeof Blob !== 'undefined' && typeof URL !== 'undefined') {
    const html = renderUnifiedGpuDiagnosticHtmlReport(report);
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    try {
      const link = document.createElement('a');
      link.href = url;
      link.download = defaultFilename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      return { success: true, exportedFormat: 'html', filePath: defaultFilename };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  return { success: false, error: 'Экспорт недоступен в текущем окружении' };
}
