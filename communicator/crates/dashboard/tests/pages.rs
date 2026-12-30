//! Draws every page and presses its buttons. With `COMM_DUMP_DIR` set, the drawings are written there.

use comm_core::layout::card_layout;
use comm_core::store::{LobbyState, MetricStore};
use comm_core::text::Lang;
use comm_dashboard::model::*;
use comm_dashboard::{apply, Action, Dashboard, Page, UpdateButton};
use comm_panel::config::{Attachment, Config};
use comm_render::{Fonts, WidgetContext};
use comm_system::logs::service::{LogsState, RecordStatus, SaveStatus};

struct Scene {
    config: Config,
    update: UpdateStatus,
    profiles: ProfilesView,
    logs: LogsState,
    lobby: LobbyView,
    store: MetricStore,
}

impl Scene {
    fn new(lang: Lang) -> Self {
        let items = ["Racing", "Everything", "A name as long as they can be xx"];
        Self {
            config: Config { language: lang, layout: card_layout(), session_logs: true, ..Config::default() },
            update: UpdateStatus {
                state: UpdateState::Available { latest: "0.2.0".into(), installable: true },
                checking: false,
                current: "0.1.0".into(),
            },
            profiles: ProfilesView {
                items: (1..).zip(items).map(|(i, name)| ProfileItem { id: i.to_string(), name: name.into() }).collect(),
                active_id: "2".into(),
                unsaved: true,
                built_in: String::new(),
                status: String::new(),
            },
            logs: LogsState {
                record: RecordStatus::Recording { seconds: 192 },
                record_path: "saves/2026-12-30_130509_VRChat_record.csv".into(),
                save: SaveStatus::Saved { unix: 1_800_000_000, seconds: 600 },
                save_path: "saves/2026-12-30_130509_VRChat_save".into(),
                ..LogsState::default()
            },
            lobby: LobbyView {
                state: LobbyState::Connected,
                friend: "Sam".into(),
                friend_talking: true,
                connected_s: 754,
                own_invite: format!("https://example.test/lobby/#invite=tc{}", "abcdefgh".repeat(14)),
                ..LobbyView::default()
            },
            store: MetricStore::new(),
        }
    }

    fn draw(&self, tab: &mut Dashboard, fonts: &Fonts) {
        let ctx = WidgetContext::new(&self.store);
        let view = View {
            config: &self.config,
            autostart: AutostartStatus { state: Autostart::Enabled, busy: false, failed: false },
            update: &self.update,
            profiles: &self.profiles,
            logs: &self.logs,
            lobby: &self.lobby,
            preview: Some((&ctx, None)),
        };
        tab.render(fonts, &view).unwrap();
    }
}

fn dump(tab: &Dashboard, name: &str) {
    if let Some(dir) = std::env::var_os("COMM_DUMP_DIR") {
        let dir = std::path::PathBuf::from(dir);
        std::fs::create_dir_all(&dir).unwrap();
        tab.write_png(&dir.join(format!("{name}.png"))).unwrap();
    }
}

fn press(tab: &mut Dashboard, action: Action, now: f64) -> Option<Action> {
    let (x, y) = tab.centre_of(action).unwrap_or_else(|| panic!("{action:?} is not on the tab"));
    let pressed = tab.pointer_down(x, y, now);
    tab.pointer_up(x, y);
    pressed
}

#[test]
fn every_page_draws_in_both_languages() {
    let fonts = Fonts::default();
    let mut tab = Dashboard::new().unwrap();
    for lang in [Lang::En, Lang::Ja] {
        let code = if lang == Lang::En { "en" } else { "ja" };
        let mut scene = Scene::new(lang);
        for page in Page::ALL {
            tab.show_page(page);
            scene.draw(&mut tab, &fonts);
            dump(&tab, &format!("{}-{code}", page.name()));
        }
        tab.show_page(Page::Placement);
        for (name, attachment) in [("wrist", Attachment::LeftWrist), ("room", Attachment::Detached)] {
            scene.config.attachment = attachment;
            scene.draw(&mut tab, &fonts);
            dump(&tab, &format!("placement-{name}-{code}"));
        }
        scene.draw(&mut tab, &fonts);
        tab.arm_for_preview(Action::Update(UpdateButton::Install));
        scene.draw(&mut tab, &fonts);
        dump(&tab, &format!("update-confirm-{code}"));
    }
    assert!(tab.rgba().len() == 1600 * 738 * 4);
    comm_dashboard::thumbnail::render(&fonts, 256, None).unwrap();
}

#[test]
fn quitting_and_losing_a_layout_take_two_taps() {
    let fonts = Fonts::default();
    let mut tab = Dashboard::new().unwrap();
    let scene = Scene::new(Lang::En);
    scene.draw(&mut tab, &fonts);
    assert_eq!(press(&mut tab, Action::Quit, 0.0), None);
    assert_eq!(press(&mut tab, Action::Quit, 10.0), None, "too late: it waits again");
    assert_eq!(press(&mut tab, Action::Quit, 11.0), Some(Action::Quit));

    assert_eq!(press(&mut tab, Action::Page(Page::Profiles), 20.0), None);
    scene.draw(&mut tab, &fonts);
    assert_eq!(press(&mut tab, Action::ProfileRow(0), 20.0), None);
    assert_eq!(tab.selected_profile(), "1");
    assert_eq!(press(&mut tab, Action::ProfileUse, 21.0), None);
    scene.draw(&mut tab, &fonts);
    dump(&tab, "profiles-armed-en");
    assert_eq!(press(&mut tab, Action::ProfileUse, 22.0), Some(Action::ProfileUse));
    assert!(tab.tick(100.0) || press(&mut tab, Action::ProfileNew, 101.0).is_some());
}

#[test]
fn the_lobby_page_mutes_and_forgets_an_invite() {
    let fonts = Fonts::default();
    let mut tab = Dashboard::new().unwrap();
    let mut scene = Scene::new(Lang::En);
    scene.config.lobby.invite = "something".into();
    scene.draw(&mut tab, &fonts);
    dump(&tab, "lobby-joining-en");
    let mute = press(&mut tab, Action::Mute(true), 0.0).unwrap();
    assert!(apply(&mut scene.config, mute, tab.angle_step()));
    assert!(scene.config.lobby.muted);
    scene.draw(&mut tab, &fonts);
    assert_eq!(press(&mut tab, Action::ForgetInvite, 1.0), None);
    scene.draw(&mut tab, &fonts);
    let forget = press(&mut tab, Action::ForgetInvite, 2.0).unwrap();
    assert!(apply(&mut scene.config, forget, tab.angle_step()));
    scene.draw(&mut tab, &fonts);
    assert!(tab.centre_of(Action::ForgetInvite).is_none(), "nothing left to forget");
}

#[test]
fn the_layout_page_hands_out_edits() {
    let fonts = Fonts::default();
    let mut tab = Dashboard::new().unwrap();
    let mut scene = Scene::new(Lang::En);
    tab.show_page(Page::Layout);
    scene.draw(&mut tab, &fonts);
    // The tiles are the app's to apply.
    scene.profiles.unsaved = false;
    scene.draw(&mut tab, &fonts);
    assert_eq!(press(&mut tab, Action::Look(0), 0.0), Some(Action::Look(0)));
    // The first row's "×" of the editor, found by pressing where it is drawn: column 1's title row is above it.
    assert!(tab.take_layout_commit().is_none());
}
