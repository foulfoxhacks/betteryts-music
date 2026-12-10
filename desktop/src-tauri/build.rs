// The page is served from http://localhost, which Tauri treats as a remote origin: it may only call
// app commands that are declared here and allowed in capabilities/default.json. Keep this list in
// step with `generate_handler!` in main.rs (desktop/ui/ipc-permissions.test.mjs checks it).
pub const COMMANDS: &[&str] = &[
	"core_call",
	"media_update",
	"set_behaviour",
	"set_mini",
	"save_backup",
	"open_backup",
	"open_link",
	"set_autostart",
	"get_autostart",
	"set_global_hotkeys",
	"discord_update",
	"discord_clear",
	"discord_default_id",
	"now_playing_file",
];

fn main() {
	tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(COMMANDS))).expect("tauri build");
}
