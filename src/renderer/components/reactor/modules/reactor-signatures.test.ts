import { describe, it, expect } from 'vitest';
import {
  STATE_SIGNATURES,
  resolveSignatureForState,
  createDefaultSignature,
  lerpSignature,
  computeOverloadPulseInjection,
  computeAlarmZoneModulation,
  computeDeterministicCoreJitterOffset,
  computeCorePatternBoost,
  computeConduitRunnerProgress,
} from './reactor-signatures';

describe('Reactor State Signatures (ARC-066)', () => {
  it('should define separate signature profiles for all core states including distinct alert, error, and success', () => {
    expect(STATE_SIGNATURES.idle).toBeDefined();
    expect(STATE_SIGNATURES.listening).toBeDefined();
    expect(STATE_SIGNATURES.processing).toBeDefined();
    expect(STATE_SIGNATURES.speaking).toBeDefined();
    expect(STATE_SIGNATURES.alert).toBeDefined();
    expect(STATE_SIGNATURES.error).toBeDefined();
    expect(STATE_SIGNATURES.success).toBeDefined();

    // ALERT and ERROR must be separate objects with distinct operational parameters
    expect(STATE_SIGNATURES.error).not.toBe(STATE_SIGNATURES.alert);
    expect(STATE_SIGNATURES.error.runnerSpeed).toBeLessThan(STATE_SIGNATURES.alert.runnerSpeed);
    expect(STATE_SIGNATURES.error.particleEmission).toBeLessThan(STATE_SIGNATURES.alert.particleEmission);
    expect(STATE_SIGNATURES.error.turbineRPM).toBeLessThan(STATE_SIGNATURES.alert.turbineRPM);
    expect(STATE_SIGNATURES.error.pulseRate).toBeLessThan(STATE_SIGNATURES.alert.pulseRate);

    // Listening must flow inward (-1) and pull dust towards center
    expect(STATE_SIGNATURES.listening.runnerDirection).toBe(-1);
    expect(STATE_SIGNATURES.listening.dustDriftVector.pullTowardsCenter).toBe(true);

    // Processing must have max turbine RPM (3.0) and irregular search rhythm
    expect(STATE_SIGNATURES.processing.turbineRPM).toBe(3.0);
    expect(STATE_SIGNATURES.processing.pulsePattern).toBe('irregular');

    // Speaking must have audio reactive pattern and outward flow
    expect(STATE_SIGNATURES.speaking.runnerDirection).toBe(1);
    expect(STATE_SIGNATURES.speaking.pulsePattern).toBe('audio_reactive');
  });

  it('should resolve signature correctly for all states and processing aliases without mapping error to alert', () => {
    expect(resolveSignatureForState('idle')).toBe(STATE_SIGNATURES.idle);
    expect(resolveSignatureForState('listening')).toBe(STATE_SIGNATURES.listening);
    expect(resolveSignatureForState('processing')).toBe(STATE_SIGNATURES.processing);
    expect(resolveSignatureForState('route_generation')).toBe(STATE_SIGNATURES.processing);
    expect(resolveSignatureForState('loading_llm')).toBe(STATE_SIGNATURES.processing);
    expect(resolveSignatureForState('loading_whisper')).toBe(STATE_SIGNATURES.processing);
    expect(resolveSignatureForState('rollback_in_progress')).toBe(STATE_SIGNATURES.processing);
    expect(resolveSignatureForState('speaking')).toBe(STATE_SIGNATURES.speaking);
    expect(resolveSignatureForState('alert')).toBe(STATE_SIGNATURES.alert);
    expect(resolveSignatureForState('error')).toBe(STATE_SIGNATURES.error);
    expect(resolveSignatureForState('error')).not.toBe(STATE_SIGNATURES.alert);
    expect(resolveSignatureForState('success')).toBe(STATE_SIGNATURES.success);
  });

  it('should smoothly interpolate vector using exponential lerp and near-instantaneously for error', () => {
    const current = createDefaultSignature();
    const target = STATE_SIGNATURES.processing;

    expect(current.turbineRPM).toBeCloseTo(0.35, 2);
    lerpSignature(current, target, 0.1, false);
    expect(current.turbineRPM).toBeGreaterThan(0.35);
    expect(current.turbineRPM).toBeLessThan(3.0);

    for (let i = 0; i < 20; i++) {
      lerpSignature(current, target, 0.1, false);
    }
    expect(current.turbineRPM).toBeCloseTo(3.0, 1);

    const errCurrent = createDefaultSignature();
    lerpSignature(errCurrent, STATE_SIGNATURES.error, 0.08, true);
    expect(errCurrent.coreJitter).toBeGreaterThan(0.7);
  });

  it('should enforce hue-invariance across all states (Theme Matrix Test)', () => {
    for (const stateKey in STATE_SIGNATURES) {
      const sig = STATE_SIGNATURES[stateKey as keyof typeof STATE_SIGNATURES];
      expect((sig as any).paletteColorHex).toBeUndefined();
      expect((sig as any).hex).toBeUndefined();
      expect((sig as any).color).toBeUndefined();
      expect((sig as any).hue).toBeUndefined();
    }
  });

  it('should verify pairwise vectors are distinct by >= 2x on >= 2 channels across core states including alert and error', () => {
    const coreStates = ['idle', 'listening', 'processing', 'speaking', 'alert', 'error'] as const;

    for (let i = 0; i < coreStates.length; i++) {
      for (let j = i + 1; j < coreStates.length; j++) {
        const s1 = STATE_SIGNATURES[coreStates[i]];
        const s2 = STATE_SIGNATURES[coreStates[j]];

        const scalarPairs: [number, number][] = [
          [s1.glowIntensity, s2.glowIntensity],
          [s1.runnerSpeed, s2.runnerSpeed],
          [s1.particleEmission, s2.particleEmission],
          [s1.turbineRPM, s2.turbineRPM],
          [s1.pulseRate, s2.pulseRate],
          [s1.bloomBias, s2.bloomBias],
          [s1.coreJitter, s2.coreJitter],
          [s1.apertureOpen, s2.apertureOpen],
          [s1.zoneFocus.core, s2.zoneFocus.core],
          [s1.zoneFocus.lattice, s2.zoneFocus.lattice],
          [s1.zoneFocus.trench, s2.zoneFocus.trench],
          [s1.zoneFocus.rings, s2.zoneFocus.rings],
          [s1.zoneFocus.particles, s2.zoneFocus.particles],
        ];

        const twoXDiffChannels = scalarPairs.filter(([v1, v2]) => {
          const min = Math.min(v1, v2);
          const max = Math.max(v1, v2);
          return min > 0 ? max / min >= 1.99 : max >= 0.5;
        });

        expect(
          twoXDiffChannels.length,
          `Pair (${coreStates[i]}, ${coreStates[j]}) failed >= 2x distinction on >= 2 channels`
        ).toBeGreaterThanOrEqual(2);
      }
    }
  });

  it('should evaluate conduit-runner precedence with ERROR localized near ports and ALERT maintaining full circulation', () => {
    let maxErrorU = 0;
    let minErrorU = 1;
    let maxAlertU = 0;
    let maxProcessingU = 0;

    for (let step = 0; step < 120; step++) {
      const t = step * 0.05;
      const uErr = computeConduitRunnerProgress(
        'error',
        STATE_SIGNATURES.error.pulsePattern,
        STATE_SIGNATURES.error.runnerSpeed,
        t,
        0,
        0.0,
        false
      );
      const uAlert = computeConduitRunnerProgress(
        'alert',
        STATE_SIGNATURES.alert.pulsePattern,
        STATE_SIGNATURES.alert.runnerSpeed,
        t,
        0,
        0.0,
        false
      );
      const uProc = computeConduitRunnerProgress(
        'processing',
        STATE_SIGNATURES.processing.pulsePattern,
        STATE_SIGNATURES.processing.runnerSpeed,
        t,
        0,
        0.0,
        false
      );

      maxErrorU = Math.max(maxErrorU, uErr);
      minErrorU = Math.min(minErrorU, uErr);
      maxAlertU = Math.max(maxAlertU, uAlert);
      maxProcessingU = Math.max(maxProcessingU, uProc);
    }

    // ERROR stays strictly localized near central ports (< 0.25) and never reaches 0.95 outer-ring discharge
    expect(minErrorU).toBeGreaterThanOrEqual(0.04);
    expect(maxErrorU).toBeLessThanOrEqual(0.24);
    expect(maxErrorU).toBeLessThan(0.95);

    // ALERT and PROCESSING traverse full conduit length and cross outer-ring injection threshold (>= 0.95)
    expect(maxAlertU).toBeGreaterThanOrEqual(0.95);
    expect(maxProcessingU).toBeGreaterThanOrEqual(0.95);

    // LISTENING moves inward (u decreases as time advances within a cycle)
    const uListen0 = computeConduitRunnerProgress('listening', 'regular', 0.85, 0.1, 0, 0, false);
    const uListen1 = computeConduitRunnerProgress('listening', 'regular', 0.85, 0.2, 0, 0, false);
    expect(uListen1).toBeLessThan(uListen0);

    // SPEAKING accelerates outward with mid audio
    const uSpeakSilent = computeConduitRunnerProgress('speaking', 'audio_reactive', 1.2, 0.15, 0, 0.0, false);
    const uSpeakActive = computeConduitRunnerProgress('speaking', 'audio_reactive', 1.2, 0.15, 0, 0.6, false);
    expect(uSpeakActive).not.toBeCloseTo(uSpeakSilent, 4);

    // IDLE and SUCCESS use steady outward propagation
    const uIdle0 = computeConduitRunnerProgress('idle', 'regular', 0.25, 0.2, 0, 0, false);
    const uIdle1 = computeConduitRunnerProgress('idle', 'regular', 0.25, 0.6, 0, 0, false);
    const uSuccess0 = computeConduitRunnerProgress('success', 'regular', 1.5, 0.1, 0, 0, false);
    const uSuccess1 = computeConduitRunnerProgress('success', 'regular', 1.5, 0.2, 0, 0, false);
    expect(uIdle1).toBeGreaterThan(uIdle0);
    expect(uSuccess1).toBeGreaterThan(uSuccess0);
  });

  it('regression: ERROR and ALERT immediately use their own trajectories upon transitioning from LISTENING while runnerDirection is negative', () => {
    // Simulate first frame of transition from LISTENING to ERROR (dt = 0.005s, runnerDirection still < 0)
    const midLerpToError = {
      ...STATE_SIGNATURES.listening,
      dustDriftVector: { ...STATE_SIGNATURES.listening.dustDriftVector },
      zoneFocus: { ...STATE_SIGNATURES.listening.zoneFocus },
    };
    lerpSignature(midLerpToError, STATE_SIGNATURES.error, 0.005, true);
    expect(midLerpToError.runnerDirection).toBeLessThan(0);

    for (let step = 0; step < 40; step++) {
      const t = step * 0.04;
      const uErrorFromListening = computeConduitRunnerProgress(
        'error',
        midLerpToError.pulsePattern,
        midLerpToError.runnerSpeed,
        t,
        0,
        0,
        false
      );
      expect(uErrorFromListening).toBeLessThanOrEqual(0.24);
      expect(uErrorFromListening).toBeLessThan(0.95);
    }

    // Simulate first frame of transition from LISTENING to ALERT (dt = 0.005s, runnerDirection still < 0)
    const midLerpToAlert = {
      ...STATE_SIGNATURES.listening,
      dustDriftVector: { ...STATE_SIGNATURES.listening.dustDriftVector },
      zoneFocus: { ...STATE_SIGNATURES.listening.zoneFocus },
    };
    lerpSignature(midLerpToAlert, STATE_SIGNATURES.alert, 0.005, true);
    expect(midLerpToAlert.runnerDirection).toBeLessThan(0);

    const uAlertT0 = computeConduitRunnerProgress(
      'alert',
      midLerpToAlert.pulsePattern,
      midLerpToAlert.runnerSpeed,
      0.05,
      0,
      0,
      true
    );
    const uAlertT1 = computeConduitRunnerProgress(
      'alert',
      midLerpToAlert.pulsePattern,
      midLerpToAlert.runnerSpeed,
      0.15,
      0,
      0,
      true
    );
    // Outward progression (u increases with time), not LISTENING inward flow
    expect(uAlertT1).toBeGreaterThan(uAlertT0);
  });

  it('should provide deterministic alarm modulation and respect prefers-reduced-motion across all 4 modulation helpers', () => {
    const t = 3.456;

    // 1. Overload pulse injection: deterministic & subdued under reduced motion
    const ovAlert1 = computeOverloadPulseInjection('alert', t, false);
    const ovAlert2 = computeOverloadPulseInjection('alert', t, false);
    const ovError = computeOverloadPulseInjection('error', t, false);
    expect(ovAlert1).toBe(ovAlert2);
    expect(ovAlert1).not.toBe(ovError);
    expect(computeOverloadPulseInjection('idle', t, false)).toBe(0);
    expect(computeOverloadPulseInjection('alert', t, true)).toBeLessThanOrEqual(0.16);
    expect(computeOverloadPulseInjection('error', t, true)).toBeLessThanOrEqual(0.11);

    // 2. Alarm zone modulation: deterministic, phase-separated per zone, and subdued under reduced motion
    const zLat1 = computeAlarmZoneModulation('alert', t, 3.2, 'lattice', false);
    const zLat2 = computeAlarmZoneModulation('alert', t, 3.2, 'lattice', false);
    const zRing = computeAlarmZoneModulation('alert', t, 3.2, 'rings', false);
    const zErr = computeAlarmZoneModulation('error', t, 1.4, 'lattice', false);
    expect(zLat1).toBe(zLat2);
    expect(zLat1).not.toBe(zRing);
    expect(zLat1).not.toBe(zErr);
    expect(computeAlarmZoneModulation('idle', t, 0.1, 'lattice', false)).toBe(1.0);

    // 3. Deterministic core jitter: repeatable per axis and zero under reduced motion
    const jx1 = computeDeterministicCoreJitterOffset(t, 0.75, 'x', false);
    const jx2 = computeDeterministicCoreJitterOffset(t, 0.75, 'x', false);
    const jy1 = computeDeterministicCoreJitterOffset(t, 0.75, 'y', false);
    expect(jx1).toBe(jx2);
    expect(jx1).not.toBe(jy1);
    expect(computeDeterministicCoreJitterOffset(t, 0.75, 'x', true)).toBe(0.0);
    expect(computeDeterministicCoreJitterOffset(t, 0.75, 'y', true)).toBe(0.0);

    // 4. Core pattern boost: deterministic for alert, error, processing, speaking, listening, idle, success
    const bErr1 = computeCorePatternBoost('error', 'irregular', 1.4, t, 0, 0, 0, false);
    const bErr2 = computeCorePatternBoost('error', 'irregular', 1.4, t, 0, 0, 0, false);
    const bAlert = computeCorePatternBoost('alert', 'irregular', 3.2, t, 0, 0, 0, false);
    const bProc = computeCorePatternBoost('processing', 'irregular', 1.8, t, 0, 0, 0, false);
    expect(bErr1).toBe(bErr2);
    expect(bErr1).not.toBe(bAlert);
    expect(bErr1).not.toBe(bProc);
    expect(Math.abs(computeCorePatternBoost('error', 'irregular', 1.4, t, 0, 0, 0, true))).toBeLessThanOrEqual(0.19);
    expect(Math.abs(computeCorePatternBoost('alert', 'irregular', 3.2, t, 0, 0, 0, true))).toBeLessThanOrEqual(0.23);
  });
});
