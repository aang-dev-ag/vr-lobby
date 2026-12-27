use std::collections::VecDeque;

use vr_lobby_proto::world::{
    apply_world_patch, decode_world_state_packet, PatchField, WorldBody, WorldBodyState,
    WorldBodyType, WorldEntity, WorldEvent, WorldPatch, WorldPhysics, WorldScalar, WorldScalars,
    WorldShape, WorldShapeKind, WorldStatePacket,
};
use vr_lobby_proto::world_store::WorldDelta;
use vr_lobby_world::{
    create_physics_backend, BodyPose, PoseBuffer, RuntimeStatusState, WorldRuntime,
    WorldRuntimeStatus, PLAYBACK_DELAY_MS,
};

const FRAME_SEC: f64 = 1.0 / 72.0;
const FRAME_MS: f64 = 1000.0 / 72.0;

fn earth(engine: &str) -> WorldPhysics {
    WorldPhysics {
        engine: engine.to_string(),
        gravity: [0.0, -9.81, 0.0],
        time_scale: None,
        floor: None,
        params: None,
    }
}

fn ball_entity(id: &str, nid: u16, peer: u8, pos: [f32; 3]) -> WorldEntity {
    WorldEntity {
        id: id.to_string(),
        nid,
        creator: peer,
        owner: peer,
        pos,
        rot: [0.0, 0.0, 0.0, 1.0],
        scale: None,
        shape: Some(WorldShape {
            kind: WorldShapeKind::Sphere,
            size: vec![0.1],
        }),
        material: None,
        body: Some(WorldBody {
            body_type: WorldBodyType::Dynamic,
            mass: None,
            restitution: None,
            friction: None,
            linear_damping: None,
            angular_damping: None,
            gravity_scale: None,
            sensor: None,
        }),
        grabbable: Some(true),
        label: None,
        tags: None,
        model: None,
        sound: None,
    }
}

fn box_entity(
    id: &str,
    nid: u16,
    peer: u8,
    pos: [f32; 3],
    size: [f32; 3],
    body_type: WorldBodyType,
    sensor: bool,
) -> WorldEntity {
    WorldEntity {
        body: Some(WorldBody {
            body_type,
            mass: None,
            restitution: None,
            friction: None,
            linear_damping: None,
            angular_damping: None,
            gravity_scale: None,
            sensor: sensor.then_some(true),
        }),
        shape: Some(WorldShape {
            kind: WorldShapeKind::Box,
            size: size.to_vec(),
        }),
        ..ball_entity(id, nid, peer, pos)
    }
}

struct Side {
    runtime: WorldRuntime,
    sent: Vec<Vec<u8>>,
    statuses: Vec<WorldRuntimeStatus>,
    events: Vec<(WorldEvent, bool)>,
    next_nid: u16,
}

impl Side {
    fn new(peer: u8, physics: WorldPhysics) -> Self {
        Self::with_engines(peer, physics, None, None)
    }

    fn with_engines(
        peer: u8,
        physics: WorldPhysics,
        allowed: Option<Vec<String>>,
        peer_engines: Option<Vec<String>>,
    ) -> Self {
        let mut rt = match allowed {
            Some(list) => WorldRuntime::with_backend_factory(
                peer,
                physics,
                Box::new(move |cfg| {
                    if !list.iter().any(|e| e == &cfg.engine) {
                        anyhow::bail!("unknown physics engine \"{}\"", cfg.engine);
                    }
                    create_physics_backend(cfg)
                }),
            ),
            None => WorldRuntime::new(peer, physics),
        };
        if peer_engines.is_some() {
            rt.set_peer_engines(peer_engines);
        }
        Self {
            runtime: rt,
            sent: Vec::new(),
            statuses: Vec::new(),
            events: Vec::new(),
            next_nid: if peer == 0 { 1 } else { 32_768 },
        }
    }

    fn alloc_nid(&mut self) -> u16 {
        let n = self.next_nid;
        self.next_nid += 1;
        n
    }

    fn collect(&mut self) {
        let out = self.runtime.drain_outputs();
        self.sent.extend(out.state_packets);
        self.statuses.extend(out.statuses);
        for ev in out.events {
            self.events.push((ev.event, ev.forward));
        }
    }

    fn step(&mut self, now_ms: f64) {
        self.runtime.step(FRAME_SEC, now_ms);
        self.collect();
    }

    fn height(&self, id: &str) -> f64 {
        self.runtime.pose(id).unwrap().pos[1]
    }
}

fn spawn_pair(sides: &mut [Side; 2], by: usize, entity: WorldEntity) {
    sides[by]
        .runtime
        .apply_delta(&WorldDelta::Spawn(entity.clone()), false);
    sides[1 - by]
        .runtime
        .apply_delta(&WorldDelta::Spawn(entity), true);
}

fn update_pair(sides: &mut [Side; 2], by: usize, id: &str, patch: WorldPatch) {
    let mut e = sides[by].runtime.entity(id).unwrap().clone();
    apply_world_patch(&mut e, &patch);
    sides[by].runtime.apply_delta(
        &WorldDelta::Update {
            entity: e.clone(),
            patch: Box::new(patch.clone()),
        },
        false,
    );
    sides[by].collect();
    // Forward claims emitted by local update.
    flush_claims(sides, by);
    let mut remote_e = sides[1 - by].runtime.entity(id).unwrap().clone();
    apply_world_patch(&mut remote_e, &patch);
    sides[1 - by].runtime.apply_delta(
        &WorldDelta::Update {
            entity: remote_e,
            patch: Box::new(patch),
        },
        true,
    );
}

fn flush_claims(sides: &mut [Side; 2], from: usize) {
    let out = sides[from].runtime.drain_outputs();
    sides[from].sent.extend(out.state_packets);
    sides[from].statuses.extend(out.statuses);
    for ev in out.events {
        sides[from].events.push((ev.event, ev.forward));
    }
    let owner = sides[from].runtime.local_peer_id();
    for id in out.claims {
        sides[1 - from]
            .runtime
            .apply_delta(&WorldDelta::Owner { id, owner }, true);
    }
}

fn exchange(sides: &mut [Side; 2], now_ms: f64) {
    let a_pkts = std::mem::take(&mut sides[0].sent);
    let b_pkts = std::mem::take(&mut sides[1].sent);
    for bytes in a_pkts {
        let pkt = decode_world_state_packet(&bytes).expect("valid 0xB1 packet");
        sides[1].runtime.apply_remote_states(&pkt, now_ms);
    }
    for bytes in b_pkts {
        let pkt = decode_world_state_packet(&bytes).expect("valid 0xB1 packet");
        sides[0].runtime.apply_remote_states(&pkt, now_ms);
    }
}

fn step_pair(sides: &mut [Side; 2], now_ms: f64) {
    for i in 0..2 {
        let out = sides[i].runtime.drain_outputs();
        sides[i].sent.extend(out.state_packets);
        sides[i].statuses.extend(out.statuses);
        for ev in out.events {
            sides[i].events.push((ev.event, ev.forward));
        }
        let owner = sides[i].runtime.local_peer_id();
        for id in out.claims {
            sides[1 - i]
                .runtime
                .apply_delta(&WorldDelta::Owner { id, owner }, true);
        }
    }
    sides[0].runtime.step(FRAME_SEC, now_ms);
    flush_claims(sides, 0);
    sides[1].runtime.step(FRAME_SEC, now_ms);
    flush_claims(sides, 1);
}

#[test]
fn pose_buffer_behavior() {
    let mut out = BodyPose::default();
    let mut b = PoseBuffer::new();
    b.push(1000.0, [0.0, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0], [0.0; 3], false);
    b.push(1040.0, [0.4, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0], [0.0; 3], false);
    assert!(!b.sample(1010.0, &mut out));
    assert!((out.pos[0] - 0.1).abs() < 1e-6);

    // Extrapolates briefly, then stops.
    let mut b = PoseBuffer::new();
    b.push(1000.0, [0.0, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0], [2.0, 0.0, 0.0], false);
    assert!(!b.sample(1050.0, &mut out));
    assert!((out.pos[0] - 0.1).abs() < 1e-6);
    assert!(b.sample(5000.0, &mut out));
    assert!((out.pos[0] - 0.2).abs() < 1e-6);
    assert_eq!(out.linvel[0], 0.0);

    // Does not extrapolate sleeping body.
    let mut b = PoseBuffer::new();
    b.push(1000.0, [1.0, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0], [2.0, 0.0, 0.0], true);
    assert!(b.sample(1050.0, &mut out));
    assert_eq!(out.pos[0], 1.0);

    // Jumps on teleport, interpolates fast motion.
    let mut b = PoseBuffer::new();
    b.push(1000.0, [0.0, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0], [0.0; 3], false);
    b.push(1040.0, [5.0, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0], [0.0; 3], false);
    b.sample(1010.0, &mut out);
    assert_eq!(out.pos[0], 5.0);

    let mut fast = PoseBuffer::new();
    fast.push(1000.0, [0.0, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0], [30.0, 0.0, 0.0], false);
    fast.push(1040.0, [1.2, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0], [30.0, 0.0, 0.0], false);
    fast.sample(1020.0, &mut out);
    assert!((out.pos[0] - 0.6).abs() < 1e-6);

    // Starts from resting place after pause, handles simultaneous packets.
    let mut b = PoseBuffer::new();
    b.push(1000.0, [0.0, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0], [0.0; 3], true);
    b.push(9000.0, [0.3, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0], [0.0; 3], false);
    b.sample(8900.0, &mut out);
    assert_eq!(out.pos[0], 0.0);
    b.push(9000.0, [0.4, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0], [0.0; 3], false);
    b.sample(9500.0, &mut out);
    assert!((out.pos[0] - 0.4).abs() < 1e-6);
}

#[test]
fn single_side_hot_swap_and_quick_swaps() {
    let mut now = 1000.0;
    let mut cfg = earth("simple");
    cfg.gravity = [0.0, 0.0, 0.0];
    let mut s = Side::new(0, cfg.clone());
    let mut ball = ball_entity("ball", 1, 0, [0.0, 2.0, 0.0]);
    ball.body.as_mut().unwrap().linear_damping = Some(0.0);
    s.runtime
        .apply_delta(&WorldDelta::Spawn(ball.clone()), false);
    s.step(now);
    assert_eq!(s.runtime.engine(), "simple");

    let launch = WorldPatch {
        linvel: Some([1.0, 0.0, 0.0]),
        ..Default::default()
    };
    s.runtime.apply_delta(
        &WorldDelta::Update {
            entity: ball.clone(),
            patch: Box::new(launch),
        },
        false,
    );
    for _ in 0..36 {
        now += FRAME_MS;
        s.step(now);
    }
    assert!((s.runtime.pose("ball").unwrap().pos[0] - 0.5).abs() < 0.08);

    // Swap to none: stops moving.
    cfg.engine = "none".into();
    s.runtime.apply_delta(&WorldDelta::Physics(cfg.clone()), false);
    now += FRAME_MS;
    s.step(now);
    assert_eq!(s.runtime.engine(), "none");
    let stopped = s.runtime.pose("ball").unwrap().pos[0];
    for _ in 0..72 {
        now += FRAME_MS;
        s.step(now);
    }
    assert_eq!(s.runtime.pose("ball").unwrap().pos[0], stopped);

    // Swap to simple with gravity -1.
    cfg.engine = "simple".into();
    cfg.gravity = [0.0, -1.0, 0.0];
    s.runtime.apply_delta(&WorldDelta::Physics(cfg.clone()), false);
    now += FRAME_MS;
    s.step(now);
    let from = s.runtime.pose("ball").unwrap().pos[0];
    for _ in 0..72 {
        now += FRAME_MS;
        s.step(now);
    }
    assert!((s.runtime.pose("ball").unwrap().pos[0] - from - 1.0).abs() < 0.1);
    assert!((s.height("ball") - 1.5).abs() < 0.1);

    // Swap to rapier with zero gravity: velocity continues.
    cfg.engine = "rapier".into();
    cfg.gravity = [0.0, 0.0, 0.0];
    s.runtime.apply_delta(&WorldDelta::Physics(cfg), false);
    now += FRAME_MS;
    s.step(now);
    assert_eq!(s.runtime.engine(), "rapier");
    let x = s.runtime.pose("ball").unwrap().pos[0];
    let y = s.height("ball");
    for _ in 0..36 {
        now += FRAME_MS;
        s.step(now);
    }
    assert!((s.runtime.pose("ball").unwrap().pos[0] - x - 0.5).abs() < 0.1);
    assert!(y - s.height("ball") > 0.4);
    assert_eq!(s.statuses.last().unwrap().state, RuntimeStatusState::Ready);

    // Quick swaps keep only the last engine.
    let mut cfg_z = earth("rapier");
    cfg_z.gravity = [0.0; 3];
    s.runtime.apply_delta(&WorldDelta::Physics(cfg_z.clone()), false);
    cfg_z.engine = "none".into();
    s.runtime.apply_delta(&WorldDelta::Physics(cfg_z.clone()), false);
    cfg_z.engine = "simple".into();
    s.runtime.apply_delta(&WorldDelta::Physics(cfg_z), false);
    now += FRAME_MS;
    s.step(now);
    assert_eq!(s.runtime.engine(), "simple");
}

#[test]
fn swap_settle_suppresses_duplicate_contacts_and_overlaps() {
    let mut now = 1000.0;
    let mut s = Side::new(0, earth("simple"));
    s.runtime.apply_delta(
        &WorldDelta::Spawn(box_entity("zone", 1, 0, [0.0, 0.5, 0.0], [1.0, 1.0, 1.0], WorldBodyType::Fixed, true)),
        false,
    );
    s.runtime.apply_delta(
        &WorldDelta::Spawn(box_entity("base", 2, 0, [0.0, 0.1, 0.0], [0.4, 0.2, 0.4], WorldBodyType::Fixed, false)),
        false,
    );
    s.step(now);
    for _ in 0..36 {
        now += FRAME_MS;
        s.step(now);
    }
    s.runtime
        .apply_delta(&WorldDelta::Spawn(ball_entity("ball", 3, 0, [0.0, 0.5, 0.0])), false);
    for _ in 0..144 {
        now += FRAME_MS;
        s.step(now);
    }
    let enters: Vec<_> = s.events.iter().filter(|(e, _)| e.name == "enter").collect();
    assert_eq!(enters.len(), 1);
    assert_eq!(enters[0].0.id.as_deref(), Some("zone"));
    assert_eq!(enters[0].0.other.as_deref(), Some("ball"));
    assert!(s.events.iter().any(|(e, _)| e.name == "contact"));

    s.events.clear();
    s.runtime
        .apply_delta(&WorldDelta::Physics(earth("rapier")), false);
    for _ in 0..72 {
        now += FRAME_MS;
        s.step(now);
    }
    assert!(s.events.is_empty(), "unexpected events after swap: {:?}", s.events);
    s.runtime
        .apply_delta(&WorldDelta::Remove { id: "ball".into() }, false);
    s.collect();
    assert_eq!(
        s.events.iter().map(|(e, _)| e.name.as_str()).collect::<Vec<_>>(),
        vec!["leave"]
    );
}

#[test]
fn unavailable_engine_goes_passive_and_recovers() {
    let mut now = 1000.0;
    let mut s = Side::with_engines(0, earth("simple"), Some(vec!["simple".into()]), None);
    let ball = ball_entity("ball", 1, 0, [0.0, 2.0, 0.0]);
    s.runtime.apply_delta(&WorldDelta::Spawn(ball.clone()), false);
    s.step(now);
    s.runtime
        .apply_delta(&WorldDelta::Physics(earth("script:moon")), false);
    now += FRAME_MS;
    s.step(now);
    assert_eq!(
        s.statuses.last().unwrap().state,
        RuntimeStatusState::Unavailable
    );
    assert!(s.runtime.is_passive());
    for _ in 0..15 {
        now += FRAME_MS;
        s.step(now);
    }
    s.sent.clear();
    let y = s.height("ball");
    for _ in 0..72 {
        now += FRAME_MS;
        s.step(now);
    }
    assert_eq!(s.height("ball"), y);
    assert!(s.sent.is_empty());

    s.runtime.apply_remote_states(
        &WorldStatePacket {
            peer_id: 1,
            seq: 5,
            bodies: vec![WorldBodyState {
                nid: ball.nid,
                pos: [1.0, 1.0, 1.0],
                rot: [0.0, 0.0, 0.0, 1.0],
                linvel: [0.0; 3],
                sleeping: true,
            }],
        },
        now,
    );
    for _ in 0..22 {
        now += FRAME_MS;
        s.step(now);
    }
    assert_eq!(s.runtime.pose("ball").unwrap().pos, [1.0, 1.0, 1.0]);

    s.runtime.apply_delta(&WorldDelta::Physics(earth("simple")), false);
    for _ in 0..144 {
        now += FRAME_MS;
        s.step(now);
    }
    assert!((s.height("ball") - 0.1).abs() < 0.05);
}

#[test]
fn rescue_rate_limit_final_sends_and_snapshot_restore() {
    let mut now = 1000.0;
    let mut s = Side::new(0, earth("simple"));
    let ball = ball_entity("ball", 1, 0, [29.5, 1.0, 0.0]);
    s.runtime.apply_delta(&WorldDelta::Spawn(ball.clone()), false);
    s.step(now);
    let mut e = ball.clone();
    let patch = WorldPatch {
        linvel: Some([20.0, 0.0, 0.0]),
        ..Default::default()
    };
    apply_world_patch(&mut e, &patch);
    s.runtime.apply_delta(
        &WorldDelta::Update {
            entity: e,
            patch: Box::new(patch),
        },
        false,
    );
    for _ in 0..216 {
        now += FRAME_MS;
        s.step(now);
    }
    let p = s.runtime.pose("ball").unwrap().pos;
    assert!(p[0].hypot(p[2]) < 1.0);
    assert!((p[1] - 0.1).abs() < 0.08);

    // 30 Hz + FINAL_SENDS = 3 sleeping packets.
    let mut now = 1000.0;
    let mut s = Side::new(0, earth("simple"));
    s.runtime
        .apply_delta(&WorldDelta::Spawn(ball_entity("ball", 1, 0, [0.0, 5.0, 0.0])), false);
    s.runtime.apply_delta(
        &WorldDelta::Spawn(box_entity("wall", 2, 0, [4.0, 0.5, 0.0], [1.0, 1.0, 1.0], WorldBodyType::Fixed, false)),
        false,
    );
    s.step(now);
    s.sent.clear();
    for _ in 0..65 {
        now += FRAME_MS;
        s.step(now);
    }
    assert!(s.sent.len() > 22 && s.sent.len() <= 28, "len={}", s.sent.len());
    for bytes in &s.sent {
        let pkt = decode_world_state_packet(bytes).unwrap();
        assert_eq!(pkt.bodies.len(), 1);
        assert!(!pkt.bodies[0].sleeping);
    }
    for _ in 0..360 {
        now += FRAME_MS;
        s.step(now);
    }
    let n = s.sent.len();
    let tail: Vec<_> = s.sent[n - 4..]
        .iter()
        .map(|b| decode_world_state_packet(b).unwrap().bodies[0].sleeping)
        .collect();
    assert_eq!(tail, vec![false, true, true, true]);
    for _ in 0..72 {
        now += FRAME_MS;
        s.step(now);
    }
    assert_eq!(s.sent.len(), n);

    // Snapshot & restore velocities across runtimes.
    let mut s = Side::new(0, earth("simple"));
    let mut ball = ball_entity("ball", 1, 0, [0.0, 2.0, 0.0]);
    s.runtime.apply_delta(&WorldDelta::Spawn(ball.clone()), false);
    s.step(now);
    let patch = WorldPatch {
        linvel: Some([1.0, 3.0, 0.0]),
        ..Default::default()
    };
    apply_world_patch(&mut ball, &patch);
    s.runtime.apply_delta(
        &WorldDelta::Update {
            entity: ball.clone(),
            patch: Box::new(patch),
        },
        false,
    );
    for _ in 0..7 {
        now += FRAME_MS;
        s.step(now);
    }
    let saved = s.runtime.snapshot();
    assert_eq!(saved.velocities.len(), 1);
    let mut next = WorldRuntime::new(0, earth("simple"));
    next.apply_delta(&WorldDelta::Spawn(s.runtime.entity("ball").unwrap().clone()), false);
    next.step(0.0, now);
    next.restore(&saved);
    let x = next.pose("ball").unwrap().pos[0];
    for _ in 0..36 {
        now += FRAME_MS;
        next.step(FRAME_SEC, now);
    }
    assert!((next.pose("ball").unwrap().pos[0] - x - 0.5).abs() < 0.08);
}

#[test]
fn splits_over_57_bodies_into_multiple_0xb1_packets() {
    let mut s = Side::new(0, earth("simple"));
    for i in 0..60u16 {
        s.runtime.apply_delta(
            &WorldDelta::Spawn(ball_entity(&format!("b{i}"), i + 1, 0, [i as f32 * 0.5, 2.0, 0.0])),
            false,
        );
    }
    s.step(1000.0);
    assert_eq!(s.sent.len(), 2);
    let p0 = decode_world_state_packet(&s.sent[0]).unwrap();
    let p1 = decode_world_state_packet(&s.sent[1]).unwrap();
    assert_eq!(p0.bodies.len(), 57);
    assert_eq!(p1.bodies.len(), 3);
    assert_eq!(p1.seq, p0.seq.wrapping_add(1));
}

#[test]
fn two_sides_playback_stale_filter_claim_hit_and_single_reporter() {
    let engines = Some(vec!["none".into(), "simple".into(), "rapier".into()]);
    let mut sides = [
        Side::with_engines(0, earth("simple"), None, engines.clone()),
        Side::with_engines(1, earth("simple"), None, engines.clone()),
    ];
    let mut now = 1000.0;
    let nid = sides[0].alloc_nid();
    spawn_pair(&mut sides, 0, ball_entity("ball", nid, 0, [0.0, 3.0, 0.0]));
    step_pair(&mut sides, now);
    let mut history = VecDeque::new();
    let mut worst = 0.0_f64;
    let delay_frames = (PLAYBACK_DELAY_MS / FRAME_MS).round() as usize;
    for _ in 0..44 {
        now += FRAME_MS;
        step_pair(&mut sides, now);
        assert!(sides[1].sent.is_empty());
        exchange(&mut sides, now);
        history.push_back(sides[0].height("ball"));
        if history.len() > 20 {
            let then = history[history.len() - 1 - delay_frames];
            worst = worst.max((sides[1].height("ball") - then).abs());
        }
    }
    assert!(worst < 0.2, "worst={worst}");
    for _ in 0..288 {
        now += FRAME_MS;
        step_pair(&mut sides, now);
        exchange(&mut sides, now);
    }
    assert!((sides[1].height("ball") - sides[0].height("ball")).abs() < 0.01);

    // Stale packets & own packets ignored.
    let pkt = |seq: u16, x: f32, peer: u8| WorldStatePacket {
        peer_id: peer,
        seq,
        bodies: vec![WorldBodyState {
            nid,
            pos: [x, 1.0, 0.0],
            rot: [0.0, 0.0, 0.0, 1.0],
            linvel: [0.0; 3],
            sleeping: true,
        }],
    };
    sides[1].runtime.apply_remote_states(&pkt(10, 1.0, 0), now);
    sides[1].runtime.apply_remote_states(&pkt(9, 2.0, 0), now);
    sides[0].runtime.apply_remote_states(&pkt(11, 3.0, 1), now);
    for _ in 0..36 {
        now += FRAME_MS;
        step_pair(&mut sides, now);
    }
    assert!((sides[1].runtime.pose("ball").unwrap().pos[0] - 1.0).abs() < 1e-3);
    assert!(sides[0].runtime.pose("ball").unwrap().pos[0].abs() < 1e-3);

    // claim_hit momentum sharing.
    let mut sides = [
        Side::with_engines(0, earth("simple"), None, engines.clone()),
        Side::with_engines(1, earth("simple"), None, engines.clone()),
    ];
    let mut now = 1000.0;
    let m_nid = sides[0].alloc_nid();
    let t_nid = sides[1].alloc_nid();
    spawn_pair(&mut sides, 0, ball_entity("mine", m_nid, 0, [-1.0, 0.1, 0.0]));
    spawn_pair(&mut sides, 1, ball_entity("theirs", t_nid, 1, [0.0, 0.1, 0.0]));
    for _ in 0..144 {
        now += FRAME_MS;
        step_pair(&mut sides, now);
        exchange(&mut sides, now);
    }
    assert_eq!(sides[0].runtime.entity("theirs").unwrap().owner, 1);
    sides[0].events.clear();
    sides[1].events.clear();
    update_pair(
        &mut sides,
        0,
        "mine",
        WorldPatch {
            linvel: Some([3.0, 0.0, 0.0]),
            ..Default::default()
        },
    );
    for _ in 0..72 {
        now += FRAME_MS;
        step_pair(&mut sides, now);
        exchange(&mut sides, now);
    }
    assert_eq!(sides[0].runtime.entity("theirs").unwrap().owner, 0);
    assert_eq!(sides[1].runtime.entity("theirs").unwrap().owner, 0);
    assert!(sides[0].runtime.pose("theirs").unwrap().pos[0] > 0.4);
    assert!(
        sides[0].runtime.pose("mine").unwrap().pos[0]
            < sides[0].runtime.pose("theirs").unwrap().pos[0] - 0.19
    );
    let contacts: Vec<_> = sides[0]
        .events
        .iter()
        .chain(sides[1].events.iter())
        .filter(|(e, _)| e.name == "contact")
        .collect();
    assert_eq!(contacts.len(), 1);
    assert!(contacts[0].1);

    // Single reporter for shared sensor pair.
    let mut sides = [
        Side::with_engines(0, earth("simple"), None, engines.clone()),
        Side::with_engines(1, earth("simple"), None, engines),
    ];
    let mut now = 1000.0;
    let g_nid = sides[0].alloc_nid();
    let b_nid = sides[1].alloc_nid();
    spawn_pair(
        &mut sides,
        0,
        box_entity("goal", g_nid, 0, [0.0, 1.0, 0.0], [0.5, 0.5, 0.5], WorldBodyType::Fixed, true),
    );
    spawn_pair(&mut sides, 1, ball_entity("ball", b_nid, 1, [0.0, 2.0, 0.0]));
    for _ in 0..144 {
        now += FRAME_MS;
        step_pair(&mut sides, now);
        exchange(&mut sides, now);
    }
    assert!(sides[0].events.is_empty());
    let b_names: Vec<_> = sides[1]
        .events
        .iter()
        .map(|(e, _)| (e.name.as_str(), e.id.as_deref(), e.other.as_deref()))
        .collect();
    assert_eq!(
        b_names,
        vec![
            ("enter", Some("goal"), Some("ball")),
            ("leave", Some("goal"), Some("ball")),
        ]
    );
}

#[test]
fn grab_cover_for_peer_and_throw_inheritance() {
    let mut sides = [
        Side::with_engines(0, earth("simple"), None, Some(vec!["simple".into()])),
        Side::with_engines(
            1,
            earth("simple"),
            Some(vec!["simple".into()]),
            Some(vec!["none".into(), "simple".into(), "rapier".into()]),
        ),
    ];
    let mut now = 1000.0;
    let nid = sides[1].alloc_nid();
    spawn_pair(&mut sides, 1, ball_entity("ball", nid, 1, [0.0, 2.0, 0.0]));
    step_pair(&mut sides, now);
    assert_eq!(sides[0].runtime.entity("ball").unwrap().owner, 1);

    // Swap to rapier: peer 1 lacks it, peer 0 covers.
    sides[0]
        .runtime
        .apply_delta(&WorldDelta::Physics(earth("rapier")), false);
    sides[1]
        .runtime
        .apply_delta(&WorldDelta::Physics(earth("rapier")), true);
    for _ in 0..216 {
        now += FRAME_MS;
        step_pair(&mut sides, now);
        exchange(&mut sides, now);
    }
    assert_eq!(sides[1].statuses.last().unwrap().state, RuntimeStatusState::Unavailable);
    assert_eq!(sides[0].runtime.entity("ball").unwrap().owner, 0);
    assert!((sides[1].height("ball") - 0.1).abs() < 0.06);

    // Peer 1 grabs, moves, releases with throw data; peer 0 inherits throw.
    assert!(sides[1].runtime.grab("ball"));
    flush_claims(&mut sides, 1);
    sides[0].runtime.apply_delta(
        &WorldDelta::Event(WorldEvent {
            name: "grab".into(),
            id: Some("ball".into()),
            other: None,
            peer_id: Some(1),
            data: None,
        }),
        true,
    );
    for _ in 0..30 {
        now += FRAME_MS;
        sides[1]
            .runtime
            .move_held("ball", [0.0, 1.5, 0.0], [0.0, 0.0, 0.0, 1.0]);
        step_pair(&mut sides, now);
        exchange(&mut sides, now);
    }
    assert_eq!(sides[0].runtime.entity("ball").unwrap().owner, 1);

    sides[1].runtime.release("ball", [2.0, 0.0, 0.0], [0.0; 3]);
    let mut data = WorldScalars::new();
    data.insert("vx".into(), WorldScalar::Number(2.0));
    data.insert("vy".into(), WorldScalar::Number(0.0));
    data.insert("vz".into(), WorldScalar::Number(0.0));
    sides[0].runtime.apply_delta(
        &WorldDelta::Event(WorldEvent {
            name: "release".into(),
            id: Some("ball".into()),
            other: None,
            peer_id: Some(1),
            data: Some(data),
        }),
        true,
    );
    for _ in 0..30 {
        now += FRAME_MS;
        step_pair(&mut sides, now);
        exchange(&mut sides, now);
    }
    assert_eq!(sides[0].runtime.entity("ball").unwrap().owner, 0);
    assert!(sides[1].runtime.pose("ball").unwrap().pos[0] > 0.4);
}

#[test]
fn drive_glides_pushes_yields_and_refuses_invalid() {
    let mut now = 1000.0;
    let mut s = Side::new(0, earth("none"));
    let paddle = box_entity(
        "paddle",
        1,
        0,
        [0.0, 1.0, 0.0],
        [0.2, 0.2, 0.2],
        WorldBodyType::Kinematic,
        false,
    );
    s.runtime.apply_delta(&WorldDelta::Spawn(paddle.clone()), false);
    s.step(now);

    let mut xs = Vec::new();
    let mut t = 0.0;
    let mut due = 0.0;
    for _ in 0..72 {
        now += FRAME_MS;
        xs.push(s.runtime.pose("paddle").unwrap().pos[0]);
        t += FRAME_SEC;
        if t >= due {
            due += 1.0 / 30.0;
            assert!(s.runtime.drive("paddle", [t, 1.0, 0.0], [0.0, 0.0, 0.0, 1.0]));
        }
        s.step(now);
    }
    let max_step = xs[10..]
        .windows(2)
        .map(|w| w[1] - w[0])
        .fold(0.0_f64, f64::max);
    assert!(max_step < 0.022, "max_step={max_step}");
    for _ in 0..36 {
        now += FRAME_MS;
        s.step(now);
    }
    assert!((s.runtime.pose("paddle").unwrap().pos[0] - t).abs() < 0.08);
    let last_pkt = decode_world_state_packet(s.sent.last().unwrap()).unwrap();
    assert!(last_pkt.bodies[0].sleeping);
    assert_eq!(last_pkt.bodies[0].linvel, [0.0; 3]);
    let count = s.sent.len();
    for _ in 0..36 {
        now += FRAME_MS;
        s.step(now);
    }
    assert_eq!(s.sent.len(), count);

    // Yield to update and snap on jump > 1 m.
    let mut updated = paddle.clone();
    let patch = WorldPatch {
        pos: Some([0.0, 2.0, 0.0]),
        ..Default::default()
    };
    apply_world_patch(&mut updated, &patch);
    assert!(s.runtime.drive("paddle", [0.5, 1.0, 0.0], [0.0, 0.0, 0.0, 1.0]));
    s.runtime.apply_delta(
        &WorldDelta::Update {
            entity: updated,
            patch: Box::new(patch),
        },
        false,
    );
    for _ in 0..15 {
        now += FRAME_MS;
        s.step(now);
    }
    assert_eq!(s.runtime.pose("paddle").unwrap().pos, [0.0, 2.0, 0.0]);
    assert!(s.runtime.drive("paddle", [5.0, 1.0, 0.0], [0.0, 0.0, 0.0, 1.0]));
    now += FRAME_MS;
    s.step(now);
    assert_eq!(s.runtime.pose("paddle").unwrap().pos, [5.0, 1.0, 0.0]);

    // Two sides: pushes ball, refuses invalid, yields 250 ms after peer claim.
    let engines = Some(vec!["none".into(), "simple".into(), "rapier".into()]);
    let mut sides = [
        Side::with_engines(0, earth("simple"), None, engines.clone()),
        Side::with_engines(1, earth("simple"), None, engines),
    ];
    let mut now = 1000.0;
    let p_nid = sides[0].alloc_nid();
    let w_nid = sides[0].alloc_nid();
    let b_nid = sides[1].alloc_nid();
    spawn_pair(
        &mut sides,
        0,
        box_entity("paddle", p_nid, 0, [-1.0, 0.1, 0.0], [0.2, 0.2, 0.2], WorldBodyType::Kinematic, false),
    );
    spawn_pair(
        &mut sides,
        0,
        box_entity("wall", w_nid, 0, [5.0, 0.5, 0.0], [0.2, 0.2, 0.2], WorldBodyType::Fixed, false),
    );
    spawn_pair(&mut sides, 1, ball_entity("ball", b_nid, 1, [0.0, 0.1, 0.0]));
    step_pair(&mut sides, now);
    for bad in ["ball", "wall", "nobody"] {
        assert!(!sides[0].runtime.drive(bad, [1.0, 1.0, 1.0], [0.0, 0.0, 0.0, 1.0]));
    }
    assert!(!sides[0].runtime.drive("paddle", [f64::NAN, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0]));
    assert!(!sides[0].runtime.drive("paddle", [0.0, 0.0, 0.0], [0.0, 0.0, 0.0, 0.0]));

    for _ in 0..72 {
        now += FRAME_MS;
        step_pair(&mut sides, now);
        exchange(&mut sides, now);
    }
    let mut t = 0.0;
    let mut due = 0.0;
    for _ in 0..86 {
        now += FRAME_MS;
        step_pair(&mut sides, now);
        t += FRAME_SEC;
        if t >= due {
            due += 1.0 / 30.0;
            sides[0]
                .runtime
                .drive("paddle", [-1.0 + t, 0.1, 0.0], [0.0, 0.0, 0.0, 1.0]);
        }
        exchange(&mut sides, now);
    }
    assert!(sides[1].runtime.pose("ball").unwrap().pos[0] > 0.15);

    // 250 ms yield between claim and grab event.
    assert!(sides[1].runtime.grab("paddle"));
    flush_claims(&mut sides, 1);
    assert_eq!(sides[0].runtime.entity("paddle").unwrap().owner, 1);
    assert!(!sides[0]
        .runtime
        .drive("paddle", [1.0, 1.0, 0.0], [0.0, 0.0, 0.0, 1.0]));
    sides[0].runtime.apply_delta(
        &WorldDelta::Event(WorldEvent {
            name: "grab".into(),
            id: Some("paddle".into()),
            other: None,
            peer_id: Some(1),
            data: None,
        }),
        true,
    );
    for _ in 0..72 {
        now += FRAME_MS;
        step_pair(&mut sides, now);
        exchange(&mut sides, now);
    }
    assert!(!sides[0]
        .runtime
        .drive("paddle", [1.0, 1.0, 0.0], [0.0, 0.0, 0.0, 1.0]));
    sides[1].runtime.release("paddle", [0.0; 3], [0.0; 3]);
    sides[0].runtime.apply_delta(
        &WorldDelta::Event(WorldEvent {
            name: "release".into(),
            id: Some("paddle".into()),
            other: None,
            peer_id: Some(1),
            data: None,
        }),
        true,
    );
    for _ in 0..44 {
        now += FRAME_MS;
        step_pair(&mut sides, now);
        exchange(&mut sides, now);
    }
    assert!(sides[0]
        .runtime
        .drive("paddle", [1.0, 1.0, 0.0], [0.0, 0.0, 0.0, 1.0]));
    flush_claims(&mut sides, 0);
    assert_eq!(sides[1].runtime.entity("paddle").unwrap().owner, 0);
    // Keep unused import warning clean when testing PatchField::Remove too.
    let mut e = sides[0].runtime.entity("paddle").unwrap().clone();
    let rm = WorldPatch {
        body: PatchField::Remove,
        ..Default::default()
    };
    apply_world_patch(&mut e, &rm);
    assert!(e.body.is_none());
}

#[test]
fn drive_bodyless_when_passive_and_held_bodyless_streams() {
    let mut sides = [
        Side::with_engines(
            0,
            earth("simple"),
            Some(vec!["simple".into()]),
            Some(vec!["none".into(), "simple".into(), "rapier".into()]),
        ),
        Side::with_engines(1, earth("simple"), None, Some(vec!["simple".into()])),
    ];
    let mut now = 1000.0;
    let c_nid = sides[0].alloc_nid();
    let cloud = WorldEntity {
        id: "cloud".into(),
        nid: c_nid,
        creator: 0,
        owner: 0,
        pos: [0.0, 1.0, 0.0],
        rot: [0.0, 0.0, 0.0, 1.0],
        scale: None,
        shape: None,
        material: None,
        body: None,
        grabbable: Some(true),
        label: None,
        tags: None,
        model: None,
        sound: None,
    };
    spawn_pair(&mut sides, 0, cloud);
    step_pair(&mut sides, now);
    sides[0]
        .runtime
        .apply_delta(&WorldDelta::Physics(earth("rapier")), true);
    sides[1]
        .runtime
        .apply_delta(&WorldDelta::Physics(earth("rapier")), false);
    step_pair(&mut sides, now);
    assert_eq!(sides[0].statuses.last().unwrap().state, RuntimeStatusState::Unavailable);

    let mut t = 0.0;
    let mut due = 0.0;
    for _ in 0..36 {
        now += FRAME_MS;
        step_pair(&mut sides, now);
        t += FRAME_SEC;
        if t >= due {
            due += 1.0 / 30.0;
            assert!(sides[0]
                .runtime
                .drive("cloud", [0.0, 1.0 + t, 0.0], [0.0, 0.0, 0.0, 1.0]));
        }
        exchange(&mut sides, now);
    }
    assert!(sides[1].height("cloud") > 1.3);

    // Held body-less entity streams and stays put on release.
    let mut sides = [
        Side::new(0, earth("simple")),
        Side::new(1, earth("simple")),
    ];
    let mut now = 1000.0;
    let p_nid = sides[0].alloc_nid();
    let pawn = WorldEntity {
        id: "pawn".into(),
        nid: p_nid,
        creator: 0,
        owner: 0,
        pos: [0.0, 1.0, 0.0],
        rot: [0.0, 0.0, 0.0, 1.0],
        scale: None,
        shape: Some(WorldShape {
            kind: WorldShapeKind::Cone,
            size: vec![0.03, 0.08],
        }),
        material: None,
        body: None,
        grabbable: Some(true),
        label: None,
        tags: None,
        model: None,
        sound: None,
    };
    spawn_pair(&mut sides, 0, pawn);
    step_pair(&mut sides, now);
    assert!(sides[0].runtime.grab("pawn"));
    for _ in 0..22 {
        now += FRAME_MS;
        sides[0]
            .runtime
            .move_held("pawn", [0.4, 1.2, 0.0], [0.0, 0.0, 0.0, 1.0]);
        step_pair(&mut sides, now);
        exchange(&mut sides, now);
    }
    sides[0].runtime.release("pawn", [3.0, 0.0, 0.0], [0.0; 3]);
    for _ in 0..36 {
        now += FRAME_MS;
        step_pair(&mut sides, now);
        exchange(&mut sides, now);
    }
    let a = sides[0].runtime.pose("pawn").unwrap().pos;
    let b = sides[1].runtime.pose("pawn").unwrap().pos;
    assert!((a[0] - 0.4).abs() < 1e-3 && (a[1] - 1.2).abs() < 1e-3);
    assert!((b[0] - 0.4).abs() < 1e-3 && (b[1] - 1.2).abs() < 1e-3);
}
