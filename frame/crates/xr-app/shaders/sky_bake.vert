#version 450

layout(push_constant) uniform BakePC {
    int face;
    int backdrop_id;
    float time;
    int pad;
} pc;

layout(location = 0) out vec2 vUv;

void main() {
    vec2 pos = vec2((gl_VertexIndex == 1) ? 3.0 : -1.0,
                    (gl_VertexIndex == 2) ? 3.0 : -1.0);
    vUv = pos;
    gl_Position = vec4(pos, 0.0, 1.0);
}
