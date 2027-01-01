/**
 * A minimal emulated WebXR device for headless checks, without a dependency: one view and two tracked
 * controllers or hands, drawn to the page's own canvas. No stereo, no real timing.
 *
 * Playwright: `context.addInitScript({ path: 'scripts/fake-webxr.js' })`, with Chromium started with
 * `--disable-blink-features=WebXR`. Then press the page's "Enter VR" button and move things through
 * `window.__xr`: `head`, `left` and `right` have poses `{ p: [x, y, z], q: [x, y, z, w] }` in the
 * local-floor space (`left.gripSpace.pose`, `right.targetRaySpace.pose`), `trigger('right', true)`
 * holds the trigger, `grip('right', true)` the grip (the page listens for its events), `right.gamepad.axes[3]` is the stick, `session.end()` leaves.
 *
 * `hands(true)`, before or during a session, turns the controllers into tracked hands, as a headset does when
 * they are put down: a skeleton that hangs on `gripSpace.pose` as its wrist, no gamepad, and `pinch('right', true)`
 * for WebXR's select events. `fovY` is the angle of view up and down, in radians.
 */
(() => {
  const mat = (p, q) => { const [x,y,z,w]=q; return new Float32Array([
    1-2*(y*y+z*z),2*(x*y+z*w),2*(x*z-y*w),0, 2*(x*y-z*w),1-2*(x*x+z*z),2*(y*z+x*w),0,
    2*(x*z+y*w),2*(y*z-x*w),1-2*(x*x+y*y),0, p[0],p[1],p[2],1]); };
  const inv = (m) => { const o=new Float32Array(16); for(let i=0;i<3;i++)for(let j=0;j<3;j++)o[j*4+i]=m[i*4+j];
    for(let i=0;i<3;i++)o[12+i]=-(o[i]*m[12]+o[4+i]*m[13]+o[8+i]*m[14]); o[15]=1; return o; };
  const T = (pose) => { const matrix=mat(pose.p,pose.q); return { matrix, inverse:{matrix:inv(matrix)},
    position:{x:pose.p[0],y:pose.p[1],z:pose.p[2],w:1}, orientation:{x:pose.q[0],y:pose.q[1],z:pose.q[2],w:pose.q[3]} }; };
  const btn = () => ({ pressed:false, touched:false, value:0 });
  const ctl = (handedness, x) => ({ handedness, targetRayMode:'tracked-pointer', profiles:['fake'], hand:null,
    targetRaySpace:{pose:{p:[x,1.2,-.2],q:[0,0,0,1]}}, gripSpace:{pose:{p:[x,1.1,-.2],q:[0,0,0,1]}},
    gamepad:{ buttons:Array.from({length:6},btn), axes:[0,0,0,0], mapping:'xr-standard' } });
  // The 25 joints in WebXR's order, roughly where a flat hand has them; -Z points along the fingers.
  const FINGERS = ['thumb','index-finger','middle-finger','ring-finger','pinky-finger'];
  const JOINTS = [['wrist',[0,0,0]], ...FINGERS.flatMap((finger,i) => ['metacarpal','phalanx-proximal','phalanx-intermediate','phalanx-distal','tip']
    .filter((j) => i>0 || j!=='phalanx-intermediate').map((j,n) => [finger+'-'+j,[(i-2)*.02,0,-.03-n*.03]]))];
  const rotate = ([x,y,z,w],v) => { const m=mat([0,0,0],[x,y,z,w]); return [0,1,2].map((r)=>m[r]*v[0]+m[4+r]*v[1]+m[8+r]*v[2]); };
  const handOf = (c) => new Map(JOINTS.map(([name,at]) => [name,{ get pose(){ const g=c.gripSpace.pose, o=rotate(g.q,at); return { p:g.p.map((v,i)=>v+o[i]), q:g.q }; } }]));
  const xr = window.__xr = { fovY:1.6, head:{p:[0,1.6,0],q:[0,0,0,1]}, left:ctl('left',-.2), right:ctl('right',.2), session:null,
    trigger(side,on){ const b=xr[side].gamepad.buttons[0]; b.pressed=on; b.value=on?1:0; },
    hands(on){ for(const side of ['left','right']){ const c=xr[side]; const next=Object.assign({},c,on
        ? { hand:handOf(c), gamepad:undefined, profiles:['generic-hand-select','generic-hand'] } : { hand:null, gamepad:ctl(side,0).gamepad, profiles:['fake'] });
        if(xr.session){ xr.session.inputSources=xr.session.inputSources.map((s)=>s===c?next:s); } xr[side]=next; } },
    grip(side,on){ xr.session.dispatchEvent(Object.assign(new Event(on?'squeezestart':'squeezeend'),{ inputSource:xr[side] })); },
    pinch(side,on){ xr.session.dispatchEvent(Object.assign(new Event(on?'selectstart':'selectend'),{ inputSource:xr[side] })); } };
  class Layer { constructor(s,gl){ this.gl=gl; this.framebuffer=null; this.framebufferWidth=gl.drawingBufferWidth; this.framebufferHeight=gl.drawingBufferHeight; this.ignoreDepthValues=false; }
    getViewport(){ return {x:0,y:0,width:this.framebufferWidth,height:this.framebufferHeight}; } }
  window.XRWebGLLayer = Layer; delete window.XRWebGLBinding;
  class Session extends EventTarget {
    constructor(){ super(); this.renderState={baseLayer:null,depthNear:.05,depthFar:80}; this.inputSources=[xr.left,xr.right]; this.visibilityState='visible'; this.environmentBlendMode='opaque'; this.enabledFeatures=['local-floor']; this.over=false; }
    updateRenderState(s){ Object.assign(this.renderState,s); }
    async requestReferenceSpace(){ return Object.assign(new EventTarget(),{ref:true}); }
    cancelAnimationFrame(n){ window.cancelAnimationFrame(n); }
    requestAnimationFrame(cb){ return window.requestAnimationFrame((t)=>{ if(this.over) return;
      const near=this.renderState.depthNear, far=this.renderState.depthFar, l=this.renderState.baseLayer;
      const f=1/Math.tan(xr.fovY/2), a=l.framebufferWidth/l.framebufferHeight;
      const P=new Float32Array([f/a,0,0,0, 0,f,0,0, 0,0,(far+near)/(near-far),-1, 0,0,2*far*near/(near-far),0]);
      cb(t,{ session:this, getViewerPose:()=>({transform:T(xr.head),views:[{eye:'none',projectionMatrix:P,transform:T(xr.head)}]}),
        getPose:(s)=>s?.pose?{transform:T(s.pose)}:null, getJointPose:(s)=>({transform:T(s.pose),radius:.008}) }); }); }
    async end(){ this.over=true; this.dispatchEvent(new Event('end')); }
  }
  WebGL2RenderingContext.prototype.makeXRCompatible = async () => {};
  Object.defineProperty(navigator,'xr',{configurable:true,value:Object.assign(new EventTarget(),{
    isSessionSupported:async(m)=>m==='immersive-vr', requestSession:async()=>(xr.session=new Session()) })});
})();
