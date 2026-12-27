fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "ttn_download",
            "ttn_downloads",
            "ttn_get_state",
            "ttn_set_always_on_top",
            "ttn_set_mini_player",
            "ttn_open_devtools",
            "ttn_quit",
            "ttn_log",
            "ttn_sync",
        ]),
    ))
    .expect("tauri-build failed");
}
