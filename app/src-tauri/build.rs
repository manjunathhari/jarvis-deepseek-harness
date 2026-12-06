fn main() {
    // Declare the app's own commands so each window gets only the ones its
    // capability file lists: the orb can talk to the brain, task windows can
    // only read their own content.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "say",
            "cancel",
            "answer_approval",
            "link_status",
            "save_settings",
            "brain_settings",
            "open_admin",
            "open_window_url",
            "window_content",
            "orb_state",
            "orb_ready",
            "orb_set_mode",
            "orb_set_on_top",
            "orb_menu",
            "orb_save_prefs",
            "orb_close",
            "orb_focus_window",
            "files_settings",
            "files_set",
            "voice_start",
            "voice_stop",
            "voice_audio",
            "voice_control",
            "note_closed",
            "phone_notes",
            "device_position",
        ]),
    ))
    .expect("failed to run tauri build script");
}
