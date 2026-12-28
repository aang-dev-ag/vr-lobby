#version 450

layout(set = 0, binding = 0) uniform sampler2D uBaseColor;

layout(push_constant) uniform MeshPbrPC {
    mat4 mvp[2];
    mat4 model;
    vec4 base_color;
    vec4 emissive;
    vec4 params; // x = metallic, y = roughness, z = alpha_cutoff, w = has_texture
} pc;

layout(location = 0) in vec3 vNormal;
layout(location = 1) in vec2 vUv;
layout(location = 0) out vec4 outColor;

void main() {
    vec4 tex = (pc.params.w > 0.5) ? texture(uBaseColor, vUv) : vec4(1.0);
    vec4 albedo = tex * pc.base_color;
    if (pc.params.z > 0.0 && albedo.a < pc.params.z) {
        discard;
    }

    vec3 n = normalize(vNormal);
    if (!gl_FrontFacing) {
        n = -n;
    }

    float metallic = clamp(pc.params.x, 0.0, 1.0);
    float roughness = clamp(pc.params.y, 0.04, 1.0);

    // Energy-conserving hemisphere + calm directional key light matching mesh.frag.
    float hemi = n.y * 0.5 + 0.5;
    vec3 skyCol = vec3(0.402, 0.665, 0.913);    // ~0xaad5f5 linear
    vec3 groundCol = vec3(0.003, 0.007, 0.018); // ~0x0b1524 linear
    vec3 lightDir = normalize(vec3(1.5, 4.0, 2.8));
    float ndl = max(dot(n, lightDir), 0.0);

    // Approximate Fresnel-weighted specular energy without an environment cubemap or view uniform.
    vec3 f0 = mix(vec3(0.04), albedo.rgb, metallic);
    float gloss = 1.0 - roughness;
    float specPower = mix(4.0, 48.0, gloss * gloss);
    vec3 envAmbient = mix(groundCol, skyCol, hemi);
    vec3 diffuse = albedo.rgb * (1.0 - metallic * 0.85) * (envAmbient * 0.95 + vec3(0.95) * ndl);
    vec3 specKey = f0 * pow(ndl, specPower) * mix(0.25, 1.35, gloss);
    vec3 specEnv = f0 * envAmbient * mix(0.15, 0.65, gloss) * (0.4 + 0.6 * metallic);

    vec3 lit = diffuse + specKey + specEnv + pc.emissive.rgb;
    outColor = vec4(lit, albedo.a);
}
