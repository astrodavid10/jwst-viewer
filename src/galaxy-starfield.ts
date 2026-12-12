// ── GalaxyStarfield ──────────────────────────────────────────────────────────
// GALAXY3D_DR4_PROPOSAL.md P7: a "made of stars" sparkle layer — 36k (desktop)
// / 8k (mobile) procedural stars sampled from the galaxy-model.ts density
// model and coloured by population, so the smooth slices/volume read as a
// stellar system up close. Drawn by galaxy-tracers.ts in the same point pass
// as the real Gaia DR4 stars (shared shader + layout), below them.
//
//   population      share  colour            geometry
//   young arm stars  28 %  blue-white        along the P2 arm polylines, σ ≈ arm
//                                            width, z ~ young flare, warped
//   thin disc        36 %  yellow-white      exponential disc (Rd 2.6 kpc), flared
//   bulge / bar      20 %  orange            boxy/peanut ellipsoid along the 27° bar
//   thick disc       10 %  orange-yellow     Rd 2.2 kpc, hz 0.9 kpc
//   stellar halo      6 %  faint red         ρ ∝ r^-3.5 (2–40 kpc), q = 0.7
//
// Full tier only (the lite tier stays a flat quad + the real DR4 stars).

import {
  ARMS, BAR_PA_RAD, armAt, armPolyline, densityWaveStrength, midplaneKpc,
  thickDiscScaleHeightKpc, thinDiscScaleHeightKpc, youngScaleHeightKpc,
} from "./galaxy-model";
import { galToWorld, mulberry32 } from "./galaxy-structure";

export const STARFIELD_STRIDE = 20; // pos f32×3, rgba8, size f32 (galaxy-tracers layout)

type RGB = [number, number, number];
const COL_YOUNG: RGB = [0.62, 0.78, 1.0];
const COL_YOUNG_HOT: RGB = [0.78, 0.88, 1.0];
const COL_THIN: RGB = [1.0, 0.95, 0.84];
const COL_BULGE: RGB = [1.0, 0.72, 0.42];
const COL_THICK: RGB = [1.0, 0.84, 0.6];
const COL_HALO: RGB = [1.0, 0.6, 0.45];

export function buildStarfield(mobile: boolean): { bytes: ArrayBuffer; n: number } {
  const total = mobile ? 8000 : 36000;
  const rnd = mulberry32(0x5eed57a);
  const gauss = (): number => {
    let u = 0; let v = 0;
    while (u === 0) { u = rnd(); }
    while (v === 0) { v = rnd(); }
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  // sech² variate with scale height h: h · atanh(2u − 1)
  const sech2 = (h: number): number => { const u = Math.min(0.999, Math.max(0.001, rnd())); return h * Math.atanh(2 * u - 1); };

  const out = new ArrayBuffer(total * STARFIELD_STRIDE);
  const f32 = new Float32Array(out);
  const u8 = new Uint8Array(out);
  let k = 0;
  const put = (x: number, y: number, z: number, col: RGB, alpha: number, size: number): void => {
    if (k >= total) { return; }
    const p = galToWorld(x, y, z);
    const fo = k * (STARFIELD_STRIDE / 4);
    f32[fo] = p.x; f32[fo + 1] = p.y; f32[fo + 2] = p.z;
    const bo = k * STARFIELD_STRIDE + 12;
    // Per-star colour jitter so the field sparkles rather than reading as flat tint.
    const j = 0.9 + 0.2 * rnd();
    u8[bo] = Math.round(Math.min(1, col[0] * j) * 255);
    u8[bo + 1] = Math.round(Math.min(1, col[1] * j) * 255);
    u8[bo + 2] = Math.round(Math.min(1, col[2] * j) * 255);
    u8[bo + 3] = Math.round(Math.min(1, alpha) * 255);
    f32[fo + 4] = size;
    k++;
  };
  // Brightness: a steep luminance function — most stars faint, a few bright.
  const lumPick = (): number => Math.pow(rnd(), 3);

  // ── Young arm stars ──
  const nYoung = Math.round(total * 0.28);
  const polys = ARMS.map((arm) => armPolyline(arm));
  const weights = polys.map((p, i) => ARMS[i].weight * p[p.length - 1].s);
  const wSum = weights.reduce((a, b) => a + b, 0);
  for (let made = 0, guard = 0; made < nYoung && guard < nYoung * 20; guard++) {
    let pick = rnd() * wSum; let ai = 0;
    while (ai < weights.length - 1 && pick > weights[ai]) { pick -= weights[ai]; ai++; }
    const poly = polys[ai];
    const at = armAt(poly, rnd() * poly[poly.length - 1].s);
    if (rnd() > Math.exp(-Math.max(0, at.r - 4) / 4.7)) { continue; }
    const dw = densityWaveStrength(at.r);
    const off = gauss() * ARMS[ai].sigma * (1 + 0.7 * (1 - dw));
    const x = at.x + at.nx * off;
    const y = at.y + at.ny * off;
    const z = sech2(youngScaleHeightKpc(at.r)) + midplaneKpc(x, y);
    const l = lumPick();
    put(x, y, z, l > 0.5 ? COL_YOUNG_HOT : COL_YOUNG, 0.45 + 0.5 * l, 1.1 + 1.6 * l);
    made++;
  }

  // ── Thin disc ── (gamma-2 radial: r = −Rd·ln(u1·u2) ⇒ exponential surface density)
  const nThin = Math.round(total * 0.36);
  for (let i = 0; i < nThin; i++) {
    const r = -2.6 * Math.log(Math.max(1e-6, rnd() * rnd()));
    if (r < 1.5 || r > 17) { i--; continue; }
    const ph = rnd() * 2 * Math.PI;
    const x = r * Math.cos(ph); const y = r * Math.sin(ph);
    const hz = r > 9 ? thinDiscScaleHeightKpc(r) : 0.3;
    const z = sech2(hz) + midplaneKpc(x, y);
    const l = lumPick();
    put(x, y, z, COL_THIN, 0.3 + 0.45 * l, 0.9 + 1.2 * l);
  }

  // ── Bulge / bar: boxy-peanut ellipsoid along the bar ──
  const nBulge = Math.round(total * 0.2);
  const cB = Math.cos(BAR_PA_RAD); const sB = Math.sin(BAR_PA_RAD);
  for (let i = 0; i < nBulge; i++) {
    const along = gauss() * 1.35;
    const across = gauss() * 0.55;
    let z = gauss() * 0.42;
    z *= 1 + 0.45 * Math.min(1, Math.abs(along) / 1.6); // X / peanut flaring
    const x = along * cB - across * sB;
    const y = along * sB + across * cB;
    const l = lumPick();
    put(x, y, z, COL_BULGE, 0.3 + 0.45 * l, 0.9 + 1.3 * l);
  }

  // ── Thick disc ──
  const nThick = Math.round(total * 0.1);
  for (let i = 0; i < nThick; i++) {
    const r = -2.2 * Math.log(Math.max(1e-6, rnd() * rnd()));
    if (r < 1 || r > 16) { i--; continue; }
    const ph = rnd() * 2 * Math.PI;
    const x = r * Math.cos(ph); const y = r * Math.sin(ph);
    const hz = r > 10 ? thickDiscScaleHeightKpc(r) : 0.9;
    const z = sech2(hz) + midplaneKpc(x, y);
    const l = lumPick();
    put(x, y, z, COL_THICK, 0.22 + 0.35 * l, 0.9 + 1.0 * l);
  }

  // ── Stellar halo: ρ ∝ r^-3.5 on 2–40 kpc (inverse-CDF on r^-1.5), flattened q = 0.7 ──
  while (k < total) {
    const a = Math.pow(2, -1.5); const b = Math.pow(40, -1.5);
    const r = Math.pow(a + rnd() * (b - a), -1 / 1.5);
    const u = rnd() * 2 - 1; const t = rnd() * 2 * Math.PI;
    const s = Math.sqrt(1 - u * u);
    const l = lumPick();
    put(r * s * Math.cos(t), r * s * Math.sin(t), r * u * 0.7, COL_HALO, 0.18 + 0.3 * l, 0.9 + 0.9 * l);
  }
  return { bytes: out, n: k };
}
