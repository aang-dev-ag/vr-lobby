#version 450

layout(push_constant) uniform FloorPC {
    mat4 vp[2];
    vec4 floor_color;
    vec4 grid_center_color;
    vec4 grid_color; // .a holds gridOpacity
} pc;

layout(location = 0) in vec2 vWorldXZ;
layout(location = 0) out vec4 outColor;

void main() {
    float r = length(vWorldXZ);
    if (r > 14.0) discard;
    vec3 col = pc.floor_color.rgb;
    if (abs(vWorldXZ.x) <= 9.0 && abs(vWorldXZ.y) <= 9.0) {
        vec2 coord = vWorldXZ;
        vec2 fw = max(fwidth(coord), vec2(1e-4));
        vec2 grid = abs(fract(coord - 0.5) - 0.5) / fw;
        float line = 1.0 - min(min(grid.x, grid.y), 1.0);
        vec2 cdist = abs(coord) / fw;
        float center = 1.0 - min(min(cdist.x, cdist.y), 1.0);
        vec3 gcol = mix(pc.grid_color.rgb, pc.grid_center_color.rgb, center);
        col = mix(col, gcol, line * pc.grid_color.a);
    }
    outColor = vec4(col, 1.0);
}
