// post.js — what a camera and the air do to the light, between a scene's HDR
// render and the engine's output pass (engine.js).
//
// A scene asks for it with `post` in its definition; one that does not is
// drawn exactly as before:
//
//   post: {
//     ao:    { radius: 0.6, strength: 1.0, far: 40 },
//     bloom: { strength: 0.10, threshold: 0.9, knee: 0.6, veil: 0.02 },
//     grade: { contrast: 0.12, saturation: 1.06, shadow: [..], light: [..] }
//   }
//
//   * AO: ground-truth ambient occlusion (the horizon integral of Jimenez et
//     al. 2016) from the depth the render already leaves, at half the size.
//     Where things meet and lean on each other the light does not get in; the
//     analytic lights of the scenes know nothing of their neighbours, and
//     furniture without it floats. `radius` is in metres (plus `grow` metres per
//     metre of distance: a landscape's hollows are as big as they are far),
//     `far` where it has faded out. Not laid on what emits (alpha 0), and lifted where the sun
//     lands: occlusion is the ambient light's.
//   * Bloom: the light a lens scatters round what is brighter than white, from
//     the HDR picture and not from the 8-bit one, so a lamp, a neon tube and
//     the sun's glitter glow by how bright they ARE. A chain of halvings and
//     back, so the halo is wide and has no edge.
//   * Grade: a photograph's finish on the display-referred picture: contrast
//     about the middle grey, saturation, a tint in the shadows and one in the
//     lights. [r, g, b] offsets, small numbers.
//
// Every one of them may be a function of the look instead of an object
// ((L) => ({...}), L as in update()), for an evening that glows more than a day.
//
// Rules, the same as for a scene (docs/scene-engine.md): nothing here changes
// from one redraw to the next but by the picture itself — the AO's rotation is a
// fixed 4x4 pattern of the pixel, removed by a 4x4 blur, never per-frame noise
// — because whatever differs between two jittered redraws reads as motion to
// the resolve and costs every receiver bandwidth.

const VERT = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() { vUv = aPos * 0.5 + 0.5; gl_Position = vec4(aPos, 0.0, 1.0); }
`;

const HEAD = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
out vec4 outColor;
`;

// Half size: r = visibility (1 open, 0 closed), g = distance (m).
const AO_FRAG = HEAD + `
uniform sampler2D uDepth;
uniform vec2 uNearFar;
uniform vec2 uTan;        // tan of half the horizontal and vertical field of view
uniform vec4 uAo;         // radius (m), 1 / far (m), slices, steps
uniform float uGrow;      // and metres of radius per metre of distance
const float PI = 3.14159265;
float zAt(ivec2 q) {
  float d = texelFetch(uDepth, clamp(q, ivec2(0), textureSize(uDepth, 0) - 1), 0).r;
  return uNearFar.x * uNearFar.y / (uNearFar.y - d * (uNearFar.y - uNearFar.x));
}
vec3 posAt(ivec2 q, vec2 size) {
  float z = zAt(q);
  return vec3(((vec2(q) + 0.5) / size * 2.0 - 1.0) * uTan * z, -z);
}
void main() {
  vec2 size = vec2(textureSize(uDepth, 0));
  ivec2 h = ivec2(gl_FragCoord.xy), q = h * 2;
  vec3 P = posAt(q, size);
  float z = -P.z;
  float fade = 1.0 - smoothstep(0.45, 1.0, z * uAo.y);
  float R = uAo.x + uGrow * z;
  float rpx = R / z * size.y / (2.0 * uTan.y);     // the radius, in pixels
  if (fade <= 0.0 || rpx < 1.5) { outColor = vec4(1.0, z, 0.0, 1.0); return; }
  rpx = min(rpx, size.y * 0.22);
  // The surface's normal, from the nearer neighbour on each axis (a silhouette
  // is on one side only).
  vec3 l = posAt(q - ivec2(1, 0), size), r = posAt(q + ivec2(1, 0), size);
  vec3 b = posAt(q - ivec2(0, 1), size), t = posAt(q + ivec2(0, 1), size);
  vec3 dx = abs(l.z - P.z) < abs(r.z - P.z) ? P - l : r - P;
  vec3 dy = abs(b.z - P.z) < abs(t.z - P.z) ? P - b : t - P;
  vec3 N = normalize(cross(dx, dy));
  vec3 V = normalize(-P);
  // the pattern: sixteen rotations and starts, one per pixel of a 4x4 tile
  float rot = (float((((h.x + h.y) & 3) << 2) + (h.x & 3)) + 0.5) / 16.0;
  float off = (float((h.y - h.x) & 3) + 0.5) / 4.0;
  int slices = int(uAo.z), steps = int(uAo.w);
  float vis = 0.0;
  for (int s = 0; s < slices; s++) {
    float phi = (float(s) + rot) / float(slices) * PI;
    vec2 om = vec2(cos(phi), sin(phi));
    vec3 dir = vec3(om, 0.0);
    vec3 ortho = dir - dot(dir, V) * V;
    vec3 axis = normalize(cross(ortho, V));
    vec3 pn = N - axis * dot(N, axis);
    float pl = max(length(pn), 1e-4);
    float cosn = clamp(dot(pn, V) / pl, -1.0, 1.0);
    float n = sign(dot(ortho, pn)) * acos(cosn);
    float lo0 = cos(n + PI * 0.5), lo1 = cos(n - PI * 0.5);
    float h0 = lo0, h1 = lo1;
    for (int i = 0; i < steps; i++) {
      float u = (float(i) + off) / float(steps);
      vec2 o = om * max(u * u * rpx, 1.0 + float(i));
      vec3 d0 = posAt(q + ivec2(round(o)), size) - P;
      vec3 d1 = posAt(q - ivec2(round(o)), size) - P;
      float l0 = length(d0) + 1e-5, l1 = length(d1) + 1e-5;
      // what is past the radius does not count, smoothly
      float w0 = clamp(2.0 - 2.0 * l0 / R, 0.0, 1.0), w1 = clamp(2.0 - 2.0 * l1 / R, 0.0, 1.0);
      h0 = max(h0, mix(lo0, dot(d0 / l0, V), w0));
      h1 = max(h1, mix(lo1, dot(d1 / l1, V), w1));
    }
    float a0 = acos(clamp(h0, -1.0, 1.0)), a1 = -acos(clamp(h1, -1.0, 1.0));
    a0 = n + clamp(a0 - n, -PI * 0.5, PI * 0.5);
    a1 = n + clamp(a1 - n, -PI * 0.5, PI * 0.5);
    float sn = sin(n);
    vis += pl * 0.25 * ((cosn + 2.0 * a0 * sn - cos(2.0 * a0 - n)) + (cosn + 2.0 * a1 * sn - cos(2.0 * a1 - n)));
  }
  vis = clamp(vis / float(slices), 0.0, 1.0);
  outColor = vec4(mix(1.0, vis, fade), z, 0.0, 1.0);
}
`;

// A 4x4 box, exactly the pattern's tile, that does not cross a change of
// distance.
const AO_BLUR_FRAG = HEAD + `
uniform sampler2D uAoTex;
void main() {
  ivec2 q = ivec2(gl_FragCoord.xy), lim = textureSize(uAoTex, 0) - 1;
  float z = texelFetch(uAoTex, q, 0).g;
  float s = 0.0, w = 0.0;
  for (int j = -2; j < 2; j++) for (int i = -2; i < 2; i++) {
    vec2 c = texelFetch(uAoTex, clamp(q + ivec2(i, j), ivec2(0), lim), 0).rg;
    float k = max(1.0 - abs(c.g - z) / (0.06 * z + 0.02), 0.0) + 1e-4;
    s += c.r * k; w += k;
  }
  outColor = vec4(s / w, z, 0.0, 1.0);
}
`;

// The first halving: the light as the camera is exposed to it, and of it what
// is past the threshold. Thirteen taps (Jimenez 2014), the four inner boxes
// weighted by 1 / (1 + luma), so one very bright pixel does not blink.
const BRIGHT_FRAG = HEAD + `
uniform sampler2D uSrc;
uniform vec3 uGain;
uniform vec4 uBloom;      // threshold, knee, veil, ceiling
vec3 at(vec2 o, vec2 px) { return min(max(texture(uSrc, vUv + o * px).rgb, vec3(0.0)) * uGain, vec3(uBloom.w)); }
vec4 box(vec3 a, vec3 b, vec3 c, vec3 d) {
  vec3 m = (a + b + c + d) * 0.25;
  float w = 1.0 / (1.0 + dot(m, vec3(0.2126, 0.7152, 0.0722)));
  return vec4(m * w, w);
}
void main() {
  vec2 px = 1.0 / vec2(textureSize(uSrc, 0));
  vec3 a = at(vec2(-2.0, 2.0), px), b = at(vec2(0.0, 2.0), px), c = at(vec2(2.0, 2.0), px);
  vec3 d = at(vec2(-2.0, 0.0), px), e = at(vec2(0.0), px), f = at(vec2(2.0, 0.0), px);
  vec3 g = at(vec2(-2.0, -2.0), px), h = at(vec2(0.0, -2.0), px), i = at(vec2(2.0, -2.0), px);
  vec3 j = at(vec2(-1.0, 1.0), px), k = at(vec2(1.0, 1.0), px), l = at(vec2(-1.0, -1.0), px), m = at(vec2(1.0, -1.0), px);
  vec4 s = box(j, k, l, m) * 0.5 + (box(a, b, d, e) + box(b, c, e, f) + box(d, e, g, h) + box(e, f, h, i)) * 0.125;
  vec3 x = s.rgb / max(s.a, 1e-4);
  float y = max(x.r, max(x.g, x.b));
  float soft = clamp(y - uBloom.x + uBloom.y, 0.0, 2.0 * uBloom.y);
  soft = soft * soft / (4.0 * uBloom.y + 1e-4);
  outColor = vec4(x * max(max(soft, y - uBloom.x) / max(y, 1e-4), uBloom.z), 1.0);
}
`;

const DOWN_FRAG = HEAD + `
uniform sampler2D uSrc;
void main() {
  vec2 px = 1.0 / vec2(textureSize(uSrc, 0));
  vec3 s = texture(uSrc, vUv).rgb * 0.125;
  s += (texture(uSrc, vUv + px * vec2(-1.0, 1.0)).rgb + texture(uSrc, vUv + px).rgb
      + texture(uSrc, vUv - px).rgb + texture(uSrc, vUv + px * vec2(1.0, -1.0)).rgb) * 0.125;
  s += (texture(uSrc, vUv + px * vec2(-2.0, 0.0)).rgb + texture(uSrc, vUv + px * vec2(2.0, 0.0)).rgb
      + texture(uSrc, vUv + px * vec2(0.0, -2.0)).rgb + texture(uSrc, vUv + px * vec2(0.0, 2.0)).rgb) * 0.0625;
  s += (texture(uSrc, vUv - 2.0 * px).rgb + texture(uSrc, vUv + 2.0 * px).rgb
      + texture(uSrc, vUv + px * vec2(-2.0, 2.0)).rgb + texture(uSrc, vUv + px * vec2(2.0, -2.0)).rgb) * 0.03125;
  outColor = vec4(s, 1.0);
}
`;

// Back up: the smaller level through a 3x3 tent, laid over this size's own.
const UP_FRAG = HEAD + `
uniform sampler2D uSrc;
uniform sampler2D uSame;
uniform float uMix;
void main() {
  vec2 px = 1.0 / vec2(textureSize(uSrc, 0));
  vec3 s = texture(uSrc, vUv).rgb * 0.25;
  s += (texture(uSrc, vUv + px * vec2(1.0, 0.0)).rgb + texture(uSrc, vUv - px * vec2(1.0, 0.0)).rgb
      + texture(uSrc, vUv + px * vec2(0.0, 1.0)).rgb + texture(uSrc, vUv - px * vec2(0.0, 1.0)).rgb) * 0.125;
  s += (texture(uSrc, vUv + px).rgb + texture(uSrc, vUv - px).rgb
      + texture(uSrc, vUv + px * vec2(1.0, -1.0)).rgb + texture(uSrc, vUv + px * vec2(-1.0, 1.0)).rgb) * 0.0625;
  outColor = vec4(mix(texelFetch(uSame, ivec2(gl_FragCoord.xy), 0).rgb, s, uMix), 1.0);
}
`;

// What the output pass reads of the above (engine.js puts it in OUT_FRAG).
export const POST_GLSL = `
uniform highp sampler2D uAoMap;
uniform highp sampler2D uGlowMap;
uniform vec2 uPostAo;       // strength (0 = none), how far a sunlit surface escapes it
uniform float uPostGlow;    // 0 = none
uniform vec4 uGrade;        // contrast, saturation, on, lift
uniform vec3 uGradeShadow;
uniform vec3 uGradeLight;
// The occlusion for full-size pixel q at distance z: the half-size texels
// round it that are at its distance.
float aoAt(ivec2 q, float z) {
  ivec2 lim = textureSize(uAoMap, 0) - 1;
  vec2 p = vec2(q) * 0.5;
  ivec2 b = ivec2(floor(p));
  vec2 f = p - vec2(b);
  float s = 0.0, w = 0.0;
  for (int j = 0; j < 2; j++) for (int i = 0; i < 2; i++) {
    vec2 c = texelFetch(uAoMap, clamp(b + ivec2(i, j), ivec2(0), lim), 0).rg;
    float k = (i == 0 ? 1.0 - f.x : f.x) * (j == 0 ? 1.0 - f.y : f.y) + 0.02;
    k *= max(1.0 - abs(c.g - z) / (0.05 * z + 0.02), 0.0) + 1e-3;
    s += c.r * k; w += k;
  }
  return s / w;
}
// Light bounces in a corner too, and takes the corner's colour: a pale wall's
// is never as dark as a black one's (Jimenez et al. 2016, multi-bounce).
vec3 aoBounce(float v, vec3 albedo) {
  vec3 a = 2.0404 * albedo - 0.3324, b = -4.7951 * albedo + 0.6417, c = 2.7552 * albedo + 0.6903;
  return max(vec3(v), ((v * a + b) * v + c) * v);
}
vec3 gradeOf(vec3 c) {
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(vec3(l), c, uGrade.y);
  c += uGradeShadow * (1.0 - l) * (1.0 - l) + uGradeLight * l;
  c = clamp(c + uGrade.w * (1.0 - c), 0.0, 1.0);
  vec3 s = c * c * (3.0 - 2.0 * c);
  return mix(c, s, uGrade.x);
}
`;

const LEVELS = 6;

function start(gl, fs) {
  const sh = (type, src) => { const o = gl.createShader(type); gl.shaderSource(o, src); gl.compileShader(o); return o; };
  const v = sh(gl.VERTEX_SHADER, VERT), f = sh(gl.FRAGMENT_SHADER, fs);
  const p = gl.createProgram();
  gl.attachShader(p, v); gl.attachShader(p, f);
  gl.bindAttribLocation(p, 0, 'aPos');
  gl.linkProgram(p);
  return { p, v, f, loc: null };
}
function ready(gl, job) {
  if (job.loc) return job;
  if (!gl.getProgramParameter(job.p, gl.LINK_STATUS)) {
    throw new Error('scene post: ' + (gl.getShaderInfoLog(job.f) || gl.getShaderInfoLog(job.v) || gl.getProgramInfoLog(job.p)));
  }
  gl.deleteShader(job.v); gl.deleteShader(job.f);
  job.loc = {};
  const n = gl.getProgramParameter(job.p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) { const u = gl.getActiveUniform(job.p, i); job.loc[u.name] = gl.getUniformLocation(job.p, u.name); }
  return job;
}

// One per engine (so per GL context): programs, and targets for the two sizes
// the engine keeps.
export class Post {
  constructor(gl, vao, float) {
    this.gl = gl;
    this.vao = vao;
    this.float = float;
    this.jobs = {};
    this.sets = [];
    this.linear = null;
  }

  // Start compiling what `post` will need; nothing waits here.
  warm(post) {
    const gl = this.gl;
    if (!post || !this.float) return;
    const want = (n, src) => { if (!this.jobs[n]) this.jobs[n] = start(gl, src); };
    if (post.ao) { want('ao', AO_FRAG); want('aoBlur', AO_BLUR_FRAG); }
    if (post.bloom) { want('bright', BRIGHT_FRAG); want('down', DOWN_FRAG); want('up', UP_FRAG); }
  }

  tex(w, h, internal, linear) {
    const gl = this.gl, t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texStorage2D(gl.TEXTURE_2D, 1, internal, w, h);
    const f = linear ? gl.LINEAR : gl.NEAREST;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, f);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, f);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    return { t, fb, w, h };
  }

  free(set) {
    const gl = this.gl;
    [].concat(set.ao || [], set.down || [], set.up || []).forEach((x) => { gl.deleteTexture(x.t); gl.deleteFramebuffer(x.fb); });
  }

  set(w, h) {
    let s = null;
    for (let i = 0; i < this.sets.length; i++) if (this.sets[i].w === w && this.sets[i].h === h) { s = this.sets.splice(i, 1)[0]; break; }
    if (!s) {
      if (this.sets.length >= 2) this.free(this.sets.shift());
      s = { w, h, ao: null, down: null, up: null };
    }
    this.sets.push(s);
    return s;
  }

  pass(name, to) {
    const gl = this.gl, j = ready(gl, this.jobs[name]);
    gl.bindFramebuffer(gl.FRAMEBUFFER, to.fb);
    gl.viewport(0, 0, to.w, to.h);
    gl.useProgram(j.p);
    return j.loc;
  }
  bind(unit, tex, loc) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(loc, unit);
  }
  tri() { this.gl.drawArrays(this.gl.TRIANGLES, 0, 3); }

  // color, depth: the scene's resolved HDR picture and its depth, w x h.
  // Returns what the output pass is to read, or null for nothing to do.
  run(post, color, depth, w, h, o) {
    if (!post || !this.float) return null;
    const gl = this.gl, s = this.set(w, h);
    this.warm(post);
    const out = { ao: null, glow: null };
    gl.bindVertexArray(this.vao);
    if (post.ao) {
      if (!s.ao) {
        const hw = Math.max(1, w >> 1), hh = Math.max(1, h >> 1);
        s.ao = [this.tex(hw, hh, gl.RG16F, false), this.tex(hw, hh, gl.RG16F, false)];
      }
      let u = this.pass('ao', s.ao[0]);
      this.bind(0, depth, u.uDepth);
      gl.uniform2f(u.uNearFar, o.near, o.far);
      gl.uniform2f(u.uTan, o.tanX, o.tanY);
      gl.uniform4f(u.uAo, post.ao.radius || 0.5, 1 / (post.ao.far || 40), o.taps[0], o.taps[1]);
      gl.uniform1f(u.uGrow, post.ao.grow || 0);
      this.tri();
      u = this.pass('aoBlur', s.ao[1]);
      this.bind(0, s.ao[0].t, u.uAoTex);
      this.tri();
      out.ao = s.ao[1].t;
    }
    if (post.bloom && post.bloom.strength > 0) {
      const b = post.bloom;
      if (!s.down) {
        s.down = []; s.up = [];
        let bw = w, bh = h;
        for (let i = 0; i < LEVELS; i++) {
          bw = Math.max(1, bw >> 1); bh = Math.max(1, bh >> 1);
          s.down.push(this.tex(bw, bh, gl.RGBA16F, true));
          if (i < LEVELS - 1) s.up.push(this.tex(bw, bh, gl.RGBA16F, true));
          if (Math.min(bw, bh) <= 4) break;
        }
        if (s.up.length >= s.down.length) { const x = s.up.pop(); gl.deleteTexture(x.t); gl.deleteFramebuffer(x.fb); }
      }
      if (!this.linear) {
        this.linear = gl.createSampler();
        gl.samplerParameteri(this.linear, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.samplerParameteri(this.linear, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.samplerParameteri(this.linear, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.samplerParameteri(this.linear, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      }
      let u = this.pass('bright', s.down[0]);
      this.bind(0, color, u.uSrc);
      gl.bindSampler(0, this.linear);        // Three's target reads the nearest texel
      gl.uniform3f(u.uGain, o.gain[0], o.gain[1], o.gain[2]);
      gl.uniform4f(u.uBloom, b.threshold == null ? 0.9 : b.threshold, b.knee == null ? 0.5 : b.knee, b.veil || 0, b.ceiling || 24);
      this.tri();
      gl.bindSampler(0, null);
      for (let i = 1; i < s.down.length; i++) {
        u = this.pass('down', s.down[i]);
        this.bind(0, s.down[i - 1].t, u.uSrc);
        this.tri();
      }
      let src = s.down[s.down.length - 1];
      const spread = b.spread == null ? 0.62 : b.spread;
      for (let i = s.down.length - 2; i >= 0; i--) {
        u = this.pass('up', s.up[i]);
        this.bind(0, src.t, u.uSrc);
        this.bind(1, s.down[i].t, u.uSame);
        gl.uniform1f(u.uMix, spread);
        this.tri();
        src = s.up[i];
      }
      out.glow = src.t;
    }
    gl.bindVertexArray(null);
    gl.activeTexture(gl.TEXTURE0);
    return out;
  }

  dispose() {
    const gl = this.gl;
    this.sets.forEach((s) => this.free(s));
    this.sets = [];
    Object.values(this.jobs).forEach((j) => { if (!j.loc) { gl.deleteShader(j.v); gl.deleteShader(j.f); } gl.deleteProgram(j.p); });
    this.jobs = {};
    if (this.linear) gl.deleteSampler(this.linear);
    this.linear = null;
  }
}

// `post` with every function of the look called.
export function resolvePost(post, L) {
  if (!post) return null;
  const f = (x) => (typeof x === 'function' ? x(L) : x) || null;
  return { ao: f(post.ao), bloom: f(post.bloom), grade: f(post.grade) };
}
