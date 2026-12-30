//! The power monitors' rails.

use super::Sensors;
use crate::math::{self, Rail};
use comm_core::metric::id;
use comm_core::reason::Reason;
use comm_core::store::MetricStore;

const RAILS: [(&str, u16); 10] = [
    ("apc0", id::POWER_APC0_W),
    ("apc1", id::POWER_APC1_W),
    ("apc2", id::POWER_APC2_W),
    ("gfx", id::POWER_GFX_W),
    ("nsp1", id::POWER_NSP1_W),
    ("nsp2", id::POWER_NSP2_W),
    ("s1c", id::POWER_S1C_W),
    ("s3c", id::POWER_S3C_W),
    ("s6c", id::POWER_S6C_W),
    ("bob", id::POWER_BOB_W),
];

impl Sensors {
    pub(super) fn power(&mut self, store: &mut MetricStore, now: f64) {
        let rails: Vec<Rail> = self
            .rails
            .iter()
            // µW and mV.
            .map(|r| Rail { label: r.label.clone(), watts: r.watts.scaled(1e6), volts: r.volts.scaled(1e3) })
            .collect();
        let tree = math::power_tree(&rails);
        let have_vph = rails.iter().any(|r| r.label == "vph");
        let no_vph = if have_vph { Reason::ReadFailed } else { Reason::SensorMissing };
        let have_rails = rails.len() > usize::from(have_vph);
        let no_rails = if have_rails { Reason::ReadFailed } else { Reason::SensorMissing };
        store.set_f32_or(id::POWER_VPH_W, tree.vph_w, now, no_vph);
        store.set_f32_or(id::POWER_VPH_V, tree.vph_v, now, no_vph);
        store.set_f32_or(id::POWER_RAILS_W, tree.rails_w, now, no_rails);
        store.set_f32_or(id::POWER_UNMEASURED_W, tree.unmeasured_w, now, no_vph);
        for (label, watts_id) in RAILS {
            let volts_id = watts_id + id::POWER_RAIL_VOLTS_OFFSET;
            let Some(rail) = rails.iter().find(|r| r.label == label) else {
                store.set_na(watts_id, Reason::SensorMissing, now);
                store.set_na(volts_id, Reason::SensorMissing, now);
                continue;
            };
            store.set_f32(watts_id, rail.watts, now);
            if math::rail_volts_meaningful(label) {
                store.set_f32(volts_id, rail.volts, now);
            } else {
                store.set_na(volts_id, Reason::InvalidReading, now);
            }
        }
    }
}
