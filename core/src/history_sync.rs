//! Cross-device listening-history sync in a separate encrypted vault.
//!
//! The history vault has an independent key-derivation domain. It reuses only the ciphertext-only
//! versioned CAS transport; old library clients cannot read, rewrite or erase this payload.
//! A caller must persist the returned state only after the network round trip succeeds and must
//! verify that both the local library and sharing settings are unchanged before applying it.

use std::path::{Path, PathBuf};

use aes_gcm::aead::{Aead, Payload};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::api::Api;
use crate::sync::{self, Ledger, Snapshot};

pub const HISTORY_FORMAT: &str = "betteryts-history";
const HISTORY_VERSION: u64 = 1;
const MAX_SHARED_HISTORY: usize = 300;
const MAX_HISTORY_TOMBSTONES: usize = 3000;
const MAX_CIPHERTEXT: usize = 3_000_000;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const MAX_CLOCK_SKEW_MS: u64 = 24 * 60 * 60 * 1000;

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn sha256(text: &str) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    let mut out = [0u8; 32];
    out.copy_from_slice(&hasher.finalize());
    out
}

fn derive(key: &[u8; 32], purpose: &str) -> [u8; 32] {
    sha256(&format!("betteryts-history:{purpose}:{}", hex(key)))
}

/// The history vault has a different ID from the library vault for the same sync code.
pub fn history_vault_id(key: &[u8; 32]) -> String {
    sha256(&format!("betteryts-history:id:{}", hex(key)))[..16].iter().map(|b| format!("{b:02x}")).collect()
}

pub fn history_auth_of(key: &[u8; 32]) -> String {
    hex(&derive(key, "auth"))
}

fn encryption_key(key: &[u8; 32]) -> [u8; 32] {
    derive(key, "enc")
}

pub fn encrypt_history(key: &[u8; 32], plaintext: &str) -> Result<(String, String), String> {
    let cipher = Aes256Gcm::new_from_slice(&encryption_key(key)).map_err(|_| "Couldn't encrypt history".to_string())?;
    let mut iv = [0u8; 12];
    getrandom::getrandom(&mut iv).map_err(|_| "Couldn't encrypt history".to_string())?;
    let sealed = cipher.encrypt(
        Nonce::from_slice(&iv),
        Payload { msg: plaintext.as_bytes(), aad: history_vault_id(key).as_bytes() },
    ).map_err(|_| "Couldn't encrypt history".to_string())?;
    Ok((
        base64::engine::general_purpose::STANDARD.encode(iv),
        base64::engine::general_purpose::STANDARD.encode(sealed),
    ))
}

pub fn decrypt_history(key: &[u8; 32], iv: &str, data: &str) -> Result<String, String> {
    let cipher = Aes256Gcm::new_from_slice(&encryption_key(key)).map_err(|_| "The shared history couldn't be decrypted (wrong sync code?)".to_string())?;
    let iv = base64::engine::general_purpose::STANDARD.decode(iv).map_err(|_| "The shared history couldn't be decrypted (wrong sync code?)".to_string())?;
    let data = base64::engine::general_purpose::STANDARD.decode(data).map_err(|_| "The shared history couldn't be decrypted (wrong sync code?)".to_string())?;
    if iv.len() != 12 { return Err("The shared history couldn't be decrypted (wrong sync code?)".into()); }
    let plain = cipher.decrypt(
        Nonce::from_slice(&iv),
        Payload { msg: &data, aad: history_vault_id(key).as_bytes() },
    ).map_err(|_| "The shared history couldn't be decrypted (wrong sync code?)".to_string())?;
    String::from_utf8(plain).map_err(|_| "The shared history couldn't be decrypted".into())
}

fn index(entries: &[Value], limit: usize) -> Result<sync::Items, String> {
    if entries.len() > limit { return Err("Invalid history payload".into()); }
    let mut items = sync::Items::new();
    for entry in entries {
        let id = entry.get("id").and_then(Value::as_str).filter(|id| crate::backup::is_video_id(id)).ok_or("Invalid history entry")?;
        let at = entry.get("at").and_then(Value::as_u64).filter(|n| *n <= MAX_SAFE_INTEGER).ok_or("Invalid history entry")?;
        if items.insert(format!("h:{id}"), (at.to_string(), entry.clone())).is_some() {
            return Err("Duplicate history entry".into());
        }
    }
    Ok(items)
}

fn validate_ledger(ledger: &Ledger, now_ms: u64) -> Result<(u64, usize), String> {
    let mut greatest = 0;
    let mut tombstones = 0;
    for (key, (at, hash)) in ledger {
        if !key.strip_prefix("h:").is_some_and(crate::backup::is_video_id) || *at > MAX_SAFE_INTEGER {
            return Err("Invalid history ledger".into());
        }
        if *at > now_ms.saturating_add(MAX_CLOCK_SKEW_MS) {
            return Err("History sync paused: a device clock is more than 24 hours behind a recorded history change".into());
        }
        if let Some(hash) = hash {
            let n: u64 = hash.parse().map_err(|_| "Invalid history ledger")?;
            if n > MAX_SAFE_INTEGER || n.to_string() != *hash { return Err("Invalid history ledger".into()); }
        } else {
            tombstones += 1;
        }
        greatest = greatest.max(*at);
    }
    if tombstones > MAX_HISTORY_TOMBSTONES {
        return Err("History sync paused: too many deletion records. Stop sharing on every device before erasing and recreating the history vault.".into());
    }
    Ok((greatest, tombstones))
}

pub struct HistoryMerge {
    pub entries: Vec<Value>,
    pub ledger: Ledger,
    pub snapshot: Snapshot,
}

/// Merge recent plays and removals without mutating the caller's accepted baseline.
/// Play records retain their actual play time; deletion records use a logical time later than all
/// changes observed by this device. Tombstones never age out: stale devices cannot revive deletes.
pub fn merge_history(snapshot: &Snapshot, ledger: &Ledger, local: &[Value], remote: &[Value], remote_ledger: &Ledger, now_ms: u64) -> Result<HistoryMerge, String> {
    if now_ms > MAX_SAFE_INTEGER { return Err("Invalid history clock".into()); }
    let (local_greatest, _) = validate_ledger(ledger, now_ms)?;
    let (remote_greatest, _) = validate_ledger(remote_ledger, now_ms)?;
    let mine = index(local, 500)?;
    let theirs = index(remote, MAX_SHARED_HISTORY)?;
    for (key, hash) in snapshot {
        if !key.strip_prefix("h:").is_some_and(crate::backup::is_video_id)
            || hash.parse::<u64>().map(|n| n.to_string()).ok().as_deref() != Some(hash.as_str()) {
            return Err("Invalid history snapshot".into());
        }
    }

    let logical_now = now_ms.max(local_greatest.saturating_add(1)).max(remote_greatest.saturating_add(1));
    if logical_now > MAX_SAFE_INTEGER { return Err("History sync paused: logical clock exhausted".into()); }
    let mut local_ledger = ledger.clone();

    // New or replayed plays use their event timestamp, not the sync time. An old item from an
    // offline device therefore cannot outrank a tombstone created after that play.
    for (key, (hash, value)) in &mine {
        if snapshot.get(key) != Some(hash) {
            let event_time = value.get("at").and_then(Value::as_u64).ok_or("Invalid history entry")?;
            if local_ledger.get(key).map_or(true, |(previous, _)| event_time > *previous) {
                local_ledger.insert(key.clone(), (event_time, Some(hash.clone())));
            }
        }
    }
    // A locally removed baseline entry gets a timestamp newer than all changes observed.
    for key in snapshot.keys() {
        if !mine.contains_key(key) {
            local_ledger.insert(key.clone(), (logical_now, None));
        }
    }

    let mut merged = sync::merge_ledgers(&local_ledger, remote_ledger);
    validate_ledger(&merged, now_ms)?;
    let mut live = Vec::new();
    for (key, (_, hash)) in &merged {
        if !key.strip_prefix("h:").is_some_and(crate::backup::is_video_id) { return Err("Invalid history ledger".into()); }
        if let Some(hash) = hash {
            let value = [&mine, &theirs].into_iter().find_map(|items| items.get(key).filter(|(h, _)| h == hash))
                .ok_or("A shared history entry is missing; sync paused to protect your history")?;
            live.push(value.1.clone());
        }
    }
    live.sort_by(|a, b| {
        b.get("at").and_then(Value::as_u64).cmp(&a.get("at").and_then(Value::as_u64))
            .then_with(|| a.get("id").and_then(Value::as_str).cmp(&b.get("id").and_then(Value::as_str)))
    });

    // Evictions are tombstoned instead of being removed from the ledger.
    for entry in live.iter().skip(MAX_SHARED_HISTORY) {
        let id = entry.get("id").and_then(Value::as_str).ok_or("Invalid history entry")?;
        merged.insert(format!("h:{id}"), (logical_now, None));
    }
    let entries: Vec<Value> = live.into_iter().take(MAX_SHARED_HISTORY).collect();
    let (_, tombstones) = validate_ledger(&merged, now_ms)?;
    if tombstones > MAX_HISTORY_TOMBSTONES {
        return Err("History sync paused: too many deletion records. Stop sharing on every device before erasing and recreating the history vault.".into());
    }
    let mut result_snapshot = Snapshot::new();
    for entry in &entries {
        let id = entry.get("id").and_then(Value::as_str).ok_or("Invalid history entry")?;
        let at = entry.get("at").and_then(Value::as_u64).ok_or("Invalid history entry")?;
        result_snapshot.insert(format!("h:{id}"), at.to_string());
    }
    Ok(HistoryMerge { entries, ledger: merged, snapshot: result_snapshot })
}

#[derive(Clone, Default, Serialize, Deserialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HistorySyncState {
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub version: u64,
    #[serde(default)]
    pub snapshot: Snapshot,
    #[serde(default)]
    pub ledger: Ledger,
    #[serde(default)]
    pub last_sync: Option<u64>,
    #[serde(default)]
    pub last_error: Option<String>,
}

impl HistorySyncState {
    pub fn view(&self) -> Value {
        json!({
            "enabled": self.enabled,
            "lastSync": self.last_sync,
            "lastError": self.last_error,
            "version": self.version,
            "items": self.snapshot.len(),
        })
    }

    pub fn enable(&mut self, code: &str) -> Result<(), String> {
        let key = sync::parse_code(code).ok_or("That isn't a BetterYTS sync code (it looks like BTS1-…)")?;
        let normalized = sync::code_of(&key);
        if self.code.as_deref() != Some(normalized.as_str()) {
            self.version = 0;
            self.snapshot.clear();
            self.ledger.clear();
            self.last_sync = None;
        }
        self.code = Some(normalized);
        self.enabled = true;
        self.last_error = None;
        Ok(())
    }

    pub fn disable(&mut self) {
        self.enabled = false;
        self.last_error = None;
    }

    /// Starts a new history-vault baseline after the server copy was explicitly erased or expired.
    /// This is a separate user-confirmed action; ordinary opt-out/opt-in preserves deletion history.
    pub fn reset_baseline(&mut self) {
        self.version = 0;
        self.snapshot.clear();
        self.ledger.clear();
        self.last_sync = None;
        self.last_error = None;
        self.enabled = true;
    }
}

pub struct HistorySyncStore {
    path: Option<PathBuf>,
    pub state: HistorySyncState,
}

impl HistorySyncStore {
    pub fn in_memory() -> Self { Self { path: None, state: HistorySyncState::default() } }

    pub fn open(dir: &Path) -> Self {
        let path = dir.join("history-sync.json");
        let state = std::fs::read_to_string(&path).ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default();
        Self { path: Some(path), state }
    }

    pub fn save(&self) -> Result<(), String> {
        let Some(path) = &self.path else { return Ok(()) };
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_string(&self.state).map_err(|e| e.to_string())?)
            .map_err(|e| format!("Couldn't save history-sharing settings: {e}"))?;
        std::fs::rename(&tmp, path).map_err(|e| format!("Couldn't save history-sharing settings: {e}"))
    }
}

pub struct HistorySyncOutcome {
    pub entries: Vec<Value>,
    pub changed: bool,
    pub version: u64,
}

fn request(api: &Api, method: &str, url: &str, auth: &str, body: Option<&Value>) -> Result<(u16, Value), String> {
    let agent = api.http();
    let req = match method {
        "GET" => agent.get(url),
        "PUT" => agent.put(url),
        "DELETE" => agent.delete(url),
        _ => return Err("Unsupported history sync request".into()),
    };
    let req = req.set("Authorization", &format!("Bearer {auth}"))
        .set("Cache-Control", "no-store")
        .timeout(std::time::Duration::from_secs(60));
    let result = match body {
        Some(value) => req.set("Content-Type", "application/json").send_string(&value.to_string()),
        None => req.call(),
    };
    match result {
        Ok(response) => {
            let status = response.status();
            Ok((status, response.into_json().unwrap_or(Value::Null)))
        }
        Err(ureq::Error::Status(status, response)) => Ok((status, response.into_json().unwrap_or(Value::Null))),
        Err(_) => Err("Can't reach BetterYTS history sync. Check your connection.".into()),
    }
}

fn failure(status: u16, body: &Value, fallback: &str) -> String {
    if let Some(message) = body.pointer("/error/message").and_then(Value::as_str).filter(|m| !m.is_empty()) {
        return message.to_string();
    }
    match status {
        403 => "The history vault belongs to another sync code.".into(),
        413 => "The shared history vault is too large.".into(),
        429 => "Too many history syncs this hour. Try again later.".into(),
        401 => "The history sync server refused this code.".into(),
        _ => format!("{fallback} (HTTP {status})"),
    }
}

pub fn sync_once(api: &Api, state: &mut HistorySyncState, local: &[Value], now_ms: u64) -> Result<HistorySyncOutcome, String> {
    if !state.enabled { return Err("History sharing is turned off on this device".into()); }
    let key = state.code.as_deref().and_then(sync::parse_code).ok_or("History sharing isn't configured")?;
    let url = format!("{}/api/sync/{}", api.base().trim_end_matches('/'), history_vault_id(&key));
    let auth = history_auth_of(&key);
    let before = local.to_vec();

    for _ in 0..3 {
        let (status, body) = request(api, "GET", &url, &auth, None)?;
        let (remote_version, remote_entries, remote_ledger) = match status {
            200 => {
                let data = body.get("data").cloned().unwrap_or(Value::Null);
                let iv = data.get("iv").and_then(Value::as_str).ok_or("The history server sent something unexpected")?;
                let ciphertext = data.get("data").and_then(Value::as_str).ok_or("The history server sent something unexpected")?;
                if ciphertext.len() > MAX_CIPHERTEXT { return Err("The history vault is too large to read".into()); }
                let plain = decrypt_history(&key, iv, ciphertext)?;
                let payload: Value = serde_json::from_str(&plain).map_err(|_| "The shared history couldn't be read".to_string())?;
                if payload.get("format").and_then(Value::as_str) != Some(HISTORY_FORMAT)
                    || payload.get("version").and_then(Value::as_u64) != Some(HISTORY_VERSION) {
                    return Err("The shared history uses a newer format; update BetterYTS before syncing".into());
                }
                let entries = payload.get("entries").and_then(Value::as_array).cloned().ok_or("The shared history payload is invalid")?;
                let ledger: Ledger = serde_json::from_value(payload.get("ledger").cloned().unwrap_or_else(|| json!({})))
                    .map_err(|_| "The shared history ledger is invalid".to_string())?;
                (data.get("version").and_then(Value::as_u64).unwrap_or(0), entries, ledger)
            }
            404 if state.version > 0 => return Err("The shared history vault is missing or was erased. Review this device's local history, then turn sharing off and explicitly enable it again to create a new shared copy.".into()),
            404 => (0, Vec::new(), Ledger::new()),
            _ => return Err(failure(status, &body, "History sync failed")),
        };

        let merged = merge_history(&state.snapshot, &state.ledger, local, &remote_entries, &remote_ledger, now_ms)?;
        let upload = remote_version == 0 || merged.ledger != remote_ledger;
        let mut version = remote_version;
        if upload {
            let payload = json!({ "format": HISTORY_FORMAT, "version": HISTORY_VERSION, "entries": merged.entries, "ledger": merged.ledger });
            let (iv, data) = encrypt_history(&key, &payload.to_string())?;
            if data.len() > MAX_CIPHERTEXT { return Err("History sync paused: the encrypted history vault is too large".into()); }
            let (put_status, put_body) = request(api, "PUT", &url, &auth, Some(&json!({ "iv": iv, "data": data, "baseVersion": remote_version })))?;
            match put_status {
                200 => version = put_body.pointer("/data/version").and_then(Value::as_u64).unwrap_or(remote_version + 1),
                409 => continue,
                _ => return Err(failure(put_status, &put_body, "Couldn't save shared history")),
            }
        }

        let changed = before != merged.entries;
        state.version = version;
        state.snapshot = merged.snapshot;
        state.ledger = merged.ledger;
        state.last_sync = Some(now_ms);
        state.last_error = None;
        return Ok(HistorySyncOutcome { entries: merged.entries, changed, version });
    }
    Err("Other devices kept changing shared history; try syncing again".into())
}

pub fn erase(api: &Api, state: &mut HistorySyncState) -> Result<(), String> {
    let Some(key) = state.code.as_deref().and_then(sync::parse_code) else { return Ok(()) };
    let url = format!("{}/api/sync/{}", api.base().trim_end_matches('/'), history_vault_id(&key));
    let (status, body) = request(api, "DELETE", &url, &history_auth_of(&key), None)?;
    if status == 200 || status == 404 {
        state.enabled = false;
        state.version = 0;
        state.snapshot.clear();
        state.ledger.clear();
        state.last_sync = None;
        state.last_error = None;
        return Ok(());
    }
    Err(failure(status, &body, "Couldn't erase shared history"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn offline_removal_and_new_play_converge_without_mutating_inputs() {
        let a = json!({"id":"aaaaaaaaaaa","at":100});
        let b = json!({"id":"bbbbbbbbbbb","at":200});
        let seed = merge_history(&Snapshot::new(), &Ledger::new(), &[a.clone()], &[], &Ledger::new(), 1000).unwrap();
        let changed_remote = merge_history(&seed.snapshot, &seed.ledger, &[a.clone(), b.clone()], &seed.entries, &seed.ledger, 1500).unwrap();
        let offline = merge_history(&seed.snapshot, &seed.ledger, &[], &changed_remote.entries, &changed_remote.ledger, 2000).unwrap();
        assert_eq!(offline.entries, vec![b]);
        assert_eq!(offline.ledger["h:aaaaaaaaaaa"], (2000, None));
        assert_eq!(seed.entries, vec![a]);
        assert_eq!(offline.ledger["h:bbbbbbbbbbb"], (200, Some("200".into())));
    }

    #[test]
    fn keeps_newest_300_and_tombstones_evictions() {
        let entries: Vec<Value> = (0..301).map(|n| json!({"id": format!("{n:011}"), "at": n})).collect();
        let merged = merge_history(&Snapshot::new(), &Ledger::new(), &entries, &[], &Ledger::new(), 1000).unwrap();
        assert_eq!(merged.entries.len(), 300);
        assert_eq!(merged.ledger["h:00000000000"].1, None);
        let replay = merge_history(&merged.snapshot, &merged.ledger, &[entries[0].clone()], &merged.entries, &merged.ledger, 2000).unwrap();
        assert!(!replay.entries.iter().any(|e| e["id"] == entries[0]["id"]));
    }

    #[test]
    fn deleted_plays_do_not_resurface_after_tombstone_retention_window() {
        let original = json!({"id":"aaaaaaaaaaa","at":100});
        let seed = merge_history(&Snapshot::new(), &Ledger::new(), &[original.clone()], &[], &Ledger::new(), 1000).unwrap();
        let deleted = merge_history(&seed.snapshot, &seed.ledger, &[], &seed.entries, &seed.ledger, 2_000_000_000).unwrap();
        let stale = merge_history(&deleted.snapshot, &deleted.ledger, &[original], &deleted.entries, &deleted.ledger, 4_000_000_000).unwrap();
        assert!(stale.entries.is_empty());
        assert_eq!(stale.ledger["h:aaaaaaaaaaa"].1, None);
    }

    #[test]
    fn an_actual_new_play_can_supersede_a_deletion_but_a_stale_replay_cannot() {
        let tombstones = Ledger::from([("h:aaaaaaaaaaa".into(), (500, None))]);
        let stale = merge_history(&Snapshot::new(), &tombstones, &[json!({"id":"aaaaaaaaaaa","at":400})], &[], &tombstones, 1000).unwrap();
        assert!(stale.entries.is_empty());
        let replay = merge_history(&Snapshot::new(), &tombstones, &[json!({"id":"aaaaaaaaaaa","at":600})], &[], &tombstones, 1000).unwrap();
        assert_eq!(replay.entries[0]["at"], 600);
    }

    #[test]
    fn explicit_reset_clears_only_the_shared_baseline_and_reenables_sharing() {
        let mut state = HistorySyncState {
            code: Some(sync::code_of(&[7u8; 32])),
            enabled: false,
            version: 9,
            snapshot: Snapshot::from([("h:aaaaaaaaaaa".into(), "100".into())]),
            ledger: Ledger::from([("h:aaaaaaaaaaa".into(), (100, Some("100".into())))]),
            last_sync: Some(500),
            last_error: Some("The shared history vault is missing or was erased".into()),
        };
        let code = state.code.clone();
        state.reset_baseline();
        assert!(state.enabled);
        assert_eq!(state.code, code);
        assert_eq!(state.version, 0);
        assert!(state.snapshot.is_empty());
        assert!(state.ledger.is_empty());
        assert_eq!(state.last_sync, None);
        assert_eq!(state.last_error, None);
    }

    #[test]
    fn domain_separated_keys_match_the_web_implementation() {
        let key = [7u8; 32];
        assert_eq!(history_vault_id(&key), "65510c42559d450ba03613e97bacb26e");
        assert_eq!(history_auth_of(&key), "aa3ab8fe19700cef736bc2f0b414b6bc9b854c20e2f74c03112905fc8dd51de4");
        let (iv, ciphertext) = encrypt_history(&key, "history payload").unwrap();
        assert_eq!(decrypt_history(&key, &iv, &ciphertext).unwrap(), "history payload");
        assert!(decrypt_history(&[8u8; 32], &iv, &ciphertext).is_err());
        assert_ne!(history_vault_id(&key), sync::vault_id(&key));
        assert_ne!(history_auth_of(&key), sync::auth_of(&key));
    }
}
