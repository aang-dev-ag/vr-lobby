//! Why a metric has no value.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reason {
    /// The value is there.
    None,
    NotSampledYet,
    SensorMissing,
    ReadFailed,
    NoSteamVr,
    NoFrames,
    NotConnected,
    /// Nobody is looking, so the source is not read.
    Paused,
    /// The sensor reads, but what it says means nothing.
    InvalidReading,
}

impl Reason {
    pub fn text(self) -> &'static str {
        match self {
            Reason::None => "ok",
            Reason::NotSampledYet => "not read yet",
            Reason::SensorMissing => "sensor not found",
            Reason::ReadFailed => "read failed",
            Reason::NoSteamVr => "SteamVR not connected",
            Reason::NoFrames => "no frames yet",
            Reason::NotConnected => "not connected",
            Reason::Paused => "paused (nobody looking)",
            Reason::InvalidReading => "reading not meaningful",
        }
    }
}
