import type { TabName } from '../../../../shared/types/ui';
import type { QualityManagerStateSnapshot } from '../../../components/reactor/modules/reactor-quality-manager';
import type { DiagnosticStageMode } from '../composables/useRenderBottleneckDiag';
import type { GraphicsConfig, GraphicsPreset } from './graphics-presets';

export * from '../../../../shared/diagnostics/unified-gpu-report-types';

export interface UserDiagnosticStateSnapshot {
  graphicsPreset: GraphicsPreset;
  graphicsConfig: GraphicsConfig;
  hasUserSelectedGraphicsPreset: boolean;
  showcaseActive: boolean;
  showcaseRemainingSec: number;
  showcasePreviousTab: TabName | null;
  showcaseEmergencyStopGenAtStart: number;
  uiActiveTab: TabName;
  activeBottleneckStage: DiagnosticStageMode;
  qualityManagerSnapshot: QualityManagerStateSnapshot;
}

export interface UnifiedDiagnosticProgressState {
  currentPhaseId: import('../../../../shared/diagnostics/unified-gpu-report-types').UnifiedDiagnosticPhaseId | null;
  currentStepLabel: string;
  progressPercent: number;
  elapsedMs: number;
}
