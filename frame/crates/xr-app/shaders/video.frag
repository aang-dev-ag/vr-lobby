#version 450

layout(set = 0, binding = 0) uniform sampler2D uVideo;

layout(location = 0) in vec2 vUv;
layout(location = 1) in vec4 vTint;
layout(location = 0) out vec4 outColor;

vec3 srgbToLinear(vec3 c) {
    vec3 lo = c / 12.92;
    vec3 hi = pow((c + 0.055) / 1.055, vec3(2.4));
    return mix(lo, hi, step(vec3(0.04045), c));
}

void main() {
    vec3 srgb = texture(uVideo, vUv).rgb;
    outColor = vec4(srgbToLinear(srgb) * vTint.rgb, 1.0);
}
