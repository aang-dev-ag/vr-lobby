#version 450
#extension GL_EXT_multiview : require

layout(push_constant) uniform SkyPC {
    mat4 inv_vp[2];
    float time;
    int pad0, pad1, pad2;
} pc;

layout(location = 0) out vec3 vDir;

void main() {
    vec2 pos = vec2((gl_VertexIndex == 1) ? 3.0 : -1.0,
                    (gl_VertexIndex == 2) ? 3.0 : -1.0);
    vec4 world = pc.inv_vp[gl_ViewIndex] * vec4(pos, 1.0, 1.0);
    vDir = world.xyz / max(abs(world.w), 1e-5);
    gl_Position = vec4(pos, 1.0, 1.0);
}
