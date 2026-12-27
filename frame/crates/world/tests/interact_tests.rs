use std::f64::consts::FRAC_1_SQRT_2;

use glam::{Quat, Vec3};
use vr_lobby_proto::world::{
    WorldBody, WorldBodyType, WorldEntity, WorldPhysics, WorldScalar, WorldShape, WorldShapeKind,
};
use vr_lobby_proto::world_store::WorldDelta;
use vr_lobby_world::{
    distance_to_shape, ray_to_shape, InteractHand, InteractSource, ThrowEstimator, WorldInteract,
    WorldRuntime,
};

const DT: f64 = 1.0 / 72.0;

fn earth() -> WorldPhysics {
    WorldPhysics {
        engine: "simple".to_string(),
        gravity: [0.0, -9.81, 0.0],
        time_scale: None,
        floor: None,
        params: None,
    }
}

fn entity(
    id: &str,
    nid: u16,
    pos: [f32; 3],
    shape: WorldShape,
    body: Option<WorldBody>,
    grabbable: bool,
) -> WorldEntity {
    WorldEntity {
        id: id.to_string(),
        nid,
        creator: 0,
        owner: 0,
        pos,
        rot: [0.0, 0.0, 0.0, 1.0],
        scale: None,
        shape: Some(shape),
        material: None,
        body,
        grabbable: grabbable.then_some(true),
        label: None,
        tags: None,
        model: None,
        sound: None,
    }
}

fn make_room() -> (WorldRuntime, WorldInteract, f64) {
    let mut rt = WorldRuntime::new(0, earth());
    let interact = WorldInteract::new();
    let mut now = 1000.0;
    now += DT * 1000.0;
    rt.step(DT, now);
    assert_eq!(rt.engine(), "simple");
    rt.apply_delta(
        &WorldDelta::Spawn(entity(
            "ball",
            1,
            [0.0, 0.1, -2.0],
            WorldShape {
                kind: WorldShapeKind::Sphere,
                size: vec![0.1],
            },
            Some(WorldBody {
                body_type: WorldBodyType::Dynamic,
                mass: None,
                restitution: None,
                friction: None,
                linear_damping: None,
                angular_damping: None,
                gravity_scale: None,
                sensor: None,
            }),
            true,
        )),
        false,
    );
    (rt, interact, now)
}

fn frame(
    rt: &mut WorldRuntime,
    interact: &mut WorldInteract,
    now: &mut f64,
    n: usize,
    mut each: impl FnMut(usize, &mut WorldInteract),
) {
    for i in 0..n {
        *now += DT * 1000.0;
        each(i, interact);
        interact.update(DT, *now, rt);
        rt.step(DT, *now);
    }
}

#[test]
fn shape_math_ray_and_distance() {
    let box_shape = WorldShape {
        kind: WorldShapeKind::Box,
        size: vec![2.0, 0.2, 0.2],
    };
    let quarter = [0.0, FRAC_1_SQRT_2, 0.0, FRAC_1_SQRT_2];
    let id_q = [0.0, 0.0, 0.0, 1.0];

    let d1 = ray_to_shape([0.0, 0.0, 5.0], [0.0, 0.0, -1.0], &box_shape, 1.0, [0.0; 3], id_q, 0.0);
    assert!((d1 - 4.9).abs() < 1e-6);
    let d2 = ray_to_shape([0.0, 0.0, 5.0], [0.0, 0.0, -1.0], &box_shape, 1.0, [0.0; 3], quarter, 0.0);
    assert!((d2 - 4.0).abs() < 1e-6);
    assert_eq!(
        ray_to_shape([0.5, 0.0, 5.0], [0.0, 0.0, -1.0], &box_shape, 1.0, [0.0; 3], quarter, 0.0),
        -1.0
    );

    let ball = WorldShape {
        kind: WorldShapeKind::Sphere,
        size: vec![0.01],
    };
    assert_eq!(
        ray_to_shape([0.02, 0.0, 1.0], [0.0, 0.0, -1.0], &ball, 1.0, [0.0; 3], id_q, 0.0),
        -1.0
    );
    assert!(
        ray_to_shape([0.02, 0.0, 1.0], [0.0, 0.0, -1.0], &ball, 1.0, [0.0; 3], id_q, 0.03) > 0.9
    );

    assert!((distance_to_shape([0.0, 0.0, 1.5], &box_shape, 1.0, [0.0; 3], quarter) - 0.5).abs() < 1e-6);
    assert!(distance_to_shape([0.0, 0.0, 0.0], &box_shape, 1.0, [0.0; 3], quarter) < 0.0);
    let sphere = WorldShape {
        kind: WorldShapeKind::Sphere,
        size: vec![0.1],
    };
    assert!((distance_to_shape([0.0, 1.0, 0.0], &sphere, 2.0, [0.0; 3], quarter) - 0.8).abs() < 1e-6);
}

#[test]
fn throw_estimator_regression_window_and_clamping() {
    let mut t = ThrowEstimator::new();
    for i in 0..=10 {
        let s = i as f64 * 0.01;
        t.push(
            1000.0 + i as f64 * 10.0,
            [2.0 * s, 1.0, -3.0 * s],
            [0.0, (s * 2.0).sin(), 0.0, (s * 2.0).cos()],
        );
    }
    let (lin, ang) = t.estimate(1100.0);
    assert!((lin[0] - 2.0).abs() < 1e-4);
    assert!(lin[1].abs() < 1e-4);
    assert!((lin[2] + 3.0).abs() < 1e-4);
    assert!((ang[1] - 4.0).abs() < 1e-4);

    // Noise smoothing + 100 ms window + zero when stopped.
    let mut t = ThrowEstimator::new();
    for i in 0..40 {
        let x = if i < 20 { 0.0 } else { (i - 20) as f64 * 0.02 };
        let noise = if i % 2 == 1 { 0.001 } else { 0.0 };
        t.push(1000.0 + i as f64 * 10.0, [x + noise, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0]);
    }
    let (lin, _) = t.estimate(1390.0);
    assert!(lin[0] > 1.9 && lin[0] < 2.1);
    let (lin, _) = t.estimate(1600.0);
    assert_eq!(lin, [0.0; 3]);

    // Glitches capped to 20 m/s and 40 rad/s.
    let mut t = ThrowEstimator::new();
    t.push(1000.0, [0.0; 3], [0.0, 0.0, 0.0, 1.0]);
    t.push(1010.0, [5.0, 0.0, 0.0], [0.0, 1.0, 0.0, 0.0]);
    let (lin, ang) = t.estimate(1010.0);
    assert!((lin[0] - 20.0).abs() < 1e-4);
    assert!((ang[1] - 40.0).abs() < 1e-4);
}

#[test]
fn interact_near_grab_throw_and_events() {
    let (mut rt, mut interact, mut now) = make_room();
    interact.set_local_hand(InteractHand::Right, Some(Vec3::new(0.0, 0.24, -2.0)), Some(Quat::IDENTITY));
    assert_eq!(
        interact.aim(InteractSource::Right, Vec3::new(0.0, 0.24, -2.0), Vec3::X, &rt),
        Some(0.0)
    );
    assert_eq!(interact.focus(InteractSource::Right, &rt).as_deref(), Some("ball"));
    assert!(interact.press(InteractSource::Right, &mut rt));
    let mut z = -2.0_f32;
    frame(&mut rt, &mut interact, &mut now, 20, |_, interact| {
        z -= 3.0 * DT as f32;
        interact.set_local_hand(
            InteractHand::Right,
            Some(Vec3::new(0.0, 1.44, z)),
            Some(Quat::IDENTITY),
        );
    });
    let bp = rt.pose("ball").unwrap().pos;
    assert!((bp[2] - z as f64).abs() < 0.02);
    assert!((bp[1] - 1.3).abs() < 0.02);
    interact.release(InteractSource::Right, &mut rt);
    let from = rt.pose("ball").unwrap().pos[2];
    frame(&mut rt, &mut interact, &mut now, 18, |_, _| {});
    let delta = from - rt.pose("ball").unwrap().pos[2];
    assert!(delta > 0.6 && delta < 0.85, "delta={delta}");

    let events = interact.drain_events();
    assert_eq!(
        events.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(),
        vec!["grab", "release"]
    );
    assert_eq!(events[1].id.as_deref(), Some("ball"));
    assert_eq!(events[1].peer_id, Some(0));
    let data = events[1].data.as_ref().unwrap();
    assert!(matches!(data.get("vz"), Some(WorldScalar::Number(v)) if *v < -2.0));
}

#[test]
fn interact_ray_pull_release_all_and_highlight() {
    let (mut rt, mut interact, mut now) = make_room();
    interact.set_local_hand(InteractHand::Left, Some(Vec3::new(0.0, 1.0, 0.0)), Some(Quat::IDENTITY));
    let down = Vec3::new(0.0, -0.9, -2.0).normalize();
    let d = interact.aim(InteractSource::Left, Vec3::new(0.0, 1.0, 0.0), down, &rt).unwrap();
    assert!((d - 2.09).abs() < 0.1);
    interact.update(DT, now, &mut rt);
    assert!(interact.highlighted().contains("ball"));

    assert!(interact.press(InteractSource::Left, &mut rt));
    frame(&mut rt, &mut interact, &mut now, 60, |_, _| {});
    let bp = rt.pose("ball").unwrap().pos;
    assert!((bp[1] - 1.03).abs() < 0.1);
    assert!(bp[2] > -0.25);
    assert!(interact.aim(InteractSource::Left, Vec3::new(0.0, 1.0, 0.0), down, &rt).is_none());

    interact.release_all(&mut rt);
    let (x, z) = (bp[0], bp[2]);
    frame(&mut rt, &mut interact, &mut now, 90, |_, _| {});
    let end = rt.pose("ball").unwrap().pos;
    assert!(end[1] < 0.2);
    assert!((end[0] - x).hypot(end[2] - z) < 0.01);
}

#[test]
fn interact_sensor_wall_flat_carry_recently_pointed_and_handoff() {
    let (mut rt, mut interact, mut now) = make_room();
    let panel = WorldShape {
        kind: WorldShapeKind::Box,
        size: vec![1.0, 1.0, 0.1],
    };
    rt.apply_delta(
        &WorldDelta::Spawn(entity(
            "zone",
            2,
            [0.0, 0.1, -1.5],
            panel.clone(),
            Some(WorldBody {
                body_type: WorldBodyType::Fixed,
                mass: None,
                restitution: None,
                friction: None,
                linear_damping: None,
                angular_damping: None,
                gravity_scale: None,
                sensor: Some(true),
            }),
            false,
        )),
        false,
    );
    let d = interact.aim(InteractSource::Flat, Vec3::new(0.0, 0.1, 0.0), Vec3::NEG_Z, &rt).unwrap();
    assert!((d - 1.9).abs() < 1e-4);

    rt.apply_delta(
        &WorldDelta::Spawn(entity(
            "wall",
            3,
            [0.0, 0.1, -1.0],
            panel,
            Some(WorldBody {
                body_type: WorldBodyType::Fixed,
                mass: None,
                restitution: None,
                friction: None,
                linear_damping: None,
                angular_damping: None,
                gravity_scale: None,
                sensor: None,
            }),
            false,
        )),
        false,
    );
    assert!(interact.aim(InteractSource::Flat, Vec3::new(0.0, 0.1, 0.0), Vec3::NEG_Z, &rt).is_none());
    assert!(!interact.press(InteractSource::Flat, &mut rt));

    // Remove wall, test flat carry and second-click release.
    rt.apply_delta(&WorldDelta::Remove { id: "wall".into() }, false);
    interact.aim(InteractSource::Flat, Vec3::new(0.0, 0.1, 0.0), Vec3::NEG_Z, &rt);
    assert!(interact.press(InteractSource::Flat, &mut rt));
    let side = Vec3::new(1.0, 0.5, -1.0).normalize();
    for _ in 0..40 {
        now += DT * 1000.0;
        let d = interact.aim(InteractSource::Flat, Vec3::new(0.0, 0.1, 0.0), side, &rt).unwrap();
        assert!((d - 2.0).abs() < 1e-3);
        interact.update(DT, now, &mut rt);
        rt.step(DT, now);
    }
    assert!((rt.pose("ball").unwrap().pos[0] - (2.0 * side.x) as f64).abs() < 0.02);
    assert!(interact.press(InteractSource::Flat, &mut rt));
    assert!(!interact.is_holding(InteractSource::Flat));

    // Recently pointed at.
    let (mut rt, mut interact, mut now) = make_room();
    let eye = Vec3::new(0.0, 0.1, 0.0);
    rt.apply_delta(
        &WorldDelta::Spawn(entity(
            "wall",
            2,
            [2.0, 0.1, 0.0],
            WorldShape {
                kind: WorldShapeKind::Box,
                size: vec![0.1, 1.0, 1.0],
            },
            None,
            false,
        )),
        false,
    );
    let start = now;
    interact.aim(InteractSource::Flat, eye, Vec3::X, &rt);
    frame(&mut rt, &mut interact, &mut now, 20, |_, _| {});
    interact.aim(InteractSource::Flat, eye, Vec3::NEG_Z, &rt);
    frame(&mut rt, &mut interact, &mut now, 3, |_, _| {});
    interact.aim(InteractSource::Flat, eye, Vec3::Y, &rt);
    interact.clear_aim(InteractSource::Flat);
    frame(&mut rt, &mut interact, &mut now, 5, |_, _| {});
    assert!(interact.focus(InteractSource::Flat, &rt).is_none());
    assert_eq!(interact.recently_pointed_at(start, &rt).as_deref(), Some("wall"));
    assert!(interact.recently_pointed_at(start + 60_000.0, &rt).is_none());
    rt.apply_delta(&WorldDelta::Remove { id: "wall".into() }, false);
    assert!(interact.recently_pointed_at(start, &rt).is_none());

    // Hand-to-hand transfer and peer snatch.
    let (mut rt, mut interact, mut now) = make_room();
    interact.set_local_hand(InteractHand::Left, Some(Vec3::new(0.0, 0.2, -2.0)), Some(Quat::IDENTITY));
    interact.set_local_hand(InteractHand::Right, Some(Vec3::new(0.12, 0.1, -2.0)), Some(Quat::IDENTITY));
    assert!(interact.press(InteractSource::Left, &mut rt));
    frame(&mut rt, &mut interact, &mut now, 2, |_, _| {});
    assert!(interact.press(InteractSource::Right, &mut rt));
    assert!(!interact.is_holding(InteractSource::Left));
    assert!(interact.is_holding(InteractSource::Right));
    rt.apply_delta(
        &WorldDelta::Owner {
            id: "ball".into(),
            owner: 1,
        },
        true,
    );
    assert!(!rt.is_held("ball"));
    frame(&mut rt, &mut interact, &mut now, 1, |_, _| {});
    assert!(!interact.is_holding(InteractSource::Right));
}
