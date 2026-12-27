#version 450
#extension GL_EXT_multiview : require

layout(push_constant) uniform SignPC {
    mat4 mvp[2];
    vec4 uvRect; // u0, v0, u1, v1
    vec4 tint;
} pc;

layout(location = 0) out vec2 vUv;
layout(location = 1) out vec4 vTint;

void main() {
    vec2 positions[6] = vec2[](
        vec2(-0.5, -0.5),
        vec2( 0.5, -0.5),
        vec2( 0.5,  0.5),
        vec2(-0.5, -0.5),
        vec2( 0.5,  0.5),
        vec2(-0.5,  0.5)
    );
    vec2 uvs[6] = vec2[](
        vec2(pc.uvRect.x, pc.uvRect.w),
        vec2(pc.uvRect.z, pc.uvRect.w),
        vec2(pc.uvRect.z, pc.uvRect.y),
        vec2(pc.uvRect.x, pc.uvRect.w),
        vec2(pc.uvRect.z, pc.uvRect.y),
        vec2(pc.uvRect.x, pc.uvRect.y)
    );
    vec2 p = positions[gl_VertexIndex];
    vUv = uvs[gl_VertexIndex];
    vTint = pc.tint;
    gl_Position = pc.mvp[gl_ViewIndex] * vec4(p, 0.0, 1.0);
}
