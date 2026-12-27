#version 450
#extension GL_EXT_multiview : require

layout(push_constant) uniform FloorPC {
    mat4 vp[2];
    vec4 floor_color;
    vec4 grid_center_color;
    vec4 grid_color;
} pc;

layout(location = 0) out vec2 vWorldXZ;

void main() {
    // Large floor quad covering [-14, +14] m at y = 0.
    const vec2 corners[6] = vec2[6](
        vec2(-14.0, -14.0), vec2( 14.0, -14.0), vec2( 14.0,  14.0),
        vec2(-14.0, -14.0), vec2( 14.0,  14.0), vec2(-14.0,  14.0)
    );
    vec2 p = corners[gl_VertexIndex];
    vWorldXZ = p;
    gl_Position = pc.vp[gl_ViewIndex] * vec4(p.x, 0.0, p.y, 1.0);
}
