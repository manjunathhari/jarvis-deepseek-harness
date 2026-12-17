fn main() {
    // The build number and commit CI stamps in for client.hello (lib.rs hello_frame).
    println!("cargo:rerun-if-env-changed=DAN_BUILD");
    println!("cargo:rerun-if-env-changed=DAN_COMMIT");
    // The artifact panel's libraries are built by app/artifact-lib (npm ci && npm run build).
    // Without them React, Markdown, Mermaid and code artifacts cannot render.
    println!("cargo:rerun-if-changed=../ui/artifact/lib");
    if !std::path::Path::new("../ui/artifact/lib/react-runtime.js").exists() {
        println!("cargo:warning=app/ui/artifact/lib is missing: run `npm ci && npm run build` in app/artifact-lib before building the app");
    }
    // Declare the app's own commands so each window gets only the ones its
    // capability file lists: the orb can talk to the brain, task windows can
    // only read their own content.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "say",
            "cancel",
            "answer_approval",
            "notify_ack",
            "phone_result",
            "phone_control",
            "link_status",
            "link_kick",
            "save_settings",
            "brain_settings",
            "jeeves_settings",
            "morning_settings",
            "reminder_settings",
            "review_spoken",
            "chat_history",
            "tray_action",
            "upload_file",
            "upload_cancel",
            "rail_open",
            "report_error",
            "net_changed",
            "open_admin",
            "open_window_url",
            "window_content",
            "orb_state",
            "orb_ready",
            "orb_set_mode",
            "orb_set_on_top",
            "orb_menu",
            "orb_save_prefs",
            "orb_reply_size",
            "orb_side_tray",
            "orb_close",
            "orb_focus_window",
            "files_settings",
            "files_set",
            "voice_start",
            "voice_stop",
            "voice_audio",
            "voice_control",
            "voice_state",
            "note_closed",
            "phone_notes",
            "artifact_info",
            "artifact_source",
            "artifact_network",
            "artifact_download",
            "artifact_save",
            "artifact_dock",
            "artifact_fullscreen",
            "device_position",
            "room_event",
            "room_open_link",
            "room_burst",
            "room_gather",
        ]),
    ))
    .expect("failed to run tauri build script");
}
