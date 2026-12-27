//! 6DoF pose + face + hand jitter buffer (~60 ms playout delay, LERP/SLERP,
//! wrap-aware sequence drop, <=120 ms velocity-damped dead reckoning).
//! Mirrors `web/src/avatar/jitterBuffer.ts`.

use std::collections::VecDeque;

use vr_lobby_proto::{
    is_newer_seq, normalize_quat, unpack_blink_flags, AvatarPacket, ARKIT52_COUNT,
    AVATAR_FLAG_HAS_EYE_GAZE, AVATAR_FLAG_HAS_FACE, AVATAR_FLAG_SPEAKING, EYE_GAZE_MAX_DEG,
    HAND_JOINTS_BYTES,
};

use crate::hands::{wire_to_hand_pose, HandPose};
use crate::types::FaceFrame;

#[inline]
fn lerp(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

pub fn slerp_quat(a: [f32; 4], b: [f32; 4], t: f32) -> [f32; 4] {
    let (mut bx, mut by, mut bz, mut bw) = (b[0], b[1], b[2], b[3]);
    let mut dot = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw;
    if dot < 0.0 {
        dot = -dot;
        bx = -bx;
        by = -by;
        bz = -bz;
        bw = -bw;
    }
    if dot > 0.9995 {
        return normalize_quat([
            lerp(a[0], bx, t),
            lerp(a[1], by, t),
            lerp(a[2], bz, t),
            lerp(a[3], bw, t),
        ]);
    }
    let theta0 = dot.clamp(-1.0, 1.0).acos();
    let theta = theta0 * t;
    let sin_theta0 = theta0.sin();
    let sin_theta = theta.sin();
    let s0 = theta.cos() - (dot * sin_theta) / sin_theta0;
    let s1 = sin_theta / sin_theta0;
    normalize_quat([
        s0 * a[0] + s1 * bx,
        s0 * a[1] + s1 * by,
        s0 * a[2] + s1 * bz,
        s0 * a[3] + s1 * bw,
    ])
}

fn quat_delta_axis_angle(prev: [f32; 4], next: [f32; 4]) -> ([f32; 3], f32) {
    let (px, py, pz, pw) = (-prev[0], -prev[1], -prev[2], prev[3]);
    let mut dx = next[3] * px + next[0] * pw + next[1] * pz - next[2] * py;
    let mut dy = next[3] * py - next[0] * pz + next[1] * pw + next[2] * px;
    let mut dz = next[3] * pz + next[0] * py - next[1] * px + next[2] * pw;
    let mut dw = next[3] * pw - next[0] * px - next[1] * py - next[2] * pz;
    if dw < 0.0 {
        dx = -dx;
        dy = -dy;
        dz = -dz;
        dw = -dw;
    }
    let angle = 2.0 * dw.clamp(-1.0, 1.0).acos();
    let sin_half = (dx * dx + dy * dy + dz * dz).sqrt();
    if sin_half < 1e-6 || angle < 1e-6 {
        ([0.0, 1.0, 0.0], 0.0)
    } else {
        ([dx / sin_half, dy / sin_half, dz / sin_half], angle)
    }
}

fn mul_quat_axis_angle(base: [f32; 4], axis: [f32; 3], angle: f32) -> [f32; 4] {
    if angle.abs() < 1e-6 {
        return normalize_quat(base);
    }
    let half = angle * 0.5;
    let s = half.sin();
    let (ax, ay, az, aw) = (axis[0] * s, axis[1] * s, axis[2] * s, half.cos());
    normalize_quat([
        aw * base[0] + ax * base[3] + ay * base[2] - az * base[1],
        aw * base[1] - ax * base[2] + ay * base[3] + az * base[0],
        aw * base[2] + ax * base[1] - ay * base[0] + az * base[3],
        aw * base[3] - ax * base[0] - ay * base[1] - az * base[2],
    ])
}

#[derive(Clone, Debug, Default)]
pub struct SampledHands {
    pub left: Option<HandPose>,
    pub right: Option<HandPose>,
}

#[derive(Clone, Debug)]
struct PoseSnapshot {
    recv_time_ms: f64,
    media_ts_ms: u32,
    pos_meters: [f32; 3],
    rot_quat: [f32; 4],
    eye_gaze_deg: [f32; 2],
    has_eye_gaze: bool,
    left_blink: bool,
    right_blink: bool,
    openness: f32,
    speaking: bool,
    has_face: bool,
    arkit52: Option<[u8; ARKIT52_COUNT]>,
    hands: SampledHands,
}

#[derive(Clone, Debug)]
pub struct SampledAvatarState {
    pub pos_meters: [f32; 3],
    pub rot_quat: [f32; 4],
    pub face: FaceFrame,
    pub hands: SampledHands,
    pub extrapolating: bool,
    pub stale: bool,
}

pub struct PoseJitterBuffer {
    pub playout_delay_ms: f64,
    pub max_extrapolate_ms: f64,
    pub damping_tau_ms: f64,
    pub max_snapshots: usize,
    snapshots: VecDeque<PoseSnapshot>,
    last_seq: Option<u16>,
    out_of_order_drops: u64,
    interp_joints_left: [f32; HAND_JOINTS_BYTES],
    interp_joints_right: [f32; HAND_JOINTS_BYTES],
}

impl Default for PoseJitterBuffer {
    fn default() -> Self {
        Self::new(60.0, 120.0, 55.0, 16)
    }
}

impl PoseJitterBuffer {
    pub fn new(
        playout_delay_ms: f64,
        max_extrapolate_ms: f64,
        damping_tau_ms: f64,
        max_snapshots: usize,
    ) -> Self {
        Self {
            playout_delay_ms,
            max_extrapolate_ms,
            damping_tau_ms,
            max_snapshots,
            snapshots: VecDeque::with_capacity(max_snapshots),
            last_seq: None,
            out_of_order_drops: 0,
            interp_joints_left: [0.0; HAND_JOINTS_BYTES],
            interp_joints_right: [0.0; HAND_JOINTS_BYTES],
        }
    }

    pub fn out_of_order_drops(&self) -> u64 {
        self.out_of_order_drops
    }

    pub fn len(&self) -> usize {
        self.snapshots.len()
    }

    pub fn is_empty(&self) -> bool {
        self.snapshots.is_empty()
    }

    pub fn reset(&mut self) {
        self.snapshots.clear();
        self.last_seq = None;
        self.out_of_order_drops = 0;
    }

    pub fn push_packet(&mut self, packet: &AvatarPacket, recv_time_ms: f64) -> bool {
        if let Some(last) = self.last_seq {
            if !is_newer_seq(packet.seq, last) {
                self.out_of_order_drops += 1;
                return false;
            }
        }
        self.last_seq = Some(packet.seq);
        let (left_blink, right_blink, openness) = unpack_blink_flags(packet.blink_flags);
        let hands = SampledHands {
            left: packet
                .hands
                .as_ref()
                .and_then(|h| h.left.as_ref())
                .map(wire_to_hand_pose),
            right: packet
                .hands
                .as_ref()
                .and_then(|h| h.right.as_ref())
                .map(wire_to_hand_pose),
        };
        let snap = PoseSnapshot {
            recv_time_ms,
            media_ts_ms: packet.media_ts_ms,
            pos_meters: [
                packet.delta_pos_mm[0] as f32 * 0.001,
                packet.delta_pos_mm[1] as f32 * 0.001,
                packet.delta_pos_mm[2] as f32 * 0.001,
            ],
            rot_quat: normalize_quat(packet.delta_rot_quat),
            eye_gaze_deg: [
                (packet.eye_gaze[0] as f32 / 127.0) * EYE_GAZE_MAX_DEG,
                (packet.eye_gaze[1] as f32 / 127.0) * EYE_GAZE_MAX_DEG,
            ],
            has_eye_gaze: (packet.flags & AVATAR_FLAG_HAS_EYE_GAZE) != 0,
            left_blink,
            right_blink,
            openness,
            speaking: (packet.flags & AVATAR_FLAG_SPEAKING) != 0,
            has_face: (packet.flags & AVATAR_FLAG_HAS_FACE) != 0 && packet.arkit52.is_some(),
            arkit52: packet.arkit52,
            hands,
        };
        self.snapshots.push_back(snap);
        while self.snapshots.len() > self.max_snapshots {
            self.snapshots.pop_front();
        }
        true
    }

    pub fn sample(&mut self, now_ms: f64) -> Option<SampledAvatarState> {
        let n = self.snapshots.len();
        if n == 0 {
            return None;
        }
        let target_time = now_ms - self.playout_delay_ms;

        if target_time <= self.snapshots[0].recv_time_ms {
            let s = self.snapshots[0].clone();
            return Some(Self::from_single(&s, false, false));
        }

        for i in 0..n - 1 {
            let a_t = self.snapshots[i].recv_time_ms;
            let b_t = self.snapshots[i + 1].recv_time_ms;
            if target_time >= a_t && target_time <= b_t {
                let span = b_t - a_t;
                let t = if span > 0.001 {
                    ((target_time - a_t) / span).clamp(0.0, 1.0) as f32
                } else {
                    1.0
                };
                let a = self.snapshots[i].clone();
                let b = self.snapshots[i + 1].clone();
                if i > 1 {
                    for _ in 0..(i - 1) {
                        self.snapshots.pop_front();
                    }
                }
                return Some(self.interpolate(&a, &b, t));
            }
        }

        let latest = self.snapshots[n - 1].clone();
        let over_ms = target_time - latest.recv_time_ms;
        if n >= 2 && over_ms > 0.0 {
            let prev = &self.snapshots[n - 2];
            let dt = latest.recv_time_ms - prev.recv_time_ms;
            if dt > 1.0 && dt < 500.0 {
                let clamped_over = over_ms.min(self.max_extrapolate_ms);
                let eff_ms =
                    self.damping_tau_ms * (1.0 - (-clamped_over / self.damping_tau_ms).exp());
                let scale = (eff_ms / dt) as f32;
                let pos = [
                    latest.pos_meters[0] + (latest.pos_meters[0] - prev.pos_meters[0]) * scale,
                    latest.pos_meters[1] + (latest.pos_meters[1] - prev.pos_meters[1]) * scale,
                    latest.pos_meters[2] + (latest.pos_meters[2] - prev.pos_meters[2]) * scale,
                ];
                let (axis, angle) = quat_delta_axis_angle(prev.rot_quat, latest.rot_quat);
                let rot = mul_quat_axis_angle(latest.rot_quat, axis, angle * scale);
                return Some(SampledAvatarState {
                    pos_meters: pos,
                    rot_quat: rot,
                    face: Self::build_face(&latest, None, 0.0),
                    hands: latest.hands.clone(),
                    extrapolating: over_ms <= self.max_extrapolate_ms,
                    stale: over_ms > self.max_extrapolate_ms,
                });
            }
        }

        Some(Self::from_single(
            &latest,
            false,
            over_ms > self.max_extrapolate_ms,
        ))
    }

    fn from_single(s: &PoseSnapshot, extrapolating: bool, stale: bool) -> SampledAvatarState {
        SampledAvatarState {
            pos_meters: s.pos_meters,
            rot_quat: s.rot_quat,
            face: Self::build_face(s, None, 0.0),
            hands: s.hands.clone(),
            extrapolating,
            stale,
        }
    }

    fn lerp_hand(
        a: &Option<HandPose>,
        b: &Option<HandPose>,
        t: f32,
        scratch: &mut [f32; HAND_JOINTS_BYTES],
    ) -> Option<HandPose> {
        match (a, b) {
            (Some(ha), Some(hb)) => {
                let joints = match (ha.joints, hb.joints) {
                    (Some(ja), Some(jb)) => {
                        for ((dst, &va), &vb) in scratch.iter_mut().zip(ja.iter()).zip(jb.iter()) {
                            *dst = lerp(va, vb, t);
                        }
                        Some(*scratch)
                    }
                    _ => hb.joints.or(ha.joints),
                };
                Some(HandPose {
                    wrist_pos: [
                        lerp(ha.wrist_pos[0], hb.wrist_pos[0], t),
                        lerp(ha.wrist_pos[1], hb.wrist_pos[1], t),
                        lerp(ha.wrist_pos[2], hb.wrist_pos[2], t),
                    ],
                    wrist_quat: slerp_quat(ha.wrist_quat, hb.wrist_quat, t),
                    joints,
                })
            }
            _ => {
                if t >= 0.5 {
                    b.clone()
                } else {
                    a.clone()
                }
            }
        }
    }

    fn interpolate(&mut self, a: &PoseSnapshot, b: &PoseSnapshot, t: f32) -> SampledAvatarState {
        SampledAvatarState {
            pos_meters: [
                lerp(a.pos_meters[0], b.pos_meters[0], t),
                lerp(a.pos_meters[1], b.pos_meters[1], t),
                lerp(a.pos_meters[2], b.pos_meters[2], t),
            ],
            rot_quat: slerp_quat(a.rot_quat, b.rot_quat, t),
            face: Self::build_face(a, Some(b), t),
            hands: SampledHands {
                left: Self::lerp_hand(&a.hands.left, &b.hands.left, t, &mut self.interp_joints_left),
                right: Self::lerp_hand(
                    &a.hands.right,
                    &b.hands.right,
                    t,
                    &mut self.interp_joints_right,
                ),
            },
            extrapolating: false,
            stale: false,
        }
    }

    fn build_face(a: &PoseSnapshot, b: Option<&PoseSnapshot>, t: f32) -> FaceFrame {
        let mut arkit52 = [0u8; ARKIT52_COUNT];
        let dominant = match b {
            Some(bs) if t >= 0.5 => bs,
            _ => a,
        };
        let has_face = a.has_face || b.is_some_and(|bs| bs.has_face);
        match (a.arkit52, b.and_then(|bs| bs.arkit52)) {
            (Some(fa), Some(fb)) => {
                for i in 0..ARKIT52_COUNT {
                    arkit52[i] = lerp(fa[i] as f32, fb[i] as f32, t).round() as u8;
                }
            }
            (_, Some(fb)) => arkit52 = fb,
            (Some(fa), None) => arkit52 = fa,
            (None, None) => {}
        }
        FaceFrame {
            arkit52,
            eye_gaze_deg: match b {
                Some(bs) => [
                    lerp(a.eye_gaze_deg[0], bs.eye_gaze_deg[0], t),
                    lerp(a.eye_gaze_deg[1], bs.eye_gaze_deg[1], t),
                ],
                None => a.eye_gaze_deg,
            },
            has_eye_gaze: dominant.has_eye_gaze,
            left_blink: dominant.left_blink,
            right_blink: dominant.right_blink,
            openness: match b {
                Some(bs) => lerp(a.openness, bs.openness, t),
                None => a.openness,
            },
            rms: if dominant.speaking { 0.5 } else { 0.0 },
            speaking: dominant.speaking,
            media_ts_ms: dominant.media_ts_ms,
            has_face,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use vr_lobby_proto::pack_blink_flags;

    fn mk_pkt(seq: u16, x_mm: i16) -> AvatarPacket {
        AvatarPacket {
            peer_id: 1,
            flags: AVATAR_FLAG_HAS_EYE_GAZE,
            seq,
            media_ts_ms: seq as u32 * 33,
            delta_pos_mm: [x_mm, 0, 0],
            delta_rot_quat: [0.0, 0.0, 0.0, 1.0],
            eye_gaze: [0, 0],
            blink_flags: pack_blink_flags(false, false, 1.0),
            arkit52: None,
            hands: None,
        }
    }

    #[test]
    fn jitter_buffer_interpolates_and_handles_wrap_and_extrapolation() {
        let mut jb = PoseJitterBuffer::default();
        assert!(jb.push_packet(&mk_pkt(65535, 0), 100.0));
        assert!(!jb.push_packet(&mk_pkt(65534, -100), 110.0));
        assert_eq!(jb.out_of_order_drops(), 1);
        assert!(jb.push_packet(&mk_pkt(0, 100), 140.0));

        // target = 180 - 60 = 120 -> t = 0.5 between 100 and 140
        let s = jb.sample(180.0).unwrap();
        assert!((s.pos_meters[0] - 0.05).abs() < 1e-4);
        assert!(!s.extrapolating && !s.stale);

        // target = 240 - 60 = 180 -> extrapolating 40 ms ahead
        let ext = jb.sample(240.0).unwrap();
        assert!(ext.extrapolating && !ext.stale);
        assert!(ext.pos_meters[0] > 0.1);

        // target = 400 - 60 = 340 -> stale (> 120 ms past latest)
        let stale = jb.sample(400.0).unwrap();
        assert!(stale.stale);
    }
}
