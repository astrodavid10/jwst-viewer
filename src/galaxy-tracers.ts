// ── GalaxyTracers ────────────────────────────────────────────────────────────
// Real Gaia DR4 stars at their true 3D positions, drawn as a faint, always-on
// point layer in 3D mode (GALAXY3D_DR4_PROPOSAL.md P4 + P8):
//   1 classical Cepheids  — trace the spiral arms and the warp (young, ~100 Myr)
//   2 Mira variables      — trace the bar/bulge (old)
//   3 RR Lyrae            — trace the stellar halo and the Sagittarius stream (> 9 Gyr)
//   4 globular clusters   — the halo's skeleton
//   5 LMC members, 6 SMC members — the Magellanic Clouds, star by star
//   7 RR Lyrae of the Sagittarius dwarf and its stream (tinted orange)
// Baked offline by tools/bake-dr4-tracers.py into public/gaia-dr4-tracers.bin
// (heliocentric galactic XYZ, 10 pc units). Works on every quality tier
// (≤ ~100k points, one draw call), the lite tier included.
//
// Drawn from wwt-hacks.ts:drawGalaxyImage right after the galaxy ensemble, so
// it shares the Milky Way zoom fade and renders under the JWST markers.
//
// The P7 procedural star field (galaxy-starfield.ts, full tier only) shares
// this shader and is drawn first, under the real stars.
//
// Knobs (?debug=1 not required): window.__gxTracers = 0..2 (opacity ×, 0 hides),
// window.__gxStars = 0..2 (P7 star field opacity ×, 0 hides),
// window.__gxTracerTypes = [1,2,3,4,5,6,7] (which tracer types to show).

import * as Engine from "@wwtelescope/engine";
import { galaxyPlaneToWorld, obliquityRad } from "./galaxy-frame";
import { R0_MODEL_KPC } from "./galaxy-model";
import { DEBUG } from "./debug";
import { GALAXY_LITE } from "./quality";
import { buildStarfield } from "./galaxy-starfield";

const TRACER_URL = "gaia-dr4-tracers.bin";
const RECORD_BYTES = 8;
// Base opacity: "always on at low opacity" (user decision 2026-12-11).
const BASE_ALPHA = 0.32;
const STAR_ALPHA = 0.42;

// Per-type look: rgb 0..1, CSS-px point size, alpha multiplier.
const TYPE_STYLE: Record<number, { rgb: [number, number, number]; size: number; alpha: number }> = {
  1: { rgb: [0.55, 0.85, 1.0], size: 2.4, alpha: 1.0 },   // Cepheids — young, blue-white
  2: { rgb: [1.0, 0.55, 0.35], size: 2.2, alpha: 0.9 },   // Miras — cool red giants
  3: { rgb: [1.0, 0.88, 0.62], size: 1.6, alpha: 0.6 },   // RR Lyrae — old, warm
  4: { rgb: [1.0, 0.93, 0.78], size: 4.0, alpha: 1.0 },   // globular clusters
  5: { rgb: [0.92, 0.9, 1.0], size: 1.4, alpha: 0.55 },   // LMC members
  6: { rgb: [0.92, 0.9, 1.0], size: 1.4, alpha: 0.55 },   // SMC members
  7: { rgb: [1.0, 0.62, 0.3], size: 1.9, alpha: 0.9 },    // RR Lyrae in the Sagittarius dwarf + stream
};

const IS_COARSE_POINTER = (typeof window !== "undefined")
  && typeof window.matchMedia === "function"
  && window.matchMedia("(pointer: coarse)").matches;

const VERT_SRC = `\
attribute vec3 aPos;
attribute vec4 aColor;
attribute float aSize;
uniform mat4 uMVMatrix;
uniform mat4 uPMatrix;
uniform float uPixelScale;
uniform vec2 uNearFade;
varying vec4 vColor;
void main() {
  vec4 eye = uMVMatrix * vec4(aPos, 1.0);
  gl_Position = uPMatrix * eye;
  gl_PointSize = aSize * uPixelScale;
  // Points within ~1–3 kpc of the camera fade out (no blizzard when inside the disc).
  vColor = vec4(aColor.rgb, aColor.a * smoothstep(uNearFade.x, uNearFade.y, length(eye.xyz)));
}
`;

// Soft round point; premultiplied for screen-style compositing.
const FRAG_SRC = `\
precision mediump float;
varying vec4 vColor;
uniform float uOpacity;
void main() {
  vec2 d = gl_PointCoord - 0.5;
  float r2 = dot(d, d) * 4.0;
  if (r2 > 1.0) discard;
  float a = vColor.a * uOpacity * (1.0 - r2) * (1.0 - r2);
  gl_FragColor = vec4(vColor.rgb * a, a);
}
`;

interface TracerData { buf: ArrayBuffer; count: number; types: Uint8Array; }

let data: TracerData | null = null;
let loading = false;
let loadFailed = false;
let typeCounts: Record<number, number> = {};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let gl: any = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prog: any = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let vbo: any = null;
let uploaded = false;
let uploadedMask = "";
let drawCount = 0;
let aPos = -1; let aColor = -1; let aSize = -1;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let uMV: any = null; let uProj: any = null; let uOpacity: any = null; let uPixelScale: any = null; let uNearFade: any = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let starVbo: any = null;
let starCount = -1; // -1 = not built
const KPC_AU = 2.0626e8;

/** Start fetching the tracer binary (idempotent). Call during 2D idle time. */
export function prefetchGalaxyTracers(): void {
  if (data || loading || loadFailed || typeof fetch === "undefined") { return; }
  loading = true;
  fetch(new URL(TRACER_URL, document.baseURI).href)
    .then((r) => { if (!r.ok) { throw new Error(`HTTP ${r.status}`); } return r.arrayBuffer(); })
    .then((buf) => { data = parse(buf); loading = false; })
    .catch((e) => {
      loading = false; loadFailed = true;
      // eslint-disable-next-line no-console
      console.warn("[GalaxyTracers] could not load Gaia DR4 tracers:", e);
    });
}

function parse(buf: ArrayBuffer): TracerData {
  const dv = new DataView(buf);
  const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (magic !== "GDR4") { throw new Error("bad tracer file"); }
  const nTypes = dv.getUint16(6, true);
  let off = 8;
  typeCounts = {};
  for (let i = 0; i < nTypes; i++) {
    typeCounts[dv.getUint8(off)] = dv.getUint32(off + 1, true);
    off += 5;
  }
  const count = Math.floor((buf.byteLength - off) / RECORD_BYTES);
  const types = new Uint8Array(count);
  for (let i = 0; i < count; i++) { types[i] = dv.getUint8(off + i * RECORD_BYTES + 6); }
  return { buf: buf.slice(off), count, types };
}

function enabledTypes(): Set<number> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const w = window as any;
  const t = Array.isArray(w.__gxTracerTypes) ? w.__gxTracerTypes : [1, 2, 3, 4, 5, 6, 7];
  return new Set<number>(t);
}

// Interleaved: pos vec3 f32 (12) + color rgba8 (4) + size f32 (4) = 20 bytes.
const STRIDE = 20;

function buildVertexBuffer(src: TracerData, show: Set<number>): { bytes: ArrayBuffer; n: number } {
  const dv = new DataView(src.buf);
  const ecl = obliquityRad();
  let n = 0;
  for (let i = 0; i < src.count; i++) { if (show.has(src.types[i])) { n++; } }
  const out = new ArrayBuffer(n * STRIDE);
  const f32 = new Float32Array(out);
  const u8 = new Uint8Array(out);
  let k = 0;
  for (let i = 0; i < src.count; i++) {
    const t = src.types[i];
    if (!show.has(t)) { continue; }
    const o = i * RECORD_BYTES;
    const x = dv.getInt16(o, true) / 100;     // kpc, toward the GC
    const y = dv.getInt16(o + 2, true) / 100; // kpc, toward l = 90°
    const z = dv.getInt16(o + 4, true) / 100; // kpc, toward the NGP
    const lum = dv.getUint8(o + 7) / 255;
    // Heliocentric galactic → galaxy-frame plane (a = Y, b = R0 − X, h = Z):
    // exact, Sun at the world origin (see galaxy-model.ts frame note).
    const p = galaxyPlaneToWorld(y, R0_MODEL_KPC - x, z, ecl);
    const st = TYPE_STYLE[t] || TYPE_STYLE[3];
    const fo = k * (STRIDE / 4);
    f32[fo] = p.x; f32[fo + 1] = p.y; f32[fo + 2] = p.z;
    const bo = k * STRIDE + 12;
    u8[bo] = Math.round(st.rgb[0] * 255);
    u8[bo + 1] = Math.round(st.rgb[1] * 255);
    u8[bo + 2] = Math.round(st.rgb[2] * 255);
    u8[bo + 3] = Math.round(Math.min(1, st.alpha * (0.7 + 0.3 * lum)) * 255);
    f32[fo + 4] = st.size * (0.85 + 0.3 * lum);
    k++;
  }
  return { bytes: out, n };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function init(ctx: any): void {
  const mk = (type: number, src: string): unknown => {
    const s = ctx.createShader(type); ctx.shaderSource(s, src); ctx.compileShader(s);
    if (!ctx.getShaderParameter(s, ctx.COMPILE_STATUS)) {
      // eslint-disable-next-line no-console
      console.error("[GalaxyTracers] shader:", ctx.getShaderInfoLog(s));
    }
    return s;
  };
  const p = ctx.createProgram();
  ctx.attachShader(p, mk(ctx.VERTEX_SHADER, VERT_SRC));
  ctx.attachShader(p, mk(ctx.FRAGMENT_SHADER, FRAG_SRC));
  ctx.linkProgram(p);
  prog = ctx.getProgramParameter(p, ctx.LINK_STATUS) ? p : null;
  aPos = ctx.getAttribLocation(p, "aPos");
  aColor = ctx.getAttribLocation(p, "aColor");
  aSize = ctx.getAttribLocation(p, "aSize");
  uMV = ctx.getUniformLocation(p, "uMVMatrix");
  uProj = ctx.getUniformLocation(p, "uPMatrix");
  uOpacity = ctx.getUniformLocation(p, "uOpacity");
  uPixelScale = ctx.getUniformLocation(p, "uPixelScale");
  uNearFade = ctx.getUniformLocation(p, "uNearFade");
  vbo = ctx.createBuffer();
  starVbo = ctx.createBuffer();
  starCount = -1;
  gl = ctx;
  uploaded = false;
  if (DEBUG) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (window as any).__gxTracerInfo = () => ({ loaded: !!data, loadFailed, typeCounts, drawCount, progOk: !!prog });
  }
}

/** Per-frame draw (3D only), sharing the Milky Way zoom-fade opacity. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function drawGalaxyTracers(renderContext: any, opacity: number): void {
  if (typeof window === "undefined" || opacity <= 0 || !renderContext || !renderContext.gl) { return; }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const w = window as any;
  const knob = typeof w.__gxTracers === "number" ? Math.max(0, w.__gxTracers) : 1;
  if (!data) { prefetchGalaxyTracers(); }
  const ctx = renderContext.gl;
  if (!prog || gl !== ctx) { init(ctx); }
  if (!prog) { return; }
  const oldArrBuf0 = ctx.getParameter(ctx.ARRAY_BUFFER_BINDING);
  if (data) {
    const show = enabledTypes();
    const mask = Array.from(show).sort().join(",");
    if (!uploaded || mask !== uploadedMask) {
      const { bytes, n } = buildVertexBuffer(data, show);
      ctx.bindBuffer(ctx.ARRAY_BUFFER, vbo);
      ctx.bufferData(ctx.ARRAY_BUFFER, bytes, ctx.STATIC_DRAW);
      drawCount = n; uploaded = true; uploadedMask = mask;
    }
  }
  const starKnob = typeof w.__gxStars === "number" ? Math.max(0, w.__gxStars) : 1;
  const wantStars = !GALAXY_LITE && starKnob > 0;
  if (wantStars && starCount < 0) {
    const mobile = w.__gxTier === "mobile" || (w.__gxTier !== "desktop" && IS_COARSE_POINTER);
    const { bytes, n } = buildStarfield(mobile);
    ctx.bindBuffer(ctx.ARRAY_BUFFER, starVbo);
    ctx.bufferData(ctx.ARRAY_BUFFER, bytes, ctx.STATIC_DRAW);
    starCount = n;
  }
  ctx.bindBuffer(ctx.ARRAY_BUFFER, oldArrBuf0);
  if (drawCount === 0 && !(wantStars && starCount > 0)) { return; }

  const oldProg = ctx.getParameter(ctx.CURRENT_PROGRAM);
  const oldArrBuf = ctx.getParameter(ctx.ARRAY_BUFFER_BINDING);
  const oldBlend = ctx.isEnabled(ctx.BLEND);
  const oldBlendSrc = ctx.getParameter(ctx.BLEND_SRC_RGB);
  const oldBlendDst = ctx.getParameter(ctx.BLEND_DST_RGB);
  const oldDepth = ctx.isEnabled(ctx.DEPTH_TEST);
  const oldDepthMask = ctx.getParameter(ctx.DEPTH_WRITEMASK);

  ctx.useProgram(prog);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mv = (Engine as any).Matrix3d.multiplyMatrix(renderContext.get_world(), renderContext.get_view());
  ctx.uniformMatrix4fv(uMV, false, mv.floatArray());
  ctx.uniformMatrix4fv(uProj, false, renderContext.get_projection().floatArray());
  // Size points in the canvas's own pixels. WWT sizes its canvas in CSS px
  // (canvas.width = parent.clientWidth), never × devicePixelRatio, so scaling
  // by DPR made every star 2-3x too big on phones. The ratio below is 1 for
  // WWT and stays right if that ever changes.
  const cv = ctx.canvas as HTMLCanvasElement;
  const backing = cv.clientWidth > 0 ? ctx.drawingBufferWidth / cv.clientWidth : 1;
  ctx.uniform1f(uPixelScale, backing);
  ctx.uniform2f(uNearFade, 1.0 * KPC_AU, 3.0 * KPC_AU);

  ctx.disableVertexAttribArray(0); ctx.disableVertexAttribArray(1);
  ctx.disableVertexAttribArray(2); ctx.disableVertexAttribArray(3);
  ctx.enableVertexAttribArray(aPos);
  ctx.enableVertexAttribArray(aColor);
  ctx.enableVertexAttribArray(aSize);
  ctx.enable(ctx.BLEND);
  ctx.blendFunc(ctx.ONE, ctx.ONE_MINUS_SRC_COLOR); // screen: never clips, order-independent
  ctx.disable(ctx.DEPTH_TEST);
  ctx.depthMask(false);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const drawSet = (buf: any, n: number, alpha: number): void => {
    if (n <= 0 || alpha <= 0) { return; }
    ctx.bindBuffer(ctx.ARRAY_BUFFER, buf);
    ctx.vertexAttribPointer(aPos, 3, ctx.FLOAT, false, STRIDE, 0);
    ctx.vertexAttribPointer(aColor, 4, ctx.UNSIGNED_BYTE, true, STRIDE, 12);
    ctx.vertexAttribPointer(aSize, 1, ctx.FLOAT, false, STRIDE, 16);
    ctx.uniform1f(uOpacity, Math.min(1, alpha));
    ctx.drawArrays(ctx.POINTS, 0, n);
  };
  if (wantStars) { drawSet(starVbo, starCount, opacity * STAR_ALPHA * starKnob); }
  if (data) { drawSet(vbo, drawCount, opacity * BASE_ALPHA * knob); }

  ctx.disableVertexAttribArray(aPos);
  ctx.disableVertexAttribArray(aColor);
  ctx.disableVertexAttribArray(aSize);
  if (oldBlend) { ctx.enable(ctx.BLEND); } else { ctx.disable(ctx.BLEND); }
  ctx.blendFunc(oldBlendSrc, oldBlendDst);
  if (oldDepth) { ctx.enable(ctx.DEPTH_TEST); } else { ctx.disable(ctx.DEPTH_TEST); }
  ctx.depthMask(oldDepthMask);
  ctx.bindBuffer(ctx.ARRAY_BUFFER, oldArrBuf);
  ctx.useProgram(oldProg);
}
