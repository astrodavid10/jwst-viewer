// ── GalaxyModel ──────────────────────────────────────────────────────────────
// The physical Milky Way model every Galaxy3D layer shares: spiral arms, bar,
// disc flare, warp and the "Great Wave" corrugation. Placement code (slices,
// sprites, star field, volume) asks THIS module where the mid-plane is and how
// thick the disc is, so all layers bend and flare together.
// (GALAXY3D_DR4_PROPOSAL.md P1/P2.)
//
// Frame ("v2 galactocentric", kpc): x points from the Sun toward the Galactic
// Centre and beyond, y toward Galactic longitude l = 90° (the direction of
// Galactic rotation), z toward the North Galactic Pole. The Sun sits at
// (−R0, 0, 0). Verified 2026-12-11 against the engine's own RA/Dec → world
// transform: in galaxy-frame.ts's plane coords a = +y, b = −x, h = +z exactly
// (to 0.001), so galaxyPlaneToWorld(y, −x, z) is the true galactic frame.
//
// Reid-style azimuth β (degrees): 0 toward the Sun as seen from the GC,
// increasing in the direction of rotation. φ (polar angle of (x, y)) = π − β.
//
// Sources:
//   Arms: Reid et al. 2019 (ApJ 885, 131) Table 2 maser fits, R scaled to the
//     frame's R0 = 8.2 kpc, used verbatim over each arm's maser-constrained β
//     range. Outside that range each arm is continued with a single pitch fitted
//     to the arm ridges of the ESA/Gaia 2025 texture the user sees (fit:
//     scratch tools, 2026-12-11), so sprites sit on the texture's arms. The
//     Local Arm is extended to ~8 kpc long (Gaia Collab., Drimmel+ 2023).
//   Bar: angle 27° (near end at l > 0; current estimates 25° ± 5°), dynamical
//     half-length 3.5 kpc + a faint "long bar" to 5 kpc (Lucey+ 2023;
//     Jiménez-Arranz+ 2026).
//   Young-disc flare: h_z(R) = 75 pc · exp[(R − R0)/3.5 kpc]
//     (Poggio, Drimmel+ 2026, young giants; used by the DR4 vertex-deviation
//     paper, Funakoshi+ 2026).
//   Warp: line of nodes ≈ 17° ahead of the Sun (Chen+ 2019), twisting forward
//     with radius (Dehnen+ 2023); up toward l ≈ 90°, down toward l ≈ 270°;
//     onset ~9 kpc, ~0.7 kpc at R = 14 kpc (Poggio+ 2025).
//   Great Wave: 150–200 pc corrugation, ~3 kpc radial width, in the outer disc
//     beyond the Sun (Poggio+ 2025). SCHEMATIC placement — see greatWaveKpc.
//   Density waves vs transient arms: arms at R ≈ 7–9.5 kpc behave like density
//     waves, beyond ~10 kpc like dynamic/transient arms (Funakoshi+ 2026, first
//     Gaia DR4 arm paper) → densityWaveStrength(R).

export const R0_MODEL_KPC = 8.2;
const D2R = Math.PI / 180;

// ── Bar ────────────────────────────────────────────────────────────────────────
/** Bar major-axis angle (rad) in the v2 frame; the near end is at φ = BAR_PA + π. */
export const BAR_PA_RAD = -27 * D2R;
export const BAR_HALF_LEN_KPC = 3.5;
export const LONG_BAR_HALF_LEN_KPC = 5.0;
export const BAR_HALF_WID_KPC = 1.0;

// ── Spiral arms ────────────────────────────────────────────────────────────────
export interface ArmDef {
  name: string;
  /** Reid 2019: maser-constrained β range (deg), kink β, kink R (kpc), pitch below/above kink (deg). */
  b0: number; b1: number; bk: number; rk: number; psiLt: number; psiGt: number;
  /** Fitted continuation pitches (deg): inward past b1, outward past b0. null = no continuation. */
  pitchIn: number | null; pitchOut: number | null;
  /** Radial extent of the drawn arm (kpc). */
  rIn: number; rOut: number;
  /** Relative prominence and stellar half-width (kpc). */
  weight: number; sigma: number;
  /** Whether the arm carries a dust lane. */
  dust: boolean;
}

const SC = R0_MODEL_KPC / 8.15; // Reid 2019 used R0 = 8.15

export const ARMS: ArmDef[] = [
  { name: "Perseus", b0: -23, b1: 115, bk: 40, rk: 8.87 * SC, psiLt: 10.3, psiGt: 8.7, pitchIn: 17.0, pitchOut: 14.0, rIn: 3.6, rOut: 16.5, weight: 1.0, sigma: 0.45, dust: true },
  { name: "Sagittarius–Carina", b0: 2, b1: 97, bk: 24, rk: 6.04 * SC, psiLt: 17.1, psiGt: 1.0, pitchIn: 5.0, pitchOut: 13.5, rIn: 4.3, rOut: 16.5, weight: 1.0, sigma: 0.42, dust: true },
  { name: "Scutum–Centaurus", b0: 0, b1: 104, bk: 23, rk: 4.91 * SC, psiLt: 14.1, psiGt: 12.1, pitchIn: 6.5, pitchOut: 12.0, rIn: 3.6, rOut: 16.5, weight: 0.85, sigma: 0.42, dust: true },
  { name: "Norma–Outer", b0: -6, b1: 54, bk: 18, rk: 4.46 * SC, psiLt: -1.0, psiGt: 19.5, pitchIn: 20.0, pitchOut: 10.5, rIn: 3.6, rOut: 16.5, weight: 0.85, sigma: 0.45, dust: true },
  // Local (Orion) Arm: Reid pitch, extended to ~8 kpc long (Drimmel+ 2023).
  { name: "Local", b0: -30, b1: 45, bk: 9, rk: 8.26 * SC, psiLt: 11.4, psiGt: 11.4, pitchIn: null, pitchOut: null, rIn: 0, rOut: 99, weight: 0.5, sigma: 0.32, dust: false },
];

/** One sampled point along an arm centerline. */
export interface ArmPoint { r: number; betaDeg: number; x: number; y: number; s: number; }

function reidR(arm: ArmDef, betaDeg: number): number {
  const psi = (betaDeg < arm.bk ? arm.psiLt : arm.psiGt) * D2R;
  return arm.rk * Math.exp(-(betaDeg - arm.bk) * D2R * Math.tan(psi));
}

/** Point in the v2 frame from (R, β). */
export function betaToXY(r: number, betaDeg: number): [number, number] {
  const phi = Math.PI - betaDeg * D2R;
  return [r * Math.cos(phi), r * Math.sin(phi)];
}

const armCache = new Map<string, ArmPoint[]>();

/** Arm centerline from outer to inner end, sampled every 0.5° of β; s = cumulative arc length (kpc). */
export function armPolyline(arm: ArmDef): ArmPoint[] {
  const hit = armCache.get(arm.name);
  if (hit) { return hit; }
  const pts: { r: number; b: number }[] = [];
  // Outward continuation (β < b0).
  if (arm.pitchOut !== null) {
    const r0 = reidR(arm, arm.b0);
    const tan = Math.tan(arm.pitchOut * D2R);
    const outer: { r: number; b: number }[] = [];
    for (let b = arm.b0 - 0.5; ; b -= 0.5) {
      const r = r0 * Math.exp(-(b - arm.b0) * D2R * tan);
      if (r > arm.rOut || outer.length > 4000) { break; }
      outer.push({ r, b });
    }
    outer.reverse();
    pts.push(...outer);
  }
  for (let b = arm.b0; b <= arm.b1 + 1e-6; b += 0.5) { pts.push({ r: reidR(arm, b), b }); }
  if (arm.pitchIn !== null) {
    const r1 = reidR(arm, arm.b1);
    const tan = Math.tan(arm.pitchIn * D2R);
    for (let b = arm.b1 + 0.5; ; b += 0.5) {
      const r = r1 * Math.exp(-(b - arm.b1) * D2R * tan);
      if (r < arm.rIn || pts.length > 8000) { break; }
      pts.push({ r, b });
    }
  }
  const out: ArmPoint[] = [];
  let s = 0;
  let px = 0; let py = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x, y] = betaToXY(pts[i].r, pts[i].b);
    if (i > 0) { s += Math.hypot(x - px, y - py); }
    out.push({ r: pts[i].r, betaDeg: pts[i].b, x, y, s });
    px = x; py = y;
  }
  armCache.set(arm.name, out);
  return out;
}

/** Interpolated arm point at arc length s ∈ [0, total], plus the unit inward normal (toward the concave side). */
export function armAt(poly: ArmPoint[], s: number): { x: number; y: number; r: number; nx: number; ny: number } {
  let lo = 0; let hi = poly.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (poly[mid].s < s) { lo = mid; } else { hi = mid; }
  }
  const a = poly[lo]; const b = poly[hi];
  const t = b.s > a.s ? (s - a.s) / (b.s - a.s) : 0;
  const x = a.x + (b.x - a.x) * t;
  const y = a.y + (b.y - a.y) * t;
  // Tangent → normal; pick the one pointing toward smaller R (concave/inner edge).
  let tx = b.x - a.x; let ty = b.y - a.y;
  const tl = Math.hypot(tx, ty) || 1; tx /= tl; ty /= tl;
  let nx = -ty; let ny = tx;
  if (nx * x + ny * y > 0) { nx = -nx; ny = -ny; }
  return { x, y, r: Math.hypot(x, y), nx, ny };
}

// ── Vertical structure ─────────────────────────────────────────────────────────
/** Young-population (arms, OB, HII, Cepheids) scale height, kpc. Exponential flare, capped. */
export function youngScaleHeightKpc(r: number): number {
  return Math.min(0.6, 0.075 * Math.exp((r - R0_MODEL_KPC) / 3.5));
}
/** Old thin-disc scale height, kpc (milder flare beyond ~9 kpc). */
export function thinDiscScaleHeightKpc(r: number): number {
  return 0.30 * (r > 9 ? Math.exp((r - 9) / 7) : 1);
}
/** Thick-disc scale height, kpc. */
export function thickDiscScaleHeightKpc(r: number): number {
  return 0.90 * (r > 10 ? Math.exp((r - 10) / 9) : 1);
}

function warpKnobs(): { warp: number; wave: number } {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const w = (typeof window !== "undefined" ? window : {}) as any;
  return {
    warp: typeof w.__gxWarp === "number" ? w.__gxWarp : 1,
    wave: typeof w.__gxGreatWave === "number" ? w.__gxGreatWave : 1,
  };
}

/**
 * Warp displacement of the mid-plane (kpc, + = toward the NGP) at
 * galactocentric radius r and Reid azimuth β.
 */
export function warpKpc(r: number, betaDeg: number): number {
  if (r <= 9) { return 0; }
  const amp = 0.7 * Math.pow((r - 9) / 5, 1.5);
  const nodes = 17 + 4 * Math.max(0, r - 12); // line of nodes twists forward with R
  return amp * Math.sin((betaDeg - nodes) * D2R);
}

/**
 * "Great Wave" corrugation (kpc) on top of the warp: a ~170 pc ripple about
 * 3 kpc wide, in the outer disc beyond the Sun toward the second quadrant.
 * Amplitude and width follow Poggio+ 2025; the exact azimuthal placement is
 * schematic (their Cepheid map), so it is kept modest.
 */
export function greatWaveKpc(r: number, betaDeg: number): number {
  const radial = Math.exp(-Math.pow((r - 11.5) / 1.5, 2));
  if (radial < 1e-3) { return 0; }
  const az = Math.exp(-Math.pow((betaDeg - 25) / 55, 2));
  return 0.17 * radial * az;
}

/** Mid-plane height (kpc) at a v2-frame point: warp + Great Wave (live knobs __gxWarp / __gxGreatWave). */
export function midplaneKpc(x: number, y: number): number {
  const r = Math.hypot(x, y);
  if (r <= 9) { return 0; }
  const betaDeg = (Math.PI - Math.atan2(y, x)) / D2R;
  const k = warpKnobs();
  return k.warp * warpKpc(r, betaDeg) + k.wave * greatWaveKpc(r, betaDeg);
}

/**
 * Density-wave strength 0..1: full inside ~9.5 kpc, fading to 0 by ~11 kpc
 * where Gaia DR4 kinematics show transient, dynamic arms instead.
 */
export function densityWaveStrength(r: number): number {
  const t = Math.max(0, Math.min(1, (r - 9.5) / 1.5));
  return 1 - t * t * (3 - 2 * t);
}

// ── Plane-frame helpers (galaxy-frame.ts coords: a = y, b = −x) ────────────────
/** v2 (x, y) → galaxy-frame plane (a, b) in kpc. */
export function v2ToPlane(x: number, y: number): [number, number] {
  return [y, -x];
}
/** galaxy-frame plane (a, b) → v2 (x, y) in kpc. */
export function planeToV2(a: number, b: number): [number, number] {
  return [-b, a];
}

// ── Heliocentric galactic (l, b, d) → v2 frame ─────────────────────────────────
/** Galactic longitude/latitude (deg) + distance (kpc) → v2 galactocentric (x, y, z) kpc. */
export function galacticToV2(lDeg: number, bDeg: number, dKpc: number): [number, number, number] {
  const l = lDeg * D2R; const b = bDeg * D2R;
  const xh = dKpc * Math.cos(b) * Math.cos(l);
  const yh = dKpc * Math.cos(b) * Math.sin(l);
  const zh = dKpc * Math.sin(b);
  return [xh - R0_MODEL_KPC, yh, zh];
}
