//! What a stream carries beside the picture: sound, fingers, gamepads and the host's programs.

use serde_json::json;
use vr_lobby_minimal_bridge::contracts::FeatureSeam;

#[path = "support/video_page.rs"]
mod video_page;

use video_page::{Page, start};

#[tokio::test(flavor = "multi_thread")]
async fn sound_fingers_and_gamepads_reach_the_host_and_are_let_go() {
    let mut page = Page::connect();
    let mut frame = start("desk", 640, "Desktop");
    frame["audio"] = json!(true);
    page.send(frame).expect("started");
    let offer = page.next("video.offer").await;
    let sdp = offer["sdp"].as_str().expect("sdp");
    assert!(sdp.contains("m=audio") && sdp.contains("opus"), "{sdp}");
    let live = page.state("live").await;
    assert_eq!(
        (&live["audio"], &live["touch"], &live["gamepad"]),
        (&json!(true), &json!(true), &json!(true))
    );

    page.send(json!({ "type": "video.touch", "source_id": "desk",
                      "input": { "phase": "down", "id": 7, "u": 1.0, "v": 0.0 } }))
        .expect("touched");
    page.logged("touch Down 7 65535,0", 1).await;
    page.send(json!({ "type": "video.gamepad", "source_id": "desk",
                      "input": { "index": 0, "buttons": 4096 } }))
        .expect("pressed");
    page.logged("gamepad 0 connected=true buttons=4096", 1)
        .await;
    let rumble = page.next("video.rumble").await;
    assert_eq!(
        (&rumble["index"], &rumble["low"], &rumble["high"]),
        (&json!(0), &json!(1), &json!(2))
    );

    page.video.page_disconnected();
    page.logged("gamepad 0 connected=false buttons=0", 1).await;
    page.logged("touch CancelAll", 1).await;
    page.logged("shutdown", 1).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_page_chooses_how_the_host_streams() {
    let mut page = Page::connect();
    let mut frame = start("desk", 640, "Desktop");
    frame["codec"] = json!("h265");
    frame["mute_host_audio"] = json!(true);
    frame["quit_on_stop"] = json!(true);
    page.send(frame).expect("started");
    let offer = page.next("video.offer").await;
    let sdp = offer["sdp"].as_str().expect("sdp");
    assert!(sdp.contains("H265") && !sdp.contains("m=audio"), "{sdp}");
    page.state("live").await;
    page.logged("with --codec=h265 --mute-host-audio --quit-app-on-exit", 1)
        .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_source_tells_its_programs() {
    let mut page = Page::connect();
    page.send(json!({ "type": "video.apps", "req_id": 4, "source_id": "desk" }))
        .expect("asked");
    let listed = page.next("video.apps_result").await;
    assert_eq!(
        listed["apps"],
        json!([
            { "id": 1, "title": "Desktop" },
            { "id": 881448767, "title": "Steam Big Picture" },
        ])
    );
    page.send(json!({ "type": "video.apps", "req_id": 5, "source_id": "gone" }))
        .expect("asked");
    let failed = page.next("video.apps_result").await;
    assert_eq!(failed["ok"], false);
    assert_eq!(failed["error"], "Error: cannot reach fail.local");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_source_without_control_takes_no_fingers_or_gamepads() {
    let mut page = Page::connect();
    page.start("view");
    page.state("live").await;
    let touch = json!({ "type": "video.touch", "source_id": "view",
                        "input": { "phase": "down", "id": 1, "u": 0.0, "v": 0.0 } });
    assert_eq!(page.refusal(touch), "denied");
    let pad = json!({ "type": "video.gamepad", "source_id": "view", "input": { "index": 0 } });
    assert_eq!(page.refusal(pad), "denied");
}
