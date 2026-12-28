#version 450
#extension GL_EXT_multiview : require

layout(push_constant) uniform MeshPbrPC {
    mat4 mvp[2];
    mat4 model;
    vec4 base_color;
    vec4 emissive;
    vec4 params; // x = metallic, y = roughness, z = alpha_cutoff, w = has_texture
} pc;

layout(location = 0) in vec3 inPos;
layout(location = 1) in vec3 inNormal;
layout(location = 2) in vec2 inUv;

layout(location = 0) out vec3 vNormal;
layout(location = 1) out vec2 vUv;

void main() {
    vNormal = mat3(pc.model) * inNormal;
    vUv = inUv;
    gl_Position = pc.mvp[gl_ViewIndex] * vec4(inPos, 1.0);
}
