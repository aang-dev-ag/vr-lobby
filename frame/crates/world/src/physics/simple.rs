//! Default rigid-body solver: exact `f64` port of `web/src/world/physics/simpleBackend.ts`.
//!
//! Fixed `1/120 s` substeps, exact spheres and oriented boxes (all non-sphere shapes collide as
//! their oriented bounding box), `y = 0` floor plane, warm-started sequential impulse solver with
//! 2 relaxation iterations, rolling resistance, sleeping, sensors, and kinematic targets.

use std::collections::HashMap;

use vr_lobby_proto::world::{
    WorldBody, WorldBodyType, WorldPhysics, WorldScalar, WorldShape, WorldShapeKind,
};

use crate::shape_math::shape_half_extents;

use super::{BodyPose, PhysicsBackend, PhysicsContact, PhysicsContactKind};

pub const SIMPLE_SUBSTEP_SEC: f64 = 1.0 / 120.0;
const H: f64 = SIMPLE_SUBSTEP_SEC;
/// Simulated time beyond this many substeps in one call is dropped, not caught up on.
const MAX_SUBSTEPS: usize = 16;
const RELAX_ITERATIONS: usize = 2;
/// Overlap left alone so resting bodies keep touching.
const SLOP_M: f64 = 0.001;
/// Share of the remaining overlap removed per substep, and the fastest it is pushed out.
const PUSH_FACTOR: f64 = 0.2;
const MAX_PUSH_MPS: f64 = 2.0;
/// Contacts are looked for this much further than the bodies can move in a substep.
const CONTACT_MARGIN_M: f64 = 0.004;
/// Impacts slower than this do not bounce.
const BOUNCE_MIN_MPS: f64 = 0.2;
const SLEEP_LINEAR_MPS: f64 = 0.03;
const SLEEP_ANGULAR_RPS: f64 = 0.15;
const SLEEP_AFTER_SEC: f64 = 0.5;
/// A sleeping body is woken by a neighbour moving faster than this.
const WAKE_MPS: f64 = 0.1;
const MAX_LINEAR_MPS: f64 = 100.0;
const MAX_ANGULAR_BOX_RPS: f64 = 60.0;
const MAX_ANGULAR_SPHERE_RPS: f64 = 400.0;
/// A kinematic body that jumps further than this in one call was teleported, not swung.
const TELEPORT_M: f64 = 0.75;
/// A pair must be apart this long before touching again counts as a new contact.
const CONTACT_GRACE_TICKS: u64 = 12;
const MAX_POINTS: usize = 8;
const FLOOR_SLOT: usize = 0;

#[derive(Clone, Debug)]
struct SimBody {
    id: String,
    /// Unique per added body; the floor is 0.
    index: u64,
    body_type: WorldBodyType,
    sensor: bool,
    sphere: bool,
    /// Radius of a sphere, bounding radius of a box.
    radius: f64,
    hx: f64,
    hy: f64,
    hz: f64,
    px: f64,
    py: f64,
    pz: f64,
    qx: f64,
    qy: f64,
    qz: f64,
    qw: f64,
    /// Pose one substep earlier; what is read out lies between the two.
    ox: f64,
    oy: f64,
    oz: f64,
    oqx: f64,
    oqy: f64,
    oqz: f64,
    oqw: f64,
    vx: f64,
    vy: f64,
    vz: f64,
    wx: f64,
    wy: f64,
    wz: f64,
    /// Body axes in the room frame, stored sequentially (x, y, z axes).
    axes: [f64; 9],
    base_inv_mass: f64,
    base_inv_ix: f64,
    base_inv_iy: f64,
    base_inv_iz: f64,
    /// In force this substep: 0 for anything that cannot be pushed, sleeping bodies included.
    inv_mass: f64,
    ixx: f64,
    iyy: f64,
    izz: f64,
    ixy: f64,
    ixz: f64,
    iyz: f64,
    restitution: f64,
    friction: f64,
    linear_damping: f64,
    angular_damping: f64,
    gravity_scale: f64,
    asleep: bool,
    still_sec: f64,
    active: bool,
    fresh: bool,
    has_target: bool,
    target_sec: f64,
    tx: f64,
    ty: f64,
    tz: f64,
    tqx: f64,
    tqy: f64,
    tqz: f64,
    tqw: f64,
}

impl Default for SimBody {
    fn default() -> Self {
        Self {
            id: String::new(),
            index: 0,
            body_type: WorldBodyType::Fixed,
            sensor: false,
            sphere: false,
            radius: 0.0,
            hx: 0.0,
            hy: 0.0,
            hz: 0.0,
            px: 0.0,
            py: 0.0,
            pz: 0.0,
            qx: 0.0,
            qy: 0.0,
            qz: 0.0,
            qw: 1.0,
            ox: 0.0,
            oy: 0.0,
            oz: 0.0,
            oqx: 0.0,
            oqy: 0.0,
            oqz: 0.0,
            oqw: 1.0,
            vx: 0.0,
            vy: 0.0,
            vz: 0.0,
            wx: 0.0,
            wy: 0.0,
            wz: 0.0,
            axes: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0],
            base_inv_mass: 0.0,
            base_inv_ix: 0.0,
            base_inv_iy: 0.0,
            base_inv_iz: 0.0,
            inv_mass: 0.0,
            ixx: 0.0,
            iyy: 0.0,
            izz: 0.0,
            ixy: 0.0,
            ixz: 0.0,
            iyz: 0.0,
            restitution: 0.0,
            friction: 0.0,
            linear_damping: 0.0,
            angular_damping: 0.0,
            gravity_scale: 1.0,
            asleep: false,
            still_sec: 0.0,
            active: false,
            fresh: true,
            has_target: false,
            target_sec: 0.0,
            tx: 0.0,
            ty: 0.0,
            tz: 0.0,
            tqx: 0.0,
            tqy: 0.0,
            tqz: 0.0,
            tqw: 1.0,
        }
    }
}

impl SimBody {
    #[inline]
    fn movable(&self) -> bool {
        self.body_type == WorldBodyType::Dynamic && !self.asleep
    }

    #[inline]
    fn wake(&mut self) {
        self.asleep = false;
        self.still_sec = 0.0;
    }

    #[inline]
    fn speed_bound(&self) -> f64 {
        let v = (self.vx * self.vx + self.vy * self.vy + self.vz * self.vz).sqrt();
        if self.sphere {
            return v;
        }
        v + self.radius * (self.wx * self.wx + self.wy * self.wy + self.wz * self.wz).sqrt()
    }

    #[inline]
    fn update_axes(&mut self) {
        let (x, y, z, w) = (self.qx, self.qy, self.qz, self.qw);
        let m = &mut self.axes;
        m[0] = 1.0 - 2.0 * (y * y + z * z);
        m[1] = 2.0 * (x * y + w * z);
        m[2] = 2.0 * (x * z - w * y);
        m[3] = 2.0 * (x * y - w * z);
        m[4] = 1.0 - 2.0 * (x * x + z * z);
        m[5] = 2.0 * (y * z + w * x);
        m[6] = 2.0 * (x * z + w * y);
        m[7] = 2.0 * (y * z - w * x);
        m[8] = 1.0 - 2.0 * (x * x + y * y);
    }

    fn update_mass(&mut self) {
        if !self.movable() {
            self.inv_mass = 0.0;
            self.ixx = 0.0;
            self.iyy = 0.0;
            self.izz = 0.0;
            self.ixy = 0.0;
            self.ixz = 0.0;
            self.iyz = 0.0;
            return;
        }
        self.inv_mass = self.base_inv_mass;
        let m = &self.axes;
        let a = self.base_inv_ix;
        let b = self.base_inv_iy;
        let c = self.base_inv_iz;
        self.ixx = a * m[0] * m[0] + b * m[3] * m[3] + c * m[6] * m[6];
        self.iyy = a * m[1] * m[1] + b * m[4] * m[4] + c * m[7] * m[7];
        self.izz = a * m[2] * m[2] + b * m[5] * m[5] + c * m[8] * m[8];
        self.ixy = a * m[0] * m[1] + b * m[3] * m[4] + c * m[6] * m[7];
        self.ixz = a * m[0] * m[2] + b * m[3] * m[5] + c * m[6] * m[8];
        self.iyz = a * m[1] * m[2] + b * m[4] * m[5] + c * m[7] * m[8];
    }

    #[inline]
    fn push(&mut self, x: f64, y: f64, z: f64, rx: f64, ry: f64, rz: f64) {
        if self.inv_mass == 0.0 {
            return;
        }
        self.vx += x * self.inv_mass;
        self.vy += y * self.inv_mass;
        self.vz += z * self.inv_mass;
        let tx = ry * z - rz * y;
        let ty = rz * x - rx * z;
        let tz = rx * y - ry * x;
        self.wx += self.ixx * tx + self.ixy * ty + self.ixz * tz;
        self.wy += self.ixy * tx + self.iyy * ty + self.iyz * tz;
        self.wz += self.ixz * tx + self.iyz * ty + self.izz * tz;
    }

    #[inline]
    fn mobility(&self, nx: f64, ny: f64, nz: f64, rx: f64, ry: f64, rz: f64) -> f64 {
        if self.inv_mass == 0.0 {
            return 0.0;
        }
        let x = ry * nz - rz * ny;
        let y = rz * nx - rx * nz;
        let z = rx * ny - ry * nx;
        self.inv_mass
            + x * (self.ixx * x + self.ixy * y + self.ixz * z)
            + y * (self.ixy * x + self.iyy * y + self.iyz * z)
            + z * (self.ixz * x + self.iyz * y + self.izz * z)
    }

    #[inline]
    fn save_previous(&mut self) {
        self.ox = self.px;
        self.oy = self.py;
        self.oz = self.pz;
        self.oqx = self.qx;
        self.oqy = self.qy;
        self.oqz = self.qz;
        self.oqw = self.qw;
    }

    #[inline]
    fn set_rotation(&mut self, x: f64, y: f64, z: f64, w: f64) {
        let len = (x * x + y * y + z * z + w * w).sqrt();
        if !len.is_finite() || len <= 1e-9 {
            return;
        }
        self.qx = x / len;
        self.qy = y / len;
        self.qz = z / len;
        self.qw = w / len;
        self.update_axes();
    }

    #[inline]
    fn half_of(&self, axis: usize) -> f64 {
        match axis {
            0 => self.hx,
            1 => self.hy,
            _ => self.hz,
        }
    }
}

#[derive(Clone, Copy, Default)]
struct ContactPoint {
    rax: f64,
    ray: f64,
    raz: f64,
    rbx: f64,
    rby: f64,
    rbz: f64,
    gap: f64,
    approach: f64,
    normal_mass: f64,
    mass1: f64,
    mass2: f64,
    jn: f64,
    j1: f64,
    j2: f64,
    peak: f64,
}

#[derive(Clone)]
struct Pair {
    a_slot: usize,
    b_slot: usize,
    key: (u64, u64),
    sensor: bool,
    nx: f64,
    ny: f64,
    nz: f64,
    t1x: f64,
    t1y: f64,
    t1z: f64,
    t2x: f64,
    t2y: f64,
    t2z: f64,
    points: [ContactPoint; MAX_POINTS],
    count: usize,
    old_points: [ContactPoint; MAX_POINTS],
    old_count: usize,
    restitution: f64,
    friction: f64,
    touching: bool,
    last_touch: u64,
    last_solved: u64,
}

impl Default for Pair {
    fn default() -> Self {
        Self {
            a_slot: 0,
            b_slot: 0,
            key: (0, 0),
            sensor: false,
            nx: 0.0,
            ny: 1.0,
            nz: 0.0,
            t1x: 1.0,
            t1y: 0.0,
            t1z: 0.0,
            t2x: 0.0,
            t2y: 0.0,
            t2z: 1.0,
            points: [ContactPoint::default(); MAX_POINTS],
            count: 0,
            old_points: [ContactPoint::default(); MAX_POINTS],
            old_count: 0,
            restitution: 0.0,
            friction: 0.0,
            touching: false,
            last_touch: 0,
            last_solved: 0,
        }
    }
}

#[derive(Default)]
struct HitManifold {
    nx: f64,
    ny: f64,
    nz: f64,
    count: usize,
    /// `[x, y, z, gap]` per contact point.
    points: [[f64; 4]; MAX_POINTS],
}

impl HitManifold {
    #[inline]
    fn clear(&mut self) {
        self.count = 0;
    }

    #[inline]
    fn set_normal(&mut self, x: f64, y: f64, z: f64) {
        self.nx = x;
        self.ny = y;
        self.nz = z;
    }

    #[inline]
    fn add_hit(&mut self, x: f64, y: f64, z: f64, gap: f64) {
        if self.count >= MAX_POINTS {
            return;
        }
        self.points[self.count] = [x, y, z, gap];
        self.count += 1;
    }
}

fn collide_spheres(a: &SimBody, b: &SimBody, margin: f64, hit: &mut HitManifold) {
    let dx = b.px - a.px;
    let dy = b.py - a.py;
    let dz = b.pz - a.pz;
    let dist = (dx * dx + dy * dy + dz * dz).sqrt();
    let gap = dist - a.radius - b.radius;
    if gap > margin {
        return;
    }
    if dist > 1e-9 {
        hit.set_normal(dx / dist, dy / dist, dz / dist);
    } else {
        hit.set_normal(0.0, 1.0, 0.0);
    }
    let at = a.radius + gap / 2.0;
    hit.add_hit(
        a.px + hit.nx * at,
        a.py + hit.ny * at,
        a.pz + hit.nz * at,
        gap,
    );
}

fn collide_box_sphere(box_b: &SimBody, ball: &SimBody, margin: f64, hit: &mut HitManifold) {
    let m = &box_b.axes;
    let dx = ball.px - box_b.px;
    let dy = ball.py - box_b.py;
    let dz = ball.pz - box_b.pz;
    let lx = dx * m[0] + dy * m[1] + dz * m[2];
    let ly = dx * m[3] + dy * m[4] + dz * m[5];
    let lz = dx * m[6] + dy * m[7] + dz * m[8];
    let cx = lx.clamp(-box_b.hx, box_b.hx);
    let cy = ly.clamp(-box_b.hy, box_b.hy);
    let cz = lz.clamp(-box_b.hz, box_b.hz);
    let mut nx = lx - cx;
    let mut ny = ly - cy;
    let mut nz = lz - cz;
    let mut dist = (nx * nx + ny * ny + nz * nz).sqrt();
    if dist > ball.radius + margin {
        return;
    }
    if dist > 1e-9 {
        nx /= dist;
        ny /= dist;
        nz /= dist;
    } else {
        let ex = box_b.hx - lx.abs();
        let ey = box_b.hy - ly.abs();
        let ez = box_b.hz - lz.abs();
        nx = 0.0;
        ny = 0.0;
        nz = 0.0;
        if ex <= ey && ex <= ez {
            nx = if lx < 0.0 { -1.0 } else { 1.0 };
        } else if ey <= ez {
            ny = if ly < 0.0 { -1.0 } else { 1.0 };
        } else {
            nz = if lz < 0.0 { -1.0 } else { 1.0 };
        }
        dist = -ex.min(ey).min(ez);
    }
    let wx = nx * m[0] + ny * m[3] + nz * m[6];
    let wy = nx * m[1] + ny * m[4] + nz * m[7];
    let wz = nx * m[2] + ny * m[5] + nz * m[8];
    hit.set_normal(wx, wy, wz);
    let gap = dist - ball.radius;
    let at = ball.radius + gap / 2.0;
    hit.add_hit(
        ball.px - wx * at,
        ball.py - wy * at,
        ball.pz - wz * at,
        gap,
    );
}

fn clip_polygon(
    src: &[[f64; 3]; 16],
    count: usize,
    dst: &mut [[f64; 3]; 16],
    nx: f64,
    ny: f64,
    nz: f64,
    limit: f64,
) -> usize {
    let mut out = 0;
    for i in 0..count {
        let p = src[i];
        let q = src[(i + 1) % count];
        let dp = p[0] * nx + p[1] * ny + p[2] * nz - limit;
        let dq = q[0] * nx + q[1] * ny + q[2] * nz - limit;
        if dp <= 0.0 {
            dst[out] = p;
            out += 1;
        }
        if (dp < 0.0 && dq > 0.0) || (dp > 0.0 && dq < 0.0) {
            let t = dp / (dp - dq);
            dst[out] = [
                p[0] + t * (q[0] - p[0]),
                p[1] + t * (q[1] - p[1]),
                p[2] + t * (q[2] - p[2]),
            ];
            out += 1;
        }
    }
    out
}

fn collide_edges(
    a: &SimBody,
    b: &SimBody,
    i: usize,
    j: usize,
    normal: [f64; 3],
    gap: f64,
    hit: &mut HitManifold,
) {
    let [nx, ny, nz] = normal;
    let ma = &a.axes;
    let mb = &b.axes;
    let (mut ax, mut ay, mut az) = (a.px, a.py, a.pz);
    let (mut bx, mut by, mut bz) = (b.px, b.py, b.pz);
    for k in 0..3 {
        let o = k * 3;
        if k != i {
            let sign = if nx * ma[o] + ny * ma[o + 1] + nz * ma[o + 2] >= 0.0 {
                1.0
            } else {
                -1.0
            };
            let h = a.half_of(k) * sign;
            ax += h * ma[o];
            ay += h * ma[o + 1];
            az += h * ma[o + 2];
        }
        if k != j {
            let sign = if nx * mb[o] + ny * mb[o + 1] + nz * mb[o + 2] >= 0.0 {
                -1.0
            } else {
                1.0
            };
            let h = b.half_of(k) * sign;
            bx += h * mb[o];
            by += h * mb[o + 1];
            bz += h * mb[o + 2];
        }
    }
    let (ux, uy, uz) = (ma[i * 3], ma[i * 3 + 1], ma[i * 3 + 2]);
    let (vx, vy, vz) = (mb[j * 3], mb[j * 3 + 1], mb[j * 3 + 2]);
    let (wx, wy, wz) = (bx - ax, by - ay, bz - az);
    let uv = ux * vx + uy * vy + uz * vz;
    let wu = wx * ux + wy * uy + wz * uz;
    let wv = wx * vx + wy * vy + wz * vz;
    let denom = 1.0 - uv * uv;
    let s = if denom > 1e-6 { (wu - uv * wv) / denom } else { 0.0 };
    let t = if denom > 1e-6 { (uv * wu - wv) / denom } else { 0.0 };
    hit.set_normal(nx, ny, nz);
    hit.add_hit(
        (ax + s * ux + bx + t * vx) / 2.0,
        (ay + s * uy + by + t * vy) / 2.0,
        (az + s * uz + bz + t * vz) / 2.0,
        gap,
    );
}

fn collide_boxes(
    a: &SimBody,
    b: &SimBody,
    margin: f64,
    hit: &mut HitManifold,
    poly_a: &mut [[f64; 3]; 16],
    poly_b: &mut [[f64; 3]; 16],
) {
    let ma = &a.axes;
    let mb = &b.axes;
    let dx = b.px - a.px;
    let dy = b.py - a.py;
    let dz = b.pz - a.pz;

    let mut face_gap = f64::NEG_INFINITY;
    let mut face_axis = 0usize;
    for k in 0..6 {
        let (own, other) = if k < 3 { (ma, b) } else { (mb, a) };
        let om = &other.axes;
        let i = (k % 3) * 3;
        let (nx, ny, nz) = (own[i], own[i + 1], own[i + 2]);
        let reach = other.hx * (nx * om[0] + ny * om[1] + nz * om[2]).abs()
            + other.hy * (nx * om[3] + ny * om[4] + nz * om[5]).abs()
            + other.hz * (nx * om[6] + ny * om[7] + nz * om[8]).abs();
        let owner_body = if k < 3 { a } else { b };
        let gap = (dx * nx + dy * ny + dz * nz).abs() - owner_body.half_of(k % 3) - reach;
        if gap > margin {
            return;
        }
        if gap > face_gap + 0.0005 {
            face_gap = gap;
            face_axis = k;
        }
    }

    let mut edge_gap = f64::NEG_INFINITY;
    let mut edge_i = 0usize;
    let mut edge_j = 0usize;
    let (mut ex, mut ey, mut ez) = (0.0, 0.0, 0.0);
    for i in 0..3 {
        for j in 0..3 {
            let p = i * 3;
            let q = j * 3;
            let mut nx = ma[p + 1] * mb[q + 2] - ma[p + 2] * mb[q + 1];
            let mut ny = ma[p + 2] * mb[q] - ma[p] * mb[q + 2];
            let mut nz = ma[p] * mb[q + 1] - ma[p + 1] * mb[q];
            let len = (nx * nx + ny * ny + nz * nz).sqrt();
            if len < 0.05 {
                continue;
            }
            nx /= len;
            ny /= len;
            nz /= len;
            let along = dx * nx + dy * ny + dz * nz;
            let reach = a.hx * (nx * ma[0] + ny * ma[1] + nz * ma[2]).abs()
                + a.hy * (nx * ma[3] + ny * ma[4] + nz * ma[5]).abs()
                + a.hz * (nx * ma[6] + ny * ma[7] + nz * ma[8]).abs()
                + b.hx * (nx * mb[0] + ny * mb[1] + nz * mb[2]).abs()
                + b.hy * (nx * mb[3] + ny * mb[4] + nz * mb[5]).abs()
                + b.hz * (nx * mb[6] + ny * mb[7] + nz * mb[8]).abs();
            let gap = along.abs() - reach;
            if gap > margin {
                return;
            }
            if gap > edge_gap {
                edge_gap = gap;
                edge_i = i;
                edge_j = j;
                let s = if along < 0.0 { -1.0 } else { 1.0 };
                ex = nx * s;
                ey = ny * s;
                ez = nz * s;
            }
        }
    }

    if edge_gap > face_gap + 0.002 {
        collide_edges(a, b, edge_i, edge_j, [ex, ey, ez], edge_gap, hit);
        return;
    }

    let ref_is_a = face_axis < 3;
    let (ref_b, inc) = if ref_is_a { (a, b) } else { (b, a) };
    let rm = &ref_b.axes;
    let im = &inc.axes;
    let axis = face_axis % 3;
    let mut nx = rm[axis * 3];
    let mut ny = rm[axis * 3 + 1];
    let mut nz = rm[axis * 3 + 2];
    let towards = (if ref_is_a { 1.0 } else { -1.0 }) * (dx * nx + dy * ny + dz * nz);
    if towards < 0.0 {
        nx = -nx;
        ny = -ny;
        nz = -nz;
    }
    let mut inc_axis = 0usize;
    let mut inc_dot = 0.0_f64;
    for k in 0..3 {
        let d = nx * im[k * 3] + ny * im[k * 3 + 1] + nz * im[k * 3 + 2];
        if d.abs() > inc_dot.abs() {
            inc_dot = d;
            inc_axis = k;
        }
    }
    let side = if inc_dot > 0.0 { -1.0 } else { 1.0 };
    let u = (inc_axis + 1) % 3;
    let v = (inc_axis + 2) % 3;
    let hu = inc.half_of(u);
    let hv = inc.half_of(v);
    let hw = inc.half_of(inc_axis) * side;
    for (k, dst) in poly_a.iter_mut().enumerate().take(4) {
        let su = if k == 0 || k == 3 { hu } else { -hu };
        let sv = if k < 2 { hv } else { -hv };
        *dst = [
            inc.px + hw * im[inc_axis * 3] + su * im[u * 3] + sv * im[v * 3],
            inc.py + hw * im[inc_axis * 3 + 1] + su * im[u * 3 + 1] + sv * im[v * 3 + 1],
            inc.pz + hw * im[inc_axis * 3 + 2] + su * im[u * 3 + 2] + sv * im[v * 3 + 2],
        ];
    }
    let mut count = 4usize;
    let mut use_a_as_src = true;
    for k in 1..=2 {
        if count == 0 {
            break;
        }
        let s = (axis + k) % 3;
        let h = ref_b.half_of(s);
        let (sx, sy, sz) = (rm[s * 3], rm[s * 3 + 1], rm[s * 3 + 2]);
        let mid = ref_b.px * sx + ref_b.py * sy + ref_b.pz * sz;
        if use_a_as_src {
            count = clip_polygon(poly_a, count, poly_b, sx, sy, sz, mid + h);
            count = clip_polygon(poly_b, count, poly_a, -sx, -sy, -sz, h - mid);
        } else {
            count = clip_polygon(poly_b, count, poly_a, sx, sy, sz, mid + h);
            count = clip_polygon(poly_a, count, poly_b, -sx, -sy, -sz, h - mid);
        }
        use_a_as_src = true;
    }
    let src = if use_a_as_src { &*poly_a } else { &*poly_b };
    let face = ref_b.px * nx + ref_b.py * ny + ref_b.pz * nz + ref_b.half_of(axis);
    let flip = if ref_is_a { 1.0 } else { -1.0 };
    hit.set_normal(nx * flip, ny * flip, nz * flip);
    for p in src.iter().take(count) {
        let gap = p[0] * nx + p[1] * ny + p[2] * nz - face;
        if gap <= margin {
            hit.add_hit(
                p[0] - (nx * gap) / 2.0,
                p[1] - (ny * gap) / 2.0,
                p[2] - (nz * gap) / 2.0,
                gap,
            );
        }
    }
}

fn collide(
    a: &SimBody,
    b: &SimBody,
    margin: f64,
    hit: &mut HitManifold,
    poly_a: &mut [[f64; 3]; 16],
    poly_b: &mut [[f64; 3]; 16],
) {
    hit.clear();
    if a.sphere {
        if b.sphere {
            collide_spheres(a, b, margin, hit);
        } else {
            collide_box_sphere(b, a, margin, hit);
            hit.set_normal(-hit.nx, -hit.ny, -hit.nz);
        }
    } else if b.sphere {
        collide_box_sphere(a, b, margin, hit);
    } else {
        collide_boxes(a, b, margin, hit, poly_a, poly_b);
    }
}

fn collide_floor(b: &SimBody, margin: f64, hit: &mut HitManifold) {
    hit.clear();
    hit.set_normal(0.0, 1.0, 0.0);
    if b.sphere {
        let gap = b.py - b.radius;
        if gap <= margin {
            hit.add_hit(b.px, gap / 2.0, b.pz, gap);
        }
        return;
    }
    let m = &b.axes;
    for k in 0..8 {
        let x = if (k & 1) != 0 { b.hx } else { -b.hx };
        let y = if (k & 2) != 0 { b.hy } else { -b.hy };
        let z = if (k & 4) != 0 { b.hz } else { -b.hz };
        let gap = b.py + x * m[1] + y * m[4] + z * m[7];
        if gap > margin {
            continue;
        }
        hit.add_hit(
            b.px + x * m[0] + y * m[3] + z * m[6],
            gap / 2.0,
            b.pz + x * m[2] + y * m[5] + z * m[8],
            gap,
        );
    }
}

#[inline]
fn split_pair_mut<T>(slice: &mut [T], a: usize, b: usize) -> (&mut T, &mut T) {
    assert_ne!(a, b);
    if a < b {
        let (left, right) = slice.split_at_mut(b);
        (&mut left[a], &mut right[0])
    } else {
        let (left, right) = slice.split_at_mut(a);
        (&mut right[0], &mut left[b])
    }
}

#[inline]
fn speed_along(a: &SimBody, b: &SimBody, p: &ContactPoint, x: f64, y: f64, z: f64) -> f64 {
    let vx = b.vx + b.wy * p.rbz - b.wz * p.rby - a.vx - a.wy * p.raz + a.wz * p.ray;
    let vy = b.vy + b.wz * p.rbx - b.wx * p.rbz - a.vy - a.wz * p.rax + a.wx * p.raz;
    let vz = b.vz + b.wx * p.rby - b.wy * p.rbx - a.vz - a.wx * p.ray + a.wy * p.rax;
    vx * x + vy * y + vz * z
}

#[inline]
fn push_pair(a: &mut SimBody, b: &mut SimBody, p: &ContactPoint, x: f64, y: f64, z: f64) {
    b.push(x, y, z, p.rbx, p.rby, p.rbz);
    a.push(-x, -y, -z, p.rax, p.ray, p.raz);
}

#[inline]
fn finite3(v: [f64; 3]) -> bool {
    v[0].is_finite() && v[1].is_finite() && v[2].is_finite()
}

#[inline]
fn finite4(v: [f64; 4]) -> bool {
    v[0].is_finite() && v[1].is_finite() && v[2].is_finite() && v[3].is_finite()
}

fn number_param(config: &WorldPhysics, name: &str, fallback: f64, min: f64, max: f64) -> f64 {
    match config.params.as_ref().and_then(|p| p.get(name)) {
        Some(WorldScalar::Number(v)) if v.is_finite() => v.clamp(min, max),
        _ => fallback,
    }
}

/// Pure-Rust `f64` port of `SimpleBackend`.
pub struct SimpleBackend {
    /// Slot 0 is always the floor sentinel body.
    slots: Vec<SimBody>,
    free_slots: Vec<usize>,
    /// Active non-floor slots in insertion order.
    order: Vec<usize>,
    by_id: HashMap<String, usize>,
    pair_map: HashMap<(u64, u64), usize>,
    pair_list: Vec<Pair>,
    pair_pool: Vec<Pair>,
    /// Indices into `pair_list` with contact points in the current substep.
    live: Vec<usize>,
    contacts: Vec<PhysicsContact>,
    hit: HitManifold,
    poly_a: [[f64; 3]; 16],
    poly_b: [[f64; 3]; 16],
    next_index: u64,
    tick: u64,
    accumulator: f64,
    gx: f64,
    gy: f64,
    gz: f64,
    time_scale: f64,
    floor: bool,
    iterations: usize,
    rolling: f64,
}

impl SimpleBackend {
    pub fn new(config: &WorldPhysics) -> Self {
        let floor_body = SimBody {
            friction: f64::INFINITY,
            body_type: WorldBodyType::Fixed,
            ..SimBody::default()
        };
        let mut backend = Self {
            slots: vec![floor_body],
            free_slots: Vec::new(),
            order: Vec::new(),
            by_id: HashMap::new(),
            pair_map: HashMap::new(),
            pair_list: Vec::new(),
            pair_pool: Vec::new(),
            live: Vec::new(),
            contacts: Vec::new(),
            hit: HitManifold::default(),
            poly_a: [[0.0; 3]; 16],
            poly_b: [[0.0; 3]; 16],
            next_index: 1,
            tick: 0,
            accumulator: 0.0,
            gx: 0.0,
            gy: -9.81,
            gz: 0.0,
            time_scale: 1.0,
            floor: true,
            iterations: 8,
            rolling: 0.02,
        };
        backend.configure(config);
        backend
    }

    fn place_slot(&mut self, slot: usize, pos: [f64; 3], rot: [f64; 4]) {
        let body = &mut self.slots[slot];
        if finite3(pos) {
            body.px = pos[0];
            body.py = pos[1];
            body.pz = pos[2];
        }
        body.set_rotation(rot[0], rot[1], rot[2], rot[3]);
        body.save_previous();
        body.fresh = true;
        body.wake();
    }

    fn launch_slot(&mut self, slot: usize, linvel: [f64; 3], angvel: [f64; 3]) {
        let body = &mut self.slots[slot];
        if body.body_type != WorldBodyType::Dynamic {
            body.vx = 0.0;
            body.vy = 0.0;
            body.vz = 0.0;
            body.wx = 0.0;
            body.wy = 0.0;
            body.wz = 0.0;
            return;
        }
        if finite3(linvel) {
            body.vx = linvel[0];
            body.vy = linvel[1];
            body.vz = linvel[2];
        }
        if finite3(angvel) {
            body.wx = angvel[0];
            body.wy = angvel[1];
            body.wz = angvel[2];
        }
        Self::limit_speed(body);
        body.wake();
    }

    fn limit_speed(body: &mut SimBody) {
        let v = (body.vx * body.vx + body.vy * body.vy + body.vz * body.vz).sqrt();
        if v > MAX_LINEAR_MPS {
            let k = MAX_LINEAR_MPS / v;
            body.vx *= k;
            body.vy *= k;
            body.vz *= k;
        }
        let w = (body.wx * body.wx + body.wy * body.wy + body.wz * body.wz).sqrt();
        let most = if body.sphere {
            MAX_ANGULAR_SPHERE_RPS
        } else {
            MAX_ANGULAR_BOX_RPS
        };
        if w > most {
            let k = most / w;
            body.wx *= k;
            body.wy *= k;
            body.wz *= k;
        }
    }

    fn wake_neighbours(&mut self, slot: usize) {
        for pair in &self.pair_list {
            if pair.a_slot == slot {
                self.slots[pair.b_slot].wake();
            } else if pair.b_slot == slot {
                self.slots[pair.a_slot].wake();
            }
        }
    }

    fn aim_kinematic(body: &mut SimBody) {
        let inv = 1.0 / body.target_sec.max(1e-4);
        body.vx = (body.tx - body.px) * inv;
        body.vy = (body.ty - body.py) * inv;
        body.vz = (body.tz - body.pz) * inv;
        let mut x =
            body.tqw * -body.qx + body.tqx * body.qw + body.tqy * -body.qz - body.tqz * -body.qy;
        let mut y =
            body.tqw * -body.qy - body.tqx * -body.qz + body.tqy * body.qw + body.tqz * -body.qx;
        let mut z =
            body.tqw * -body.qz + body.tqx * -body.qy - body.tqy * -body.qx + body.tqz * body.qw;
        let w = body.tqw * body.qw + body.tqx * body.qx + body.tqy * body.qy + body.tqz * body.qz;
        if w < 0.0 {
            x = -x;
            y = -y;
            z = -z;
        }
        let s = (x * x + y * y + z * z).sqrt();
        let k = if s > 1e-9 {
            (2.0 * s.atan2(w.abs()) * inv) / s
        } else {
            0.0
        };
        body.wx = x * k;
        body.wy = y * k;
        body.wz = z * k;
        Self::limit_speed(body);
    }

    fn substep(&mut self, left: usize) {
        self.tick += 1;
        self.live.clear();
        for &slot in &self.order {
            let body = &mut self.slots[slot];
            body.active = body.fresh
                || if body.body_type == WorldBodyType::Dynamic {
                    !body.asleep
                } else {
                    body.has_target
                };
            body.fresh = false;
        }
        self.find_pairs();
        if self.floor {
            for i in 0..self.order.len() {
                let slot = self.order[i];
                let (movable, sensor, py, radius, speed_bound) = {
                    let body = &self.slots[slot];
                    (
                        body.movable(),
                        body.sensor,
                        body.py,
                        body.radius,
                        body.speed_bound(),
                    )
                };
                if !movable || sensor {
                    continue;
                }
                let margin = CONTACT_MARGIN_M + speed_bound * H;
                if py - radius > margin {
                    continue;
                }
                collide_floor(&self.slots[slot], margin, &mut self.hit);
                if self.hit.count > 0 {
                    self.make_contact(FLOOR_SLOT, slot);
                }
            }
        }

        for &slot in &self.order {
            let body = &mut self.slots[slot];
            body.update_mass();
            if !body.movable() {
                continue;
            }
            let g = body.gravity_scale * H;
            let linear = 1.0 / (1.0 + H * body.linear_damping);
            let angular = 1.0 / (1.0 + H * body.angular_damping);
            body.vx = (body.vx + self.gx * g) * linear;
            body.vy = (body.vy + self.gy * g) * linear;
            body.vz = (body.vz + self.gz * g) * linear;
            body.wx *= angular;
            body.wy *= angular;
            body.wz *= angular;
            Self::limit_speed(body);
        }

        for idx in 0..self.live.len() {
            let pair_idx = self.live[idx];
            Self::prepare_pair(&mut self.pair_list[pair_idx], &mut self.slots);
        }
        for _ in 0..self.iterations {
            for idx in 0..self.live.len() {
                let pair_idx = self.live[idx];
                Self::solve_pair(&mut self.pair_list[pair_idx], &mut self.slots, true);
            }
        }
        for &slot in &self.order {
            Self::move_body(&mut self.slots[slot], left);
        }
        for idx in 0..self.live.len() {
            let pair_idx = self.live[idx];
            Self::advance_gaps(&mut self.pair_list[pair_idx], &self.slots);
        }
        for _ in 0..RELAX_ITERATIONS {
            for idx in 0..self.live.len() {
                let pair_idx = self.live[idx];
                Self::solve_pair(&mut self.pair_list[pair_idx], &mut self.slots, false);
            }
        }
        for idx in 0..self.live.len() {
            let pair_idx = self.live[idx];
            Self::finish_pair(
                &mut self.pair_list[pair_idx],
                &mut self.slots,
                self.rolling,
                self.tick,
                &mut self.contacts,
            );
        }
        for &slot in &self.order {
            let body = &mut self.slots[slot];
            if body.body_type == WorldBodyType::Dynamic {
                Self::rest_body(body);
            }
        }
        self.expire_pairs();
    }

    fn find_pairs(&mut self) {
        let len = self.order.len();
        for i in 0..len {
            let slot_a = self.order[i];
            if !self.slots[slot_a].active {
                continue;
            }
            let reach_a =
                self.slots[slot_a].radius + self.slots[slot_a].speed_bound() * H + CONTACT_MARGIN_M;
            for j in 0..len {
                let slot_b = self.order[j];
                let (active_b, b_type, b_sensor, b_radius, b_speed) = {
                    let b = &self.slots[slot_b];
                    (b.active, b.body_type, b.sensor, b.radius, b.speed_bound())
                };
                if active_b && j <= i {
                    continue;
                }
                let (a_type, a_sensor, a_index, b_index) = (
                    self.slots[slot_a].body_type,
                    self.slots[slot_a].sensor,
                    self.slots[slot_a].index,
                    self.slots[slot_b].index,
                );
                if a_type == WorldBodyType::Fixed && b_type == WorldBodyType::Fixed {
                    continue;
                }
                let sensor = a_sensor || b_sensor;
                let reach = reach_a + b_radius + if active_b { b_speed * H } else { 0.0 };
                let dx = self.slots[slot_b].px - self.slots[slot_a].px;
                let dy = self.slots[slot_b].py - self.slots[slot_a].py;
                let dz = self.slots[slot_b].pz - self.slots[slot_a].pz;
                if dx * dx + dy * dy + dz * dz > reach * reach {
                    continue;
                }
                let (first, second) = if a_index < b_index {
                    (slot_a, slot_b)
                } else {
                    (slot_b, slot_a)
                };
                let ba = &self.slots[slot_a];
                let bb = &self.slots[slot_b];
                let rx = bb.vx - ba.vx;
                let ry = bb.vy - ba.vy;
                let rz = bb.vz - ba.vz;
                let mut closing = (rx * rx + ry * ry + rz * rz).sqrt();
                if !ba.sphere {
                    closing += ba.radius * (ba.wx * ba.wx + ba.wy * ba.wy + ba.wz * ba.wz).sqrt();
                }
                if !bb.sphere {
                    closing += bb.radius * (bb.wx * bb.wx + bb.wy * bb.wy + bb.wz * bb.wz).sqrt();
                }
                let margin = if sensor {
                    0.0
                } else {
                    closing * H + CONTACT_MARGIN_M
                };
                collide(
                    &self.slots[first],
                    &self.slots[second],
                    margin,
                    &mut self.hit,
                    &mut self.poly_a,
                    &mut self.poly_b,
                );
                if self.hit.count == 0 {
                    continue;
                }
                if sensor {
                    let pair_idx = self.pair_of(first, second);
                    let (enter, a_id, b_id) = {
                        let pair = &mut self.pair_list[pair_idx];
                        pair.last_touch = self.tick;
                        if !pair.touching {
                            pair.touching = true;
                            (
                                true,
                                self.slots[first].id.clone(),
                                self.slots[second].id.clone(),
                            )
                        } else {
                            (false, String::new(), String::new())
                        }
                    };
                    if enter {
                        self.contacts.push(PhysicsContact {
                            kind: PhysicsContactKind::Enter,
                            a: a_id,
                            b: b_id,
                        });
                    }
                    continue;
                }
                if self.slots[slot_a].asleep {
                    let other_speed = self.slots[slot_b].speed_bound();
                    let other_thresh = if self.slots[slot_b].body_type == WorldBodyType::Kinematic {
                        0.001
                    } else {
                        WAKE_MPS
                    };
                    if other_speed > other_thresh {
                        self.slots[slot_a].wake();
                    }
                }
                if self.slots[slot_b].asleep {
                    let other_speed = self.slots[slot_a].speed_bound();
                    let other_thresh = if self.slots[slot_a].body_type == WorldBodyType::Kinematic {
                        0.001
                    } else {
                        WAKE_MPS
                    };
                    if other_speed > other_thresh {
                        self.slots[slot_b].wake();
                    }
                }
                self.make_contact(first, second);
            }
        }
    }

    fn pair_of(&mut self, a_slot: usize, b_slot: usize) -> usize {
        let key = (self.slots[a_slot].index, self.slots[b_slot].index);
        let sensor = self.slots[a_slot].sensor || self.slots[b_slot].sensor;
        if let Some(&idx) = self.pair_map.get(&key) {
            self.pair_list[idx].sensor = sensor;
            return idx;
        }
        let mut pair = self.pair_pool.pop().unwrap_or_default();
        pair.a_slot = a_slot;
        pair.b_slot = b_slot;
        pair.key = key;
        pair.sensor = sensor;
        pair.count = 0;
        pair.old_count = 0;
        pair.touching = false;
        pair.last_touch = self.tick;
        let idx = self.pair_list.len();
        self.pair_list.push(pair);
        self.pair_map.insert(key, idx);
        idx
    }

    fn drop_pair(&mut self, idx: usize) {
        let pair = self.pair_list.swap_remove(idx);
        self.pair_map.remove(&pair.key);
        if idx < self.pair_list.len() {
            let moved_key = self.pair_list[idx].key;
            self.pair_map.insert(moved_key, idx);
        }
        self.pair_pool.push(pair);
    }

    fn make_contact(&mut self, a_slot: usize, b_slot: usize) {
        let pair_idx = self.pair_of(a_slot, b_slot);
        let (nx, ny, nz, count) = (self.hit.nx, self.hit.ny, self.hit.nz, self.hit.count);
        let pair = &mut self.pair_list[pair_idx];
        std::mem::swap(&mut pair.points, &mut pair.old_points);
        pair.old_count = if pair.last_solved == self.tick.saturating_sub(1) {
            pair.count
        } else {
            0
        };
        pair.last_solved = self.tick;
        pair.count = count;
        pair.nx = nx;
        pair.ny = ny;
        pair.nz = nz;
        if nx.abs() < 0.6 {
            let len = (ny * ny + nz * nz).sqrt();
            pair.t1x = 0.0;
            pair.t1y = nz / len;
            pair.t1z = -ny / len;
        } else {
            let len = (nx * nx + nz * nz).sqrt();
            pair.t1x = -nz / len;
            pair.t1y = 0.0;
            pair.t1z = nx / len;
        }
        pair.t2x = ny * pair.t1z - nz * pair.t1y;
        pair.t2y = nz * pair.t1x - nx * pair.t1z;
        pair.t2z = nx * pair.t1y - ny * pair.t1x;

        let a = &self.slots[a_slot];
        let b = &self.slots[b_slot];
        pair.restitution = a.restitution.max(b.restitution);
        pair.friction = a.friction.min(b.friction);
        let smallest = if a_slot == FLOOR_SLOT || b.radius < a.radius {
            b
        } else {
            a
        };
        let near = 0.3 * smallest.hx.min(smallest.hy).min(smallest.hz);
        let near_sq = near * near;
        for k in 0..count {
            let hp = self.hit.points[k];
            let p = &mut pair.points[k];
            p.rax = hp[0] - a.px;
            p.ray = hp[1] - a.py;
            p.raz = hp[2] - a.pz;
            p.rbx = hp[0] - b.px;
            p.rby = hp[1] - b.py;
            p.rbz = hp[2] - b.pz;
            p.gap = hp[3];
            p.approach = speed_along(a, b, p, nx, ny, nz);
            p.jn = 0.0;
            p.j1 = 0.0;
            p.j2 = 0.0;
            p.peak = 0.0;
            let mut best = near_sq;
            for q in pair.old_points.iter().take(pair.old_count) {
                let x = q.rbx - p.rbx;
                let y = q.rby - p.rby;
                let z = q.rbz - p.rbz;
                let d = x * x + y * y + z * z;
                if d >= best {
                    continue;
                }
                best = d;
                p.jn = q.jn;
                p.j1 = q.j1;
                p.j2 = q.j2;
            }
        }
        self.live.push(pair_idx);
    }

    fn prepare_pair(pair: &mut Pair, slots: &mut [SimBody]) {
        let (a, b) = split_pair_mut(slots, pair.a_slot, pair.b_slot);
        let (nx, ny, nz) = (pair.nx, pair.ny, pair.nz);
        let (t1x, t1y, t1z) = (pair.t1x, pair.t1y, pair.t1z);
        let (t2x, t2y, t2z) = (pair.t2x, pair.t2y, pair.t2z);
        for p in pair.points.iter_mut().take(pair.count) {
            let n = a.mobility(nx, ny, nz, p.rax, p.ray, p.raz)
                + b.mobility(nx, ny, nz, p.rbx, p.rby, p.rbz);
            let m1 = a.mobility(t1x, t1y, t1z, p.rax, p.ray, p.raz)
                + b.mobility(t1x, t1y, t1z, p.rbx, p.rby, p.rbz);
            let m2 = a.mobility(t2x, t2y, t2z, p.rax, p.ray, p.raz)
                + b.mobility(t2x, t2y, t2z, p.rbx, p.rby, p.rbz);
            p.normal_mass = if n > 0.0 { 1.0 / n } else { 0.0 };
            p.mass1 = if m1 > 0.0 { 1.0 / m1 } else { 0.0 };
            p.mass2 = if m2 > 0.0 { 1.0 / m2 } else { 0.0 };
            push_pair(
                a,
                b,
                p,
                nx * p.jn + t1x * p.j1 + t2x * p.j2,
                ny * p.jn + t1y * p.j1 + t2y * p.j2,
                nz * p.jn + t1z * p.j1 + t2z * p.j2,
            );
        }
    }

    fn solve_pair(pair: &mut Pair, slots: &mut [SimBody], separate: bool) {
        let (a, b) = split_pair_mut(slots, pair.a_slot, pair.b_slot);
        let (nx, ny, nz) = (pair.nx, pair.ny, pair.nz);
        let (t1x, t1y, t1z) = (pair.t1x, pair.t1y, pair.t1z);
        let (t2x, t2y, t2z) = (pair.t2x, pair.t2y, pair.t2z);
        let friction = pair.friction;
        for p in pair.points.iter_mut().take(pair.count) {
            if p.normal_mass == 0.0 {
                continue;
            }
            let bias = if p.gap > 0.0 {
                p.gap / H
            } else if separate {
                (((p.gap + SLOP_M) * PUSH_FACTOR) / H).clamp(-MAX_PUSH_MPS, 0.0)
            } else {
                0.0
            };
            let jn = (p.jn - (speed_along(a, b, p, nx, ny, nz) + bias) * p.normal_mass).max(0.0);
            let d = jn - p.jn;
            p.jn = jn;
            if jn > p.peak {
                p.peak = jn;
            }
            if d != 0.0 {
                push_pair(a, b, p, nx * d, ny * d, nz * d);
            }

            let mut j1 = p.j1 - speed_along(a, b, p, t1x, t1y, t1z) * p.mass1;
            let mut j2 = p.j2 - speed_along(a, b, p, t2x, t2y, t2z) * p.mass2;
            let most = friction * jn;
            let size = (j1 * j1 + j2 * j2).sqrt();
            if size > most {
                let s = most / size;
                j1 *= s;
                j2 *= s;
            }
            let d1 = j1 - p.j1;
            let d2 = j2 - p.j2;
            p.j1 = j1;
            p.j2 = j2;
            if d1 != 0.0 || d2 != 0.0 {
                push_pair(
                    a,
                    b,
                    p,
                    t1x * d1 + t2x * d2,
                    t1y * d1 + t2y * d2,
                    t1z * d1 + t2z * d2,
                );
            }
        }
    }

    fn move_body(body: &mut SimBody, left: usize) {
        if body.body_type == WorldBodyType::Fixed {
            return;
        }
        if body.body_type == WorldBodyType::Kinematic {
            if !body.has_target {
                return;
            }
            let t = 1.0 / left as f64;
            body.save_previous();
            body.px += (body.tx - body.px) * t;
            body.py += (body.ty - body.py) * t;
            body.pz += (body.tz - body.pz) * t;
            let same =
                body.qx * body.tqx + body.qy * body.tqy + body.qz * body.tqz + body.qw * body.tqw;
            let u = if same < 0.0 { -t } else { t };
            let s = 1.0 - t;
            body.set_rotation(
                body.qx * s + body.tqx * u,
                body.qy * s + body.tqy * u,
                body.qz * s + body.tqz * u,
                body.qw * s + body.tqw * u,
            );
            if left == 1 {
                body.save_previous();
                body.has_target = false;
            }
            return;
        }
        body.save_previous();
        if body.asleep {
            return;
        }
        let x = body.px + body.vx * H;
        let y = body.py + body.vy * H;
        let z = body.pz + body.vz * H;
        if !(x + y + z + body.wx + body.wy + body.wz).is_finite() {
            body.vx = 0.0;
            body.vy = 0.0;
            body.vz = 0.0;
            body.wx = 0.0;
            body.wy = 0.0;
            body.wz = 0.0;
            return;
        }
        body.px = x;
        body.py = y;
        body.pz = z;
        let (qx, qy, qz, qw) = (body.qx, body.qy, body.qz, body.qw);
        let hx = (body.wx * H) / 2.0;
        let hy = (body.wy * H) / 2.0;
        let hz = (body.wz * H) / 2.0;
        body.set_rotation(
            qx + hx * qw + hy * qz - hz * qy,
            qy + hy * qw + hz * qx - hx * qz,
            qz + hz * qw + hx * qy - hy * qx,
            qw - hx * qx - hy * qy - hz * qz,
        );
    }

    fn advance_gaps(pair: &mut Pair, slots: &[SimBody]) {
        let a = &slots[pair.a_slot];
        let b = &slots[pair.b_slot];
        let (nx, ny, nz) = (pair.nx, pair.ny, pair.nz);
        for p in pair.points.iter_mut().take(pair.count) {
            p.gap += speed_along(a, b, p, nx, ny, nz) * H;
            if p.gap > 0.0 && p.gap < 1e-9 {
                p.gap = 0.0;
            }
        }
    }

    fn finish_pair(
        pair: &mut Pair,
        slots: &mut [SimBody],
        rolling: f64,
        tick: u64,
        contacts: &mut Vec<PhysicsContact>,
    ) {
        let (a, b) = split_pair_mut(slots, pair.a_slot, pair.b_slot);
        let (nx, ny, nz) = (pair.nx, pair.ny, pair.nz);
        let mut touched = false;
        let mut load = 0.0;
        for p in pair.points.iter_mut().take(pair.count) {
            if p.peak > 0.0 || p.gap <= 0.0 {
                touched = true;
            }
            if p.peak > 0.0
                && p.normal_mass > 0.0
                && pair.restitution > 0.0
                && p.approach < -BOUNCE_MIN_MPS
            {
                let want = -pair.restitution * p.approach;
                let jn =
                    (p.jn - (speed_along(a, b, p, nx, ny, nz) - want) * p.normal_mass).max(0.0);
                let d = jn - p.jn;
                p.jn = jn;
                push_pair(a, b, p, nx * d, ny * d, nz * d);
            }
            load += p.jn;
        }
        if load > 0.0 && rolling > 0.0 {
            if a.sphere && a.inv_mass > 0.0 {
                Self::resist_rolling(a, load, rolling);
            }
            if b.sphere && b.inv_mass > 0.0 {
                Self::resist_rolling(b, load, rolling);
            }
        }
        if !touched {
            return;
        }
        pair.last_touch = tick;
        if pair.touching {
            return;
        }
        pair.touching = true;
        if pair.a_slot != FLOOR_SLOT {
            contacts.push(PhysicsContact {
                kind: PhysicsContactKind::Contact,
                a: a.id.clone(),
                b: b.id.clone(),
            });
        }
    }

    fn resist_rolling(ball: &mut SimBody, load: f64, rolling: f64) {
        let w = (ball.wx * ball.wx + ball.wy * ball.wy + ball.wz * ball.wz).sqrt();
        if w == 0.0 {
            return;
        }
        let k = (1.0 - (rolling * ball.radius * load * ball.base_inv_ix) / w).max(0.0);
        ball.wx *= k;
        ball.wy *= k;
        ball.wz *= k;
    }

    fn rest_body(body: &mut SimBody) {
        if body.asleep {
            return;
        }
        let v = body.vx * body.vx + body.vy * body.vy + body.vz * body.vz;
        let w = body.wx * body.wx + body.wy * body.wy + body.wz * body.wz;
        if v > SLEEP_LINEAR_MPS * SLEEP_LINEAR_MPS || w > SLEEP_ANGULAR_RPS * SLEEP_ANGULAR_RPS {
            body.still_sec = 0.0;
            return;
        }
        body.still_sec += H;
        if body.still_sec < SLEEP_AFTER_SEC {
            return;
        }
        body.asleep = true;
        body.vx = 0.0;
        body.vy = 0.0;
        body.vz = 0.0;
        body.wx = 0.0;
        body.wy = 0.0;
        body.wz = 0.0;
        body.save_previous();
    }

    fn expire_pairs(&mut self) {
        let mut i = self.pair_list.len();
        while i > 0 {
            i -= 1;
            let (a_slot, b_slot, sensor, last_touch) = {
                let p = &self.pair_list[i];
                (p.a_slot, p.b_slot, p.sensor, p.last_touch)
            };
            if !self.slots[a_slot].active && !self.slots[b_slot].active {
                continue;
            }
            if sensor {
                if last_touch == self.tick {
                    continue;
                }
                self.contacts.push(PhysicsContact {
                    kind: PhysicsContactKind::Leave,
                    a: self.slots[a_slot].id.clone(),
                    b: self.slots[b_slot].id.clone(),
                });
                self.drop_pair(i);
            } else if self.tick.saturating_sub(last_touch) > CONTACT_GRACE_TICKS {
                self.drop_pair(i);
            }
        }
    }
}

impl PhysicsBackend for SimpleBackend {
    fn engine(&self) -> &str {
        "simple"
    }

    fn configure(&mut self, config: &WorldPhysics) {
        self.gx = config.gravity[0] as f64;
        self.gy = config.gravity[1] as f64;
        self.gz = config.gravity[2] as f64;
        self.time_scale = (config.time_scale.unwrap_or(1.0) as f64).max(0.0);
        self.floor = config.floor.unwrap_or(true);
        self.iterations = number_param(config, "iterations", 8.0, 1.0, 32.0).round() as usize;
        self.rolling = number_param(config, "rolling_resistance", 0.02, 0.0, 1.0);
        for &slot in &self.order {
            self.slots[slot].wake();
        }
    }

    fn add_body(
        &mut self,
        id: &str,
        spec: &WorldBody,
        shape: &WorldShape,
        scale: f64,
        pose: &BodyPose,
    ) {
        let slot = if let Some(&existing) = self.by_id.get(id) {
            self.wake_neighbours(existing);
            existing
        } else {
            let slot = if let Some(reused) = self.free_slots.pop() {
                reused
            } else {
                let s = self.slots.len();
                self.slots.push(SimBody::default());
                s
            };
            let body = &mut self.slots[slot];
            *body = SimBody::default();
            body.id = id.to_string();
            body.index = self.next_index;
            self.next_index += 1;
            self.by_id.insert(id.to_string(), slot);
            self.order.push(slot);
            slot
        };
        let [hx, hy, hz] = shape_half_extents(shape, scale);
        let mass = (spec.mass.unwrap_or(1.0) as f64).max(1e-6);
        let sphere = shape.kind == WorldShapeKind::Sphere;
        let body = &mut self.slots[slot];
        body.body_type = spec.body_type;
        body.sensor = spec.sensor.unwrap_or(false);
        body.sphere = sphere;
        body.hx = hx;
        body.hy = hy;
        body.hz = hz;
        body.radius = if sphere {
            hx
        } else {
            (hx * hx + hy * hy + hz * hz).sqrt()
        };
        body.restitution = spec.restitution.unwrap_or(0.3) as f64;
        body.friction = spec.friction.unwrap_or(0.6) as f64;
        body.linear_damping = spec.linear_damping.unwrap_or(0.05) as f64;
        body.angular_damping = spec.angular_damping.unwrap_or(0.05) as f64;
        body.gravity_scale = spec.gravity_scale.unwrap_or(1.0) as f64;
        body.base_inv_mass = 1.0 / mass;
        if sphere {
            let inv_i = 1.0 / (0.4 * mass * hx * hx);
            body.base_inv_ix = inv_i;
            body.base_inv_iy = inv_i;
            body.base_inv_iz = inv_i;
        } else {
            body.base_inv_ix = 3.0 / (mass * (hy * hy + hz * hz));
            body.base_inv_iy = 3.0 / (mass * (hx * hx + hz * hz));
            body.base_inv_iz = 3.0 / (mass * (hx * hx + hy * hy));
        }
        body.has_target = false;
        self.place_slot(slot, pose.pos, pose.rot);
        self.launch_slot(slot, pose.linvel, pose.angvel);
        let body = &mut self.slots[slot];
        let moving = body.vx != 0.0
            || body.vy != 0.0
            || body.vz != 0.0
            || body.wx != 0.0
            || body.wy != 0.0
            || body.wz != 0.0;
        if pose.sleeping && !moving {
            body.asleep = body.body_type == WorldBodyType::Dynamic;
        }
    }

    fn remove_body(&mut self, id: &str) {
        let Some(slot) = self.by_id.remove(id) else {
            return;
        };
        self.wake_neighbours(slot);
        let mut i = self.pair_list.len();
        while i > 0 {
            i -= 1;
            if self.pair_list[i].a_slot == slot || self.pair_list[i].b_slot == slot {
                self.drop_pair(i);
            }
        }
        if let Some(pos) = self.order.iter().position(|&s| s == slot) {
            self.order.swap_remove(pos);
        }
        self.slots[slot].id.clear();
        self.free_slots.push(slot);
    }

    fn set_pose(&mut self, id: &str, pos: [f64; 3], rot: [f64; 4]) {
        if !finite3(pos) || !finite4(rot) {
            return;
        }
        let Some(&slot) = self.by_id.get(id) else {
            return;
        };
        if self.slots[slot].body_type == WorldBodyType::Kinematic {
            let body = &mut self.slots[slot];
            let far = (pos[0] - body.px)
                .abs()
                .max((pos[1] - body.py).abs())
                .max((pos[2] - body.pz).abs());
            if far <= TELEPORT_M && self.time_scale > 0.0 {
                body.tx = pos[0];
                body.ty = pos[1];
                body.tz = pos[2];
                body.tqx = rot[0];
                body.tqy = rot[1];
                body.tqz = rot[2];
                body.tqw = rot[3];
                if !body.has_target {
                    body.target_sec = 0.0;
                }
                body.has_target = true;
                return;
            }
            body.has_target = false;
        }
        self.wake_neighbours(slot);
        self.place_slot(slot, pos, rot);
        let body = &mut self.slots[slot];
        if body.body_type != WorldBodyType::Dynamic {
            return;
        }
        // `read_body` shows a point between the last two substeps, and `pos` is to be that point.
        // A moving body is put the rest of the substep ahead of it, by the speed it has now, or
        // each correction of a body that the friend's side owns would cost it up to one substep.
        let behind = (self.accumulator / H).min(1.0) * H;
        let ahead = H - behind;
        body.ox -= body.vx * behind;
        body.oy -= body.vy * behind;
        body.oz -= body.vz * behind;
        body.px += body.vx * ahead;
        body.py += body.vy * ahead;
        body.pz += body.vz * ahead;
    }

    fn set_velocity(&mut self, id: &str, linvel: [f64; 3], angvel: [f64; 3]) {
        if let Some(&slot) = self.by_id.get(id) {
            self.launch_slot(slot, linvel, angvel);
        }
    }

    fn apply_impulse(&mut self, id: &str, impulse: [f64; 3]) {
        if !finite3(impulse) {
            return;
        }
        let Some(&slot) = self.by_id.get(id) else {
            return;
        };
        let body = &mut self.slots[slot];
        if body.body_type != WorldBodyType::Dynamic {
            return;
        }
        body.wake();
        body.vx += impulse[0] * body.base_inv_mass;
        body.vy += impulse[1] * body.base_inv_mass;
        body.vz += impulse[2] * body.base_inv_mass;
    }

    fn step(&mut self, dt_sec: f64) {
        if dt_sec <= 0.0 || dt_sec.is_nan() {
            return;
        }
        let sim_sec = dt_sec * self.time_scale;
        self.accumulator = (self.accumulator + sim_sec).min(MAX_SUBSTEPS as f64 * H);
        let substeps = (self.accumulator / H + 1e-6).floor() as usize;
        for &slot in &self.order {
            let body = &mut self.slots[slot];
            if body.body_type != WorldBodyType::Kinematic {
                continue;
            }
            if !body.has_target {
                body.vx = 0.0;
                body.vy = 0.0;
                body.vz = 0.0;
                body.wx = 0.0;
                body.wy = 0.0;
                body.wz = 0.0;
                continue;
            }
            body.target_sec += sim_sec;
            if substeps > 0 {
                Self::aim_kinematic(body);
            }
        }
        for left in (1..=substeps).rev() {
            self.substep(left);
        }
        self.accumulator = (self.accumulator - substeps as f64 * H).max(0.0);
    }

    fn read_body(&self, id: &str, out: &mut BodyPose) -> bool {
        let Some(&slot) = self.by_id.get(id) else {
            return false;
        };
        let body = &self.slots[slot];
        if body.has_target {
            out.pos = [body.tx, body.ty, body.tz];
            out.rot = [body.tqx, body.tqy, body.tqz, body.tqw];
        } else {
            let t = (self.accumulator / H).min(1.0);
            let s = 1.0 - t;
            out.pos = [
                body.ox * s + body.px * t,
                body.oy * s + body.py * t,
                body.oz * s + body.pz * t,
            ];
            let same =
                body.oqx * body.qx + body.oqy * body.qy + body.oqz * body.qz + body.oqw * body.qw;
            let u = if same < 0.0 { -t } else { t };
            let x = body.oqx * s + body.qx * u;
            let y = body.oqy * s + body.qy * u;
            let z = body.oqz * s + body.qz * u;
            let w = body.oqw * s + body.qw * u;
            let len = (x * x + y * y + z * z + w * w).sqrt();
            let inv = if len > 0.0 { 1.0 / len } else { 1.0 };
            out.rot = [x * inv, y * inv, z * inv, w * inv];
        }
        out.linvel = [body.vx, body.vy, body.vz];
        out.angvel = [body.wx, body.wy, body.wz];
        out.sleeping = if body.body_type == WorldBodyType::Dynamic {
            body.asleep
        } else {
            !body.has_target
        };
        true
    }

    fn drain_contacts(&mut self) -> Vec<PhysicsContact> {
        std::mem::take(&mut self.contacts)
    }
}
