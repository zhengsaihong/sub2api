#![cfg_attr(windows, windows_subsystem = "windows")]
mod config;
#[cfg(windows)]
mod ui;

#[cfg(windows)]
fn main() {
    ui::run();
}
