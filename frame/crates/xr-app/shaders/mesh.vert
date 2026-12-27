#version 450
#extension GL_EXT_multiview : require

layout(push_constant) uniform MeshPC {
    mat4 mvp[2];
    mat4 model;
    vec4 color;
    vec4 emissive;
} pc;

layout(location = 0) in vec3 inPos;
layout(location = 1) in vec3 inNormal;

layout(location = 0) out vec3 vNormal;
layout(location = 1) out vec4 vColor;
layout(location = 2) out vec4 vEmissive;

void main() {
    vNormal = mat3(pc.model) * inNormal;
    vColor = pc.color;
    vEmissive = pc.emissive;
    gl_Position = pc.mvp[gl_ViewIndex] * vec4(inPos, 1.0);
}
