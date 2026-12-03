//! Proposed history merge. This module does not enable history sharing.
//! A caller must persist the result only after a successful version-checked write.
use serde_json::Value;
use crate::sync::{self, Items, Ledger, Snapshot};

const MAX_SHARED_HISTORY: usize = 300;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

fn index(entries: &[Value]) -> Result<Items, String> {
    let mut items = Items::new();
    for entry in entries {
        let id = entry.get("id").and_then(Value::as_str).filter(|id| crate::backup::is_video_id(id)).ok_or("Invalid history entry")?;
        let at = entry.get("at").and_then(Value::as_u64).filter(|n| *n <= MAX_SAFE_INTEGER).ok_or("Invalid history entry")?;
        if items.insert(format!("h:{id}"), (at.to_string(), entry.clone())).is_some() {
            return Err("Duplicate history entry".into());
        }
    }
    Ok(items)
}

fn validate_ledger(ledger: &Ledger) -> Result<(), String> {
    for (key, (at, hash)) in ledger {
        if !key.strip_prefix("h:").is_some_and(crate::backup::is_video_id) || *at > MAX_SAFE_INTEGER {
            return Err("Invalid history ledger".into());
        }
        if let Some(h) = hash {
            let n: u64 = h.parse().map_err(|_| "Invalid history ledger")?;
            if n > MAX_SAFE_INTEGER || n.to_string() != *h { return Err("Invalid history ledger".into()); }
        }
    }
    Ok(())
}

pub struct HistoryMerge {
    pub entries: Vec<Value>,
    pub ledger: Ledger,
    pub snapshot: Snapshot,
}

/// Merge newest plays and removals without mutating the caller's previous state.
pub fn merge_history(snapshot: &Snapshot, ledger: &Ledger, local: &[Value], remote: &[Value], remote_ledger: &Ledger, now: u64) -> Result<HistoryMerge, String> {
    if now > MAX_SAFE_INTEGER { return Err("Invalid history clock".into()); }
    validate_ledger(ledger)?;
    validate_ledger(remote_ledger)?;
    let mine = index(local)?;
    let theirs = index(remote)?;
    let mut local_ledger = ledger.clone();
    sync::update_ledger(&mut local_ledger, snapshot, &mine, now);
    let mut merged = sync::merge_ledgers(&local_ledger, remote_ledger);
    sync::prune(&mut merged, now);
    let mut live = Vec::new();
    for (key, (_, hash)) in &merged {
        if !key.strip_prefix("h:").is_some_and(crate::backup::is_video_id) { return Err("Invalid history ledger".into()); }
        if let Some(hash) = hash {
            let value = [mine.get(key), theirs.get(key)].into_iter().flatten().find(|(h, _)| h == hash)
                .ok_or("A synced history entry is missing; try syncing again")?;
            live.push(value.1.clone());
        }
    }
    live.sort_by(|a, b| b["at"].as_u64().cmp(&a["at"].as_u64()).then_with(|| a["id"].as_str().cmp(&b["id"].as_str())));
    for entry in live.iter().skip(MAX_SHARED_HISTORY) { merged.remove(&format!("h:{}", entry["id"].as_str().unwrap())); }
    live.truncate(MAX_SHARED_HISTORY);
    let result_snapshot = live.iter().map(|e| (format!("h:{}", e["id"].as_str().unwrap()), e["at"].as_u64().unwrap().to_string())).collect();
    Ok(HistoryMerge { entries: live, ledger: merged, snapshot: result_snapshot })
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
        assert_eq!(offline.ledger["h:bbbbbbbbbbb"], (1500, Some("200".into())));
    }

    #[test]
    fn keeps_newest_300_and_does_not_resurrect_a_deleted_play() {
        let entries: Vec<Value> = (0..301).map(|n| json!({"id": format!("{n:011}"), "at": n})).collect();
        let merged = merge_history(&Snapshot::new(), &Ledger::new(), &entries, &[], &Ledger::new(), 1000).unwrap();
        assert_eq!(merged.entries.len(), 300);
        assert!(!merged.snapshot.contains_key("h:00000000000"));
        assert!(!merged.ledger.contains_key("h:00000000000"));
        let removed = merge_history(&merged.snapshot, &merged.ledger, &[], &merged.entries, &merged.ledger, 2000).unwrap();
        assert!(removed.entries.is_empty());
        assert!(removed.ledger.values().all(|(_, hash)| hash.is_none()));
    }

    #[test]
    fn rejects_corrupt_or_missing_remote_contents() {
        let ledger = Ledger::from([("h:aaaaaaaaaaa".into(), (10, Some("100".into())))]);
        assert!(merge_history(&Snapshot::new(), &Ledger::new(), &[], &[], &ledger, 1000).is_err());
        let malformed = Ledger::from([("h:aaaaaaaaaaa".into(), (10, Some("01".into())))]);
        assert!(merge_history(&Snapshot::new(), &Ledger::new(), &[], &[], &malformed, 1000).is_err());
        assert!(merge_history(&Snapshot::new(), &Ledger::new(), &[json!({"id":"local:bad","at":1})], &[], &Ledger::new(), 1000).is_err());
    }
}
