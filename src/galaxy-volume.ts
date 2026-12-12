// ── GalaxyVolume ─────────────────────────────────────────────────────────────
// GALAXY3D_DR4_PROPOSAL.md P6: a per-pixel ray-marched "separable volume"
// Milky Way (the Gaia Sky 3.9/4.0 technique, sized for the web), opt-in via
// ?galaxy=volume. Replaces the slice stack + dust sprites; the glow puffs and
// HII knots stay (drawn first, then attenuated by this pass's transmittance).
//
// Model, in the galaxy frame (a, b, h kpc; GC at the origin, Sun at b = +R0):
//   emission  j = S(a,b) · gain · sech²(Δh/hz(r)) / (2 hz)      Δh = h − mid(a,b)
//             S = the ESA/Gaia face-on texture (it already IS the face-on
//             surface brightness, so the face-on view reproduces it exactly);
//             hz(r) = the slice stack's envelope: thin disc + outer flare +
//             bulge thickening, so both renderers agree on shape.
//   dust      κ = D(a,b) · sech²(Δh/hd(r)) / (2 hd)              hd ≈ 90 pc, flared
//             (hd ≈ 130 pc: a touch thicker than the ~100 pc measured, so the
//             lane resolves at overview zooms.)
//             D = small smooth exponential disc + the texture's own dark
//             lanes (high-pass, baked once on the GPU into a 1024² map).
//             Face-on optical depth stays tiny (the texture already shows its
//             lanes, and the bar stays dust-free face-on — B1), but edge-on the
//             path through the thin layer is ~50× longer, so the classic dark
//             mid-plane lane appears and crosses the bulge (user, 2026-12-11).
//   mid(a,b)  the P1 warp + Great Wave (galaxy-model.ts, same knobs).
// Each march step integrates both sech² layers ANALYTICALLY between the
// step's end heights (tanh differences), so a 64-step ray never misses the
// 90 pc dust layer however oblique — no banding, no step-count tuning.
// Dust reddens: κ per channel ∝ (0.75, 1.0, 1.35).
//
// Output (into the HDR buffer, galaxy-hdr.ts): rgb = in-scattered light,
// a = transmittance, blended ONE, SRC_ALPHA → dst' = L + dst·T.
// Requires WebGL2 + the HDR path; galaxy3d.ts falls back to slices otherwise.
//
// Knobs: __gxVolGain (1), __gxVolDust (1), __gxVolSteps (desktop 72 / mobile 40).

import * as Engine from "@wwtelescope/engine";
import { MW_ANGLE_SCALE, UNITS_PER_KPC, galaxyPlaneToWorld, obliquityRad } from "./galaxy-frame";

const IS_COARSE_POINTER = (typeof window !== "undefined")
  && typeof window.matchMedia === "function"
  && window.matchMedia("(pointer: coarse)").matches;

const STEPS_DESKTOP = 72;
const STEPS_MOBILE = 40;
const DUST_MAP_SIZE = 1024;
const GAIN = 1.6;          // face-on brightness vs the texture (≈ the slice stack's)
const DUST_SMOOTH = 0.08;  // face-on τ of the smooth dust disc at R ~ 4 kpc
const DUST_LANES = 0.3;    // face-on τ per unit of high-pass lane strength

const QUAD_VERT = `#version 300 es
in vec2 aPos;
out vec2 vNdc;
void main() { vNdc = aPos; gl_Position = vec4(aPos, 0.0, 1.0); }
`;

// Dust-map bake: high-pass of the texture's luminance (dark lanes = local
// mean − pixel, relative), 16-tap ring at ~0.35 kpc + 8-tap at ~0.8 kpc.
const BAKE_FRAG = `#version 300 es
precision highp float;
in vec2 vNdc;
uniform sampler2D uTex;
uniform float uTexelKpcUV;
out vec4 o;
float lum(vec2 uv, float lod) { vec3 c = textureLod(uTex, uv, lod).rgb; return dot(c, vec3(0.3, 0.5, 0.2)); }
void main() {
  vec2 uv = vNdc * 0.5 + 0.5; // same UV space as the Gaia texture
  float l = lum(uv, 1.5);
  float m = 0.0;
  for (int i = 0; i < 16; i++) {
    float a = float(i) * 0.3927;
    m += lum(uv + vec2(cos(a), sin(a)) * 0.35 * uTexelKpcUV, 2.5);
  }
  for (int i = 0; i < 8; i++) {
    float a = float(i) * 0.7854 + 0.39;
    m += lum(uv + vec2(cos(a), sin(a)) * 0.8 * uTexelKpcUV, 3.5);
  }
  m /= 24.0;
  float hp = clamp((m - l) / max(m, 0.02), 0.0, 1.0);
  // Lanes only where there is a disc to hold them (no dust in the black halo).
  hp *= smoothstep(0.015, 0.08, m);
  o = vec4(hp, m, 0.0, 1.0);
}
`;

function marchFrag(steps: number): string {
  return `#version 300 es
precision highp float;
in vec2 vNdc;
uniform sampler2D uTex;
uniform sampler2D uDust;
uniform mat4 uInvProj;
uniform mat3 uEyeToGal;
uniform vec3 uCam;
uniform float uOpacity;
uniform float uGain;
uniform float uDustK;
uniform float uWarp;
uniform float uWave;
uniform float uThick;
uniform float uUnitsPerKpc;
uniform float uAngleScale;
uniform float uPixAngle;
uniform float uTexKpcPerTexel;
uniform float uSeed;
out vec4 o;

const float RMAX = 19.0;
const float HMAX = 4.5;

float midplane(vec2 p) {
  // galaxy-model.ts: v2 x = -b, y = a; beta = 180 - atan2(y, x) (deg), 0 toward the Sun.
  float r = length(p);
  if (r <= 9.0) return 0.0;
  float beta = 180.0 - degrees(atan(p.x, -p.y));
  beta = mod(beta + 180.0, 360.0) - 180.0;
  float nodes = 17.0 + 4.0 * max(0.0, r - 12.0);
  float warp = 0.7 * pow((r - 9.0) / 5.0, 1.5) * sin(radians(beta - nodes));
  float wave = 0.17 * exp(-pow((r - 11.5) / 1.5, 2.0)) * exp(-pow((beta - 25.0) / 55.0, 2.0));
  return uWarp * warp + uWave * wave;
}
float hzStars(float r) {
  float hz = 0.30 + 0.35 * max(0.0, r - 6.0) / 9.0;
  hz += 1.10 * exp(-(r * r) / (1.4 * 1.4));
  return hz * uThick;
}
float hzDust(float r) { return 0.13 * exp(max(0.0, r - 8.2) / 7.0); }
vec2 texUV(vec2 p) {
  float u = 1.0 - (p.x * uUnitsPerKpc / uAngleScale + 64.0) / 128.0;
  float v = (p.y * uUnitsPerKpc / uAngleScale + 64.0) / 128.0;
  return vec2(u, v);
}
// ∫ sech²(h/H)/(2H) ds along a segment whose height goes h0 → h1 (length ds).
float layerColumn(float h0, float h1, float H, float ds) {
  float dh = h1 - h0;
  if (abs(dh) < 1e-3 * H) {
    float x = 0.5 * (h0 + h1) / H;
    float e = exp(-2.0 * abs(x));
    return ds * (4.0 * e / ((1.0 + e) * (1.0 + e))) / (2.0 * H);
  }
  return ds * (tanh(h1 / H) - tanh(h0 / H)) / (2.0 * dh);
}
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233)) + uSeed) * 43758.5453); }

void main() {
  vec4 e = uInvProj * vec4(vNdc, 0.5, 1.0);
  vec3 eyeDir = e.xyz / e.w; // a point on this pixel's ray (camera at the eye origin)
  vec3 d = normalize(uEyeToGal * normalize(eyeDir));
  vec3 c = uCam;

  // Clip the ray to the cylinder r < RMAX and the slab |h| < HMAX.
  float t0 = 0.0, t1 = 1e9;
  float A = dot(d.xy, d.xy), B = dot(c.xy, d.xy), C = dot(c.xy, c.xy) - RMAX * RMAX;
  if (A < 1e-9) { if (C > 0.0) discard; }
  else {
    float disc = B * B - A * C;
    if (disc <= 0.0) discard;
    float s = sqrt(disc);
    t0 = max(t0, (-B - s) / A); t1 = min(t1, (-B + s) / A);
  }
  if (abs(d.z) < 1e-6) { if (abs(c.z) > HMAX) discard; }
  else {
    float ta = (-HMAX - c.z) / d.z, tb = (HMAX - c.z) / d.z;
    t0 = max(t0, min(ta, tb)); t1 = min(t1, max(ta, tb));
  }
  if (t1 <= t0) discard;

  float ds = (t1 - t0) / float(${steps});
  float t = t0 + ds * hash(vNdc * 913.7);
  vec3 L = vec3(0.0);
  vec3 T = vec3(1.0);
  const vec3 RED = vec3(0.75, 1.0, 1.35);
  vec3 prev = c + d * (t - ds);
  float prevDh = 0.0;
  bool first = true;
  for (int i = 0; i < ${steps}; i++) {
    vec3 p = c + d * t;
    float r = length(p.xy);
    float mid = midplane(p.xy);
    float dh = p.z - mid;
    if (first) { prevDh = dh - d.z * ds; first = false; }
    float hzs = hzStars(r);
    float hzd = hzDust(r);
    // Emission column through this step.
    float colS = layerColumn(prevDh, dh, hzs, ds);
    float colD = layerColumn(prevDh, dh, hzd, ds);
    vec2 uv = texUV(p.xy);
    float dist = t;
    float lod = clamp(log2(max(dist * uPixAngle, ds * 0.25) / uTexKpcPerTexel), 0.0, 8.0);
    vec3 S = max(textureLod(uTex, uv, lod).rgb - 0.02, 0.0);
    float vig = smoothstep(19.0, 15.5, r);
    // Camera-near fade (as the slices): no fog when sitting inside the disc.
    float camFade = smoothstep(1.2, 4.0, dist);
    vec3 em = S * (uGain * colS * vig * camFade);
    float lane = textureLod(uDust, uv, clamp(lod - 2.0, 0.0, 6.0)).r;
    float D = ${DUST_SMOOTH.toFixed(4)} * exp(-max(r - 4.0, 0.0) / 4.5) * smoothstep(0.6, 2.2, r)
            + ${DUST_LANES.toFixed(4)} * lane * smoothstep(2.6, 4.0, r) * smoothstep(17.0, 12.0, r);
    vec3 tau = RED * (uDustK * D * colD * vig);
    vec3 att = exp(-tau);
    // Emission and absorption share the step: light emitted inside the
    // step is attenuated by half the step's own dust on average.
    L += T * em * (0.5 + 0.5 * att);
    T *= att;
    prevDh = dh;
    t += ds;
    if (t > t1 || max(T.r, max(T.g, T.b)) < 0.01) break;
  }
  float tr = dot(T, vec3(0.2126, 0.7152, 0.0722));
  o = vec4(L * uOpacity, mix(1.0, tr, uOpacity));
}
`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let gl: any = null;
let progMarch: WebGLProgram | null = null;
let progBake: WebGLProgram | null = null;
let marchSteps = 0;
let quadVbo: WebGLBuffer | null = null;
let dustTex: WebGLTexture | null = null;
let dustFb: WebGLFramebuffer | null = null;
let dustBakedFor: unknown = null;
let failed = false;
let seed = 0;

function knob(name: string, def: number): number {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const v = (window as any)[name];
  return typeof v === "number" && isFinite(v) ? v : def;
}

function compile(ctx: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram | null {
  const mk = (type: number, src: string): WebGLShader | null => {
    const s = ctx.createShader(type);
    if (!s) { return null; }
    ctx.shaderSource(s, src); ctx.compileShader(s);
    if (!ctx.getShaderParameter(s, ctx.COMPILE_STATUS)) {
      // eslint-disable-next-line no-console
      console.warn("[GalaxyVolume] shader:", ctx.getShaderInfoLog(s));
      return null;
    }
    return s;
  };
  const v = mk(ctx.VERTEX_SHADER, vs); const f = mk(ctx.FRAGMENT_SHADER, fs);
  if (!v || !f) { return null; }
  const p = ctx.createProgram();
  if (!p) { return null; }
  ctx.attachShader(p, v); ctx.attachShader(p, f);
  ctx.bindAttribLocation(p, 0, "aPos");
  ctx.linkProgram(p);
  if (!ctx.getProgramParameter(p, ctx.LINK_STATUS)) {
    // eslint-disable-next-line no-console
    console.warn("[GalaxyVolume] link:", ctx.getProgramInfoLog(p));
    return null;
  }
  return p;
}

function stepsWanted(): number {
  const def = IS_COARSE_POINTER ? STEPS_MOBILE : STEPS_DESKTOP;
  return Math.round(Math.min(160, Math.max(16, knob("__gxVolSteps", def))));
}

function init(ctx: WebGL2RenderingContext): void {
  gl = ctx; failed = false; dustBakedFor = null;
  progBake = compile(ctx, QUAD_VERT, BAKE_FRAG);
  marchSteps = stepsWanted();
  progMarch = compile(ctx, QUAD_VERT, marchFrag(marchSteps));
  if (!progBake || !progMarch) { failed = true; return; }
  quadVbo = ctx.createBuffer();
  const oldBuf = ctx.getParameter(ctx.ARRAY_BUFFER_BINDING);
  ctx.bindBuffer(ctx.ARRAY_BUFFER, quadVbo);
  ctx.bufferData(ctx.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), ctx.STATIC_DRAW);
  ctx.bindBuffer(ctx.ARRAY_BUFFER, oldBuf);
  dustTex = ctx.createTexture();
  dustFb = ctx.createFramebuffer();
  const oldTex = ctx.getParameter(ctx.TEXTURE_BINDING_2D);
  ctx.bindTexture(ctx.TEXTURE_2D, dustTex);
  ctx.texImage2D(ctx.TEXTURE_2D, 0, ctx.RGBA8, DUST_MAP_SIZE, DUST_MAP_SIZE, 0, ctx.RGBA, ctx.UNSIGNED_BYTE, null);
  ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_MIN_FILTER, ctx.LINEAR_MIPMAP_LINEAR);
  ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_MAG_FILTER, ctx.LINEAR);
  ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_WRAP_S, ctx.CLAMP_TO_EDGE);
  ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_WRAP_T, ctx.CLAMP_TO_EDGE);
  ctx.bindTexture(ctx.TEXTURE_2D, oldTex);
  const oldFb = ctx.getParameter(ctx.FRAMEBUFFER_BINDING);
  ctx.bindFramebuffer(ctx.FRAMEBUFFER, dustFb);
  ctx.framebufferTexture2D(ctx.FRAMEBUFFER, ctx.COLOR_ATTACHMENT0, ctx.TEXTURE_2D, dustTex, 0);
  if (ctx.checkFramebufferStatus(ctx.FRAMEBUFFER) !== ctx.FRAMEBUFFER_COMPLETE) { failed = true; }
  ctx.bindFramebuffer(ctx.FRAMEBUFFER, oldFb);
}

function drawQuad(ctx: WebGL2RenderingContext): void {
  ctx.bindBuffer(ctx.ARRAY_BUFFER, quadVbo);
  ctx.enableVertexAttribArray(0);
  ctx.vertexAttribPointer(0, 2, ctx.FLOAT, false, 8, 0);
  ctx.drawArrays(ctx.TRIANGLE_STRIP, 0, 4);
  ctx.disableVertexAttribArray(0);
}

function bakeDust(ctx: WebGL2RenderingContext, srcTex: WebGLTexture): void {
  if (!progBake || !dustFb || !dustTex) { return; }
  const oldFb = ctx.getParameter(ctx.FRAMEBUFFER_BINDING);
  const oldVp = ctx.getParameter(ctx.VIEWPORT);
  ctx.bindFramebuffer(ctx.FRAMEBUFFER, dustFb);
  ctx.viewport(0, 0, DUST_MAP_SIZE, DUST_MAP_SIZE);
  ctx.disable(ctx.BLEND);
  ctx.useProgram(progBake);
  ctx.activeTexture(ctx.TEXTURE0);
  ctx.bindTexture(ctx.TEXTURE_2D, srcTex);
  ctx.uniform1i(ctx.getUniformLocation(progBake, "uTex"), 0);
  // UV span of 1 kpc in the texture (the quad spans 128·MW_ANGLE_SCALE units).
  ctx.uniform1f(ctx.getUniformLocation(progBake, "uTexelKpcUV"), UNITS_PER_KPC / (128 * MW_ANGLE_SCALE));
  drawQuad(ctx);
  ctx.bindTexture(ctx.TEXTURE_2D, dustTex);
  ctx.generateMipmap(ctx.TEXTURE_2D);
  ctx.bindFramebuffer(ctx.FRAMEBUFFER, oldFb);
  ctx.viewport(oldVp[0], oldVp[1], oldVp[2], oldVp[3]);
}

// ── Small column-major 4×4 helpers (double precision on the CPU) ──────────────
type M4 = number[]; // column-major, m[c*4 + r]
function mul(a: M4, b: M4): M4 {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      let s = 0;
      for (let k = 0; k < 4; k++) { s += a[k * 4 + r] * b[c * 4 + k]; }
      o[c * 4 + r] = s;
    }
  }
  return o;
}
function invert(m: M4): M4 | null {
  const inv = new Array(16);
  inv[0] = m[5] * m[10] * m[15] - m[5] * m[11] * m[14] - m[9] * m[6] * m[15] + m[9] * m[7] * m[14] + m[13] * m[6] * m[11] - m[13] * m[7] * m[10];
  inv[4] = -m[4] * m[10] * m[15] + m[4] * m[11] * m[14] + m[8] * m[6] * m[15] - m[8] * m[7] * m[14] - m[12] * m[6] * m[11] + m[12] * m[7] * m[10];
  inv[8] = m[4] * m[9] * m[15] - m[4] * m[11] * m[13] - m[8] * m[5] * m[15] + m[8] * m[7] * m[13] + m[12] * m[5] * m[11] - m[12] * m[7] * m[9];
  inv[12] = -m[4] * m[9] * m[14] + m[4] * m[10] * m[13] + m[8] * m[5] * m[14] - m[8] * m[6] * m[13] - m[12] * m[5] * m[10] + m[12] * m[6] * m[9];
  inv[1] = -m[1] * m[10] * m[15] + m[1] * m[11] * m[14] + m[9] * m[2] * m[15] - m[9] * m[3] * m[14] - m[13] * m[2] * m[11] + m[13] * m[3] * m[10];
  inv[5] = m[0] * m[10] * m[15] - m[0] * m[11] * m[14] - m[8] * m[2] * m[15] + m[8] * m[3] * m[14] + m[12] * m[2] * m[11] - m[12] * m[3] * m[10];
  inv[9] = -m[0] * m[9] * m[15] + m[0] * m[11] * m[13] + m[8] * m[1] * m[15] - m[8] * m[3] * m[13] - m[12] * m[1] * m[11] + m[12] * m[3] * m[9];
  inv[13] = m[0] * m[9] * m[14] - m[0] * m[10] * m[13] - m[8] * m[1] * m[14] + m[8] * m[2] * m[13] + m[12] * m[1] * m[10] - m[12] * m[2] * m[9];
  inv[2] = m[1] * m[6] * m[15] - m[1] * m[7] * m[14] - m[5] * m[2] * m[15] + m[5] * m[3] * m[14] + m[13] * m[2] * m[7] - m[13] * m[3] * m[6];
  inv[6] = -m[0] * m[6] * m[15] + m[0] * m[7] * m[14] + m[4] * m[2] * m[15] - m[4] * m[3] * m[14] - m[12] * m[2] * m[7] + m[12] * m[3] * m[6];
  inv[10] = m[0] * m[5] * m[15] - m[0] * m[7] * m[13] - m[4] * m[1] * m[15] + m[4] * m[3] * m[13] + m[12] * m[1] * m[7] - m[12] * m[3] * m[5];
  inv[14] = -m[0] * m[5] * m[14] + m[0] * m[6] * m[13] + m[4] * m[1] * m[14] - m[4] * m[2] * m[13] - m[12] * m[1] * m[6] + m[12] * m[2] * m[5];
  inv[3] = -m[1] * m[6] * m[11] + m[1] * m[7] * m[10] + m[5] * m[2] * m[11] - m[5] * m[3] * m[10] - m[9] * m[2] * m[7] + m[9] * m[3] * m[6];
  inv[7] = m[0] * m[6] * m[11] - m[0] * m[7] * m[10] - m[4] * m[2] * m[11] + m[4] * m[3] * m[10] + m[8] * m[2] * m[7] - m[8] * m[3] * m[6];
  inv[11] = -m[0] * m[5] * m[11] + m[0] * m[7] * m[9] + m[4] * m[1] * m[11] - m[4] * m[3] * m[9] - m[8] * m[1] * m[7] + m[8] * m[3] * m[5];
  inv[15] = m[0] * m[5] * m[10] - m[0] * m[6] * m[9] - m[4] * m[1] * m[10] + m[4] * m[2] * m[9] + m[8] * m[1] * m[6] - m[8] * m[2] * m[5];
  let det = m[0] * inv[0] + m[1] * inv[4] + m[2] * inv[8] + m[3] * inv[12];
  if (!det || !isFinite(det)) { return null; }
  det = 1 / det;
  return inv.map((v) => v * det);
}

let galToWorld: M4 | null = null;
let galToWorldEcl = NaN;
function galaxyMatrix(): M4 {
  const ecl = obliquityRad();
  if (galToWorld && Math.abs(ecl - galToWorldEcl) < 1e-9) { return galToWorld; }
  const o = galaxyPlaneToWorld(0, 0, 0, ecl);
  const ex = galaxyPlaneToWorld(1, 0, 0, ecl);
  const ey = galaxyPlaneToWorld(0, 1, 0, ecl);
  const ez = galaxyPlaneToWorld(0, 0, 1, ecl);
  galToWorld = [
    ex.x - o.x, ex.y - o.y, ex.z - o.z, 0,
    ey.x - o.x, ey.y - o.y, ey.z - o.z, 0,
    ez.x - o.x, ez.y - o.y, ez.z - o.z, 0,
    o.x, o.y, o.z, 1,
  ];
  galToWorldEcl = ecl;
  return galToWorld;
}

/**
 * View-dependent exposure (a fixed "auto-exposure" curve). A transparent disc
 * seen edge-on integrates ~L/(2·hz) ≈ 20× more light per pixel than face-on,
 * which would blow the whole disc to white and drown the dust lane. Scale
 * the galaxy's light by the camera's elevation above the plane as seen from
 * the GC: 1 at ≳ 35°, easing to 0.3 edge-on (knob __gxVolEdgeExp).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function galaxyAutoExposure(renderContext: any): number {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mv = Array.from((Engine as any).Matrix3d.multiplyMatrix(renderContext.get_world(), renderContext.get_view()).floatArray() as ArrayLike<number>);
  const inv = invert(mul(mv, galaxyMatrix()));
  if (!inv) { return 1; }
  const cx = inv[12]; const cy = inv[13]; const cz = inv[14];
  const dist = Math.hypot(cx, cy, cz);
  if (dist < 1e-6) { return 1; }
  const sinElev = Math.abs(cz) / dist;
  const floor = Math.min(1, Math.max(0.01, knob("__gxVolEdgeExp", 0.3)));
  return Math.max(floor, Math.min(1, Math.pow(sinElev / 0.57, 0.9)));
}

/** True when the volume can draw on this context (WebGL2, shaders linked). */
export function galaxyVolumeReady(ctxAny: unknown): boolean {
  if (typeof WebGL2RenderingContext === "undefined" || !(ctxAny instanceof WebGL2RenderingContext)) { return false; }
  if (gl !== ctxAny || marchSteps !== stepsWanted()) { init(ctxAny as WebGL2RenderingContext); }
  return !failed;
}

/**
 * Ray-march the galaxy into the currently bound (HDR) framebuffer.
 * `texHandle` = the Gaia face-on texture; `fade` = the MW zoom fade (scales
 * light and dust); `exposure` scales light only.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function drawGalaxyVolume(renderContext: any, texHandle: WebGLTexture, fade: number, exposure: number): void {
  const ctx = renderContext.gl as WebGL2RenderingContext;
  if (!galaxyVolumeReady(ctx) || !progMarch) { return; }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const w = window as any;

  const oldProg = ctx.getParameter(ctx.CURRENT_PROGRAM);
  const oldArrBuf = ctx.getParameter(ctx.ARRAY_BUFFER_BINDING);
  const oldActiveTex = ctx.getParameter(ctx.ACTIVE_TEXTURE);
  ctx.activeTexture(ctx.TEXTURE0);
  const oldTex0 = ctx.getParameter(ctx.TEXTURE_BINDING_2D);
  ctx.activeTexture(ctx.TEXTURE1);
  const oldTex1 = ctx.getParameter(ctx.TEXTURE_BINDING_2D);
  const oldBlend = ctx.isEnabled(ctx.BLEND);
  const oldBlendSrc = ctx.getParameter(ctx.BLEND_SRC_RGB);
  const oldBlendDst = ctx.getParameter(ctx.BLEND_DST_RGB);
  const oldDepth = ctx.isEnabled(ctx.DEPTH_TEST);
  const oldDepthMask = ctx.getParameter(ctx.DEPTH_WRITEMASK);
  const oldCull = ctx.isEnabled(ctx.CULL_FACE);

  if (dustBakedFor !== texHandle) { bakeDust(ctx, texHandle); dustBakedFor = texHandle; }

  // Camera → galaxy frame. MV and P as the GL shaders see them (column-major).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mv = Array.from((Engine as any).Matrix3d.multiplyMatrix(renderContext.get_world(), renderContext.get_view()).floatArray() as ArrayLike<number>);
  const pr = Array.from(renderContext.get_projection().floatArray() as ArrayLike<number>);
  const toEye = mul(mv, galaxyMatrix());
  const eyeToGal = invert(toEye);
  const invProj = invert(pr);
  if (eyeToGal && invProj) {
    ctx.useProgram(progMarch);
    const u = (n: string): WebGLUniformLocation | null => ctx.getUniformLocation(progMarch as WebGLProgram, n);
    ctx.uniformMatrix4fv(u("uInvProj"), false, new Float32Array(invProj));
    ctx.uniformMatrix3fv(u("uEyeToGal"), false, new Float32Array([
      eyeToGal[0], eyeToGal[1], eyeToGal[2],
      eyeToGal[4], eyeToGal[5], eyeToGal[6],
      eyeToGal[8], eyeToGal[9], eyeToGal[10],
    ]));
    ctx.uniform3f(u("uCam"), eyeToGal[12], eyeToGal[13], eyeToGal[14]);
    ctx.uniform1f(u("uOpacity"), Math.min(1, Math.max(0, fade)));
    ctx.uniform1f(u("uGain"), GAIN * Math.max(0, knob("__gxVolGain", 1)) * Math.max(0, exposure));
    ctx.uniform1f(u("uDustK"), Math.max(0, knob("__gxVolDust", 1)));
    ctx.uniform1f(u("uWarp"), typeof w.__gxWarp === "number" ? w.__gxWarp : 1);
    ctx.uniform1f(u("uWave"), typeof w.__gxGreatWave === "number" ? w.__gxGreatWave : 1);
    ctx.uniform1f(u("uThick"), typeof w.__gxThickness === "number" ? Math.max(0.05, w.__gxThickness) : 1);
    ctx.uniform1f(u("uUnitsPerKpc"), UNITS_PER_KPC);
    ctx.uniform1f(u("uAngleScale"), MW_ANGLE_SCALE);
    const vpH = (ctx.getParameter(ctx.VIEWPORT) as Int32Array)[3] || 1;
    ctx.uniform1f(u("uPixAngle"), 2 / (Math.abs(pr[5]) * vpH));
    ctx.uniform1f(u("uTexKpcPerTexel"), (128 * MW_ANGLE_SCALE / UNITS_PER_KPC) / 4096);
    seed = (seed + 0.618) % 1; // decorrelate the step jitter between redraws
    ctx.uniform1f(u("uSeed"), seed * 10);
    ctx.activeTexture(ctx.TEXTURE0);
    ctx.bindTexture(ctx.TEXTURE_2D, texHandle);
    ctx.uniform1i(u("uTex"), 0);
    ctx.activeTexture(ctx.TEXTURE1);
    ctx.bindTexture(ctx.TEXTURE_2D, dustTex);
    ctx.uniform1i(u("uDust"), 1);

    ctx.disable(ctx.DEPTH_TEST); ctx.depthMask(false); ctx.disable(ctx.CULL_FACE);
    ctx.enable(ctx.BLEND);
    // dst' = L + dst·T  (attenuate the glow puffs already in the buffer).
    ctx.blendFuncSeparate(ctx.ONE, ctx.SRC_ALPHA, ctx.ZERO, ctx.ONE);
    drawQuad(ctx);
  }

  if (oldBlend) { ctx.enable(ctx.BLEND); } else { ctx.disable(ctx.BLEND); }
  ctx.blendFunc(oldBlendSrc, oldBlendDst);
  if (oldDepth) { ctx.enable(ctx.DEPTH_TEST); } else { ctx.disable(ctx.DEPTH_TEST); }
  ctx.depthMask(oldDepthMask);
  if (oldCull) { ctx.enable(ctx.CULL_FACE); }
  ctx.activeTexture(ctx.TEXTURE1);
  ctx.bindTexture(ctx.TEXTURE_2D, oldTex1);
  ctx.activeTexture(ctx.TEXTURE0);
  ctx.bindTexture(ctx.TEXTURE_2D, oldTex0);
  ctx.activeTexture(oldActiveTex);
  ctx.bindBuffer(ctx.ARRAY_BUFFER, oldArrBuf);
  ctx.useProgram(oldProg);
}
