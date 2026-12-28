use std::f64::consts::FRAC_1_SQRT_2;

use vr_lobby_proto::world::{
    WorldBody, WorldBodyType, WorldPhysics, WorldScalar, WorldScalars, WorldShape, WorldShapeKind,
};
use vr_lobby_world::{
    available_engines, create_physics_backend, BodyPose, PhysicsBackend, PhysicsContact,
    PhysicsContactKind,
};

const DT: f64 = 1.0 / 72.0;

fn earth(engine: &str) -> WorldPhysics {
    WorldPhysics {
        engine: engine.to_string(),
        gravity: [0.0, -9.81, 0.0],
        time_scale: None,
        floor: None,
        params: None,
    }
}

fn dynamic_body() -> WorldBody {
    WorldBody {
        body_type: WorldBodyType::Dynamic,
        mass: None,
        restitution: None,
        friction: None,
        linear_damping: None,
        angular_damping: None,
        gravity_scale: None,
        sensor: None,
    }
}

fn fixed_body(sensor: bool) -> WorldBody {
    WorldBody {
        body_type: WorldBodyType::Fixed,
        sensor: sensor.then_some(true),
        ..dynamic_body()
    }
}

fn kinematic_body() -> WorldBody {
    WorldBody {
        body_type: WorldBodyType::Kinematic,
        ..dynamic_body()
    }
}

fn shape(kind: WorldShapeKind, size: &[f32]) -> WorldShape {
    WorldShape {
        kind,
        size: size.to_vec(),
    }
}

fn pose_at(pos: [f64; 3], linvel: [f64; 3], rot: [f64; 4]) -> BodyPose {
    BodyPose {
        pos,
        rot,
        linvel,
        angvel: [0.0; 3],
        sleeping: false,
    }
}

fn read(backend: &dyn PhysicsBackend, id: &str) -> BodyPose {
    let mut out = BodyPose::default();
    assert!(backend.read_body(id, &mut out), "missing body {id}");
    out
}

fn run(
    backend: &mut dyn PhysicsBackend,
    seconds: f64,
    mut each: impl FnMut(&mut dyn PhysicsBackend),
) -> Vec<PhysicsContact> {
    let mut contacts = Vec::new();
    let mut t = 0.0;
    while t < seconds {
        backend.step(DT);
        contacts.extend(backend.drain_contacts());
        each(backend);
        t += DT;
    }
    contacts
}

fn axis_angle(axis: usize, angle: f64) -> [f64; 4] {
    let mut q = [0.0, 0.0, 0.0, (angle / 2.0).cos()];
    q[axis] = (angle / 2.0).sin();
    q
}

#[test]
fn registry_lists_builtin_engines_and_rejects_unknown() {
    let engines = available_engines();
    assert!(engines.contains(&"none".to_string()));
    assert!(engines.contains(&"simple".to_string()));
    assert!(engines.contains(&"rapier".to_string()));
    let err = create_physics_backend(&earth("nope"))
        .err()
        .expect("unknown engine must fail");
    assert!(err.to_string().contains("nope"));
}

#[test]
fn none_backend_holds_poses_and_remembers_velocities() {
    let mut b = create_physics_backend(&earth("none")).unwrap();
    b.add_body(
        "a",
        &dynamic_body(),
        &shape(WorldShapeKind::Sphere, &[0.1]),
        1.0,
        &pose_at([0.0, 2.0, 0.0], [1.0, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0]),
    );
    run(b.as_mut(), 1.0, |_| {});
    let p = read(b.as_ref(), "a");
    assert_eq!(p.pos, [0.0, 2.0, 0.0]);
    assert_eq!(p.linvel, [1.0, 0.0, 0.0]);
    assert!(p.sleeping);
    assert!(!b.read_body("missing", &mut BodyPose::default()));
}

fn check_bouncing_ball(engine: &str) {
    let mut b = create_physics_backend(&earth(engine)).unwrap();
    let ball = WorldBody {
        restitution: Some(0.7),
        ..dynamic_body()
    };
    b.add_body(
        "ball",
        &ball,
        &shape(WorldShapeKind::Sphere, &[0.1]),
        1.0,
        &pose_at([0.0, 1.0, 0.0], [0.0; 3], [0.0, 0.0, 0.0, 1.0]),
    );
    let mut peaks = Vec::new();
    let mut y = 1.0;
    let mut rising = false;
    let mut lowest = 1.0_f64;
    run(b.as_mut(), 8.0, |b| {
        let next = read(b, "ball").pos[1];
        if rising && next < y && y > 0.12 {
            peaks.push(y);
        }
        rising = next > y;
        y = next;
        lowest = lowest.min(y);
    });
    assert!(peaks.len() > 2, "{engine}: expected >2 peaks, got {:?}", peaks);
    assert!(peaks[0] > 0.45 && peaks[0] < 0.6, "{engine}: peak0={}", peaks[0]);
    for i in 1..peaks.len() {
        assert!(peaks[i] < peaks[i - 1], "{engine}: peaks={:?}", peaks);
    }
    assert!(lowest > 0.09, "{engine}: lowest={lowest}");
    let end = read(b.as_ref(), "ball");
    assert!((end.pos[1] - 0.1).abs() < 0.01, "{engine}: end y={}", end.pos[1]);
    assert!(end.sleeping, "{engine}: ball should sleep");
}

fn check_zero_gravity_velocity(engine: &str) {
    let mut cfg = earth(engine);
    cfg.gravity = [0.0, 0.0, 0.0];
    let mut b = create_physics_backend(&cfg).unwrap();
    let free = WorldBody {
        linear_damping: Some(0.0),
        ..dynamic_body()
    };
    b.add_body(
        "a",
        &free,
        &shape(WorldShapeKind::Sphere, &[0.1]),
        1.0,
        &pose_at([0.0, 2.0, 0.0], [0.5, 0.0, -0.25], [0.0, 0.0, 0.0, 1.0]),
    );
    run(b.as_mut(), 4.0, |_| {});
    let a = read(b.as_ref(), "a");
    assert!((a.linvel[0] - 0.5).abs() < 0.002);
    assert!((a.linvel[2] + 0.25).abs() < 0.002);
    assert!((a.pos[0] - 2.0).abs() < 0.1);
    assert!((a.pos[1] - 2.0).abs() < 0.002);
}

fn check_time_scale_gravity_scale_and_floor(engine: &str) {
    let mut cfg = earth(engine);
    cfg.time_scale = Some(0.0);
    let mut b = create_physics_backend(&cfg).unwrap();
    b.add_body(
        "a",
        &dynamic_body(),
        &shape(WorldShapeKind::Sphere, &[0.1]),
        1.0,
        &pose_at([0.0, 1.0, 0.0], [0.0; 3], [0.0, 0.0, 0.0, 1.0]),
    );
    let light = WorldBody {
        gravity_scale: Some(0.0),
        ..dynamic_body()
    };
    b.add_body(
        "light",
        &light,
        &shape(WorldShapeKind::Sphere, &[0.1]),
        1.0,
        &pose_at([1.0, 1.0, 0.0], [0.0; 3], [0.0, 0.0, 0.0, 1.0]),
    );
    run(b.as_mut(), 0.5, |_| {});
    assert!((read(b.as_ref(), "a").pos[1] - 1.0).abs() < 1e-4);
    let mut cfg2 = earth(engine);
    cfg2.floor = Some(false);
    b.configure(&cfg2);
    run(b.as_mut(), 1.0, |_| {});
    assert!(read(b.as_ref(), "a").pos[1] < -2.0);
    assert!((read(b.as_ref(), "light").pos[1] - 1.0).abs() < 1e-4);
}

fn check_sensor_enter_leave(engine: &str) {
    let mut cfg = earth(engine);
    cfg.gravity = [0.0, 0.0, 0.0];
    let mut b = create_physics_backend(&cfg).unwrap();
    b.add_body(
        "goal",
        &fixed_body(true),
        &shape(WorldShapeKind::Box, &[0.4, 0.4, 0.4]),
        1.0,
        &pose_at([0.0, 1.0, 0.0], [0.0; 3], [0.0, 0.0, 0.0, 1.0]),
    );
    let ball = WorldBody {
        linear_damping: Some(0.0),
        ..dynamic_body()
    };
    b.add_body(
        "ball",
        &ball,
        &shape(WorldShapeKind::Sphere, &[0.05]),
        1.0,
        &pose_at([-1.0, 1.0, 0.0], [2.0, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0]),
    );
    let contacts = run(b.as_mut(), 1.2, |_| {});
    let kinds: Vec<_> = contacts.iter().map(|c| c.kind).collect();
    assert_eq!(kinds, vec![PhysicsContactKind::Enter, PhysicsContactKind::Leave]);
    let mut names = [contacts[0].a.as_str(), contacts[0].b.as_str()];
    names.sort();
    assert_eq!(names, ["ball", "goal"]);
    assert!((read(b.as_ref(), "ball").linvel[0] - 2.0).abs() < 0.002);
}

fn check_kinematic_enters_sensor(engine: &str) {
    let mut b = create_physics_backend(&earth(engine)).unwrap();
    b.add_body(
        "goal",
        &fixed_body(true),
        &shape(WorldShapeKind::Box, &[0.4, 0.4, 0.4]),
        1.0,
        &pose_at([0.0, 1.0, 0.0], [0.0; 3], [0.0, 0.0, 0.0, 1.0]),
    );
    b.add_body(
        "held",
        &kinematic_body(),
        &shape(WorldShapeKind::Sphere, &[0.05]),
        1.0,
        &pose_at([-0.5, 1.0, 0.0], [0.0; 3], [0.0, 0.0, 0.0, 1.0]),
    );
    let mut x = -0.5;
    let contacts = run(b.as_mut(), 1.0, |b| {
        x += 0.02;
        b.set_pose("held", [x, 1.0, 0.0], [0.0, 0.0, 0.0, 1.0]);
    });
    let kinds: Vec<_> = contacts.iter().map(|c| c.kind).collect();
    assert_eq!(kinds, vec![PhysicsContactKind::Enter, PhysicsContactKind::Leave]);
}

fn check_replace_does_not_rereport(engine: &str) {
    let mut b = create_physics_backend(&earth(engine)).unwrap();
    b.add_body(
        "zone",
        &fixed_body(true),
        &shape(WorldShapeKind::Box, &[1.0, 1.0, 1.0]),
        1.0,
        &pose_at([0.0, 0.5, 0.0], [0.0; 3], [0.0, 0.0, 0.0, 1.0]),
    );
    b.add_body(
        "a",
        &dynamic_body(),
        &shape(WorldShapeKind::Box, &[0.2, 0.2, 0.2]),
        1.0,
        &pose_at([0.0, 0.1, 0.0], [0.0; 3], [0.0, 0.0, 0.0, 1.0]),
    );
    let first = run(b.as_mut(), 0.5, |_| {});
    assert_eq!(
        first.iter().map(|c| c.kind).collect::<Vec<_>>(),
        vec![PhysicsContactKind::Enter]
    );
    let cur = read(b.as_ref(), "a");
    b.add_body(
        "a",
        &kinematic_body(),
        &shape(WorldShapeKind::Box, &[0.2, 0.2, 0.2]),
        1.0,
        &cur,
    );
    assert!(run(b.as_mut(), 0.3, |_| {}).is_empty());
    let cur = read(b.as_ref(), "a");
    b.add_body(
        "a",
        &dynamic_body(),
        &shape(WorldShapeKind::Box, &[0.2, 0.2, 0.2]),
        1.0,
        &cur,
    );
    assert!(run(b.as_mut(), 0.3, |_| {}).is_empty());
}

fn check_resting_contact_once(engine: &str) {
    let mut b = create_physics_backend(&earth(engine)).unwrap();
    b.add_body(
        "table",
        &fixed_body(false),
        &shape(WorldShapeKind::Box, &[1.0, 0.1, 1.0]),
        1.0,
        &pose_at([0.0, 0.5, 0.0], [0.0; 3], [0.0, 0.0, 0.0, 1.0]),
    );
    let cube = WorldBody {
        restitution: Some(0.0),
        ..dynamic_body()
    };
    b.add_body(
        "cube",
        &cube,
        &shape(WorldShapeKind::Box, &[0.2, 0.2, 0.2]),
        1.0,
        &pose_at([0.0, 0.7, 0.0], [0.0; 3], [0.0, 0.0, 0.0, 1.0]),
    );
    let contacts = run(b.as_mut(), 3.0, |_| {});
    assert_eq!(contacts.len(), 1, "{engine}: contacts={:?}", contacts);
    assert_eq!(contacts[0].kind, PhysicsContactKind::Contact);
    let end = read(b.as_ref(), "cube");
    assert!((end.pos[1] - 0.65).abs() < 0.01);
    assert!(end.sleeping);
}

fn check_stack_stands_and_falls(engine: &str) {
    let mut b = create_physics_backend(&earth(engine)).unwrap();
    b.add_body(
        "base",
        &fixed_body(false),
        &shape(WorldShapeKind::Box, &[0.4, 0.4, 0.4]),
        1.0,
        &pose_at([0.0, 0.2, 0.0], [0.0; 3], [0.0, 0.0, 0.0, 1.0]),
    );
    for i in 0..4 {
        b.add_body(
            &format!("c{i}"),
            &dynamic_body(),
            &shape(WorldShapeKind::Box, &[0.2, 0.2, 0.2]),
            1.0,
            &pose_at(
                [0.005 * i as f64, 0.51 + 0.205 * i as f64, 0.0],
                [0.0; 3],
                [0.0, 0.0, 0.0, 1.0],
            ),
        );
    }
    run(b.as_mut(), 4.0, |_| {});
    for i in 0..4 {
        let y = read(b.as_ref(), &format!("c{i}")).pos[1];
        assert!(
            (y - (0.5 + 0.2 * i as f64)).abs() < 0.08,
            "{engine}: c{i} y={y}"
        );
    }
    assert!(read(b.as_ref(), "c3").sleeping, "{engine}: c3 should sleep");
    b.remove_body("base");
    run(b.as_mut(), 2.0, |_| {});
    assert!(read(b.as_ref(), "c0").pos[1] < 0.2);
}

fn check_sliding_ball_rolls(engine: &str) {
    let mut b = create_physics_backend(&earth(engine)).unwrap();
    b.add_body(
        "ball",
        &dynamic_body(),
        &shape(WorldShapeKind::Sphere, &[0.1]),
        1.0,
        &pose_at([0.0, 0.1, 0.0], [2.0, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0]),
    );
    run(b.as_mut(), 0.6, |_| {});
    let ball = read(b.as_ref(), "ball");
    assert!(ball.linvel[0] > 0.8);
    assert!((ball.angvel[2] + ball.linvel[0] / 0.1).abs() < 0.8);
}

fn check_swung_kinematic_knocks_ball(engine: &str) {
    let mut b = create_physics_backend(&earth(engine)).unwrap();
    b.add_body(
        "bat",
        &kinematic_body(),
        &shape(WorldShapeKind::Box, &[0.1, 0.4, 0.4]),
        1.0,
        &pose_at([-0.6, 0.3, 0.0], [0.0; 3], [0.0, 0.0, 0.0, 1.0]),
    );
    b.add_body(
        "ball",
        &dynamic_body(),
        &shape(WorldShapeKind::Sphere, &[0.1]),
        1.0,
        &pose_at([0.0, 0.1, 0.0], [0.0; 3], [0.0, 0.0, 0.0, 1.0]),
    );
    run(b.as_mut(), 1.0, |_| {});
    let mut x = -0.6;
    let contacts = run(b.as_mut(), 0.4, |b| {
        if x < 0.0 {
            x += 3.0 * DT;
            b.set_pose("bat", [x, 0.3, 0.0], [0.0, 0.0, 0.0, 1.0]);
        }
    });
    assert!(contacts.iter().any(|c| c.kind == PhysicsContactKind::Contact));
    let vx = read(b.as_ref(), "ball").linvel[0];
    assert!(vx > 1.8 && vx < 8.0, "{engine}: vx={vx}");
}

fn check_fast_ball_ccd(engine: &str) {
    let mut cfg = earth(engine);
    cfg.gravity = [0.0, 0.0, 0.0];
    let mut b = create_physics_backend(&cfg).unwrap();
    let ball = WorldBody {
        restitution: Some(0.2),
        ..dynamic_body()
    };
    b.add_body(
        "wall",
        &fixed_body(false),
        &shape(WorldShapeKind::Box, &[0.02, 4.0, 4.0]),
        1.0,
        &pose_at([0.0, 2.0, 0.0], [0.0; 3], [0.0, 0.0, 0.0, 1.0]),
    );
    b.add_body(
        "shot",
        &ball,
        &shape(WorldShapeKind::Sphere, &[0.04]),
        1.0,
        &pose_at([-1.013, 2.0, 0.0], [30.0, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0]),
    );
    b.add_body(
        "drop",
        &ball,
        &shape(WorldShapeKind::Sphere, &[0.04]),
        1.0,
        &pose_at([-3.0, 3.0, 0.0], [0.0, -40.0, 0.0], [0.0, 0.0, 0.0, 1.0]),
    );
    run(b.as_mut(), 0.5, |_| {});
    assert!(read(b.as_ref(), "shot").pos[0] < 0.0);
    assert!(read(b.as_ref(), "drop").pos[1] > 0.0);
}

fn check_30_mixed_bodies(engine: &str) {
    let mut b = create_physics_backend(&earth(engine)).unwrap();
    let kinds: &[(WorldShapeKind, &[f32])] = &[
        (WorldShapeKind::Box, &[0.3, 0.2, 0.25]),
        (WorldShapeKind::Sphere, &[0.12]),
        (WorldShapeKind::Cylinder, &[0.1, 0.3]),
        (WorldShapeKind::Capsule, &[0.08, 0.35]),
        (WorldShapeKind::Cone, &[0.12, 0.25]),
        (WorldShapeKind::Torus, &[0.15, 0.05]),
    ];
    let mut ids = Vec::new();
    let mut seed: u64 = 7;
    let mut rnd = || -> f64 {
        seed = (seed * 16807) % 2_147_483_647;
        (seed as f64 / 2_147_483_647.0) * 2.0 - 1.0
    };
    for i in 0..30 {
        let (kind, size) = kinds[i % kinds.len()];
        let id = format!("b{i}");
        let pos = [rnd() * 0.5, 0.6 + i as f64 * 0.12, rnd() * 0.5];
        let vel = [rnd(), 0.0, rnd()];
        let rot = axis_angle(i % 3, rnd() * 3.0);
        let body = WorldBody {
            mass: Some((1 + (i % 4)) as f32),
            restitution: Some(0.4),
            ..dynamic_body()
        };
        b.add_body(&id, &body, &shape(kind, size), 1.0, &pose_at(pos, vel, rot));
        ids.push(id);
    }
    let energy = |b: &dyn PhysicsBackend| -> f64 {
        let mut sum = 0.0;
        for (i, id) in ids.iter().enumerate() {
            let p = read(b, id);
            assert!(p.pos.iter().all(|v| v.is_finite()) && p.rot.iter().all(|v| v.is_finite()));
            let ke = 0.5 * (p.linvel[0].powi(2) + p.linvel[1].powi(2) + p.linvel[2].powi(2));
            sum += (1 + (i % 4)) as f64 * (9.81 * p.pos[1] + ke);
        }
        sum
    };
    let start = energy(b.as_ref());
    let mut most = 0.0_f64;
    run(b.as_mut(), 10.0, |b| {
        most = most.max(energy(b));
    });
    assert!(most < start * 1.05, "{engine}: most={most} start={start}");
    let mut asleep = 0;
    for id in &ids {
        let p = read(b.as_ref(), id);
        assert!(p.pos[1] > 0.02 && p.pos[1] < 1.5, "{engine}: {id} y={}", p.pos[1]);
        if p.sleeping {
            asleep += 1;
        }
    }
    let min_asleep = if engine == "simple" { 20 } else { 5 };
    assert!(asleep > min_asleep, "{engine}: asleep={asleep}");
}

#[test]
fn shared_suite_simple() {
    check_bouncing_ball("simple");
    check_zero_gravity_velocity("simple");
    check_time_scale_gravity_scale_and_floor("simple");
    check_sensor_enter_leave("simple");
    check_kinematic_enters_sensor("simple");
    check_replace_does_not_rereport("simple");
    check_resting_contact_once("simple");
    check_stack_stands_and_falls("simple");
    check_sliding_ball_rolls("simple");
    check_swung_kinematic_knocks_ball("simple");
    check_fast_ball_ccd("simple");
    check_30_mixed_bodies("simple");
}

#[test]
fn shared_suite_rapier() {
    check_bouncing_ball("rapier");
    check_zero_gravity_velocity("rapier");
    check_time_scale_gravity_scale_and_floor("rapier");
    check_sensor_enter_leave("rapier");
    check_kinematic_enters_sensor("rapier");
    check_replace_does_not_rereport("rapier");
    check_resting_contact_once("rapier");
    check_stack_stands_and_falls("rapier");
    check_sliding_ball_rolls("rapier");
    check_swung_kinematic_knocks_ball("rapier");
    check_fast_ball_ccd("rapier");
    check_30_mixed_bodies("rapier");
}

#[test]
fn rapier_torus_lets_small_ball_through_and_stops_big_ball() {
    let mut b = create_physics_backend(&earth("rapier")).unwrap();
    b.add_body(
        "ring",
        &fixed_body(false),
        &shape(WorldShapeKind::Torus, &[0.3, 0.05]),
        1.0,
        &pose_at([0.0, 1.0, 0.0], [0.0; 3], [0.0, 0.0, 0.0, 1.0]),
    );
    b.add_body(
        "small",
        &dynamic_body(),
        &shape(WorldShapeKind::Sphere, &[0.1]),
        1.0,
        &pose_at([0.0, 1.5, 0.0], [0.0; 3], [0.0, 0.0, 0.0, 1.0]),
    );
    run(b.as_mut(), 1.5, |_| {});
    b.add_body(
        "big",
        &dynamic_body(),
        &shape(WorldShapeKind::Sphere, &[0.4]),
        1.0,
        &pose_at([0.0, 1.6, 0.0], [0.0; 3], [0.0, 0.0, 0.0, 1.0]),
    );
    run(b.as_mut(), 1.5, |_| {});
    assert!(read(b.as_ref(), "small").pos[1] < 0.3);
    assert!(read(b.as_ref(), "big").pos[1] > 1.0);
}

#[test]
fn rapier_apply_impulse_respects_mass() {
    let mut b = create_physics_backend(&earth("rapier")).unwrap();
    let heavy = WorldBody {
        mass: Some(2.0),
        ..dynamic_body()
    };
    b.add_body(
        "a",
        &heavy,
        &shape(WorldShapeKind::Sphere, &[0.1]),
        1.0,
        &pose_at([0.0, 0.1, 0.0], [0.0; 3], [0.0, 0.0, 0.0, 1.0]),
    );
    b.apply_impulse("a", [0.0, 4.0, 0.0]);
    let p = read(b.as_ref(), "a");
    assert!(!p.sleeping);
    assert!((p.linvel[1] - 2.0).abs() < 1e-4, "linvel={:?}", p.linvel);
}

#[test]
fn simple_specific_bounce_rolling_tilt_and_wake() {
    // Perfectly bouncy ball never climbs above drop height.
    let mut b = create_physics_backend(&earth("simple")).unwrap();
    let bouncy = WorldBody {
        restitution: Some(1.0),
        linear_damping: Some(0.0),
        ..dynamic_body()
    };
    b.add_body(
        "ball",
        &bouncy,
        &shape(WorldShapeKind::Sphere, &[0.1]),
        1.0,
        &pose_at([0.0, 1.0, 0.0], [0.0; 3], [0.0, 0.0, 0.0, 1.0]),
    );
    let mut highest = 0.0_f64;
    run(b.as_mut(), 20.0, |b| {
        highest = highest.max(read(b, "ball").pos[1]);
    });
    assert!(highest <= 1.0001 && highest > 0.9, "highest={highest}");

    // Rolling ball comes to rest by itself.
    let mut b = create_physics_backend(&earth("simple")).unwrap();
    b.add_body(
        "ball",
        &dynamic_body(),
        &shape(WorldShapeKind::Sphere, &[0.1]),
        1.0,
        &pose_at([0.0, 0.1, 0.0], [1.0, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0]),
    );
    run(b.as_mut(), 12.0, |_| {});
    let end = read(b.as_ref(), "ball");
    assert!(end.sleeping);
    assert!(end.pos[0] < 5.0);

    // Tilted cube lands flat on a face.
    let mut b = create_physics_backend(&earth("simple")).unwrap();
    b.add_body(
        "cube",
        &dynamic_body(),
        &shape(WorldShapeKind::Box, &[0.2, 0.2, 0.2]),
        1.0,
        &pose_at([0.0, 1.0, 0.0], [0.0; 3], axis_angle(2, 0.5)),
    );
    run(b.as_mut(), 5.0, |_| {});
    let cube = read(b.as_ref(), "cube");
    assert!((cube.pos[1] - 0.1).abs() < 0.01);
    assert!(cube.sleeping);

    // Impulses wake a sleeping body.
    let mut b = create_physics_backend(&earth("simple")).unwrap();
    let heavy = WorldBody {
        mass: Some(2.0),
        ..dynamic_body()
    };
    b.add_body(
        "a",
        &heavy,
        &shape(WorldShapeKind::Sphere, &[0.1]),
        1.0,
        &pose_at([0.0, 0.1, 0.0], [0.0; 3], [0.0, 0.0, 0.0, 1.0]),
    );
    run(b.as_mut(), 2.0, |_| {});
    assert!(read(b.as_ref(), "a").sleeping);
    b.apply_impulse("a", [0.0, 4.0, 0.0]);
    let woken = read(b.as_ref(), "a");
    assert!(!woken.sleeping);
    assert_eq!(woken.linvel, [0.0, 2.0, 0.0]);
    run(b.as_mut(), 0.1, |_| {});
    assert!(read(b.as_ref(), "a").pos[1] > 0.2);

    // Params clamping ignores wrong types and clamps out-of-range values.
    let mut params = WorldScalars::new();
    params.insert("iterations".into(), WorldScalar::Number(999.0));
    params.insert("rolling_resistance".into(), WorldScalar::Bool(true));
    let cfg = WorldPhysics {
        params: Some(params),
        ..earth("simple")
    };
    let mut b = create_physics_backend(&cfg).unwrap();
    b.add_body(
        "ball",
        &dynamic_body(),
        &shape(WorldShapeKind::Sphere, &[0.1]),
        1.0,
        &pose_at([0.0, 0.1, 0.0], [0.0, 0.0, 0.0], [0.0, 0.0, FRAC_1_SQRT_2, FRAC_1_SQRT_2]),
    );
    run(b.as_mut(), 0.1, |_| {});
    assert!((read(b.as_ref(), "ball").pos[1] - 0.1).abs() < 0.01);
}
