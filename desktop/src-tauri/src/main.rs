//! BetterYTS Music desktop (Linux, Windows): the same Rust core as the Android app, a web UI,
//! YouTube's official embedded player, and the desktop around it: a menu bar, a tray icon with
//! playback controls, OS media controls (MPRIS on Linux, the Windows media overlay/taskbar),
//! notifications, a remembered window, one instance only, close-to-tray and a mini-player mode.
//!
//! The UI is served from http://localhost:<port> rather than the webview's custom scheme: YouTube's
//! embedded player refuses pages without an http(s) origin and referrer (player error 153).
//!
//! Security: the page on that port can call the core, so the app serves it itself (`serve_ui`) and
//! only ever loads a port it holds on both 127.0.0.1 and ::1; another program squatting the port
//! is skipped instead of being loaded. Requests with a foreign Host header (DNS rebinding) are
//! refused, and the window can't navigate anywhere but the app's own page and YouTube's player.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use souvlaki::{MediaControlEvent, MediaControls, MediaMetadata, MediaPlayback, PlatformConfig};
use tauri::menu::{CheckMenuItemBuilder, Menu, MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, LogicalSize, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

/// First choice for the UI's port (the page's saved preferences live under this origin), then the
/// next few if another program holds it.
const PORTS: std::ops::Range<u16> = 47821..47841;

struct Media(Mutex<Option<MediaControls>>);

/// Discord Rich Presence: the connected client and the Application ID it was made for.
struct Discord(Mutex<Option<(String, discord_rich_presence::DiscordIpcClient)>>);

/// Discord Application ID baked in at build time (BTM_DISCORD_CLIENT_ID); users can paste their own.
fn default_discord_id() -> &'static str {
	option_env!("BTM_DISCORD_CLIENT_ID").unwrap_or("")
}

#[tauri::command]
fn discord_default_id() -> String {
	default_discord_id().to_string()
}

/// Shows "Listening to <song>" on the user's Discord profile (opt-in, Settings › Integrations).
#[tauri::command]
async fn discord_update(state: tauri::State<'_, Discord>, client_id: String, title: String, artist: String, art: Option<String>, track_id: String, position: f64, duration: f64, playing: bool) -> Result<(), String> {
	use discord_rich_presence::{activity, DiscordIpc, DiscordIpcClient};
	let id = if client_id.trim().is_empty() { default_discord_id().to_string() } else { client_id.trim().to_string() };
	if id.is_empty() || id.len() > 24 || !id.bytes().all(|b| b.is_ascii_digit()) {
		return Err("Discord needs an Application ID (a number from discord.com/developers)".into());
	}
	let mut guard = state.0.lock().unwrap_or_else(|p| p.into_inner());
	if guard.as_ref().map(|(cid, _)| cid != &id).unwrap_or(true) {
		if let Some((_, mut old)) = guard.take() {
			let _ = old.close();
		}
		let mut c = DiscordIpcClient::new(&id);
		c.connect().map_err(|_| "Discord isn't running (or doesn't allow other apps' activity)".to_string())?;
		*guard = Some((id, c));
	}
	let clip = |s: &str, n: usize| -> String {
		let t: String = s.chars().take(n).collect();
		if t.chars().count() < 2 { format!("{t}  ") } else { t }
	};
	let (title, artist) = (clip(&title, 120), clip(&artist, 120));
	let url = format!("https://music.youtube.com/watch?v={}", track_id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').take(11).collect::<String>());
	let mut assets = activity::Assets::new().large_text(title.as_str());
	let art = art.filter(|a| a.starts_with("https://") && a.len() < 256);
	if let Some(a) = art.as_deref() {
		assets = assets.large_image(a);
	}
	let mut act = activity::Activity::new()
		.activity_type(activity::ActivityType::Listening)
		.status_display_type(activity::StatusDisplayType::Details)
		.details(title.as_str())
		.state(artist.as_str())
		.assets(assets)
		.buttons(vec![activity::Button::new("Play on YouTube Music", url.as_str())]);
	if playing && duration > 0.0 {
		let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
		let start = now - (position.max(0.0) * 1000.0) as i64;
		act = act.timestamps(activity::Timestamps::new().start(start).end(start + (duration * 1000.0) as i64));
	}
	let result = guard.as_mut().map(|(_, c)| c.set_activity(act)).unwrap_or(Ok(()));
	if result.is_err() {
		// Discord restarted or closed: reconnect next time.
		*guard = None;
		return Err("Lost the connection to Discord".into());
	}
	Ok(())
}

#[tauri::command]
fn discord_clear(state: tauri::State<'_, Discord>) {
	use discord_rich_presence::DiscordIpc;
	if let Some((_, mut c)) = state.0.lock().unwrap_or_else(|p| p.into_inner()).take() {
		let _ = c.clear_activity();
		let _ = c.close();
	}
}

/// For streamers (OBS text source): writes "Artist - Title" to now-playing.txt in the app's data
/// folder, or removes the file when turned off. Returns the file's path.
#[tauri::command]
fn now_playing_file(app: AppHandle, on: bool, text: String) -> Result<String, String> {
	let path = app.path().app_data_dir().map_err(|e| e.to_string())?.join("now-playing.txt");
	if on {
		if let Some(dir) = path.parent() {
			std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
		}
		let clean: String = text.chars().filter(|c| !c.is_control()).take(300).collect();
		std::fs::write(&path, clean).map_err(|e| e.to_string())?;
	} else {
		let _ = std::fs::remove_file(&path);
	}
	Ok(path.to_string_lossy().into_owned())
}

/// Desktop behaviour the UI switches (Settings › Desktop).
struct Behaviour {
	close_to_tray: AtomicBool,
	notify: AtomicBool,
	mini: AtomicBool,
	last_title: Mutex<String>,
}

/// The one bridge to the core: `{"ok":…,"data"|"error":…}`, same methods as Android's Core.call.
/// Runs off the UI thread (some methods hit the network).
#[tauri::command]
async fn core_call(method: String, args: String) -> String {
	tauri::async_runtime::spawn_blocking(move || betteryts_core::bridge::dispatch(&method, &args)).await.unwrap_or_else(|e| format!(r#"{{"ok":false,"error":"{e}","code":"ERROR"}}"#))
}

/// What the OS media panel, the tray tooltip and (on a new song) a notification show.
#[tauri::command]
fn media_update(app: AppHandle, state: tauri::State<Media>, behaviour: tauri::State<Behaviour>, title: String, artist: String, art: Option<String>, playing: bool, position: f64, duration: f64) {
	{
		let mut guard = state.0.lock().unwrap_or_else(|p| p.into_inner());
		if let Some(c) = guard.as_mut() {
			let _ = c.set_metadata(MediaMetadata {
				title: Some(&title),
				artist: Some(&artist),
				cover_url: art.as_deref(),
				duration: (duration > 0.0).then(|| std::time::Duration::from_secs_f64(duration)),
				..Default::default()
			});
			let progress = Some(souvlaki::MediaPosition(std::time::Duration::from_secs_f64(position.max(0.0))));
			let _ = c.set_playback(if playing { MediaPlayback::Playing { progress } } else { MediaPlayback::Paused { progress } });
		}
	}
	if let Some(tray) = app.tray_by_id("main") {
		let _ = tray.set_tooltip(Some(format!("{title} · {artist}")));
	}
	let mut last = behaviour.last_title.lock().unwrap_or_else(|p| p.into_inner());
	if *last != title && playing {
		*last = title.clone();
		let hidden = app.get_webview_window("main").map(|w| !w.is_focused().unwrap_or(false)).unwrap_or(true);
		if behaviour.notify.load(Ordering::Relaxed) && hidden {
			let _ = app.notification().builder().title(&title).body(&artist).show();
		}
	}
}

/// Settings › Desktop: close to tray, notifications.
#[tauri::command]
fn set_behaviour(behaviour: tauri::State<Behaviour>, close_to_tray: bool, notify: bool) {
	behaviour.close_to_tray.store(close_to_tray, Ordering::Relaxed);
	behaviour.notify.store(notify, Ordering::Relaxed);
}

/// File › Export backup: a native Save dialog. Returns whether a file was written.
#[tauri::command]
async fn save_backup(app: AppHandle, name: String, text: String) -> Result<bool, String> {
	let Some(path) = app.dialog().file().set_file_name(&name).add_filter("BetterYTS backup", &["json"]).blocking_save_file() else { return Ok(false) };
	let path = path.into_path().map_err(|e| e.to_string())?;
	std::fs::write(&path, text).map_err(|e| format!("Couldn't save: {e}"))?;
	Ok(true)
}

/// File › Import backup: a native Open dialog; returns the file's text (≤ 5 MB) or nothing.
#[tauri::command]
async fn open_backup(app: AppHandle) -> Result<Option<String>, String> {
	let Some(path) = app.dialog().file().add_filter("BetterYTS backup", &["json"]).blocking_pick_file() else { return Ok(None) };
	let path = path.into_path().map_err(|e| e.to_string())?;
	if std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0) > 5_000_000 {
		return Err("That file is too big to be a BetterYTS backup".into());
	}
	std::fs::read_to_string(&path).map(Some).map_err(|e| format!("Couldn't read it: {e}"))
}

/// Opens an https link in the default browser (only https, and only the hosts the app links to).
#[tauri::command]
fn open_link(app: AppHandle, url: String) -> Result<(), String> {
	let ok = url.starts_with("https://") && ["yts.foulfoxhacks.dev", "music.youtube.com", "www.youtube.com", "listenbrainz.org", "github.com", "discord.com"].iter().any(|h| url.trim_start_matches("https://").split('/').next() == Some(h));
	if !ok {
		return Err("Not an address the app opens".into());
	}
	app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}

/// Settings › Desktop › Launch at login.
#[tauri::command]
fn set_autostart(app: AppHandle, on: bool) -> Result<bool, String> {
	let a = app.autolaunch();
	if on { a.enable() } else { a.disable() }.map_err(|e| e.to_string())?;
	a.is_enabled().map_err(|e| e.to_string())
}

#[tauri::command]
fn get_autostart(app: AppHandle) -> bool {
	app.autolaunch().is_enabled().unwrap_or(false)
}

/// Global hotkeys (work while another app has focus): Ctrl+Alt+P play/pause, Ctrl+Alt+→/← next/previous.
/// Not available on every Linux desktop (Wayland compositors don't allow them).
#[tauri::command]
fn set_global_hotkeys(app: AppHandle, on: bool) -> Result<(), String> {
	let gs = app.global_shortcut();
	let keys = hotkeys();
	if on {
		for (k, _) in &keys {
			if !gs.is_registered(*k) {
				gs.register(*k).map_err(|e| format!("This desktop doesn't allow global hotkeys ({e})"))?;
			}
		}
	} else {
		for (k, _) in &keys {
			let _ = gs.unregister(*k);
		}
	}
	Ok(())
}

fn hotkeys() -> Vec<(Shortcut, &'static str)> {
	let m = Some(Modifiers::CONTROL | Modifiers::ALT);
	vec![(Shortcut::new(m, Code::KeyP), "toggle"), (Shortcut::new(m, Code::ArrowRight), "next"), (Shortcut::new(m, Code::ArrowLeft), "previous")]
}

/// Mini player: a small always-on-top window (the video stays at least 200×200, per YouTube's terms).
#[tauri::command]
fn set_mini(app: AppHandle, behaviour: tauri::State<Behaviour>, on: bool) {
	behaviour.mini.store(on, Ordering::Relaxed);
	if let Some(w) = app.get_webview_window("main") {
		apply_mini(&w, on);
	}
	let _ = app.emit("mini", on);
}

fn apply_mini(w: &WebviewWindow, on: bool) {
	if on {
		let _ = w.set_min_size(Some(LogicalSize::new(340.0, 330.0)));
		let _ = w.set_size(LogicalSize::new(360.0, 360.0));
		let _ = w.set_always_on_top(true);
	} else {
		let _ = w.set_always_on_top(false);
		let _ = w.set_min_size(Some(LogicalSize::new(820.0, 560.0)));
		let _ = w.set_size(LogicalSize::new(1200.0, 780.0));
	}
}

fn media_controls(app: &AppHandle, window: &WebviewWindow) -> Option<MediaControls> {
	#[cfg(target_os = "windows")]
	let hwnd = window.hwnd().ok().map(|h| h.0 as *mut std::ffi::c_void);
	#[cfg(not(target_os = "windows"))]
	let hwnd = {
		let _ = window;
		None
	};
	let config = PlatformConfig { dbus_name: "betteryts_music", display_name: "BetterYTS Music", hwnd };
	let mut controls = MediaControls::new(config).ok()?;
	let app = app.clone();
	controls
		.attach(move |e: MediaControlEvent| {
			let name = match e {
				MediaControlEvent::Play => "play",
				MediaControlEvent::Pause => "pause",
				MediaControlEvent::Toggle => "toggle",
				MediaControlEvent::Next => "next",
				MediaControlEvent::Previous => "previous",
				MediaControlEvent::Stop => "pause",
				_ => return,
			};
			let _ = app.emit("media-control", name);
		})
		.ok()?;
	Some(controls)
}

fn show(app: &AppHandle) {
	if let Some(w) = app.get_webview_window("main") {
		let _ = w.unminimize();
		let _ = w.show();
		let _ = w.set_focus();
	}
}

/// The menu bar. Item IDs are sent to the page as "menu" events, except the ones handled here.
fn menu_bar(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
	let file = SubmenuBuilder::new(app, "File")
		.item(&MenuItemBuilder::with_id("import-backup", "Import backup…").build(app)?)
		.item(&MenuItemBuilder::with_id("export-backup", "Export backup…").build(app)?)
		.separator()
		.item(&MenuItemBuilder::with_id("settings", "Settings").accelerator("CmdOrCtrl+,").build(app)?)
		.separator()
		.item(&MenuItemBuilder::with_id("quit", "Quit").accelerator("CmdOrCtrl+Q").build(app)?)
		.build()?;
	let playback = SubmenuBuilder::new(app, "Playback")
		.item(&MenuItemBuilder::with_id("toggle", "Play / Pause").accelerator("CmdOrCtrl+P").build(app)?)
		.item(&MenuItemBuilder::with_id("next", "Next").accelerator("CmdOrCtrl+Right").build(app)?)
		.item(&MenuItemBuilder::with_id("previous", "Previous").accelerator("CmdOrCtrl+Left").build(app)?)
		.separator()
		.item(&MenuItemBuilder::with_id("shuffle", "Shuffle").accelerator("CmdOrCtrl+S").build(app)?)
		.item(&MenuItemBuilder::with_id("repeat", "Repeat").accelerator("CmdOrCtrl+R").build(app)?)
		.item(&MenuItemBuilder::with_id("radio", "Start radio from this song").build(app)?)
		.separator()
		.item(&MenuItemBuilder::with_id("vol-up", "Volume up").accelerator("CmdOrCtrl+Up").build(app)?)
		.item(&MenuItemBuilder::with_id("vol-down", "Volume down").accelerator("CmdOrCtrl+Down").build(app)?)
		.item(&MenuItemBuilder::with_id("like", "Like").accelerator("CmdOrCtrl+L").build(app)?)
		.build()?;
	let view = SubmenuBuilder::new(app, "View")
		.item(&MenuItemBuilder::with_id("go:home", "Home").accelerator("CmdOrCtrl+1").build(app)?)
		.item(&MenuItemBuilder::with_id("go:search", "Search").accelerator("CmdOrCtrl+F").build(app)?)
		.item(&MenuItemBuilder::with_id("go:library", "Library").accelerator("CmdOrCtrl+2").build(app)?)
		.item(&MenuItemBuilder::with_id("go:stations", "Stations").accelerator("CmdOrCtrl+3").build(app)?)
		.item(&MenuItemBuilder::with_id("go:insights", "Insights").accelerator("CmdOrCtrl+4").build(app)?)
		.item(&MenuItemBuilder::with_id("go:link", "Link devices").accelerator("CmdOrCtrl+5").build(app)?)
		.separator()
		.item(&CheckMenuItemBuilder::with_id("mini", "Mini player").accelerator("CmdOrCtrl+M").build(app)?)
		.item(&MenuItemBuilder::with_id("lyrics", "Lyrics").accelerator("CmdOrCtrl+Y").build(app)?)
		.item(&MenuItemBuilder::with_id("compact", "Compact sidebar").build(app)?)
		.separator()
		.item(&PredefinedMenuItem::fullscreen(app, None)?)
		.build()?;
	let help = SubmenuBuilder::new(app, "Help")
		.item(&MenuItemBuilder::with_id("go:diagnostics", "Diagnostics").build(app)?)
		.item(&MenuItemBuilder::with_id("website", "BetterYTS website").build(app)?)
		.item(&MenuItemBuilder::with_id("about", "About BetterYTS Music").build(app)?)
		.build()?;
	MenuBuilder::new(app).items(&[&file, &playback, &view, &help]).build()
}

fn tray(app: &AppHandle) -> tauri::Result<()> {
	let menu = MenuBuilder::new(app)
		.item(&MenuItemBuilder::with_id("toggle", "Play / Pause").build(app)?)
		.item(&MenuItemBuilder::with_id("next", "Next").build(app)?)
		.item(&MenuItemBuilder::with_id("previous", "Previous").build(app)?)
		.separator()
		.item(&MenuItemBuilder::with_id("show", "Show BetterYTS Music").build(app)?)
		.item(&MenuItemBuilder::with_id("quit", "Quit").build(app)?)
		.build()?;
	let mut builder = TrayIconBuilder::with_id("main").tooltip("BetterYTS Music").menu(&menu).show_menu_on_left_click(false).on_tray_icon_event(|tray, e| {
		if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
			show(tray.app_handle());
		}
	});
	if let Some(icon) = app.default_window_icon() {
		builder = builder.icon(icon.clone());
	}
	builder.build(app)?;
	Ok(())
}

fn on_menu(app: &AppHandle, id: &str) {
	match id {
		"quit" => app.exit(0),
		"show" => show(app),
		"website" => {
			let _ = app.opener().open_url("https://yts.foulfoxhacks.dev", None::<&str>);
		}
		"mini" => {
			let behaviour = app.state::<Behaviour>();
			let on = !behaviour.mini.load(Ordering::Relaxed);
			behaviour.mini.store(on, Ordering::Relaxed);
			if let Some(w) = app.get_webview_window("main") {
				apply_mini(&w, on);
			}
			let _ = app.emit("mini", on);
		}
		other => {
			if other == "settings" || other.starts_with("go:") || other == "lyrics" {
				show(app);
			}
			let _ = app.emit("menu", other);
		}
	}
}

/// The main window may show the app's own page, YouTube's embedded player (WebKitGTK asks about
/// iframe navigations too) and blank frames. Nothing else.
fn allowed_navigation(u: &tauri::Url, port: u16) -> bool {
	match u.scheme() {
		"http" => matches!(u.host_str(), Some("localhost" | "127.0.0.1")) && u.port() == Some(port),
		"https" => matches!(u.host_str(), Some("www.youtube-nocookie.com" | "www.youtube.com")) && (u.path().starts_with("/embed/") || u.path() == "/iframe_api" || u.path().starts_with("/s/")),
		"about" => u.as_str() == "about:blank" || u.as_str() == "about:srcdoc",
		_ => false,
	}
}

/// Serves the UI's files on the first port in `PORTS` that this process can hold on both
/// 127.0.0.1 and ::1 ("localhost" may resolve to either, so a squatter on one of them must not win).
fn serve_ui(app: &tauri::App) -> Result<u16, Box<dyn std::error::Error>> {
	use std::net::TcpListener;
	let resolver = std::sync::Arc::new(app.asset_resolver());
	for port in PORTS {
		let Ok(v4) = TcpListener::bind(("127.0.0.1", port)) else { continue };
		let v6 = match TcpListener::bind(("::1", port)) {
			Ok(l) => Some(l),
			// Someone else holds ::1 on this port: skip it.
			Err(e) if e.kind() == std::io::ErrorKind::AddrInUse || e.kind() == std::io::ErrorKind::PermissionDenied => continue,
			// No IPv6 on this machine: nobody can squat ::1 either.
			Err(_) => None,
		};
		for listener in std::iter::once(v4).chain(v6) {
			let server = tiny_http::Server::from_listener(listener, None).map_err(|e| e.to_string())?;
			let resolver = resolver.clone();
			std::thread::spawn(move || {
				for req in server.incoming_requests() {
					let resp = ui_response(&resolver, port, req.method(), req.url(), req.headers());
					let _ = req.respond(resp);
				}
			});
		}
		return Ok(port);
	}
	Err("No free local port for the BetterYTS Music window (47821-47840 are all in use)".into())
}

fn ui_response<R: tauri::Runtime>(resolver: &tauri::AssetResolver<R>, port: u16, method: &tiny_http::Method, url: &str, headers: &[tiny_http::Header]) -> tiny_http::Response<std::io::Cursor<Vec<u8>>> {
	let text = |code: u16, msg: &str| tiny_http::Response::from_string(msg).with_status_code(code);
	// DNS rebinding: a web page can point its own hostname at 127.0.0.1, but it can't fake Host.
	let host_ok = headers.iter().find(|h| h.field.equiv("Host")).map(|h| {
		let v = h.value.as_str();
		v == format!("localhost:{port}") || v == format!("127.0.0.1:{port}")
	});
	if host_ok != Some(true) {
		return text(403, "Forbidden");
	}
	if *method != tiny_http::Method::Get && *method != tiny_http::Method::Head {
		return text(405, "Method not allowed");
	}
	let path = url.split(['?', '#']).next().unwrap_or("/");
	let Some(asset) = resolver.get(path.to_string()) else { return text(404, "Not found") };
	let mut resp = tiny_http::Response::from_data(asset.bytes);
	let mut add = |k: &str, v: &str| {
		if let Ok(h) = tiny_http::Header::from_bytes(k.as_bytes(), v.as_bytes()) {
			resp.add_header(h);
		}
	};
	add("Content-Type", &asset.mime_type);
	if let Some(csp) = &asset.csp_header {
		add("Content-Security-Policy", csp);
	}
	add("Cache-Control", "no-cache");
	add("X-Content-Type-Options", "nosniff");
	add("Cross-Origin-Resource-Policy", "same-origin");
	resp
}

fn main() {
	tauri::Builder::default()
		// A second launch focuses the running window instead (the UI's port is fixed).
		.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show(app)))
		.plugin(tauri_plugin_window_state::Builder::default().build())
		.plugin(tauri_plugin_notification::init())
		.plugin(tauri_plugin_dialog::init())
		.plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
		.plugin(
			tauri_plugin_global_shortcut::Builder::new()
				.with_handler(|app, shortcut, event| {
					if event.state() == ShortcutState::Pressed {
						if let Some((_, action)) = hotkeys().into_iter().find(|(k, _)| k == shortcut) {
							let _ = app.emit("media-control", action);
						}
					}
				})
				.build(),
		)
		.plugin(tauri_plugin_opener::init())
		.manage(Media(Mutex::new(None)))
		.manage(Discord(Mutex::new(None)))
		.manage(Behaviour { close_to_tray: AtomicBool::new(false), notify: AtomicBool::new(true), mini: AtomicBool::new(false), last_title: Mutex::new(String::new()) })
		.invoke_handler(tauri::generate_handler![core_call, media_update, set_behaviour, set_mini, save_backup, open_backup, open_link, set_autostart, get_autostart, set_global_hotkeys, discord_update, discord_clear, discord_default_id, now_playing_file])
		.on_menu_event(|app, e| on_menu(app, e.id().as_ref()))
		.setup(|app| {
			let dir = app.path().app_data_dir()?;
			std::fs::create_dir_all(&dir)?;
			#[allow(unused_mut)]
			let mut init = serde_json::json!({ "dataDir": dir.to_string_lossy(), "region": "" });
			// Development builds only: BTM_API_BASE points the app at a local or staging Worker.
			// Release builds always use the production API.
			#[cfg(debug_assertions)]
			if let Ok(base) = std::env::var("BTM_API_BASE") {
				init["baseUrl"] = serde_json::Value::String(base);
			}
			let init = init.to_string();
			betteryts_core::bridge::dispatch("init", &init);
			let port = serve_ui(app)?;
			let origin = format!("http://localhost:{port}");
			let url = origin.parse().expect("valid url");
			let menu = menu_bar(app.handle())?;
			let opener = app.handle().clone();
			let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
				.on_navigation(move |u| allowed_navigation(u, port))
				// Links that try to open a window (the player's YouTube logo, "Watch on YouTube") go
				// to the browser when they're https YouTube links; everything else is dropped.
				.on_new_window(move |u, _| {
					if u.scheme() == "https" && matches!(u.host_str(), Some("www.youtube.com" | "youtube.com" | "music.youtube.com" | "youtu.be")) {
						let _ = opener.opener().open_url(u.as_str(), None::<&str>);
					}
					tauri::webview::NewWindowResponse::Deny
				})
				.title("BetterYTS Music")
				.inner_size(1200.0, 780.0)
				.min_inner_size(820.0, 560.0)
				.menu(menu)
				.build()?;
			let handle = app.handle().clone();
			window.on_window_event(move |e| {
				if let WindowEvent::CloseRequested { api, .. } = e {
					if handle.state::<Behaviour>().close_to_tray.load(Ordering::Relaxed) {
						api.prevent_close();
						if let Some(w) = handle.get_webview_window("main") {
							let _ = w.hide();
						}
					}
				}
			});
			tray(app.handle())?;
			let controls = media_controls(app.handle(), &window);
			*app.state::<Media>().0.lock().unwrap_or_else(|p| p.into_inner()) = controls;
			Ok(())
		})
		.run(tauri::generate_context!())
		.expect("error while running BetterYTS Music");
}
