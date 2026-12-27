#version 450

layout(location = 0) out vec4 outColor;

void main() {
    // Underlay alpha punch-through: writes depth + RGBA(0,0,0,0) with blending disabled.
    outColor = vec4(0.0, 0.0, 0.0, 0.0);
}
