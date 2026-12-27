#version 450

layout(location = 0) in vec3 vDir;
layout(location = 0) out vec4 outColor;

float hash(vec3 p) {
    p = fract(p * 0.1031);
    p += dot(p, p.zyx + 31.32);
    return fract((p.x + p.y) * p.z);
}

void main() {
    vec3 d = normalize(vDir);
    float y = d.y;
    vec3 cMid = vec3(0.00651, 0.02416, 0.05781); // linear 0x132b44
    vec3 cTop = vec3(0.00182, 0.00402, 0.00913); // linear 0x060d18
    vec3 cBot = vec3(0.00152, 0.00304, 0.00605); // linear 0x050a12
    vec3 cBand = vec3(0.01229, 0.11444, 0.15593); // linear 0x1d5f6e
    vec3 col = y >= 0.0
        ? mix(cMid, cTop, pow(y, 0.65))
        : mix(cMid, cBot, pow(-y, 0.55));
    float band = exp(-pow((y - 0.22) * 5.2, 2.0)) * (0.55 + 0.45 * sin(d.x * 2.4 + d.z * 1.6));
    col += cBand * band * 0.34;
    float dither = (hash(vec3(gl_FragCoord.xy, 1.0)) - 0.5) / 255.0;
    outColor = vec4(clamp(col + dither, 0.0, 1.0), 1.0);
}
