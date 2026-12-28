//! Game Shelf rule book, SteamOS library scanner, cover art encoder, and renderer-agnostic GameDesk.

pub mod desk;
pub mod library;
pub mod steamos;

pub use desk::{
    BoxInstance, CartridgeInstance, DeskEvent, DeskSnapshot, GameDesk, PagerQuad, PlateQuad,
    PointerSourceId, PressOutcome, RackStep, TvQuad,
};
pub use library::{
    carry_over_choices, cart_key, describe_tv, is_program_id, is_valid_app_id, layout_shelf,
    ownership, parse_choices, sanitize_games, serialize_choices, split_by_choice, CartFocus,
    CartRef, CartState, CartridgeState, ConsoleCart, ConsoleFlow, GameEntry, Hand, Ownership,
    ShelfChoices, ShelfEntry, ShelfSplit, TvInput, TvState, TvTone, WireHandSide, FIRST_PROGRAM_ID,
    LAUNCH_COUNTDOWN_MS, MAX_APP_ID, MAX_GAME_NAME_LENGTH, MAX_LIBRARY_GAMES, RACK_PAGE_SIZE,
};
pub use steamos::{
    add_local_program, build_launch_command, default_choices_path, default_steam_root,
    derive_program_id, encode_cover_bytes_b64, encode_cover_thumbnail, find_cover_art,
    load_choices, load_cover_art_b64, normalize_program_name, parse_vdf, save_choices,
    scan_steam_library, steam_library_dirs, LaunchCommand, LocalProgram, SteamScanConfig,
    SteamScanResult, VdfSection, VdfValue,
};
