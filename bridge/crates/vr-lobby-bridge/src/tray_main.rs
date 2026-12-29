//! `vr-lobby-bridge-tray`: `vr-lobby-bridge tray` in a program that Windows gives no console.
#![cfg_attr(windows, windows_subsystem = "windows")]

fn main() -> std::process::ExitCode {
    vr_lobby_bridge::cli::tray_main()
}
