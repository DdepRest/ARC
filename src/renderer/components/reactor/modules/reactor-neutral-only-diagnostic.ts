import * as THREE from 'three';
import type { ReactorLighting } from './reactor-lighting';
import type { ReactorPostFX } from './reactor-postfx';

export interface NeutralOnlyLightingHelper {
  apply: () => void;
  restore: () => void;
}

const ENERGY_OVERLAY_NAMES = new Set<string>([
  'arc-core-volumetric-rays',
  'arc-plasma-white-core',
  'arc-plasma-outer-envelope',
  'arc-plasma-containment-field',
  'arc-inner-wire-triangle',
]);

function isRedEnergyOverlay(obj: THREE.Object3D): boolean {
  if (obj instanceof THREE.Points) return true;
  if (ENERGY_OVERLAY_NAMES.has(obj.name)) return true;
  if (obj instanceof THREE.Mesh || obj instanceof THREE.Line) {
    const mat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
    if (mat && mat.blending === THREE.AdditiveBlending) return true;
  }
  return false;
}

/**
 * ARC-063 Test B (Neutral-Only Lighting Render) DEV diagnostic helper.
 * Preserves production neutral lights, production PMREM, production PBR materials,
 * and dark background while muting red/energy lights, emissive materials, additive
 * energy overlays, and Bloom — restoring every mutated value on disable/dispose.
 */
export function createNeutralOnlyLightingHelper(
  scene: THREE.Scene,
  lighting: ReactorLighting,
  postfx: ReactorPostFX
): NeutralOnlyLightingHelper {
  const productionNeutralLights = new Set<THREE.Light>([
    lighting.hemiLight,
    lighting.keyLight,
    lighting.fillLight,
    lighting.topSpot,
    lighting.neutralRimLight,
  ]);

  const savedLightIntensities = new Map<THREE.Light, number>();
  const savedEmissives = new Map<THREE.MeshStandardMaterial, number>();
  const savedHiddenObjects = new Map<THREE.Object3D, boolean>();
  let savedBloomState: { enabled: boolean; strength: number } | null = null;

  const apply = () => {
    if (!savedBloomState) {
      savedBloomState = {
        enabled: postfx.bloomPass.enabled,
        strength: postfx.bloomPass.strength,
      };
    }

    scene.traverse((obj) => {
      if (obj instanceof THREE.Light && !productionNeutralLights.has(obj)) {
        if (!savedLightIntensities.has(obj)) {
          savedLightIntensities.set(obj, obj.intensity);
        }
        obj.intensity = 0;
      }
      if (isRedEnergyOverlay(obj)) {
        if (!savedHiddenObjects.has(obj)) {
          savedHiddenObjects.set(obj, obj.visible);
        }
        obj.visible = false;
        return;
      }
      if (obj instanceof THREE.Mesh) {
        const mat = obj.material;
        if (mat instanceof THREE.MeshStandardMaterial && mat.emissiveIntensity > 0) {
          if (!savedEmissives.has(mat)) {
            savedEmissives.set(mat, mat.emissiveIntensity);
          }
          mat.emissiveIntensity = 0;
        }
      }
    });
  };

  const restore = () => {
    savedLightIntensities.forEach((intensity, light) => {
      light.intensity = intensity;
    });
    savedLightIntensities.clear();

    savedEmissives.forEach((val, mat) => {
      mat.emissiveIntensity = val;
    });
    savedEmissives.clear();

    savedHiddenObjects.forEach((wasVisible, obj) => {
      obj.visible = wasVisible;
    });
    savedHiddenObjects.clear();

    if (savedBloomState) {
      postfx.bloomPass.enabled = savedBloomState.enabled;
      postfx.bloomPass.strength = savedBloomState.strength;
      savedBloomState = null;
    }
  };

  return { apply, restore };
}
