//! The Logs page's four things: Session Record, Direct Record, Direct Save and Crash Record. The state is data; the
//! page puts it into words.

use super::crash::{self, CrashRecorder};
use super::power_off;
use comm_core::atomic::write_file;
use comm_core::log::export::{end_card, gzip, summary_json, timeline_csv};
use comm_core::log::files::{self, RecordWriter};
use comm_core::log::{
    any_value, sample_columns, LogColumn, RecentRing, SessionData, SessionLog, KEEP_SAVES, KEEP_SESSIONS, LOG_COLUMNS,
    MIN_SESSION_SEC,
};
use comm_core::metric::{id, SourceId};
use comm_core::reason::Reason;
use comm_core::session::SessionInfo;
use comm_core::store::MetricStore;
use comm_core::text::Text;
use std::path::PathBuf;

/// How long the panel shows the card of a session that just ended.
pub const CARD_S: f64 = 10.0;
const RECORD_FLUSH_S: f64 = 5.0;
const SOURCE: &str = "headset";

#[derive(Clone, Debug, Default, PartialEq)]
pub enum RecordStatus {
    #[default]
    None,
    Recording {
        seconds: i64,
    },
    Recorded {
        rows: u64,
    },
    /// The CSV is incomplete.
    WriteFailed,
    StartFailed(String),
}

#[derive(Clone, Debug, Default, PartialEq)]
pub enum SaveStatus {
    #[default]
    None,
    Saved {
        unix: i64,
        seconds: usize,
    },
    Failed(String),
}

#[derive(Default)]
pub struct LogsState {
    pub record: RecordStatus,
    /// `saves/<file>_record.csv`, empty for none.
    pub record_path: String,
    pub save: SaveStatus,
    /// `saves/<stem>`, empty for none.
    pub save_path: String,
    /// "Crash log kept (hh:mm)" as stored (English), empty for none.
    pub crash_note: String,
    /// Why Crash Record could not start.
    pub crash_error: String,
    /// The last power-off as decoded (English), empty if unknown.
    pub power_off: String,
    /// The last session that ended and was saved, without its timeline.
    pub last_session: Option<SessionData>,
    /// Bumps whenever anything here changes, so the page is drawn again.
    pub revision: u64,
}

struct Recording {
    writer: RecordWriter,
    started_unix: i64,
    /// The summary of the recorded window, written beside the CSV when it stops.
    summary: SessionData,
}

pub struct SessionService {
    state_dir: PathBuf,
    columns: Vec<LogColumn>,
    log: SessionLog,
    recent: RecentRing,
    recording: Option<Recording>,
    crash: CrashRecorder,
    pub state: LogsState,
    last_unix: i64,
    card_until: f64,
    session_logs: bool,
    per_update_s: f64,
}

fn named(session: &SessionInfo) -> SessionInfo {
    let mut out = session.clone();
    if out.id == 0 {
        out.app_name = "no-game".into();
    }
    out
}

impl SessionService {
    pub fn new(state_dir: PathBuf) -> Self {
        let columns = LOG_COLUMNS.to_vec();
        Self {
            log: SessionLog::new(columns.clone(), SOURCE),
            recent: RecentRing::new(columns.len()),
            columns,
            recording: None,
            crash: CrashRecorder::new(state_dir.clone()),
            state: LogsState::default(),
            state_dir,
            last_unix: 0,
            card_until: 0.0,
            session_logs: false,
            per_update_s: 0.5,
        }
    }

    fn changed(&mut self) {
        self.state.revision += 1;
    }

    /// At start: the last power-off, and what a run that did not end left behind.
    pub fn start(&mut self, crash_recorder: bool, store: &mut MetricStore, now: f64) {
        self.state.power_off = power_off::last(&self.state_dir);
        if self.state.power_off.is_empty() {
            store.set_na(id::LAST_POWER_OFF, Reason::ReadFailed, now);
        } else {
            store.set_text(id::LAST_POWER_OFF, &self.state.power_off, now);
        }
        self.state.crash_note = self.crash.recover();
        if self.state.crash_note.is_empty() {
            store.set_na(id::CRASH_LOG_NOTE, Reason::NotConnected, now);
        } else {
            store.set_text(id::CRASH_LOG_NOTE, &self.state.crash_note, now);
        }
        self.set_crash_recorder(crash_recorder);
        self.changed();
    }

    pub fn crash_recorder_on(&self) -> bool {
        self.crash.enabled()
    }

    pub fn recording(&self) -> bool {
        self.recording.is_some()
    }

    pub fn session_logs(&self) -> bool {
        self.session_logs
    }

    pub fn set_update_interval(&mut self, seconds: f64) {
        self.per_update_s = seconds;
    }

    pub fn set_crash_recorder(&mut self, on: bool) {
        if on == self.crash.enabled() {
            return;
        }
        self.state.crash_error = match self.crash.set_enabled(on) {
            Ok(()) => String::new(),
            Err(e) => {
                log::error!("crash: Crash Record: {e}");
                e.to_string()
            }
        };
        self.changed();
    }

    pub fn set_session_logs(&mut self, on: bool) {
        if on == self.session_logs {
            return;
        }
        self.session_logs = on;
        if !on {
            // Turned off: nothing is written.
            let dropped = self.log.stop();
            self.card_until = 0.0;
            log::info!("session: Session Record off ({dropped} open not saved)");
        }
        self.changed();
    }

    /// The sources to keep reading while nobody looks.
    pub fn pinned_sources(&self) -> &'static [SourceId] {
        if self.crash.enabled() {
            &crash::SOURCES
        } else {
            &[]
        }
    }

    /// Call often; acts once a second. `looking` is whether the panel's readings are being taken.
    pub fn tick(&mut self, now: f64, unix: i64, looking: bool, session: &SessionInfo, store: &MetricStore) {
        if unix == self.last_unix {
            return;
        }
        self.last_unix = unix;
        if self.session_logs {
            self.log.observe(session, unix);
        }
        if looking {
            let values = sample_columns(store, &self.columns, now, self.per_update_s);
            if self.session_logs {
                self.log.add(unix, &values);
            }
            if any_value(&values) {
                self.recent.add(unix, &values);
            }
            if let Some(recording) = &mut self.recording {
                recording.writer.add(unix, &values, now, RECORD_FLUSH_S);
                if any_value(&values) {
                    recording.summary.add_to_summary(&self.columns, unix, &values);
                }
                self.state.record = if recording.writer.failed() {
                    RecordStatus::WriteFailed
                } else {
                    RecordStatus::Recording { seconds: unix - recording.started_unix }
                };
                self.changed();
            }
        }
        self.crash.tick(store, now, unix, self.per_update_s);
        self.write_ended(now);
    }

    fn write_ended(&mut self, now: f64) {
        for mut session in self.log.take_ended() {
            let (id, data) = (session.info.id, session.data_seconds);
            if data < MIN_SESSION_SEC {
                log::info!("session: {id} ended with {data} s of data: not saved");
                continue;
            }
            let stem = format!("{}_{}", files::file_time(session.info.start_unix), files::file_safe_app(&session.info));
            let dir = self.state_dir.join("sessions");
            match files::write_session(&dir, &stem, &session, &self.columns, KEEP_SESSIONS) {
                Ok(()) => log::info!("session: {id} saved: sessions/{stem} ({data} s of data)"),
                Err(e) => log::error!("session: {id} not saved: {e}"),
            }
            session.timeline = Default::default();
            self.state.last_session = Some(session);
            self.card_until = now + CARD_S;
            self.changed();
        }
    }

    /// Direct Record: every sample into a CSV until stopped.
    pub fn set_record(&mut self, on: bool, session: &SessionInfo, unix: i64) {
        if on == self.recording.is_some() {
            return;
        }
        if !on {
            self.close_record();
            self.changed();
            return;
        }
        let mut window = named(session);
        let name = format!("{}_{}_record.csv", files::file_time(unix), files::file_safe_app(&window));
        window.start_unix = unix;
        match RecordWriter::open(&self.state_dir.join("saves").join(&name), &self.columns) {
            Ok(writer) => {
                let mut summary = SessionData::empty(&window, &self.columns, SOURCE);
                summary.note = "Direct Record: summary of the recorded window".into();
                self.recording = Some(Recording { writer, started_unix: unix, summary });
                self.state.record = RecordStatus::Recording { seconds: 0 };
                self.state.record_path = format!("saves/{name}");
                log::info!("record: started saves/{name}");
            }
            Err(e) => {
                log::error!("record: cannot start: {e}");
                self.state.record = RecordStatus::StartFailed(e.to_string());
                self.state.record_path.clear();
            }
        }
        self.changed();
    }

    fn close_record(&mut self) {
        let Some(mut recording) = self.recording.take() else { return };
        recording.writer.flush();
        self.state.record = if recording.writer.failed() {
            RecordStatus::WriteFailed
        } else {
            RecordStatus::Recorded { rows: recording.writer.rows() }
        };
        let json = recording.writer.path().with_extension("json");
        if let Err(e) = write_file(&json, summary_json(&recording.summary, &self.columns).as_bytes()) {
            log::error!("record: the summary was not written: {e}");
        }
        drop(recording);
        files::prune_by_count(&self.state_dir.join("saves"), KEEP_SAVES, "");
    }

    /// The last ten minutes: summary, timeline and, with a session open, its summary so far.
    pub fn save(&mut self, session: &SessionInfo, unix: i64) {
        let mut info = named(session);
        let stem = format!("{}_{}_save", files::file_time(unix), files::file_safe_app(&info));
        let dir = self.state_dir.join("saves");
        let kinds: Vec<_> = self.columns.iter().map(|c| c.kind).collect();
        let (window, start) = self.recent.timeline(&kinds, unix);
        info.start_unix = start;
        let mut data = SessionData::empty(&info, &self.columns, SOURCE);
        for i in 0..window.rows() {
            let row = window.row(i);
            data.add_to_summary(&self.columns, start + row.offset, row.values);
        }
        // An empty window still says when it was saved.
        if data.last_unix == 0 {
            data.last_unix = unix;
        }
        let open = self.log.current().filter(|_| self.session_logs);
        data.note = if open.is_some() {
            "Direct Save: summary and timeline of the last 10 minutes; session_so_far is the open session's summary so far"
        } else {
            "Direct Save: summary and timeline of the last 10 minutes (Session Record is off or no session is open: no session summary)"
        }
        .into();
        data.timeline = window;
        let mut json = summary_json(&data, &self.columns);
        if let Some(current) = open {
            // The statistics only: its timeline stays in memory.
            let mut so_far = current.clone();
            so_far.timeline = Default::default();
            let inner = summary_json(&so_far, &self.columns);
            if let Some(end) = json.rfind('}') {
                json.truncate(json[..end].trim_end().len());
                json += &format!(",\n  \"session_so_far\": {}\n}}\n", inner.trim_end());
            }
        }
        let written = write_file(&dir.join(format!("{stem}.json")), json.as_bytes())
            .and_then(|()| gzip(&timeline_csv(&data.timeline, &self.columns, start)))
            .and_then(|gz| write_file(&dir.join(format!("{stem}.csv.gz")), &gz));
        match written {
            Ok(()) => {
                let recording = self.recording.as_ref().and_then(|r| r.writer.path().file_stem()?.to_str());
                files::prune_by_count(&dir, KEEP_SAVES, recording.unwrap_or_default());
                let seconds = self.recent.len_within(unix);
                log::info!("save: saves/{stem} ({seconds} s)");
                self.state.save = SaveStatus::Saved { unix, seconds };
                self.state.save_path = format!("saves/{stem}");
            }
            Err(e) => {
                log::error!("save: {e}");
                self.state.save = SaveStatus::Failed(format!("{}: {e}", dir.display()));
                self.state.save_path.clear();
            }
        }
        self.changed();
    }

    /// At exit: open sessions are saved and the recorder ends cleanly.
    pub fn shutdown(&mut self) {
        self.log.end_all();
        self.write_ended(0.0);
        self.close_record();
        self.set_crash_recorder(false);
    }

    /// The end-of-session card for the panel, while it is due.
    pub fn card(&self, now: f64, text: &Text) -> Vec<String> {
        match &self.state.last_session {
            Some(session) if now < self.card_until => end_card(session, &self.columns, text),
            _ => Vec::new(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use comm_core::text::ENGLISH;
    use std::fs;

    #[test]
    fn a_session_a_recording_and_a_save() {
        let dir = std::env::temp_dir().join(format!("comm-system-logs-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let mut service = SessionService::new(dir.clone());
        let mut store = MetricStore::new();
        service.set_session_logs(true);
        let game =
            SessionInfo { id: 5, app_key: "steam.1".into(), app_name: "Game".into(), start_unix: 1000, left_unix: 0 };
        service.set_record(true, &game, 1000);
        for second in 0..70 {
            let now = second as f64;
            store.set_f32(id::TEMP_CPU_C, 50.0, now);
            service.tick(now, 1000 + second, true, &game, &store);
        }
        assert_eq!(service.state.record, RecordStatus::Recording { seconds: 69 });
        service.save(&game, 1070);
        assert!(matches!(service.state.save, SaveStatus::Saved { seconds: 70, .. }), "{:?}", service.state.save);
        service.set_record(false, &game, 1070);
        assert_eq!(service.state.record, RecordStatus::Recorded { rows: 70 });
        service.tick(70.0, 1071, true, &SessionInfo::default(), &store);
        assert!(!service.card(75.0, &ENGLISH).is_empty());
        assert!(service.card(81.0, &ENGLISH).is_empty());
        let names = |sub: &str| {
            let mut n: Vec<String> =
                fs::read_dir(dir.join(sub)).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
            n.sort();
            n
        };
        assert_eq!(names("sessions").len(), 2);
        let saves = names("saves");
        assert_eq!(saves.len(), 4, "{saves:?}");
        let save = saves.iter().find(|n| n.ends_with("_save.json")).unwrap();
        let json: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(dir.join("saves").join(save)).unwrap()).unwrap();
        assert!(json.get("session_so_far").is_some());
        service.shutdown();
        fs::remove_dir_all(&dir).unwrap();
    }
}
