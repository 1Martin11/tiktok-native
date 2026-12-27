use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

/// Window and behaviour settings (Rust side).
/// Feature settings (DoomScroll, speed …) live in the webview's localStorage.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub width: f64,
    pub height: f64,
    pub always_on_top: bool,
    pub mini_player: bool,
    pub close_to_tray: bool,
    /// Window size before entering the mini player, restored when switching back.
    pub restore_width: Option<f64>,
    pub restore_height: Option<f64>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            width: 1180.0,
            height: 820.0,
            always_on_top: false,
            mini_player: false,
            close_to_tray: true,
            restore_width: None,
            restore_height: None,
        }
    }
}

impl Settings {
    fn file(app: &AppHandle) -> Option<PathBuf> {
        app.path()
            .app_config_dir()
            .ok()
            .map(|dir| dir.join("settings.json"))
    }

    pub fn load(app: &AppHandle) -> Self {
        Self::file(app)
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default()
    }

    pub fn save(&self, app: &AppHandle) {
        let Some(path) = Self::file(app) else { return };
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(text) = serde_json::to_string_pretty(self) {
            let _ = std::fs::write(path, text);
        }
    }
}
