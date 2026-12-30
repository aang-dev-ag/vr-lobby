//! The panel's orientation: yaw, then pitch, then roll about its own axes.

use crate::config::Config;

/// R = Ry(yaw) · Rx(−pitch) · Rz(roll). Positive yaw turns the face to +x, positive pitch turns it up, positive roll
/// is counter-clockwise seen from the front. With no rotation the face points to the parent's +z.
pub fn panel_rotation(yaw_deg: f64, pitch_deg: f64, roll_deg: f64) -> [[f64; 3]; 3] {
    let (sy, cy) = yaw_deg.to_radians().sin_cos();
    let (sp, cp) = pitch_deg.to_radians().sin_cos();
    let (sr, cr) = roll_deg.to_radians().sin_cos();
    [
        [cy * cr - sy * sp * sr, -cy * sr - sy * sp * cr, sy * cp],
        [cp * sr, cp * cr, sp],
        [-sy * cr - cy * sp * sr, sy * sr - cy * sp * cr, cy * cp],
    ]
}

/// The yaw and pitch that turn the face of the head panel, at its position, to the head.
fn head_facing_angles(config: &Config) -> (f64, f64) {
    let yaw = (-config.pos_x).atan2(-config.pos_z).to_degrees();
    let pitch = (-config.pos_y).atan2(config.pos_x.hypot(config.pos_z)).to_degrees();
    (yaw, pitch)
}

/// Rounded to 0.1°, and never `-0`.
fn tenth(degrees: f64) -> f64 {
    (degrees * 10.0).round() / 10.0 + 0.0
}

/// Turns the head panel to face the head from where it is; the roll stays.
pub fn face_head(config: &mut Config) {
    let (yaw, pitch) = head_facing_angles(config);
    config.yaw_deg = tenth(yaw);
    config.pitch_deg = tenth(pitch);
}

pub fn is_facing_head(config: &Config) -> bool {
    let (yaw, pitch) = head_facing_angles(config);
    (config.yaw_deg - yaw).abs() < 0.25 && (config.pitch_deg - pitch).abs() < 0.25
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn facing_the_head_points_the_face_at_it() {
        let mut config = Config { roll_deg: 20.0, ..Config::default() };
        face_head(&mut config);
        assert!(is_facing_head(&config));
        let r = panel_rotation(config.yaw_deg, config.pitch_deg, config.roll_deg);
        let length = (config.pos_x.powi(2) + config.pos_y.powi(2) + config.pos_z.powi(2)).sqrt();
        for (row, position) in [config.pos_x, config.pos_y, config.pos_z].into_iter().enumerate() {
            assert!((r[row][2] + position / length).abs() < 0.01);
        }
    }
}
