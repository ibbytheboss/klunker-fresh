// KGL — Klunker Graphics Library. Custom WebGL2 renderer, zero dependencies.
// Design: the whole static map is ONE instanced draw call (unit cube x N boxes),
// dynamic props/players/viewmodel share a second instanced pipeline (full mat4),
// one 2048px directional shadow map, gradient sky dome, exponential fog,
// procedural canvas atlas, billboard particle pool, dynamic resolution scaling.

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- small mat4 / vec helpers (column-major) ----------
export function mat4Identity(o) { o.set([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]); return o; }
export function mat4Multiply(o, a, b) {
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
    o[c * 4 + r] = s;
  }
  return o;
}
export function mat4Perspective(o, fovRad, aspect, near, far) {
  const f = 1 / Math.tan(fovRad / 2), nf = 1 / (near - far);
  o.set([f / aspect,0,0,0, 0,f,0,0, 0,0,(far + near) * nf,-1, 0,0,2 * far * near * nf,0]);
  return o;
}
export function mat4Ortho(o, l, r, b, t, n, f) {
  o.set([2/(r-l),0,0,0, 0,2/(t-b),0,0, 0,0,-2/(f-n),0, -(r+l)/(r-l),-(t+b)/(t-b),-(f+n)/(f-n),1]);
  return o;
}
// Compose from position + yaw(Y) * pitch(X) * roll(Z) + scale.
export function mat4Compose(o, px, py, pz, yaw, pitch, roll, sx, sy, sz) {
  const cy = Math.cos(yaw), sy2 = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch), cr = Math.cos(roll), sr = Math.sin(roll);
  // R = Ry * Rx * Rz, columns:
  const r00 = cy * cr + sy2 * sp * sr, r01 = -cy * sr + sy2 * sp * cr, r02 = sy2 * cp;
  const r10 = cp * sr, r11 = cp * cr, r12 = -sp;
  const r20 = -sy2 * cr + cy * sp * sr, r21 = sy2 * sr + cy * sp * cr, r22 = cy * cp;
  o.set([
    r00 * sx, r10 * sx, r20 * sx, 0,
    r01 * sy, r11 * sy, r21 * sy, 0,
    r02 * sz, r12 * sz, r22 * sz, 0,
    px, py, pz, 1,
  ]);
  return o;
}
// Camera basis for yaw/pitch/roll (yaw 0 faces -Z, pitch + looks up).
export function camBasis(yaw, pitch, roll, out) {
  const cp = Math.cos(pitch), sp = Math.sin(pitch), cy = Math.cos(yaw), sy = Math.sin(yaw);
  const fx = -sy * cp, fy = sp, fz = -cy * cp;
  // right = normalize(cross(fwd, up0)) with up0=(0,1,0) -> (fz*0-fy*0 ... ) compute directly:
  let rx = -fz, ry = 0, rz = fx; // cross(fwd,(0,1,0)) = (fy*0-fz*1, fz*0-fx*0, fx*1-fy*0) = (-fz,0,fx)
  const rl = Math.hypot(rx, ry, rz) || 1; rx /= rl; ry /= rl; rz /= rl;
  // up = cross(right, fwd)
  let ux = ry * fz - rz * fy, uy = rz * fx - rx * fz, uz = rx * fy - ry * fx;
  if (roll) {
    const cr = Math.cos(roll), sr = Math.sin(roll);
    const nx = rx * cr + ux * sr, ny = ry * cr + uy * sr, nz = rz * cr + uz * sr;
    ux = ux * cr - rx * sr; uy = uy * cr - ry * sr; uz = uz * cr - rz * sr;
    rx = nx; ry = ny; rz = nz;
  }
  out.fwd[0] = fx; out.fwd[1] = fy; out.fwd[2] = fz;
  out.right[0] = rx; out.right[1] = ry; out.right[2] = rz;
  out.up[0] = ux; out.up[1] = uy; out.up[2] = uz;
  return out;
}
export function viewMatrix(o, eye, basis) {
  const r = basis.right, u = basis.up, f = basis.fwd, e = eye;
  o.set([
    r[0], u[0], -f[0], 0,
    r[1], u[1], -f[1], 0,
    r[2], u[2], -f[2], 0,
    -(r[0]*e[0] + r[1]*e[1] + r[2]*e[2]), -(u[0]*e[0] + u[1]*e[1] + u[2]*e[2]), (f[0]*e[0] + f[1]*e[1] + f[2]*e[2]), 1,
  ]);
  return o;
}
export function lightViewMatrix(o, sunDir, dist) {
  // Look from center - sunDir*dist toward center, up = +Y (fallback Z).
  const fx = sunDir[0], fy = sunDir[1], fz = sunDir[2];
  let upx = 0, upy = 1, upz = 0;
  if (Math.abs(fy) > 0.95) { upx = 0; upy = 0; upz = 1; }
  let rx = upy * fz - upz * fy, ry = upz * fx - upx * fz, rz = upx * fy - upy * fx;
  const rl = Math.hypot(rx, ry, rz) || 1; rx /= rl; ry /= rl; rz /= rl;
  const ux = ry * fz - rz * fy, uy = rz * fx - rx * fz, uz = rx * fy - ry * fx;
  const e = [-fx * dist, -fy * dist, -fz * dist];
  o.set([
    rx, ux, -fx, 0,
    ry, uy, -fy, 0,
    rz, uz, -fz, 0,
    -(rx*e[0] + ry*e[1] + rz*e[2]), -(ux*e[0] + uy*e[1] + uz*e[2]), (fx*e[0] + fy*e[1] + fz*e[2]), 1,
  ]);
  return o;
}

// ---------- procedural atlas (4x4 tiles of 128px) ----------
export const TILE = {
  CONCRETE: 0, CONCRETE_DARK: 1, METAL: 2, HAZARD: 3,
  BRICK: 4, WOOD: 5, SAND: 6, GLASS: 7,
  TRIM: 8, GRASS: 9, RUST: 10, PANEL: 11,
  CHECKER: 12, ROOF: 13, CAUTION: 14, INTERIOR: 15,
};
function makeAtlas() {
  const S = 512, T = 128;
  const cv = document.createElement('canvas'); cv.width = cv.height = S;
  const g = cv.getContext('2d');
  const rnd = mulberry32(1337);
  const speckle = (x, y, n, cols, aMax) => {
    for (let i = 0; i < n; i++) {
      g.fillStyle = cols[(rnd() * cols.length) | 0];
      g.globalAlpha = 0.05 + rnd() * aMax;
      g.fillRect(x + rnd() * T, y + rnd() * T, 1 + rnd() * 3, 1 + rnd() * 3);
    }
    g.globalAlpha = 1;
  };
  const tile = (i, fn) => { const x = (i % 4) * T, y = ((i / 4) | 0) * T; fn(x, y); };
  const base = (x, y, c) => { g.fillStyle = c; g.fillRect(x, y, T, T); };
  tile(0, (x, y) => { base(x, y, '#9aa0a4'); speckle(x, y, 900, ['#868d91', '#aeb4b8', '#7d8387'], 0.25); g.strokeStyle = 'rgba(60,64,68,0.55)'; g.lineWidth = 3; g.strokeRect(x + 1, y + 1, T - 2, T - 2); g.beginPath(); g.moveTo(x, y + T/2); g.lineTo(x + T, y + T/2); g.stroke(); });
  tile(1, (x, y) => { base(x, y, '#5c6165'); speckle(x, y, 800, ['#4c5154', '#6b7074', '#43484b'], 0.3); g.strokeStyle = 'rgba(30,32,34,0.6)'; g.lineWidth = 3; g.strokeRect(x + 1, y + 1, T - 2, T - 2); });
  tile(2, (x, y) => { base(x, y, '#7e8894'); g.fillStyle = '#93a0ad'; for (let i = 0; i < 4; i++) g.fillRect(x, y + i * 32, T, 15); g.fillStyle = '#5f6873'; for (let i = 0; i < 4; i++) g.fillRect(x, y + i * 32 + 30, T, 2); g.fillStyle = '#c8d2dc'; [[8,8],[T-8,8],[8,T-8],[T-8,T-8],[T/2,T/2]].forEach(p => { g.beginPath(); g.arc(x + p[0], y + p[1], 3.5, 0, 7); g.fill(); }); speckle(x, y, 250, ['#6a747f', '#98a4b1'], 0.18); });
  tile(3, (x, y) => { base(x, y, '#e8b921'); g.fillStyle = '#22252a'; for (let i = -2; i < 8; i++) { g.save(); g.translate(x + i * 32, y); g.rotate(Math.PI / 4); g.fillRect(-8, -((T * 1.5) / 2), 16, T * 1.5); g.restore(); } speckle(x, y, 300, ['#c99b18', '#8a6f10'], 0.2); });
  tile(4, (x, y) => { base(x, y, '#9c5a46'); const bh = 16, bw = 42; for (let r = 0; r < T / bh; r++) { const off = (r % 2) * bw / 2; for (let cx = -1; cx < T / bw + 1; cx++) { g.fillStyle = ['#a8624c', '#8f4c3a', '#b06a52'][(rnd() * 3) | 0]; g.fillRect(x + cx * bw + off + 1, y + r * bh + 1, bw - 2, bh - 2); } } speckle(x, y, 350, ['#6e382c', '#b06a52'], 0.2); });
  tile(5, (x, y) => { base(x, y, '#9a7348'); for (let i = 0; i < 4; i++) { g.fillStyle = ['#a87f52', '#8f6a40', '#b3895c'][i % 3]; g.fillRect(x, y + i * 32, T, 30); g.strokeStyle = 'rgba(80,55,28,0.5)'; for (let k = 0; k < 5; k++) { g.beginPath(); g.moveTo(x, y + i * 32 + 4 + rnd() * 22); g.bezierCurveTo(x + T * 0.3, y + i * 32 + rnd() * 30, x + T * 0.7, y + i * 32 + rnd() * 30, x + T, y + i * 32 + 4 + rnd() * 22); g.stroke(); } } g.fillStyle = 'rgba(70,48,24,0.85)'; for (let i = 0; i < 5; i++) g.fillRect(x, y + i * 32 + 30, T, 2); });
  tile(6, (x, y) => { base(x, y, '#c8ad7d'); speckle(x, y, 1600, ['#b89a68', '#d8c08e', '#a98f5f'], 0.3); });
  tile(7, (x, y) => { base(x, y, '#5d94b8'); const gr = g.createLinearGradient(x, y, x + T, y + T); gr.addColorStop(0, 'rgba(190,230,250,0.85)'); gr.addColorStop(0.5, 'rgba(120,180,215,0.55)'); gr.addColorStop(1, 'rgba(160,210,240,0.75)'); g.fillStyle = gr; g.fillRect(x, y, T, T); g.strokeStyle = '#39424c'; g.lineWidth = 8; g.strokeRect(x + 4, y + 4, T - 8, T - 8); g.beginPath(); g.moveTo(x + T/2, y); g.lineTo(x + T/2, y + T); g.moveTo(x, y + T/2); g.lineTo(x + T, y + T/2); g.stroke(); });
  tile(8, (x, y) => { base(x, y, '#2e3338'); speckle(x, y, 400, ['#262b2f', '#3a4046'], 0.25); g.fillStyle = '#454c54'; g.fillRect(x, y, T, 6); g.fillRect(x, y + T - 6, T, 6); });
  tile(9, (x, y) => { base(x, y, '#5d7d3c'); speckle(x, y, 1800, ['#4c6b31', '#6e9148', '#567638'], 0.35); });
  tile(10, (x, y) => { base(x, y, '#7d5638'); speckle(x, y, 1200, ['#8f653f', '#6b452a', '#9c7147'], 0.35); g.fillStyle = 'rgba(60,38,20,0.5)'; for (let i = 0; i < 9; i++) g.fillRect(x + rnd() * T, y + rnd() * T, 2 + rnd() * 10, 2 + rnd() * 22); });
  tile(11, (x, y) => { base(x, y, '#cdd3d9'); g.strokeStyle = 'rgba(120,130,140,0.8)'; g.lineWidth = 3; g.strokeRect(x + 2, y + 2, T - 4, T - 4); g.fillStyle = '#aeb6bf'; g.fillRect(x, y + T/2 - 2, T, 4); speckle(x, y, 250, ['#bcc3ca', '#dde2e7'], 0.2); });
  tile(12, (x, y) => { const s = 32; for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) { g.fillStyle = (r + c) % 2 ? '#3d4249' : '#b9bec4'; g.fillRect(x + c * s, y + r * s, s, s); } speckle(x, y, 300, ['#9aa0a6', '#565c63'], 0.15); });
  tile(13, (x, y) => { base(x, y, '#6a5a52'); for (let r = 0; r < 5; r++) { g.fillStyle = r % 2 ? '#75645a' : '#605047'; g.fillRect(x, y + r * 26, T, 24); g.fillStyle = 'rgba(40,32,28,0.6)'; g.fillRect(x, y + r * 26 + 23, T, 3); for (let c = 0; c < 3; c++) if ((r + c) % 2 === 0) g.fillRect(x + ((c * 43 + r * 17) % T), y + r * 26, 2, 24); } });
  tile(14, (x, y) => { base(x, y, '#e3b81c'); speckle(x, y, 500, ['#cfa315', '#f2cc35'], 0.22); g.strokeStyle = 'rgba(90,70,10,0.7)'; g.lineWidth = 5; g.strokeRect(x + 3, y + 3, T - 6, T - 6); });
  tile(15, (x, y) => { base(x, y, '#43484e'); speckle(x, y, 700, ['#383d42', '#4f555c'], 0.25); g.strokeStyle = 'rgba(20,22,25,0.7)'; g.lineWidth = 3; g.strokeRect(x + 1, y + 1, T - 2, T - 2); });
  // pad each tile with a replicated 6px border so mips never bleed neighbors
  const out = document.createElement('canvas'); out.width = out.height = S;
  const og = out.getContext('2d');
  for (let i = 0; i < 16; i++) {
    const sx = (i % 4) * T, sy = ((i / 4) | 0) * T, P = 6;
    og.drawImage(cv, sx, sy, T, T, sx + P, sy + P, T - 2 * P, T - 2 * P);
    og.drawImage(cv, sx, sy, T, P, sx + P, sy, T - 2 * P, P);
    og.drawImage(cv, sx, sy + T - P, T, P, sx + P, sy + T - P, T - 2 * P, P);
    og.drawImage(cv, sx, sy, P, T, sx, sy + P, P, T - 2 * P);
    og.drawImage(cv, sx + T - P, sy, P, T, sx + T - P, sy + P, P, T - 2 * P);
    og.drawImage(cv, sx, sy, P, P, sx, sy, P, P);
    og.drawImage(cv, sx + T - P, sy, P, P, sx + T - P, sy, P, P);
    og.drawImage(cv, sx, sy + T - P, P, P, sx, sy + T - P, P, P);
    og.drawImage(cv, sx + T - P, sy + T - P, P, P, sx + T - P, sy + T - P, P, P);
  }
  return out;
}

// ---------- shaders ----------
const BOX_FRAG = `#version 300 es
precision highp float;
uniform sampler2D uAtlas;
uniform sampler2D uShadow;
uniform vec3 uSunDir; uniform vec3 uCamPos; uniform vec3 uFogColor;
uniform float uFogNear, uFogFar, uShadowOn, uTime;
uniform vec2 uShadowTexel;
in vec2 vUv; in vec3 vNorm; in vec3 vWorld; in float vTile; in vec3 vTint; in vec4 vLightPos; in float vUseWorld; in vec2 vWorldUv;
out vec4 fragColor;
float shadowFactor(vec3 n, float ndl) {
  if (uShadowOn < 0.5) return 1.0;
  vec3 p = vLightPos.xyz / vLightPos.w * 0.5 + 0.5;
  if (p.x < 0.0 || p.x > 1.0 || p.y < 0.0 || p.y > 1.0 || p.z > 1.0) return 1.0;
  float bias = 0.0012 + 0.0022 * (1.0 - clamp(ndl, 0.0, 1.0));
  float s = 0.0;
  for (int dx = -1; dx <= 1; dx++) for (int dy = -1; dy <= 1; dy++) {
    float d = texture(uShadow, p.xy + vec2(float(dx), float(dy)) * uShadowTexel).r;
    s += (p.z - bias > d) ? 0.0 : 1.0;
  }
  return s / 9.0;
}
void main() {
  float col = mod(vTile, 4.0); float row = floor(vTile / 4.0);
  vec3 alb;
  if (vUseWorld > 0.5) {
    vec2 wuv = vWorldUv * 0.45;
    vec2 tuv = fract(wuv);
    vec2 cell = vec2(col, 3.0 - row);
    alb = textureGrad(uAtlas, (cell + tuv) * 0.25, dFdx(wuv) * 0.25, dFdy(wuv) * 0.25).rgb * vTint;
  } else {
    vec2 uv = (vec2(col, 3.0 - row) + vUv) * 0.25;
    alb = texture(uAtlas, uv).rgb * vTint;
  }
  vec3 n = normalize(vNorm);
  float ndl = max(dot(n, uSunDir), 0.0);
  float wrapped = clamp((ndl + 0.35) / 1.35, 0.0, 1.0);
  float sh = shadowFactor(n, ndl);
  float metal = step(vTile, 2.5) * step(1.5, vTile);
  float glass = step(6.5, vTile) * step(vTile, 7.5);
  vec3 hemi = mix(vec3(0.32, 0.28, 0.24), vec3(0.62, 0.70, 0.82), n.y * 0.5 + 0.5);
  vec3 col3 = alb * (hemi * 0.55 + vec3(1.25, 1.16, 1.0) * wrapped * sh * 0.95);
  vec3 vdir = normalize(uCamPos - vWorld);
  vec3 hv = normalize(vdir + uSunDir);
  float spec = pow(max(dot(n, hv), 0.0), 42.0) * (metal * 0.5 + glass * 0.8 + 0.05) * sh;
  col3 += vec3(1.0, 0.97, 0.9) * spec;
  float dist = length(uCamPos - vWorld);
  float f = smoothstep(uFogNear, uFogFar, dist);
  col3 = mix(col3, uFogColor, f);
  fragColor = vec4(col3, 1.0);
}`;
const BOX_STATIC_VERT = `#version 300 es
layout(location=0) in vec3 aPos; layout(location=1) in vec3 aNorm; layout(location=2) in vec2 aUv;
layout(location=3) in vec3 iOff; layout(location=4) in vec3 iScale; layout(location=5) in float iTile; layout(location=6) in vec3 iTint;
uniform mat4 uVP; uniform mat4 uLightVP;
out vec2 vUv; out vec3 vNorm; out vec3 vWorld; out float vTile; out vec3 vTint; out vec4 vLightPos; out float vUseWorld; out vec2 vWorldUv;
void main(){ vUseWorld = 1.0; vec3 wp = aPos * iScale + iOff; vec3 an = abs(aNorm); vWorldUv = (an.x > an.y && an.x > an.z) ? wp.zy : (an.y > an.z ? wp.xz : wp.xy); vWorld = wp; vNorm = aNorm; vUv = aUv; vTile = iTile; vTint = iTint; vLightPos = uLightVP * vec4(wp, 1.0); gl_Position = uVP * vec4(wp, 1.0); }`;
const BOX_DYN_VERT = `#version 300 es
layout(location=0) in vec3 aPos; layout(location=1) in vec3 aNorm; layout(location=2) in vec2 aUv;
layout(location=3) in vec4 iM0; layout(location=4) in vec4 iM1; layout(location=5) in vec4 iM2; layout(location=6) in vec4 iM3;
layout(location=7) in float iTile; layout(location=8) in vec3 iTint;
uniform mat4 uVP; uniform mat4 uLightVP;
out vec2 vUv; out vec3 vNorm; out vec3 vWorld; out float vTile; out vec3 vTint; out vec4 vLightPos; out float vUseWorld; out vec2 vWorldUv;
void main(){ vUseWorld = 0.0; vWorldUv = aUv; mat4 m = mat4(iM0, iM1, iM2, iM3); vec4 wp = m * vec4(aPos, 1.0); vWorld = wp.xyz; vNorm = mat3(m) * aNorm; vUv = aUv; vTile = iTile; vTint = iTint; vLightPos = uLightVP * wp; gl_Position = uVP * wp; }`;
const DEPTH_STATIC_VERT = `#version 300 es
layout(location=0) in vec3 aPos;
layout(location=3) in vec3 iOff; layout(location=4) in vec3 iScale;
uniform mat4 uLightVP;
void main(){ gl_Position = uLightVP * vec4(aPos * iScale + iOff, 1.0); }`;
const DEPTH_DYN_VERT = `#version 300 es
layout(location=0) in vec3 aPos;
layout(location=3) in vec4 iM0; layout(location=4) in vec4 iM1; layout(location=5) in vec4 iM2; layout(location=6) in vec4 iM3;
uniform mat4 uLightVP;
void main(){ mat4 m = mat4(iM0, iM1, iM2, iM3); gl_Position = uLightVP * m * vec4(aPos, 1.0); }`;
const DEPTH_FRAG = `#version 300 es
precision highp float; out vec4 c; void main(){ c = vec4(gl_FragCoord.z); }`;
const SKY_VERT = `#version 300 es
layout(location=0) in vec3 aPos;
uniform mat4 uVP; out vec3 vDir;
void main(){ vDir = aPos; vec4 p = uVP * vec4(aPos, 1.0); gl_Position = p.xyww; }`;
const SKY_FRAG = `#version 300 es
precision highp float;
uniform vec3 uTop, uHorizon, uGround, uSunDir, uSunColor;
in vec3 vDir; out vec4 c;
void main(){ vec3 d = normalize(vDir); float h = d.y;
  vec3 col = h > 0.0 ? mix(uHorizon, uTop, pow(smoothstep(0.0, 0.55, h), 0.8)) : mix(uHorizon, uGround, smoothstep(0.0, -0.25, h));
  float s = max(dot(d, uSunDir), 0.0);
  col += uSunColor * (pow(s, 700.0) * 3.0 + pow(s, 24.0) * 0.35 + pow(s, 4.0) * 0.10);
  c = vec4(col, 1.0); }`;
const BILL_VERT = `#version 300 es
layout(location=0) in vec2 aCorner;
layout(location=1) in vec3 iPos; layout(location=2) in float iSize; layout(location=3) in vec4 iColor;
uniform mat4 uVP; uniform vec3 uRight, uUp;
out vec2 vUv; out vec4 vColor;
void main(){ vUv = aCorner + 0.5; vColor = iColor; vec3 wp = iPos + (uRight * aCorner.x + uUp * aCorner.y) * iSize; gl_Position = uVP * vec4(wp, 1.0); }`;
const BILL_FRAG = `#version 300 es
precision highp float;
in vec2 vUv; in vec4 vColor; out vec4 c;
void main(){ float d = length(vUv - 0.5) * 2.0; float a = smoothstep(1.0, 0.25, d) * vColor.a; if (a < 0.003) discard; c = vec4(vColor.rgb, a); }`;

function compile(gl, type, src) {
  const sh = gl.createShader(type); gl.shaderSource(sh, src); gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error('KGL shader: ' + gl.getShaderInfoLog(sh));
  return sh;
}
function program(gl, vs, fs) {
  const p = gl.createProgram();
  gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('KGL link: ' + gl.getProgramInfoLog(p));
  const locs = {}; const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) { const inf = gl.getActiveUniform(p, i); locs[inf.name] = gl.getUniformLocation(p, inf.name); }
  return { p, locs };
}
function cubeGeometry(gl) {
  const faces = [
    // [corners..., normal]  (unit cube, size 1, centered)
    [[-0.5,-0.5, 0.5],[ 0.5,-0.5, 0.5],[ 0.5, 0.5, 0.5],[-0.5, 0.5, 0.5],[0,0,1]],
    [[ 0.5,-0.5,-0.5],[-0.5,-0.5,-0.5],[-0.5, 0.5,-0.5],[ 0.5, 0.5,-0.5],[0,0,-1]],
    [[ 0.5,-0.5, 0.5],[ 0.5,-0.5,-0.5],[ 0.5, 0.5,-0.5],[ 0.5, 0.5, 0.5],[1,0,0]],
    [[-0.5,-0.5,-0.5],[-0.5,-0.5, 0.5],[-0.5, 0.5, 0.5],[-0.5, 0.5,-0.5],[-1,0,0]],
    [[-0.5, 0.5, 0.5],[ 0.5, 0.5, 0.5],[ 0.5, 0.5,-0.5],[-0.5, 0.5,-0.5],[0,1,0]],
    [[-0.5,-0.5,-0.5],[ 0.5,-0.5,-0.5],[ 0.5,-0.5, 0.5],[-0.5,-0.5, 0.5],[0,-1,0]],
  ];
  const pos = [], nor = [], uv = [], idx = [];
  faces.forEach((f, fi) => {
    const b = fi * 4;
    const nrm = f[4];
    for (let i = 0; i < 4; i++) { const v = f[i]; pos.push(v[0], v[1], v[2]); nor.push(nrm[0], nrm[1], nrm[2]); uv.push(i % 2, (i / 2) | 0); }
    idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
  });
  const mk = (arr, isIdx) => { const bf = gl.createBuffer(); const tgt = isIdx ? gl.ELEMENT_ARRAY_BUFFER : gl.ARRAY_BUFFER; gl.bindBuffer(tgt, bf); gl.bufferData(tgt, new (isIdx ? Uint16Array : Float32Array)(arr), gl.STATIC_DRAW); return bf; };
  return { pos: mk(pos), nor: mk(nor), uv: mk(uv), idx: mk(idx, true), count: idx.length };
}
function sphereGeometry(gl) {
  const seg = 24, rings = 12, pos = [], idx = [];
  for (let r = 0; r <= rings; r++) {
    const phi = (r / rings) * Math.PI;
    for (let s = 0; s <= seg; s++) {
      const th = (s / seg) * Math.PI * 2;
      pos.push(Math.sin(phi) * Math.cos(th) * 380, Math.cos(phi) * 380, Math.sin(phi) * Math.sin(th) * 380);
    }
  }
  for (let r = 0; r < rings; r++) for (let s = 0; s < seg; s++) {
    const a = r * (seg + 1) + s, b = a + seg + 1;
    idx.push(a, b, a + 1, b, b + 1, a + 1);
  }
  const bf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, bf); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(pos), gl.STATIC_DRAW);
  const ib = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(idx), gl.STATIC_DRAW);
  return { pos: bf, idx: ib, count: idx.length };
}

export const DYN_MAX = 1536;          // dynamic box instances buffered per frame
export const DYN_STRIDE = 20;         // mat4(16) + tile(1) + tint(3)
export const BILL_MAX = 1024;

export class Renderer {
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    this.gl = canvas.getContext('webgl2', { antialias: true, alpha: false, powerPreference: 'high-performance' });
    if (!this.gl) throw new Error('WebGL2 unavailable');
    const gl = this.gl;
    this.dprCap = opts.dprCap ?? 2;
    this.scale = opts.fixedScale || 1; this.fixedScale = opts.fixedScale || null; this.minScale = (opts.minScale && opts.minScale > 0.3 && opts.minScale <= 1) ? opts.minScale : 0.7;
    this.drawCalls = 0; this.frameMsEMA = 16;
    this.shadowSize = opts.shadowSize ?? 2048;
    this.basis = { fwd: [0,0,-1], right: [1,0,0], up: [0,1,0] };
    this._vp = new Float32Array(16); this._view = new Float32Array(16); this._proj = new Float32Array(16);
    this._lightVP = new Float32Array(16); this._tmp = new Float32Array(16); this._tmp2 = new Float32Array(16);
    this.sky = { top: [0.25,0.45,0.75], horizon: [0.75,0.82,0.9], ground: [0.4,0.42,0.44], sunDir: [0.5,0.8,0.3], sunColor: [1,0.95,0.85], fog: [0.75,0.82,0.9], fogNear: 40, fogFar: 160, radius: 60 };
    this.eye = [0, 0, 0];

    this.boxStatic = program(gl, BOX_STATIC_VERT, BOX_FRAG);
    this.boxDyn = program(gl, BOX_DYN_VERT, BOX_FRAG);
    this.depthStatic = program(gl, DEPTH_STATIC_VERT, DEPTH_FRAG);
    this.depthDyn = program(gl, DEPTH_DYN_VERT, DEPTH_FRAG);
    this.skyProg = program(gl, SKY_VERT, SKY_FRAG);
    this.billProg = program(gl, BILL_VERT, BILL_FRAG);
    this.cube = cubeGeometry(gl);
    this.sphere = sphereGeometry(gl);

    // atlas texture
    this.atlas = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.atlas);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, makeAtlas());
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.generateMipmap(gl.TEXTURE_2D);

    // shadow depth texture + fbo
    this.shadowTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.shadowTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT32F, this.shadowSize, this.shadowSize, 0, gl.DEPTH_COMPONENT, gl.FLOAT, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.shadowFBO = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFBO);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.shadowTex, 0);
    gl.drawBuffers([gl.NONE]); gl.readBuffer(gl.NONE);
    this.shadowOK = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    // static instanced buffers (rebuilt on setStaticBoxes)
    this.staticVAO = gl.createVertexArray();
    this.staticCount = 0;
    this.staticOff = gl.createBuffer(); this.staticScale = gl.createBuffer();
    this.staticTile = gl.createBuffer(); this.staticTint = gl.createBuffer();

    // dynamic instanced buffers (preallocated, streamed each frame)
    this.dynVAO = gl.createVertexArray();
    this.dynBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.dynBuf);
    gl.bufferData(gl.ARRAY_BUFFER, DYN_MAX * DYN_STRIDE * 4, gl.DYNAMIC_DRAW);
    this.dynData = new Float32Array(DYN_MAX * DYN_STRIDE);
    this.dynCount = 0;
    this.dynBufVM = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.dynBufVM);
    gl.bufferData(gl.ARRAY_BUFFER, 128 * DYN_STRIDE * 4, gl.DYNAMIC_DRAW);
    this.dynDataVM = new Float32Array(128 * DYN_STRIDE);
    this.vmCount = 0;

    // billboard buffers
    this.billVAO = gl.createVertexArray();
    this.billBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.billBuf);
    gl.bufferData(gl.ARRAY_BUFFER, BILL_MAX * 8 * 4, gl.DYNAMIC_DRAW);
    this.billData = new Float32Array(BILL_MAX * 8);
    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.5,-0.5, 0.5,-0.5, 0.5,0.5, -0.5,-0.5, 0.5,0.5, -0.5,0.5]), gl.STATIC_DRAW);
    this.quadBuf = quad;

    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.CULL_FACE);
    gl.clearColor(0.75, 0.82, 0.9, 1);
  }

  setSky(sky) {
    Object.assign(this.sky, sky);
    const sd = this.sky.sunDir, l = Math.hypot(sd[0], sd[1], sd[2]) || 1;
    this.sky.sunDir = [sd[0] / l, sd[1] / l, sd[2] / l];
    const r = this.sky.radius;
    mat4Ortho(this._tmp, -r, r, -r, r, 1, 220);
    lightViewMatrix(this._tmp2, this.sky.sunDir, 90);
    mat4Multiply(this._lightVP, this._tmp, this._tmp2);
  }

  // boxes: [{x,y,z,sx,sy,sz,tile,tint:[r,g,b]}] center+size. One instanced draw.
  setStaticBoxes(boxes) {
    const gl = this.gl, n = boxes.length;
    this.staticCount = n;
    const off = new Float32Array(n * 3), scl = new Float32Array(n * 3), til = new Float32Array(n), tin = new Float32Array(n * 3);
    boxes.forEach((b, i) => {
      off.set([b.x, b.y, b.z], i * 3);
      scl.set([b.sx, b.sy, b.sz], i * 3);
      til[i] = b.tile | 0;
      const t = b.tint || [1, 1, 1];
      tin.set(t, i * 3);
    });
    const fill = (buf, arr) => { gl.bindBuffer(gl.ARRAY_BUFFER, buf); gl.bufferData(gl.ARRAY_BUFFER, arr, gl.STATIC_DRAW); };
    fill(this.staticOff, off); fill(this.staticScale, scl); fill(this.staticTile, til); fill(this.staticTint, tin);
    // VAOs
    const bindCommon = (vao) => {
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.cube.pos); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.cube.nor); gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.cube.uv); gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.cube.idx);
    };
    bindCommon(this.staticVAO);
    const bindStatic = (buf, loc, sz) => { gl.bindBuffer(gl.ARRAY_BUFFER, buf); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, sz, gl.FLOAT, false, 0, 0); gl.vertexAttribDivisor(loc, 1); };
    bindStatic(this.staticOff, 3, 3); bindStatic(this.staticScale, 4, 3); bindStatic(this.staticTile, 5, 1); bindStatic(this.staticTint, 6, 3);
    gl.bindVertexArray(null);
    this.depthStaticVAO = gl.createVertexArray();
    gl.bindVertexArray(this.depthStaticVAO);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.cube.pos); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.cube.idx);
    bindStatic(this.staticOff, 3, 3); bindStatic(this.staticScale, 4, 3);
    gl.bindVertexArray(null);
    // dynamic VAO (built once)
    if (!this._dynVAOBuilt) {
      this._dynVAOBuilt = true;
      this.dynVAO = gl.createVertexArray(); this.depthDynVAO = gl.createVertexArray();
      const bindDyn = (vao, withExtras) => {
        gl.bindVertexArray(vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.cube.pos); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
        if (withExtras) {
          gl.bindBuffer(gl.ARRAY_BUFFER, this.cube.nor); gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);
          gl.bindBuffer(gl.ARRAY_BUFFER, this.cube.uv); gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 0, 0);
        }
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.cube.idx);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.dynBuf);
        for (let k = 0; k < 4; k++) { gl.enableVertexAttribArray(3 + k); gl.vertexAttribPointer(3 + k, 4, gl.FLOAT, false, DYN_STRIDE * 4, k * 16); gl.vertexAttribDivisor(3 + k, 1); }
        if (withExtras) {
          gl.enableVertexAttribArray(7); gl.vertexAttribPointer(7, 1, gl.FLOAT, false, DYN_STRIDE * 4, 64); gl.vertexAttribDivisor(7, 1);
          gl.enableVertexAttribArray(8); gl.vertexAttribPointer(8, 3, gl.FLOAT, false, DYN_STRIDE * 4, 68); gl.vertexAttribDivisor(8, 1);
        }
      };
      bindDyn(this.dynVAO, true);
      bindDyn(this.depthDynVAO, false);
      this.vmVAO = gl.createVertexArray();
      gl.bindVertexArray(this.vmVAO);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.cube.pos); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.cube.nor); gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.cube.uv); gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.cube.idx);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.dynBufVM);
      for (let k = 0; k < 4; k++) { gl.enableVertexAttribArray(3 + k); gl.vertexAttribPointer(3 + k, 4, gl.FLOAT, false, DYN_STRIDE * 4, k * 16); gl.vertexAttribDivisor(3 + k, 1); }
      gl.enableVertexAttribArray(7); gl.vertexAttribPointer(7, 1, gl.FLOAT, false, DYN_STRIDE * 4, 64); gl.vertexAttribDivisor(7, 1);
      gl.enableVertexAttribArray(8); gl.vertexAttribPointer(8, 3, gl.FLOAT, false, DYN_STRIDE * 4, 68); gl.vertexAttribDivisor(8, 1);
      gl.bindVertexArray(null);
      // billboard VAO
      this.billVAO = gl.createVertexArray();
      gl.bindVertexArray(this.billVAO);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuf); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.billBuf);
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 32, 0); gl.vertexAttribDivisor(1, 1);
      gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 32, 12); gl.vertexAttribDivisor(2, 1);
      gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 4, gl.FLOAT, false, 32, 16); gl.vertexAttribDivisor(3, 1);
      gl.bindVertexArray(null);
    }
  }

  resize(cssW, cssH) {
    const dpr = Math.min(window.devicePixelRatio || 1, this.dprCap) * this.scale;
    const w = Math.max(2, Math.round(cssW * dpr)), h = Math.max(2, Math.round(cssH * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
    this.aspect = cssW / Math.max(1, cssH);
  }

  // cam: {eye:[x,y,z], yaw, pitch, roll, fov (deg)}
  setCamera(cam) {
    this.fov = cam.fov;
    this.eye = cam.eye;
    camBasis(cam.yaw, cam.pitch, cam.roll || 0, this.basis);
    mat4Perspective(this._proj, cam.fov * Math.PI / 180, this.aspect || 1.6, 0.08, 600);
    viewMatrix(this._view, cam.eye, this.basis);
    mat4Multiply(this._vp, this._proj, this._view);
    // sky VP: rotation only
    const r = this.basis.right, u = this.basis.up, f = this.basis.fwd;
    this._skyView.set([r[0], u[0], -f[0], 0, r[1], u[1], -f[1], 0, r[2], u[2], -f[2], 0, 0, 0, 0, 1]);
    mat4Multiply(this._skyVP, this._proj, this._skyView);
  }
  _skyView = new Float32Array(16);
  _skyVP = new Float32Array(16);

  dynReset() { this.dynCount = 0; this.vmCount = 0; }
  // Append one dynamic instance: matrix already composed into dynData scratch via mat4Compose target.
  dynPush(mat16, tile, tint, out) {
    const d = this.dynData; let o = this.dynCount * DYN_STRIDE;
    if (this.dynCount >= DYN_MAX) return -1;
    d.set(mat16, o); d[o + 16] = tile; d[o + 17] = tint[0]; d[o + 18] = tint[1]; d[o + 19] = tint[2];
    return this.dynCount++;
  }

  dynPushVM(mat16, tile, tint) {
    if (this.vmCount >= 128) return -1;
    const d = this.dynDataVM; let o = this.vmCount * DYN_STRIDE;
    d.set(mat16, o); d[o + 16] = tile; d[o + 17] = tint[0]; d[o + 18] = tint[1]; d[o + 19] = tint[2];
    return this.vmCount++;
  }
  beginFrame() { this.drawCalls = 0; this.gl.viewport(0, 0, this.canvas.width, this.canvas.height); }
  uploadDynamic() {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.dynBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.dynData.subarray(0, this.dynCount * DYN_STRIDE));
    if (this.vmCount > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.dynBufVM);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.dynDataVM.subarray(0, this.vmCount * DYN_STRIDE));
    }
  }
  renderShadow() {
    if (!this.shadowOK || this.staticCount === 0) return;
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFBO);
    gl.viewport(0, 0, this.shadowSize, this.shadowSize);
    gl.enable(gl.DEPTH_TEST); gl.depthMask(true); gl.disable(gl.CULL_FACE);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.useProgram(this.depthStatic.p);
    gl.uniformMatrix4fv(this.depthStatic.locs.uLightVP, false, this._lightVP);
    gl.bindVertexArray(this.depthStaticVAO);
    gl.drawElementsInstanced(gl.TRIANGLES, this.cube.count, gl.UNSIGNED_SHORT, 0, this.staticCount);
    this.drawCalls++;
    if (this.dynCount > 0) {
      gl.useProgram(this.depthDyn.p);
      gl.uniformMatrix4fv(this.depthDyn.locs.uLightVP, false, this._lightVP);
      gl.bindVertexArray(this.depthDynVAO);
      gl.drawElementsInstanced(gl.TRIANGLES, this.cube.count, gl.UNSIGNED_SHORT, 0, this.dynCount);
      this.drawCalls++;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.enable(gl.CULL_FACE);
  }
  drawSky() {
    const gl = this.gl, L = this.skyProg.locs;
    gl.depthMask(false); gl.disable(gl.CULL_FACE); gl.depthFunc(gl.LEQUAL);
    gl.useProgram(this.skyProg.p);
    gl.uniformMatrix4fv(L.uVP, false, this._skyVP);
    gl.uniform3fv(L.uTop, this.sky.top); gl.uniform3fv(L.uHorizon, this.sky.horizon); gl.uniform3fv(L.uGround, this.sky.ground);
    gl.uniform3fv(L.uSunDir, this.sky.sunDir); gl.uniform3fv(L.uSunColor, this.sky.sunColor);
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.sphere.pos); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.sphere.idx);
    gl.drawElements(gl.TRIANGLES, this.sphere.count, gl.UNSIGNED_SHORT, 0);
    this.drawCalls++;
    gl.depthMask(true); gl.enable(gl.CULL_FACE); gl.depthFunc(gl.LESS);
  }
  _boxUniforms(prog, shadowOn) {
    const gl = this.gl, L = prog.locs;
    gl.uniformMatrix4fv(L.uLightVP, false, this._lightVP);
    gl.uniform3fv(L.uSunDir, this.sky.sunDir);
    gl.uniform3fv(L.uCamPos, this.eye);
    gl.uniform3fv(L.uFogColor, this.sky.fog);
    gl.uniform1f(L.uFogNear, this.sky.fogNear); gl.uniform1f(L.uFogFar, this.sky.fogFar);
    gl.uniform1f(L.uShadowOn, shadowOn);
    gl.uniform2f(L.uShadowTexel, 1 / this.shadowSize, 1 / this.shadowSize);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.atlas); gl.uniform1i(L.uAtlas, 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.shadowTex); gl.uniform1i(L.uShadow, 1);
    gl.activeTexture(gl.TEXTURE0);
  }
  drawWorld() {
    const gl = this.gl;
    if (this.staticCount === 0) return;
    gl.useProgram(this.boxStatic.p);
    gl.uniformMatrix4fv(this.boxStatic.locs.uVP, false, this._vp);
    this._boxUniforms(this.boxStatic, this.shadowOK ? 1 : 0);
    gl.bindVertexArray(this.staticVAO);
    gl.drawElementsInstanced(gl.TRIANGLES, this.cube.count, gl.UNSIGNED_SHORT, 0, this.staticCount);
    this.drawCalls++;
    gl.bindVertexArray(null);
  }
  drawWorldDynamic(shadowOn) {
    if (this.dynCount <= 0) return;
    const gl = this.gl;
    gl.useProgram(this.boxDyn.p);
    gl.uniformMatrix4fv(this.boxDyn.locs.uVP, false, this._vp);
    this._boxUniforms(this.boxDyn, shadowOn);
    gl.bindVertexArray(this.dynVAO);
    gl.drawElementsInstanced(gl.TRIANGLES, this.cube.count, gl.UNSIGNED_SHORT, 0, this.dynCount);
    this.drawCalls++;
    gl.bindVertexArray(null);
  }
  drawViewmodel(vp) {
    if (this.vmCount <= 0) return;
    const gl = this.gl;
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.useProgram(this.boxDyn.p);
    gl.uniformMatrix4fv(this.boxDyn.locs.uVP, false, vp);
    this._boxUniforms(this.boxDyn, 0);
    gl.bindVertexArray(this.vmVAO);
    gl.drawElementsInstanced(gl.TRIANGLES, this.cube.count, gl.UNSIGNED_SHORT, 0, this.vmCount);
    this.drawCalls++;
    gl.bindVertexArray(null);
  }
  // particles: array-like of {x,y,z,size,r,g,b,a} packed by caller into this.billData via billPush
  billReset() { this.billCount = 0; }
  billPush(x, y, z, size, r, g, b, a) {
    if (this.billCount >= BILL_MAX) return;
    const d = this.billData, o = this.billCount * 8;
    d[o] = x; d[o + 1] = y; d[o + 2] = z; d[o + 3] = size; d[o + 4] = r; d[o + 5] = g; d[o + 6] = b; d[o + 7] = a;
    this.billCount++;
  }
  billCount = 0;
  drawBillboards(additive) {
    if (!this.billCount) return;
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.billBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.billData.subarray(0, this.billCount * 8));
    gl.useProgram(this.billProg.p);
    const L = this.billProg.locs;
    gl.uniformMatrix4fv(L.uVP, false, this._vp);
    gl.uniform3fv(L.uRight, this.basis.right); gl.uniform3fv(L.uUp, this.basis.up);
    if (additive) { gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE); } else { gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); }
    gl.depthMask(false);
    gl.bindVertexArray(this.billVAO);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, this.billCount);
    this.drawCalls++;
    gl.bindVertexArray(null);
    gl.depthMask(true); gl.disable(gl.BLEND);
  }
  // aspect-aware viewmodel projection (fixed feel fov, separate from world zoom)
  vmProjection(fovDeg) {
    return mat4Perspective(this._vmProj, fovDeg * Math.PI / 180, this.aspect || 1.6, 0.05, 20);
  }
  _vmProj = new Float32Array(16);

  endFrame(dtMs) {
    if (this.fixedScale) return;
    // dynamic resolution: spike -> step down, calm -> step up (hysteresis via EMA)
    this.frameMsEMA = this.frameMsEMA * 0.92 + dtMs * 0.08;
    this._resTimer = (this._resTimer || 0) + dtMs;
    if (this._resTimer > 420) {
      this._resTimer = 0;
      if (this.frameMsEMA > 20.5 && this.scale > this.minScale) { this.scale = Math.max(this.minScale, this.scale - 0.1); this._resDirty = true; }
      else if (this.frameMsEMA < 13.5 && this.scale < 1) { this.scale = Math.min(1, this.scale + 0.05); this._resDirty = true; }
    }
  }
}
