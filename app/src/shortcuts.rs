use tauri::{AppHandle, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

use crate::AppState;

/// Global hotkeys (work while the window is unfocused too). Each action may
/// list fallbacks: Windows already hands some combos to other apps.
const BINDINGS: &[(&[&str], &str)] = &[
    (&["Ctrl+Alt+KeyP", "Ctrl+Alt+Space"], "toggle-play"),
    (&["Ctrl+Alt+ArrowRight"], "next"),
    (&["Ctrl+Alt+ArrowLeft"], "prev"),
    (&["Ctrl+Alt+KeyG"], "toggle-doomscroll"),
    (&["Ctrl+Alt+KeyS"], "speed-up"),
    (&["Ctrl+Alt+KeyM"], "toggle-mute"),
    (&["Ctrl+Alt+KeyF"], "toggle-aot"),
    (&["Ctrl+Alt+KeyB"], "toggle-mini"),
];

pub fn register(app: &AppHandle) {
    for (candidates, action) in BINDINGS {
        for accelerator in *candidates {
            let cmd = (*action).to_string();
            let handler_app = app.clone();
            let result =
                app.global_shortcut()
                    .on_shortcut(*accelerator, move |_app, _shortcut, event| {
                        if event.state != ShortcutState::Pressed {
                            return;
                        }
                        match cmd.as_str() {
                            "toggle-aot" => {
                                let on = !handler_app
                                    .state::<AppState>()
                                    .settings
                                    .lock()
                                    .unwrap()
                                    .always_on_top;
                                let _ = crate::window::set_always_on_top(&handler_app, on);
                            }
                            "toggle-mini" => {
                                let on = !handler_app
                                    .state::<AppState>()
                                    .settings
                                    .lock()
                                    .unwrap()
                                    .mini_player;
                                let _ = crate::window::set_mini_player(&handler_app, on);
                            }
                            other => crate::window::eval_cmd(&handler_app, other),
                        }
                    });
            match result {
                Ok(()) => {
                    crate::window::write_log(app, &format!("hotkey {accelerator} -> {action}"));
                    break;
                }
                Err(err) => {
                    crate::window::write_log(
                        app,
                        &format!("hotkey {accelerator} unavailable: {err}"),
                    );
                }
            }
        }
    }
}
