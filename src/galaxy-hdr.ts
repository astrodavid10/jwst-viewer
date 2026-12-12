// ── GalaxyHDR ────────────────────────────────────────────────────────────────
// GALAXY3D_DR4_PROPOSAL.md P5: the Milky Way's emissive layers (slice stack,
// sprite puffs, the P6 ray-marched volume) render into an offscreen
// half-float buffer with plain ADDITIVE light, then one composite pass
// tonemaps it (plus a small bloom) onto the main framebuffer.
//
//   • Tonemap T(x) = 1 − exp(−k·x). Screen-compositing n layers of c gives
//     1 − Π(1 − cᵢ) ≈ 1 − exp(−Σcᵢ), so this reproduces the calibrated look of
//     the old screen-blended stack for faint light, but the bright bulge now
//     saturates smoothly per pixel instead of per layer, and dust darkens the
//     galaxy's linear light before the curve (more physical, deeper lanes).
//   • Bloom: bright-pass → 3 (desktop) / 2 (mobile) box-filtered mips at
//     ½,¼,⅛ res, upsampled back and added before the tonemap — the soft glow
//     around the bulge and star-forming knots of the Gaia Sky renders.
//   • Redraw-on-move: if the view/projection matrices, fade and knobs are
//     unchanged since the last frame, the offscreen buffer is reused and only
//     the composite runs (WWT redraws every frame even when idle).
//
// Off (old direct screen-blend path) when: WebGL1, no renderable half float
// (EXT_color_buffer_float / _half_float), window.__gxHDR === false, or any
// FBO incompleteness. Drawn modules ask galaxyGlowBlend()/galaxyDustBlend()
// for their blend state so both paths share their code.
//
// Knobs: window.__gxHDR = false (off), __gxBloom = 0.22 (strength),
//        __gxTonemapK = 0.9 (curve gain), __gxHDRScale = 0..1 (buffer res ×).

const IS_COARSE_POINTER = (typeof window !== "undefined")
  && typeof window.matchMedia === "function"
  && window.matchMedia("(pointer: coarse)").matches;

// Offscreen resolution relative to the drawing buffer, capped by pixel count for
// 4K/5K desktops. Phones get 1.0 too: WWT's canvas is CSS-px sized (never
// × devicePixelRatio), so a phone's buffer is already only ~0.3 MP and a 0.6
// scale left the galaxy ~225 px wide, visibly soft and blocky on a Retina
// screen.
const SCALE_DESKTOP = 1.0;
const SCALE_MOBILE = 1.0;
const MAX_PIXELS = 3.2e6;
const BLOOM_STRENGTH = 0.22;
const BLOOM_THRESHOLD = 1.4;
const TONEMAP_K = 0.9;

const QUAD_VERT = `#version 300 es
in vec2 aPos;
out vec2 vUV;
void main() { vUV = aPos * 0.5 + 0.5; gl_Position = vec4(aPos, 0.0, 1.0); }
`;

// Bright-pass + 4-tap box downsample (first level) / plain downsample (later).
const DOWN_FRAG = `#version 300 es
precision mediump float;
in vec2 vUV;
uniform sampler2D uSrc;
uniform vec2 uTexel;
uniform float uThreshold;
out vec4 o;
void main() {
  vec3 c = texture(uSrc, vUV + uTexel * vec2(-0.5, -0.5)).rgb
         + texture(uSrc, vUV + uTexel * vec2( 0.5, -0.5)).rgb
         + texture(uSrc, vUV + uTexel * vec2(-0.5,  0.5)).rgb
         + texture(uSrc, vUV + uTexel * vec2( 0.5,  0.5)).rgb;
  c *= 0.25;
  if (uThreshold > 0.0) {
    float l = max(c.r, max(c.g, c.b));
    c *= max(l - uThreshold, 0.0) / max(l, 1e-4);
  }
  o = vec4(c, 1.0);
}
`;

// 9-tap tent upsample, added onto the next-larger mip.
const UP_FRAG = `#version 300 es
precision mediump float;
in vec2 vUV;
uniform sampler2D uSrc;
uniform vec2 uTexel;
out vec4 o;
void main() {
  vec3 c = texture(uSrc, vUV).rgb * 4.0;
  c += (texture(uSrc, vUV + uTexel * vec2(-1.0, 0.0)).rgb + texture(uSrc, vUV + uTexel * vec2(1.0, 0.0)).rgb
      + texture(uSrc, vUV + uTexel * vec2(0.0, -1.0)).rgb + texture(uSrc, vUV + uTexel * vec2(0.0, 1.0)).rgb) * 2.0;
  c += texture(uSrc, vUV + uTexel * vec2(-1.0, -1.0)).rgb + texture(uSrc, vUV + uTexel * vec2(1.0, -1.0)).rgb
     + texture(uSrc, vUV + uTexel * vec2(-1.0, 1.0)).rgb + texture(uSrc, vUV + uTexel * vec2(1.0, 1.0)).rgb;
  o = vec4(c / 16.0, 1.0);
}
`;

// Final composite: tonemap(hdr + bloom), screen-blended onto the frame
// (blendFunc ONE, ONE_MINUS_SRC_COLOR) exactly like the old direct path, so
// the sky and markers behind/after it composite unchanged.
const COMP_FRAG = `#version 300 es
precision mediump float;
in vec2 vUV;
uniform sampler2D uHdr;
uniform sampler2D uBloom;
uniform float uBloomStrength;
uniform float uK;
out vec4 o;
void main() {
  vec4 h = texture(uHdr, vUV);
  vec3 c = h.rgb + texture(uBloom, vUV).rgb * uBloomStrength;
  vec3 t = 1.0 - exp(-uK * max(c, 0.0));
  // Gentle saturation keep: the exp curve desaturates bright cores; restore a
  // little chroma so the bulge stays golden instead of bleaching white.
  float l = dot(t, vec3(0.2126, 0.7152, 0.0722));
  t = clamp(mix(vec3(l), t, 1.12), 0.0, 1.0);
  o = vec4(t, 1.0);
}
`;

interface Target { fb: WebGLFramebuffer; tex: WebGLTexture; w: number; h: number; }

let gl: WebGL2RenderingContext | null = null;
let supported = false;
let internalFormat = 0;
let texType = 0;
let quadVbo: WebGLBuffer | null = null;
let progDown: WebGLProgram | null = null;
let progUp: WebGLProgram | null = null;
let progComp: WebGLProgram | null = null;
let hdr: Target | null = null;
let mips: Target[] = [];
let active = false;
let lastSig = "";
let forceRedraw = true;
let savedFb: WebGLFramebuffer | null = null;
let savedViewport: Int32Array | null = null;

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
      console.warn("[GalaxyHDR] shader:", ctx.getShaderInfoLog(s));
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
  return ctx.getProgramParameter(p, ctx.LINK_STATUS) ? p : null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function init(ctxAny: any): void {
  gl = null; supported = false; hdr = null; mips = []; forceRedraw = true;
  if (typeof WebGL2RenderingContext === "undefined" || !(ctxAny instanceof WebGL2RenderingContext)) { return; }
  const ctx = ctxAny as WebGL2RenderingContext;
  gl = ctx;
  if (ctx.getExtension("EXT_color_buffer_float")) {
    internalFormat = ctx.RGBA16F; texType = ctx.HALF_FLOAT;
  } else if (ctx.getExtension("EXT_color_buffer_half_float")) {
    internalFormat = ctx.RGBA16F; texType = ctx.HALF_FLOAT;
  } else {
    return;
  }
  progDown = compile(ctx, QUAD_VERT, DOWN_FRAG);
  progUp = compile(ctx, QUAD_VERT, UP_FRAG);
  progComp = compile(ctx, QUAD_VERT, COMP_FRAG);
  if (!progDown || !progUp || !progComp) { return; }
  quadVbo = ctx.createBuffer();
  const oldBuf = ctx.getParameter(ctx.ARRAY_BUFFER_BINDING);
  ctx.bindBuffer(ctx.ARRAY_BUFFER, quadVbo);
  ctx.bufferData(ctx.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), ctx.STATIC_DRAW);
  ctx.bindBuffer(ctx.ARRAY_BUFFER, oldBuf);
  supported = true;
}

function makeTarget(ctx: WebGL2RenderingContext, w: number, h: number): Target | null {
  const tex = ctx.createTexture();
  const fb = ctx.createFramebuffer();
  if (!tex || !fb) { return null; }
  const oldTex = ctx.getParameter(ctx.TEXTURE_BINDING_2D);
  ctx.bindTexture(ctx.TEXTURE_2D, tex);
  ctx.texImage2D(ctx.TEXTURE_2D, 0, internalFormat, w, h, 0, ctx.RGBA, texType, null);
  ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_MIN_FILTER, ctx.LINEAR);
  ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_MAG_FILTER, ctx.LINEAR);
  ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_WRAP_S, ctx.CLAMP_TO_EDGE);
  ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_WRAP_T, ctx.CLAMP_TO_EDGE);
  ctx.bindTexture(ctx.TEXTURE_2D, oldTex);
  const oldFb = ctx.getParameter(ctx.FRAMEBUFFER_BINDING);
  ctx.bindFramebuffer(ctx.FRAMEBUFFER, fb);
  ctx.framebufferTexture2D(ctx.FRAMEBUFFER, ctx.COLOR_ATTACHMENT0, ctx.TEXTURE_2D, tex, 0);
  const ok = ctx.checkFramebufferStatus(ctx.FRAMEBUFFER) === ctx.FRAMEBUFFER_COMPLETE;
  ctx.bindFramebuffer(ctx.FRAMEBUFFER, oldFb);
  if (!ok) { ctx.deleteTexture(tex); ctx.deleteFramebuffer(fb); return null; }
  return { fb, tex, w, h };
}

function freeTargets(ctx: WebGL2RenderingContext): void {
  for (const t of [hdr, ...mips]) {
    if (t) { ctx.deleteTexture(t.tex); ctx.deleteFramebuffer(t.fb); }
  }
  hdr = null; mips = [];
}

function ensureTargets(ctx: WebGL2RenderingContext): boolean {
  const bw = ctx.drawingBufferWidth; const bh = ctx.drawingBufferHeight;
  let scale = IS_COARSE_POINTER ? SCALE_MOBILE : SCALE_DESKTOP;
  scale = Math.min(scale, Math.sqrt(pixelBudget / Math.max(1, bw * bh)));
  scale *= Math.min(1, Math.max(0.25, knob("__gxHDRScale", 1)));
  const w = Math.max(16, Math.round(bw * scale)); const h = Math.max(16, Math.round(bh * scale));
  if (hdr && hdr.w === w && hdr.h === h) { return true; }
  freeTargets(ctx);
  hdr = makeTarget(ctx, w, h);
  if (!hdr) { supported = false; return false; }
  const levels = IS_COARSE_POINTER ? 2 : 3;
  let mw = w; let mh = h;
  for (let i = 0; i < levels; i++) {
    mw = Math.max(4, mw >> 1); mh = Math.max(4, mh >> 1);
    const t = makeTarget(ctx, mw, mh);
    if (!t) { break; }
    mips.push(t);
  }
  forceRedraw = true;
  return true;
}

let pixelBudget = MAX_PIXELS;
/**
 * Cap the offscreen buffer's pixel count (the P6 volume is per-pixel ray
 * marching: measured ~9 ms at 0.75 MP on an AMD iGPU at 72 steps, and halving
 * the pixels is invisible on the soft galaxy). Default MAX_PIXELS.
 */
export function setGalaxyHDRPixelBudget(px: number): void {
  const v = Math.max(1e5, px);
  if (v !== pixelBudget) { pixelBudget = v; forceRedraw = true; }
}

/** Force the next frame to re-render the offscreen galaxy (rebuilds, knob edits). */
export function invalidateGalaxyHDR(): void { forceRedraw = true; }

/** True while galaxy layers are rendering into the HDR buffer. */
export function galaxyHDRActive(): boolean { return active; }

/** Blend state for emissive galaxy passes (HDR: additive; else screen). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function galaxyGlowBlend(ctx: any): void {
  if (active) { ctx.blendFuncSeparate(ctx.ONE, ctx.ONE, ctx.ZERO, ctx.ONE); }
  else { ctx.blendFunc(ctx.ONE, ctx.ONE_MINUS_SRC_COLOR); }
}

/** Blend state for absorbing (dust) passes: multiply by (1 − a); HDR also accumulates coverage in alpha. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function galaxyDustBlend(ctx: any): void {
  if (active) { ctx.blendFuncSeparate(ctx.ZERO, ctx.ONE_MINUS_SRC_ALPHA, ctx.ONE, ctx.ONE_MINUS_SRC_ALPHA); }
  else { ctx.blendFunc(ctx.ZERO, ctx.ONE_MINUS_SRC_ALPHA); }
}

/**
 * Start the galaxy's emissive passes. Returns:
 *   "direct" — HDR unavailable/off: draw straight to the frame as before;
 *   "draw"   — offscreen buffer bound + cleared: draw everything, then endGalaxyHDR;
 *   "reuse"  — nothing changed since last frame: skip drawing, just endGalaxyHDR.
 * `sig` is the caller's view signature (matrices + fade + knobs).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function beginGalaxyHDR(ctxAny: any, sig: string): "direct" | "draw" | "reuse" {
  active = false;
  if (typeof window === "undefined") { return "direct"; }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if ((window as any).__gxHDR === false) { return "direct"; }
  if (gl !== ctxAny) { init(ctxAny); }
  if (!supported || !gl) { return "direct"; }
  const ctx = gl;
  if (ctx.isContextLost()) { return "direct"; }
  if (!ensureTargets(ctx) || !hdr) { return "direct"; }
  const fullSig = `${sig}|${hdr.w}x${hdr.h}|${knob("__gxBloom", BLOOM_STRENGTH)}|${knob("__gxTonemapK", TONEMAP_K)}`;
  if (!forceRedraw && fullSig === lastSig) { return "reuse"; }
  lastSig = fullSig; forceRedraw = false;

  savedFb = ctx.getParameter(ctx.FRAMEBUFFER_BINDING);
  savedViewport = ctx.getParameter(ctx.VIEWPORT);
  ctx.bindFramebuffer(ctx.FRAMEBUFFER, hdr.fb);
  ctx.viewport(0, 0, hdr.w, hdr.h);
  const oldClear = ctx.getParameter(ctx.COLOR_CLEAR_VALUE);
  ctx.clearColor(0, 0, 0, 0);
  ctx.clear(ctx.COLOR_BUFFER_BIT);
  ctx.clearColor(oldClear[0], oldClear[1], oldClear[2], oldClear[3]);
  active = true;
  return "draw";
}

function drawQuad(ctx: WebGL2RenderingContext): void {
  ctx.bindBuffer(ctx.ARRAY_BUFFER, quadVbo);
  ctx.enableVertexAttribArray(0);
  ctx.vertexAttribPointer(0, 2, ctx.FLOAT, false, 8, 0);
  ctx.drawArrays(ctx.TRIANGLE_STRIP, 0, 4);
  ctx.disableVertexAttribArray(0);
}

/**
 * Finish: (after "draw") restore the frame's framebuffer and rebuild bloom;
 * then (after "draw" or "reuse") tonemap-composite onto the frame.
 */
export function endGalaxyHDR(mode: "draw" | "reuse"): void {
  if (!gl || !hdr || !progDown || !progUp || !progComp) { active = false; return; }
  const ctx = gl;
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
  ctx.disable(ctx.DEPTH_TEST); ctx.depthMask(false); ctx.disable(ctx.CULL_FACE);

  let frameFb = savedFb;
  let frameVp: Int32Array = savedViewport ?? ctx.getParameter(ctx.VIEWPORT);
  if (mode === "reuse" || !savedViewport) {
    frameFb = ctx.getParameter(ctx.FRAMEBUFFER_BINDING);
    frameVp = ctx.getParameter(ctx.VIEWPORT);
  }
  active = false;

  const bloomStrength = Math.max(0, knob("__gxBloom", BLOOM_STRENGTH));
  if (mode === "draw" && mips.length > 0 && bloomStrength > 0) {
    ctx.disable(ctx.BLEND);
    ctx.useProgram(progDown);
    ctx.activeTexture(ctx.TEXTURE0);
    ctx.uniform1i(ctx.getUniformLocation(progDown, "uSrc"), 0);
    let src: Target = hdr;
    for (let i = 0; i < mips.length; i++) {
      const dst = mips[i];
      ctx.bindFramebuffer(ctx.FRAMEBUFFER, dst.fb);
      ctx.viewport(0, 0, dst.w, dst.h);
      ctx.bindTexture(ctx.TEXTURE_2D, src.tex);
      ctx.uniform2f(ctx.getUniformLocation(progDown, "uTexel"), 1 / src.w, 1 / src.h);
      ctx.uniform1f(ctx.getUniformLocation(progDown, "uThreshold"), i === 0 ? BLOOM_THRESHOLD : 0);
      drawQuad(ctx);
      src = dst;
    }
    // Upsample: add each smaller mip into the next-larger one.
    ctx.useProgram(progUp);
    ctx.uniform1i(ctx.getUniformLocation(progUp, "uSrc"), 0);
    ctx.enable(ctx.BLEND);
    ctx.blendFunc(ctx.ONE, ctx.ONE);
    for (let i = mips.length - 1; i > 0; i--) {
      const s = mips[i]; const d = mips[i - 1];
      ctx.bindFramebuffer(ctx.FRAMEBUFFER, d.fb);
      ctx.viewport(0, 0, d.w, d.h);
      ctx.bindTexture(ctx.TEXTURE_2D, s.tex);
      ctx.uniform2f(ctx.getUniformLocation(progUp, "uTexel"), 1 / s.w, 1 / s.h);
      drawQuad(ctx);
    }
  }

  // Composite onto the frame: screen blend of the tonemapped galaxy.
  ctx.bindFramebuffer(ctx.FRAMEBUFFER, frameFb);
  ctx.viewport(frameVp[0], frameVp[1], frameVp[2], frameVp[3]);
  ctx.useProgram(progComp);
  ctx.activeTexture(ctx.TEXTURE0);
  ctx.bindTexture(ctx.TEXTURE_2D, hdr.tex);
  ctx.uniform1i(ctx.getUniformLocation(progComp, "uHdr"), 0);
  ctx.activeTexture(ctx.TEXTURE1);
  ctx.bindTexture(ctx.TEXTURE_2D, mips.length > 0 ? mips[0].tex : hdr.tex);
  ctx.uniform1i(ctx.getUniformLocation(progComp, "uBloom"), 1);
  ctx.uniform1f(ctx.getUniformLocation(progComp, "uBloomStrength"), mips.length > 0 ? bloomStrength : 0);
  ctx.uniform1f(ctx.getUniformLocation(progComp, "uK"), Math.max(0.05, knob("__gxTonemapK", TONEMAP_K)));
  ctx.enable(ctx.BLEND);
  ctx.blendFunc(ctx.ONE, ctx.ONE_MINUS_SRC_COLOR);
  drawQuad(ctx);

  // Restore.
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
  savedFb = null; savedViewport = null;
}
