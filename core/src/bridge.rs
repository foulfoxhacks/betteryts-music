//! One entry point for the app: `dispatch(method, json_args) -> json`.
//!
//! Every reply is `{"ok":true,"data":…}` or `{"ok":false,"error":"…"}`. Network calls run
//! without holding the state lock, so a slow request never blocks the queue or library.

use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use serde::de::DeserializeOwned;
use serde_json::{json, Value};

use crate::api::{Api, Filter, DEFAULT_BASE};
use crate::error::CoreError;
use crate::library::Store;
use crate::model::{Artist, Track};
use crate::queue::Queue;
use crate::plugins::SettingsStore;
use crate::stations::{Station, StationStore};
use crate::{google, links, plugins, radio};

struct State {
	api: Api,
	queue: Queue,
	store: Store,
	settings: SettingsStore,
	stations: StationStore,
	station_epoch: u64,
	sync: crate::sync::SyncStore,
	history_sync: crate::history_sync::HistorySyncStore,
}

static STATE: Mutex<Option<State>> = Mutex::new(None);
// History sync and erase share one operation lock. Without it, an initial PUT could race a
// DELETE that sees a not-yet-created vault and recreate it after the erase action returns.
static HISTORY_SYNC_OPERATION: Mutex<()> = Mutex::new(());
/// The app's data folder (from `init`), for files outside the State such as the link identity.
static DATA_DIR: Mutex<Option<String>> = Mutex::new(None);

fn data_dir() -> std::path::PathBuf {
	std::path::PathBuf::from(DATA_DIR.lock().unwrap_or_else(|p| p.into_inner()).clone().unwrap_or_else(|| std::env::temp_dir().to_string_lossy().into_owned()))
}

fn state() -> MutexGuard<'static, Option<State>> {
	STATE.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn with_state<R>(f: impl FnOnce(&mut State) -> Result<R, CoreError>) -> Result<R, CoreError> {
	let mut guard = state();
	let s = guard.get_or_insert_with(|| State { api: Api::new(DEFAULT_BASE), queue: Queue::default(), store: Store::in_memory(), settings: SettingsStore::in_memory(), stations: StationStore::in_memory(), station_epoch: 0, sync: crate::sync::SyncStore::in_memory(), history_sync: crate::history_sync::HistorySyncStore::in_memory() });
	f(s)
}

fn api() -> Api {
	with_state(|s| Ok(s.api.clone())).expect("infallible")
}

fn arg<T: DeserializeOwned>(args: &Value, key: &str) -> Result<T, CoreError> {
	let v = args.get(key).cloned().unwrap_or(Value::Null);
	serde_json::from_value(v).map_err(|e| CoreError::invalid(format!("Bad argument `{key}`: {e}")))
}

fn opt_str<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
	args.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn to_value<T: serde::Serialize>(v: T) -> Result<Value, CoreError> {
	serde_json::to_value(v).map_err(|e| CoreError::from(e.to_string()))
}

fn queue_op(f: impl FnOnce(&mut Queue)) -> Result<Value, CoreError> {
	with_state(|s| {
		f(&mut s.queue);
		to_value(s.queue.view())
	})
}

/// The library as the app sees it: play statistics stay in the core (they're only read through
/// `insights` and `smart.*`), so the reply after every change stays small.
fn library_view(lib: &crate::library::Library) -> Result<Value, CoreError> {
	let mut v = to_value(lib)?;
	if let Some(o) = v.as_object_mut() {
		o.remove("stats");
		o.remove("listening");
		o.remove("features");
		o.remove("queues");
		o.remove("queueStamp");
	}
	Ok(v)
}

/// Changes the library, saves it, and returns `{ result, library }`.
fn library_op<R: serde::Serialize>(f: impl FnOnce(&mut crate::library::Library) -> R) -> Result<Value, CoreError> {
	with_state(|s| {
		let result = f(&mut s.store.lib);
		s.store.save()?;
		Ok(json!({ "result": to_value(result)?, "library": library_view(&s.store.lib)? }))
	})
}

/// The artists you already listen to (compacted names), for station tuning.
fn known_artists(lib: &crate::library::Library) -> std::collections::HashSet<String> {
	let names = lib.favorites.iter().map(|t| &t.artist).chain(lib.history.iter().map(|h| &h.track.artist)).chain(lib.followed.iter().map(|a| &a.name));
	names.map(|n| crate::plugins::compact(n)).filter(|n| !n.is_empty()).collect()
}

/// Runs a station step without holding the lock (it goes to the network), then stores the result.
fn station_step(station: Station, epoch: u64, step: impl FnOnce(&mut Station, &crate::stations::Live, &std::collections::HashSet<String>, &dyn Fn(&Track) -> bool) -> Result<crate::stations::Outcome, String>) -> Result<Value, CoreError> {
	let (api, known, settings) = with_state(|s| Ok((s.api.clone(), known_artists(&s.store.lib), s.settings.settings.clone())))?;
	let mut station = station;
	let disliked: std::collections::HashSet<String> = with_state(|s| Ok(s.store.lib.disliked.iter().map(|t| t.id.clone()).collect()))?;
	let hidden = |t: &Track| settings.hides_track(t) || disliked.contains(&t.id);
	let mut outcome = step(&mut station, &crate::stations::Live { api: &api }, &known, &hidden)?;
	// Smart mix: reorder the page by genre, tempo, key and taste, and say why.
	let mut why = serde_json::Map::new();
	if station.mix == crate::stations::Mix::Smart && !outcome.tracks.is_empty() {
		let seed = Track { id: station.radio_from.clone().unwrap_or_default(), title: station.seed.title.clone(), artist: String::new(), artist_id: None, thumbnail: None, duration: None, duration_seconds: None, live: false, plays: None, raw_title: None };
		let (features, taste) = with_state(|s| Ok((s.store.lib.features.clone(), crate::recommend::taste(&s.store.lib))))?;
		let ranked = crate::recommend::rerank(&seed, std::mem::take(&mut outcome.tracks), &features, &taste);
		for (t, w) in ranked {
			if !w.reasons.is_empty() {
				why.insert(t.id.clone(), json!(w.reasons));
			}
			outcome.tracks.push(t);
		}
	}
	with_state(|s| {
		if s.station_epoch != epoch {
			return Err(CoreError::from("Radio selection changed"));
		}
		s.stations.stations.set_current(station);
		s.stations.stations.sync_saved();
		s.stations.save()?;
		let all = &s.stations.stations;
		let view = all.current.as_ref().map(|c| crate::stations::view(c, all));
		Ok(json!({ "station": to_value(view)?, "tracks": to_value(&outcome.tracks)?, "recovered": outcome.recovered, "filtered": outcome.filtered, "why": why }))
	})
}

fn stations_view(s: &State) -> Result<Value, CoreError> {
	let all = &s.stations.stations;
	let v = |list: &[Station]| list.iter().map(|x| crate::stations::view(x, all)).collect::<Vec<_>>();
	Ok(json!({
		"current": to_value(all.current.as_ref().map(|c| crate::stations::view(c, all)))?,
		"saved": to_value(v(&all.saved))?,
		"recent": to_value(v(&all.recent))?,
	}))
}

/// Keeps the current queue in "Previous queues" before it's replaced or cleared.
/// A failed write puts the list back, so memory never holds what the disk doesn't.
fn remember_queue(s: &mut State) -> Result<(), CoreError> {
	let before = s.store.lib.queues.clone();
	let v = s.queue.view();
	if s.store.lib.remember_queue(v.tracks, v.position.max(0) as usize, Store::now()) {
		if let Err(e) = s.store.save() {
			s.store.lib.queues = before;
			return Err(e.into());
		}
	}
	Ok(())
}

fn handle(method: &str, a: &Value) -> Result<Value, CoreError> {
	match method {
		"init" => {
			let dir: String = arg(a, "dataDir")?;
			*DATA_DIR.lock().unwrap_or_else(|p| p.into_inner()) = Some(dir.clone());
			let base = opt_str(a, "baseUrl").unwrap_or(DEFAULT_BASE).to_string();
			let mut guard = state();
			let (queue, station_epoch) = guard.take().map(|s| (s.queue, s.station_epoch.wrapping_add(1))).unwrap_or_default();
			let mut api = Api::new(&base);
			api.region = opt_str(a, "region").unwrap_or("").chars().filter(|c| c.is_ascii_alphabetic()).take(2).collect::<String>().to_uppercase();
			*guard = Some(State { api, queue, store: Store::open(Path::new(&dir)), settings: SettingsStore::open(Path::new(&dir)), stations: StationStore::open(Path::new(&dir)), station_epoch, sync: crate::sync::SyncStore::open(Path::new(&dir)), history_sync: crate::history_sync::HistorySyncStore::open(Path::new(&dir)) });
			Ok(json!({ "version": env!("CARGO_PKG_VERSION"), "baseUrl": base }))
		}

		// ---- browse ----
		"search" => {
			let mut page = api().search(&arg::<String>(a, "query")?, Filter::parse(opt_str(a, "filter").unwrap_or("all")), opt_str(a, "page"))?;
			// DeArrow (opt-in): better titles from the community, run through the same title clean-up.
			if with_state(|s| Ok(s.settings.settings.enabled("dearrow")))? {
				let ids: Vec<String> = page.items.iter().filter_map(|i| if let crate::model::Item::Track(t) = i { Some(t.id.clone()) } else { None }).collect();
				let titles = plugins::dearrow_titles(&api(), &ids);
				for i in page.items.iter_mut() {
					if let crate::model::Item::Track(t) = i {
						if let Some(title) = titles.get(&t.id) {
							t.title = crate::music::split_title(title, &t.artist).0;
						}
					}
				}
			}
			with_state(|s| {
				let st = &s.settings.settings;
				page.items.retain(|i| match i {
					crate::model::Item::Track(t) => !st.hides_track(t),
					crate::model::Item::Artist(ar) => !st.hides_artist(ar),
					_ => true,
				});
				Ok(())
			})?;
			to_value(page)
		}
		"suggest" => to_value(api().suggest(&arg::<String>(a, "query")?)?),
		"video" => to_value(api().video(&arg::<String>(a, "id")?)?),
		"radio" => {
			let mut page = radio::radio(&arg::<String>(a, "id")?, opt_str(a, "next"), &api().region)?;
			with_state(|s| {
				page.tracks.retain(|t| !s.settings.settings.hides_track(t));
				Ok(())
			})?;
			to_value(page)
		}
		// ---- stations (radio that owns its continuation, repeats, feedback and recovery) ----
		"station.start" => {
			let seed = crate::stations::Seed { kind: arg(a, "kind")?, id: arg(a, "id")?, title: arg::<Option<String>>(a, "title")?.unwrap_or_default(), art: arg(a, "art")? };
			let mix: crate::stations::Mix = arg::<Option<crate::stations::Mix>>(a, "mix")?.unwrap_or_default();
			let own: Option<Vec<Track>> = arg(a, "tracks")?;
			// Starting a station you've had before keeps its tuning and blocked songs.
			let (known, epoch) = with_state(|s| {
				s.station_epoch = s.station_epoch.wrapping_add(1);
				Ok((s.stations.stations.find(&crate::stations::station_id(seed.kind, &seed.id)), s.station_epoch))
			})?;
			let station = match known {
				Some(mut st) => {
					st.seen.clear();
					st.next = None;
					st.radio_from = (seed.kind == crate::stations::SeedKind::Track).then(|| seed.id.clone());
					if a.get("mix").is_some() {
						st.mix = mix;
					}
					st
				}
				None => Station::new(seed, mix, Store::now()),
			};
			station_step(station, epoch, |st, src, known, hidden| crate::stations::start(st, src, own, known, hidden))
		}
		"station.resume" => {
			let id: String = arg(a, "id")?;
			let (mut st, epoch) = with_state(|s| {
				let st = s.stations.stations.find(&id).ok_or_else(|| CoreError::invalid("That station isn't saved anymore"))?;
				s.station_epoch = s.station_epoch.wrapping_add(1);
				Ok((st, s.station_epoch))
			})?;
			st.seen.clear();
			st.next = None;
			let own: Option<Vec<Track>> = arg(a, "tracks")?;
			station_step(st, epoch, |st, src, known, hidden| crate::stations::start(st, src, own, known, hidden))
		}
		"station.more" => {
			let (st, epoch) = with_state(|s| {
				let st = s.stations.stations.current.clone().ok_or_else(|| CoreError::invalid("No station is playing"))?;
				Ok((st, s.station_epoch))
			})?;
			station_step(st, epoch, |st, src, known, hidden| crate::stations::more(st, src, known, hidden))
		}
		"station.feedback" => {
			let (t, kind): (Track, crate::stations::Feedback) = (arg(a, "track")?, arg(a, "kind")?);
			with_state(|s| {
				let all = &mut s.stations.stations;
				let Some(cur) = all.current.as_mut() else { return Ok(json!({ "result": Value::Null })) };
				let result = crate::stations::feedback(cur, &t, kind, Store::now());
				all.sync_saved();
				s.stations.save()?;
				Ok(json!({ "result": result, "stations": stations_view(s)? }))
			})
		}
		"station.tune" => {
			let mix: crate::stations::Mix = arg(a, "mix")?;
			with_state(|s| {
				if let Some(cur) = s.stations.stations.current.as_mut() {
					cur.mix = mix;
				}
				s.stations.stations.sync_saved();
				s.stations.save()?;
				stations_view(s)
			})
		}
		"station.save" => with_state(|s| {
			if !s.stations.stations.save_current() {
				return Err(CoreError::from("Couldn't save this station (nothing playing, or 50 saved already)"));
			}
			s.stations.save()?;
			stations_view(s)
		}),
		"station.delete" => {
			let id: String = arg(a, "id")?;
			with_state(|s| {
				s.stations.stations.delete(&id);
				s.store.lib.pinned.retain(|k| k != &format!("station:{id}"));
				s.store.save()?;
				s.stations.save()?;
				stations_view(s)
			})
		}
		"station.stop" => with_state(|s| {
			s.station_epoch = s.station_epoch.wrapping_add(1);
			s.stations.stations.stop();
			s.stations.save()?;
			stations_view(s)
		}),
		"stations.list" => with_state(|s| stations_view(s)),

		"playlist" => to_value(api().playlist(&arg::<String>(a, "id")?, opt_str(a, "page"))?),
		"artist" => to_value(api().artist(&arg::<String>(a, "id")?, opt_str(a, "page"), opt_str(a, "name"))?),
		"feed" => {
			let followed = with_state(|s| Ok(s.store.lib.followed.clone()))?;
			let (mut tracks, failed) = api().feed(&followed, 60);
			with_state(|s| {
				tracks.retain(|t| !s.settings.settings.hides_track(t));
				Ok(())
			})?;
			Ok(json!({ "tracks": to_value(tracks)?, "failed": failed }))
		}
		"resolveLink" => to_value(links::resolve(&arg::<String>(a, "text")?)),
		"spotify.read" => to_value(crate::spotify::read(&api(), &arg::<String>(a, "link")?)?),
		"spotify.match" => to_value(crate::spotify::match_song(&api(), &arg::<crate::spotify::SpotifyTrack>(a, "track")?)?),

		// ---- queue ----
		"queue.get" => queue_op(|_| {}),
		"queue.set" => {
			let tracks: Vec<Track> = arg(a, "tracks")?;
			let start: usize = arg::<Option<usize>>(a, "start")?.unwrap_or(0);
			let shuffle: bool = arg::<Option<bool>>(a, "shuffle")?.unwrap_or(false);
			let radio = arg::<Option<bool>>(a, "radio")?.unwrap_or(false);
			let remember = arg::<Option<bool>>(a, "remember")?.unwrap_or(false);
			with_state(|s| {
				if remember {
					remember_queue(s)?;
				}
				s.queue.set(tracks, start, shuffle);
				if radio { s.queue.set_repeat(crate::queue::Repeat::Off); }
				to_value(s.queue.view())
			})
		}
		"queue.restoreSnapshot" => {
			let tracks: Vec<Track> = arg(a, "tracks")?;
			let position: usize = arg::<Option<usize>>(a, "position")?.unwrap_or(0);
			let shuffle: bool = arg::<Option<bool>>(a, "shuffle")?.unwrap_or(false);
			let repeat: crate::queue::Repeat = arg::<Option<crate::queue::Repeat>>(a, "repeat")?.unwrap_or_default();
			let original_order: Option<Vec<usize>> = arg(a, "originalOrder")?;
			queue_op(|q| q.restore(tracks, position, shuffle, repeat, original_order))
		}
		"queue.next" => {
			let user = arg::<Option<bool>>(a, "user")?.unwrap_or(true);
			with_state(|s| {
				let moved = s.queue.next(user).is_some();
				let mut v = to_value(s.queue.view())?;
				v["ended"] = json!(!moved);
				Ok(v)
			})
		}
		"queue.previous" => queue_op(|q| {
			q.previous();
		}),
		"queue.jump" => {
			let pos: usize = arg(a, "position")?;
			queue_op(|q| {
				q.jump(pos);
			})
		}
		"queue.add" => {
			let t: Track = arg(a, "track")?;
			queue_op(|q| {
				q.add(t);
			})
		}
		"queue.addAll" => {
			let ts: Vec<Track> = arg(a, "tracks")?;
			let expected: Option<u64> = arg(a, "expectedGeneration")?;
			with_state(|s| {
				if expected.is_some_and(|generation| generation != s.queue.generation()) {
					return Err(CoreError::from("The queue was replaced before these tracks could be added."));
				}
				for t in ts {
					if !s.queue.add(t) {
						break;
					}
				}
				to_value(s.queue.view())
			})
		}
		"queue.playNext" => {
			let t: Track = arg(a, "track")?;
			queue_op(|q| {
				q.play_next(t);
			})
		}
		"queue.remove" => {
			let pos: usize = arg(a, "position")?;
			queue_op(|q| q.remove(pos))
		}
		"queue.move" => {
			let (from, to): (usize, usize) = (arg(a, "from")?, arg(a, "to")?);
			queue_op(|q| q.move_track(from, to))
		}
		"queue.shuffle" => queue_op(|q| {
			q.toggle_shuffle();
		}),
		"queue.repeat" => queue_op(|q| {
			q.cycle_repeat();
		}),
		"queue.clear" => {
			let remember = arg::<Option<bool>>(a, "remember")?.unwrap_or(false);
			with_state(|s| {
				if remember {
					remember_queue(s)?;
				}
				s.queue.clear();
				to_value(s.queue.view())
			})
		}
		"queue.dedupe" => with_state(|s| {
			let removed = s.queue.dedupe();
			let mut v = to_value(s.queue.view())?;
			v["removed"] = json!(removed);
			Ok(v)
		}),
		// Previous queues: summaries only, so the reply stays small.
		"queue.history" => with_state(|s| {
			let list: Vec<Value> = s.store.lib.queues.iter().map(|q| json!({ "savedAt": q.saved_at, "count": q.tracks.len(), "current": q.tracks.get(q.position), "tracks": q.tracks.iter().take(4).collect::<Vec<_>>() })).collect();
			Ok(json!(list))
		}),
		// Plays a previous queue again; the queue it replaces is kept, so this can be undone.
		"queue.restore" => {
			// `savedAt` names the entry, so a list that changed since it was shown can't restore the wrong one.
			let (index, saved_at): (usize, u64) = (arg(a, "index")?, arg(a, "savedAt")?);
			with_state(|s| {
				if s.store.lib.queues.get(index).map(|q| q.saved_at) != Some(saved_at) {
					return Err(CoreError::invalid("That queue isn't saved anymore"));
				}
				let before = s.store.lib.queues.clone();
				let saved = s.store.lib.queues.remove(index);
				let v = s.queue.view();
				s.store.lib.remember_queue(v.tracks, v.position.max(0) as usize, Store::now());
				if let Err(e) = s.store.save() {
					s.store.lib.queues = before;
					return Err(e.into());
				}
				s.queue.set(saved.tracks, saved.position, false);
				to_value(s.queue.view())
			})
		}

		// ---- library ----
		"library.get" => with_state(|s| library_view(&s.store.lib)),
		"library.favorite" => {
			let t: Track = arg(a, "track")?;
			library_op(|l| l.toggle_favorite(t))
		}
		"library.played" => {
			let t: Track = arg(a, "track")?;
			// The phone's local hour and day, for insights; the core doesn't know the time zone.
			let hour: Option<u32> = arg(a, "hour")?;
			let day: Option<u32> = arg(a, "day")?;
			// `count: false`: the app had stats switched off when the song started (history still keeps it).
			let count = arg::<Option<bool>>(a, "count")?.unwrap_or(true);
			let now = Store::now();
			library_op(|l| {
				if count {
					l.record_play(&t, now, hour, day);
				}
				l.add_history(t, now)
			})
		}
		"library.listened" => {
			let (id, seconds): (String, u64) = (arg(a, "id")?, arg(a, "seconds")?);
			let day: Option<u32> = arg(a, "day")?;
			with_state(|s| {
				s.store.lib.add_listened(&id, seconds, day);
				s.store.save()?;
				Ok(Value::Null)
			})
		}
		"library.skipped" => {
			let (id, day): (String, Option<u32>) = (arg(a, "id")?, arg(a, "day")?);
			with_state(|s| {
				s.store.lib.record_skip(&id, day);
				s.store.save()?;
				Ok(Value::Null)
			})
		}
		"library.statsOff" => {
			let off: bool = arg(a, "off")?;
			// A failed save puts the switch back, so memory never disagrees with the disk.
			with_state(|s| {
				let before = s.store.lib.stats_off;
				s.store.lib.stats_off = off;
				if let Err(e) = s.store.save() {
					s.store.lib.stats_off = before;
					return Err(e.into());
				}
				Ok(json!({ "result": off, "library": library_view(&s.store.lib)? }))
			})
		}
		"library.clearHistory" => library_op(|l| l.history.clear()),
		"library.removeHistory" => {
			let id: String = arg(a, "id")?;
			library_op(|l| l.remove_history(&id))
		}
		"library.clearStats" => library_op(|l| l.clear_stats()),
		"library.addSearch" => {
			let q: String = arg(a, "query")?;
			library_op(|l| l.add_search(&q, Store::now()))
		}
		"library.removeSearch" => {
			let q: String = arg(a, "query")?;
			library_op(|l| l.remove_search(&q))
		}
		"library.clearSearches" => library_op(|l| l.searches.clear()),
		"library.pin" => {
			let key: String = arg(a, "key")?;
			library_op(|l| l.toggle_pin(&key))
		}
		"library.movePlaylistTrack" => {
			let (id, from, to): (String, usize, usize) = (arg(a, "id")?, arg(a, "from")?, arg(a, "to")?);
			library_op(|l| l.move_in_playlist(&id, from, to))
		}
		"library.removeManyFromPlaylist" => {
			let (id, indexes): (String, Vec<usize>) = (arg(a, "id")?, arg(a, "indexes")?);
			library_op(|l| l.remove_many_from_playlist(&id, &indexes))
		}
		"library.addManyToPlaylist" => {
			let (id, tracks): (String, Vec<Track>) = (arg(a, "id")?, arg(a, "tracks")?);
			library_op(|l| l.add_many_to_playlist(&id, tracks))
		}
		"library.dedupePlaylist" => {
			let id: String = arg(a, "id")?;
			library_op(|l| l.dedupe_playlist(&id))
		}
		"library.mergePlaylists" => {
			let (target, source): (String, String) = (arg(a, "target")?, arg(a, "source")?);
			let delete: bool = arg::<Option<bool>>(a, "deleteSource")?.unwrap_or(false);
			library_op(|l| l.merge_playlists(&target, &source, delete))
		}
		"library.duplicatePlaylist" => {
			let id: String = arg(a, "id")?;
			library_op(|l| l.duplicate_playlist(&id))
		}

		// ---- smart playlists and insights (worked out on the phone) ----
		"library.sort" => {
			let (tracks, sort): (Vec<Track>, crate::smart::Sort) = (arg(a, "tracks")?, arg(a, "sort")?);
			with_state(|s| to_value(crate::smart::sort_tracks(&s.store.lib, &tracks, sort)))
		}
		"smart.list" => with_state(|s| to_value(crate::smart::list(&s.store.lib, Store::now()))),
		"smart.tracks" => {
			let rule: Option<crate::smart::Rule> = arg(a, "rule")?;
			let id = opt_str(a, "id").map(String::from);
			with_state(|s| {
				let rule = match (rule, id) {
					(Some(r), _) => r,
					(None, Some(id)) => crate::smart::rule_for(&s.store.lib, &id).ok_or_else(|| CoreError::invalid("That smart playlist doesn't exist anymore"))?,
					(None, None) => return Err(CoreError::invalid("Bad argument `rule`")),
				};
				let tracks = crate::smart::evaluate(&s.store.lib, &rule, Store::now());
				Ok(json!({ "tracks": to_value(&tracks)?, "description": crate::smart::describe(&rule) }))
			})
		}
		"smart.preview" => {
			let rule: crate::smart::Rule = arg(a, "rule")?;
			with_state(|s| {
				let tracks = crate::smart::evaluate(&s.store.lib, &rule, Store::now());
				Ok(json!({ "count": tracks.len(), "tracks": to_value(&tracks[..tracks.len().min(25)])?, "description": crate::smart::describe(&rule.clone().clamped()) }))
			})
		}
		"smart.save" => {
			let (name, rule): (String, crate::smart::Rule) = (arg(a, "name")?, arg(a, "rule")?);
			library_op(|l| l.save_smart(&name, rule))
		}
		"smart.delete" => {
			let id: String = arg(a, "id")?;
			library_op(|l| l.delete_smart(&id))
		}
		"insights" => {
			let today: u32 = arg(a, "today")?;
			with_state(|s| to_value(crate::smart::insights(&s.store.lib, today)))
		}
		"library.createPlaylist" => {
			let name: String = arg::<Option<String>>(a, "name")?.unwrap_or_default();
			let tracks: Vec<Track> = arg::<Option<Vec<Track>>>(a, "tracks")?.unwrap_or_default();
			library_op(|l| l.create_playlist(&name, tracks))
		}
		"library.renamePlaylist" => {
			let (id, name): (String, String) = (arg(a, "id")?, arg(a, "name")?);
			library_op(|l| l.rename_playlist(&id, &name))
		}
		"library.deletePlaylist" => {
			let id: String = arg(a, "id")?;
			library_op(|l| l.delete_playlist(&id))
		}
		"library.addToPlaylist" => {
			let (id, t): (String, Track) = (arg(a, "id")?, arg(a, "track")?);
			library_op(|l| l.add_to_playlist(&id, t))
		}
		"library.removeFromPlaylist" => {
			let (id, index): (String, usize) = (arg(a, "id")?, arg(a, "index")?);
			library_op(|l| l.remove_from_playlist(&id, index))
		}
		"library.follow" => {
			let artist: Artist = arg(a, "artist")?;
			library_op(|l| l.toggle_follow(artist))
		}

		// ---- Google account (optional, read-only import) ----
		"google.exchange" => {
			let (code, verifier): (String, String) = (arg(a, "code")?, arg(a, "verifier")?);
			to_value(google::exchange(api().base(), &code, &verifier)?)
		}
		"google.refresh" => to_value(google::refresh(api().base(), &arg::<String>(a, "refreshToken")?)?),
		"google.revoke" => {
			google::revoke(api().base(), &arg::<String>(a, "token")?)?;
			Ok(Value::Null)
		}
		"google.profile" => to_value(google::YouTube::new(&arg::<String>(a, "accessToken")?).channel_title()?),
		"google.import" => {
			let yt = google::YouTube::new(&arg::<String>(a, "accessToken")?);
			let want = |k: &str| a.get(k).and_then(Value::as_bool).unwrap_or(true);
			// Fetch everything first (no lock held), then merge in one go.
			let playlists = if want("playlists") { yt.playlists()? } else { Vec::new() };
			let liked = if want("liked") { yt.liked()? } else { Vec::new() };
			let followed = if want("subscriptions") { yt.subscriptions()? } else { Vec::new() };
			let playlists = playlists.into_iter().map(|p| (p.id, p.title, p.tracks)).collect();
			library_op(|l| l.import_youtube(playlists, liked, followed))
		}

		// ---- settings and plugins ----
		"settings.get" => with_state(|s| Ok(s.settings.settings.view())),
		"settings.theme" => {
			let id: String = arg(a, "theme")?;
			with_state(|s| {
				if !s.settings.settings.set_theme(&id) {
					return Err(CoreError::invalid(format!("Unknown theme `{id}`")));
				}
				s.settings.save()?;
				Ok(s.settings.settings.view())
			})
		}
		"plugins.set" => {
			let (id, on): (String, bool) = (arg(a, "id")?, arg(a, "enabled")?);
			with_state(|s| {
				if !s.settings.settings.set_plugin(&id, on) {
					return Err(CoreError::invalid(format!("Unknown plugin `{id}`")));
				}
				s.settings.save()?;
				Ok(s.settings.settings.view())
			})
		}
		"settings.hidden" => {
			let (channels, words): (Vec<String>, Vec<String>) = (arg(a, "channels")?, arg(a, "words")?);
			with_state(|s| {
				s.settings.settings.set_hidden(&channels, &words);
				s.settings.save()?;
				Ok(s.settings.settings.view())
			})
		}
		"settings.hideArtist" => {
			let name: String = arg(a, "name")?;
			let id = opt_str(a, "id").map(String::from);
			with_state(|s| {
				s.settings.settings.toggle_hidden_artist(&name, id.as_deref());
				s.settings.save()?;
				Ok(s.settings.settings.view())
			})
		}
		"backup.export" => {
			let version: String = arg::<Option<String>>(a, "appVersion")?.unwrap_or_default();
			with_state(|s| Ok(json!({ "text": crate::backup::export_with_queue(&s.store.lib, &s.settings.settings, &version, Store::now(), &s.queue.view().tracks).to_string() })))
		}
		"backup.preview" => {
			let text: String = arg(a, "text")?;
			let mode = crate::backup::Mode::parse(opt_str(a, "mode"));
			with_state(|s| {
				let (info, summary) = crate::backup::preview(&text, &s.store, &s.settings.settings, mode)?;
				Ok(json!({ "info": to_value(info)?, "summary": to_value(summary)? }))
			})
		}
		"backup.import" => {
			let text: String = arg(a, "text")?;
			let mode = crate::backup::Mode::parse(opt_str(a, "mode"));
			with_state(|s| {
				let sum = crate::backup::import_with(&text, &mut s.store, &mut s.settings.settings, mode)?;
				s.store.save()?;
				s.settings.save()?;
				Ok(json!({ "summary": sum, "settings": s.settings.settings.view() }))
			})
		}
		"spotify.clientId" => Ok(json!({ "clientId": crate::spotify_account::client_id(&api())? })),
		"spotify.exchange" => {
			let (client, redirect, code, verifier): (String, String, String, String) = (arg(a, "clientId")?, arg(a, "redirectUri")?, arg(a, "code")?, arg(a, "verifier")?);
			Ok(json!({ "token": crate::spotify_account::exchange(&client, &redirect, &code, &verifier)? }))
		}
		"spotify.playlists" => to_value(crate::spotify_account::playlists(&arg::<String>(a, "token")?)?),
		"spotify.tracks" => to_value(crate::spotify_account::tracks(&arg::<String>(a, "token")?, &arg::<String>(a, "id")?, &arg::<String>(a, "name")?)?),
		"inworld.check" => to_value(crate::inworld::check(&api(), &arg::<String>(a, "code")?)?),
		"inworld.preview" | "inworld.send" => {
			let ids: Vec<String> = arg::<Option<Vec<String>>>(a, "playlistIds")?.unwrap_or_default();
			let include_liked: bool = arg::<Option<bool>>(a, "liked")?.unwrap_or(false);
			let include_queue: bool = arg::<Option<bool>>(a, "queue")?.unwrap_or(false);
			let save: bool = arg::<Option<bool>>(a, "save")?.unwrap_or(false);
			let lists = with_state(|s| {
				let mut out: Vec<(String, Vec<Track>)> = Vec::new();
				if include_queue {
					let q = s.queue.view();
					if !q.tracks.is_empty() {
						out.push(("Now playing queue".to_string(), q.tracks));
					}
				}
				if include_liked && !s.store.lib.favorites.is_empty() {
					out.push(("Liked songs".to_string(), s.store.lib.favorites.clone()));
				}
				for p in s.store.lib.playlists.iter().filter(|p| ids.contains(&p.id)) {
					out.push((p.name.clone(), p.tracks.clone()));
				}
				Ok(out)
			})?;
			if method == "inworld.preview" {
				let (_, pv) = crate::inworld::payload("XXXX-XXXX", "youtube", save, &lists)?;
				return to_value(pv);
			}
			let (code, service): (String, String) = (arg(a, "code")?, arg(a, "service")?);
			let (playlists, tracks) = crate::inworld::send(&api(), &code, &service, save, &lists)?;
			let names: Vec<String> = lists.iter().map(|(n, _)| n.clone()).collect();
			let lib = library_op(|l| l.record_world_send(crate::library::WorldSend { at: Store::now(), service: service.clone(), playlists, tracks, saved: save, expires_at: None, names }))?;
			Ok(json!({ "playlists": playlists, "tracks": tracks, "library": lib["library"] }))
		}
		"inworld.forget" => library_op(|l| l.world_sends.clear()),
		"qr" => {
			let q = crate::qr::encode(&arg::<String>(a, "text")?)?;
			Ok(json!({ "size": q.size, "rows": q.rows() }))
		}
		"plugins.category" => {
			let (id, on): (String, bool) = (arg(a, "id")?, arg(a, "enabled")?);
			with_state(|s| {
				if !s.settings.settings.set_category(&id, on) {
					return Err(CoreError::invalid(format!("Unknown category `{id}`")));
				}
				s.settings.save()?;
				Ok(s.settings.settings.view())
			})
		}
		"plugins.install" => {
			let manifest: String = arg(a, "manifest")?;
			with_state(|s| {
				s.settings.settings.install(&manifest)?;
				s.settings.save()?;
				Ok(s.settings.settings.view())
			})
		}
		"plugins.remove" => {
			let id: String = arg(a, "id")?;
			with_state(|s| {
				if !s.settings.settings.remove(&id) {
					return Err(CoreError::invalid(format!("No community plugin `{id}`")));
				}
				s.settings.save()?;
				Ok(s.settings.settings.view())
			})
		}
		"rooms.new" => {
			let v = api().get_json("/api/rooms/new", &[])?;
			Ok(json!({ "code": v.get("code"), "hostKey": v.get("hostKey") }))
		}
		"plugin.segments" => {
			let cats = with_state(|s| Ok(s.settings.settings.sponsor_categories.clone()))?;
			to_value(plugins::segments(&api(), &arg::<String>(a, "id")?, &cats)?)
		}
		"settings.sponsorCategories" => {
			let cats: Vec<String> = arg(a, "categories")?;
			with_state(|s| {
				s.settings.settings.sponsor_categories = plugins::clean_categories(&cats);
				s.settings.save()?;
				Ok(s.settings.settings.view())
			})
		}

		// ---- dislikes, album actions, sharing ----
		"library.dislike" => {
			let t: Track = arg(a, "track")?;
			library_op(|l| l.toggle_dislike(t))
		}
		"library.likeMany" => {
			let ts: Vec<Track> = arg(a, "tracks")?;
			library_op(|l| l.like_many(ts))
		}
		"share.clean" => Ok(json!(links::clean_share(&arg::<String>(a, "text")?))),

		// ---- BetterYTS Sync: end-to-end encrypted library sync (sync.rs) ----
		"sync.get" => with_state(|s| Ok(s.sync.state.view())),
		"sync.newCode" => with_state(|s| {
			let code = crate::sync::code_of(&crate::sync::new_key());
			let normalized = s.sync.state.set_code(&code)?;
			if s.history_sync.state.code.as_deref() != Some(normalized.as_str()) {
				s.history_sync.state.disable();
				s.history_sync.save()?;
			}
			s.sync.save()?;
			Ok(s.sync.state.view())
		}),
		"sync.setCode" => {
			let code: String = arg(a, "code")?;
			with_state(|s| {
				let normalized = s.sync.state.set_code(&code)?;
				if s.history_sync.state.code.as_deref() != Some(normalized.as_str()) {
					s.history_sync.state.disable();
					s.history_sync.save()?;
				}
				s.sync.save()?;
				Ok(s.sync.state.view())
			})
		},
		"sync.off" => with_state(|s| {
			let had = s.sync.state.code.take().is_some();
			s.sync.state = crate::sync::SyncState::default();
			s.history_sync.state.disable();
			s.history_sync.save()?;
			s.sync.save()?;
			Ok(json!({ "removed": had }))
		}),
		"sync.now" => {
			let (api, mut state, local, before_library, before_settings) = with_state(|s| {
				let mut local = crate::backup::export(&s.store.lib, &s.settings.settings, env!("CARGO_PKG_VERSION"), Store::now());
				if let Some(lib) = local.get_mut("library") {
					for field in ["favorites", "disliked"] {
						if let Some(items) = lib.get_mut(field).and_then(Value::as_array_mut) {
							items.retain(|v| !v.get("id").and_then(Value::as_str).unwrap_or("").starts_with("local:"));
						}
					}
					if let Some(playlists) = lib.get_mut("playlists").and_then(Value::as_array_mut) {
						let local_only: std::collections::HashSet<String> = s.store.lib.playlists.iter()
							.filter(|p| p.source.as_deref() == Some("local-only:sync-deletion") && p.tracks.iter().all(|t| t.id.starts_with("local:")))
							.map(crate::backup::playlist_id).collect();
						playlists.retain(|p| !local_only.contains(p.get("id").and_then(Value::as_str).unwrap_or("")));
						for p in playlists {
							if let Some(items) = p.get_mut("items").and_then(Value::as_array_mut) {
								items.retain(|v| !v.get("id").and_then(Value::as_str).unwrap_or("").starts_with("local:"));
							}
						}
					}
				}
				Ok((s.api.clone(), s.sync.state.clone(), local, s.store.lib.clone(), s.settings.settings.clone()))
			})?;
			let state_before = state.clone();
			if state.code.is_none() {
				return Err(CoreError::invalid("Sync isn't set up on this device".to_string()));
			}
			// The round trip happens without the lock, so a slow network never freezes playback.
			let out = match crate::sync::sync_once(&api, &mut state, &local, Store::now()) {
				Ok(out) => out,
				Err(message) => {
					let _ = with_state(|s| {
						if s.sync.state == state_before {
							s.sync.state.last_error = Some(message.clone());
							s.sync.save()?;
						}
						Ok(())
					});
					return Err(CoreError::from(message));
				}
			};
			with_state(|s| {
				if s.sync.state != state_before {
					return Err(CoreError::from("Sync settings changed during sync. Try again."));
				}
				if s.store.lib != before_library || s.settings.settings != before_settings {
					return Err(CoreError::from("Your library changed during sync. Try again to include the latest changes."));
				}
				if out.changed {
					crate::sync::apply(&out.merged, &mut s.store, &mut s.settings.settings)?;
					s.store.save()?;
					s.settings.save()?;
				}
				s.sync.state = state;
				s.sync.save()?;
				Ok(json!({ "changed": out.changed, "version": out.version, "uploaded": out.uploaded, "lastSync": s.sync.state.last_sync, "sync": s.sync.state.view(), "library": library_view(&s.store.lib)? }))
			})
		}
		"sync.erase" => {
			let (api, mut state) = with_state(|s| Ok((s.api.clone(), s.sync.state.clone())))?;
			let state_before = state.clone();
			crate::sync::erase(&api, &mut state).map_err(CoreError::from)?;
			with_state(|s| {
				if s.sync.state != state_before {
					return Err(CoreError::from("Sync settings changed while erasing the vault."));
				}
				s.sync.state = state;
				s.sync.save()?;
				Ok(s.sync.state.view())
			})
		}

		// ---- scrobbling (ListenBrainz, opt-in; the token stays in the settings file) ----
		"scrobble.connect" => {
			let token: String = arg(a, "token")?;
			let user = crate::scrobble::validate(&token)?;
			with_state(|s| {
				s.settings.settings.listenbrainz_token = Some(token.trim().to_string());
				s.settings.save()?;
				Ok(json!({ "user": user, "settings": s.settings.settings.view() }))
			})
		}
		"scrobble.disconnect" => with_state(|s| {
			s.settings.settings.listenbrainz_token = None;
			s.settings.save()?;
			Ok(s.settings.settings.view())
		}),
		"scrobble.nowPlaying" | "scrobble.listen" => {
			let t: Track = arg(a, "track")?;
			let Some(token) = with_state(|s| Ok(s.settings.settings.listenbrainz_token.clone()))? else { return Ok(json!({ "sent": false })) };
			let at = if method == "scrobble.listen" {
				let listened: u64 = arg(a, "listened")?;
				if !crate::scrobble::should_scrobble(t.duration_seconds, listened) {
					return Ok(json!({ "sent": false }));
				}
				Some(arg::<Option<u64>>(a, "startedAt")?.unwrap_or_else(|| Store::now()) / 1000)
			} else {
				None
			};
			crate::scrobble::submit(&token, &t, at)?;
			Ok(json!({ "sent": true }))
		}
		"plugin.dislikes" => Ok(plugins::dislikes(&api(), &arg::<String>(a, "id")?)?),
		"plugin.lyrics" => to_value(plugins::lyrics(&arg::<Track>(a, "track")?)?),
		"plugin.dearrow" => to_value(plugins::dearrow(&arg::<String>(a, "id")?)?),
		"plugin.protv" => {
			let name: String = arg::<Option<String>>(a, "name")?.unwrap_or_default();
			Ok(Value::String(plugins::protv_playlist(&name, &arg::<Vec<Track>>(a, "tracks")?)))
		}

		// ---- Encrypted library sync (sync.rs): app ↔ desktop ↔ website ----
		"sync.status" => with_state(|s| Ok(json!({
			"enabled": s.sync.state.code.is_some(), "lastSync": s.sync.state.last_sync,
			"version": s.sync.state.version, "items": s.sync.state.snapshot.len(),
			"lastError": s.sync.state.last_error
		}))),
		"sync.code" => with_state(|s| Ok(json!(s.sync.state.code))),
		"sync.create" | "sync.join" => {
			let state = if method == "sync.create" { handle("sync.newCode", &Value::Null)? } else { handle("sync.setCode", a)? };
			let out = handle("sync.now", &Value::Null)?;
			Ok(json!({ "code": state["code"], "result": out }))
		}
		"sync.leave" => {
			if arg::<Option<bool>>(a, "erase")?.unwrap_or(false) {
				handle("sync.erase", &Value::Null)?;
			}
			handle("sync.off", &Value::Null)?;
			Ok(Value::Null)
		}

		// ---- Separately encrypted, opt-in listening-history sync ----
		"historySync.status" => with_state(|s| Ok(json!({
			"librarySyncEnabled": s.sync.state.code.is_some(),
			"state": s.history_sync.state.view()
		}))),
		"historySync.enable" => with_state(|s| {
			let code = s.sync.state.code.clone().ok_or_else(|| CoreError::invalid("Turn on library Sync first"))?;
			s.history_sync.state.enable(&code).map_err(CoreError::from)?;
			s.history_sync.save()?;
			Ok(s.history_sync.state.view())
		}),
		"historySync.disable" => with_state(|s| {
			s.history_sync.state.disable();
			s.history_sync.save()?;
			Ok(s.history_sync.state.view())
		}),
		"historySync.reset" => {
			let _operation = HISTORY_SYNC_OPERATION.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
			with_state(|s| {
				if s.sync.state.code.as_deref() != s.history_sync.state.code.as_deref()
					|| s.sync.state.code.is_none() {
					return Err(CoreError::invalid("Turn on the matching library Sync code before starting a new history vault"));
				}
				s.history_sync.state.reset_baseline();
				s.history_sync.save()?;
				Ok(s.history_sync.state.view())
			})
		},
		"historySync.now" => {
			let _operation = HISTORY_SYNC_OPERATION.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
			let (api, mut history_state, local_entries, before_library) = with_state(|s| {
				if !s.history_sync.state.enabled {
					return Err(CoreError::invalid("Listening-history sharing is turned off on this device"));
				}
				if s.sync.state.code.as_deref() != s.history_sync.state.code.as_deref() {
					return Err(CoreError::invalid("History sharing belongs to a different library Sync code. Turn it off and enable it again after joining the current library."));
				}
				let mut entries = Vec::new();
				for item in &s.store.lib.history {
					if !crate::backup::is_video_id(&item.track.id) { continue; }
					// Keep the wire shape identical to website backups/history cards, not the
					// Rust-only Track field names (artist / artistId).
					entries.push(json!({
						"id": item.track.id,
						"title": item.track.title,
						"channel": item.track.artist,
						"channelRef": item.track.artist_id,
						"thumbnail": item.track.thumbnail,
						"duration": item.track.duration,
						"durationSeconds": item.track.duration_seconds,
						"live": item.track.live,
						"plays": item.track.plays,
						"at": item.played_at
					}));
				}
				entries.sort_by(|a, b| b["at"].as_u64().cmp(&a["at"].as_u64()));
				entries.truncate(300);
				Ok((s.api.clone(), s.history_sync.state.clone(), entries, s.store.lib.clone()))
			})?;
			let state_before = history_state.clone();
			let outcome = match crate::history_sync::sync_once(&api, &mut history_state, &local_entries, Store::now()) {
				Ok(outcome) => outcome,
				Err(message) => {
					let _ = with_state(|s| {
						if s.history_sync.state == state_before {
							// An opt-in isn't accepted until its first remote round-trip succeeds. This
							// prevents a device that never synced from recreating a vault after an erase.
							if s.history_sync.state.version == 0 && s.history_sync.state.last_sync.is_none() {
								s.history_sync.state.enabled = false;
							}
							s.history_sync.state.last_error = Some(message.clone());
							s.history_sync.save()?;
						}
						Ok(())
					});
					return Err(CoreError::from(message));
				}
			};
			with_state(|s| {
				if s.history_sync.state != state_before || s.store.lib != before_library {
					return Err(CoreError::from("Listening history or sharing settings changed during sync. Try again."));
				}
				let shared_ids: std::collections::HashSet<String> = history_state.ledger.keys()
					.filter_map(|key| key.strip_prefix("h:").map(str::to_string)).collect();
				let mut shared_entries = Vec::new();
				for value in &outcome.entries {
					let at = value.get("at").and_then(Value::as_u64).ok_or_else(|| CoreError::from("The shared history returned an invalid play timestamp"))?;
					let id = value.get("id").and_then(Value::as_str).ok_or_else(|| CoreError::from("The shared history returned an invalid video ID"))?;
					let track = crate::model::Track {
						id: id.to_string(),
						title: value.get("title").and_then(Value::as_str).unwrap_or(id).to_string(),
						artist: value.get("channel").and_then(Value::as_str)
							.or_else(|| value.get("artist").and_then(Value::as_str)).unwrap_or("").to_string(),
						artist_id: value.get("channelRef").and_then(Value::as_str)
							.or_else(|| value.get("artistId").and_then(Value::as_str)).map(str::to_string),
						thumbnail: value.get("thumbnail").and_then(Value::as_str).map(str::to_string),
						duration: value.get("duration").and_then(Value::as_str).map(str::to_string),
						duration_seconds: value.get("durationSeconds").and_then(Value::as_u64).and_then(|n| u32::try_from(n).ok()),
						live: value.get("live").and_then(Value::as_bool).unwrap_or(false),
						plays: value.get("plays").and_then(Value::as_str).map(str::to_string),
						raw_title: None,
					};
					shared_entries.push(crate::library::HistoryEntry { track, played_at: at });
				}
				let local_files: Vec<_> = s.store.lib.history.iter()
					.filter(|entry| entry.track.id.starts_with("local:")).cloned().collect();
				let unshared_local: Vec<_> = s.store.lib.history.iter()
					.filter(|entry| !entry.track.id.starts_with("local:") && !shared_ids.contains(&entry.track.id))
					.cloned().collect();
				let mut combined = Vec::new();
				let mut seen = std::collections::HashSet::new();
				for entry in local_files.into_iter().chain(shared_entries).chain(unshared_local) {
					if seen.insert(entry.track.id.clone()) { combined.push(entry); }
				}
				combined.sort_by(|a, b| b.played_at.cmp(&a.played_at));
				// Keep device files first if the native 500-entry cap is reached.
				let local_file_ids: std::collections::HashSet<String> = s.store.lib.history.iter()
					.filter(|entry| entry.track.id.starts_with("local:"))
					.map(|entry| entry.track.id.clone()).collect();
				combined.sort_by(|a, b| {
					local_file_ids.contains(&b.track.id).cmp(&local_file_ids.contains(&a.track.id))
						.then_with(|| b.played_at.cmp(&a.played_at))
				});
				combined.truncate(crate::library::MAX_HISTORY);
				let changed = combined != s.store.lib.history;
				if changed {
					s.store.lib.history = combined;
					s.store.save()?;
				}
				s.history_sync.state = history_state;
				s.history_sync.save()?;
				Ok(json!({
					"changed": changed,
					"version": outcome.version,
					"lastSync": s.history_sync.state.last_sync,
					"state": s.history_sync.state.view(),
					"library": library_view(&s.store.lib)?
				}))
			})
		}
		"historySync.erase" => {
			let _operation = HISTORY_SYNC_OPERATION.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
			let (api, mut history_state) = with_state(|s| Ok((s.api.clone(), s.history_sync.state.clone())))?;
			let state_before = history_state.clone();
			crate::history_sync::erase(&api, &mut history_state).map_err(CoreError::from)?;
			with_state(|s| {
				if s.history_sync.state != state_before {
					return Err(CoreError::from("History sharing settings changed while erasing the vault."));
				}
				s.history_sync.state = history_state;
				s.history_sync.save()?;
				Ok(s.history_sync.state.view())
			})
		}

		// ---- BTLink: encrypted local-network sync (link/) ----
		"lan.host" => Ok(crate::link::session::host(&data_dir(), &arg::<Option<String>>(a, "name")?.unwrap_or_default())?),
		"lan.join" => Ok(crate::link::session::join(&data_dir(), &arg::<String>(a, "invite")?, &arg::<Option<String>>(a, "name")?.unwrap_or_default())?),
		"lan.send" => {
			let cmd: Value = arg(a, "command")?;
			crate::link::session::send(&cmd, arg::<Option<i64>>(a, "leadMs")?.unwrap_or(120))?;
			Ok(Value::Null)
		}
		"lan.lock" => {
			crate::link::session::lock(arg(a, "locked")?);
			Ok(Value::Null)
		}
		"lan.poll" => Ok(crate::link::session::poll()),
		"lan.leave" => {
			crate::link::session::leave();
			Ok(Value::Null)
		}

		// ---- audio analysis (songs on the device only) and recommendations ----
		"analysis.file" => {
			let (id, path): (String, String) = (arg(a, "id")?, arg(a, "path")?);
			let (pcm, rate) = crate::analysis::decode_file(&path, 45.0)?;
			let f = crate::analysis::analyze(&pcm, rate);
			let out = json!({ "bpm": f.bpm, "key": f.key.map(|k| k.name()), "camelot": f.key.map(|k| { let (n, l) = k.camelot(); format!("{n}{l}") }), "keyConfidence": f.key_confidence, "energy": f.energy });
			with_state(|s| {
				let lib = &mut s.store.lib;
				if lib.features.len() >= crate::library::MAX_FEATURES && !lib.features.contains_key(&id) {
					return Ok(out.clone());
				}
				lib.features.insert(id.clone(), f);
				s.store.save()?;
				Ok(out.clone())
			})
		}
		"analysis.get" => {
			let id: String = arg(a, "id")?;
			with_state(|s| Ok(s.store.lib.features.get(&id).map(|f| json!({ "bpm": f.bpm, "key": f.key.map(|k| k.name()), "camelot": f.key.map(|k| { let (n, l) = k.camelot(); format!("{n}{l}") }), "energy": f.energy })).unwrap_or(Value::Null)))
		}
		"analysis.count" => with_state(|s| Ok(json!(s.store.lib.features.len()))),
		"recommend.genres" => {
			let t: Track = arg(a, "track")?;
			Ok(json!(crate::recommend::genres(&t.title, &t.artist, &arg::<Option<Vec<String>>>(a, "tags")?.unwrap_or_default())))
		}

		// ---- diagnostics (no queries, tokens or IDs; see diag.rs) ----
		"diagnostics.get" => {
			let records = crate::diag::recent();
			Ok(json!({ "summary": crate::diag::summarize(&records), "requests": to_value(records)?, "coreVersion": env!("CARGO_PKG_VERSION") }))
		}
		"diagnostics.clear" => {
			crate::diag::clear();
			Ok(Value::Null)
		}

		other => Err(CoreError::invalid(format!("Unknown method `{other}`"))),
	}
}

pub fn dispatch(method: &str, args: &str) -> String {
	let args: Value = if args.trim().is_empty() { Value::Null } else { serde_json::from_str(args).unwrap_or(Value::Null) };
	let reply = match handle(method, &args) {
		Ok(data) => json!({ "ok": true, "data": data }),
		Err(e) => {
			let mut r = json!({ "ok": false, "error": e.message, "code": e.code, "retryable": e.retryable });
			if let Some(s) = e.retry_after {
				r["retryAfter"] = json!(s);
			}
			if let Some(id) = e.request_id {
				r["requestId"] = json!(id);
			}
			r
		}
	};
	reply.to_string()
}

#[cfg(test)]
mod tests {
	use super::*;

	fn call(method: &str, args: Value) -> Value {
		serde_json::from_str(&dispatch(method, &args.to_string())).unwrap()
	}
	fn track(id: &str) -> Value {
		json!({ "id": id, "title": id, "artist": "A" })
	}

	// The bridge has global state, so its scenarios run in one test.
	#[test]
	fn queue_and_library_through_the_bridge() {
		let dir = std::env::temp_dir().join(format!("btm-bridge-{}", Store::now()));
		std::fs::create_dir_all(&dir).unwrap();
		let init = call("init", json!({ "dataDir": dir.to_string_lossy(), "region": "gb!" }));
		assert_eq!(init["ok"], true, "{init}");

		let q = call("queue.set", json!({ "tracks": [track("aaaaaaaaaaa"), track("bbbbbbbbbbb")], "start": 1 }));
		assert_eq!(q["data"]["current"]["id"], "bbbbbbbbbbb");
		let q = call("queue.next", json!({ "user": false }));
		assert_eq!(q["data"]["ended"], true, "end of queue reported");
		let q = call("queue.playNext", json!({ "track": track("ccccccccccc") }));
		assert_eq!(q["data"]["tracks"][2]["id"], "ccccccccccc");
		assert_eq!(call("queue.next", json!({}))["data"]["current"]["id"], "ccccccccccc");
		assert_eq!(call("queue.repeat", json!({}))["data"]["repeat"], "all");
		assert_eq!(call("queue.repeat", json!({}))["data"]["repeat"], "one");
		let q = call("queue.set", json!({ "tracks": [track("aaaaaaaaaaa"), track("bbbbbbbbbbb")] }));
		assert_eq!(q["data"]["repeat"], "one", "ordinary selections keep Repeat");
		let q = call("queue.set", json!({ "tracks": [track("aaaaaaaaaaa"), track("bbbbbbbbbbb")], "radio": true }));
		assert_eq!(q["data"]["repeat"], "off");
		assert_eq!(call("queue.next", json!({ "user": false }))["data"]["current"]["id"], "bbbbbbbbbbb");


		let fav = call("library.favorite", json!({ "track": track("aaaaaaaaaaa") }));
		assert_eq!(fav["data"]["result"], true);
		let pl = call("library.createPlaylist", json!({ "name": "Mine", "tracks": [track("aaaaaaaaaaa")] }));
		let id = pl["data"]["result"]["id"].as_str().unwrap().to_string();
		assert_eq!(call("library.addToPlaylist", json!({ "id": id, "track": track("bbbbbbbbbbb") }))["data"]["result"], true);
		call("library.played", json!({ "track": track("bbbbbbbbbbb") }));
		call("library.played", json!({ "track": track("bbbbbbbbbbb"), "hour": 21, "day": 20_000 }));
		call("library.listened", json!({ "id": "bbbbbbbbbbb", "seconds": 125 }));
		// Started while stats were switched off: in the history, not in the counts.
		let off = call("library.played", json!({ "track": track("ddddddddddd"), "count": false }));
		assert_eq!(off["data"]["library"]["history"][0]["id"], "ddddddddddd");
		call("library.played", json!({ "track": track("bbbbbbbbbbb"), "count": false }));
		let ins = call("insights", json!({ "today": 20_000 }));
		assert_eq!((ins["data"]["totalPlays"].as_u64(), ins["data"]["minutes"].as_u64(), ins["data"]["currentStreak"].as_u64()), (Some(2), Some(2), Some(1)));
		let smart = call("smart.list", json!({}));
		assert!(smart["data"].as_array().unwrap().iter().any(|s| s["id"] == "most-played"));
		let prev = call("smart.preview", json!({ "rule": { "source": "favorites" } }));
		assert_eq!(prev["data"]["count"], 1);
		assert!(call("library.get", json!({}))["data"].get("stats").is_none(), "stats stay in the core");
		assert_eq!(call("library.addSearch", json!({ "query": "lofi" }))["data"]["library"]["searches"][0]["query"], "lofi");

		// Re-init (as after an app restart): the library comes back from disk.
		call("init", json!({ "dataDir": dir.to_string_lossy() }));
		let lib = call("library.get", json!({}));
		assert_eq!(lib["data"]["favorites"][0]["id"], "aaaaaaaaaaa");
		assert_eq!(lib["data"]["playlists"][0]["tracks"].as_array().unwrap().len(), 2);
		assert_eq!(lib["data"]["history"][0]["id"], "bbbbbbbbbbb", "history entries are flattened tracks");

		// Previous queues: replacing with `remember` keeps the old one, restore swaps them back.
		call("queue.set", json!({ "tracks": [track("aaaaaaaaaaa"), track("aaaaaaaaaaa"), track("bbbbbbbbbbb")], "start": 0 }));
		assert_eq!(call("queue.dedupe", json!({}))["data"]["removed"], 1);
		call("queue.set", json!({ "tracks": [track("ccccccccccc")], "remember": true }));
		let h = call("queue.history", json!({}));
		assert_eq!(h["data"][0]["count"], 2);
		assert_eq!(h["data"][0]["current"]["id"], "aaaaaaaaaaa");
		assert!(call("library.get", json!({}))["data"].get("queues").is_none(), "saved queues stay in the core");
		let saved_at = h["data"][0]["savedAt"].clone();
		assert_eq!(call("queue.restore", json!({ "index": 0, "savedAt": 1 }))["ok"], false, "a changed entry isn't restored");
		assert_eq!(call("queue.restore", json!({ "index": 0, "savedAt": saved_at }))["data"]["current"]["id"], "aaaaaaaaaaa");
		assert_eq!(call("queue.history", json!({}))["data"][0]["current"]["id"], "ccccccccccc");
		call("queue.clear", json!({ "remember": true }));
		assert_eq!(call("queue.history", json!({}))["data"][0]["count"], 2);
		assert_eq!(call("queue.restore", json!({ "index": 9, "savedAt": 0 }))["ok"], false);
		let sorted = call("library.sort", json!({ "tracks": [track("bbbbbbbbbbb"), { "id": "aaaaaaaaaaa", "title": "a", "artist": "Z" }], "sort": "title" }));
		assert_eq!(sorted["data"][0]["id"], "aaaaaaaaaaa", "{sorted}");
		assert_eq!(call("library.sort", json!({ "tracks": [], "sort": "sideways" }))["ok"], false);
		let bad = call("queue.jump", json!({}));
		assert_eq!(bad["ok"], false);
		assert!(bad["error"].as_str().unwrap().contains("position"));
		assert_eq!((bad["code"].as_str(), bad["retryable"].as_bool()), (Some("INVALID_ARGUMENT"), Some(false)), "errors carry a stable code");
		assert_eq!(call("nope", json!({}))["ok"], false);
		assert!(call("diagnostics.get", json!({}))["data"]["summary"].is_object());
		assert_eq!(call("resolveLink", json!({ "text": "https://youtu.be/dQw4w9WgXcQ" }))["data"]["linkType"], "video");

		// Settings persist across a restart too.
		assert_eq!(call("settings.theme", json!({ "theme": "mello" }))["data"]["theme"], "mello");
		assert_eq!(call("plugins.set", json!({ "id": "lyrics", "enabled": false }))["ok"], true);
		assert_eq!(call("plugins.set", json!({ "id": "nope", "enabled": true }))["ok"], false);
		call("init", json!({ "dataDir": dir.to_string_lossy() }));
		let st = call("settings.get", json!({}));
		assert_eq!(st["data"]["theme"], "mello");
		assert_eq!(st["data"]["plugins"].as_array().unwrap().iter().find(|p| p["id"] == "lyrics").unwrap()["enabled"], false);
		assert!(call("plugin.protv", json!({ "name": "Q", "tracks": [track("aaaaaaaaaaa")] }))["data"].as_str().unwrap().contains("@https://www.youtube.com/watch?v=aaaaaaaaaaa"));

		// BetterYTS Sync: a code is checked and kept across a restart; syncing without one fails.
		assert_eq!(call("sync.now", json!({}))["ok"], false);
		assert_eq!(call("sync.setCode", json!({ "code": "BTS1-1234" }))["ok"], false);
		let code = crate::sync::code_of(&[7u8; 32]);
		let set = call("sync.setCode", json!({ "code": &code }));
		assert_eq!((set["data"]["enabled"].as_bool(), set["data"]["code"].as_str()), (Some(true), Some(code.as_str())));
		call("init", json!({ "dataDir": dir.to_string_lossy() }));
		assert_eq!(call("sync.get", json!({}))["data"]["code"], code, "the code survives a restart");
		with_state(|s| { s.sync.state.last_error = Some("Sync paused for a test".into()); s.sync.save()?; Ok(()) }).unwrap();
		assert_eq!(call("sync.status", json!({}))["data"]["lastError"], "Sync paused for a test");
		call("init", json!({ "dataDir": dir.to_string_lossy() }));
		assert_eq!(call("sync.status", json!({}))["data"]["lastError"], "Sync paused for a test", "error is visible after restart");
		assert_eq!(call("sync.off", json!({}))["data"]["removed"], true);
		assert_eq!(call("sync.get", json!({}))["data"]["enabled"], false);
		let restored = call("queue.restoreSnapshot", json!({
			"tracks": [track("bbbbbbbbbbb"), track("aaaaaaaaaaa")], "position": 1, "shuffle": true, "repeat": "all", "originalOrder": [1,0]
		}));
		assert_eq!(restored["data"]["current"]["id"], "aaaaaaaaaaa");
		assert_eq!(restored["data"]["tracks"][0]["id"], "bbbbbbbbbbb");
		assert_eq!(restored["data"]["shuffle"], true);
		assert_eq!(restored["data"]["repeat"], "all");
		let unshuffled = call("queue.shuffle", json!({}));
		assert_eq!(unshuffled["data"]["tracks"][0]["id"], "aaaaaaaaaaa");
		assert_eq!(unshuffled["data"]["current"]["id"], "aaaaaaaaaaa");

		// A delayed vault must not overwrite edits or undo turning sync off.
		for turn_off in [false, true] {
			use std::io::{Read, Write};
			let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
			let base = format!("http://{}", listener.local_addr().unwrap());
			let (arrived_tx, arrived_rx) = std::sync::mpsc::channel();
			let (release_tx, release_rx) = std::sync::mpsc::channel();
			let server = std::thread::spawn(move || {
				for idx in 0..2 {
					let (mut stream, _) = listener.accept().unwrap();
					stream.set_read_timeout(Some(std::time::Duration::from_secs(10))).unwrap();
					let mut bytes = Vec::new();
					let mut buf = [0; 4096];
					loop {
						let n = stream.read(&mut buf).unwrap();
						if n == 0 { break; }
						bytes.extend_from_slice(&buf[..n]);
						if let Some(end) = bytes.windows(4).position(|x| x == b"\r\n\r\n") {
							let head = String::from_utf8_lossy(&bytes[..end]);
							let len = head.lines().find_map(|l| l.to_lowercase().strip_prefix("content-length:").and_then(|n| n.trim().parse::<usize>().ok())).unwrap_or(0);
							if bytes.len() >= end + 4 + len { break; }
						}
					}
					if idx == 0 { arrived_tx.send(()).unwrap(); release_rx.recv_timeout(std::time::Duration::from_secs(10)).unwrap(); }
					let (status, body) = if idx == 0 { (404, r#"{"ok":false}"#) } else { (200, r#"{"ok":true,"data":{"version":1}}"#) };
					write!(stream, "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
				}
			});
			call("init", json!({"dataDir": dir.to_string_lossy(), "baseUrl": base}));
			call("sync.setCode", json!({"code": &code}));
			let syncing = std::thread::spawn(|| call("sync.now", json!({})));
			arrived_rx.recv_timeout(std::time::Duration::from_secs(10)).unwrap();
			if turn_off {
				assert_eq!(call("sync.off", json!({}))["ok"], true);
			} else {
				assert_eq!(call("library.favorite", json!({"track": track("ccccccccccc")}))["ok"], true);
			}
			release_tx.send(()).unwrap();
			let result = syncing.join().unwrap();
			server.join().unwrap();
			assert_eq!(result["ok"], false, "{result}");
			if turn_off {
				assert_eq!(call("sync.get", json!({}))["data"]["enabled"], false);
			} else {
				assert!(call("library.get", json!({}))["data"]["favorites"].as_array().unwrap().iter().any(|t| t["id"] == "ccccccccccc"));
			}
		}

		let _ = std::fs::remove_dir_all(&dir);
	}
}
