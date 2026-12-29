import * as THREE from 'three';

/**
 * Cube face size: about 17 px per degree on average, matching the Frame's 1728 px eye buffer.
 * Six RGBA8 faces take about 57 MB, twice that while one sky replaces another.
 */
export const SKY_FACE_PX = 1536;
const FACES = 6;

/**
 * Draws a sky shader into a cube map, one face per frame so that changing the backdrop in VR is
 * spread over six frames. Looking the sky up afterwards costs one texture read per pixel.
 */
export class SkyBaker {
  private readonly scene = new THREE.Scene();
  private readonly mesh: THREE.Mesh<THREE.BufferGeometry, THREE.Material>;
  private job: { target: THREE.WebGLCubeRenderTarget; cameras: THREE.CubeCamera; face: number } | null = null;
  private shown: THREE.WebGLCubeRenderTarget | null = null;
  private readonly map: { value: THREE.CubeTexture | null } = { value: null };

  /** Shows the last finished sky; draw it on the dome once `step` has returned true. */
  readonly material = new THREE.ShaderMaterial({
    name: 'backdrop-baked',
    side: THREE.BackSide,
    depthWrite: false,
    uniforms: { uSky: this.map },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    // The baked values are already display colours, and already dithered.
    fragmentShader: /* glsl */ `
      uniform samplerCube uSky;
      varying vec3 vDir;
      void main() { gl_FragColor = vec4(textureCube(uSky, vDir).rgb, 1.0); }
    `,
  });

  constructor(
    geometry: THREE.BufferGeometry,
    private readonly facePx = SKY_FACE_PX,
  ) {
    this.mesh = new THREE.Mesh(geometry, this.material);
    this.mesh.frustumCulled = false;
    this.scene.add(this.mesh);
  }

  /** Starts baking `sky`, replacing any bake still under way. */
  start(sky: THREE.Material): void {
    this.cancel();
    this.mesh.material = sky;
    const target = new THREE.WebGLCubeRenderTarget(this.facePx, {
      depthBuffer: false,
      generateMipmaps: false,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
    });
    this.job = { target, cameras: new THREE.CubeCamera(0.1, 80, target), face: 0 };
  }

  cancel(): void {
    this.job?.target.dispose();
    this.job = null;
  }

  /** Drops any in-flight bake and clears the published cubemap (e.g. after WebGL context loss). */
  invalidate(): void {
    this.cancel();
    this.shown?.dispose();
    this.shown = null;
    this.map.value = null;
  }

  /** Bakes the next face, if any; true once, when the new sky is ready in `material`. */
  step(renderer: THREE.WebGLRenderer): boolean {
    const job = this.job;
    if (!job) return false;
    const gl = renderer.getContext?.();
    if (gl?.isContextLost?.()) return false;
    if (job.face === 0) {
      job.cameras.coordinateSystem = renderer.coordinateSystem;
      job.cameras.updateCoordinateSystem();
    }

    // Inside a WebXR frame the renderer is already pointed at the headset; put it back after.
    const target = renderer.getRenderTarget();
    const face = renderer.getActiveCubeFace();
    const level = renderer.getActiveMipmapLevel();
    const xrEnabled = renderer.xr.enabled;
    const autoClear = renderer.autoClear;
    renderer.xr.enabled = false;
    renderer.autoClear = true;
    try {
      renderer.setRenderTarget(job.target, job.face);
      renderer.render(this.scene, job.cameras.children[job.face] as THREE.PerspectiveCamera);
    } finally {
      renderer.setRenderTarget(target, face, level);
      renderer.xr.enabled = xrEnabled;
      renderer.autoClear = autoClear;
    }
    if (gl?.isContextLost?.()) return false;
    if (++job.face < FACES) return false;

    this.job = null;
    this.shown?.dispose();
    this.shown = job.target;
    this.map.value = job.target.texture;
    return true;
  }

  dispose(): void {
    this.cancel();
    this.shown?.dispose();
    this.shown = null;
    this.material.dispose();
  }
}
