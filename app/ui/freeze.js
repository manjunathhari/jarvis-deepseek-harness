// Freezes Object.prototype in Dan's own pages (what Tauri's freezePrototype did).
// Tauri's switch is off because on Windows WebView2 runs Tauri's start-up scripts in every
// frame, so it also froze the prototype inside the YouTube player and the artifact sandbox,
// which broke them (a black player). Loading it here keeps it to our own pages.
Object.freeze(Object.prototype);
