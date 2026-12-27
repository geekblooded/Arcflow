/**
 * Arcflow — Unified Viewport Bezel, Corner Mask & Window Geometry Controller
 *
 * Ensures the 4-sided viewport bezel (`--dia-frame-color`) and the left vertical sidebar
 * always share the exact same unified theme surface color (Cra / Arc continuous canvas).
 */

(() => {
  const SCRIPT_VERSION = chrome.runtime?.getManifest?.()?.version || '1.1.2';
  if (
    window.__workspaceFrameVersion === SCRIPT_VERSION &&
    document.getElementById('dia-chrome-tweaks-frame-root')
  ) {
    return;
  }
  if (typeof window.__workspaceFrameCleanup === 'function') {
    try {
      window.__workspaceFrameCleanup();
    } catch {
      // Ignore cleanup errors
    }
  }
  document.getElementById('dia-chrome-tweaks-frame-root')?.remove();
  window.__workspaceFrameVersion = SCRIPT_VERSION;
  window.__diaFullscreenFrameLoaded = true;

  const DEFAULT_SETTINGS = {
    enabled: false,
    uiTheme: 'light',
    userChangedTheme: false,
    activationMode: 'always', // 'always' | 'fullscreen'
    edgeToEdge: false,        // _DPEdgeToEdgeEntry: 0px padding when true
    bezelSize: 10,
    cornerRadius: 12,
    squareSidebarCorners: false, // _DPSquareSidebarCornersEntry
    frameColor: '#ebecf7',
    framePreset: 'arc-lavender',
    insetContent: true,
    showInnerBorder: true
  };

  const PRESET_COLORS = {
    // Light themes
    'arc-lavender': '#ebecf7',
    frost: '#e8eaed',
    'warm-sand': '#f3ede4',
    'mint-sage': '#e6f2ec',
    'rose-quartz': '#f6e8ee',
    'sky-breeze': '#e5eff8',
    // Dark themes
    obsidian: '#16161a',
    glass: '#141522',
    'arc-navy': '#131926',
    'warm-clay': '#221d1a',
    'midnight-purple': '#1b1626',
    'forest-night': '#131f1c'
  };

  const LIGHT_PRESETS = new Set([
    'arc-lavender',
    'frost',
    'warm-sand',
    'mint-sage',
    'rose-quartz',
    'sky-breeze'
  ]);

  const DARK_PRESETS = new Set([
    'obsidian',
    'glass',
    'arc-navy',
    'warm-clay',
    'midnight-purple',
    'forest-night'
  ]);

  let currentSettings = { ...DEFAULT_SETTINGS };
  let isBrowserFullscreen = false;
  let wasBrowserFullscreen = null;
  let pendingFullscreenGlow = false;
  let lastGlowStartAt = -Infinity;
  let activeWaveCleanup = null;
  let frameRoot = null;

  /* ==========================================================================
     Full-Window Distortion Wave & Edge Rim Glow (Jakub Antalik / Libraries.dev)
     WebGL2 Oklab Wave Band + Continuous-Corner Edge Rim Glow + Specular Hairline
     + Twinkling Floating Micro-Particles across the entire Chrome window
     ========================================================================== */
  const DW_COLORFUL_PALETTE = {
    colors: [
      [255, 201, 21],
      [126, 196, 255],
      [180, 40, 230],
      [235, 100, 160],
      [255, 176, 122],
      [154, 160, 255],
      [127, 217, 238]
    ],
    ahead: [255, 122, 182],
    behind: [90, 190, 255]
  };

  const DW_LUMP_COUNT = 7;
  const DW_COVER_ZONE = 60.0;

  function dwCubicBezier(x1, y1, x2, y2) {
    const sample = (t, a, b) => {
      const inv = 1 - t;
      return 3 * inv * inv * t * a + 3 * inv * t * t * b + t * t * t;
    };
    return (x) => {
      if (x <= 0) return 0;
      if (x >= 1) return 1;
      let lo = 0;
      let hi = 1;
      for (let i = 0; i < 24; i++) {
        const mid = (lo + hi) * 0.5;
        if (sample(mid, x1, x2) < x) lo = mid;
        else hi = mid;
      }
      return sample((lo + hi) * 0.5, y1, y2);
    };
  }

  const dwTravelEase = dwCubicBezier(0.22, 1, 0.36, 1);
  const dwClearEase = dwCubicBezier(0.42, 0, 0.58, 1);

  function dwSmoothstep(edge0, edge1, x) {
    const t = Math.min(Math.max((x - edge0) / (edge1 - edge0), 0), 1);
    return t * t * (3 - 2 * t);
  }

  function dwHash(a, b, c) {
    const s = Math.sin(a * b + c) * 43758.5453;
    return s - Math.floor(s);
  }

  function dwParticleNoise(idx, step, salt) {
    const s = Math.sin(idx * 12.9898 + step * 78.233 + salt * 37.719) * 43758.5453;
    return s - Math.floor(s);
  }

  function dwSrgbToOklab(rgb) {
    const toLin = (v) => {
      const c = v / 255;
      return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    };
    const r = toLin(rgb[0]);
    const g = toLin(rgb[1]);
    const b = toLin(rgb[2]);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [
      0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
    ];
  }

  function dwCreateDefaultStyle() {
    return {
      type: 'vertical',
      anticipation: 0.42,
      travel: 2.25,
      launchGap: 0,
      linger: -0.25,
      rimFade: 2.95,
      pull: 24,
      inhale: 56,
      gatherGlow: 0.45,
      gatherDots: 1,
      swell: 24,
      lead: 140,
      tail: 320,
      strength: 0.94,
      rimWidth: 22,
      rimUnevenness: 1,
      rimStrength: 0.96,
      rimSoftness: 343,
      cornerRadius: 20,
      rimPulse: 0.68,
      hairlineWidth: 2.0,
      hairlineOpacity: 0.95,
      hairlineWhite: 0.95,
      hairlineLinger: 0.55,
      hairlineFade: 2.9,
      orientation: 0.5,
      particleCount: 84,
      particleSize: 2.1,
      particleReach: 165,
      particleFlight: 34,
      particleGap: 24,
      particleLife: 2.35,
      particleSpread: 1,
      palette: DW_COLORFUL_PALETTE
    };
  }

  function dwTotalDuration(style) {
    return (
      style.anticipation +
      Math.max(
        style.travel * 0.6,
        style.linger + style.rimFade,
        style.linger + style.hairlineLinger + style.hairlineFade,
        style.particleLife
      )
    );
  }

  function dwEvaluateWaveFront(p, src, vw, vh, style, out = {}) {
    const total = dwTotalDuration(style);
    const time = Math.min(Math.max(p, 0), 1) * total;
    const h = time - style.anticipation;
    const u = dwSmoothstep(0, Math.max(style.anticipation, 0.001), time);
    const c = Math.min(Math.max(h / style.travel, 0), 1);
    const d = dwTravelEase(c);
    const squashMax = 1.4;
    const cx = src.x + src.w * 0.5;
    const cy = src.y + src.h * 0.5;
    const halfMin = Math.min(src.w, src.h) * 0.5;
    const span = src.w;
    const spine0 = Math.max(0, span * 0.5 - halfMin);
    const spineDecay = dwSmoothstep(0, 0.45, d);

    let maxReach = 0;
    for (let corner = 0; corner < 4; corner++) {
      const dx = (corner & 1 ? vw : 0) - cx;
      const dy = (corner & 2 ? vh : 0) - cy;
      maxReach = Math.max(maxReach, Math.hypot(dx * squashMax, dy));
    }
    const peakRadius = maxReach + (style.swell + DW_COVER_ZONE) * squashMax;
    const tailFade = 1 - dwSmoothstep(0.2, 0.55, c);
    const baseRadius = halfMin + Math.max(style.launchGap, 0);
    const radius =
      h < 0
        ? baseRadius + style.inhale * (1 - u)
        : baseRadius + (peakRadius + 100 - baseRadius) * d;
    const gatherPeak = Math.min(0.5 * Math.max(style.gatherGlow, 0), 1);
    const clearStart = halfMin - style.rimSoftness;
    const clearEnd = maxReach + (style.rimSoftness + style.swell) * squashMax;

    out.ox = cx;
    out.oy = cy;
    out.tilt = 0;
    out.spine = spine0 * (1 - spineDecay);
    out.radius = radius;
    out.moved = d;
    out.squash = 1 + (squashMax - 1) * dwSmoothstep(0, 0.5, d);
    out.time = time;
    out.energy = dwSmoothstep(0, 0.05, c) * tailFade;
    out.swell = style.swell * dwSmoothstep(0, 0.3, d);
    out.width = vw;
    out.height = vh;
    out.gravity = style.pull * u * (1 - dwSmoothstep(0, 0.22, h));
    out.glow =
      h < 0
        ? gatherPeak * u
        : (gatherPeak + (1 - gatherPeak) * dwSmoothstep(0, 0.07, c)) * tailFade;
    out.clearRadius =
      clearStart +
      (clearEnd - clearStart) *
        dwClearEase((h - style.linger) / Math.max(style.rimFade, 0.01));
    out.hairClearRadius =
      clearStart +
      (clearEnd - clearStart) *
        dwClearEase(
          (h - style.linger - style.hairlineLinger) / Math.max(style.hairlineFade, 0.01)
        );
    out.rim =
      style.rimStrength *
      dwSmoothstep(0, 0.1, c) *
      (1 - dwSmoothstep(0.9, 1, time / total));
    out.sparkle = dwSmoothstep(0, Math.max(style.anticipation, 0.001) * 0.35, time);
    out.flying = Math.max(h, 0);
    out.launched = h > 0;
    out.hasCleared = radius > peakRadius;
    out.ring = false;
    out.sideways = false;
    out.hold = 0;
    return out;
  }

  function dwBuildLumps(timeSec, vw, vh, cornerRadius, rimPulse, outArr) {
    const ex = Math.max(vw * 0.5 - cornerRadius, 0);
    const ey = Math.max(vh * 0.5 - cornerRadius, 0);
    const perimeter = 4 * (ex + ey + 0.5 * Math.PI * cornerRadius);
    for (let i = 0; i < DW_LUMP_COUNT; i++) {
      const u = dwHash(i, 12.9898, 1.3);
      const c = dwHash(i, 78.233, 4.1);
      const d = dwHash(i, 39.425, 2.7);
      const pos =
        (perimeter * (i + 0.35 * u)) / DW_LUMP_COUNT +
        timeSec * (-22 + 44 * c) * (1 + 2 * rimPulse);
      const width = (perimeter / DW_LUMP_COUNT) * (0.2 + 0.25 * d);
      const pulse =
        (0.25 + 0.3 * rimPulse) *
        Math.sin(timeSec * (1.1 + 1.2 * u) * (1 + rimPulse) + i * 2.4);
      outArr[i * 3] = pos;
      outArr[i * 3 + 1] = width;
      outArr[i * 3 + 2] = (0.2 + 2.6 * c) * (1 + pulse);
    }
    return outArr;
  }

  function dwCreateParticles(style) {
    const list = [];
    const count = Math.round(style.particleCount);
    for (let i = 0; i < count; i++) {
      const s = i + 1;
      const frac = (mult) => (s * mult) % 1;
      const n = frac(0.5497004779);
      list.push({
        index: s,
        column: (frac(0.7548776662) * 2 - 1) * 0.92,
        heading: frac(0.7548776662) * 2 * Math.PI,
        pace: 0.35 + 0.72 * Math.sqrt(frac(0.8191725134)),
        drift: 15 + 50 * frac(0.6710436067),
        sway: 3 + 11 * frac(0.4142135624),
        swayRate: 2.5 + 3.5 * frac(0.7320508076),
        twinkleRate: 8 + 12 * frac(0.2360679775),
        phase: frac(0.6180339887) * 2 * Math.PI,
        life: style.particleLife * (0.4 + 0.6 * frac(0.6457513111)),
        size: style.particleSize * (0.55 + 0.45 * n * n),
        brightness: 0.3 + 0.7 * frac(0.6055512755),
        hop: 0.16 + 0.14 * frac(0.1231056256),
        hopOffset: frac(0.472135955)
      });
    }
    return list;
  }

  function dwStepParticle(pt, front, src, style, out) {
    const twinkle = 0.5 + 0.5 * Math.sin(front.time * pt.twinkleRate + pt.phase);
    const lum = pt.brightness * (0.7 + 0.3 * twinkle);
    const spread = Math.min(Math.max(style.particleSpread, 0), 1);
    const cx = src.x + src.w * 0.5;
    const cy = src.y + src.h * 0.5;

    if (!front.launched) {
      const k = front.time / pt.hop + pt.hopOffset;
      const b = Math.floor(k);
      const g = k - b;
      const env = dwSmoothstep(0, 0.25, g) * (1 - dwSmoothstep(0.55, 1, g));
      const fade = 1 - dwSmoothstep(style.anticipation * 0.75, style.anticipation, front.time);
      const alpha = front.sparkle * env * fade * lum * style.gatherDots;
      const halfW = src.w * 0.5;
      const halfH = src.h * 0.5;
      const j = (dwParticleNoise(pt.index, b, 1) * 2 - 1) * (halfW + 24);
      const baseD = style.particleGap + style.particleFlight;
      const reach =
        baseD + Math.max(style.particleReach - baseD, 0) * dwParticleNoise(pt.index, b, 2);
      const halfMin = Math.min(src.w, src.h) * 0.5;
      const distY = halfH + reach;
      const clampedX = Math.min(Math.max(j, -halfW + halfMin), halfW - halfMin);
      const px = cx + j;
      const py = cy - distY;
      const vx = cx + clampedX - px;
      const vy = cy - halfH - py;
      const vLen = Math.max(Math.hypot(vx, vy), 1);
      const travel = style.particleFlight * g * g;
      out.x = px + (vx / vLen) * travel;
      out.y = py + (vy / vLen) * travel;
      out.a = alpha;
      return out;
    }

    const alpha = (1 - dwSmoothstep(pt.life * 0.55, pt.life, front.flying)) * lum;
    const sway =
      pt.sway *
      Math.sin(pt.swayRate * front.flying + pt.phase) *
      Math.min(front.flying / 0.25, 1);
    const halfMin = Math.min(src.w, src.h) * 0.5;
    const widen = 1 + 0.22 * front.moved * pt.pace * spread;
    const xOff = pt.column * (src.w * 0.5) * widen + sway;
    const yOff =
      (halfMin + (front.radius - halfMin) * pt.pace * spread) *
        (1 - 0.3 * pt.column * pt.column) +
      pt.drift * front.flying * spread;
    out.x = front.ox + xOff;
    out.y = front.oy - yOff;
    out.a = alpha;
    return out;
  }

  const DW_QUAD_VS = `#version 300 es
in vec2 aPos;
void main() {
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

  const DW_WAVE_FS = `#version 300 es
precision highp float;
uniform vec2 uSize;
uniform vec2 uPx;
uniform float uF[19];
uniform vec3 uPal[9];
uniform int uPalCount;
uniform vec3 uAhead;
uniform vec3 uBehind;
uniform float uLead;
uniform float uTail;
uniform float uStrength;
uniform float uRimWidth;
uniform float uRimSoftness;
uniform float uCorner;
uniform float uUneven;
uniform float uPulse;
uniform float uHairW;
uniform float uHairO;
uniform float uHairWhite;
uniform vec3 uLumps[${DW_LUMP_COUNT}];
out vec4 outColor;

const float PI = 3.14159265;

struct Field { float d; vec2 n; vec2 q; vec2 raw; float g; };

Field fieldAt(vec2 p) {
  vec2 raw = p - vec2(uF[0], uF[1]);
  float cs = cos(uF[14]), sn = sin(uF[14]);
  vec2 q = vec2(cs * raw.x + sn * raw.y, -sn * raw.x + cs * raw.y);
  float spine = uF[2], radius = uF[3], squash = uF[4], time = uF[5], swell = uF[7];
  float mx = q.x * squash;
  vec2 v = vec2(max(abs(mx) - spine, 0.0), q.y);
  float l = max(length(v), 1e-3);
  vec2 grad = vec2(v.x * sign(q.x) * squash, v.y) / l;
  float g = max(length(grad), 1e-3);
  float s = mx * 0.0058;
  float bend = 0.62 * sin(s + time * 1.1) + 0.38 * sin(s * 2.1 - time * 1.5 + 1.7);
  vec2 n = grad / g;
  Field o;
  o.d = (l - radius) / g + swell * bend;
  o.n = vec2(cs * n.x - sn * n.y, sn * n.x + cs * n.y);
  o.q = q;
  o.raw = raw;
  o.g = g;
  return o;
}

float continuousRectSDF(vec2 p, vec2 halfSize, float radius) {
  float a = min(radius * 1.528665, min(halfSize.x, halfSize.y));
  vec2 q = abs(p) - (halfSize - a);
  if (q.x <= 0.0 || q.y <= 0.0) return max(abs(p.x) - halfSize.x, abs(p.y) - halfSize.y);
  const float n = 3.26;
  vec2 u = q / a;
  float norm = pow(pow(u.x, n) + pow(u.y, n), 1.0 / n);
  vec2 gg = pow(u / max(norm, 1e-4), vec2(n - 1.0));
  return (norm - 1.0) * a / max(length(gg), 1e-3);
}

vec2 perimeterAt(vec2 p, vec2 halfSize, float r) {
  float ex = max(halfSize.x - r, 0.0);
  float ey = max(halfSize.y - r, 0.0);
  float arc = 0.5 * PI * r;
  float P = 4.0 * (ex + ey + arc);
  float ax = abs(p.x), ay = abs(p.y);
  if (ax > ex && ay > ey) {
    vec2 v = p - vec2(sign(p.x) * ex, sign(p.y) * ey);
    float a, base;
    if (p.x >= 0.0 && p.y < 0.0) { a = atan(v.x, -v.y); base = ex; }
    else if (p.x >= 0.0) { a = atan(v.y, v.x); base = ex + arc + 2.0 * ey; }
    else if (p.y >= 0.0) { a = atan(-v.x, v.y); base = 3.0 * ex + 2.0 * arc + 2.0 * ey; }
    else { a = atan(-v.y, -v.x); base = 3.0 * ex + 3.0 * arc + 4.0 * ey; }
    return vec2(base + r * clamp(a, 0.0, 0.5 * PI), P);
  }
  bool sideHit = ax > ex ? true : (ay > ey ? false : (halfSize.x - ax) < (halfSize.y - ay));
  if (sideHit) return vec2(p.x >= 0.0 ? ex + arc + (p.y + ey) : 3.0 * ex + 3.0 * arc + 2.0 * ey + (ey - p.y), P);
  return vec2(p.y < 0.0 ? (p.x >= 0.0 ? p.x : P + p.x) : ex + 2.0 * arc + 2.0 * ey + (ex - p.x), P);
}

float rimThickness(float s, float P) {
  float t = 0.08;
  for (int i = 0; i < ${DW_LUMP_COUNT}; i++) {
    float ds = s - uLumps[i].x;
    ds -= P * floor(ds / P + 0.5);
    float k = ds / uLumps[i].y;
    t += uLumps[i].z * exp(-k * k);
  }
  return t / 1.0498;
}

float dither(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))) - 0.5; }

vec3 paletteAt(float u) {
  float x = fract(u) * float(uPalCount);
  int i = min(int(x), uPalCount - 1);
  int j = i + 1 == uPalCount ? 0 : i + 1;
  float m = fract(x);
  m = m * m * (3.0 - 2.0 * m);
  return mix(uPal[i], uPal[j], m);
}

vec3 oklabToSRGB(vec3 c) {
  float l = c.x + 0.3963377774 * c.y + 0.2158037573 * c.z;
  float m = c.x - 0.1055613458 * c.y - 0.0638541728 * c.z;
  float s = c.x - 0.0894841775 * c.y - 1.2914855480 * c.z;
  l = l * l * l; m = m * m * m; s = s * s * s;
  vec3 lin = clamp(vec3(
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
  ), 0.0, 1.0);
  return mix(12.92 * lin, 1.055 * pow(lin, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), lin));
}

void main() {
  vec2 p = vec2(gl_FragCoord.x, uPx.y - gl_FragCoord.y) * (uSize.x / uPx.x);
  Field w = fieldAt(p);
  float d = w.d, time = uF[5], glow = uF[11], rim = uF[13];
  vec2 c = p - uSize * 0.5;
  float inset = max(-continuousRectSDF(c, uSize * 0.5, uCorner), 0.0);
  bool nearEdge = rim > 0.0 && inset < max(uRimWidth * 2.2 * (1.0 + 1.9 * uUneven), uHairW * 0.5 + 0.75);
  if (glow <= 0.0 && !nearEdge) {
    outColor = vec4(0.0);
    return;
  }

  float along = w.q.x * 0.0068;
  float lobes = 0.5 + 0.5 * sin(along * 1.3 + time * 1.4) * cos(along * 0.6 - time * 0.7 + 1.2);
  float bandA = 0.0;
  if (glow > 0.0 && d < uLead) {
    if (d >= 0.0) {
      float k = 1.0 - d / uLead;
      bandA = k * k * k * (k * (k * 6.0 - 15.0) + 10.0);
    } else {
      bandA = pow(1.0 - clamp(-d / (uTail * mix(0.6, 1.3, lobes)), 0.0, 1.0), 2.3);
    }
    bandA *= glow * uStrength * mix(0.6, 1.0, exp(-inset / 140.0));
  }

  float aroundA = atan(c.y / uSize.y, c.x / uSize.x);
  float rimA = 0.0;
  float hairA = 0.0;
  float shimmer = 0.5;
  if (nearEdge) {
    vec2 edge = perimeterAt(c, uSize * 0.5, uCorner);
    float thickness = 1.0;
    if (uUneven > 0.0) thickness = max(1.0 + (rimThickness(edge.x, edge.y) - 1.0) * uUneven, 0.04);
    float hk = inset / (uRimWidth * thickness);
    float hug = exp(-hk * hk);
    float reached = 1.0 - smoothstep(-uLead * 0.7, uLead * 0.5, d);
    float kept = smoothstep(-uRimSoftness, uRimSoftness, d + (uF[3] - uF[12]) / w.g);
    shimmer = 0.5 + 0.5 * sin(time * 3.4 - edge.x / edge.y * 4.0 * PI);
    rimA = hug * reached * kept * rim * mix(1.0, 0.7 + 0.3 * shimmer, uPulse);
    if (uHairW > 0.0) {
      float line = 1.0 - smoothstep(uHairW * 0.5, uHairW * 0.5 + 0.75, inset);
      float hairKept = smoothstep(-uRimSoftness, uRimSoftness, d + (uF[3] - uF[18]) / w.g);
      hairA = line * reached * hairKept * rim * uHairO
        * mix(0.5, 1.0, smoothstep(0.1, 1.5, thickness))
        * mix(1.0, 0.55 + 0.45 * shimmer, uPulse);
    }
  }

  float a = 1.0 - (1.0 - bandA) * (1.0 - rimA);
  float total = 1.0 - (1.0 - a) * (1.0 - hairA);
  if (total <= 0.0005) {
    outColor = vec4(0.0);
    return;
  }

  float flow = 0.62 + along * 0.2 + time * 0.13 + d * 0.0015 + 0.05 * sin(w.q.y * 0.009 + time);
  vec3 lab = paletteAt(flow);
  lab = mix(lab, uAhead, 0.5 * exp(-pow((d - 30.0) / 50.0, 2.0)));
  lab = mix(lab, uBehind, 0.5 * exp(-pow((d + 84.0) / 72.0, 2.0)));
  lab.yz *= 1.22;
  lab = mix(lab, vec3(0.99, 0.0, 0.0), 0.7 * exp(-pow((d + 8.0) / 26.0, 2.0)));
  vec3 rimLab = paletteAt(aroundA / (2.0 * PI) + time * (0.12 + 0.25 * uPulse) + inset * 0.0012);
  rimLab.yz *= 1.1;
  lab = mix(lab, rimLab, rimA / (rimA + bandA + 1e-4));
  vec3 rgb = oklabToSRGB(lab);
  if (hairA > 0.0) {
    vec3 hair = mix(oklabToSRGB(rimLab), vec3(1.0), uHairWhite * (0.5 + 0.5 * shimmer));
    rgb = (rgb * a * (1.0 - hairA) + hair * hairA) / total;
  }
  float noise = dither(gl_FragCoord.xy) * 2.0 / 255.0;
  float over = clamp(total + noise, 0.0, 1.0);
  outColor = vec4(clamp(rgb + noise, 0.0, 1.0) * over, over);
}`;

  const DW_DOT_VS = `#version 300 es
in vec3 aDot;
uniform vec2 uSize;
uniform float uPoint;
out float vA;
void main() {
  vec2 clip = vec2(aDot.x / uSize.x * 2.0 - 1.0, 1.0 - aDot.y / uSize.y * 2.0);
  gl_Position = vec4(clip, 0.0, 1.0);
  gl_PointSize = uPoint;
  vA = aDot.z;
}`;

  const DW_DOT_FS = `#version 300 es
precision highp float;
in float vA;
uniform float uScale;
uniform float uPoint;
out vec4 outColor;
void main() {
  float a = fract(vA);
  float size = floor(vA) / 10.0;
  float r = length(gl_PointCoord - 0.5) * uPoint;
  float edge = size * uScale * 0.5;
  float cov = clamp(edge - r + 0.5, 0.0, 1.0);
  outColor = vec4(vec3(1.0) * a * cov, a * cov);
}`;

  function dwCompileProgram(gl, vsSource, fsSource) {
    const compile = (type, src) => {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(sh);
        gl.deleteShader(sh);
        throw new Error(log || 'Shader compile error');
      }
      return sh;
    };
    const prog = gl.createProgram();
    const vs = compile(gl.VERTEX_SHADER, vsSource);
    const fs = compile(gl.FRAGMENT_SHADER, fsSource);
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.bindAttribLocation(prog, 0, 'aPos');
    gl.bindAttribLocation(prog, 0, 'aDot');
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(prog);
      gl.deleteProgram(prog);
      throw new Error(log || 'Program link error');
    }
    const locs = new Map();
    return {
      p: prog,
      loc: (name) => {
        if (!locs.has(name)) locs.set(name, gl.getUniformLocation(prog, name));
        return locs.get(name);
      }
    };
  }

  function playFullscreenWaveGlow() {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const now = performance.now();
    if (now - lastGlowStartAt < 2500) return;
    lastGlowStartAt = now;

    if (typeof activeWaveCleanup === 'function') {
      try {
        activeWaveCleanup();
      } catch {
        // Ignore cleanup errors
      }
      activeWaveCleanup = null;
    }

    const canvas = document.createElement('canvas');
    canvas.id = 'arcflow-fullscreen-wave-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.cssText = [
      'position:fixed !important',
      'inset:0 !important',
      'width:100vw !important',
      'height:100vh !important',
      'pointer-events:none !important',
      'z-index:2147483647 !important',
      'display:block !important',
      'background:transparent !important'
    ].join(';');
    document.documentElement.appendChild(canvas);

    const gl = canvas.getContext('webgl2', {
      antialias: false,
      premultipliedAlpha: true,
      alpha: true,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false
    });

    if (!gl) {
      // Lightweight CSS fallback if WebGL2 is unavailable
      canvas.remove();
      const fallback = document.createElement('div');
      fallback.setAttribute('aria-hidden', 'true');
      fallback.style.cssText = [
        'position:fixed !important',
        'inset:0 !important',
        'pointer-events:none !important',
        'z-index:2147483647 !important',
        'border-radius:16px !important',
        'box-shadow:inset 0 0 42px 10px rgba(180,40,230,0.65), inset 0 0 90px 18px rgba(40,140,255,0.45), inset 0 0 22px 2px rgba(255,201,21,0.75) !important',
        'opacity:0 !important',
        'transition:opacity 420ms ease-out !important'
      ].join(';');
      document.documentElement.appendChild(fallback);
      requestAnimationFrame(() => {
        fallback.style.setProperty('opacity', '1', 'important');
        setTimeout(() => {
          fallback.style.setProperty('opacity', '0', 'important');
          setTimeout(() => fallback.remove(), 500);
        }, 1400);
      });
      return;
    }

    let mainProg;
    let dotProg;
    try {
      mainProg = dwCompileProgram(gl, DW_QUAD_VS, DW_WAVE_FS);
      dotProg = dwCompileProgram(gl, DW_DOT_VS, DW_DOT_FS);
    } catch {
      canvas.remove();
      return;
    }

    const quadBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

    const dotsBuf = gl.createBuffer();
    const baseStyle = dwCreateDefaultStyle();
    const particles = dwCreateParticles(baseStyle);
    const dotsData = new Float32Array(particles.length * 3);
    const lumpsData = new Float32Array(DW_LUMP_COUNT * 3);
    const fieldArr = new Float32Array(19);
    const frontState = {};
    const particleSpot = { x: 0, y: 0, a: 0 };

    const palCount = Math.min(baseStyle.palette.colors.length, 9);
    const palFlat = new Float32Array(27);
    for (let i = 0; i < palCount; i++) {
      palFlat.set(dwSrgbToOklab(baseStyle.palette.colors[i]), i * 3);
    }
    const aheadLab = new Float32Array(dwSrgbToOklab(baseStyle.palette.ahead));
    const behindLab = new Float32Array(dwSrgbToOklab(baseStyle.palette.behind));

    const totalSec = dwTotalDuration(baseStyle);
    const durationMs = totalSec * 1000;
    const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096;
    let rafId = 0;
    let startTime = -1;
    let cleanedUp = false;

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (rafId) cancelAnimationFrame(rafId);
      try {
        gl.deleteProgram(mainProg.p);
        gl.deleteProgram(dotProg.p);
        gl.deleteBuffer(quadBuf);
        gl.deleteBuffer(dotsBuf);
      } catch {
        // Ignore GL disposal errors
      }
      canvas.remove();
      if (activeWaveCleanup === cleanup) activeWaveCleanup = null;
    };
    activeWaveCleanup = cleanup;

    const frame = (ts) => {
      if (cleanedUp) return;
      if (startTime < 0) startTime = ts;
      const progress = Math.min(Math.max((ts - startTime) / durationMs, 0), 1);
      if (progress >= 1 || gl.isContextLost()) {
        cleanup();
        return;
      }

      const cssW = Math.max(window.innerWidth || 1, 1);
      const cssH = Math.max(window.innerHeight || 1, 1);
      const k = Math.min(Math.max(Math.sqrt((cssW * cssH) / (393 * 852)), 0.6), 2.2);
      const vw = cssW / k;
      const vh = cssH / k;
      const dpr = window.devicePixelRatio || 1;
      const scalePx = Math.min(dpr, Math.sqrt(9e6 / (cssW * cssH)), maxTex / cssW, maxTex / cssH);
      const pxW = Math.max(1, Math.round(cssW * scalePx));
      const pxH = Math.max(1, Math.round(cssH * scalePx));

      if (canvas.width !== pxW || canvas.height !== pxH) {
        canvas.width = pxW;
        canvas.height = pxH;
      }

      const rawRadius = Math.max(Number(currentSettings.cornerRadius ?? 12), 18);
      const cornerRadius = rawRadius / k;
      const sqrtK = Math.sqrt(k);
      const hairlineWidth = baseStyle.hairlineWidth / sqrtK;
      const particleSize = baseStyle.particleSize / sqrtK;

      const srcSpanCss = Math.min(cssW - 48 * k, 520 * k);
      const src = {
        x: (cssW - srcSpanCss) * 0.5 / k,
        y: (cssH - 54 * k) / k,
        w: srcSpanCss / k,
        h: 54
      };

      dwEvaluateWaveFront(progress, src, vw, vh, baseStyle, frontState);
      dwBuildLumps(
        progress * totalSec,
        vw,
        vh,
        cornerRadius,
        baseStyle.rimPulse,
        lumpsData
      );

      let dotCount = 0;
      if (frontState.time > 0) {
        for (let i = 0; i < particles.length; i++) {
          const pt = particles[i];
          dwStepParticle(pt, frontState, src, baseStyle, particleSpot);
          if (particleSpot.a > 0.002) {
            dotsData[dotCount * 3] = particleSpot.x;
            dotsData[dotCount * 3 + 1] = particleSpot.y;
            dotsData[dotCount * 3 + 2] =
              Math.floor(pt.size * 10) + Math.min(particleSpot.a, 0.999);
            dotCount++;
          }
        }
      }

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, pxW, pxH);
      gl.disable(gl.BLEND);
      gl.useProgram(mainProg.p);

      fieldArr[0] = frontState.ox;
      fieldArr[1] = frontState.oy;
      fieldArr[2] = frontState.spine;
      fieldArr[3] = frontState.radius;
      fieldArr[4] = frontState.squash;
      fieldArr[5] = frontState.time;
      fieldArr[6] = 0;
      fieldArr[7] = frontState.swell;
      fieldArr[8] = frontState.width;
      fieldArr[9] = frontState.height;
      fieldArr[10] = 0;
      fieldArr[11] = frontState.glow;
      fieldArr[12] = frontState.clearRadius;
      fieldArr[13] = frontState.rim;
      fieldArr[14] = frontState.tilt;
      fieldArr[15] = 0;
      fieldArr[16] = 0;
      fieldArr[17] = frontState.launched ? 1 : 0;
      fieldArr[18] = frontState.hairClearRadius;

      gl.uniform2f(mainProg.loc('uSize'), vw, vh);
      gl.uniform2f(mainProg.loc('uPx'), pxW, pxH);
      gl.uniform1fv(mainProg.loc('uF'), fieldArr);
      gl.uniform3fv(mainProg.loc('uPal'), palFlat);
      gl.uniform1i(mainProg.loc('uPalCount'), palCount);
      gl.uniform3fv(mainProg.loc('uAhead'), aheadLab);
      gl.uniform3fv(mainProg.loc('uBehind'), behindLab);
      gl.uniform1f(mainProg.loc('uLead'), baseStyle.lead);
      gl.uniform1f(mainProg.loc('uTail'), baseStyle.tail);
      gl.uniform1f(mainProg.loc('uStrength'), baseStyle.strength);
      gl.uniform1f(mainProg.loc('uRimWidth'), baseStyle.rimWidth);
      gl.uniform1f(mainProg.loc('uRimSoftness'), baseStyle.rimSoftness);
      gl.uniform1f(mainProg.loc('uCorner'), cornerRadius);
      gl.uniform1f(mainProg.loc('uUneven'), baseStyle.rimUnevenness);
      gl.uniform1f(mainProg.loc('uPulse'), baseStyle.rimPulse);
      gl.uniform1f(mainProg.loc('uHairW'), hairlineWidth);
      gl.uniform1f(mainProg.loc('uHairO'), baseStyle.hairlineOpacity);
      gl.uniform1f(mainProg.loc('uHairWhite'), baseStyle.hairlineWhite);
      gl.uniform3fv(mainProg.loc('uLumps'), lumpsData);

      gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      if (dotCount > 0) {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.useProgram(dotProg.p);
        gl.uniform2f(dotProg.loc('uSize'), vw, vh);
        const pxPerPt = pxW / vw;
        gl.uniform1f(dotProg.loc('uScale'), pxPerPt);
        gl.uniform1f(dotProg.loc('uPoint'), Math.ceil((particleSize + 1) * pxPerPt) + 2);
        gl.bindBuffer(gl.ARRAY_BUFFER, dotsBuf);
        gl.bufferData(gl.ARRAY_BUFFER, dotsData.subarray(0, dotCount * 3), gl.DYNAMIC_DRAW);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
        gl.drawArrays(gl.POINTS, 0, dotCount);
        gl.disable(gl.BLEND);
      }

      rafId = requestAnimationFrame(frame);
    };

    rafId = requestAnimationFrame(frame);
  }

  function resolveEffectiveThemeMode(settings) {
    const mode = settings.uiTheme || 'light';
    if (mode === 'auto') {
      return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }
    return mode;
  }

  function resolveFrameColor(settings) {
    if (settings.framePreset === 'custom' && settings.frameColor) {
      return settings.frameColor;
    }

    const effectiveMode = resolveEffectiveThemeMode(settings);
    const preset = settings.framePreset || 'arc-lavender';

    // Keep bezel color 100% unified with the active Light/Dark UI theme
    if (effectiveMode === 'light') {
      if (LIGHT_PRESETS.has(preset)) {
        return PRESET_COLORS[preset];
      }
      return PRESET_COLORS['arc-lavender'];
    }

    if (effectiveMode === 'dark') {
      if (DARK_PRESETS.has(preset)) {
        return PRESET_COLORS[preset];
      }
      return PRESET_COLORS.obsidian;
    }

    return PRESET_COLORS[preset] || '#ebecf7';
  }

  function resolveBorderGlow(hexColor, showBorder) {
    if (!showBorder) return 'transparent';
    const clean = (hexColor || '#ebecf7').replace('#', '');
    if (clean.length === 6) {
      const r = parseInt(clean.slice(0, 2), 16);
      const g = parseInt(clean.slice(2, 4), 16);
      const b = parseInt(clean.slice(4, 6), 16);
      const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
      return luminance > 0.6 ? 'rgba(0, 0, 0, 0.08)' : 'rgba(255, 255, 255, 0.12)';
    }
    return 'rgba(0, 0, 0, 0.08)';
  }

  function ensureFrameDOM() {
    if (frameRoot && document.documentElement.contains(frameRoot)) {
      return frameRoot;
    }
    const existing = document.getElementById('dia-chrome-tweaks-frame-root');
    if (existing) {
      frameRoot = existing;
      return frameRoot;
    }

    const root = document.createElement('div');
    root.id = 'dia-chrome-tweaks-frame-root';
    root.setAttribute('aria-hidden', 'true');

    const edges = ['top', 'bottom', 'left', 'right'];
    for (const pos of edges) {
      const edge = document.createElement('div');
      edge.className = `dia-frame-edge dia-frame-edge--${pos}`;
      root.appendChild(edge);
    }

    const cutout = document.createElement('div');
    cutout.className = 'dia-frame-inner-cutout';
    root.appendChild(cutout);

    document.documentElement.appendChild(root);
    frameRoot = root;
    return frameRoot;
  }

  function applyFrameVariables() {
    const html = document.documentElement;
    if (!html) return;

    ensureFrameDOM();

    const color = resolveFrameColor(currentSettings);
    const glow = resolveBorderGlow(color, currentSettings.showInnerBorder);
    const effectiveBezel = currentSettings.edgeToEdge ? 0 : Number(currentSettings.bezelSize ?? 10);
    const effectiveRadius = currentSettings.edgeToEdge ? 0 : Number(currentSettings.cornerRadius ?? 12);

    html.style.setProperty('--dia-bezel-size', `${effectiveBezel}px`);
    html.style.setProperty('--dia-corner-radius', `${effectiveRadius}px`);
    html.style.setProperty('--dia-frame-color', color);
    html.style.setProperty('--dia-border-glow', glow);

    html.setAttribute('data-dia-edge-to-edge', currentSettings.edgeToEdge ? 'true' : 'false');
    html.setAttribute(
      'data-dia-square-sidebar-corners',
      currentSettings.squareSidebarCorners ? 'true' : 'false'
    );
    html.setAttribute(
      'data-dia-material',
      currentSettings.framePreset === 'glass' ? 'glass' : 'solid'
    );
    html.setAttribute(
      'data-dia-inset-content',
      currentSettings.insetContent ? 'true' : 'false'
    );

    const htmlElementFullscreen = Boolean(
      document.fullscreenElement || document.webkitFullscreenElement
    );

    const shouldActivate =
      currentSettings.enabled &&
      !htmlElementFullscreen &&
      !currentSettings.edgeToEdge &&
      isBrowserFullscreen;

    html.setAttribute('data-dia-bezel-active', shouldActivate ? 'true' : 'false');
  }

  async function syncWindowState() {
    let shouldPlayGlow = false;
    try {
      const response = await chrome.runtime.sendMessage({ type: 'DIA_GET_WINDOW_STATE' });
      if (response && typeof response.isFullscreen === 'boolean') {
        const transitionedToFullscreen =
          wasBrowserFullscreen === false && response.isFullscreen === true;
        isBrowserFullscreen = response.isFullscreen;
        wasBrowserFullscreen = response.isFullscreen;
        if (response.isFullscreen) {
          currentSettings.enabled = true;
        }
        if (response.playFullscreenGlow) {
          pendingFullscreenGlow = true;
        }
        if (pendingFullscreenGlow || transitionedToFullscreen) {
          shouldPlayGlow = true;
        }
      }
    } catch {
      // Keep the previous confirmed state if the worker is unavailable.
    }
    applyFrameVariables();
    if (shouldPlayGlow && currentSettings.enabled && isBrowserFullscreen) {
      pendingFullscreenGlow = false;
      playFullscreenWaveGlow();
    }
  }

  async function init() {
    try {
      const stored = await chrome.storage.sync.get(DEFAULT_SETTINGS);
      currentSettings = { ...DEFAULT_SETTINGS, ...stored };
      if (!currentSettings.userChangedTheme && currentSettings.uiTheme === 'light' && DARK_PRESETS.has(currentSettings.framePreset)) {
        currentSettings.framePreset = 'arc-lavender';
        currentSettings.frameColor = '#ebecf7';
      }
    } catch {
      currentSettings = { ...DEFAULT_SETTINGS };
    }

    await syncWindowState();

    const onResize = () => {
      syncWindowState();
    };
    const onFullscreenChange = () => {
      syncWindowState();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        syncWindowState();
      }
    };
    const colorSchemeQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const onColorSchemeChange = () => {
      applyFrameVariables();
    };
    const onStorageChanged = (changes, area) => {
      if (area !== 'sync' && area !== 'local') return;
      for (const [key, change] of Object.entries(changes)) {
        if (key in currentSettings && change.newValue !== undefined) {
          currentSettings[key] = change.newValue;
        }
      }
      applyFrameVariables();
    };
    const onRuntimeMessage = (message, _sender, sendResponse) => {
      if (message?.type === 'DIA_WINDOW_STATE_CHANGED') {
        const nextFullscreen = Boolean(message.isFullscreen);
        const transitionedToFullscreen =
          wasBrowserFullscreen === false && nextFullscreen === true;
        isBrowserFullscreen = nextFullscreen;
        wasBrowserFullscreen = nextFullscreen;
        if (nextFullscreen) {
          currentSettings.enabled = true;
        }
        if (message.playFullscreenGlow) {
          pendingFullscreenGlow = true;
        }
        applyFrameVariables();
        if (
          (pendingFullscreenGlow || transitionedToFullscreen) &&
          currentSettings.enabled &&
          isBrowserFullscreen
        ) {
          pendingFullscreenGlow = false;
          playFullscreenWaveGlow();
        }
        sendResponse({ ok: true });
      } else if (message?.type === 'DIA_SETTINGS_UPDATED' && message.settings) {
        currentSettings = { ...currentSettings, ...message.settings };
        applyFrameVariables();
        sendResponse({ ok: true });
      }
      return false;
    };

    window.addEventListener('resize', onResize, { passive: true });
    document.addEventListener('fullscreenchange', onFullscreenChange);
    document.addEventListener('visibilitychange', onVisibilityChange);
    colorSchemeQuery.addEventListener('change', onColorSchemeChange);
    chrome.storage.onChanged.addListener(onStorageChanged);
    chrome.runtime.onMessage.addListener(onRuntimeMessage);

    window.__workspaceFrameCleanup = () => {
      if (typeof activeWaveCleanup === 'function') {
        try { activeWaveCleanup(); } catch {}
      }
      window.removeEventListener('resize', onResize);
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      colorSchemeQuery.removeEventListener('change', onColorSchemeChange);
      chrome.storage.onChanged.removeListener(onStorageChanged);
      chrome.runtime.onMessage.removeListener(onRuntimeMessage);
      document.getElementById('dia-chrome-tweaks-frame-root')?.remove();
    };
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
