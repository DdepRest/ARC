import * as THREE from 'three';
import type { GraphicsConfig } from '../../../features/settings/logic/graphics-presets';
import type { ReactorMaterials } from './reactor-materials';
import type { ReactorLighting } from './reactor-lighting';
import type { ReactorPostFX } from './reactor-postfx';
import type { ZoneFocusMultipliers } from './reactor-signatures';
import { exponentialSmooth } from '../reactorMetrics';
import { mapBloomRadius } from './reactor-postfx-shaders';
import {
  updateCoreVolumetricRays,
  type VolumetricRaysUpdateParams,
} from './reactor-volumetric-rays';
import type { CorePlasmaDynamicEnergyInput } from './reactor-core-plasma';

export interface RawAudioTargets {
  bassTarget: number;
  midTarget: number;
  trebleTarget: number;
  currentAudioTarget: number;
}

export interface AudioEnvelopeState {
  smoothTotal: number;
  smoothBass: number;
  smoothMid: number;
  smoothTreble: number;
  coreEnergyReservoir: number;
}

export interface EnergyIlluminationSceneRefs {
  coreSpillLight: THREE.PointLight | null;
  vertexLights: THREE.PointLight[];
  outerClampLights: THREE.PointLight[];
  volumetricRaysMesh: THREE.Mesh | null;
}

export interface EnergyIlluminationFrameInput {
  elapsedTime: number;
  state: string;
  envelope: AudioEnvelopeState;
  absorbedEnergy: number;
  effectiveConfig?: GraphicsConfig;
  isGlowActive: boolean;
  masterGlow: number;
  stageCenter: number;
  stageTrench: number;
  stageRings: number;
  stageOuter: number;
  coreIntensity: number;
  bloomStrengthVisual: number;
  glowIntensity: number;
  coreJitter: number;
  zoneFocus: ZoneFocusMultipliers;
  manualPulseValue: number;
  ramPulseMult: number;
  reducedMotion: boolean;
  enablePerimeterLightOverride?: boolean;
}

export interface ReactorEnergyIlluminationController {
  stepAudioEnvelope: (
    delta: number,
    rawTargets: RawAudioTargets | null | undefined,
    isAudioReactive?: boolean
  ) => AudioEnvelopeState;
  updateEnergy: (delta: number, input: EnergyIlluminationFrameInput) => void;
  getEnvelopeState: () => AudioEnvelopeState;
}

const NOISE_FLOOR = 0.025;
const AUDIO_ATTACK_RATE = 16.6;
const AUDIO_RELEASE_RATE = 4.0;
const RESERVOIR_CHARGE_RATE = 9.5;
const RESERVOIR_DECAY_RATE = 2.4;

function gateNoiseFloor(rawVal: unknown): number {
  const v = typeof rawVal === 'number' && Number.isFinite(rawVal) ? rawVal : 0.0;
  return v <= NOISE_FLOOR ? 0.0 : Math.min(1.0, (v - NOISE_FLOOR) / (1.0 - NOISE_FLOOR));
}

function smoothBand(prev: number, target: number, dt: number): number {
  const rate = target > prev ? AUDIO_ATTACK_RATE : AUDIO_RELEASE_RATE;
  return exponentialSmooth(prev, target, rate, dt) || 0.0;
}

function pickBandDriver(idx: number, smoothBass: number, smoothMid: number, smoothTreble: number): number {
  const slot = idx % 3;
  return slot === 0 ? smoothBass : slot === 1 ? smoothMid : smoothTreble;
}

function updatePointLight(
  light: THREE.Light | null | undefined,
  enabled: boolean,
  color: THREE.Color,
  targetIntensity: number,
  lerpAlpha: number
): void {
  if (!light) return;
  if (light.visible !== enabled) light.visible = enabled;
  if (!enabled) {
    light.intensity = 0.0;
    return;
  }
  light.color.copy(color);
  light.intensity += (targetIntensity - light.intensity) * lerpAlpha;
}

export function createReactorEnergyIlluminationController(params: {
  materials: ReactorMaterials;
  lighting: ReactorLighting;
  postfx: ReactorPostFX;
  sceneRefs?: EnergyIlluminationSceneRefs;
  coreSpillLight?: THREE.PointLight | null;
  volumetricRaysMesh?: THREE.Mesh | null;
  vertexLights?: THREE.PointLight[];
  outerClampLights?: THREE.PointLight[];
}): ReactorEnergyIlluminationController {
  const { materials, lighting, postfx } = params;
  const sceneRefs: EnergyIlluminationSceneRefs = params.sceneRefs ?? {
    coreSpillLight: params.coreSpillLight ?? null,
    volumetricRaysMesh: params.volumetricRaysMesh ?? null,
    vertexLights: params.vertexLights ?? [],
    outerClampLights: params.outerClampLights ?? [],
  };

  const envelopeState: AudioEnvelopeState = {
    smoothTotal: 0.0,
    smoothBass: 0.0,
    smoothMid: 0.0,
    smoothTreble: 0.0,
    coreEnergyReservoir: 0.0,
  };

  const warmSpillTint = new THREE.Color(0xff6020);
  const spillColorWork = new THREE.Color();

  const reusablePlasmaEnergyInput: CorePlasmaDynamicEnergyInput = {
    time: 0.0,
    audioLevel: 0.0,
    emissiveGain: 0.0,
    hotGain: 0.0,
    envelopeGain: 0.0,
    vortexGain: 0.0,
  };

  const reusableVolumetricRaysParams: VolumetricRaysUpdateParams = {
    enabled: false,
    color: materials.currentColor,
    intensity: 0.0,
    time: 0.0,
    midLevel: 0.0,
  };

  const stepAudioEnvelope = (
    delta: number,
    rawTargets: RawAudioTargets | null | undefined,
    isAudioReactive = true
  ): AudioEnvelopeState => {
    const dt = Math.min(0.1, Math.max(0.0, delta));
    const bRaw = isAudioReactive ? gateNoiseFloor(rawTargets?.bassTarget) : 0.0;
    const mRaw = isAudioReactive ? gateNoiseFloor(rawTargets?.midTarget) : 0.0;
    const tRaw = isAudioReactive ? gateNoiseFloor(rawTargets?.trebleTarget) : 0.0;
    const totRaw = isAudioReactive ? gateNoiseFloor(rawTargets?.currentAudioTarget) : 0.0;

    envelopeState.smoothBass = smoothBand(envelopeState.smoothBass, bRaw, dt);
    envelopeState.smoothMid = smoothBand(envelopeState.smoothMid, mRaw, dt);
    envelopeState.smoothTreble = smoothBand(envelopeState.smoothTreble, tRaw, dt);
    envelopeState.smoothTotal = smoothBand(envelopeState.smoothTotal, totRaw, dt);
    return envelopeState;
  };

  const updateEnergy = (delta: number, input: EnergyIlluminationFrameInput): void => {
    const dt = Math.min(0.1, Math.max(0.0, delta));
    const {
      elapsedTime,
      state,
      envelope,
      absorbedEnergy,
      effectiveConfig: gfx,
      isGlowActive,
      masterGlow,
      stageCenter,
      stageTrench,
      stageRings,
      stageOuter,
      coreIntensity,
      bloomStrengthVisual,
      glowIntensity,
      coreJitter,
      zoneFocus,
      manualPulseValue,
      ramPulseMult,
      reducedMotion,
      enablePerimeterLightOverride,
    } = input;

    const { smoothTotal, smoothBass, smoothMid, smoothTreble } = envelope;
    const activeColor = materials.currentColor;

    // 1. Core Energy Reservoir (voice envelope + absorbed magnetic particles)
    const absorbedClamped = Math.max(0, Math.min(1, absorbedEnergy));
    const reservoirTarget = isGlowActive
      ? Math.min(1.0, smoothTotal * 0.55 + smoothBass * 0.25 + absorbedClamped * 0.45 + manualPulseValue * 0.35)
      : 0.0;
    const prevRes = envelope.coreEnergyReservoir || 0.0;
    const resRate = reservoirTarget > prevRes ? RESERVOIR_CHARGE_RATE : RESERVOIR_DECAY_RATE;
    const reservoir = exponentialSmooth(prevRes, reservoirTarget, resRate, dt) || 0.0;
    envelope.coreEnergyReservoir = reservoir;

    // 2. Central Plasma Dynamic Shader Uniforms (Level A > Level B hierarchy)
    const isCinePlasma =
      gfx?.glslPlasmaShader !== false && (gfx?.dynamicPointLights === 'full' || gfx?.pmremQuality === 'high');
    if (typeof materials.updateCorePlasmaEnergy === 'function') {
      reusablePlasmaEnergyInput.time = elapsedTime;
      reusablePlasmaEnergyInput.audioLevel = smoothTotal;
      reusablePlasmaEnergyInput.emissiveGain = isGlowActive
        ? Math.min(2.25, ((isCinePlasma ? 1.82 : 1.56) + reservoir * 0.34 + smoothBass * 0.22 + coreIntensity * 0.14) * stageCenter)
        : 0.0;
      reusablePlasmaEnergyInput.hotGain = isGlowActive
        ? Math.min(1.75, ((isCinePlasma ? 1.32 : 1.22) + smoothBass * 0.26 + reservoir * 0.20 + manualPulseValue * 0.15) * stageCenter)
        : 0.0;
      reusablePlasmaEnergyInput.envelopeGain = isGlowActive
        ? Math.min(1.62, ((isCinePlasma ? 1.24 : 1.08) + reservoir * 0.24 + smoothTotal * 0.22) * stageCenter)
        : 0.0;
      reusablePlasmaEnergyInput.vortexGain = isGlowActive
        ? Math.min(1.52, ((isCinePlasma ? 1.12 : 0.98) + smoothTreble * 0.28 + smoothMid * 0.18 + reservoir * 0.16) * stageTrench)
        : 0.0;
      materials.updateCorePlasmaEnergy(reusablePlasmaEnergyInput);
    }

    // 3. Coordinated Dynamic Reactor Illumination across Eco / Balanced / Cinematic
    const lightTier = gfx?.dynamicPointLights ?? 'standard';
    const isEco = lightTier === 'eco';
    const isFull = lightTier === 'full';
    const lerpAlpha = Math.min(1.0, dt * 12.0 || 0.22);

    const maxCore = isEco ? 1.05 : isFull ? 2.15 : 1.85;
    const baseCore = isEco ? 0.68 : isFull ? 1.35 : 1.15;
    const targetCore = Math.min(
      maxCore,
      (baseCore + reservoir * 0.38 + smoothBass * 0.32 + smoothTotal * 0.22 + coreIntensity * 0.18) * stageCenter
    );
    updatePointLight(lighting.coreLight, isGlowActive, activeColor, targetCore, lerpAlpha);

    const spillEnabled = isGlowActive && !isEco && gfx?.glslPlasmaShader !== false;
    spillColorWork.copy(activeColor).lerp(warmSpillTint, 0.22);
    const isCineSpill = isFull || gfx?.pmremQuality === 'high';
    const targetSpill = Math.min(
      isCineSpill ? 2.85 : 2.20,
      ((isCineSpill ? 1.75 : 1.35) + coreIntensity * 0.35 + reservoir * 0.44 + smoothBass * 0.32 + smoothTotal * 0.24) * stageCenter
    );
    updatePointLight(sceneRefs.coreSpillLight, spillEnabled, spillColorWork, targetSpill, lerpAlpha);

    const targetChamber = Math.min(
      isFull ? 1.95 : 1.65,
      ((isFull ? 1.15 : 0.95) + reservoir * 0.32 + smoothMid * 0.28 + smoothBass * 0.20) * stageTrench
    );
    updatePointLight(lighting.innerChamberLight, isGlowActive && !isEco, activeColor, targetChamber, lerpAlpha);

    const targetRim = Math.min(
      isFull ? 1.05 : 0.92,
      ((isFull ? 0.58 : 0.52) + smoothBass * 0.30 + reservoir * 0.14) * stageRings
    );
    updatePointLight(lighting.rimLight, isGlowActive && !isEco, activeColor, targetRim, lerpAlpha);

    const showStandardLights = enablePerimeterLightOverride !== undefined ? enablePerimeterLightOverride : !isEco;
    const trenchFocus = Math.max(0.45, zoneFocus?.trench ?? 0.72);

    const trenchLights = lighting.trenchLights;
    if (trenchLights) {
      for (let idx = 0; idx < trenchLights.length; idx++) {
        const bandVal = pickBandDriver(idx, smoothBass, smoothMid, smoothTreble) || 0.0;
        const targetTrench = Math.min(
          isFull ? 1.75 : 1.35,
          ((isFull ? 0.92 : 0.68) + bandVal * 0.46 + reservoir * 0.28 + smoothTotal * 0.20) *
            (0.75 + 0.25 * trenchFocus) *
            stageTrench
        );
        updatePointLight(trenchLights[idx], isGlowActive && showStandardLights, activeColor, targetTrench, lerpAlpha);
      }
    }

    const trenchRectLights = lighting.trenchRectLights;
    if (trenchRectLights) {
      for (let idx = 0; idx < trenchRectLights.length; idx++) {
        const bandVal = pickBandDriver(idx, smoothBass, smoothMid, smoothTreble) || 0.0;
        const targetRect = Math.min(2.65, (1.35 + bandVal * 0.75 + reservoir * 0.42 + smoothTotal * 0.28) * stageTrench);
        updatePointLight(trenchRectLights[idx], isGlowActive && isFull, activeColor, targetRect, lerpAlpha);
      }
    }

    const glowFactor = stageOuter * Math.max(0.65, glowIntensity);
    for (let i = 0; i < 3; i++) {
      const targetV = Math.min(
        isFull ? 1.25 : 0.95,
        ((isFull ? 0.58 : 0.42) + smoothMid * 0.34 + reservoir * 0.26 + coreIntensity * 0.16) * glowFactor
      );
      updatePointLight(sceneRefs.vertexLights[i], isGlowActive && showStandardLights, activeColor, targetV, lerpAlpha);

      const targetC = Math.min(
        isFull ? 1.20 : 0.85,
        ((isFull ? 0.56 : 0.38) + smoothTreble * 0.32 + smoothBass * 0.24 + reservoir * 0.22 + coreIntensity * 0.14) * glowFactor
      );
      updatePointLight(sceneRefs.outerClampLights[i], isGlowActive && showStandardLights, activeColor, targetC, lerpAlpha);
    }

    // 4. Localized Aperture Volumetric Rays
    const raysEnabled = Boolean(gfx?.volumetricRays) && isGlowActive;
    reusableVolumetricRaysParams.enabled = raysEnabled;
    reusableVolumetricRaysParams.color = activeColor;
    reusableVolumetricRaysParams.intensity = raysEnabled
      ? (0.58 + coreIntensity * 0.28 + reservoir * 0.32 + smoothBass * 0.20) * stageCenter
      : 0.0;
    reusableVolumetricRaysParams.time = elapsedTime;
    reusableVolumetricRaysParams.midLevel = smoothMid;
    updateCoreVolumetricRays(sceneRefs.volumetricRaysMesh, reusableVolumetricRaysParams);

    // 5. Coordinated Profile-Aware Localized Bloom Threshold, Radius & Strength (ARC-062)
    if (gfx && typeof gfx.bloomThreshold === 'number') {
      const minThreshold = isEco
        ? 0.76
        : isFull
          ? Math.max(0.66, 0.70 - reservoir * 0.04)
          : Math.max(0.70, 0.74 - reservoir * 0.04);
      postfx.bloomPass.threshold = Math.max(minThreshold, Math.min(0.92, gfx.bloomThreshold));
    }

    if (gfx && typeof gfx.bloomRadius === 'number') {
      const maxProfileRadius = isEco ? 0.14 : isFull ? 0.20 : 0.17;
      postfx.bloomPass.radius = Math.min(maxProfileRadius, mapBloomRadius(gfx.bloomRadius));
    }

    const userBloomMult = (gfx ? Math.max(50, Math.min(150, gfx.bloomStrength)) : 100) / 100;
    const baseProfileStrength = isEco ? 0.14 : isFull ? 0.21 : 0.18;
    const maxProfileStrength = isEco ? 0.23 : isFull ? 0.34 : 0.30;
    let targetBloom =
      (baseProfileStrength + bloomStrengthVisual * 0.06 + reservoir * 0.07 + smoothTotal * 0.05 + manualPulseValue * 0.05) *
      (0.96 + (ramPulseMult - 1.0) * 0.08) *
      masterGlow *
      userBloomMult;

    if (state === 'speaking') targetBloom *= 1.0 + 0.12 * smoothMid + 0.08 * smoothBass;
    else if (state === 'listening') targetBloom *= 1.0 + 0.10 * reservoir + 0.08 * smoothTotal;
    if (coreJitter > 0.2 && !reducedMotion) targetBloom *= 0.94 + Math.sin(elapsedTime * 19.0) * 0.06;

    targetBloom = Math.max(0.0, Math.min(maxProfileStrength, targetBloom));
    postfx.bloomPass.strength += (targetBloom - postfx.bloomPass.strength) * lerpAlpha;
  };

  return {
    stepAudioEnvelope,
    updateEnergy,
    getEnvelopeState: () => envelopeState,
  };
}
