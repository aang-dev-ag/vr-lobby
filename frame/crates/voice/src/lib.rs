pub mod aec;
pub mod handoff;
pub mod opus;
pub mod pw;
pub mod spatial;

pub use aec::{parse_steamos_mic_filters, AecStatus, DeviceFilterOverride, MicFilterPair, MicFilterSettings};
pub use handoff::{
    default_handoff_config_path, load_or_create_handoff_config, parse_steam_app_id_from_environ,
    read_steam_app_id_for_pid, ActiveMicStream, HandoffConfig, HandoffPolicy, HandoffState,
    HandoffTracker,
};
pub use opus::{OpusDecoder, OpusEncoder, OPUS_FRAME_SAMPLES, OPUS_SAMPLE_RATE};
pub use pw::{start_pipewire_worker, PwEvent, PwWorkerHandle};
pub use spatial::SpatialPlayback;
