//! Plain-number geometry of the world's primitives, shared by the `simple` solver, ray picking,
//! and hand reach. Exact Rust port of `web/src/world/shapeMath.ts`.
//!
//! Spheres are exact; every other shape is treated as its oriented bounding box.

use vr_lobby_proto::world::{WorldShape, WorldShapeKind};

/// Half extents of the shape's bounding box in its own frame, uniform `scale` applied.
pub fn shape_half_extents(shape: &WorldShape, scale: f64) -> [f64; 3] {
    let a = shape.size.first().copied().unwrap_or(0.1) as f64;
    let b = shape.size.get(1).copied().map(|v| v as f64).unwrap_or(a);
    let c = shape.size.get(2).copied().map(|v| v as f64).unwrap_or(a);
    match shape.kind {
        WorldShapeKind::Box => [(a / 2.0) * scale, (b / 2.0) * scale, (c / 2.0) * scale],
        WorldShapeKind::Sphere => {
            let r = a * scale;
            [r, r, r]
        }
        WorldShapeKind::Cylinder | WorldShapeKind::Cone => [a * scale, (b / 2.0) * scale, a * scale],
        WorldShapeKind::Capsule => [a * scale, a.max(b / 2.0) * scale, a * scale],
        WorldShapeKind::Torus => [(a + b) * scale, b * scale, (a + b) * scale],
    }
}

/// Radius of a sphere around the origin that contains the shape.
pub fn shape_bounding_radius(shape: &WorldShape, scale: f64) -> f64 {
    let half = shape_half_extents(shape, scale);
    if shape.kind == WorldShapeKind::Sphere {
        half[0]
    } else {
        (half[0] * half[0] + half[1] * half[1] + half[2] * half[2]).sqrt()
    }
}

/// Rotates `v` by unit quaternion `q` (`[x, y, z, w]`).
#[inline]
pub fn rotate(q: [f64; 4], v: [f64; 3]) -> [f64; 3] {
    rotate_by(q[0], q[1], q[2], q[3], v)
}

/// Rotates `v` by the inverse of unit quaternion `q` (`[x, y, z, w]`).
#[inline]
pub fn unrotate(q: [f64; 4], v: [f64; 3]) -> [f64; 3] {
    rotate_by(-q[0], -q[1], -q[2], q[3], v)
}

#[inline]
fn rotate_by(x: f64, y: f64, z: f64, w: f64, v: [f64; 3]) -> [f64; 3] {
    let [vx, vy, vz] = v;
    let tx = 2.0 * (y * vz - z * vy);
    let ty = 2.0 * (z * vx - x * vz);
    let tz = 2.0 * (x * vy - y * vx);
    [
        vx + w * tx + (y * tz - z * ty),
        vy + w * ty + (z * tx - x * tz),
        vz + w * tz + (x * ty - y * tx),
    ]
}

/// Distance from `point` to the shape's surface; `0.0` or negative when inside it.
pub fn distance_to_shape(
    point: [f64; 3],
    shape: &WorldShape,
    scale: f64,
    pos: [f64; 3],
    rot: [f64; 4],
) -> f64 {
    let rel = [point[0] - pos[0], point[1] - pos[1], point[2] - pos[2]];
    let half = shape_half_extents(shape, scale);
    if shape.kind == WorldShapeKind::Sphere {
        return (rel[0] * rel[0] + rel[1] * rel[1] + rel[2] * rel[2]).sqrt() - half[0];
    }
    let p = unrotate(rot, rel);
    let dx = p[0].abs() - half[0];
    let dy = p[1].abs() - half[1];
    let dz = p[2].abs() - half[2];
    let inside = dx.max(dy).max(dz);
    if inside <= 0.0 {
        inside
    } else {
        let ox = dx.max(0.0);
        let oy = dy.max(0.0);
        let oz = dz.max(0.0);
        (ox * ox + oy * oy + oz * oz).sqrt()
    }
}

/// Distance along the unit ray `(origin, direction)` to the shape, or `-1.0` when it misses.
/// A ray that starts inside hits at `0.0`. `min_half` fattens thin shapes to at least that half
/// extent, so small things can be aimed at.
pub fn ray_to_shape(
    origin: [f64; 3],
    direction: [f64; 3],
    shape: &WorldShape,
    scale: f64,
    pos: [f64; 3],
    rot: [f64; 4],
    min_half: f64,
) -> f64 {
    let o = [origin[0] - pos[0], origin[1] - pos[1], origin[2] - pos[2]];
    let half = shape_half_extents(shape, scale);
    if shape.kind == WorldShapeKind::Sphere {
        let r = half[0].max(min_half);
        let along = -(o[0] * direction[0] + o[1] * direction[1] + o[2] * direction[2]);
        let dist_sq = o[0] * o[0] + o[1] * o[1] + o[2] * o[2];
        if dist_sq <= r * r {
            return 0.0;
        }
        let miss_sq = dist_sq - along * along;
        if along <= 0.0 || miss_sq > r * r {
            return -1.0;
        }
        return along - (r * r - miss_sq).sqrt();
    }
    let o = unrotate(rot, o);
    let d = unrotate(rot, direction);
    let mut near = 0.0_f64;
    let mut far = f64::INFINITY;
    for i in 0..3 {
        let h = half[i].max(min_half);
        if d[i].abs() < 1e-9 {
            if o[i].abs() > h {
                return -1.0;
            }
            continue;
        }
        let t1 = (-h - o[i]) / d[i];
        let t2 = (h - o[i]) / d[i];
        near = near.max(t1.min(t2));
        far = far.min(t1.max(t2));
        if near > far {
            return -1.0;
        }
    }
    near
}
