import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  type AssetFetchMeta,
  fetchArrayBufferWithProgress,
  getKnownModelBytes,
  parseGlbArrayBuffer,
} from '../assetDownloader';
import {
  ARMOR_BODY_SLOTS,
  ARMOR_SET_ORDER,
  type ArmorSetTier,
  type EquippedGearMap,
} from '../progression';
import type { CharacterRig } from './types';

export type ArmorBodySlot = 'helm' | 'armor' | 'arms' | 'boots';

interface CachedSubMesh {
  geometry: THREE.BufferGeometry;
  material: THREE.MeshStandardMaterial;
}

interface CachedCharacterAssetSet {
  hero: CachedSubMesh | null;
  sets: Record<ArmorSetTier, CachedSubMesh | null>;
  auraBody: CachedSubMesh | null;
  wings: {
    left: CachedSubMesh | null;
    right: CachedSubMesh | null;
  };
  swordAura: CachedSubMesh | null;
  bowAura: CachedSubMesh | null;
}

// 26-bone hierarchy mirroring CharacterRig exactly (rigid lengths, unit scale at rest)
const BONE_PELVIS = 0;
const BONE_WAIST = 1;
const BONE_CHEST = 2;
const BONE_NECK = 3;
const BONE_HEAD = 4;
const BONE_L_SHOULDER = 5;
const BONE_L_ELBOW = 6;
const BONE_L_WRIST = 7;
const BONE_R_SHOULDER = 8;
const BONE_R_ELBOW = 9;
const BONE_R_WRIST = 10;
const BONE_L_HIP = 11;
const BONE_L_KNEE = 12;
const BONE_L_ANKLE = 13;
const BONE_R_HIP = 14;
const BONE_R_KNEE = 15;
const BONE_R_ANKLE = 16;
const BONE_L_WING_ROOT = 17;
const BONE_L_WING_MID = 18;
const BONE_L_WING_TIP = 19;
const BONE_R_WING_ROOT = 20;
const BONE_R_WING_MID = 21;
const BONE_R_WING_TIP = 22;
const BONE_CAPE_UPPER = 23;
const BONE_CAPE_MID = 24;
const BONE_CAPE_LOWER = 25;

const WING_MOUNT_X = 0.042;
const WING_MOUNT_Y_CHEST = 0.035; // 1.29 + 0.035 = 1.325m world height (flush on upper-mid back)
const WING_MOUNT_Z = -0.105;
const WING_MID_DX = 0.34;
const WING_MID_DY = 0.16;
const WING_MID_DZ = -0.01;
const WING_TIP_DX = 0.35;
const WING_TIP_DY = 0.06;

const ARMOR_SET_TIER_RANK: Record<ArmorSetTier, number> = {
  lv1: 1,
  lv10: 2,
  lv20: 3,
  lv30: 4,
  lv40: 5,
  lv50: 6,
};

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = THREE.MathUtils.clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Normalizes hero-v2 & T-pose setlv*-v1 full-body GLBs into canonical standing pose:
 *  - Shifts Y by +0.952m so soles sit flush at y = 0 (height ~1.904m)
 *  - For T-pose armor sets, smoothly rotates arm vertices (|x| > 0.215 & y > 1.24, blended
 *    across |x|: 0.19..0.26) downward +/-86.5 deg around shoulder pivots (+/-0.240, 1.460, 0),
 *    rotating BOTH positions and normals, and gently extends forearm/hand reach so wrists and
 *    palms match hero-v2 & aura-v1 grips cleanly without floating weapons.
 */
function prepareFullBodyGeometry(
  geometry: THREE.BufferGeometry,
  rotateTPoseArms: boolean,
): Uint8Array | undefined {
  geometry.translate(0, 0.952, 0);

  if (!rotateTPoseArms) {
    return undefined;
  }

  const posAttr = geometry.getAttribute('position') as THREE.BufferAttribute;
  const normAttr = geometry.getAttribute('normal') as THREE.BufferAttribute | undefined;
  const count = posAttr.count;
  const armMask = new Uint8Array(count);
  const maxAngleRad = (86.5 * Math.PI) / 180;
  const pivotX = 0.240;
  const pivotY = 1.460;

  for (let i = 0; i < count; i++) {
    const x = posAttr.getX(i);
    const y = posAttr.getY(i);
    const absX = Math.abs(x);

    if (absX <= 0.195 || y <= 1.2) continue;

    const blend = smoothstep(0.195, 0.265, absX) * smoothstep(1.2, 1.28, y);
    if (blend <= 0.0005) continue;

    if (absX > 0.215 && y > 1.24) {
      armMask[i] = 1;
    }

    const sign = x >= 0 ? 1 : -1;
    const angle = -sign * blend * maxAngleRad;
    const cosA = Math.cos(angle);
    const sinA = Math.sin(angle);

    const px = sign * pivotX;
    const dxRaw = x - px;
    const reachScale = 1 + 0.19 * smoothstep(0.06, 0.48, Math.abs(dxRaw));
    const dx = dxRaw * reachScale;
    const dy = y - pivotY;
    posAttr.setXY(i, px + dx * cosA - dy * sinA, pivotY + dx * sinA + dy * cosA);

    if (normAttr) {
      const nx = normAttr.getX(i);
      const ny = normAttr.getY(i);
      const nz = normAttr.getZ(i);
      const rnx = nx * cosA - ny * sinA;
      const rny = nx * sinA + ny * cosA;
      const nLen = Math.hypot(rnx, rny, nz) || 1;
      normAttr.setXYZ(i, rnx / nLen, rny / nLen, nz / nLen);
    }
  }

  posAttr.needsUpdate = true;
  if (normAttr) normAttr.needsUpdate = true;
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return armMask;
}

/**
 * Computes clean anatomical skinIndices & skinWeights in canonical rest pose
 * (`y: 0..1.92m`, facing `+Z`). Guarantees:
 *  - Arm vertices only bind to torso chest + matching Left/Right arm chain.
 *  - Leg vertices only bind to pelvis + matching Left/Right leg chain (no cross-leg webs).
 *  - Smooth joint blending across shoulder/elbow/wrist/hip/knee/ankle/waist/neck so
 *    attacking, jumping, flipping, and transforming never tear or stretch.
 */
function bakeCharacterSkinAttributes(
  geometry: THREE.BufferGeometry,
  partHint: string,
  armMask?: Uint8Array,
): void {
  const posAttr = geometry.getAttribute('position') as THREE.BufferAttribute;
  const count = posAttr.count;
  const skinIndices = new Uint16Array(count * 4);
  const skinWeights = new Float32Array(count * 4);

  const isArmMesh = partHint === 'arms';
  const isLegMesh = partHint === 'boots';
  const isHelmMesh = partHint === 'helm';
  const isArmorMesh = partHint === 'armor';
  const isHeroBody = partHint === 'hero';
  const isUnifiedBody = partHint === 'body' || isHeroBody;

  const centerBridgeVert = new Uint8Array(count);
  const centerBridgeRing1 = new Uint8Array(count);
  const centerBridgeRing2 = new Uint8Array(count);
  const indexAttr = geometry.getIndex();
  if (indexAttr && !isArmMesh && !isHelmMesh) {
    const triCount = Math.floor(indexAttr.count / 3);
    for (let t = 0; t < triCount; t++) {
      const i0 = indexAttr.getX(t * 3);
      const i1 = indexAttr.getX(t * 3 + 1);
      const i2 = indexAttr.getX(t * 3 + 2);
      if (armMask && (armMask[i0] || armMask[i1] || armMask[i2])) continue;
      const minX = Math.min(posAttr.getX(i0), posAttr.getX(i1), posAttr.getX(i2));
      const maxX = Math.max(posAttr.getX(i0), posAttr.getX(i1), posAttr.getX(i2));
      const minY = Math.min(posAttr.getY(i0), posAttr.getY(i1), posAttr.getY(i2));
      if (minY < 0.91 && minX <= 0.002 && maxX >= -0.002) {
        centerBridgeVert[i0] = 1;
        centerBridgeVert[i1] = 1;
        centerBridgeVert[i2] = 1;
      }
    }
    for (let t = 0; t < triCount; t++) {
      const i0 = indexAttr.getX(t * 3);
      const i1 = indexAttr.getX(t * 3 + 1);
      const i2 = indexAttr.getX(t * 3 + 2);
      if (centerBridgeVert[i0] || centerBridgeVert[i1] || centerBridgeVert[i2]) {
        centerBridgeRing1[i0] = 1;
        centerBridgeRing1[i1] = 1;
        centerBridgeRing1[i2] = 1;
      }
    }
    for (let t = 0; t < triCount; t++) {
      const i0 = indexAttr.getX(t * 3);
      const i1 = indexAttr.getX(t * 3 + 1);
      const i2 = indexAttr.getX(t * 3 + 2);
      if (centerBridgeRing1[i0] || centerBridgeRing1[i1] || centerBridgeRing1[i2]) {
        centerBridgeRing2[i0] = 1;
        centerBridgeRing2[i1] = 1;
        centerBridgeRing2[i2] = 1;
      }
    }
  }

  const bones = [0, 0, 0, 0];
  const weights = [0, 0, 0, 0];

  const pushWeight = (slotCount: { n: number }, boneIdx: number, w: number) => {
    if (w <= 0.0005 || slotCount.n >= 4) return;
    bones[slotCount.n] = boneIdx;
    weights[slotCount.n] = w;
    slotCount.n += 1;
  };

  for (let i = 0; i < count; i++) {
    const x = posAttr.getX(i);
    const y = posAttr.getY(i);
    const z = posAttr.getZ(i);
    const absX = Math.abs(x);

    bones.fill(0);
    weights.fill(0);
    const s = { n: 0 };

    const isMaskedArm = Boolean(armMask?.[i]);
    const isHeroLoweredArm =
      isHeroBody &&
      y >= 0.64 &&
      y <= 1.61 &&
      ((y < 0.89 && absX >= 0.180 && z > -0.085) ||
        (y >= 0.89 && y < 1.22 && absX >= 0.195 && z > -0.10) ||
        (y >= 1.22 && absX >= 0.175 && z > -0.15));
    const isGenericArm =
      !armMask &&
      isUnifiedBody &&
      y >= 0.65 &&
      y <= 1.61 &&
      ((y < 0.89 && absX >= 0.190 && z > -0.065) ||
        (y >= 0.89 && y < 1.22 && absX >= 0.205 && z > -0.085) ||
        (y >= 1.22 && absX >= 0.175 && z > -0.13));

    // 1. Head / Helmet region
    if (!isMaskedArm && (isHelmMesh || y >= 1.66)) {
      const wMantleChest = isHelmMesh
        ? smoothstep(0.115, 0.165, absX) * (1 - smoothstep(1.66, 1.73, y))
        : 0;
      if (y >= 1.72 || (!isHelmMesh && y >= 1.66)) {
        pushWeight(s, BONE_HEAD, 1.0);
      } else {
        const wHeadRaw = smoothstep(1.585, 1.655, y);
        const wHead = wHeadRaw * (1 - wMantleChest);
        const wNeck = (1 - wHeadRaw) * smoothstep(1.52, 1.59, y) * (1 - wMantleChest * 0.72);
        const wChest = Math.max(0, 1 - wHead - wNeck);
        pushWeight(s, BONE_HEAD, wHead);
        pushWeight(s, BONE_NECK, wNeck);
        pushWeight(s, BONE_CHEST, wChest);
      }
    }
    // 2. Arms region (synchronized chest/shoulder transition + aligned elbow/wrist joints)
    else if (isArmMesh || isMaskedArm || isHeroLoweredArm || isGenericArm) {
      const isLeft = x < 0;
      const bSh = isLeft ? BONE_L_SHOULDER : BONE_R_SHOULDER;
      const bEl = isLeft ? BONE_L_ELBOW : BONE_R_ELBOW;
      const bWr = isLeft ? BONE_L_WRIST : BONE_R_WRIST;

      const wUpperChestBlend = smoothstep(0.155, 0.225, absX);
      const wForearmMask = 1 - smoothstep(1.12, 1.34, y);
      const wArmSocket = isArmMesh
        ? wUpperChestBlend + (1 - wUpperChestBlend) * wForearmMask
        : isMaskedArm
          ? Math.max(smoothstep(0.172, 0.235, absX), 1 - smoothstep(1.26, 1.42, y))
          : Math.max(smoothstep(0.170, 0.230, absX), 1 - smoothstep(1.10, 1.24, y));
      const wChest = Math.max(0, 1 - wArmSocket);

      const wWrist = 1 - smoothstep(0.80, 0.89, y);
      const wBelowElbow = 1 - smoothstep(1.13, 1.26, y);
      const wElbow = Math.max(0, wBelowElbow - wWrist);
      const wShoulder = Math.max(0, 1 - wBelowElbow);

      pushWeight(s, BONE_CHEST, wChest);
      pushWeight(s, bSh, wArmSocket * wShoulder);
      pushWeight(s, bEl, wArmSocket * wElbow);
      pushWeight(s, bWr, wArmSocket * wWrist);
    }
    // 3. Dedicated Armor Belt, Coat & Cape below y = 0.92
    else if (isArmorMesh && y < 0.92) {
      const wRear = smoothstep(-0.04, -0.22, z);
      const wSideTail = smoothstep(0.24, 0.38, absX) * (1 - smoothstep(-0.02, 0.08, z));
      const wCoatFlow = Math.max(wRear, wSideTail * 0.72);
      const wCapeDepth = smoothstep(0.90, 0.48, y) * wCoatFlow * 0.74;
      const wPelvis = Math.max(0, 1 - wCapeDepth);

      const wToMid = 1 - smoothstep(0.46, 0.76, y);
      const wToLow = 1 - smoothstep(0.22, 0.46, y);
      const wUpper = wCapeDepth * (1 - wToMid);
      const wMid = wCapeDepth * Math.max(0, wToMid - wToLow);
      const wLower = wCapeDepth * wToLow;

      pushWeight(s, BONE_PELVIS, wPelvis);
      pushWeight(s, BONE_CAPE_UPPER, wUpper);
      pushWeight(s, BONE_CAPE_MID, wMid);
      pushWeight(s, BONE_CAPE_LOWER, wLower);
    }
    // 4. Legs, boots, center tabards / aprons & smoothly blended aura-v1 coat tails
    else if (isLegMesh || y < 0.90) {
      const wAuraAnchor = isUnifiedBody
        ? Math.max(
            smoothstep(-0.115, -0.15, z) * smoothstep(0.22, 0.35, y),
            smoothstep(0.34, 0.38, absX) * smoothstep(0.24, 0.36, y),
          )
        : 0;
      const wAuraCapeMask = isUnifiedBody
        ? Math.max(
            smoothstep(-0.15, -0.24, z) * smoothstep(0.35, 0.46, y),
            smoothstep(0.38, 0.46, absX) * smoothstep(0.36, 0.46, y),
          )
        : 0;
      const wCape =
        isUnifiedBody && !centerBridgeVert[i]
          ? smoothstep(0.89, 0.46, y) * wAuraCapeMask * 0.72
          : 0;

      const isCenterApronBand =
        (isLegMesh || isUnifiedBody) && y >= 0.36 && absX < 0.135
          ? (1 - smoothstep(0.055, 0.135, absX)) * smoothstep(0.35, 0.48, y)
          : 0;
      const isCenterSpineStrip =
        y >= 0.20 && absX < 0.065
          ? (1 - smoothstep(0.025, 0.065, absX)) * smoothstep(0.19, 0.32, y)
          : 0;

      const wBridge = centerBridgeVert[i]
        ? 1.0
        : centerBridgeRing1[i]
          ? 0.58
          : centerBridgeRing2[i]
            ? 0.25
            : 0;
      const wPelvisY = smoothstep(0.72, 0.88, y);
      const wPelvisBase = THREE.MathUtils.clamp(
        Math.max(wBridge, isCenterApronBand, isCenterSpineStrip, wPelvisY, wAuraAnchor),
        0,
        1,
      );
      const wPelvis = Math.max(0, wPelvisBase * (1 - wCape));
      const wLeg = Math.max(0, 1 - wPelvis - wCape);

      const isLeft = x < 0;
      const bHip = isLeft ? BONE_L_HIP : BONE_R_HIP;
      const bKnee = isLeft ? BONE_L_KNEE : BONE_R_KNEE;
      const bAnkle = isLeft ? BONE_L_ANKLE : BONE_R_ANKLE;

      const wAnkle = 1 - smoothstep(0.06, 0.15, y);
      const wBelowKnee = 1 - smoothstep(0.42, 0.54, y);
      const wKnee = Math.max(0, wBelowKnee - wAnkle);
      const wHip = Math.max(0, 1 - wBelowKnee);

      if (wCape > 0.001) {
        const wToMid = 1 - smoothstep(0.46, 0.74, y);
        const wToLow = 1 - smoothstep(0.26, 0.46, y);
        pushWeight(s, BONE_PELVIS, wPelvis);
        pushWeight(s, BONE_CAPE_UPPER, wCape * (1 - wToMid));
        pushWeight(s, BONE_CAPE_MID, wCape * Math.max(0, wToMid - wToLow));
        pushWeight(s, BONE_CAPE_LOWER, wCape * wToLow);
      } else {
        pushWeight(s, BONE_PELVIS, wPelvis);
        pushWeight(s, bHip, wLeg * wHip);
        pushWeight(s, bKnee, wLeg * wKnee);
        pushWeight(s, bAnkle, wLeg * wAnkle);
      }
    }
    // 5. Spine / Torso (pelvis -> waist -> chest -> neck -> head)
    else {
      if (y < 1.12) {
        const wWaist = smoothstep(0.90, 1.12, y);
        pushWeight(s, BONE_PELVIS, 1 - wWaist);
        pushWeight(s, BONE_WAIST, wWaist);
      } else if (y < 1.32) {
        const wChest = smoothstep(1.12, 1.32, y);
        pushWeight(s, BONE_WAIST, 1 - wChest);
        pushWeight(s, BONE_CHEST, wChest);
      } else if (y < 1.52) {
        if ((isArmorMesh || isUnifiedBody) && absX > 0.155 && y > 1.30) {
          const wCollarFlex = smoothstep(0.155, 0.225, absX) * smoothstep(1.30, 1.42, y) * 0.62;
          const bSh = x < 0 ? BONE_L_SHOULDER : BONE_R_SHOULDER;
          pushWeight(s, BONE_CHEST, 1 - wCollarFlex);
          pushWeight(s, bSh, wCollarFlex);
        } else {
          pushWeight(s, BONE_CHEST, 1.0);
        }
      } else {
        const wHeadMask = 1 - smoothstep(0.095, 0.145, absX);
        const wNeckMask = 1 - smoothstep(0.115, 0.165, absX);
        const wHead = wHeadMask * smoothstep(1.585, 1.655, y);
        const wNeck = (1 - wHead) * wNeckMask * smoothstep(1.52, 1.59, y);
        const wChest = Math.max(0, 1 - wHead - wNeck);
        if ((isArmorMesh || isUnifiedBody) && absX > 0.155) {
          const wCollarFlex = smoothstep(0.155, 0.225, absX) * 0.62;
          const bSh = x < 0 ? BONE_L_SHOULDER : BONE_R_SHOULDER;
          pushWeight(s, BONE_CHEST, wChest * (1 - wCollarFlex));
          pushWeight(s, bSh, wChest * wCollarFlex);
          pushWeight(s, BONE_NECK, wNeck);
          pushWeight(s, BONE_HEAD, wHead);
        } else {
          pushWeight(s, BONE_CHEST, wChest);
          pushWeight(s, BONE_NECK, wNeck);
          pushWeight(s, BONE_HEAD, wHead);
        }
      }
    }

    const sum = weights[0] + weights[1] + weights[2] + weights[3];
    if (sum <= 0.0001) {
      skinIndices[i * 4] = BONE_PELVIS;
      skinWeights[i * 4] = 1.0;
    } else {
      const inv = 1 / sum;
      for (let k = 0; k < 4; k++) {
        skinIndices[i * 4 + k] = bones[k];
        skinWeights[i * 4 + k] = weights[k] * inv;
      }
    }
  }

  geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(skinIndices, 4));
  geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(skinWeights, 4));
}

function bakeWingSkinAttributes(geometry: THREE.BufferGeometry, isLeft: boolean): void {
  const posAttr = geometry.getAttribute('position') as THREE.BufferAttribute;
  const count = posAttr.count;
  const skinIndices = new Uint16Array(count * 4);
  const skinWeights = new Float32Array(count * 4);

  const bRoot = isLeft ? BONE_L_WING_ROOT : BONE_R_WING_ROOT;
  const bMid = isLeft ? BONE_L_WING_MID : BONE_R_WING_MID;
  const bTip = isLeft ? BONE_L_WING_TIP : BONE_R_WING_TIP;

  for (let i = 0; i < count; i++) {
    const absX = Math.abs(posAttr.getX(i));
    const u = THREE.MathUtils.clamp((absX - 0.02) / 1.04, 0, 1);

    const wMidBlend = smoothstep(0.16, 0.5, u);
    const wTipBlend = smoothstep(0.52, 0.86, u);

    const wRoot = 1 - wMidBlend;
    const wTip = Math.min(wMidBlend, wTipBlend);
    const wMid = Math.max(0, wMidBlend - wTip);

    const idx = i * 4;
    skinIndices[idx] = bRoot;
    skinIndices[idx + 1] = bMid;
    skinIndices[idx + 2] = bTip;
    skinIndices[idx + 3] = 0;

    const sum = wRoot + wMid + wTip || 1;
    skinWeights[idx] = wRoot / sum;
    skinWeights[idx + 1] = wMid / sum;
    skinWeights[idx + 2] = wTip / sum;
    skinWeights[idx + 3] = 0;
  }

  geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(skinIndices, 4));
  geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(skinWeights, 4));
}

type MaterialProfileTier = 'hero' | ArmorSetTier | 'aura' | 'wing';

function resolvePbrProfile(
  tier: MaterialProfileTier,
): { metalness: number; roughness: number; envMapIntensity: number } {
  switch (tier) {
    case 'hero':
      return { metalness: 0.14, roughness: 0.64, envMapIntensity: 0.85 };
    case 'lv1':
      return { metalness: 0.34, roughness: 0.48, envMapIntensity: 0.98 };
    case 'lv10':
      return { metalness: 0.4, roughness: 0.44, envMapIntensity: 1.04 };
    case 'lv20':
      return { metalness: 0.48, roughness: 0.4, envMapIntensity: 1.1 };
    case 'lv30':
      return { metalness: 0.54, roughness: 0.36, envMapIntensity: 1.16 };
    case 'lv40':
      return { metalness: 0.6, roughness: 0.32, envMapIntensity: 1.22 };
    case 'lv50':
      return { metalness: 0.66, roughness: 0.28, envMapIntensity: 1.28 };
    case 'wing':
      return { metalness: 0.16, roughness: 0.5, envMapIntensity: 0.95 };
    default:
      return { metalness: 0.22, roughness: 0.48, envMapIntensity: 0.95 };
  }
}

function extractSubMeshes(
  sceneRoot: THREE.Object3D,
  mode: 'character' | 'wing',
  tier: MaterialProfileTier,
  fullBodyMode?: 'hero' | 'armor_tpose',
): Record<string, CachedSubMesh> {
  const out: Record<string, CachedSubMesh> = {};
  const pbr = resolvePbrProfile(tier);

  sceneRoot.traverse((obj) => {
    if (!(obj as THREE.Mesh).isMesh) return;
    const mesh = obj as THREE.Mesh;
    const key = (mesh.name || 'body').replace(/\s+/g, '');
    const srcMat = (
      Array.isArray(mesh.material) ? mesh.material[0] : mesh.material
    ) as THREE.MeshStandardMaterial;

    const mat = new THREE.MeshStandardMaterial({
      map: srcMat?.map ?? null,
      normalMap: srcMat?.normalMap ?? null,
      roughnessMap: srcMat?.roughnessMap ?? null,
      metalnessMap: srcMat?.metalnessMap ?? null,
      emissiveMap: srcMat?.emissiveMap ?? null,
      color: srcMat?.color ? srcMat.color.clone() : new THREE.Color(0xffffff),
      emissive: srcMat?.emissive ? srcMat.emissive.clone() : new THREE.Color(0x000000),
      emissiveIntensity: srcMat?.emissiveIntensity ?? 1.0,
      metalness: pbr.metalness,
      roughness: pbr.roughness,
      envMapIntensity: pbr.envMapIntensity,
      side: THREE.DoubleSide,
    });
    if (mat.map) {
      mat.map.colorSpace = THREE.SRGBColorSpace;
      mat.map.anisotropy = 8;
      mat.map.needsUpdate = true;
    }
    if (mat.emissiveMap) {
      mat.emissiveMap.colorSpace = THREE.SRGBColorSpace;
      mat.emissiveMap.needsUpdate = true;
    }

    const geo = mesh.geometry;
    if (!geo.getAttribute('skinIndex')) {
      if (mode === 'wing') {
        bakeWingSkinAttributes(geo, key === 'leftWing');
      } else if (fullBodyMode === 'hero') {
        prepareFullBodyGeometry(geo, false);
        bakeCharacterSkinAttributes(geo, 'hero');
      } else if (fullBodyMode === 'armor_tpose') {
        const armMask = prepareFullBodyGeometry(geo, true);
        bakeCharacterSkinAttributes(geo, 'body', armMask);
      } else {
        bakeCharacterSkinAttributes(geo, key);
      }
    }
    geo.computeBoundingSphere();
    out[key] = { geometry: geo, material: mat };
  });
  return out;
}

function extractSingleBodySubMesh(
  sceneRoot: THREE.Object3D,
  tier: MaterialProfileTier,
  fullBodyMode: 'hero' | 'armor_tpose',
): CachedSubMesh | null {
  const parts = extractSubMeshes(sceneRoot, 'character', tier, fullBodyMode);
  return parts.body ?? Object.values(parts)[0] ?? null;
}

function extractWeaponSubMesh(sceneRoot: THREE.Object3D): CachedSubMesh | null {
  let result: CachedSubMesh | null = null;
  sceneRoot.traverse((obj) => {
    if (result || !(obj as THREE.Mesh).isMesh) return;
    const mesh = obj as THREE.Mesh;
    const srcMat = (
      Array.isArray(mesh.material) ? mesh.material[0] : mesh.material
    ) as THREE.MeshStandardMaterial;
    const mat = new THREE.MeshStandardMaterial({
      map: srcMat?.map ?? null,
      normalMap: srcMat?.normalMap ?? null,
      roughnessMap: srcMat?.roughnessMap ?? null,
      metalnessMap: srcMat?.metalnessMap ?? null,
      emissiveMap: srcMat?.emissiveMap ?? null,
      color: srcMat?.color ? srcMat.color.clone() : new THREE.Color(0xffffff),
      emissive: srcMat?.emissive ? srcMat.emissive.clone() : new THREE.Color(0x000000),
      emissiveIntensity: srcMat?.emissiveIntensity ?? 1.0,
      metalness: srcMat?.metalness ?? 0.55,
      roughness: srcMat?.roughness ?? 0.32,
      envMapIntensity: 1.15,
      side: THREE.DoubleSide,
    });
    if (mat.map) {
      mat.map.colorSpace = THREE.SRGBColorSpace;
      mat.map.anisotropy = 8;
      mat.map.needsUpdate = true;
    }
    if (mat.emissiveMap) {
      mat.emissiveMap.colorSpace = THREE.SRGBColorSpace;
      mat.emissiveMap.needsUpdate = true;
    }
    const geo = mesh.geometry;
    geo.computeBoundingSphere();
    result = { geometry: geo, material: mat };
  });
  return result;
}

let cachedAssets: CachedCharacterAssetSet | null = null;
let loadPromise: Promise<CachedCharacterAssetSet> | null = null;
const readyListeners = new Set<() => void>();

export function areCharacterGlbModelsLoaded(): boolean {
  return cachedAssets !== null;
}

export function onCharacterGlbModelsReady(listener: () => void): () => void {
  if (cachedAssets) {
    listener();
    return () => {};
  }
  readyListeners.add(listener);
  return () => {
    readyListeners.delete(listener);
  };
}

export async function preloadCharacterGlbModels(
  onProgress?: (pctFraction: number, label: string) => void,
  onBytes?: (url: string, loaded: number, total: number, meta?: AssetFetchMeta) => void,
): Promise<CachedCharacterAssetSet> {
  const charUrls = [
    '/models/hero-v2.glb',
    '/models/setlv1-v1.glb',
    '/models/setlv10-v1.glb',
    '/models/setlv20-v1.glb',
    '/models/setlv30-v1.glb',
    '/models/setlv40-v1.glb',
    '/models/setlv50-v1.glb',
    '/models/aura-v1.glb',
    '/models/flyaura-v1.glb',
    '/models/swordaura.glb',
    '/models/bowaura.glb',
  ];

  if (cachedAssets) {
    for (const u of charUrls) {
      const b = getKnownModelBytes(u);
      onBytes?.(u, b, b, { fromCache: true });
    }
    onProgress?.(1, 'โหลดโมเดลตัวละครและชุดเกราะทั้งหมดเรียบร้อย');
    return cachedAssets;
  }
  if (loadPromise) return loadPromise;

  const loader = new GLTFLoader();
  const loadOne = async (url: string) => {
    const buffer = await fetchArrayBufferWithProgress(url, (loaded, total, meta) => {
      onBytes?.(url, loaded, total, meta);
    });
    const gltf = await parseGlbArrayBuffer(loader, buffer);
    return gltf.scene;
  };

  let completed = 0;
  const total = charUrls.length;
  const track = async (url: string, label: string) => {
    const res = await loadOne(url);
    completed += 1;
    onProgress?.(completed / total, label);
    return res;
  };

  loadPromise = (async () => {
    const [
      heroScene,
      lv1Scene,
      lv10Scene,
      lv20Scene,
      lv30Scene,
      lv40Scene,
      lv50Scene,
      auraScene,
      wingScene,
      swordAuraScene,
      bowAuraScene,
    ] = await Promise.all([
      track('/models/hero-v2.glb', 'โหลดโมเดลฮีโร่เริ่มต้น (hero-v2)...'),
      track('/models/setlv1-v1.glb', 'โหลดโมเดลชุดเกราะ Lv.1...'),
      track('/models/setlv10-v1.glb', 'โหลดโมเดลชุดเกราะ Lv.10...'),
      track('/models/setlv20-v1.glb', 'โหลดโมเดลชุดเกราะ Lv.20...'),
      track('/models/setlv30-v1.glb', 'โหลดโมเดลชุดเกราะ Lv.30...'),
      track('/models/setlv40-v1.glb', 'โหลดโมเดลชุดเกราะ Lv.40...'),
      track('/models/setlv50-v1.glb', 'โหลดโมเดลชุดเกราะ Lv.50...'),
      track('/models/aura-v1.glb', 'โหลดร่างแปลงพลังออร่า...'),
      track('/models/flyaura-v1.glb', 'โหลดปีกออร่าแปลงร่าง...'),
      track('/models/swordaura.glb', 'โหลดดาบแสงออร่าแปลงร่าง...'),
      track('/models/bowaura.glb', 'โหลดธนูแสงออร่าแปลงร่าง...'),
    ]);

    const auraParts = extractSubMeshes(auraScene, 'character', 'aura');
    const wingParts = extractSubMeshes(wingScene, 'wing', 'wing');

    cachedAssets = {
      hero: extractSingleBodySubMesh(heroScene, 'hero', 'hero'),
      sets: {
        lv1: extractSingleBodySubMesh(lv1Scene, 'lv1', 'armor_tpose'),
        lv10: extractSingleBodySubMesh(lv10Scene, 'lv10', 'armor_tpose'),
        lv20: extractSingleBodySubMesh(lv20Scene, 'lv20', 'armor_tpose'),
        lv30: extractSingleBodySubMesh(lv30Scene, 'lv30', 'armor_tpose'),
        lv40: extractSingleBodySubMesh(lv40Scene, 'lv40', 'armor_tpose'),
        lv50: extractSingleBodySubMesh(lv50Scene, 'lv50', 'armor_tpose'),
      },
      auraBody: auraParts.body ?? Object.values(auraParts)[0] ?? null,
      wings: {
        left: wingParts.leftWing ?? null,
        right: wingParts.rightWing ?? null,
      },
      swordAura: extractWeaponSubMesh(swordAuraScene),
      bowAura: extractWeaponSubMesh(bowAuraScene),
    };

    for (const cb of [...readyListeners]) {
      readyListeners.delete(cb);
      cb();
    }
    return cachedAssets;
  })().catch((err) => {
    loadPromise = null;
    throw err;
  });

  return loadPromise;
}

export function createSwordAuraGlbInstance(): {
  root: THREE.Group;
  dispose: () => void;
} | null {
  if (!cachedAssets?.swordAura) return null;
  const { geometry, material } = cachedAssets.swordAura;
  const mat = material.clone();
  const mesh = new THREE.Mesh(geometry, mat);
  mesh.castShadow = true;
  mesh.receiveShadow = false;
  mesh.rotation.set(0, Math.PI * 0.5, Math.PI);
  mesh.scale.setScalar(0.68);
  mesh.position.set(0, 0.513, 0);

  const root = new THREE.Group();
  root.name = 'SeraphSwordAuraGlb';
  root.add(mesh);
  return {
    root,
    dispose: () => {
      mat.dispose();
      root.removeFromParent();
    },
  };
}

export function createBowAuraGlbInstance(): {
  root: THREE.Group;
  dispose: () => void;
} | null {
  if (!cachedAssets?.bowAura) return null;
  const { geometry, material } = cachedAssets.bowAura;
  const mat = material.clone();
  const mesh = new THREE.Mesh(geometry, mat);
  mesh.castShadow = true;
  mesh.receiveShadow = false;
  mesh.rotation.z = 0.4242;

  const root = new THREE.Group();
  root.name = 'SeraphBowAuraGlb';
  root.rotation.y = Math.PI * 0.5;
  root.scale.setScalar(0.65);
  root.position.set(0, 0, -0.178);
  root.add(mesh);
  return {
    root,
    dispose: () => {
      mat.dispose();
      root.removeFromParent();
    },
  };
}

function getActiveBodyArmorTier(
  armorEquipped: boolean,
  equippedGear: EquippedGearMap,
): ArmorSetTier | null {
  if (!armorEquipped) return null;
  let bestTier: ArmorSetTier | null = null;
  let bestRank = 0;
  // Prioritize main chest armor tier first if worn, otherwise highest equipped body armor slot
  if (equippedGear.armor !== 'none') {
    return equippedGear.armor;
  }
  for (const slot of ARMOR_BODY_SLOTS) {
    const t = equippedGear[slot];
    if (t !== 'none' && ARMOR_SET_TIER_RANK[t] > bestRank) {
      bestRank = ARMOR_SET_TIER_RANK[t];
      bestTier = t;
    }
  }
  return bestTier;
}

export interface GlbCharacterVisualsHandle {
  skinnedGroup: THREE.Group;
  syncFromRig: (rig: CharacterRig, showWings: boolean) => void;
  applyVisibility: (armorEquipped: boolean, equippedGear: EquippedGearMap, transformed: boolean) => void;
  dispose: () => void;
}

export function createGlbCharacterVisuals(
  characterRoot: THREE.Group,
  rig: CharacterRig,
  featherWindUniforms: { uTime: { value: number }; uWingFlow: { value: number } },
): GlbCharacterVisualsHandle | null {
  if (!cachedAssets) return null;

  const skinnedGroup = new THREE.Group();
  skinnedGroup.name = 'GlbSkinnedCharacterRoot';
  characterRoot.add(skinnedGroup);

  const bones: THREE.Bone[] = Array.from({ length: 26 }, () => new THREE.Bone());
  const rigNodes: THREE.Object3D[] = [
    rig.pelvis,
    rig.waist,
    rig.chest,
    rig.neck,
    rig.head,
    rig.leftShoulder,
    rig.leftElbow,
    rig.leftWrist,
    rig.rightShoulder,
    rig.rightElbow,
    rig.rightWrist,
    rig.leftHip,
    rig.leftKnee,
    rig.leftAnkle,
    rig.rightHip,
    rig.rightKnee,
    rig.rightAnkle,
    rig.leftWingRoot,
    rig.leftWingMid,
    rig.leftWingTip,
    rig.rightWingRoot,
    rig.rightWingMid,
    rig.rightWingTip,
    rig.capeUpper,
    rig.capeMid,
    rig.capeLower,
  ];

  bones[BONE_PELVIS].position.set(0, 0.94, 0);
  bones[BONE_WAIST].position.set(0, 0.14, 0);
  bones[BONE_CHEST].position.set(0, 0.2, 0);
  bones[BONE_NECK].position.set(0, 0.305, 0.005);
  bones[BONE_HEAD].position.set(0, 0.092, 0.01);

  bones[BONE_L_SHOULDER].position.set(-0.240, 0.180, -0.010);
  bones[BONE_L_ELBOW].position.set(0, -0.265, 0);
  bones[BONE_L_WRIST].position.set(0, -0.350, 0.025);

  bones[BONE_R_SHOULDER].position.set(0.240, 0.180, -0.010);
  bones[BONE_R_ELBOW].position.set(0, -0.265, 0);
  bones[BONE_R_WRIST].position.set(0, -0.350, 0.025);

  bones[BONE_L_HIP].position.set(-0.104, -0.02, 0);
  bones[BONE_L_KNEE].position.set(0, -0.46, 0);
  bones[BONE_L_ANKLE].position.set(0, -0.40, 0);

  bones[BONE_R_HIP].position.set(0.104, -0.02, 0);
  bones[BONE_R_KNEE].position.set(0, -0.46, 0);
  bones[BONE_R_ANKLE].position.set(0, -0.40, 0);

  bones[BONE_L_WING_ROOT].position.set(-WING_MOUNT_X, WING_MOUNT_Y_CHEST, WING_MOUNT_Z);
  bones[BONE_L_WING_MID].position.set(-WING_MID_DX, WING_MID_DY, WING_MID_DZ);
  bones[BONE_L_WING_TIP].position.set(-WING_TIP_DX, WING_TIP_DY, 0);

  bones[BONE_R_WING_ROOT].position.set(WING_MOUNT_X, WING_MOUNT_Y_CHEST, WING_MOUNT_Z);
  bones[BONE_R_WING_MID].position.set(WING_MID_DX, WING_MID_DY, WING_MID_DZ);
  bones[BONE_R_WING_TIP].position.set(WING_TIP_DX, WING_TIP_DY, 0);

  bones[BONE_CAPE_UPPER].position.set(0, 0.272, -0.184);
  bones[BONE_CAPE_MID].position.set(0, -0.34, -0.01);
  bones[BONE_CAPE_LOWER].position.set(0, -0.36, 0);

  skinnedGroup.add(bones[BONE_PELVIS]);
  bones[BONE_PELVIS].add(bones[BONE_WAIST]);
  bones[BONE_WAIST].add(bones[BONE_CHEST]);
  bones[BONE_CHEST].add(bones[BONE_NECK]);
  bones[BONE_NECK].add(bones[BONE_HEAD]);

  bones[BONE_CHEST].add(bones[BONE_L_SHOULDER]);
  bones[BONE_L_SHOULDER].add(bones[BONE_L_ELBOW]);
  bones[BONE_L_ELBOW].add(bones[BONE_L_WRIST]);

  bones[BONE_CHEST].add(bones[BONE_R_SHOULDER]);
  bones[BONE_R_SHOULDER].add(bones[BONE_R_ELBOW]);
  bones[BONE_R_ELBOW].add(bones[BONE_R_WRIST]);

  bones[BONE_PELVIS].add(bones[BONE_L_HIP]);
  bones[BONE_L_HIP].add(bones[BONE_L_KNEE]);
  bones[BONE_L_KNEE].add(bones[BONE_L_ANKLE]);

  bones[BONE_PELVIS].add(bones[BONE_R_HIP]);
  bones[BONE_R_HIP].add(bones[BONE_R_KNEE]);
  bones[BONE_R_KNEE].add(bones[BONE_R_ANKLE]);

  bones[BONE_CHEST].add(bones[BONE_L_WING_ROOT]);
  bones[BONE_L_WING_ROOT].add(bones[BONE_L_WING_MID]);
  bones[BONE_L_WING_MID].add(bones[BONE_L_WING_TIP]);

  bones[BONE_CHEST].add(bones[BONE_R_WING_ROOT]);
  bones[BONE_R_WING_ROOT].add(bones[BONE_R_WING_MID]);
  bones[BONE_R_WING_MID].add(bones[BONE_R_WING_TIP]);

  bones[BONE_CHEST].add(bones[BONE_CAPE_UPPER]);
  bones[BONE_CAPE_UPPER].add(bones[BONE_CAPE_MID]);
  bones[BONE_CAPE_MID].add(bones[BONE_CAPE_LOWER]);

  skinnedGroup.updateMatrixWorld(true);
  const skeleton = new THREE.Skeleton(bones);
  skeleton.calculateInverses();

  const perInstanceMaterials: THREE.Material[] = [];
  const identityBind = new THREE.Matrix4();

  const makeSkinnedSlot = (
    sub: CachedSubMesh | null,
    matOverride?: THREE.MeshStandardMaterial,
    bindMatrix: THREE.Matrix4 = identityBind,
    receiveShadow = true,
  ): THREE.SkinnedMesh | null => {
    if (!sub) return null;
    const mat = matOverride ?? sub.material;
    const sm = new THREE.SkinnedMesh(sub.geometry, mat);
    sm.castShadow = true;
    sm.receiveShadow = receiveShadow;
    sm.frustumCulled = false;
    sm.bind(skeleton, bindMatrix);
    skinnedGroup.add(sm);
    return sm;
  };

  const heroMesh = makeSkinnedSlot(cachedAssets.hero);
  const setMeshes: Record<ArmorSetTier, THREE.SkinnedMesh | null> = {
    lv1: makeSkinnedSlot(cachedAssets.sets.lv1),
    lv10: makeSkinnedSlot(cachedAssets.sets.lv10),
    lv20: makeSkinnedSlot(cachedAssets.sets.lv20),
    lv30: makeSkinnedSlot(cachedAssets.sets.lv30),
    lv40: makeSkinnedSlot(cachedAssets.sets.lv40),
    lv50: makeSkinnedSlot(cachedAssets.sets.lv50),
  };

  let auraMat: THREE.MeshStandardMaterial | undefined;
  if (cachedAssets.auraBody) {
    auraMat = cachedAssets.auraBody.material.clone();
    auraMat.color.setHex(0xffffff);
    auraMat.emissive.setHex(0x000000);
    auraMat.emissiveIntensity = 0;
    perInstanceMaterials.push(auraMat);
  }
  const auraMesh = makeSkinnedSlot(cachedAssets.auraBody, auraMat);

  const makeWingMaterial = (sub: CachedSubMesh): THREE.MeshStandardMaterial => {
    const m = sub.material.clone();
    m.color.setHex(0xffffff);
    m.emissive.setHex(0x000000);
    m.emissiveIntensity = 0;
    m.customProgramCacheKey = () => 'flyaura-wing-wind-v2';
    m.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = featherWindUniforms.uTime;
      shader.uniforms.uWingFlow = featherWindUniforms.uWingFlow;
      shader.vertexShader =
        `uniform float uTime;\nuniform float uWingFlow;\n` +
        shader.vertexShader.replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
           float wSpan = smoothstep(0.26, 1.02, abs(position.x));
           float wVert = 0.55 + 0.45 * smoothstep(0.12, 0.82, abs(position.y));
           float wPhase = uTime * 3.8 + position.x * 4.4 + position.y * 3.5;
           transformed.z += sin(wPhase) * 0.018 * wSpan * wVert * uWingFlow;`,
        );
    };
    perInstanceMaterials.push(m);
    return m;
  };

  const wingWorldY = 0.94 + 0.14 + 0.2 + WING_MOUNT_Y_CHEST;
  const leftWingBindMatrix = new THREE.Matrix4().makeTranslation(-WING_MOUNT_X, wingWorldY, WING_MOUNT_Z);
  const rightWingBindMatrix = new THREE.Matrix4().makeTranslation(WING_MOUNT_X, wingWorldY, WING_MOUNT_Z);

  const leftWingMesh = cachedAssets.wings.left
    ? makeSkinnedSlot(
        cachedAssets.wings.left,
        makeWingMaterial(cachedAssets.wings.left),
        leftWingBindMatrix,
        false,
      )
    : null;
  const rightWingMesh = cachedAssets.wings.right
    ? makeSkinnedSlot(
        cachedAssets.wings.right,
        makeWingMaterial(cachedAssets.wings.right),
        rightWingBindMatrix,
        false,
      )
    : null;

  const identityQuat = new THREE.Quaternion();
  const capeCounterQuat = new THREE.Quaternion();
  const capeAxisX = new THREE.Vector3(1, 0, 0);
  const syncFromRig = (activeRig: CharacterRig, showWings: boolean) => {
    bones[BONE_PELVIS].position.copy(activeRig.pelvis.position);
    for (let i = 0; i < 23; i++) {
      bones[i].quaternion.copy(rigNodes[i].quaternion);
      bones[i].scale.set(1, 1, 1);
    }
    const torsoForwardPitch = Math.max(0, activeRig.waist.rotation.x + activeRig.chest.rotation.x);
    bones[BONE_CAPE_UPPER].quaternion.slerpQuaternions(identityQuat, activeRig.capeUpper.quaternion, 0.34);
    if (torsoForwardPitch > 0.005) {
      capeCounterQuat.setFromAxisAngle(capeAxisX, -torsoForwardPitch * 0.72);
      bones[BONE_CAPE_UPPER].quaternion.multiply(capeCounterQuat);
    }
    bones[BONE_CAPE_MID].quaternion.slerpQuaternions(identityQuat, activeRig.capeMid.quaternion, 0.3);
    bones[BONE_CAPE_LOWER].quaternion.slerpQuaternions(identityQuat, activeRig.capeLower.quaternion, 0.24);
    bones[BONE_CAPE_UPPER].scale.set(1, 1, 1);
    bones[BONE_CAPE_MID].scale.set(1, 1, 1);
    bones[BONE_CAPE_LOWER].scale.set(1, 1, 1);

    const lwScale = THREE.MathUtils.clamp(activeRig.leftWingRoot.scale.x, 0.01, 1.05);
    const rwScale = THREE.MathUtils.clamp(activeRig.rightWingRoot.scale.x, 0.01, 1.05);
    bones[BONE_L_WING_ROOT].scale.setScalar(lwScale);
    bones[BONE_R_WING_ROOT].scale.setScalar(rwScale);

    if (leftWingMesh) leftWingMesh.visible = showWings;
    if (rightWingMesh) rightWingMesh.visible = showWings;

    skinnedGroup.updateMatrixWorld(true);
  };

  const applyVisibility = (
    armorEquipped: boolean,
    equippedGear: EquippedGearMap,
    transformed: boolean,
  ) => {
    if (auraMesh) auraMesh.visible = transformed;
    if (leftWingMesh) leftWingMesh.visible = transformed;
    if (rightWingMesh) rightWingMesh.visible = transformed;

    const activeTier = transformed ? null : getActiveBodyArmorTier(armorEquipped, equippedGear);
    if (heroMesh) {
      heroMesh.visible = !transformed && activeTier === null;
    }
    for (const tier of ARMOR_SET_ORDER) {
      const m = setMeshes[tier];
      if (m) m.visible = !transformed && activeTier === tier;
    }
  };

  const dispose = () => {
    skeleton.dispose();
    for (const m of perInstanceMaterials) m.dispose();
    if (skinnedGroup.parent) skinnedGroup.parent.remove(skinnedGroup);
  };

  return {
    skinnedGroup,
    syncFromRig,
    applyVisibility,
    dispose,
  };
}
