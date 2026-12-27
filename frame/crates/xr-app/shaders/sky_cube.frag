#version 450

layout(set = 0, binding = 0) uniform samplerCube uSkyCube;
layout(location = 0) in vec3 vDir;
layout(location = 0) out vec4 outColor;

void main() {
    vec3 col = texture(uSkyCube, normalize(vDir)).rgb;
    outColor = vec4(col, 1.0);
}
