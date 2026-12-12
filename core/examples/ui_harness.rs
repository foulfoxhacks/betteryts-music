//! Test harness for desktop UI end-to-end tests (desktop/e2e): serves desktop/ui and runs the
//! real core behind `POST /call {method, args}`, the same contract as the Tauri `core_call` command.
//! Loopback only. Usage: cargo run --example ui_harness -- <ui dir> <data dir> [api base]
//! The port comes from BTM_HARNESS_PORT (default 8766).

fn main() {
	let mut args = std::env::args().skip(1);
	let ui = args.next().expect("usage: ui_harness <ui dir> <data dir> [api base]");
	let data = args.next().expect("usage: ui_harness <ui dir> <data dir> [api base]");
	let mut init = serde_json::json!({ "dataDir": data, "region": "" });
	if let Some(base) = args.next() {
		init["baseUrl"] = base.into();
	}
	std::fs::create_dir_all(&data).expect("data dir");
	println!("init: {}", betteryts_core::bridge::dispatch("init", &init.to_string()));
	let port = std::env::var("BTM_HARNESS_PORT").unwrap_or_else(|_| "8766".into());
	let server = tiny_http::Server::http(format!("127.0.0.1:{port}")).expect("bind");
	println!("listening on http://127.0.0.1:{port}");
	let root = std::fs::canonicalize(&ui).expect("ui dir");
	for mut req in server.incoming_requests() {
		let url = req.url().to_string();
		if url == "/call" {
			let mut body = String::new();
			req.as_reader().read_to_string(&mut body).ok();
			let v: serde_json::Value = serde_json::from_str(&body).unwrap_or_default();
			let method = v["method"].as_str().unwrap_or("").to_string();
			let args = v["args"].as_str().unwrap_or("{}").to_string();
			std::thread::spawn(move || {
				let out = betteryts_core::bridge::dispatch(&method, &args);
				let _ = req.respond(tiny_http::Response::from_string(out));
			});
			continue;
		}
		let path = url.split('?').next().unwrap_or("").trim_start_matches('/');
		let path = if path.is_empty() { "index.html" } else { path };
		let file = std::fs::canonicalize(root.join(path)).ok().filter(|f| f.starts_with(&root));
		let resp = match file.and_then(|f| std::fs::read(f).ok()) {
			Some(b) => {
				let ct = match path.rsplit('.').next() {
					Some("js") => "text/javascript",
					Some("css") => "text/css",
					Some("png") => "image/png",
					Some("svg") => "image/svg+xml",
					_ => "text/html",
				};
				tiny_http::Response::from_data(b).with_header(tiny_http::Header::from_bytes("Content-Type", ct).unwrap())
			}
			None => tiny_http::Response::from_data(b"not found".to_vec()).with_status_code(404),
		};
		let _ = req.respond(resp);
	}
}
