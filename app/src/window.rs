use std::sync::atomic::Ordering;

use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, Window, WindowEvent};

use crate::{AppState, MAIN_WINDOW};

/// The client's start page.
const START_URL: &str = "https://www.tiktok.com/foryou";

#[cfg(test)]
mod tests {
    use super::is_tiktok_url;

    #[test]
    fn only_https_tiktok_hosts_start_allowed() {
        assert!(is_tiktok_url("https://www.tiktok.com/friends"));
        assert!(is_tiktok_url("https://www.tiktok.com/messages?lang=de"));
        assert!(is_tiktok_url("https://tiktok.com/"));
        assert!(!is_tiktok_url("http://www.tiktok.com/friends"));
        assert!(!is_tiktok_url("https://www.tiktok.com.evil.example/"));
        assert!(!is_tiktok_url("https://example.com/"));
        assert!(!is_tiktok_url("javascript:alert(1)"));
        assert!(!is_tiktok_url("not a url"));
    }
}

/// Browser arguments for WebView2. `--soft-decode` disables hardware decode:
/// that lowers GPU process memory noticeably at a small CPU cost.
fn browser_args(soft_decode: bool) -> String {
    let mut args = String::from(
        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required",
    );
    if soft_decode {
        args.push_str(" --disable-accelerated-video-decode");
    }
    args
}

/// Only allow TikTok pages as start URL (CLI flag `--url`).
pub fn is_tiktok_url(raw: &str) -> bool {
    match raw.parse::<tauri::Url>() {
        Ok(url) => {
            url.scheme() == "https"
                && url
                    .host_str()
                    .is_some_and(|host| host == "tiktok.com" || host.ends_with(".tiktok.com"))
        }
        Err(_) => false,
    }
}
const ENHANCER_JS: &str = include_str!("../assets/enhancer.js");
const ENHANCER_CSS: &str = include_str!("../assets/enhancer.css");

/// Mini player size: 9:16.
const MINI_WIDTH: f64 = 405.0;
const MINI_HEIGHT: f64 = 720.0;

/// Builds the main window and prepends the enhancer script to every page.
pub fn create_main(app: &AppHandle) -> tauri::Result<()> {
    let settings = app.state::<AppState>().settings.lock().unwrap().clone();

    // Dedicated WebView2 data folder: login survives updates and restarts.
    let data_dir = app.path().app_local_data_dir()?.join("webview");
    std::fs::create_dir_all(&data_dir)?;

    // Prepend the CSS as a JSON literal so enhancer.js can use it without escaping.
    let css_literal = serde_json::to_string(ENHANCER_CSS).unwrap_or_else(|_| "\"\"".to_string());
    let launch = app.state::<AppState>().launch.clone();
    let init_script = format!(
        "window.__TTN_CSS = {css_literal};\nwindow.__TTN_DEBUG = {};\n{ENHANCER_JS}",
        launch.debug_log
    );

    let start_url = launch.start_url.as_deref().unwrap_or(START_URL);
    let window = WebviewWindowBuilder::new(
        app,
        MAIN_WINDOW,
        WebviewUrl::External(start_url.parse().expect("valid start URL")),
    )
    .title("TikTok Native")
    .inner_size(settings.width, settings.height)
    .min_inner_size(400.0, 640.0)
    .background_color(tauri::window::Color(11, 12, 16, 255))
    .data_directory(data_dir)
    // wry defaults (mini menu / SmartScreen off) + autoplay without a click.
    .additional_browser_args(&browser_args(launch.soft_decode))
    .initialization_script(&init_script)
    // Web navigation only; block app deep links (snssdk1128://, bytedance:// …).
    .on_navigation(|url| matches!(url.scheme(), "http" | "https" | "about"))
    .build()?;

    window.set_always_on_top(settings.always_on_top)?;
    place_on_primary_monitor(&window);
    Ok(())
}

/// Centres the window on the monitor containing (0,0) (usually the primary
/// screen). In multi-monitor setups Windows likes to place new windows outside
/// the visible area – `primary_monitor()` reports the monitor the window just
/// landed on (the wrong one).
fn place_on_primary_monitor(window: &tauri::WebviewWindow) {
    let (Ok(Some(monitor)), Ok(win_size)) =
        (window.monitor_from_point(0.0, 0.0), window.outer_size())
    else {
        return;
    };
    let origin = monitor.position();
    let screen = monitor.size();
    let spare_x = screen.width as i64 - win_size.width as i64;
    let spare_y = screen.height as i64 - win_size.height as i64;
    let x = origin.x + (spare_x.max(0) / 2) as i32;
    let y = origin.y + (spare_y.max(0) / 2) as i32;
    let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
}

/// Appends a line to the same log the enhancer writes via `ttn_log`.
/// Release builds have no console – this keeps Rust diagnostics in the file.
pub fn write_log(app: &AppHandle, line: &str) {
    use std::io::Write;

    let Ok(dir) = app.path().app_log_dir() else {
        return;
    };
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let seconds = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let clock = format!(
        "{:02}:{:02}:{:02}",
        (seconds / 3600) % 24,
        (seconds / 60) % 60,
        seconds % 60
    );
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("enhancer.log"))
    {
        let _ = writeln!(file, "[{clock}] {line}");
    }
}

/// Sends a command to the enhancer script in the page context.
pub fn eval_cmd(app: &AppHandle, cmd: &str) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        if let Ok(literal) = serde_json::to_string(cmd) {
            let _ = window.eval(format!("window.__TTN && window.__TTN.cmd({literal})"));
        }
    }
}

/// Brings the window back from tray/minimised state.
pub fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        let _ = window.eval("window.__TTN && window.__TTN.onWindowVisible()");
    }
}

/// Sets always-on-top and remembers it.
pub fn set_always_on_top(app: &AppHandle, on: bool) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        window.set_always_on_top(on)?;
    }
    let state = app.state::<AppState>();
    {
        let mut settings = state.settings.lock().unwrap();
        settings.always_on_top = on;
        settings.save(app);
    }
    crate::tray::sync_checks(app);
    Ok(())
}

/// Turns the mini player (9:16, always on top) on/off and remembers it.
pub fn set_mini_player(app: &AppHandle, on: bool) -> tauri::Result<()> {
    let Some(window) = app.get_webview_window(MAIN_WINDOW) else {
        return Ok(());
    };
    let state = app.state::<AppState>();

    if on {
        let (width, height) = {
            let settings = state.settings.lock().unwrap();
            (settings.width, settings.height)
        };
        {
            let mut settings = state.settings.lock().unwrap();
            settings.mini_player = true;
            settings.restore_width = Some(width);
            settings.restore_height = Some(height);
            settings.always_on_top = true;
        }
        window.set_size(tauri::LogicalSize::new(MINI_WIDTH, MINI_HEIGHT))?;
        window.set_always_on_top(true)?;
    } else {
        let (width, height) = {
            let mut settings = state.settings.lock().unwrap();
            settings.mini_player = false;
            let width = settings.restore_width.take().unwrap_or(settings.width);
            let height = settings.restore_height.take().unwrap_or(settings.height);
            settings.always_on_top = false;
            (width, height)
        };
        window.set_size(tauri::LogicalSize::new(width, height))?;
        window.set_always_on_top(false)?;
    }

    state.settings.lock().unwrap().save(app);
    crate::tray::sync_checks(app);
    Ok(())
}

/// Remembers the current window size for the next start.
fn remember_size(app: &AppHandle, window: &Window) {
    if let (Ok(size), Ok(scale)) = (window.inner_size(), window.scale_factor()) {
        if size.width == 0 || size.height == 0 {
            return;
        }
        let state = app.state::<AppState>();
        let mut settings = state.settings.lock().unwrap();
        if settings.mini_player {
            return;
        }
        settings.width = size.width as f64 / scale;
        settings.height = size.height as f64 / scale;
        settings.save(app);
    }
}

/// Window events: close → tray, minimise → pause video.
pub fn on_window_event(window: &Window, event: &WindowEvent) {
    let app = window.app_handle();
    let state = app.state::<AppState>();

    match event {
        WindowEvent::CloseRequested { api, .. } => {
            let close_to_tray = state.settings.lock().unwrap().close_to_tray;
            if close_to_tray && !state.quitting.load(Ordering::SeqCst) {
                api.prevent_close();
                remember_size(app, window);
                let _ = window.hide();
                eval_cmd(app, "pause");
            } else {
                remember_size(app, window);
            }
        }
        WindowEvent::Resized(_) => {
            let minimized = window.is_minimized().unwrap_or(false);
            if minimized {
                eval_cmd(app, "pause");
            } else {
                eval_cmd(app, "resume");
            }
        }
        _ => {}
    }
}
