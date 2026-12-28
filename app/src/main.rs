#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod download;
mod settings;
mod shortcuts;
mod tray;
mod window;

use std::sync::Mutex;

use tauri::Manager;

use crate::download::DownloadJob;
use crate::settings::Settings;
use crate::tray::TrayHandles;

/// Command line launch options.
#[derive(Debug, Default, Clone)]
pub struct LaunchOptions {
    /// `--debug-log`: writes enhancer diagnostics to the log.
    pub debug_log: bool,
    /// `--url <https://www.tiktok.com/…>`: alternative start page (e.g. /messages).
    pub start_url: Option<String>,
    /// `--soft-decode`: decode video in software (less GPU memory, more CPU).
    pub soft_decode: bool,
}

impl LaunchOptions {
    fn from_args<I: IntoIterator<Item = String>>(args: I) -> Self {
        let mut options = Self::default();
        let mut args = args.into_iter().skip(1);
        while let Some(arg) = args.next() {
            match arg.as_str() {
                "--debug-log" => options.debug_log = true,
                "--soft-decode" => options.soft_decode = true,
                "--url" => {
                    if let Some(url) = args.next() {
                        if crate::window::is_tiktok_url(&url) {
                            options.start_url = Some(url);
                        }
                    }
                }
                _ => {}
            }
        }
        options
    }
}

/// Label of the only webview window.
pub const MAIN_WINDOW: &str = "main";

/// Shared application state.
pub struct AppState {
    pub settings: Mutex<Settings>,
    pub downloads: Mutex<Vec<DownloadJob>>,
    pub tray: Mutex<Option<TrayHandles>>,
    pub launch: LaunchOptions,
}

fn main() {
    let launch = LaunchOptions::from_args(std::env::args());

    tauri::Builder::default()
        // Must be the first plugin: a second start only brings the running window to the front.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            window::show_main(app);
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(AppState {
            settings: Mutex::new(Settings::default()),
            downloads: Mutex::new(Vec::new()),
            tray: Mutex::new(None),
            launch,
        })
        .invoke_handler(tauri::generate_handler![
            commands::ttn_download,
            commands::ttn_downloads,
            commands::ttn_get_state,
            commands::ttn_set_always_on_top,
            commands::ttn_set_mini_player,
            commands::ttn_open_devtools,
            commands::ttn_log,
            commands::ttn_sync,
            commands::ttn_quit,
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            *handle.state::<AppState>().settings.lock().unwrap() = Settings::load(&handle);

            window::create_main(&handle)?;
            shortcuts::register(&handle);
            tray::create(&handle)?;
            Ok(())
        })
        .on_window_event(window::on_window_event)
        .run(tauri::generate_context!())
        .expect("TikTok Native failed to start");
}
