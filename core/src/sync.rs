//! End-to-end encrypted library sync between the app, the desktop app and the website.
//!
//! The protocol (shared with the website's web/sync.js; spec in the betteryts repo, docs/sync.md):
//! - A **sync code** (`BTS1-…`, 32 random bytes in Crockford base32) is the only secret. Devices
//!   that have it derive, by SHA-256 with labels: the vault ID, the auth secret the server checks
//!   (it stores only its hash), and the AES-256-GCM key. The server only ever sees ciphertext.
//! - The payload is `{ format: "betteryts-sync", version: 1, backup, ledger }`: a normal backup
//!   plus a **ledger** recording, per item (liked song, playlist, followed artist, dislike, smart
//!   playlist, settings), when it last changed and its content hash, or that it was removed.
//!   Merging takes the newest change per item, so removals propagate and nothing ping-pongs.
//! - Writes carry the version they were based on; a stale write gets 409 and the device merges
//!   again (optimistic concurrency).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub const FORMAT: &str = "betteryts-sync";
const CROCKFORD: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/// Removals older than this are forgotten (every device has long since seen them).
const TOMBSTONE_MS: u64 = 180 * 24 * 3600 * 1000;

// ---------------------------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------------------------

#[derive(Clone, PartialEq, Debug)]
pub struct SyncKey(pub [u8; 32]);

fn hex(b: &[u8]) -> String {
	b.iter().map(|x| format!("{x:02x}")).collect()
}

impl SyncKey {
	pub fn generate() -> SyncKey {
		SyncKey(crate::link::RoomKey::generate().0)
	}

	/// `BTS1-XXXX-XXXX-…` (52 base32 characters in groups of four).
	pub fn code(&self) -> String {
		let mut bits = 0u32;
		let mut n = 0;
		let mut out = String::new();
		for &b in &self.0 {
			bits = (bits << 8) | b as u32;
			n += 8;
			while n >= 5 {
				n -= 5;
				out.push(CROCKFORD[((bits >> n) & 31) as usize] as char);
			}
		}
		if n > 0 {
			out.push(CROCKFORD[((bits << (5 - n)) & 31) as usize] as char);
		}
		let groups: Vec<String> = out.as_bytes().chunks(4).map(|c| String::from_utf8_lossy(c).into_owned()).collect();
		format!("BTS1-{}", groups.join("-"))
	}

	/// Accepts the code with or without dashes, any case; O/I/L read as 0/1/1 (Crockford).
	pub fn parse(code: &str) -> Option<SyncKey> {
		let body = code.trim().to_ascii_uppercase();
		let body = body.strip_prefix("BTS1").unwrap_or(&body);
		let chars: Vec<u8> = body.bytes().filter(|c| c.is_ascii_alphanumeric()).map(|c| match c { b'O' => b'0', b'I' | b'L' => b'1', c => c }).collect();
		if chars.len() != 52 {
			return None;
		}
		let mut bits = 0u64;
		let mut n = 0;
		let mut out = Vec::with_capacity(32);
		for c in chars {
			let v = CROCKFORD.iter().position(|&x| x == c)? as u64;
			bits = (bits << 5) | v;
			n += 5;
			if n >= 8 {
				n -= 8;
				out.push(((bits >> n) & 0xff) as u8);
			}
		}
		out.truncate(32);
		Some(SyncKey(out.try_into().ok()?))
	}

	fn sub(&self, label: &str) -> [u8; 32] {
		Sha256::digest(format!("betteryts-sync:{label}:{}", hex(&self.0)).as_bytes()).into()
	}
	pub fn vault_id(&self) -> String {
		hex(&self.sub("id"))[..32].to_string()
	}
	pub fn auth(&self) -> String {
		hex(&self.sub("auth"))
	}

	/// AES-256-GCM with a random 12-byte IV; the vault ID is bound in as associated data.
	pub fn encrypt(&self, plaintext: &[u8]) -> Result<(String, String), String> {
		let cipher = Aes256Gcm::new_from_slice(&self.sub("enc")).map_err(|e| e.to_string())?;
		let mut iv = [0u8; 12];
		iv.copy_from_slice(&SyncKey::generate().0[..12]);
		let ct = cipher.encrypt(Nonce::from_slice(&iv), Payload { msg: plaintext, aad: self.vault_id().as_bytes() }).map_err(|_| "Couldn't encrypt".to_string())?;
		Ok((B64.encode(iv), B64.encode(ct)))
	}

	pub fn decrypt(&self, iv: &str, data: &str) -> Result<Vec<u8>, String> {
		let cipher = Aes256Gcm::new_from_slice(&self.sub("enc")).map_err(|e| e.to_string())?;
		let iv = B64.decode(iv).map_err(|_| "Bad sync data".to_string())?;
		let ct = B64.decode(data).map_err(|_| "Bad sync data".to_string())?;
		if iv.len() != 12 {
			return Err("Bad sync data".into());
		}
		cipher.decrypt(Nonce::from_slice(&iv), Payload { msg: &ct, aad: self.vault_id().as_bytes() }).map_err(|_| "The synced library couldn't be decrypted (wrong code?)".to_string())
	}
}

// ---------------------------------------------------------------------------------------------
// Items, ledger and merge (mirrored in web/sync.js)
// ---------------------------------------------------------------------------------------------

/// FNV-1a 32-bit, hex: a content fingerprint both sides compute the same way.
pub fn fnv(s: &str) -> String {
	let mut h: u32 = 0x811c9dc5;
	for b in s.as_bytes() {
		h ^= *b as u32;
		h = h.wrapping_mul(0x01000193);
	}
	format!("{h:08x}")
}

fn arr<'a>(v: &'a Value, path: &str) -> &'a [Value] {
	v.pointer(path).and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}
fn s<'a>(v: &'a Value, k: &str) -> &'a str {
	v.get(k).and_then(Value::as_str).unwrap_or("")
}

/// The fields of a smart-playlist rule, in a fixed order, so both sides hash it the same way.
fn rule_text(r: &Value) -> String {
	let f = |k: &str| match r.get(k) {
		Some(Value::Number(n)) => n.as_f64().map(|x| format!("{}", x.round() as i64)).unwrap_or_default(),
		Some(Value::String(t)) => t.clone(),
		Some(Value::Bool(b)) => (*b as u8).to_string(),
		_ => String::new(),
	};
	["source", "minSeconds", "maxSeconds", "artist", "title", "minPlays", "maxPlays", "playedWithinDays", "notPlayedForDays", "excludeLive", "excludeDevice", "sort", "limit"].iter().map(|k| f(k)).collect::<Vec<_>>().join("|")
}

fn settings_text(st: &Value) -> String {
	let mut skip: Vec<&str> = st.get("skip").and_then(Value::as_object).map(|o| o.iter().filter(|(_, v)| v.as_bool() == Some(true)).map(|(k, _)| k.as_str()).collect()).unwrap_or_default();
	skip.sort_unstable();
	format!("{}|{}|{}", s(st, "hiddenChannels"), s(st, "hiddenWords"), skip.join(","))
}

/// key → (content hash, value). Keys: f: liked, c: followed, p: playlist, d: disliked, s: smart, settings.
pub fn items(backup: &Value) -> BTreeMap<String, (String, Value)> {
	let mut m = BTreeMap::new();
	for (prefix, path) in [("f:", "/library/favorites"), ("c:", "/library/subscriptions"), ("d:", "/library/disliked")] {
		for v in arr(backup, path) {
			let id = s(v, "id");
			if !id.is_empty() {
				m.insert(format!("{prefix}{id}"), ("1".to_string(), v.clone()));
			}
		}
	}
	for p in arr(backup, "/library/playlists") {
		let id = s(p, "id");
		if !id.is_empty() {
			let ids: Vec<&str> = arr(p, "/items").iter().map(|t| s(t, "id")).collect();
			m.insert(format!("p:{id}"), (fnv(&format!("{}\n{}", s(p, "name"), ids.join(","))), p.clone()));
		}
	}
	for r in arr(backup, "/music/smart") {
		let name = s(r, "name").to_lowercase();
		if !name.is_empty() {
			m.insert(format!("s:{name}"), (fnv(&rule_text(r.get("rule").unwrap_or(&Value::Null))), r.clone()));
		}
	}
	if let Some(st) = backup.get("settings").filter(|v| v.is_object()) {
		m.insert("settings".into(), (fnv(&settings_text(st)), st.clone()));
	}
	m
}

/// When each item last changed, and its hash then (None = removed).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Entry(pub u64, pub Option<String>);

pub type Ledger = BTreeMap<String, Entry>;

/// Records what changed on this device since the last sync (`snapshot`: key → hash then).
pub fn update_ledger(ledger: &mut Ledger, snapshot: &HashMap<String, String>, now: &BTreeMap<String, (String, Value)>, at: u64) {
	for (k, (h, _)) in now {
		if snapshot.get(k) != Some(h) {
			ledger.insert(k.clone(), Entry(at, Some(h.clone())));
		}
	}
	for k in snapshot.keys() {
		if !now.contains_key(k) {
			ledger.insert(k.clone(), Entry(at, None));
		}
	}
}

/// Newest change per key wins; on a tie, presence beats removal, then the larger hash.
pub fn merge_ledgers(a: &Ledger, b: &Ledger) -> Ledger {
	let mut out = a.clone();
	for (k, eb) in b {
		let take = match out.get(k) {
			None => true,
			Some(ea) => (eb.0, eb.1.is_some(), eb.1.clone()) > (ea.0, ea.1.is_some(), ea.1.clone()),
		};
		if take {
			out.insert(k.clone(), eb.clone());
		}
	}
	out
}

/// The merged backup: `local` with its synced sections rebuilt from the ledger's winners.
pub fn compose(ledger: &Ledger, local: &Value, remote: &Value) -> Value {
	let li = items(local);
	let ri = items(remote);
	let pick = |k: &str, h: &str| -> Option<Value> {
		[&li, &ri].iter().find_map(|m| m.get(k).filter(|(hh, _)| hh == h).map(|(_, v)| v.clone())).or_else(|| li.get(k).or(ri.get(k)).map(|(_, v)| v.clone()))
	};
	let live = |prefix: &str| -> Vec<(u64, Value)> {
		let mut v: Vec<(u64, Value)> = ledger.iter().filter(|(k, e)| k.starts_with(prefix) && e.1.is_some()).filter_map(|(k, e)| pick(k, e.1.as_deref().unwrap_or("")).map(|v| (e.0, v))).collect();
		// Newest first, as the libraries show them.
		v.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| s(&a.1, "id").cmp(s(&b.1, "id"))));
		v
	};
	// Order: what's new from elsewhere first (newest first), then this device's own order.
	let ordered = |prefix: &str, path: &str| -> Vec<Value> {
		let live_items = live(prefix);
		let local_ids: Vec<&str> = arr(local, path).iter().map(|v| s(v, "id")).collect();
		let mut out: Vec<Value> = live_items.iter().filter(|(_, v)| !local_ids.contains(&s(v, "id"))).map(|(_, v)| v.clone()).collect();
		for id in &local_ids {
			if let Some((_, v)) = live_items.iter().find(|(_, v)| s(v, "id") == *id) {
				out.push(v.clone());
			}
		}
		out
	};
	let mut out = local.clone();
	let lib = out.get_mut("library").and_then(Value::as_object_mut);
	if let Some(lib) = lib {
		lib.insert("favorites".into(), json!(ordered("f:", "/library/favorites")));
		lib.insert("subscriptions".into(), json!(ordered("c:", "/library/subscriptions")));
		lib.insert("disliked".into(), json!(ordered("d:", "/library/disliked")));
		lib.insert("playlists".into(), json!(ordered("p:", "/library/playlists")));
		// History: both sides' plays, newest first, one entry per song.
		let mut hist: Vec<Value> = arr(local, "/library/history").iter().chain(arr(remote, "/library/history")).cloned().collect();
		hist.sort_by(|a, b| b.get("at").and_then(Value::as_u64).unwrap_or(0).cmp(&a.get("at").and_then(Value::as_u64).unwrap_or(0)));
		let mut seen = HashSet::new();
		hist.retain(|h| seen.insert(s(h, "id").to_string()));
		hist.truncate(300);
		lib.insert("history".into(), json!(hist));
	}
	let smart: Vec<Value> = live("s:").into_iter().map(|(_, v)| v).collect();
	if let Some(o) = out.as_object_mut() {
		let music = o.entry("music").or_insert_with(|| json!({}));
		if let Some(m) = music.as_object_mut() {
			m.insert("smart".into(), json!(smart));
		}
		if let Some(Entry(_, Some(h))) = ledger.get("settings") {
			if let Some(st) = pick("settings", h) {
				let cur = o.entry("settings").or_insert_with(|| json!({}));
				for k in ["hiddenChannels", "hiddenWords", "skip"] {
					if let Some(v) = st.get(k) {
						cur[k] = v.clone();
					}
				}
			}
		}
	}
	out
}

/// Drops removals every device has long since applied.
pub fn prune(ledger: &mut Ledger, now: u64) {
	ledger.retain(|_, e| e.1.is_some() || now.saturating_sub(e.0) < TOMBSTONE_MS);
}

// ---------------------------------------------------------------------------------------------
// Device state and the network round trip
// ---------------------------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Default, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct State {
	pub code: Option<String>,
	pub version: u64,
	pub snapshot: HashMap<String, String>,
	pub ledger: Ledger,
	pub last_sync: u64,
	pub last_error: Option<String>,
}

pub fn state_path(dir: &Path) -> PathBuf {
	dir.join("sync.json")
}

pub fn load(dir: &Path) -> State {
	std::fs::read_to_string(state_path(dir)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

pub fn save(dir: &Path, st: &State) -> Result<(), String> {
	let p = state_path(dir);
	let tmp = p.with_extension("json.tmp");
	std::fs::write(&tmp, serde_json::to_string(st).map_err(|e| e.to_string())?).map_err(|e| format!("Couldn't save sync state: {e}"))?;
	std::fs::rename(&tmp, &p).map_err(|e| format!("Couldn't save sync state: {e}"))
}

/// What a sync did, for the UI.
#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
	pub version: u64,
	/// The merged backup to apply locally (None when the remote had nothing new).
	#[serde(skip)]
	pub merged: Option<Value>,
	pub changed: bool,
	pub uploaded: bool,
}

/// One sync: record local changes, download, merge, upload (retrying on a conflict).
/// `local` is this device's current backup JSON; `now` is Unix ms.
pub fn sync_once(api: &crate::api::Api, st: &mut State, local: &Value, now: u64) -> Result<Outcome, crate::error::CoreError> {
	let key = st.code.as_deref().and_then(SyncKey::parse).ok_or_else(|| crate::error::CoreError::from("Sync isn't set up on this device"))?;
	let path = format!("/api/sync/{}", key.vault_id());
	let auth = key.auth();
	let mine = items(local);
	update_ledger(&mut st.ledger, &st.snapshot, &mine, now);
	for _ in 0..3 {
		let (remote_version, remote_backup, remote_ledger) = match api.request_auth("GET", &path, &auth, None) {
			Ok(v) => {
				let plain = key.decrypt(s(&v, "iv"), s(&v, "data"))?;
				let payload: Value = serde_json::from_slice(&plain).map_err(|_| crate::error::CoreError::from("The synced library is damaged"))?;
				if s(&payload, "format") != FORMAT {
					return Err("The synced library is from a newer version; update the app".into());
				}
				let ledger: Ledger = serde_json::from_value(payload.get("ledger").cloned().unwrap_or(json!({}))).unwrap_or_default();
				(v.get("version").and_then(Value::as_u64).unwrap_or(0), payload.get("backup").cloned().unwrap_or(json!({})), ledger)
			}
			Err(e) if e.code == crate::error::code::NOT_FOUND => (0, json!({}), Ledger::new()),
			Err(e) => return Err(e),
		};
		let mut merged_ledger = merge_ledgers(&st.ledger, &remote_ledger);
		prune(&mut merged_ledger, now);
		let merged = compose(&merged_ledger, local, &remote_backup);
		let merged_items = items(&merged);
		let changed = merged_items.iter().map(|(k, (h, _))| (k, h)).ne(mine.iter().map(|(k, (h, _))| (k, h))) || merged.pointer("/library/history") != local.pointer("/library/history");
		let needs_upload = remote_version == 0 || merged_ledger != remote_ledger;
		let mut version = remote_version;
		if needs_upload {
			let payload = json!({ "format": FORMAT, "version": 1, "backup": merged, "ledger": merged_ledger });
			let (iv, data) = key.encrypt(payload.to_string().as_bytes())?;
			match api.request_auth("PUT", &path, &auth, Some(&json!({ "iv": iv, "data": data, "baseVersion": remote_version }))) {
				Ok(v) => version = v.get("version").and_then(Value::as_u64).unwrap_or(remote_version + 1),
				Err(e) if e.code == "CONFLICT" => continue,
				Err(e) => return Err(e),
			}
		}
		st.version = version;
		st.ledger = merged_ledger;
		st.snapshot = merged_items.into_iter().map(|(k, (h, _))| (k, h)).collect();
		st.last_sync = now;
		st.last_error = None;
		return Ok(Outcome { version, changed, uploaded: needs_upload, merged: changed.then_some(merged) });
	}
	Err("Other devices kept syncing at the same time; try again in a moment".into())
}

#[cfg(test)]
mod tests {
	use super::*;

	fn v(id: &str) -> Value {
		json!({ "id": id, "title": id, "channel": "A" })
	}
	fn backup(favs: &[&str], pls: &[(&str, &str, &[&str])]) -> Value {
		json!({
			"format": "betteryts-backup", "version": 1,
			"settings": { "hiddenChannels": "", "hiddenWords": "", "skip": { "sponsor": true } },
			"library": {
				"favorites": favs.iter().map(|f| v(f)).collect::<Vec<_>>(),
				"playlists": pls.iter().map(|(id, name, items)| json!({ "id": id, "name": name, "items": items.iter().map(|i| v(i)).collect::<Vec<_>>() })).collect::<Vec<_>>(),
				"subscriptions": [], "history": [], "queue": []
			}
		})
	}
	fn favs(b: &Value) -> Vec<String> {
		arr(b, "/library/favorites").iter().map(|x| s(x, "id").to_string()).collect()
	}

	#[test]
	fn codes_round_trip_and_derive_separate_secrets() {
		let k = SyncKey::generate();
		let code = k.code();
		assert!(code.starts_with("BTS1-") && code.len() == 5 + 52 + 12);
		assert_eq!(SyncKey::parse(&code), Some(k.clone()));
		assert_eq!(SyncKey::parse(&code.to_lowercase().replace('-', " ")), Some(k.clone()), "forgiving input");
		assert!(SyncKey::parse("BTS1-1234").is_none());
		assert_eq!(k.vault_id().len(), 32);
		assert_ne!(&k.auth()[..32], k.vault_id(), "id and auth are different derivations");
		let (iv, data) = k.encrypt(b"hello").unwrap();
		assert_eq!(k.decrypt(&iv, &data).unwrap(), b"hello");
		assert!(SyncKey::generate().decrypt(&iv, &data).is_err(), "another key can't read it");
	}

	/// Fixed vectors: web/sync.js must produce exactly these (the same test is in the website repo).
	#[test]
	fn cross_implementation_vectors() {
		let k = SyncKey([7u8; 32]);
		assert_eq!(k.code(), "BTS1-0W3G-E1R7-0W3G-E1R7-0W3G-E1R7-0W3G-E1R7-0W3G-E1R7-0W3G-E1R7-0W3G");
		assert_eq!(fnv("hello"), "4f9f2cab");
		assert_eq!(k.vault_id(), "b0d631bf62a827a8f44dcdfce33b8177");
		assert_eq!(k.auth(), "7f5f4308e30827dc7bb18657ef48ee9b779115e2aff5efb0b9c8eec47ed7629a");
		let b = backup(&["aaaaaaaaaaa"], &[("p1", "Road trip", &["aaaaaaaaaaa", "bbbbbbbbbbb"])]);
		assert_eq!(items(&b)["p:p1"].0, fnv("Road trip\naaaaaaaaaaa,bbbbbbbbbbb"));
		assert_eq!(items(&b)["settings"].0, fnv("||sponsor"));
	}

	#[test]
	fn removals_propagate_and_newest_change_wins() {
		// Phone and website both start from the same synced library.
		let base = backup(&["a", "b"], &[("p1", "Mix", &["a"])]);
		let snap: HashMap<String, String> = items(&base).into_iter().map(|(k, (h, _))| (k, h)).collect();
		let mut ledger_a: Ledger = Ledger::new();
		update_ledger(&mut ledger_a, &HashMap::new(), &items(&base), 1);
		let mut ledger_b = ledger_a.clone();

		// Phone (A) unlikes "b" at t=10; website (B) likes "c" and renames the playlist at t=20.
		let a_now = backup(&["a"], &[("p1", "Mix", &["a"])]);
		update_ledger(&mut ledger_a, &snap, &items(&a_now), 10);
		let b_now = backup(&["c", "a", "b"], &[("p1", "Party", &["a"])]);
		update_ledger(&mut ledger_b, &snap, &items(&b_now), 20);

		let m = merge_ledgers(&ledger_a, &ledger_b);
		assert_eq!(merge_ledgers(&ledger_b, &ledger_a), m, "merge order doesn't matter");
		let merged = compose(&m, &a_now, &b_now);
		let mut f = favs(&merged);
		f.sort();
		assert_eq!(f, ["a", "c"], "b's removal and c's like both survive");
		assert_eq!(s(&arr(&merged, "/library/playlists")[0], "name"), "Party", "the newer playlist edit wins");

		// A later re-like beats the old removal.
		let mut l2 = m.clone();
		l2.insert("f:b".into(), Entry(30, Some("1".into())));
		let again = compose(&l2, &a_now, &b_now);
		assert!(favs(&again).contains(&"b".to_string()));
		prune(&mut l2, 30 + TOMBSTONE_MS);
		assert!(l2.values().all(|e| e.1.is_some()), "old removals are forgotten");
	}

	#[test]
	fn history_unions_and_settings_follow_the_latest_change() {
		let mut a = backup(&[], &[]);
		a["library"]["history"] = json!([{ "id": "x", "at": 5 }, { "id": "y", "at": 1 }]);
		let mut b = backup(&[], &[]);
		b["library"]["history"] = json!([{ "id": "y", "at": 9 }]);
		b["settings"]["hiddenWords"] = json!("nightcore");
		let mut la = Ledger::new();
		update_ledger(&mut la, &HashMap::new(), &items(&a), 1);
		let mut lb = Ledger::new();
		update_ledger(&mut lb, &HashMap::new(), &items(&b), 2);
		let merged = compose(&merge_ledgers(&la, &lb), &a, &b);
		let ids: Vec<&str> = arr(&merged, "/library/history").iter().map(|h| s(h, "id")).collect();
		assert_eq!(ids, ["y", "x"]);
		assert_eq!(merged["settings"]["hiddenWords"], "nightcore");
	}
}

