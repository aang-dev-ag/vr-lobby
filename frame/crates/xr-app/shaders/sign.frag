#version 450

layout(set = 0, binding = 0) uniform sampler2D uAtlas;

layout(location = 0) in vec2 vUv;
layout(location = 1) in vec4 vTint;
layout(location = 0) out vec4 outColor;

void main() {
    vec4 c = texture(uAtlas, vUv) * vTint;
    if (c.a < 0.01) discard;
    outColor = c;
}
