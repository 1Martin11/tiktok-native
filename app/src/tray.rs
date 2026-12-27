use tauri::menu::{CheckMenuItem, MenuBuilder, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};

use crate::AppState;

/// Menu handles whose check marks we update at runtime.
pub struct TrayHandles {
    pub always_on_top: CheckMenuItem<tauri::Wry>,
    pub mini_player: CheckMenuItem<tauri::Wry>,
    pub doomscroll: CheckMenuItem<tauri::Wry>,
}

pub fn create(app: &AppHandle) -> tauri::Result<()> {
    let settings = app.state::<AppState>().settings.lock().unwrap().clone();

    let show = MenuItem::with_id(app, "show", "Show window", true, None::<&str>)?;
    let always_on_top = CheckMenuItem::with_id(
        app,
        "aot",
        "Always on top",
        true,
        settings.always_on_top,
        None::<&str>,
    )?;
    let mini_player = CheckMenuItem::with_id(
        app,
        "mini",
        "Mini player (9:16)",
        true,
        settings.mini_player,
        None::<&str>,
    )?;
    let download = MenuItem::with_id(app, "download", "Download video", true, None::<&str>)?;
    let doomscroll =
        CheckMenuItem::with_id(app, "doomscroll", "DoomScroll", true, true, None::<&str>)?;
    let devtools = MenuItem::with_id(app, "devtools", "Developer tools", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;

    let menu = MenuBuilder::new(app)
        .item(&show)
        .item(&always_on_top)
        .item(&mini_player)
        .separator()
        .item(&download)
        .item(&doomscroll)
        .separator()
        .item(&devtools)
        .item(&quit)
        .build()?;

    TrayIconBuilder::with_id("main")
        .icon(app.default_window_icon().expect("app icon missing").clone())
        .tooltip("TikTok Native")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(on_menu_event)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                crate::window::show_main(tray.app_handle());
            }
        })
        .build(app)?;

    *app.state::<AppState>().tray.lock().unwrap() = Some(TrayHandles {
        always_on_top,
        mini_player,
        doomscroll,
    });
    Ok(())
}

/// Syncs the DoomScroll check mark with the state reported by the enhancer.
pub fn sync_doomscroll(app: &AppHandle, on: bool) {
    let state = app.state::<AppState>();
    let tray = state.tray.lock().unwrap();
    if let Some(handles) = tray.as_ref() {
        let _ = handles.doomscroll.set_checked(on);
    }
}

/// Syncs the tray menu check marks with the settings.
pub fn sync_checks(app: &AppHandle) {
    let state = app.state::<AppState>();
    let settings = state.settings.lock().unwrap().clone();
    let tray = state.tray.lock().unwrap();
    if let Some(handles) = tray.as_ref() {
        let _ = handles.always_on_top.set_checked(settings.always_on_top);
        let _ = handles.mini_player.set_checked(settings.mini_player);
    }
}

fn on_menu_event(app: &AppHandle, event: tauri::menu::MenuEvent) {
    match event.id().as_ref() {
        "show" => crate::window::show_main(app),
        "aot" => {
            let on = !app
                .state::<AppState>()
                .settings
                .lock()
                .unwrap()
                .always_on_top;
            let _ = crate::window::set_always_on_top(app, on);
        }
        "mini" => {
            let on = !app.state::<AppState>().settings.lock().unwrap().mini_player;
            let _ = crate::window::set_mini_player(app, on);
        }
        "download" => crate::window::eval_cmd(app, "download"),
        "doomscroll" => crate::window::eval_cmd(app, "toggle-doomscroll"),
        "devtools" => {
            if let Some(window) = app.get_webview_window(crate::MAIN_WINDOW) {
                window.open_devtools();
            }
        }
        "quit" => {
            app.state::<AppState>()
                .quitting
                .store(true, std::sync::atomic::Ordering::SeqCst);
            app.exit(0);
        }
        _ => {}
    }
}
