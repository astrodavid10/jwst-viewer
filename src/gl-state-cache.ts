// JS-side shadow of the GL state that WWT and our renderers read back.
//
// gl.getParameter() is a synchronous round trip: the browser has to finish
// the GPU work queued so far before it can answer. WWT's PointList.drawTextured
// asks for DEPTH_WRITEMASK once per call, and the SDSS cosmos draws 256 point
// lists a frame, so that one query cost ~30 ms of a ~31 ms frame on a desktop
// iGPU (measured 2026-12-12), and far more on phones. Our own renderers also
// save/restore program, blend, buffer, texture, viewport and framebuffer
// state through getParameter.
//
// This wraps the setters for exactly those states, keeps their current values
// in JS, and answers getParameter() for them from the shadow. Every other
// pname still goes to the real call. Deleting a bound object unbinds it, as
// in GL. After a context loss the cache turns itself off.
//
// Debug (`?debug=1`): window.__glCacheCheck() compares the shadow with the
// real GL values and returns any mismatches (expect []).
import { DEBUG } from "./debug";

type GL = WebGL2RenderingContext;

interface Shadow {
  depthMask: boolean;
  program: WebGLProgram | null;
  arrayBuffer: WebGLBuffer | null;
  activeUnit: number;            // 0-based texture unit
  tex2d: (WebGLTexture | null)[]; // per unit
  viewport: [number, number, number, number];
  blend: [number, number, number, number]; // srcRGB, dstRGB, srcA, dstA
  drawFb: WebGLFramebuffer | null;
  readFb: WebGLFramebuffer | null;
}

const INSTALLED = new WeakSet<GL>();

export function installGLStateCache(gl: GL): void {
  if (!gl || INSTALLED.has(gl)) { return; }
  INSTALLED.add(gl);
  const is2 = typeof WebGL2RenderingContext !== "undefined" && gl instanceof WebGL2RenderingContext;
  const realGet = gl.getParameter.bind(gl);
  const realActive = gl.activeTexture.bind(gl);
  let s: Shadow | null = null;

  function readAll(): Shadow {
    const units = realGet(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS) as number;
    const active = (realGet(gl.ACTIVE_TEXTURE) as number) - gl.TEXTURE0;
    // WWT may already have drawn (2D mode) with textures on several units:
    // read each one once at install, then restore the active unit.
    const tex2d: (WebGLTexture | null)[] = new Array(units).fill(null);
    for (let u = 0; u < units; u++) {
      realActive(gl.TEXTURE0 + u);
      tex2d[u] = realGet(gl.TEXTURE_BINDING_2D);
    }
    realActive(gl.TEXTURE0 + active);
    const vp = realGet(gl.VIEWPORT) as Int32Array;
    return {
      depthMask: realGet(gl.DEPTH_WRITEMASK) as boolean,
      program: realGet(gl.CURRENT_PROGRAM),
      arrayBuffer: realGet(gl.ARRAY_BUFFER_BINDING),
      activeUnit: active,
      tex2d,
      viewport: [vp[0], vp[1], vp[2], vp[3]],
      blend: [realGet(gl.BLEND_SRC_RGB), realGet(gl.BLEND_DST_RGB), realGet(gl.BLEND_SRC_ALPHA), realGet(gl.BLEND_DST_ALPHA)],
      drawFb: realGet(is2 ? gl.DRAW_FRAMEBUFFER_BINDING : gl.FRAMEBUFFER_BINDING),
      readFb: is2 ? realGet(gl.READ_FRAMEBUFFER_BINDING) : null,
    };
  }
  s = readAll();

  const canvas = gl.canvas as HTMLCanvasElement;
  if (canvas && typeof canvas.addEventListener === "function") {
    // After a loss the cache switches off for good and every query goes to GL.
    // (WWT keeps binding objects from the dead context after a restore; GL
    // rejects those calls but a shadow would record them. The app never
    // preventDefault()s the loss, so in practice the context isn't restored.)
    canvas.addEventListener("webglcontextlost", () => { s = null; });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const g = gl as any;
  const wrap = (name: string, after: (...args: any[]) => void) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const orig = g[name].bind(gl);
    g[name] = (...args: unknown[]) => {
      const r = orig(...args);
      if (s) { after(...args); }
      return r;
    };
  };

  wrap("depthMask", (flag: boolean) => { s!.depthMask = !!flag; });
  wrap("useProgram", (p: WebGLProgram | null) => { s!.program = p; });
  wrap("bindBuffer", (target: number, b: WebGLBuffer | null) => {
    if (target === gl.ARRAY_BUFFER) { s!.arrayBuffer = b; }
  });
  wrap("activeTexture", (unit: number) => { s!.activeUnit = unit - gl.TEXTURE0; });
  wrap("bindTexture", (target: number, t: WebGLTexture | null) => {
    if (target === gl.TEXTURE_2D) { s!.tex2d[s!.activeUnit] = t; }
  });
  wrap("viewport", (x: number, y: number, w: number, h: number) => { s!.viewport = [x | 0, y | 0, w | 0, h | 0]; });
  wrap("blendFunc", (src: number, dst: number) => { s!.blend = [src, dst, src, dst]; });
  wrap("blendFuncSeparate", (sr: number, dr: number, sa: number, da: number) => { s!.blend = [sr, dr, sa, da]; });
  wrap("bindFramebuffer", (target: number, fb: WebGLFramebuffer | null) => {
    if (target === gl.FRAMEBUFFER) { s!.drawFb = fb; s!.readFb = fb; }
    else if (is2 && target === gl.DRAW_FRAMEBUFFER) { s!.drawFb = fb; }
    else if (is2 && target === gl.READ_FRAMEBUFFER) { s!.readFb = fb; }
  });
  // Deleting a bound object unbinds it.
  wrap("deleteProgram", (p: WebGLProgram | null) => { if (p && s!.program === p) { s!.program = null; } });
  wrap("deleteBuffer", (b: WebGLBuffer | null) => { if (b && s!.arrayBuffer === b) { s!.arrayBuffer = null; } });
  wrap("deleteTexture", (t: WebGLTexture | null) => {
    if (!t) { return; }
    for (let i = 0; i < s!.tex2d.length; i++) { if (s!.tex2d[i] === t) { s!.tex2d[i] = null; } }
  });
  wrap("deleteFramebuffer", (fb: WebGLFramebuffer | null) => {
    if (!fb) { return; }
    if (s!.drawFb === fb) { s!.drawFb = null; }
    if (s!.readFb === fb) { s!.readFb = null; }
  });

  g.getParameter = (pname: number) => {
    const c = s;
    if (c) {
      switch (pname) {
      case gl.DEPTH_WRITEMASK: return c.depthMask;
      case gl.CURRENT_PROGRAM: return c.program;
      case gl.ARRAY_BUFFER_BINDING: return c.arrayBuffer;
      case gl.ACTIVE_TEXTURE: return gl.TEXTURE0 + c.activeUnit;
      case gl.TEXTURE_BINDING_2D: return c.tex2d[c.activeUnit] ?? null;
      case gl.VIEWPORT: return new Int32Array(c.viewport);
      case gl.BLEND_SRC_RGB: return c.blend[0];
      case gl.BLEND_DST_RGB: return c.blend[1];
      case gl.BLEND_SRC_ALPHA: return c.blend[2];
      case gl.BLEND_DST_ALPHA: return c.blend[3];
      case gl.FRAMEBUFFER_BINDING: return c.drawFb; // == DRAW_FRAMEBUFFER_BINDING
      default:
        if (is2 && pname === gl.READ_FRAMEBUFFER_BINDING) { return c.readFb; }
      }
    }
    return realGet(pname);
  };

  if (DEBUG) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (window as any).__glCacheCheck = () => {
      if (!s) { return ["cache off (context was lost)"]; }
      const bad: string[] = [];
      const cmp = (name: string, pname: number) => {
        const a = g.getParameter(pname); const b = realGet(pname);
        const same = (a instanceof Int32Array && b instanceof Int32Array)
          ? a.length === b.length && a.every((v, i) => v === b[i]) : a === b;
        if (!same) { bad.push(name); }
      };
      cmp("DEPTH_WRITEMASK", gl.DEPTH_WRITEMASK);
      cmp("CURRENT_PROGRAM", gl.CURRENT_PROGRAM);
      cmp("ARRAY_BUFFER_BINDING", gl.ARRAY_BUFFER_BINDING);
      cmp("ACTIVE_TEXTURE", gl.ACTIVE_TEXTURE);
      cmp("TEXTURE_BINDING_2D", gl.TEXTURE_BINDING_2D);
      cmp("VIEWPORT", gl.VIEWPORT);
      cmp("BLEND_SRC_RGB", gl.BLEND_SRC_RGB);
      cmp("BLEND_DST_RGB", gl.BLEND_DST_RGB);
      cmp("BLEND_SRC_ALPHA", gl.BLEND_SRC_ALPHA);
      cmp("BLEND_DST_ALPHA", gl.BLEND_DST_ALPHA);
      cmp("FRAMEBUFFER_BINDING", gl.FRAMEBUFFER_BINDING);
      if (is2) { cmp("READ_FRAMEBUFFER_BINDING", gl.READ_FRAMEBUFFER_BINDING); }
      // Every texture unit, not just the active one.
      const active = s.activeUnit;
      for (let u = 0; u < s.tex2d.length; u++) {
        g.activeTexture(gl.TEXTURE0 + u);
        if (realGet(gl.TEXTURE_BINDING_2D) !== s.tex2d[u]) { bad.push(`TEXTURE_BINDING_2D[unit ${u}]`); }
      }
      g.activeTexture(gl.TEXTURE0 + active);
      return bad;
    };
  }
}
