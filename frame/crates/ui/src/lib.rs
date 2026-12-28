//! Renderer-agnostic VR UI, input arbitration, Wrist Menu, Lobby Drawer, and crisp text overlays.

pub mod canvas;
pub mod input;
pub mod lobby_drawer;
pub mod overlays;
pub mod wrist_menu;

pub use canvas::{
    measure_text, rounded_rect_path, wrap_label, Canvas, ContentHash, DirtyTracker, FontWeight,
    Rect, RenderedSurface, TextAlign, TextBaseline, UiColor,
};
pub use input::{
    next_talk_button, next_trigger_state, read_talk_button, thumb_index_distance,
    CombinedInteractables, HoldTrigger, PinchDetector, PointerSourceId, SceneInteractable,
    TalkButtonState, TriggerHysteresis, PINCH_CLOSE_M, PINCH_OPEN_M, RECENTER_HOLD_SEC,
    TALK_BUTTON_INDEX, TRIGGER_PRESS, TRIGGER_RELEASE,
};
pub use lobby_drawer::{
    DrawerGameItem, DrawerHitId, DrawerRuleSetItem, DrawerTab, LobbyDrawer, LobbyDrawerAction,
    LobbyDrawerSnapshot, RuleSetOwner, DRAWER_BELOW_EYES_M, DRAWER_CANVAS_H, DRAWER_CANVAS_W,
    DRAWER_DISTANCE_M, DRAWER_PANEL_H, DRAWER_PANEL_W,
};
pub use overlays::{
    render_caption_panel, render_entity_label, render_entity_label_with_em, render_nameplate,
    render_talk_indicator, CaptionPanelState, EntityLabelSurface, NameplateKey, TalkIndicatorState,
    CAPTION_FADE_MS, CAPTION_MS, NAMEPLATE_H, NAMEPLATE_W, TALK_CANVAS_H, TALK_CANVAS_W,
    TALK_HEIGHT_M, TALK_WIDTH_M,
};
pub use wrist_menu::{
    back_of_hand, back_turned_to_face, compute_band_pose, forearm, render_wrist_menu, target_at,
    target_center, tile_rect, wrist_menu_hash, BackdropSwatch, MenuState, MenuTarget, PanelPose,
    ThumbnailImage, WristBandPose, WristMenu, BACKDROP_SWATCHES, CANVAS_H, CANVAS_W, CLOSE_FACING,
    CLOSE_MAX_UP, DRAWER_RECT, FOLLOW_RATE, HELPER_RECT, LOAD_RECT, OPEN_DWELL_SEC, OPEN_FACING,
    OPEN_MAX_UP, PANEL_H, PANEL_RISE, PANEL_W, TABLE_RECT, TALK_RECT,
};
