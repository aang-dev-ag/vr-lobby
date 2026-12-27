//! Floating VR Lobby & Settings Drawer state, hit-testing, and RGBA8 renderer.
//!
//! Three tabs:
//! - `Session`: connection status, role, invite link + QR code, copy/reset link,
//!   layout toggle, mute/handoff indicator, share Steam UI / Moonlight toggles, cylinder screen toggle.
//! - `Games`: game table toggle, paged per-game approval checkboxes.
//! - `AI & Rules`: agent on/off, bridge status, screenshot counter, running local & friend
//!   rule sets with per-set Stop buttons, Clear World.

use anyhow::Result;
use glam::Vec3;
use serde::{Deserialize, Serialize};
use vr_lobby_proto::LobbyLayout;

use crate::canvas::{
    Canvas, ContentHash, DirtyTracker, FontWeight, Rect, RenderedSurface, TextAlign, TextBaseline,
    UiColor,
};
use crate::wrist_menu::{intersect_panel_ray, look_at_panel_quat, PanelPose};

pub const DRAWER_CANVAS_W: u32 = 1280;
pub const DRAWER_CANVAS_H: u32 = 860;
pub const DRAWER_PANEL_W: f32 = 0.80;
pub const DRAWER_PANEL_H: f32 = DRAWER_PANEL_W * (DRAWER_CANVAS_H as f32 / DRAWER_CANVAS_W as f32);
pub const DRAWER_DISTANCE_M: f32 = 1.15;
pub const DRAWER_BELOW_EYES_M: f32 = 0.06;

const GAMES_PER_PAGE: usize = 7;
const RULES_PER_PAGE: usize = 5;

const PAD: f32 = 32.0;
const HEADER_H: f32 = 84.0;
const TAB_Y: f32 = 100.0;
const TAB_H: f32 = 64.0;
const CONTENT_Y: f32 = 188.0;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DrawerTab {
    #[default]
    Session,
    Games,
    AiAndRules,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuleSetOwner {
    Local,
    Friend,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DrawerGameItem {
    pub app_id: u32,
    pub name: String,
    pub approved: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DrawerRuleSetItem {
    pub name: String,
    pub kind: String,
    pub owner: RuleSetOwner,
    pub status: String,
}

/// IPC-friendly snapshot describing everything rendered in the floating Lobby Drawer.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LobbyDrawerSnapshot {
    pub connection_status: String,
    pub role: String,
    pub display_name: String,
    pub remote_display_name: String,
    pub invite_link: String,
    pub layout: LobbyLayout,
    pub mic_muted: bool,
    pub handoff_active: bool,
    pub handoff_reason: Option<String>,
    pub share_steam_ui: bool,
    pub moonlight_active: bool,
    pub cylinder_screen: bool,
    pub game_table_enabled: bool,
    pub games: Vec<DrawerGameItem>,
    pub agent_enabled: bool,
    pub bridge_status: String,
    pub screenshot_count: u32,
    pub rule_sets: Vec<DrawerRuleSetItem>,
}

impl Default for LobbyDrawerSnapshot {
    fn default() -> Self {
        Self {
            connection_status: "Idle".to_string(),
            role: "Host".to_string(),
            display_name: "Player".to_string(),
            remote_display_name: "Friend".to_string(),
            invite_link: String::new(),
            layout: LobbyLayout::CoWatch,
            mic_muted: false,
            handoff_active: false,
            handoff_reason: None,
            share_steam_ui: false,
            moonlight_active: false,
            cylinder_screen: false,
            game_table_enabled: true,
            games: Vec::new(),
            agent_enabled: false,
            bridge_status: "Disconnected".to_string(),
            screenshot_count: 0,
            rule_sets: Vec::new(),
        }
    }
}

impl LobbyDrawerSnapshot {
    pub fn to_json(&self) -> Result<String> {
        Ok(serde_json::to_string(self)?)
    }

    pub fn from_json(json: &str) -> Result<Self> {
        Ok(serde_json::from_str(json)?)
    }
}

/// Serializable actions emitted when the player presses a control in the Lobby Drawer.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum LobbyDrawerAction {
    Close,
    SelectTab { tab: DrawerTab },
    CopyInviteLink,
    ResetInviteLink,
    SetLayout { layout: LobbyLayout },
    ToggleMute,
    ToggleShareSteamUi,
    ToggleMoonlight,
    ToggleCylinderScreen,
    ToggleGameTable,
    ToggleGameApproval { app_id: u32, approved: bool },
    GamesPrevPage,
    GamesNextPage,
    RulesPrevPage,
    RulesNextPage,
    ToggleAgent,
    StopRuleSet { owner: RuleSetOwner, name: String },
    ClearWorld,
}

impl LobbyDrawerAction {
    pub fn to_json(&self) -> Result<String> {
        Ok(serde_json::to_string(self)?)
    }

    pub fn from_json(json: &str) -> Result<Self> {
        Ok(serde_json::from_str(json)?)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum DrawerHitId {
    Close,
    Tab(DrawerTab),
    CopyInvite,
    ResetInvite,
    LayoutToggle,
    MuteToggle,
    ShareSteamUi,
    Moonlight,
    CylinderScreen,
    GameTableToggle,
    GameCheckbox(u32),
    GamesPrev,
    GamesNext,
    AgentToggle,
    StopRule(RuleSetOwner, String),
    RulesPrev,
    RulesNext,
    ClearWorld,
}

struct HitRegion {
    id: DrawerHitId,
    rect: Rect,
    action: LobbyDrawerAction,
}

/// Renderer-agnostic floating Lobby & Settings Drawer.
pub struct LobbyDrawer {
    visible: bool,
    tab: DrawerTab,
    games_page: usize,
    rules_page: usize,
    hovered: Option<DrawerHitId>,
    snapshot: LobbyDrawerSnapshot,
    panel_pose: Option<PanelPose>,
    dirty: DirtyTracker,
}

impl Default for LobbyDrawer {
    fn default() -> Self {
        Self::new(LobbyDrawerSnapshot::default())
    }
}

impl LobbyDrawer {
    pub fn new(snapshot: LobbyDrawerSnapshot) -> Self {
        Self {
            visible: false,
            tab: DrawerTab::Session,
            games_page: 0,
            rules_page: 0,
            hovered: None,
            snapshot,
            panel_pose: None,
            dirty: DirtyTracker::new(),
        }
    }

    pub fn visible(&self) -> bool {
        self.visible
    }

    pub fn active_tab(&self) -> DrawerTab {
        self.tab
    }

    pub fn set_tab(&mut self, tab: DrawerTab) {
        if self.tab != tab {
            self.tab = tab;
            self.hovered = None;
        }
    }

    pub fn snapshot(&self) -> &LobbyDrawerSnapshot {
        &self.snapshot
    }

    pub fn set_snapshot(&mut self, snapshot: LobbyDrawerSnapshot) {
        self.snapshot = snapshot;
        self.clamp_pages();
    }

    pub fn panel_pose(&self) -> Option<PanelPose> {
        if self.visible {
            self.panel_pose
        } else {
            None
        }
    }

    pub fn set_pose(&mut self, pose: PanelPose) {
        self.panel_pose = Some(pose);
    }

    pub fn hovered(&self) -> Option<&DrawerHitId> {
        self.hovered.as_ref()
    }

    /// Places the drawer level in front of the player and makes it visible.
    pub fn open_in_front_of(&mut self, head_pos: Vec3, head_forward: Vec3) {
        let flat = head_forward.x.hypot(head_forward.z);
        let (fx, fz) = if flat > 1e-3 {
            (head_forward.x / flat, head_forward.z / flat)
        } else {
            (0.0, -1.0)
        };
        let pos = Vec3::new(
            head_pos.x + fx * DRAWER_DISTANCE_M,
            head_pos.y - DRAWER_BELOW_EYES_M,
            head_pos.z + fz * DRAWER_DISTANCE_M,
        );
        self.panel_pose = Some(PanelPose {
            position: pos,
            quaternion: look_at_panel_quat(head_pos, pos, Vec3::Y),
            width_m: DRAWER_PANEL_W,
            height_m: DRAWER_PANEL_H,
        });
        self.visible = true;
    }

    pub fn close(&mut self) {
        self.visible = false;
        self.hovered = None;
    }

    /// Intersects a world/rig ray with the drawer plane; returns hit distance when on the panel.
    pub fn aim(&mut self, origin: Vec3, direction: Vec3) -> Option<f32> {
        let pose = self.panel_pose()?;
        self.hovered = None;
        let (dist, u, v) = intersect_panel_ray(&pose, origin, direction)?;
        self.aim_uv(u, v);
        Some(dist)
    }

    /// Hit-tests normalized `u, v` (`0..=1` from top-left) and updates hovered state.
    pub fn aim_uv(&mut self, u: f32, v: f32) -> Option<DrawerHitId> {
        let px = u * DRAWER_CANVAS_W as f32;
        let py = v * DRAWER_CANVAS_H as f32;
        let hit = self
            .hit_regions()
            .into_iter()
            .find(|r| r.rect.contains(px, py))
            .map(|r| r.id);
        self.hovered = hit.clone();
        hit
    }

    pub fn clear_aim(&mut self) {
        self.hovered = None;
    }

    /// Triggers the currently hovered control, applying local UI state transitions
    /// (tab switch, paging, close) and returning the corresponding action.
    pub fn press(&mut self) -> Option<LobbyDrawerAction> {
        let hovered = self.hovered.clone()?;
        let action = self
            .hit_regions()
            .into_iter()
            .find(|r| r.id == hovered)
            .map(|r| r.action)?;
        self.apply_local_action(&action);
        Some(action)
    }

    fn apply_local_action(&mut self, action: &LobbyDrawerAction) {
        match action {
            LobbyDrawerAction::Close => self.close(),
            LobbyDrawerAction::SelectTab { tab } => self.set_tab(*tab),
            LobbyDrawerAction::GamesPrevPage => {
                self.games_page = self.games_page.saturating_sub(1);
            }
            LobbyDrawerAction::GamesNextPage => {
                let pages = page_count(self.snapshot.games.len(), GAMES_PER_PAGE);
                if self.games_page + 1 < pages {
                    self.games_page += 1;
                }
            }
            LobbyDrawerAction::RulesPrevPage => {
                self.rules_page = self.rules_page.saturating_sub(1);
            }
            LobbyDrawerAction::RulesNextPage => {
                let pages = page_count(self.snapshot.rule_sets.len(), RULES_PER_PAGE);
                if self.rules_page + 1 < pages {
                    self.rules_page += 1;
                }
            }
            _ => {}
        }
    }

    fn clamp_pages(&mut self) {
        let game_pages = page_count(self.snapshot.games.len(), GAMES_PER_PAGE);
        if self.games_page >= game_pages {
            self.games_page = game_pages - 1;
        }
        let rule_pages = page_count(self.snapshot.rule_sets.len(), RULES_PER_PAGE);
        if self.rules_page >= rule_pages {
            self.rules_page = rule_pages - 1;
        }
    }

    fn content_hash(&self) -> u64 {
        let mut h = ContentHash::new();
        h.write_bool(self.visible);
        h.write_u32(match self.tab {
            DrawerTab::Session => 0,
            DrawerTab::Games => 1,
            DrawerTab::AiAndRules => 2,
        });
        h.write_u64(self.games_page as u64);
        h.write_u64(self.rules_page as u64);
        if let Ok(json) = serde_json::to_string(&self.snapshot) {
            h.write_str(&json);
        }
        if let Some(hov) = &self.hovered {
            h.write_str(&format!("{hov:?}"));
        }
        h.finish()
    }

    /// Returns the exact layout hit regions for the active tab (shared between hit-test and render).
    fn hit_regions(&self) -> Vec<HitRegion> {
        let mut out = Vec::new();
        out.push(HitRegion {
            id: DrawerHitId::Close,
            rect: close_rect(),
            action: LobbyDrawerAction::Close,
        });
        for tab in [DrawerTab::Session, DrawerTab::Games, DrawerTab::AiAndRules] {
            out.push(HitRegion {
                id: DrawerHitId::Tab(tab),
                rect: tab_rect(tab),
                action: LobbyDrawerAction::SelectTab { tab },
            });
        }

        match self.tab {
            DrawerTab::Session => {
                out.push(HitRegion {
                    id: DrawerHitId::CopyInvite,
                    rect: session_copy_rect(),
                    action: LobbyDrawerAction::CopyInviteLink,
                });
                out.push(HitRegion {
                    id: DrawerHitId::ResetInvite,
                    rect: session_reset_rect(),
                    action: LobbyDrawerAction::ResetInviteLink,
                });
                let next_layout = match self.snapshot.layout {
                    LobbyLayout::CoWatch => LobbyLayout::Conversational,
                    LobbyLayout::Conversational => LobbyLayout::CoWatch,
                };
                out.push(HitRegion {
                    id: DrawerHitId::LayoutToggle,
                    rect: session_row_rect(0),
                    action: LobbyDrawerAction::SetLayout { layout: next_layout },
                });
                out.push(HitRegion {
                    id: DrawerHitId::MuteToggle,
                    rect: session_row_rect(1),
                    action: LobbyDrawerAction::ToggleMute,
                });
                out.push(HitRegion {
                    id: DrawerHitId::ShareSteamUi,
                    rect: session_row_rect(2),
                    action: LobbyDrawerAction::ToggleShareSteamUi,
                });
                out.push(HitRegion {
                    id: DrawerHitId::Moonlight,
                    rect: session_row_rect(3),
                    action: LobbyDrawerAction::ToggleMoonlight,
                });
                out.push(HitRegion {
                    id: DrawerHitId::CylinderScreen,
                    rect: session_row_rect(4),
                    action: LobbyDrawerAction::ToggleCylinderScreen,
                });
            }
            DrawerTab::Games => {
                out.push(HitRegion {
                    id: DrawerHitId::GameTableToggle,
                    rect: games_table_rect(),
                    action: LobbyDrawerAction::ToggleGameTable,
                });
                let start = self.games_page * GAMES_PER_PAGE;
                for (row, game) in self
                    .snapshot
                    .games
                    .iter()
                    .skip(start)
                    .take(GAMES_PER_PAGE)
                    .enumerate()
                {
                    out.push(HitRegion {
                        id: DrawerHitId::GameCheckbox(game.app_id),
                        rect: game_row_rect(row),
                        action: LobbyDrawerAction::ToggleGameApproval {
                            app_id: game.app_id,
                            approved: !game.approved,
                        },
                    });
                }
                if page_count(self.snapshot.games.len(), GAMES_PER_PAGE) > 1 {
                    out.push(HitRegion {
                        id: DrawerHitId::GamesPrev,
                        rect: pager_prev_rect(),
                        action: LobbyDrawerAction::GamesPrevPage,
                    });
                    out.push(HitRegion {
                        id: DrawerHitId::GamesNext,
                        rect: pager_next_rect(),
                        action: LobbyDrawerAction::GamesNextPage,
                    });
                }
            }
            DrawerTab::AiAndRules => {
                out.push(HitRegion {
                    id: DrawerHitId::AgentToggle,
                    rect: ai_agent_toggle_rect(),
                    action: LobbyDrawerAction::ToggleAgent,
                });
                out.push(HitRegion {
                    id: DrawerHitId::ClearWorld,
                    rect: ai_clear_world_rect(),
                    action: LobbyDrawerAction::ClearWorld,
                });
                let start = self.rules_page * RULES_PER_PAGE;
                for (row, rule) in self
                    .snapshot
                    .rule_sets
                    .iter()
                    .skip(start)
                    .take(RULES_PER_PAGE)
                    .enumerate()
                {
                    out.push(HitRegion {
                        id: DrawerHitId::StopRule(rule.owner, rule.name.clone()),
                        rect: rule_stop_rect(row),
                        action: LobbyDrawerAction::StopRuleSet {
                            owner: rule.owner,
                            name: rule.name.clone(),
                        },
                    });
                }
                if page_count(self.snapshot.rule_sets.len(), RULES_PER_PAGE) > 1 {
                    out.push(HitRegion {
                        id: DrawerHitId::RulesPrev,
                        rect: pager_prev_rect(),
                        action: LobbyDrawerAction::RulesPrevPage,
                    });
                    out.push(HitRegion {
                        id: DrawerHitId::RulesNext,
                        rect: pager_next_rect(),
                        action: LobbyDrawerAction::RulesNextPage,
                    });
                }
            }
        }
        out
    }

    /// Renders unconditionally and updates the dirty tracker.
    pub fn render(&mut self) -> Result<RenderedSurface> {
        let hash = self.content_hash();
        let mut c = Canvas::new(DRAWER_CANVAS_W, DRAWER_CANVAS_H)?;
        // Outer rounded card.
        c.fill_rounded_rect(
            Rect::new(2.0, 2.0, DRAWER_CANVAS_W as f32 - 4.0, DRAWER_CANVAS_H as f32 - 4.0),
            28.0,
            UiColor::rgba(10, 18, 30, 245),
        );
        c.stroke_rounded_rect(
            Rect::new(2.0, 2.0, DRAWER_CANVAS_W as f32 - 4.0, DRAWER_CANVAS_H as f32 - 4.0),
            28.0,
            UiColor::rgba(125, 211, 252, 145),
            3.0,
        );

        self.draw_header(&mut c);
        self.draw_tabs(&mut c);
        match self.tab {
            DrawerTab::Session => self.draw_session_tab(&mut c)?,
            DrawerTab::Games => self.draw_games_tab(&mut c),
            DrawerTab::AiAndRules => self.draw_ai_tab(&mut c),
        }

        self.dirty.mark_clean(hash);
        Ok(RenderedSurface {
            width: DRAWER_CANVAS_W,
            height: DRAWER_CANVAS_H,
            rgba8: c.into_rgba8(),
            content_hash: hash,
        })
    }

    /// Renders only if tab, paging, hover, or snapshot changed since the last render.
    pub fn render_if_dirty(&mut self) -> Result<Option<RenderedSurface>> {
        let hash = self.content_hash();
        if !self.dirty.is_dirty(hash) {
            return Ok(None);
        }
        Ok(Some(self.render()?))
    }

    fn draw_header(&self, c: &mut Canvas) {
        c.draw_text(
            "Lobby & Settings",
            PAD,
            HEADER_H * 0.5,
            34.0,
            FontWeight::Bold,
            UiColor::from_hex(0xeaf3fc, 255),
            TextAlign::Left,
            TextBaseline::Middle,
        );
        let status = format!("{}  •  {}", self.snapshot.role, self.snapshot.connection_status);
        c.draw_text_max_width(
            &status,
            DRAWER_CANVAS_W as f32 - 120.0,
            HEADER_H * 0.5,
            24.0,
            540.0,
            FontWeight::Regular,
            UiColor::rgba(186, 212, 238, 230),
            TextAlign::Right,
            TextBaseline::Middle,
        );
        let cr = close_rect();
        let hovered = self.hovered == Some(DrawerHitId::Close);
        c.fill_rounded_rect(
            cr,
            14.0,
            UiColor::from_hex(if hovered { 0x7f1d1d } else { 0x1e293b }, 255),
        );
        if hovered {
            c.stroke_rounded_rect(cr, 14.0, UiColor::WHITE, 3.0);
        }
        let (cx, cy) = cr.center();
        c.draw_text(
            "×",
            cx,
            cy - 1.0,
            36.0,
            FontWeight::Bold,
            UiColor::from_hex(0xf8fafc, 255),
            TextAlign::Center,
            TextBaseline::Middle,
        );
    }

    fn draw_tabs(&self, c: &mut Canvas) {
        let defs = [
            (DrawerTab::Session, "Session"),
            (DrawerTab::Games, "Games"),
            (DrawerTab::AiAndRules, "AI & Rules"),
        ];
        for (tab, label) in defs {
            let r = tab_rect(tab);
            let active = self.tab == tab;
            let hovered = self.hovered == Some(DrawerHitId::Tab(tab));
            let fill = if active {
                0x0c4a6e
            } else if hovered {
                0x24405c
            } else {
                0x152438
            };
            c.fill_rounded_rect(r, 16.0, UiColor::from_hex(fill, 255));
            if active || hovered {
                c.stroke_rounded_rect(
                    r,
                    16.0,
                    if hovered {
                        UiColor::WHITE
                    } else {
                        UiColor::from_hex(0x38bdf8, 255)
                    },
                    if hovered { 4.0 } else { 3.0 },
                );
            }
            let (cx, cy) = r.center();
            c.draw_text(
                label,
                cx,
                cy,
                26.0,
                FontWeight::Bold,
                UiColor::from_hex(0xeaf3fc, 255),
                TextAlign::Center,
                TextBaseline::Middle,
            );
        }
    }

    fn draw_session_tab(&self, c: &mut Canvas) -> Result<()> {
        // Left column: Invite link + QR card.
        let card = Rect::new(PAD, CONTENT_Y, 476.0, 628.0);
        c.fill_rounded_rect(card, 20.0, UiColor::from_hex(0x111f33, 255));
        c.draw_text(
            "Invite Link",
            card.x + 24.0,
            card.y + 38.0,
            26.0,
            FontWeight::Bold,
            UiColor::from_hex(0xeaf3fc, 255),
            TextAlign::Left,
            TextBaseline::Middle,
        );

        let qr_rect = Rect::new(card.x + 68.0, card.y + 72.0, 340.0, 340.0);
        if self.snapshot.invite_link.trim().is_empty() {
            c.fill_rounded_rect(qr_rect, 16.0, UiColor::from_hex(0x1e293b, 255));
            let (cx, cy) = qr_rect.center();
            c.draw_text(
                "No invite link yet",
                cx,
                cy,
                22.0,
                FontWeight::Regular,
                UiColor::rgba(148, 163, 184, 255),
                TextAlign::Center,
                TextBaseline::Middle,
            );
        } else {
            c.draw_qr_code(
                &self.snapshot.invite_link,
                qr_rect,
                2,
                UiColor::from_hex(0x0b1220, 255),
                UiColor::WHITE,
            )?;
        }

        let link_text = if self.snapshot.invite_link.is_empty() {
            "—"
        } else {
            &self.snapshot.invite_link
        };
        c.draw_text_max_width(
            link_text,
            card.x + 24.0,
            card.y + 448.0,
            18.0,
            card.w - 48.0,
            FontWeight::Regular,
            UiColor::rgba(186, 212, 238, 235),
            TextAlign::Left,
            TextBaseline::Middle,
        );

        let copy_r = session_copy_rect();
        draw_button(
            c,
            copy_r,
            "Copy Link",
            0x0c4a6e,
            self.hovered == Some(DrawerHitId::CopyInvite),
        );
        let reset_r = session_reset_rect();
        draw_button(
            c,
            reset_r,
            "Reset Link",
            0x334155,
            self.hovered == Some(DrawerHitId::ResetInvite),
        );

        // Peer summary line at bottom of left card.
        let peers = format!(
            "You: {}   •   Peer: {}",
            self.snapshot.display_name, self.snapshot.remote_display_name
        );
        c.draw_text_max_width(
            &peers,
            card.x + 24.0,
            card.y + 586.0,
            20.0,
            card.w - 48.0,
            FontWeight::Regular,
            UiColor::rgba(148, 163, 184, 255),
            TextAlign::Left,
            TextBaseline::Middle,
        );

        // Right column: Controls.
        let layout_val = match self.snapshot.layout {
            LobbyLayout::CoWatch => "Co-Watch",
            LobbyLayout::Conversational => "Conversational",
        };
        draw_setting_row(
            c,
            session_row_rect(0),
            "Lobby Layout",
            layout_val,
            None,
            self.hovered == Some(DrawerHitId::LayoutToggle),
        );
        let mute_detail = if self.snapshot.handoff_active {
            self.snapshot
                .handoff_reason
                .as_deref()
                .unwrap_or("Paused for game voice")
        } else if self.snapshot.mic_muted {
            "Muted"
        } else {
            "Live"
        };
        draw_setting_row(
            c,
            session_row_rect(1),
            "Microphone",
            mute_detail,
            Some(!self.snapshot.mic_muted && !self.snapshot.handoff_active),
            self.hovered == Some(DrawerHitId::MuteToggle),
        );
        draw_setting_row(
            c,
            session_row_rect(2),
            "Share Steam UI",
            if self.snapshot.share_steam_ui { "On" } else { "Off" },
            Some(self.snapshot.share_steam_ui),
            self.hovered == Some(DrawerHitId::ShareSteamUi),
        );
        draw_setting_row(
            c,
            session_row_rect(3),
            "Moonlight Stream",
            if self.snapshot.moonlight_active { "On" } else { "Off" },
            Some(self.snapshot.moonlight_active),
            self.hovered == Some(DrawerHitId::Moonlight),
        );
        draw_setting_row(
            c,
            session_row_rect(4),
            "Cylinder Screen",
            if self.snapshot.cylinder_screen { "Curved" } else { "Flat" },
            Some(self.snapshot.cylinder_screen),
            self.hovered == Some(DrawerHitId::CylinderScreen),
        );

        if self.snapshot.handoff_active {
            let banner = Rect::new(536.0, 692.0, 712.0, 64.0);
            c.fill_rounded_rect(banner, 14.0, UiColor::rgba(146, 64, 14, 210));
            let reason = self
                .snapshot
                .handoff_reason
                .as_deref()
                .unwrap_or("External game voice active — mic handed off");
            c.draw_text_max_width(
                reason,
                banner.x + 24.0,
                banner.y + 32.0,
                22.0,
                banner.w - 48.0,
                FontWeight::Bold,
                UiColor::from_hex(0xfef3c7, 255),
                TextAlign::Left,
                TextBaseline::Middle,
            );
        }
        Ok(())
    }

    fn draw_games_tab(&self, c: &mut Canvas) {
        draw_setting_row(
            c,
            games_table_rect(),
            "Game Table in Room",
            if self.snapshot.game_table_enabled { "Shown" } else { "Hidden" },
            Some(self.snapshot.game_table_enabled),
            self.hovered == Some(DrawerHitId::GameTableToggle),
        );

        let approved_count = self.snapshot.games.iter().filter(|g| g.approved).count();
        let header = format!(
            "Shared VR Games  ({approved_count} / {} approved)",
            self.snapshot.games.len()
        );
        c.draw_text(
            &header,
            PAD + 4.0,
            CONTENT_Y + 104.0,
            24.0,
            FontWeight::Bold,
            UiColor::rgba(186, 212, 238, 240),
            TextAlign::Left,
            TextBaseline::Middle,
        );

        if self.snapshot.games.is_empty() {
            let empty = Rect::new(PAD, CONTENT_Y + 132.0, DRAWER_CANVAS_W as f32 - 2.0 * PAD, 120.0);
            c.fill_rounded_rect(empty, 16.0, UiColor::from_hex(0x111f33, 255));
            let (cx, cy) = empty.center();
            c.draw_text(
                "No games scanned yet.",
                cx,
                cy,
                24.0,
                FontWeight::Regular,
                UiColor::rgba(148, 163, 184, 255),
                TextAlign::Center,
                TextBaseline::Middle,
            );
            return;
        }

        let start = self.games_page * GAMES_PER_PAGE;
        for (row, game) in self
            .snapshot
            .games
            .iter()
            .skip(start)
            .take(GAMES_PER_PAGE)
            .enumerate()
        {
            let r = game_row_rect(row);
            let hovered = self.hovered == Some(DrawerHitId::GameCheckbox(game.app_id));
            c.fill_rounded_rect(
                r,
                14.0,
                UiColor::from_hex(if hovered { 0x24405c } else { 0x152438 }, 255),
            );
            if hovered {
                c.stroke_rounded_rect(r, 14.0, UiColor::WHITE, 4.0);
            }
            let cb = Rect::new(r.x + 20.0, r.y + (r.h - 34.0) * 0.5, 34.0, 34.0);
            c.fill_rounded_rect(
                cb,
                8.0,
                UiColor::from_hex(if game.approved { 0x10b981 } else { 0x334155 }, 255),
            );
            if game.approved {
                let (cx, cy) = cb.center();
                c.draw_text(
                    "✓",
                    cx,
                    cy,
                    24.0,
                    FontWeight::Bold,
                    UiColor::WHITE,
                    TextAlign::Center,
                    TextBaseline::Middle,
                );
            }
            c.draw_text_max_width(
                &game.name,
                cb.x + cb.w + 20.0,
                r.y + r.h * 0.5,
                24.0,
                r.w - 230.0,
                FontWeight::Bold,
                UiColor::from_hex(0xeaf3fc, 255),
                TextAlign::Left,
                TextBaseline::Middle,
            );
            c.draw_text(
                &format!("App {}", game.app_id),
                r.x + r.w - 24.0,
                r.y + r.h * 0.5,
                20.0,
                FontWeight::Regular,
                UiColor::rgba(148, 163, 184, 235),
                TextAlign::Right,
                TextBaseline::Middle,
            );
        }

        let total_pages = page_count(self.snapshot.games.len(), GAMES_PER_PAGE);
        if total_pages > 1 {
            self.draw_pager(
                c,
                self.games_page,
                total_pages,
                self.hovered == Some(DrawerHitId::GamesPrev),
                self.hovered == Some(DrawerHitId::GamesNext),
            );
        }
    }

    fn draw_ai_tab(&self, c: &mut Canvas) {
        draw_setting_row(
            c,
            ai_agent_toggle_rect(),
            "AI Agent",
            if self.snapshot.agent_enabled { "Enabled" } else { "Off" },
            Some(self.snapshot.agent_enabled),
            self.hovered == Some(DrawerHitId::AgentToggle),
        );

        let info_rect = Rect::new(560.0, CONTENT_Y, 688.0, 84.0);
        c.fill_rounded_rect(info_rect, 16.0, UiColor::from_hex(0x111f33, 255));
        c.draw_text_max_width(
            &format!("Bridge: {}", self.snapshot.bridge_status),
            info_rect.x + 24.0,
            info_rect.y + 42.0,
            24.0,
            430.0,
            FontWeight::Bold,
            UiColor::from_hex(0xeaf3fc, 255),
            TextAlign::Left,
            TextBaseline::Middle,
        );
        c.draw_text(
            &format!("Shots: {}", self.snapshot.screenshot_count),
            info_rect.x + info_rect.w - 24.0,
            info_rect.y + 42.0,
            24.0,
            FontWeight::Bold,
            UiColor::from_hex(0x38bdf8, 255),
            TextAlign::Right,
            TextBaseline::Middle,
        );

        c.draw_text(
            &format!("Running Rule Sets ({})", self.snapshot.rule_sets.len()),
            PAD + 4.0,
            CONTENT_Y + 120.0,
            24.0,
            FontWeight::Bold,
            UiColor::rgba(186, 212, 238, 240),
            TextAlign::Left,
            TextBaseline::Middle,
        );
        draw_button(
            c,
            ai_clear_world_rect(),
            "Clear World",
            0x991b1b,
            self.hovered == Some(DrawerHitId::ClearWorld),
        );

        if self.snapshot.rule_sets.is_empty() {
            let empty = Rect::new(PAD, CONTENT_Y + 158.0, DRAWER_CANVAS_W as f32 - 2.0 * PAD, 110.0);
            c.fill_rounded_rect(empty, 16.0, UiColor::from_hex(0x111f33, 255));
            let (cx, cy) = empty.center();
            c.draw_text(
                "No active rule sets.",
                cx,
                cy,
                24.0,
                FontWeight::Regular,
                UiColor::rgba(148, 163, 184, 255),
                TextAlign::Center,
                TextBaseline::Middle,
            );
            return;
        }

        let start = self.rules_page * RULES_PER_PAGE;
        for (row, rule) in self
            .snapshot
            .rule_sets
            .iter()
            .skip(start)
            .take(RULES_PER_PAGE)
            .enumerate()
        {
            let r = rule_row_rect(row);
            c.fill_rounded_rect(r, 14.0, UiColor::from_hex(0x152438, 255));
            let owner_badge = match rule.owner {
                RuleSetOwner::Local => ("LOCAL", 0x0ea5e9),
                RuleSetOwner::Friend => ("FRIEND", 0xa855f7),
            };
            let badge_r = Rect::new(r.x + 18.0, r.y + (r.h - 36.0) * 0.5, 108.0, 36.0);
            c.fill_rounded_rect(badge_r, 10.0, UiColor::from_hex(owner_badge.1, 255));
            let (bx, by) = badge_r.center();
            c.draw_text(
                owner_badge.0,
                bx,
                by,
                18.0,
                FontWeight::Bold,
                UiColor::WHITE,
                TextAlign::Center,
                TextBaseline::Middle,
            );

            let title = format!("{}  ({})", rule.name, rule.kind);
            c.draw_text_max_width(
                &title,
                badge_r.x + badge_r.w + 20.0,
                r.y + r.h * 0.36,
                24.0,
                r.w - 310.0,
                FontWeight::Bold,
                UiColor::from_hex(0xeaf3fc, 255),
                TextAlign::Left,
                TextBaseline::Middle,
            );
            c.draw_text_max_width(
                &rule.status,
                badge_r.x + badge_r.w + 20.0,
                r.y + r.h * 0.72,
                19.0,
                r.w - 310.0,
                FontWeight::Regular,
                UiColor::rgba(148, 163, 184, 240),
                TextAlign::Left,
                TextBaseline::Middle,
            );

            let stop_r = rule_stop_rect(row);
            let hovered =
                self.hovered == Some(DrawerHitId::StopRule(rule.owner, rule.name.clone()));
            draw_button(c, stop_r, "Stop", 0xb91c1c, hovered);
        }

        let total_pages = page_count(self.snapshot.rule_sets.len(), RULES_PER_PAGE);
        if total_pages > 1 {
            self.draw_pager(
                c,
                self.rules_page,
                total_pages,
                self.hovered == Some(DrawerHitId::RulesPrev),
                self.hovered == Some(DrawerHitId::RulesNext),
            );
        }
    }

    fn draw_pager(&self, c: &mut Canvas, page: usize, total: usize, prev_hov: bool, next_hov: bool) {
        draw_button(c, pager_prev_rect(), "◀ Prev", 0x1e293b, prev_hov);
        draw_button(c, pager_next_rect(), "Next ▶", 0x1e293b, next_hov);
        c.draw_text(
            &format!("Page {} / {total}", page + 1),
            DRAWER_CANVAS_W as f32 * 0.5,
            pager_prev_rect().center().1,
            24.0,
            FontWeight::Bold,
            UiColor::rgba(186, 212, 238, 240),
            TextAlign::Center,
            TextBaseline::Middle,
        );
    }
}

fn page_count(items: usize, per_page: usize) -> usize {
    if items == 0 {
        1
    } else {
        items.div_ceil(per_page)
    }
}

fn close_rect() -> Rect {
    Rect::new(DRAWER_CANVAS_W as f32 - PAD - 56.0, 14.0, 56.0, 56.0)
}

fn tab_rect(tab: DrawerTab) -> Rect {
    let total_w = DRAWER_CANVAS_W as f32 - 2.0 * PAD;
    let gap = 16.0;
    let w = (total_w - 2.0 * gap) / 3.0;
    let idx = match tab {
        DrawerTab::Session => 0.0,
        DrawerTab::Games => 1.0,
        DrawerTab::AiAndRules => 2.0,
    };
    Rect::new(PAD + idx * (w + gap), TAB_Y, w, TAB_H)
}

fn session_copy_rect() -> Rect {
    Rect::new(PAD + 24.0, CONTENT_Y + 486.0, 204.0, 62.0)
}

fn session_reset_rect() -> Rect {
    Rect::new(PAD + 248.0, CONTENT_Y + 486.0, 204.0, 62.0)
}

fn session_row_rect(row: usize) -> Rect {
    Rect::new(536.0, CONTENT_Y + row as f32 * 98.0, 712.0, 82.0)
}

fn games_table_rect() -> Rect {
    Rect::new(PAD, CONTENT_Y, DRAWER_CANVAS_W as f32 - 2.0 * PAD, 76.0)
}

fn game_row_rect(row: usize) -> Rect {
    Rect::new(PAD, CONTENT_Y + 132.0 + row as f32 * 64.0, DRAWER_CANVAS_W as f32 - 2.0 * PAD, 54.0)
}

fn ai_agent_toggle_rect() -> Rect {
    Rect::new(PAD, CONTENT_Y, 504.0, 84.0)
}

fn ai_clear_world_rect() -> Rect {
    Rect::new(DRAWER_CANVAS_W as f32 - PAD - 220.0, CONTENT_Y + 96.0, 220.0, 50.0)
}

fn rule_row_rect(row: usize) -> Rect {
    Rect::new(PAD, CONTENT_Y + 158.0 + row as f32 * 82.0, DRAWER_CANVAS_W as f32 - 2.0 * PAD, 70.0)
}

fn rule_stop_rect(row: usize) -> Rect {
    let r = rule_row_rect(row);
    Rect::new(r.x + r.w - 134.0, r.y + 11.0, 116.0, 48.0)
}

fn pager_prev_rect() -> Rect {
    Rect::new(PAD, DRAWER_CANVAS_H as f32 - 76.0, 180.0, 52.0)
}

fn pager_next_rect() -> Rect {
    Rect::new(DRAWER_CANVAS_W as f32 - PAD - 180.0, DRAWER_CANVAS_H as f32 - 76.0, 180.0, 52.0)
}

fn draw_button(c: &mut Canvas, rect: Rect, label: &str, fill_hex: u32, hovered: bool) {
    c.fill_rounded_rect(
        rect,
        14.0,
        UiColor::from_hex(if hovered { 0x3b82f6 } else { fill_hex }, 255),
    );
    if hovered {
        c.stroke_rounded_rect(rect, 14.0, UiColor::WHITE, 4.0);
    }
    let (cx, cy) = rect.center();
    c.draw_text_max_width(
        label,
        cx,
        cy,
        24.0,
        rect.w - 20.0,
        FontWeight::Bold,
        UiColor::WHITE,
        TextAlign::Center,
        TextBaseline::Middle,
    );
}

fn draw_setting_row(
    c: &mut Canvas,
    rect: Rect,
    label: &str,
    value: &str,
    toggle_on: Option<bool>,
    hovered: bool,
) {
    c.fill_rounded_rect(
        rect,
        16.0,
        UiColor::from_hex(if hovered { 0x24405c } else { 0x152438 }, 255),
    );
    if hovered {
        c.stroke_rounded_rect(rect, 16.0, UiColor::WHITE, 4.0);
    }
    let cy = rect.y + rect.h * 0.5;
    c.draw_text_max_width(
        label,
        rect.x + 24.0,
        cy,
        26.0,
        rect.w * 0.56,
        FontWeight::Bold,
        UiColor::from_hex(0xeaf3fc, 255),
        TextAlign::Left,
        TextBaseline::Middle,
    );

    if let Some(on) = toggle_on {
        let pill = Rect::new(rect.x + rect.w - 106.0, cy - 20.0, 82.0, 40.0);
        c.fill_pill(pill, UiColor::from_hex(if on { 0x34d399 } else { 0x475569 }, 255));
        let kx = pill.x + if on { 62.0 } else { 20.0 };
        c.fill_circle(kx, cy, 15.0, UiColor::WHITE);
        c.draw_text_max_width(
            value,
            pill.x - 16.0,
            cy,
            22.0,
            rect.w * 0.32,
            FontWeight::Regular,
            UiColor::rgba(186, 212, 238, 240),
            TextAlign::Right,
            TextBaseline::Middle,
        );
    } else {
        c.draw_text_max_width(
            value,
            rect.x + rect.w - 24.0,
            cy,
            24.0,
            rect.w * 0.38,
            FontWeight::Bold,
            UiColor::from_hex(0x38bdf8, 255),
            TextAlign::Right,
            TextBaseline::Middle,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_snapshot() -> LobbyDrawerSnapshot {
        let mut games = Vec::new();
        for i in 0..10u32 {
            games.push(DrawerGameItem {
                app_id: 1000 + i,
                name: format!("VR Game {i}"),
                approved: i % 2 == 0,
            });
        }
        LobbyDrawerSnapshot {
            connection_status: "Connected".to_string(),
            role: "Host".to_string(),
            display_name: "Alice".to_string(),
            remote_display_name: "Bob".to_string(),
            invite_link: "https://example.invalid/#join=tc123456".to_string(),
            layout: LobbyLayout::CoWatch,
            mic_muted: false,
            handoff_active: true,
            handoff_reason: Some("Playing Beat Saber".to_string()),
            share_steam_ui: true,
            moonlight_active: false,
            cylinder_screen: true,
            game_table_enabled: true,
            games,
            agent_enabled: true,
            bridge_status: "Connected (local)".to_string(),
            screenshot_count: 4,
            rule_sets: vec![
                DrawerRuleSetItem {
                    name: "bowling".to_string(),
                    kind: "table".to_string(),
                    owner: RuleSetOwner::Local,
                    status: "Running (12 rules)".to_string(),
                },
                DrawerRuleSetItem {
                    name: "orbit".to_string(),
                    kind: "script".to_string(),
                    owner: RuleSetOwner::Friend,
                    status: "Running (30 Hz)".to_string(),
                },
            ],
        }
    }

    #[test]
    fn session_tab_renders_qr_and_hit_tests_controls() {
        let mut drawer = LobbyDrawer::new(sample_snapshot());
        drawer.open_in_front_of(Vec3::new(0.0, 1.6, 0.0), Vec3::NEG_Z);
        assert!(drawer.visible());

        let surf = drawer.render().unwrap();
        assert_eq!(surf.width, DRAWER_CANVAS_W);
        assert_eq!(surf.height, DRAWER_CANVAS_H);
        assert!(drawer.render_if_dirty().unwrap().is_none());

        // Check layout toggle hit via ray.
        let r = session_row_rect(0);
        let (cx, cy) = r.center();
        let u = cx / DRAWER_CANVAS_W as f32;
        let v = cy / DRAWER_CANVAS_H as f32;
        assert_eq!(drawer.aim_uv(u, v), Some(DrawerHitId::LayoutToggle));
        assert_eq!(
            drawer.press(),
            Some(LobbyDrawerAction::SetLayout {
                layout: LobbyLayout::Conversational
            })
        );
    }

    #[test]
    fn games_tab_paging_and_approval_checkboxes_work() {
        let mut drawer = LobbyDrawer::new(sample_snapshot());
        drawer.set_tab(DrawerTab::Games);
        assert!(drawer.render().is_ok());

        let (nx, ny) = pager_next_rect().center();
        drawer.aim_uv(nx / DRAWER_CANVAS_W as f32, ny / DRAWER_CANVAS_H as f32);
        assert_eq!(drawer.press(), Some(LobbyDrawerAction::GamesNextPage));

        // Page 2 starts at index 7 (app_id 1007, approved=false -> toggles to true).
        let (gx, gy) = game_row_rect(0).center();
        drawer.aim_uv(gx / DRAWER_CANVAS_W as f32, gy / DRAWER_CANVAS_H as f32);
        assert_eq!(
            drawer.press(),
            Some(LobbyDrawerAction::ToggleGameApproval {
                app_id: 1007,
                approved: true
            })
        );
    }

    #[test]
    fn ai_tab_stop_buttons_and_clear_world_and_json_roundtrip() {
        let snap = sample_snapshot();
        let json = snap.to_json().unwrap();
        assert_eq!(LobbyDrawerSnapshot::from_json(&json).unwrap(), snap);

        let mut drawer = LobbyDrawer::new(snap);
        drawer.set_tab(DrawerTab::AiAndRules);
        assert!(drawer.render().is_ok());

        // Stop friend rule set (row 1).
        let (sx, sy) = rule_stop_rect(1).center();
        drawer.aim_uv(sx / DRAWER_CANVAS_W as f32, sy / DRAWER_CANVAS_H as f32);
        let action = drawer.press().unwrap();
        assert_eq!(
            action,
            LobbyDrawerAction::StopRuleSet {
                owner: RuleSetOwner::Friend,
                name: "orbit".to_string()
            }
        );
        let action_json = action.to_json().unwrap();
        assert_eq!(LobbyDrawerAction::from_json(&action_json).unwrap(), action);

        let (cx, cy) = ai_clear_world_rect().center();
        drawer.aim_uv(cx / DRAWER_CANVAS_W as f32, cy / DRAWER_CANVAS_H as f32);
        assert_eq!(drawer.press(), Some(LobbyDrawerAction::ClearWorld));
    }
}
