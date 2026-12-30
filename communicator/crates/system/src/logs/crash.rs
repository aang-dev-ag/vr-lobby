//! Crash Record: a ring of one record a second on disk, synced every few seconds. A marker file says it is running;
//! finding it at the next start means the last run did not end, and the ring is turned into a CSV.

use comm_core::atomic::{sync_parent_dir, write_file};
use comm_core::log::{files, fresh_value, KEEP_CRASH_LOGS};
use comm_core::metric::{id, SourceId};
use comm_core::store::MetricStore;
use comm_core::text::{crash_log_kept, ENGLISH};
use std::fs::{self, File, OpenOptions};
use std::io;
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};

/// Ten minutes at 1 Hz.
pub const RECORDS: usize = 600;
/// Without it a power cut loses up to 30 s.
const SYNC_S: f64 = 5.0;
const RECORD_SIZE: usize = 64;
const HEADER_SIZE: usize = 16;
const MAGIC: &[u8; 8] = b"FCOMCRS1";

/// The sources the recorder keeps being read while it is on.
pub const SOURCES: [SourceId; 6] =
    [SourceId::Battery, SourceId::Power, SourceId::Temps, SourceId::Fan, SourceId::Throttle, SourceId::Uptime];

#[derive(Clone, Copy, Debug, Default)]
pub struct Record {
    /// 1, 2, …; 0 is a slot never written.
    pub seq: u64,
    pub unix: i64,
    /// Battery %, V, A, W, main rail W, CPU, GPU and battery °C, fan rpm.
    pub values: [f32; 9],
    /// Bit 0 CPU, 1 GPU, 2 SteamVR throttling the app, 3 bit 2 is known.
    pub throttle: u32,
    pub uptime_s: i32,
}

impl Record {
    pub fn from_store(store: &MetricStore, seq: u64, unix: i64, now: f64, per_update_s: f64) -> Self {
        let value = |metric| store.f32(metric) as f32;
        let mut values = [
            value(id::BATTERY_PCT),
            value(id::BATTERY_VOLTAGE_V),
            value(id::BATTERY_CURRENT_MA) / 1000.0,
            value(id::BATTERY_POWER_W),
            value(id::POWER_VPH_W),
            value(id::TEMP_CPU_C),
            value(id::TEMP_GPU_C),
            value(id::TEMP_BATTERY_C),
            value(id::FAN_RPM),
        ];
        for v in &mut values {
            if !v.is_finite() {
                *v = f32::NAN;
            }
        }
        let on = |metric| store.int_or(metric, 0) != 0;
        let mut throttle = u32::from(on(id::THROTTLE_CPU)) | u32::from(on(id::THROTTLE_GPU)) << 1;
        let fresh = store.get(id::FRAME_THROTTLED);
        if fresh.is_some_and(|v| fresh_value(v, id::FRAME_THROTTLED, now, per_update_s)) {
            throttle |= 8 | u32::from(on(id::FRAME_THROTTLED)) << 2;
        }
        Self { seq, unix, values, throttle, uptime_s: store.int_or(id::UPTIME_S, -1) as i32 }
    }

    fn to_bytes(self) -> [u8; RECORD_SIZE] {
        let mut out = [0; RECORD_SIZE];
        out[..8].copy_from_slice(&self.seq.to_le_bytes());
        out[8..16].copy_from_slice(&self.unix.to_le_bytes());
        for (i, v) in self.values.iter().enumerate() {
            out[16 + i * 4..20 + i * 4].copy_from_slice(&v.to_le_bytes());
        }
        out[52..56].copy_from_slice(&self.throttle.to_le_bytes());
        out[56..60].copy_from_slice(&self.uptime_s.to_le_bytes());
        out
    }

    fn from_bytes(bytes: &[u8]) -> Self {
        let word = |at: usize| <[u8; 4]>::try_from(&bytes[at..at + 4]).unwrap_or_default();
        let long = |at: usize| <[u8; 8]>::try_from(&bytes[at..at + 8]).unwrap_or_default();
        Self {
            seq: u64::from_le_bytes(long(0)),
            unix: i64::from_le_bytes(long(8)),
            values: std::array::from_fn(|i| f32::from_le_bytes(word(16 + i * 4))),
            throttle: u32::from_le_bytes(word(52)),
            uptime_s: i32::from_le_bytes(word(56)),
        }
    }
}

/// The written records, oldest first.
pub fn csv(mut records: Vec<Record>) -> String {
    records.retain(|r| r.seq != 0);
    records.sort_by_key(|r| r.seq);
    let mut out = "unix,time,battery_pct,battery_v,battery_a,battery_w,vph_w,cpu_c,gpu_c,battery_c,fan_rpm,\
                   throttle_cpu,throttle_gpu,throttle_app,uptime_s\n"
        .to_string();
    const DECIMALS: [usize; 9] = [1, 3, 3, 2, 2, 1, 1, 1, 0];
    for r in records {
        let values = r.values.iter().zip(DECIMALS);
        let values: Vec<String> =
            values.map(|(v, d)| if v.is_nan() { String::new() } else { format!("{v:.d$}") }).collect();
        let bit = |n: u32| (r.throttle >> n) & 1;
        let app = if r.throttle & 8 != 0 { bit(2).to_string() } else { String::new() };
        let uptime = if r.uptime_s >= 0 { r.uptime_s.to_string() } else { String::new() };
        out += &format!(
            "{},{},{},{},{},{app},{uptime}\n",
            r.unix,
            files::clock_time(r.unix),
            values.join(","),
            bit(0),
            bit(1)
        );
    }
    out
}

/// The records of a ring file; a file cut short by a power loss keeps what is there.
pub fn read_ring(path: &Path) -> Vec<Record> {
    let bytes = fs::read(path).unwrap_or_default();
    if bytes.len() < HEADER_SIZE || &bytes[..8] != MAGIC {
        return Vec::new();
    }
    bytes[HEADER_SIZE..].as_chunks::<RECORD_SIZE>().0.iter().take(RECORDS).map(|r| Record::from_bytes(r)).collect()
}

pub struct CrashRecorder {
    state_dir: PathBuf,
    ring: Option<File>,
    seq: u64,
    synced_at: f64,
}

impl CrashRecorder {
    pub fn new(state_dir: PathBuf) -> Self {
        Self { state_dir, ring: None, seq: 0, synced_at: 0.0 }
    }

    pub fn enabled(&self) -> bool {
        self.ring.is_some()
    }

    fn ring_path(&self) -> PathBuf {
        self.state_dir.join("crash/ring.bin")
    }

    fn marker_path(&self) -> PathBuf {
        self.state_dir.join("crash/running")
    }

    /// At start: keeps the ring of a run that did not end, and says so (in English, as stored).
    pub fn recover(&mut self) -> String {
        if !self.marker_path().exists() {
            return String::new();
        }
        let records = read_ring(&self.ring_path());
        let last = records.iter().filter(|r| r.seq != 0).max_by_key(|r| r.seq).map(|r| r.unix);
        let mut note = String::new();
        match last {
            None => log::warn!("crash: the last run did not end cleanly, but its ring is empty"),
            Some(unix) => {
                let dir = self.state_dir.join("crashes");
                let path = dir.join(format!("{}_crash.csv", files::file_time(unix)));
                match write_file(&path, csv(records).as_bytes()) {
                    Ok(()) => {
                        files::prune_by_count(&dir, KEEP_CRASH_LOGS, "");
                        note = crash_log_kept(&ENGLISH, &files::clock_time(unix)[..5]);
                        log::warn!("crash: the last run did not end cleanly: kept {}", path.display());
                    }
                    Err(e) => log::error!("crash: cannot keep the ring: {e}"),
                }
            }
        }
        self.remove_marker();
        note
    }

    fn remove_marker(&self) {
        let _ = fs::remove_file(self.marker_path());
        // The removal has to survive a power cut too.
        let _ = sync_parent_dir(&self.marker_path());
    }

    fn start(&mut self) -> io::Result<()> {
        fs::create_dir_all(self.state_dir.join("crash"))?;
        let ring = OpenOptions::new().read(true).write(true).create(true).truncate(true).open(self.ring_path())?;
        ring.set_len((HEADER_SIZE + RECORD_SIZE * RECORDS) as u64)?;
        let mut header = [0; HEADER_SIZE];
        header[..8].copy_from_slice(MAGIC);
        header[8..12].copy_from_slice(&(RECORD_SIZE as u32).to_le_bytes());
        header[12..].copy_from_slice(&(RECORDS as u32).to_le_bytes());
        ring.write_all_at(&header, 0)?;
        ring.sync_data()?;
        File::create(self.marker_path())?.sync_all()?;
        let _ = sync_parent_dir(&self.marker_path());
        (self.ring, self.seq, self.synced_at) = (Some(ring), 0, 0.0);
        Ok(())
    }

    pub fn set_enabled(&mut self, on: bool) -> io::Result<()> {
        match (on, self.ring.take()) {
            (true, None) => self.start(),
            (true, ring) => {
                self.ring = ring;
                Ok(())
            }
            (false, Some(ring)) => {
                let synced = ring.sync_data();
                self.remove_marker();
                synced
            }
            (false, None) => Ok(()),
        }
    }

    /// One record. Call once a second while on.
    pub fn tick(&mut self, store: &MetricStore, now: f64, unix: i64, per_update_s: f64) {
        let Some(ring) = &self.ring else { return };
        self.seq += 1;
        let record = Record::from_store(store, self.seq, unix, now, per_update_s);
        let slot = (self.seq - 1) as usize % RECORDS;
        if let Err(e) = ring.write_all_at(&record.to_bytes(), (HEADER_SIZE + slot * RECORD_SIZE) as u64) {
            log::warn!("crash: writing the ring failed: {e}");
        }
        if now - self.synced_at >= SYNC_S {
            if let Err(e) = ring.sync_data() {
                log::warn!("crash: syncing the ring failed: {e}");
            }
            self.synced_at = now;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_run_that_did_not_end_leaves_a_csv() {
        let dir = std::env::temp_dir().join(format!("comm-system-crash-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let mut store = MetricStore::new();
        store.set_f32(id::BATTERY_PCT, 50.0, 0.0);
        store.set_i32(id::UPTIME_S, 30, 0.0);
        let mut recorder = CrashRecorder::new(dir.clone());
        assert_eq!(recorder.recover(), "");
        recorder.set_enabled(true).unwrap();
        for second in 0..(RECORDS as i64 + 2) {
            recorder.tick(&store, second as f64, 1_700_000_000 + second, 0.5);
        }
        // No clean end.
        drop(recorder);
        let records = read_ring(&dir.join("crash/ring.bin"));
        assert_eq!(records.len(), RECORDS);
        assert_eq!(records[0].seq, RECORDS as u64 + 1);
        let text = csv(records);
        assert_eq!(text.lines().count(), RECORDS + 1);
        assert!(text.lines().nth(1).unwrap().contains(",50.0,,,,"), "{text}");
        let mut next = CrashRecorder::new(dir.clone());
        assert!(next.recover().starts_with("Crash log kept ("));
        assert_eq!(fs::read_dir(dir.join("crashes")).unwrap().count(), 1);
        next.set_enabled(true).unwrap();
        next.set_enabled(false).unwrap();
        assert_eq!(CrashRecorder::new(dir.clone()).recover(), "");
        fs::remove_dir_all(&dir).unwrap();
    }
}
