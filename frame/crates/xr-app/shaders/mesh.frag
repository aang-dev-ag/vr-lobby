#version 450

layout(location = 0) in vec3 vNormal;
layout(location = 1) in vec4 vColor;
layout(location = 2) in vec4 vEmissive;
layout(location = 0) out vec4 outColor;

void main() {
    vec3 n = normalize(vNormal);
    // Soft hemisphere + calm key light matching web/src/scene/lobbyScene.ts.
    float hemi = n.y * 0.5 + 0.5;
    vec3 skyCol = vec3(0.402, 0.665, 0.913);    // ~0xaad5f5 linear
    vec3 groundCol = vec3(0.003, 0.007, 0.018); // ~0x0b1524 linear
    vec3 lightDir = normalize(vec3(1.5, 4.0, 2.8));
    float ndl = max(dot(n, lightDir), 0.0);
    vec3 lit = vColor.rgb * (mix(groundCol, skyCol, hemi) * 0.95 + vec3(0.95) * ndl) + vEmissive.rgb;
    outColor = vec4(lit, vColor.a);
}
