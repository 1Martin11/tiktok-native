use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use crate::download::{self, DownloadJob};
use crate::AppState;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadRequest {
    pub url: String,
    pub id: String,
    pub author: Option<String>,
    /// User-Agent of the webview so the CDN request matches the signature.
    #[serde(default)]
    pub user_agent: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiState {
    pub version: String,
    pub always_on_top: bool,
    pub mini_player: bool,
    pub downloads_dir: String,
}

/// Starts downloading the current video.
#[tauri::command]
pub async fn ttn_download(
    app: AppHandle,
    state: State<'_, AppState>,
    req: DownloadRequest,
) -> Result<u64, String> {
    if !download::url_allowed(&req.url) {
        return Err("URL is not from the TikTok CDN".to_string());
    }
    if req.id.is_empty() || req.id.len() > 32 || !req.id.chars().all(|c| c.is_ascii_alphanumeric())
    {
        return Err("Invalid video id".to_string());
    }

    let job = {
        let mut downloads = state.downloads.lock().unwrap();
        let job = downloads.iter().map(|j| j.job).max().unwrap_or(0) + 1;
        downloads.push(DownloadJob {
            job,
            id: req.id.clone(),
            file: download::file_name(req.author.as_deref(), &req.id),
            state: "running".to_string(),
            received: 0,
            total: 0,
            error: None,
        });
        job
    };

    // Pass the webview's session cookies along – the CDN URLs are bound to them.
    let cookies = app
        .get_webview_window(crate::MAIN_WINDOW)
        .and_then(|window| window.cookies().ok())
        .map(|cookies| {
            cookies
                .iter()
                .map(|cookie| format!("{}={}", cookie.name(), cookie.value()))
                .collect::<Vec<_>>()
                .join("; ")
        })
        .unwrap_or_default();

    let user_agent = req.user_agent.clone();
    tauri::async_runtime::spawn(download::run(app.clone(), job, req, cookies, user_agent));
    Ok(job)
}

/// Current state of all downloads (polled by the HUD).
#[tauri::command]
pub fn ttn_downloads(state: State<'_, AppState>) -> Vec<DownloadJob> {
    state.downloads.lock().unwrap().clone()
}

/// State for the HUD (version, window flags, download folder).
#[tauri::command]
pub fn ttn_get_state(app: AppHandle, state: State<'_, AppState>) -> UiState {
    let settings = state.settings.lock().unwrap().clone();
    UiState {
        version: app.package_info().version.to_string(),
        always_on_top: settings.always_on_top,
        mini_player: settings.mini_player,
        downloads_dir: app
            .path()
            .download_dir()
            .map(|dir| dir.join("TikTokNative").display().to_string())
            .unwrap_or_default(),
    }
}

#[tauri::command]
pub fn ttn_set_always_on_top(app: AppHandle, on: bool) -> Result<(), String> {
    crate::window::set_always_on_top(&app, on).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn ttn_set_mini_player(app: AppHandle, on: bool) -> Result<(), String> {
    crate::window::set_mini_player(&app, on).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn ttn_open_devtools(app: AppHandle) {
    if let Some(window) = app.get_webview_window(crate::MAIN_WINDOW) {
        window.open_devtools();
    }
}

/// State from the enhancer so the tray check marks stay in sync.
#[derive(Debug, Clone, Deserialize)]
pub struct EnhancerState {
    pub doomscroll: bool,
}

#[tauri::command]
pub fn ttn_sync(app: AppHandle, state: EnhancerState) {
    crate::tray::sync_doomscroll(&app, state.doomscroll);
}

/// Accepts log lines from the enhancer script (max. 20 lines of 400 characters).
#[tauri::command]
pub fn ttn_log(app: AppHandle, lines: Vec<String>) {
    use std::io::Write;

    let Ok(dir) = app.path().app_log_dir() else {
        return;
    };
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let mut text = String::new();
    for line in lines.iter().take(20) {
        text.extend(line.chars().take(400));
        text.push('\n');
    }
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("enhancer.log"))
    {
        let _ = file.write_all(text.as_bytes());
    }
}

#[tauri::command]
pub fn ttn_quit(app: AppHandle) {
    app.state::<AppState>()
        .quitting
        .store(true, std::sync::atomic::Ordering::SeqCst);
    app.exit(0);
}
