#version 450

layout(push_constant) uniform BakePC {
    int face;
    int backdrop_id;
    float time;
    int pad;
} pc;

layout(location = 0) in vec2 vUv;
layout(location = 0) out vec4 outColor;

float hash(vec3 p) {
    p = fract(p * 0.1031);
    p += dot(p, p.zyx + 31.32);
    return fract((p.x + p.y) * p.z);
}

float noise(vec3 p) {
    vec3 i = floor(p);
    vec3 f = p - i;
    f = f * f * (3.0 - 2.0 * f);
    vec2 e = vec2(0.0, 1.0);
    return mix(
        mix(mix(hash(i), hash(i + e.yxx), f.x), mix(hash(i + e.xyx), hash(i + e.yyx), f.x), f.y),
        mix(mix(hash(i + e.xxy), hash(i + e.yxy), f.x), mix(hash(i + e.xyy), hash(i + e.yyy), f.x), f.y),
        f.z);
}

float fbm(vec3 p) {
    return noise(p) * 0.5 + noise(p * 2.03 + 11.0) * 0.27 + noise(p * 4.1 + 23.0) * 0.15 + noise(p * 8.3 + 5.0) * 0.08;
}

float stars(vec3 dir, float density, float rarity) {
    vec3 p = dir * density;
    vec3 i = floor(p);
    float h = hash(i + 100.0);
    float dist = distance(p, i + 0.5);
    return h > rarity ? smoothstep(0.32, 0.05, dist) * (0.35 + 0.65 * fract(h * 917.0)) : 0.0;
}

vec3 cubeDir(int face, vec2 uv) {
    if (face == 0) return normalize(vec3( 1.0, -uv.y, -uv.x)); // +X
    if (face == 1) return normalize(vec3(-1.0, -uv.y,  uv.x)); // -X
    if (face == 2) return normalize(vec3( uv.x,  1.0,  uv.y)); // +Y
    if (face == 3) return normalize(vec3( uv.x, -1.0, -uv.y)); // -Y
    if (face == 4) return normalize(vec3( uv.x, -uv.y,  1.0)); // +Z
    return normalize(vec3(-uv.x, -uv.y, -1.0));                 // -Z
}

vec3 skySwirls(vec3 d, float uTime) {
    vec3 p = d;
    float glow = 0.0;
    float rings = 0.0;
    for (int i = 0; i < 6; i++) {
        vec3 c = i == 0 ? vec3(-0.40, 0.42, -0.81) : i == 1 ? vec3(0.46, 0.55, -0.70)
               : i == 2 ? vec3(0.87, 0.35, 0.34) : i == 3 ? vec3(-0.85, 0.40, 0.34)
               : i == 4 ? vec3(0.10, 0.45, 0.89) : vec3(0.05, 0.99, 0.10);
        c = normalize(c);
        float r = distance(d, c);
        float a = 3.6 * exp(-r * r * 9.0) * (mod(float(i), 2.0) * 2.0 - 1.0);
        p = p * cos(a) + cross(c, p) * sin(a) + c * dot(c, p) * (1.0 - cos(a));
        glow += exp(-r * r * 90.0);
        rings += exp(-r * r * 22.0) * (0.5 + 0.5 * sin(r * 85.0 - uTime * 0.5));
    }
    float flow = noise(p * 2.6 + vec3(0.0, uTime * 0.015, 0.0));
    float stroke = 0.5 + 0.5 * sin(flow * 48.0 + noise(d * 22.0) * 2.5);
    float tone = clamp(flow * 0.75 + stroke * 0.35 - 0.1, 0.0, 1.0);
    vec3 col = mix(vec3(0.0627, 0.1255, 0.3529), vec3(0.2941, 0.5137, 0.7490), tone);
    col = mix(col, vec3(0.6118, 0.7647, 0.8353), smoothstep(0.72, 1.0, tone) * 0.6);
    col = mix(col, vec3(0.9137, 0.7255, 0.2863), clamp(rings * 0.75, 0.0, 0.8));
    col = mix(col, vec3(1.0, 0.9412, 0.6902), clamp(glow, 0.0, 1.0));
    float hill = 0.05 + 0.13 * noise(vec3(d.x, 0.0, d.z) * 2.6 + 7.0);
    vec3 land = mix(vec3(0.0471, 0.1020, 0.2000), vec3(0.1412, 0.3137, 0.4157),
                    0.5 + 0.5 * sin((d.y - hill) * 70.0 + noise(d * 9.0) * 5.0));
    land = mix(land, vec3(0.0431, 0.0902, 0.1882), smoothstep(0.0, -0.35, d.y));
    return mix(land, col, smoothstep(-0.006, 0.006, d.y - hill));
}

vec3 skySynthwave(vec3 d, float uTime) {
    float y = d.y;
    vec3 col = mix(vec3(0.9412, 0.3490, 0.4784), vec3(0.4784, 0.1098, 0.4706), smoothstep(0.0, 0.28, y));
    col = mix(col, vec3(0.0745, 0.0314, 0.1961), smoothstep(0.18, 0.75, y));
    col += stars(d, 70.0, 0.985) * smoothstep(0.3, 0.6, y);
    vec3 sunDir = normalize(vec3(0.0, 0.36, -1.0));
    float r = distance(d, sunDir);
    float h = (y - sunDir.y) / 0.3;
    float slit = smoothstep(0.0, 0.08, sin((h * 9.0 + uTime * 0.12) * 3.14159) + 0.95 + h * 1.4);
    vec3 sun = mix(vec3(1.0, 0.2392, 0.5451), vec3(1.0, 0.8314, 0.3686), smoothstep(-0.9, 0.9, h));
    col += vec3(1.0, 0.3098, 0.5412) * 0.4 * exp(-r * r * 9.0);
    col = mix(col, sun, smoothstep(0.303, 0.297, r) * slit);
    vec2 az = normalize(d.xz + 1e-5);
    float ridge = noise(vec3(az * 5.0, 1.0)) * 0.7 + noise(vec3(az * 14.0, 5.0)) * 0.3;
    float peak = ridge * mix(0.1, 0.26, smoothstep(-0.95, -0.3, az.y));
    float edge = y - peak;
    col = mix(vec3(0.1020, 0.0314, 0.2196), col, smoothstep(-0.003, 0.003, edge));
    col += vec3(0.2078, 0.8784, 1.0) * 0.7 * exp(-abs(edge) * 260.0);
    return mix(col, vec3(0.0706, 0.0235, 0.1647), smoothstep(0.0, -0.05, y));
}

vec3 skyNebula(vec3 d, float uTime) {
    vec3 q = d * 1.7 + vec3(uTime * 0.006, 0.0, uTime * 0.004);
    float warp = fbm(q);
    float gas = fbm(q * 1.5 + warp * 2.4 + 3.0);
    float dust = smoothstep(0.35, 0.75, gas);
    vec3 col = mix(vec3(0.0275, 0.0235, 0.0941), vec3(0.2627, 0.1255, 0.4784), smoothstep(0.25, 0.7, warp));
    col = mix(col, vec3(0.7529, 0.2627, 0.5608), dust * 0.75);
    col = mix(col, vec3(0.2235, 0.6392, 0.7686), smoothstep(0.55, 0.8, warp) * (1.0 - dust) * 0.9);
    col += vec3(1.0, 0.8157, 0.6588) * pow(dust * warp, 3.0) * 1.3;
    return col + (stars(d, 60.0, 0.975) + stars(d.zxy, 110.0, 0.985) * 0.6) * (1.0 - dust * 0.7);
}

vec3 skyInkMountains(vec3 d, float uTime) {
    float y = d.y;
    vec3 col = mix(vec3(0.8471, 0.7137, 0.5922), vec3(0.4353, 0.5412, 0.5765), smoothstep(0.02, 0.6, y));
    col += (noise(d * 3.0 + uTime * 0.01) - 0.5) * 0.09;
    float r = distance(d, normalize(vec3(0.62, 0.5, -1.0)));
    col = mix(col, vec3(0.7216, 0.2549, 0.1843), smoothstep(0.123, 0.117, r) * 0.9);
    vec2 az = normalize(d.xz + 1e-5);
    for (int i = 0; i < 5; i++) {
        float n = float(i);
        float ridge = noise(vec3(az * (2.4 + n * 1.3), n * 9.0)) * 0.75
                    + noise(vec3(az * (9.0 + n * 4.0), n * 5.0)) * 0.25;
        float top = 0.27 - n * 0.075 + (ridge - 0.5) * 0.3;
        vec3 ink = mix(vec3(0.6627, 0.6667, 0.6392), vec3(0.1216, 0.1843, 0.2118), n / 4.0);
        ink = mix(ink, vec3(0.7882, 0.7216, 0.6431), smoothstep(0.02, 0.24, top - y) * 0.55 * (1.0 - n / 5.0));
        col = mix(ink, col, smoothstep(-0.004, 0.004, y - top));
    }
    return mix(col, vec3(0.1216, 0.1765, 0.2000), smoothstep(-0.05, -0.4, y));
}

vec3 skyStainedGlass(vec3 d, float uTime) {
    vec3 a = abs(d);
    vec3 f = a.x > a.y && a.x > a.z ? vec3(d.yz / a.x, 1.0 + sign(d.x))
           : a.y > a.z ? vec3(d.xz / a.y, 5.0 + sign(d.y)) : vec3(d.xy / a.z, 9.0 + sign(d.z));
    vec2 p = f.xy * 3.2;
    vec2 cell = floor(p);
    float near1 = 9.0, near2 = 9.0;
    vec2 pane = cell;
    for (int j = -1; j <= 1; j++) {
        for (int i = -1; i <= 1; i++) {
            vec2 g = cell + vec2(float(i), float(j));
            vec2 o = vec2(hash(vec3(g, f.z)), hash(vec3(g, f.z + 31.0)));
            float dist = distance(p, g + 0.1 + 0.8 * o);
            if (dist < near1) { near2 = near1; near1 = dist; pane = g; }
            else if (dist < near2) { near2 = dist; }
        }
    }
    float h = hash(vec3(pane, f.z + 7.0));
    vec3 glass = h < 0.22 ? vec3(0.1098, 0.3098, 0.6392)
               : h < 0.42 ? vec3(0.7020, 0.1765, 0.2667)
               : h < 0.58 ? vec3(0.8510, 0.6039, 0.1686)
               : h < 0.75 ? vec3(0.1216, 0.5412, 0.4275)
               : h < 0.90 ? vec3(0.4196, 0.2275, 0.6118)
               : vec3(0.8118, 0.8667, 0.8784);
    float light = 0.35 + 0.65 * noise(d * 1.8 + vec3(0.0, uTime * 0.03, uTime * 0.05));
    glass *= light * (0.9 + 0.2 * noise(d * 26.0));
    float lead = smoothstep(0.045, 0.075, near2 - near1);
    lead *= smoothstep(0.0, 0.012, 1.0 - max(abs(f.x), abs(f.y)));
    return mix(vec3(0.03, 0.03, 0.04), glass, lead);
}

vec3 skyAurora(vec3 d, float uTime) {
    float y = d.y;
    vec3 col = mix(vec3(0.0549, 0.1725, 0.2353), vec3(0.0275, 0.0431, 0.1333), smoothstep(0.0, 0.6, y));
    col += stars(d, 75.0, 0.98) * smoothstep(0.05, 0.3, y);
    vec2 p = d.xz / (max(y, 0.0) + 0.28);
    for (int i = 0; i < 3; i++) {
        float n = float(i);
        float v = noise(vec3(p * (0.8 + n * 0.35) + n * 17.0, uTime * (0.03 + n * 0.01)));
        float curtain = pow(1.0 - min(1.0, abs(v - 0.5) * 3.2), 5.0);
        float rays = 0.6 + 0.4 * noise(vec3(p * 9.0, uTime * 0.12 + n * 4.0));
        vec3 tint = mix(vec3(0.2157, 0.8784, 0.5608), vec3(0.5412, 0.2941, 0.8784), clamp(y * 1.3 + n * 0.18, 0.0, 1.0));
        col += tint * curtain * rays * 0.62 * smoothstep(0.04, 0.24, y);
    }
    vec2 az = normalize(d.xz + 1e-5);
    float hill = 0.02 + 0.1 * noise(vec3(az * 3.5, 2.0));
    vec3 snow = mix(vec3(0.0471, 0.1098, 0.1490), vec3(0.1725, 0.4157, 0.4235), smoothstep(hill - 0.09, hill, y));
    return mix(snow, col, smoothstep(-0.004, 0.004, y - hill));
}

vec3 skyMarble(vec3 d, float uTime) {
    vec3 q = d * 1.5;
    float w = fbm(q + vec3(0.0, uTime * 0.012, 0.0));
    float m = fbm(q * 1.3 + w * 3.4 + vec3(uTime * 0.008));
    vec3 col = mix(vec3(0.0314, 0.1412, 0.1804), vec3(0.1216, 0.4980, 0.5255), smoothstep(0.25, 0.65, m));
    col = mix(col, vec3(0.8118, 0.8902, 0.8627), smoothstep(0.6, 0.82, m) * 0.7);
    col = mix(col, vec3(0.2314, 0.1216, 0.3020), smoothstep(0.55, 0.3, w) * 0.6);
    float vein = 1.0 - smoothstep(0.0, 0.022, abs(m - 0.47));
    return mix(col, vec3(0.8784, 0.6902, 0.3059), vein * (0.55 + 0.45 * noise(d * 14.0)));
}

void main() {
    vec3 d = cubeDir(pc.face, vUv);
    vec3 col;
    if (pc.backdrop_id == 1) col = skySwirls(d, pc.time);
    else if (pc.backdrop_id == 2) col = skySynthwave(d, pc.time);
    else if (pc.backdrop_id == 3) col = skyNebula(d, pc.time);
    else if (pc.backdrop_id == 4) col = skyInkMountains(d, pc.time);
    else if (pc.backdrop_id == 5) col = skyStainedGlass(d, pc.time);
    else if (pc.backdrop_id == 6) col = skyAurora(d, pc.time);
    else col = skyMarble(d, pc.time);
    // Target is RGBA8_SRGB so convert sRGB shader output to linear light before store.
    outColor = vec4(pow(clamp(col, 0.0, 1.0), vec3(2.2)), 1.0);
}
