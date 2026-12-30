//! The video feature with the stand-in sidecar, and the page's side of it.

use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::sync::mpsc;
use vr_lobby_minimal_bridge::contracts::{
    BridgeState, Config, FeatureSeam, Secret, SecretRef, SecretResolver, StreamRegistry,
    VideoWsRegistry,
};
use vr_lobby_minimal_bridge::video::{Refused, VideoFeature};
use vr_lobby_minimal_bridge_proto::{BridgeFrame, PageFrame};

pub const SIDECAR: &str = env!("CARGO_BIN_EXE_moonlight_mock_sidecar");
pub const PATIENCE: Duration = Duration::from_secs(10);

pub struct NoSecrets;

impl SecretResolver for NoSecrets {
    fn env_secret_names(&self) -> Vec<String> {
        Vec::new()
    }

    fn resolve(&self, _reference: &SecretRef) -> anyhow::Result<Secret> {
        anyhow::bail!("there are none")
    }
}

pub fn state_in(dir: &Path, enabled: bool) -> BridgeState {
    let config: Config = serde_json::from_value(json!({
        "schema_version": 1,
        "server": { "bind": "127.0.0.1:0", "origins": [] },
        "features": { "video": {
            "enabled": enabled,
            "executable": SIDECAR,
            "identities_dir": dir,
            "sources": [
                { "id": "desk", "host": "desk.local", "control": true },
                { "id": "view", "host": "view.local" },
                { "id": "gone", "host": "fail.local" },
            ],
        }},
    }))
    .expect("a configuration");
    BridgeState {
        config: Arc::new(config),
        secrets: Arc::new(NoSecrets),
        streams: Arc::new(StreamRegistry::default()),
        video_sockets: Arc::new(VideoWsRegistry::default()),
    }
}

pub struct Page {
    pub video: VideoFeature,
    pub frames: mpsc::Receiver<BridgeFrame>,
    pub dir: tempfile::TempDir,
}

impl Page {
    pub fn connect() -> Self {
        let dir = tempfile::tempdir().expect("a folder");
        let state = state_in(dir.path(), true);
        let video = VideoFeature::new(state);
        let (sink, frames) = mpsc::channel(4);
        video.page_connected(sink);
        Self { video, frames, dir }
    }

    pub fn send(&self, frame: Value) -> anyhow::Result<()> {
        let frame: PageFrame = serde_json::from_value(frame).expect("a page frame");
        self.video.page_frame(frame)
    }

    pub fn start(&self, id: &str) {
        self.send(start(id, 640, "Desktop")).expect("started");
    }

    pub fn refusal(&self, frame: Value) -> &'static str {
        let error = self.send(frame).expect_err("refused");
        error.downcast_ref::<Refused>().expect("a refusal").code
    }

    pub async fn next(&mut self, kind: &str) -> Value {
        loop {
            let frame = tokio::time::timeout(PATIENCE, self.frames.recv())
                .await
                .unwrap_or_else(|_| panic!("no {kind}"))
                .expect("the page is connected");
            let frame = serde_json::to_value(frame).expect("a frame");
            if frame["type"] == kind {
                return frame;
            }
        }
    }

    /// The next `video.state` that says `state`.
    pub async fn state(&mut self, state: &str) -> Value {
        loop {
            let frame = self.next("video.state").await;
            if frame["state"] == state {
                return frame;
            }
        }
    }

    /// What the stand-in sidecar noted.
    pub fn log(&self) -> String {
        std::fs::read_to_string(self.dir.path().join("mock.log")).unwrap_or_default()
    }

    pub async fn logged(&self, start: &str, times: usize) {
        let until = Instant::now() + PATIENCE;
        while self.log().lines().filter(|l| l.starts_with(start)).count() < times {
            assert!(
                Instant::now() < until,
                "no {times}× \"{start}\" in:\n{}",
                self.log()
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}

pub fn start(id: &str, width: u32, app: &str) -> Value {
    json!({ "type": "video.start", "source_id": id, "width": width, "height": 360,
            "fps": 30, "bitrate_kbps": 5000, "app": app })
}
