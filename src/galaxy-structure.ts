// ── GalaxyStructure ──────────────────────────────────────────────────────────
// Build-time placement for the Galaxy3D sprite clouds (dust + glow billboards).
// The physics lives in galaxy-model.ts (arms, bar, flare, warp, Great Wave,
// density-wave fade); this module turns it into a few thousand textured sprite
// instances in world AU, via galaxy-frame.ts::galaxyPlaneToWorld so they sit on
// the Gaia backdrop by construction.
//
// 2026-12-11 (GALAXY3D_DR4_PROPOSAL P1/P2): rebuilt on galaxy-model.ts —
//   • arms follow Reid 2019 maser fits near the Sun, continued along the
//     texture's own arm ridges (fitted), Local Arm ~8 kpc long;
//   • the warp now has the observed orientation/amplitude (it was ~90° off and
//     half-strength) and the young disc flares exponentially;
//   • the cross-arm age gradient (blue young near the dust lane → warm old on
//     the trailing edge) fades out beyond ~10 kpc, where Gaia DR4 shows
//     transient arms; outer arms get more ragged instead;
//   • the bar is a 3.5 kpc dynamical bar plus a faint long bar to 5 kpc;
//   • no dust over the bar (user request B1, 2026-07-13) — arm dust only.
//
// The frame map from the model's galactocentric frame into the plane is EXACT
// (verified against the engine's RA/Dec transform), so the old §5 phase/flip
// calibration knobs default to identity; they remain as debug nudges.

import { CELL } from "./galaxy-atlas";
import {
  MW_UNIT_AU, UNITS_PER_KPC, galaxyPlaneToWorld, obliquityRad,
} from "./galaxy-frame";
import {
  ARMS, BAR_HALF_LEN_KPC, BAR_HALF_WID_KPC, BAR_PA_RAD, LONG_BAR_HALF_LEN_KPC, R0_MODEL_KPC,
  armAt, armPolyline, densityWaveStrength, midplaneKpc, thickDiscScaleHeightKpc,
  thinDiscScaleHeightKpc, youngScaleHeightKpc,
} from "./galaxy-model";

/** One billboard instance: world-AU center, world-AU half-extent, rgba 0..1, atlas cell. */
export interface GalaxySprite {
  x: number; y: number; z: number;
  size: number;
  r: number; g: number; b: number; a: number;
  cell: number;
}

export interface GalaxySpriteSet {
  /** Dark attenuation sprites (drawn ZERO, ONE_MINUS_SRC_ALPHA). */
  dust: GalaxySprite[];
  /** Screen-blended luminous sprites (bulge / bar / arms / inter-arm / knots). */
  glow: GalaxySprite[];
}

// World AU per kiloparsec (slices & sprites share the same scale).
const KPC_TO_AU = UNITS_PER_KPC * MW_UNIT_AU;

// ── Deterministic RNG (mulberry32) — reproducible placement ───────────────────
export function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return function next(): number {
    s |= 0; s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BULGE_SCALE = 0.7;
const DISC_SCALE_LENGTH_KPC = 2.6;
// Dust lane sits ~220 pc inward of (on the concave/compression side of) the stellar ridge.
const DUST_LANE_INWARD_KPC = 0.22;

// v2 galactocentric (kpc, Sun at (−R0,0)) → world AU. The exact map is
// a = y, b = −x (phase −π/2, no flip); __gxArmPhase / __gxArmFlip nudge it
// for debugging only.
const ARM_PHASE_DEFAULT = -Math.PI / 2;

function calib(): { phase: number; flip: boolean; grad: number } {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const w = (typeof window !== "undefined" ? window : {}) as any;
  return {
    phase: ARM_PHASE_DEFAULT + (typeof w.__gxArmPhase === "number" ? w.__gxArmPhase : 0),
    flip: w.__gxArmFlip === true,
    grad: typeof w.__gxArmGradient === "number" ? Math.max(0, Math.min(1, w.__gxArmGradient)) : 0.8,
  };
}

function mapCore(
  xk: number, yk: number, hk: number, flip: boolean, cosP: number, sinP: number, ecl: number,
): import("@wwtelescope/engine").Vector3d {
  const yy = flip ? -yk : yk;
  const aa = xk * cosP - yy * sinP;
  const bb = xk * sinP + yy * cosP;
  return galaxyPlaneToWorld(aa, bb, hk, ecl);
}

// ── Color palettes (0..1) ──────────────────────────────────────────────────────
type RGB = [number, number, number];
const c255 = (r: number, g: number, b: number): RGB => [r / 255, g / 255, b / 255];
const COL_BULGE_HOT: RGB = c255(255, 205, 155);
const COL_BULGE_COOL: RGB = c255(255, 160, 105);
const COL_BAR: RGB = c255(255, 190, 130);
const COL_INTERARM: RGB = c255(255, 235, 200);
const COL_THICK: RGB = c255(255, 205, 160);
const COL_HII: RGB = c255(255, 130, 145);
const COL_OB: RGB = c255(185, 220, 255);
const COL_ARM_YOUNG: RGB = c255(170, 205, 255);
const COL_ARM_OLD: RGB = c255(255, 210, 165);
const COL_ARM_MID: RGB = c255(212, 208, 210);

function lerpRGB(a: RGB, b: RGB, t: number): RGB {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

/** True inside the bar's footprint (no dust there, per B1). */
function inBarZone(x: number, y: number): boolean {
  const c = Math.cos(BAR_PA_RAD); const s = Math.sin(BAR_PA_RAD);
  const along = x * c + y * s;
  const across = -x * s + y * c;
  return (along * along) / (5.4 * 5.4) + (across * across) / (1.6 * 1.6) < 1;
}

// ── Build ──────────────────────────────────────────────────────────────────────
interface Counts {
  bulge: number; bar: number; longBar: number; arm: number; interArm: number; knots: number; dustArm: number;
}
const DESKTOP: Counts = { bulge: 240, bar: 140, longBar: 60, arm: 1800, interArm: 420, knots: 300, dustArm: 760 };
const MOBILE: Counts = { bulge: 100, bar: 60, longBar: 24, arm: 640, interArm: 160, knots: 110, dustArm: 300 };

export function buildGalaxySprites(mobile: boolean): GalaxySpriteSet {
  const counts = mobile ? MOBILE : DESKTOP;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const w = (typeof window !== "undefined" ? window : {}) as any;
  const spriteScale = typeof w.__gxSprites === "number" ? Math.max(0.05, w.__gxSprites) : 1;
  const rnd = mulberry32(typeof w.__gxSeed === "number" ? w.__gxSeed : 0x1a2b3c);
  const { phase, flip, grad } = calib();
  const ecl = obliquityRad();
  const cosP = Math.cos(phase);
  const sinP = Math.sin(phase);

  function rndGauss(): number {
    let u = 0; let v = 0;
    while (u === 0) { u = rnd(); }
    while (v === 0) { v = rnd(); }
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  function place(xk: number, yk: number, hk: number, size: number, col: RGB, a: number, cell: number): GalaxySprite {
    const p = mapCore(xk, yk, hk, flip, cosP, sinP, ecl);
    return { x: p.x, y: p.y, z: p.z, size: size * KPC_TO_AU, r: col[0], g: col[1], b: col[2], a, cell };
  }

  const glow: GalaxySprite[] = [];
  const dust: GalaxySprite[] = [];
  const puffCell = (): number => [CELL.glowPuffA, CELL.glowPuffB, CELL.glowPuffC][Math.floor(rnd() * 3)];
  const dustCell = (): number => (rnd() < 0.5 ? CELL.dustA : CELL.dustB);
  const cB = Math.cos(BAR_PA_RAD); const sB = Math.sin(BAR_PA_RAD);

  // ── Bulge: boxy/peanut body, warm ──
  const nBulge = Math.round(counts.bulge * spriteScale);
  for (let i = 0; i < nBulge; i++) {
    const r = BULGE_SCALE * Math.pow(-Math.log(1 - rnd()), 1 / 4);
    const u = rnd() * 2 - 1;
    const t = rnd() * 2 * Math.PI;
    const sx = Math.sqrt(1 - u * u) * Math.cos(t);
    const sy = Math.sqrt(1 - u * u) * Math.sin(t);
    let ax = cB * (r * sx) + sB * (r * sy);
    const ay = -sB * (r * sx) + cB * (r * sy);
    let az = r * 0.6 * u;
    az *= 1 + 0.35 * Math.min(1, Math.abs(ax) / (BULGE_SCALE * 1.2)); // peanut / X
    ax *= 1.3;
    const x = cB * ax - sB * ay;
    const y = sB * ax + cB * ay;
    const col = lerpRGB(COL_BULGE_HOT, COL_BULGE_COOL, rnd());
    glow.push(place(x, y, az, 0.35 + 0.45 * rnd(), col, 0.10 + 0.10 * rnd(), puffCell()));
  }

  // ── Bar: 3.5 kpc dynamical bar (exponential along the axis) ──
  const nBar = Math.round(counts.bar * spriteScale);
  for (let i = 0; i < nBar; i++) {
    const along = (rnd() < 0.5 ? -1 : 1) * Math.min(BAR_HALF_LEN_KPC, -Math.log(1 - rnd() * 0.97) * 1.2);
    const across = rndGauss() * BAR_HALF_WID_KPC * 0.45;
    const z = rndGauss() * 0.18;
    const x = along * cB - across * sB;
    const y = along * sB + across * cB;
    glow.push(place(x, y, z, 0.28 + 0.3 * rnd(), COL_BAR, 0.06 + 0.06 * rnd(), puffCell()));
  }
  // ── Long bar: faint, thin extension to ~5 kpc ──
  const nLong = Math.round(counts.longBar * spriteScale);
  for (let i = 0; i < nLong; i++) {
    const along = (rnd() < 0.5 ? -1 : 1) * (BAR_HALF_LEN_KPC * 0.8 + rnd() * (LONG_BAR_HALF_LEN_KPC - BAR_HALF_LEN_KPC * 0.8));
    const across = rndGauss() * 0.25;
    const z = rndGauss() * 0.1;
    const x = along * cB - across * sB;
    const y = along * sB + across * cB;
    glow.push(place(x, y, z, 0.22 + 0.2 * rnd(), COL_BAR, 0.035 + 0.03 * rnd(), CELL.glowSoft));
  }

  // ── Arms: placed along the model polylines, cross-arm age gradient ──
  const polys = ARMS.map((arm) => armPolyline(arm));
  const lengths = polys.map((p) => p[p.length - 1].s);
  const armMass = ARMS.map((arm, k) => arm.weight * lengths[k]);
  const massTotal = armMass.reduce((a, b) => a + b, 0);
  function pickArm(): number {
    let t = rnd() * massTotal;
    for (let k = 0; k < armMass.length; k++) { t -= armMass[k]; if (t <= 0) { return k; } }
    return armMass.length - 1;
  }
  // Exponential-disc surface brightness along the arms (outer arms fainter /
  // sparser), by rejection.
  function armSample(k: number): ReturnType<typeof armAt> {
    for (let tries = 0; tries < 40; tries++) {
      const p = armAt(polys[k], rnd() * lengths[k]);
      if (rnd() < Math.exp(-Math.max(0, p.r - 4) / (DISC_SCALE_LENGTH_KPC * 1.8))) { return p; }
    }
    return armAt(polys[k], rnd() * lengths[k]);
  }

  const nArm = Math.round(counts.arm * spriteScale);
  for (let i = 0; i < nArm; i++) {
    const k = pickArm();
    const arm = ARMS[k];
    const p = armSample(k);
    const dw = densityWaveStrength(p.r);
    // Transient outer arms: wider and more ragged.
    const sigma = arm.sigma * (1 + 0.7 * (1 - dw));
    const off = rndGauss() * sigma;           // + = toward the inner (dust-lane) edge
    const x = p.x + p.nx * off;
    const y = p.y + p.ny * off;
    const z = rndGauss() * youngScaleHeightKpc(p.r) * 1.2 + midplaneKpc(x, y);
    // Cross-arm age gradient — density-wave fingerprint, faded where the arms
    // are transient (Funakoshi+ 2026).
    const blueness = smoothstep(-1.3, 1.1, off / sigma);
    const g = grad * dw;
    const tint = g > 0.02
      ? lerpRGB(COL_ARM_OLD, COL_ARM_YOUNG, 0.5 + g * (blueness - 0.5))
      : COL_ARM_MID;
    const tintMixed = lerpRGB(COL_ARM_MID, tint, Math.max(dw, 0.35));
    const size = (0.22 + 0.32 * rnd()) * (1 + 0.25 * (1 - dw));
    glow.push(place(x, y, z, size, tintMixed, (0.07 + 0.08 * rnd()) * Math.sqrt(arm.weight), puffCell()));
  }

  // ── Inter-arm haze: exponential thin + thick disc, warm ──
  const nInter = Math.round(counts.interArm * spriteScale);
  for (let i = 0; i < nInter; i++) {
    // r ~ r·exp(−r/Rd) (gamma k=2), truncated
    let r = 0;
    do { r = -DISC_SCALE_LENGTH_KPC * Math.log(rnd() * rnd()); } while (r < 1.0 || r > 15.5);
    const phi = rnd() * 2 * Math.PI;
    const x = r * Math.cos(phi); const y = r * Math.sin(phi);
    const thick = rnd() < 0.3;
    const hz = thick ? thickDiscScaleHeightKpc(r) : thinDiscScaleHeightKpc(r);
    const z = rndGauss() * hz * 0.7 + midplaneKpc(x, y);
    const col = lerpRGB(COL_THICK, COL_INTERARM, rnd() * 0.5);
    glow.push(place(x, y, z, 0.5 + 0.7 * rnd(), col, (thick ? 0.025 : 0.035) + 0.04 * rnd(), CELL.glowSoft));
  }

  // ── HII / OB knots: bright, saturated, on arm centerlines ──
  const nKnots = Math.round(counts.knots * spriteScale);
  for (let i = 0; i < nKnots; i++) {
    const k = pickArm();
    const p = armSample(k);
    const off = rndGauss() * 0.18 + 0.12; // just downstream of the dust lane
    const x = p.x + p.nx * off;
    const y = p.y + p.ny * off;
    const z = rndGauss() * youngScaleHeightKpc(p.r) + midplaneKpc(x, y);
    const hii = rnd() < 0.6;
    glow.push(place(x, y, z, 0.07 + 0.12 * rnd(), hii ? COL_HII : COL_OB, 0.30 + 0.30 * rnd(), CELL.hii));
  }

  // ── Dust: arm inner-edge lanes (no dust over the bar — B1) ──
  const dustArms = ARMS.map((a, k) => (a.dust ? k : -1)).filter((k) => k >= 0);
  const nDustArm = Math.round(counts.dustArm * spriteScale);
  for (let i = 0, guard = 0; i < nDustArm && guard < nDustArm * 6; guard++) {
    const k = dustArms[Math.floor(rnd() * dustArms.length)];
    const p = armSample(k);
    if (p.r < 3.4 || p.r > 14) { continue; }
    const off = DUST_LANE_INWARD_KPC + rndGauss() * 0.09;
    const x = p.x + p.nx * off;
    const y = p.y + p.ny * off;
    if (inBarZone(x, y)) { continue; }
    // Dust sits in a thinner layer than the young stars it shadows.
    const z = rndGauss() * youngScaleHeightKpc(p.r) * 0.7 + midplaneKpc(x, y);
    const fade = densityWaveStrength(p.r) * 0.5 + 0.5; // outer lanes patchier/fainter
    dust.push(place(x, y, z, 0.18 + 0.32 * rnd(), COL_INTERARM, (0.18 + 0.22 * rnd()) * fade, dustCell()));
    i++;
  }

  return { dust, glow };
}

// ── Debug overlay data (v2 galactocentric kpc polylines) ───────────────────────
/** Galactocentric (kpc) → world AU via the live calibration (debug overlay). */
export function galToWorld(xk: number, yk: number, hk: number): import("@wwtelescope/engine").Vector3d {
  const { phase, flip } = calib();
  return mapCore(xk, yk, hk, flip, Math.cos(phase), Math.sin(phase), obliquityRad());
}

/** Arm centerlines as galactocentric (kpc) polylines [x, y, z] (z = warped mid-plane). */
export function armCenterlines(): number[][][] {
  return ARMS.map((arm) => {
    const poly = armPolyline(arm);
    const step = Math.max(1, Math.floor(poly.length / 160));
    const line: number[][] = [];
    for (let i = 0; i < poly.length; i += step) {
      line.push([poly[i].x, poly[i].y, midplaneKpc(poly[i].x, poly[i].y)]);
    }
    return line;
  });
}

/** Bar outline (closed rectangle) as a galactocentric (kpc) polyline. */
export function barOutline(): number[][] {
  const c = Math.cos(BAR_PA_RAD); const s = Math.sin(BAR_PA_RAD);
  const hl = BAR_HALF_LEN_KPC; const hw = BAR_HALF_WID_KPC;
  const corners: number[][] = [[hl, hw], [-hl, hw], [-hl, -hw], [hl, -hw], [hl, hw]];
  return corners.map(([x, y]) => [x * c - y * s, x * s + y * c]);
}

/** Sun marker position (galactocentric kpc): the Sun sits at (-R0, 0). */
export function sunMarker(): number[] {
  return [-R0_MODEL_KPC, 0];
}
