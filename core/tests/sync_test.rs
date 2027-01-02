//! Phase 2 client-side sync engine tests (docs/PHASE2.md "Sync protocol").
//! These exercise the core `DromeStore` sync surface WITHOUT a server: two
//! in-process stores exchange wire events + config blocks directly. The
//! server crate's tests cover server_seq assignment and the HTTP round-trip.

use std::sync::Arc;

use drome_core::{
    BackfilledDay, DromeStore, LocalInstant, NewChallenge, RulesetKind, SyncOutcome,
    SyncResponseChanges, WireEvent, JOB_EXTRA_ID,
};
use tempfile::TempDir;

const TZ: i32 = -18_000; // US Central daylight time
const GALLON_ML: i64 = 3_785;
const CTX: &str = "acct-1";

fn at(date: &str, hour: i64, minute: i64) -> LocalInstant {
    let d = drome_core::time::parse_date(date).expect("test date");
    let wall =
        drome_core::time::wall_secs_at_midnight(d).expect("in range") + hour * 3_600 + minute * 60;
    LocalInstant {
        epoch_secs: wall - i64::from(TZ),
        tz_offset_secs: TZ,
    }
}

fn open_store() -> (TempDir, Arc<DromeStore>) {
    let dir = tempfile::tempdir().expect("tempdir");
    let store = DromeStore::open(store_path(&dir)).expect("open store");
    (dir, store)
}

fn store_path(dir: &TempDir) -> String {
    dir.path()
        .join("drome.sqlite")
        .to_string_lossy()
        .into_owned()
}

fn challenge_cfg(start_date: &str, created_at: LocalInstant) -> NewChallenge {
    NewChallenge {
        ruleset: RulesetKind::Flexible,
        start_date: start_date.into(),
        length_days: 75,
        day_cutoff_minutes: 240,
        waking_start_minutes: 420,
        waking_end_minutes: 1320,
        initial_water_goal_ml: GALLON_ML,
        diet_description: Some("no sweets, no alcohol".into()),
        current_book: Some("Deep Work".into()),
        created_at,
    }
}

/// A device-A store with a challenge and a mixed logged day-14.
fn store_a() -> (TempDir, Arc<DromeStore>) {
    let (dir, store) = open_store();
    store
        .create_challenge(challenge_cfg("2026-06-21", at("2026-07-04", 9, 0)))
        .expect("create challenge");
    store
        .set_extra_enabled(JOB_EXTRA_ID.into(), true, at("2026-07-04", 9, 1))
        .expect("enable extra");
    (dir, store)
}

/// Log a full mixed day-14 on `store`: water + correction, two workouts,
/// all attestations, reading, a photo (with a ref), an extra, plus a revoke.
fn log_mixed_day(store: &DromeStore) {
    let d = "2026-07-04";
    store.log_water(2_000, at(d, 8, 0), None).expect("water");
    store
        .log_water_adjustment(-250, at(d, 8, 30), None)
        .expect("adjust");
    store.log_water(2_100, at(d, 9, 0), None).expect("water2");
    store
        .log_workout(45, true, Some("run".into()), None, at(d, 9, 30), None)
        .expect("outdoor");
    store
        .log_workout(30, false, None, None, at(d, 18, 0), None)
        .expect("indoor");
    store
        .log_reading("Deep Work".into(), 20, at(d, 20, 0), None)
        .expect("read");
    store.log_diet_ok(at(d, 20, 5), None).expect("diet");
    store.log_no_junk_ok(at(d, 20, 6), None).expect("no junk");
    store
        .log_photo_done(Some("/photos/day14.jpg".into()), at(d, 20, 7), None)
        .expect("photo");
    let extra = store
        .log_extra_done(JOB_EXTRA_ID.into(), at(d, 21, 0), None)
        .expect("extra");
    // A revoke of the extra, then re-log it, to prove revoked uuids sync too.
    store
        .revoke_event(extra.event_uuid, at(d, 21, 1))
        .expect("revoke");
    store
        .log_extra_done(JOB_EXTRA_ID.into(), at(d, 21, 2), None)
        .expect("extra2");
}

#[test]
fn first_sync_applies_config_and_history_together() {
    let (_da, a) = store_a();
    log_mixed_day(&a);
    let (_db, b) = open_store();
    let now = at("2026-07-04", 22, 0);
    let source = a.prepare_sync(CTX.into(), 10_000).unwrap();
    let fresh = b.prepare_sync(CTX.into(), 10_000).unwrap();
    assert_ne!(fresh.device_id, source.device_id);
    assert!(fresh.events.is_empty());
    assert_eq!(fresh.last_server_seq, 0);
    let photo = source
        .events
        .iter()
        .find(|e| e.kind == "photo_done")
        .unwrap();
    assert_eq!(photo.payload_json, r#"{"photo_ref":null}"#);
    assert!(a.export_json(now).unwrap().contains("/photos/day14.jpg"));

    let event_count = source.events.len() as u32;
    let response = SyncResponseChanges {
        acked_uuids: vec![],
        config_json: source.config_json,
        winner_challenge_id: None,
        events: source.events,
        new_last_server_seq: 11,
    };
    let result = b
        .apply_sync_response(fresh.local_context.clone(), response.clone())
        .unwrap();
    assert_eq!(result.outcome, SyncOutcome::Applied);
    assert_eq!(result.inserted, event_count);
    assert_eq!(b.active_challenge().unwrap(), a.active_challenge().unwrap());
    assert_eq!(
        b.day_state("2026-07-04".into(), now).unwrap(),
        a.day_state("2026-07-04".into(), now).unwrap()
    );

    let next = b.prepare_sync(CTX.into(), 10_000).unwrap();
    assert_eq!(next.device_id, fresh.device_id);
    assert_eq!(next.last_server_seq, 11);
    assert!(
        next.events.is_empty(),
        "remote-origin events are not pushed"
    );
    assert_eq!(
        b.apply_sync_response(
            fresh.local_context.clone(),
            SyncResponseChanges {
                new_last_server_seq: 12,
                ..response.clone()
            },
        )
        .unwrap()
        .inserted,
        0,
        "replayed events are deduplicated by UUID"
    );
    assert_eq!(
        b.prepare_sync(CTX.into(), 10_000).unwrap().last_server_seq,
        12,
        "the cursor advances even when the pull only contains duplicates"
    );
    let mut partial_replay = response;
    partial_replay.events.truncate(1);
    assert_eq!(
        b.apply_sync_response(fresh.local_context, partial_replay)
            .unwrap()
            .inserted,
        0
    );
}

#[test]
fn sync_applies_config_only_and_scopes_watermarks_to_the_prepared_context() {
    let (_da, a) = store_a();
    log_mixed_day(&a);
    let initial = a.prepare_sync(CTX.into(), 10_000).unwrap();
    let (_db, b) = open_store();
    apply_config(&b, initial.config_json);
    b.set_current_book("A different book".into(), at("2026-07-04", 12, 0))
        .unwrap();

    let context = "account:42";
    let prepared = a.prepare_sync(context.into(), 2).unwrap();
    assert_eq!(prepared.local_context.context, context);
    assert_eq!(prepared.events, initial.events[..2]);
    let config = b.prepare_sync(context.into(), 0).unwrap();
    assert_eq!(a.prepare_sync(context.into(), 2).unwrap(), prepared);
    let result = a
        .apply_sync_response(
            prepared.local_context,
            SyncResponseChanges {
                acked_uuids: prepared.events.iter().map(|e| e.uuid.clone()).collect(),
                config_json: config.config_json,
                winner_challenge_id: None,
                events: vec![],
                new_last_server_seq: 2,
            },
        )
        .unwrap();
    assert_eq!(result.outcome, SyncOutcome::Applied);
    assert_eq!(result.inserted, 0);
    assert_eq!(book(&a), "A different book");
    let next = a.prepare_sync(context.into(), 10_000).unwrap();
    assert_eq!(next.events, initial.events[2..]);
    assert_eq!(next.last_server_seq, 2);
    let other = a.prepare_sync(CTX.into(), 10_000).unwrap();
    assert_eq!(other.events, initial.events);
    assert_eq!(other.last_server_seq, 0);

    let result = a
        .apply_sync_response(
            next.local_context,
            SyncResponseChanges {
                acked_uuids: next.events.iter().map(|e| e.uuid.clone()).collect(),
                ..config_response(next.config_json)
            },
        )
        .unwrap();
    assert_eq!(result.outcome, SyncOutcome::Applied);
    assert!(a
        .prepare_sync(context.into(), 10_000)
        .unwrap()
        .events
        .is_empty());
}

#[test]
fn an_older_sync_response_cannot_rewind_the_pull_cursor() {
    let (_dir, store) = open_store();
    let prepared = store.prepare_sync(CTX.into(), 10_000).unwrap();
    let newer = SyncResponseChanges {
        acked_uuids: vec![],
        config_json: prepared.config_json,
        winner_challenge_id: None,
        events: vec![],
        new_last_server_seq: 9,
    };
    let older = SyncResponseChanges {
        new_last_server_seq: 3,
        ..newer.clone()
    };

    store
        .apply_sync_response(prepared.local_context.clone(), newer)
        .unwrap();
    store
        .apply_sync_response(prepared.local_context, older)
        .unwrap();
    assert_eq!(
        store
            .prepare_sync(CTX.into(), 10_000)
            .unwrap()
            .last_server_seq,
        9
    );
}

#[test]
fn sync_response_rolls_back_and_can_be_retried_after_a_write_failure() {
    let day = "2026-07-04";
    let now = at(day, 22, 0);
    let (dir, a) = store_a();
    let local_event = a.log_water(300, at(day, 8, 0), None).unwrap();
    let before = a.prepare_sync(CTX.into(), 10_000).unwrap();

    let (_db, b) = open_store();
    apply_config(&b, before.config_json.clone());
    b.set_current_book("A different book".into(), at(day, 12, 0))
        .unwrap();
    b.log_water(500, at(day, 9, 0), None).unwrap();
    let remote = b.prepare_sync(CTX.into(), 10_000).unwrap();
    let response = SyncResponseChanges {
        acked_uuids: vec![local_event.event_uuid],
        config_json: remote.config_json,
        winner_challenge_id: None,
        events: remote.events,
        new_last_server_seq: 12,
    };

    // Fail the final write after the ack, config merge and pulled insert.
    let db = rusqlite::Connection::open(store_path(&dir)).unwrap();
    db.execute_batch(
        "CREATE TRIGGER fail_sync_cursor BEFORE UPDATE OF last_server_seq ON sync_state
         BEGIN SELECT RAISE(ABORT, 'test sync write failure'); END;",
    )
    .unwrap();
    let error = a
        .apply_sync_response(before.local_context.clone(), response.clone())
        .unwrap_err();
    assert!(error.to_string().contains("test sync write failure"));
    assert_eq!(a.prepare_sync(CTX.into(), 10_000).unwrap(), before);
    assert_eq!(a.day_state(day.into(), now).unwrap().water_ml, 300);

    db.execute_batch("DROP TRIGGER fail_sync_cursor").unwrap();
    let result = a
        .apply_sync_response(before.local_context, response)
        .unwrap();
    assert_eq!(result.outcome, SyncOutcome::Applied);
    assert_eq!(result.inserted, 1);
    assert_eq!(book(&a), "A different book");
    assert_eq!(a.day_state(day.into(), now).unwrap().water_ml, 800);
    let after = a.prepare_sync(CTX.into(), 10_000).unwrap();
    assert!(after.events.is_empty());
    assert_eq!(after.last_server_seq, 12);
}

#[test]
fn second_connection_reset_invalidates_ordinary_and_conflict_responses() {
    let day = "2026-07-04";
    let now = at(day, 22, 0);
    let (dir, store) = store_a();
    store.log_water(2_000, at(day, 8, 0), None).unwrap();
    let before = store.prepare_sync(CTX.into(), 10_000).unwrap();
    let winner_id = store.active_challenge().unwrap().unwrap().id;
    let history = SyncResponseChanges {
        acked_uuids: vec![],
        config_json: before.config_json.clone(),
        winner_challenge_id: None,
        events: before.events.clone(),
        new_last_server_seq: 1,
    };
    let conflict = SyncResponseChanges {
        winner_challenge_id: Some(winner_id),
        ..history.clone()
    };
    let other_connection = DromeStore::open(store_path(&dir)).unwrap();
    other_connection.reset_all_data().unwrap();

    let fresh = store.prepare_sync(CTX.into(), 10_000).unwrap();
    assert_ne!(fresh.device_id, before.device_id);
    assert!(fresh.local_context.reset_epoch > before.local_context.reset_epoch);
    assert_eq!(fresh.last_server_seq, 0);
    for response in [history.clone(), conflict] {
        let result = store
            .apply_sync_response(before.local_context.clone(), response)
            .unwrap();
        assert_eq!(result.outcome, SyncOutcome::StaleReset);
        assert_eq!(result.inserted, 0);
        assert!(store.active_challenge().unwrap().is_none());
        assert_eq!(store.prepare_sync(CTX.into(), 10_000).unwrap(), fresh);
    }

    let result = store
        .apply_sync_response(fresh.local_context, history)
        .unwrap();
    assert_eq!(result.outcome, SyncOutcome::Applied);
    assert_eq!(result.inserted, 1);
    assert_eq!(store.day_state(day.into(), now).unwrap().water_ml, 2_000);
    assert_eq!(
        store
            .prepare_sync(CTX.into(), 10_000)
            .unwrap()
            .last_server_seq,
        1
    );
}

#[test]
fn a_losing_challenges_preset_stamp_cannot_mask_a_winner_slot() {
    let day = "2026-07-04";
    let (_winner_dir, winner) = store_a();
    let (loser_dir, loser) = store_a();
    let winner_id = winner.active_challenge().unwrap().unwrap().id;
    let preset = drome_core::ContainerPreset {
        id: "winner-bottle".into(),
        name: "Winner bottle".into(),
        ml: 400,
        sort_order: 0,
    };
    winner
        .update_presets(vec![preset.clone()], at(day, 8, 59))
        .unwrap();
    loser.update_presets(vec![], at(day, 12, 0)).unwrap();

    let complete = winner.prepare_sync(CTX.into(), 0).unwrap().config_json;
    let mut partial: drome_core::ConfigBlock = serde_json::from_str(&complete).unwrap();
    partial.presets = None;

    let first = loser.prepare_sync(CTX.into(), 0).unwrap();
    let second = loser.prepare_sync(CTX.into(), 0).unwrap();
    let partial_response = SyncResponseChanges {
        acked_uuids: vec![],
        config_json: serde_json::to_string(&partial).unwrap(),
        winner_challenge_id: Some(winner_id),
        events: vec![],
        new_last_server_seq: 0,
    };
    loser
        .apply_sync_response(first.local_context, partial_response.clone())
        .unwrap();
    let loser = DromeStore::open(store_path(&loser_dir)).unwrap();
    let next = loser.prepare_sync(CTX.into(), 0).unwrap();
    let next_config: drome_core::ConfigBlock = serde_json::from_str(&next.config_json).unwrap();
    assert!(next_config.presets.is_none());
    loser
        .apply_sync_response(
            second.local_context,
            SyncResponseChanges {
                config_json: complete,
                ..partial_response
            },
        )
        .unwrap();

    assert_eq!(loser.container_presets().unwrap(), vec![preset]);
}

#[test]
fn first_sync_accepts_winner_slots_stamped_when_the_challenge_was_created() {
    let created_at = at("2026-07-04", 9, 0);
    let (_source_dir, source) = open_store();
    source
        .create_challenge(challenge_cfg("2026-06-21", created_at))
        .unwrap();
    let preset = drome_core::ContainerPreset {
        id: "winner-bottle".into(),
        name: "Winner bottle".into(),
        ml: 400,
        sort_order: 0,
    };
    source
        .update_presets(vec![preset.clone()], created_at)
        .unwrap();
    let mut config: drome_core::ConfigBlock =
        serde_json::from_str(&source.prepare_sync(CTX.into(), 0).unwrap().config_json).unwrap();
    config.presets.as_mut().unwrap().device_id = "0".into();
    let (_fresh_dir, fresh) = open_store();
    let prepared = fresh.prepare_sync(CTX.into(), 0).unwrap();
    assert!(prepared.device_id.as_str() > "0");
    fresh
        .apply_sync_response(
            prepared.local_context,
            config_response(serde_json::to_string(&config).unwrap()),
        )
        .unwrap();
    assert_eq!(fresh.container_presets().unwrap(), vec![preset]);
}

#[test]
fn incomplete_conflict_does_not_commit_response() {
    let (_loser_dir, loser) = store_a();
    let local_event = loser.log_water(300, at("2026-07-04", 10, 0), None).unwrap();
    let before = loser.prepare_sync(CTX.into(), 10).unwrap();

    let (_winner_dir, winner) = store_a();
    let winner_id = winner.active_challenge().unwrap().unwrap().id;
    winner
        .log_water(500, at("2026-07-04", 11, 0), None)
        .unwrap();
    let remote = winner.prepare_sync(CTX.into(), 10).unwrap();

    let result = loser.apply_sync_response(
        before.local_context.clone(),
        SyncResponseChanges {
            acked_uuids: vec![local_event.event_uuid],
            config_json: "{}".into(),
            winner_challenge_id: Some(winner_id),
            events: remote.events,
            new_last_server_seq: 2,
        },
    );

    assert!(result.is_err());
    assert_eq!(loser.prepare_sync(CTX.into(), 10).unwrap(), before);
}

fn config_response(config_json: String) -> SyncResponseChanges {
    SyncResponseChanges {
        acked_uuids: vec![],
        config_json,
        winner_challenge_id: None,
        events: vec![],
        new_last_server_seq: 0,
    }
}

fn apply_config(store: &DromeStore, config_json: String) {
    let prepared = store.prepare_sync(CTX.into(), 0).expect("prepare");
    let applied = store
        .apply_sync_response(prepared.local_context, config_response(config_json))
        .expect("apply config");
    assert_eq!(applied.outcome, SyncOutcome::Applied);
    assert_eq!(applied.inserted, 0);
}

/// Server-less one-way sync: send A's config and events to B, then ack A.
fn push(from: &DromeStore, to: &DromeStore) {
    let source = from.prepare_sync(CTX.into(), 10_000).expect("source");
    let peer = to.prepare_sync(CTX.into(), 0).expect("peer");
    let acked_uuids = source.events.iter().map(|e| e.uuid.clone()).collect();
    let pulled = to
        .apply_sync_response(
            peer.local_context,
            SyncResponseChanges {
                events: source.events,
                ..config_response(source.config_json.clone())
            },
        )
        .expect("pull");
    assert_eq!(pulled.outcome, SyncOutcome::Applied);
    let acked = from
        .apply_sync_response(
            source.local_context,
            SyncResponseChanges {
                acked_uuids,
                ..config_response(source.config_json)
            },
        )
        .expect("ack");
    assert_eq!(acked.outcome, SyncOutcome::Applied);
}

#[test]
fn remote_origin_events_are_never_re_pushed() {
    let (_da, a) = store_a();
    log_mixed_day(&a);
    let (_db, b) = open_store();

    // B pulls everything from A.
    push(&a, &b);
    // B has applied all of A's events but must not echo them back: they are
    // remote-origin. B's own pending set is empty.
    assert!(b
        .prepare_sync(CTX.into(), 10_000)
        .unwrap()
        .events
        .is_empty());

    // B logs something new of its own; only THAT is pending on B.
    b.log_water(500, at("2026-07-05", 8, 0), None)
        .expect("b water");
    let b_pending = b.prepare_sync(CTX.into(), 10_000).unwrap().events;
    assert_eq!(b_pending.len(), 1);
    assert_eq!(b_pending[0].kind, "water_add");
}

#[test]
fn photo_ref_is_stripped_on_the_wire_but_intact_locally() {
    let (_da, a) = store_a();
    a.log_photo_done(
        Some("/photos/secret.jpg".into()),
        at("2026-07-04", 20, 0),
        None,
    )
    .expect("photo");

    let pending = a.prepare_sync(CTX.into(), 10_000).unwrap().events;
    let photo = pending
        .iter()
        .find(|e| e.kind == "photo_done")
        .expect("photo event on wire");
    // Stripped at the boundary: the ref never crosses the wire.
    assert_eq!(photo.payload_json, r#"{"photo_ref":null}"#);
    assert!(!photo.payload_json.contains("secret"));

    // The local row still holds the ref (export carries it).
    let export = a.export_json(at("2026-07-04", 22, 0)).expect("export");
    assert!(export.contains("/photos/secret.jpg"));

    // A peer that applies the stripped event still marks the photo task done.
    let (_db, b) = open_store();
    push(&a, &b);
    let day = b
        .day_state("2026-07-04".into(), at("2026-07-04", 22, 0))
        .expect("day");
    assert!(day.photo_done);
}

#[test]
fn two_store_merge_yields_identical_day_state_and_summary() {
    let now = at("2026-07-04", 22, 0);
    let (_da, a) = store_a();
    // Backfill days 1..=13 on A so the summary is substantial, then a mixed
    // live day 14.
    let days: Vec<BackfilledDay> = (1..=13)
        .map(|i| BackfilledDay {
            date: if i <= 10 {
                format!("2026-06-{}", 20 + i)
            } else {
                format!("2026-07-{:02}", i - 10)
            },
            water: true,
            outdoor_workout: true,
            second_workout: true,
            reading: i != 13,
            diet: true,
            no_junk: true,
            photo: true,
            extra_ids: if i == 3 {
                vec![JOB_EXTRA_ID.into()]
            } else {
                vec![]
            },
        })
        .collect();
    a.backfill_days(days, at("2026-07-04", 9, 5))
        .expect("backfill");
    log_mixed_day(&a);

    // B starts from empty and pulls A's config + events.
    let (_db, b) = open_store();
    push(&a, &b);

    // Every projection must match, exactly, on both stores.
    for date in ["2026-06-21", "2026-06-24", "2026-07-03", "2026-07-04"] {
        assert_eq!(
            a.day_state(date.into(), now).expect("a day"),
            b.day_state(date.into(), now).expect("b day"),
            "day_state diverged on {date}"
        );
    }
    assert_eq!(
        a.summary(now).expect("a summary"),
        b.summary(now).expect("b summary")
    );
    assert_eq!(
        a.export_csv(now).expect("a csv"),
        b.export_csv(now).expect("b csv")
    );

    // Now B logs more, A pulls, and A matches B.
    b.log_reading("Deep Work".into(), 15, at("2026-07-05", 7, 0), None)
        .expect("b read");
    b.log_water(3_800, at("2026-07-05", 8, 0), None)
        .expect("b water");
    b.log_workout(60, true, None, None, at("2026-07-05", 9, 0), None)
        .expect("b outdoor");
    b.log_workout(20, false, None, None, at("2026-07-05", 18, 0), None)
        .expect("b indoor");
    b.log_diet_ok(at("2026-07-05", 20, 0), None)
        .expect("b diet");
    b.log_no_junk_ok(at("2026-07-05", 20, 1), None)
        .expect("b nj");
    b.log_photo_done(None, at("2026-07-05", 20, 2), None)
        .expect("b photo");
    push(&b, &a);

    let later = at("2026-07-05", 22, 0);
    assert_eq!(
        a.day_state("2026-07-05".into(), later).expect("a d15"),
        b.day_state("2026-07-05".into(), later).expect("b d15")
    );
    assert_eq!(
        a.summary(later).expect("a summary2"),
        b.summary(later).expect("b summary2")
    );
    assert_eq!(
        a.export_csv(later).expect("a csv2"),
        b.export_csv(later).expect("b csv2")
    );
}

#[test]
fn config_lww_resolves_both_directions() {
    // Bring both stores to a shared challenge.
    let (_da, a) = store_a();
    let (_db, b) = open_store();
    apply_config(&b, a.prepare_sync(CTX.into(), 0).unwrap().config_json);

    // A edits the book earlier; B edits it later. B must win everywhere.
    a.set_current_book("Book A".into(), at("2026-07-04", 10, 0))
        .expect("a book");
    b.set_current_book("Book B".into(), at("2026-07-04", 11, 0))
        .expect("b book");

    // B applies A's (older) config: keeps "Book B".
    apply_config(&b, a.prepare_sync(CTX.into(), 0).unwrap().config_json);
    assert_eq!(book(&b), "Book B");
    // A applies B's (newer) config: adopts "Book B".
    apply_config(&a, b.prepare_sync(CTX.into(), 0).unwrap().config_json);
    assert_eq!(book(&a), "Book B");

    // Presets is an independent slot: A sets presets after the book race; a
    // later A-presets edit still wins its own slot regardless of the book.
    a.update_presets(
        vec![drome_core::ContainerPreset {
            id: "bottle".into(),
            name: "24oz".into(),
            ml: 710,
            sort_order: 0,
        }],
        at("2026-07-04", 12, 0),
    )
    .expect("a presets");
    apply_config(&b, a.prepare_sync(CTX.into(), 0).unwrap().config_json);
    let b_presets = b.container_presets().expect("b presets");
    assert_eq!(b_presets.len(), 1);
    assert_eq!(b_presets[0].id, "bottle");
    // The book slot did NOT regress on B (still "Book B"): presets is separate.
    assert_eq!(book(&b), "Book B");
}

/// The full Finding-1 contract from the loser's side: after adopting the
/// server-declared winner, the loser's active-challenge projections CONVERGE
/// with the winner's (its own events never pollute the winner's day), and its
/// original challenge is ARCHIVED — kept, inactive, still owning its own events
/// — not deleted (history stays coherent; no orphaned rows).
#[test]
fn loser_adopts_winner_converges_and_archives_its_original() {
    let now = at("2026-07-04", 22, 0);

    // Winner: challenge W (older stamp), a real logged day, exported to sync.
    let (_dw, w) = open_store();
    w.create_challenge(challenge_cfg("2026-06-21", at("2026-07-04", 10, 0)))
        .expect("winner");
    let winner_id = w.active_challenge().unwrap().unwrap().id;
    w.log_water(2_000, at("2026-07-04", 8, 0), None)
        .expect("w water");
    w.log_reading("Deep Work".into(), 20, at("2026-07-04", 20, 0), None)
        .expect("w read");
    let winner = w.prepare_sync(CTX.into(), 10_000).expect("prepare winner");

    // Loser: a DIFFERENT challenge L created LATER (newer stamp) with its OWN
    // event. Keep the db path so we can prove the archived row survives.
    let (dir, l) = open_store();
    l.create_challenge(challenge_cfg("2026-06-01", at("2026-07-04", 12, 0)))
        .expect("loser");
    let loser_id = l.active_challenge().unwrap().unwrap().id;
    let loser_event = l
        .log_water(999, at("2026-07-04", 9, 0), None)
        .expect("l water");
    assert_ne!(winner_id, loser_id);

    // The older config alone cannot dislodge the newer local challenge.
    apply_config(&l, winner.config_json.clone());
    assert_eq!(l.active_challenge().unwrap().unwrap().id, loser_id);

    // The response acknowledges the loser's push and delivers the older
    // winner's config and history together.
    let prepared = l.prepare_sync(CTX.into(), 10_000).expect("prepare loser");
    let response = SyncResponseChanges {
        acked_uuids: vec![loser_event.event_uuid.clone()],
        config_json: winner.config_json,
        winner_challenge_id: Some(winner_id.clone()),
        events: winner.events,
        new_last_server_seq: 3,
    };
    let result = l
        .apply_sync_response(prepared.local_context.clone(), response.clone())
        .expect("apply conflict response");
    assert_eq!(result.outcome, SyncOutcome::Applied);
    assert_eq!(result.inserted, 2);
    let next = l.prepare_sync(CTX.into(), 10_000).unwrap();
    assert_eq!(next.last_server_seq, 3);
    assert!(next.events.is_empty());

    // Converged: same active challenge, and every projection matches the winner
    // — the loser's own 999 ml is NOT mixed into the winner's day (projections
    // read only the active challenge's events).
    let active = l.active_challenge().unwrap().unwrap();
    assert_eq!(active.id, winner_id);
    assert!(active.active);
    assert_eq!(
        l.day_state("2026-07-04".into(), now).unwrap(),
        w.day_state("2026-07-04".into(), now).unwrap(),
        "loser day_state must converge to the winner's"
    );
    assert_eq!(
        l.summary(now).unwrap(),
        w.summary(now).unwrap(),
        "loser summary must converge to the winner's"
    );
    assert_eq!(
        l.day_state("2026-07-04".into(), now).unwrap().water_ml,
        2_000,
        "winner's water, never the loser's 999"
    );

    // Archived, NOT deleted: the loser's original challenge row still exists
    // (active = 0) and its own event stays owned by it (not orphaned/leaked).
    let raw = rusqlite::Connection::open(store_path(&dir)).expect("reopen loser db");
    let still_active: i64 = raw
        .query_row(
            "SELECT active FROM challenge WHERE id = ?1",
            rusqlite::params![loser_id],
            |r| r.get(0),
        )
        .expect("loser challenge row must survive (archived, not deleted)");
    assert_eq!(still_active, 0, "loser challenge archived (active = 0)");
    let owned: i64 = raw
        .query_row(
            "SELECT COUNT(*) FROM events WHERE challenge_id = ?1 AND uuid = ?2",
            rusqlite::params![loser_id, loser_event.event_uuid],
            |r| r.get(0),
        )
        .expect("loser event query");
    assert_eq!(
        owned, 1,
        "loser event stays owned by its archived challenge"
    );
    l.set_current_book("Newer book".into(), at("2026-07-04", 13, 0))
        .unwrap();
    let replayed = l
        .apply_sync_response(prepared.local_context, response)
        .unwrap();
    assert_eq!(replayed.outcome, SyncOutcome::Applied);
    assert_eq!(replayed.inserted, 0);
    assert_eq!(book(&l), "Newer book");
}

/// Sync once before a reset, retaining what the server can send back under
/// the store's new device ID.
fn synced_store() -> (TempDir, Arc<DromeStore>, SyncResponseChanges) {
    let (dir, store) = store_a();
    let day = "2026-07-04";
    store.log_water(2_000, at(day, 8, 0), None).expect("water");
    store
        .log_reading("Deep Work".into(), 20, at(day, 20, 0), None)
        .expect("read");

    let prepared = store.prepare_sync(CTX.into(), 10_000).unwrap();
    let history = SyncResponseChanges {
        new_last_server_seq: prepared.events.len() as i64,
        events: prepared.events,
        ..config_response(prepared.config_json)
    };
    let uploaded = SyncResponseChanges {
        acked_uuids: history
            .events
            .iter()
            .map(|event| event.uuid.clone())
            .collect(),
        events: vec![],
        ..history.clone()
    };
    let result = store
        .apply_sync_response(prepared.local_context, uploaded)
        .unwrap();
    assert_eq!(result.outcome, SyncOutcome::Applied);
    (dir, store, history)
}

#[test]
fn reset_epoch_invalidates_stale_round_trip_then_clean_sync_recovers() {
    let now = at("2026-07-04", 22, 0);
    let day = "2026-07-04";
    let (_dir, store, history) = synced_store();
    let before = store.prepare_sync(CTX.into(), 10_000).unwrap();
    assert_eq!(before.last_server_seq, 2);
    assert!(before.events.is_empty());
    let pre_day = store.day_state(day.into(), now).unwrap();
    let pre_summary = store.summary(now).unwrap();

    // The server omitted this device's own events. Its in-flight response
    // still carries the old cursor and config when Start over runs.
    let old_response = SyncResponseChanges {
        events: vec![],
        ..history.clone()
    };
    store.reset_all_data().unwrap();
    let stale = store
        .apply_sync_response(before.local_context, old_response)
        .unwrap();
    assert_eq!(stale.outcome, SyncOutcome::StaleReset);
    assert_eq!(stale.inserted, 0);
    assert!(store.active_challenge().unwrap().is_none());

    let fresh = store.prepare_sync(CTX.into(), 10_000).unwrap();
    assert_eq!(fresh.last_server_seq, 0);
    assert_ne!(fresh.device_id, before.device_id);
    let recovered = store
        .apply_sync_response(fresh.local_context, history)
        .unwrap();
    assert_eq!(recovered.outcome, SyncOutcome::Applied);
    assert_eq!(recovered.inserted, 2);
    assert_eq!(store.day_state(day.into(), now).unwrap(), pre_day);
    assert_eq!(store.summary(now).unwrap(), pre_summary);
}

#[test]
fn two_resets_in_a_row_still_recover() {
    let (_dir, store, history) = synced_store();
    let before = store.prepare_sync(CTX.into(), 0).unwrap();
    store.reset_all_data().unwrap();
    let between = store.prepare_sync(CTX.into(), 0).unwrap();
    store.reset_all_data().unwrap();
    let fresh = store.prepare_sync(CTX.into(), 0).unwrap();
    assert!(before.local_context.reset_epoch < between.local_context.reset_epoch);
    assert!(between.local_context.reset_epoch < fresh.local_context.reset_epoch);

    for old in [before, between] {
        let result = store
            .apply_sync_response(old.local_context, history.clone())
            .unwrap();
        assert_eq!(result.outcome, SyncOutcome::StaleReset);
        assert_eq!(result.inserted, 0);
    }
    assert_eq!(store.prepare_sync(CTX.into(), 0).unwrap(), fresh);
    assert_eq!(fresh.last_server_seq, 0);
    let recovered = store
        .apply_sync_response(fresh.local_context, history)
        .unwrap();
    assert_eq!(recovered.outcome, SyncOutcome::Applied);
    assert_eq!(recovered.inserted, 2);
}

fn book(store: &DromeStore) -> String {
    store
        .active_challenge()
        .expect("query")
        .expect("challenge")
        .current_book
        .unwrap_or_default()
}

#[test]
fn delayed_conflict_response_preserves_newer_winner_config() {
    let day = "2026-07-04";
    let (_winner_dir, winner) = store_a();
    let (_loser_dir, loser) = store_a();
    let winner_id = winner.active_challenge().unwrap().unwrap().id;
    winner.log_water(300, at(day, 10, 0), None).unwrap();
    let first_request = loser.prepare_sync(CTX.into(), 10).unwrap();
    let old_winner = winner.prepare_sync(CTX.into(), 10).unwrap();
    let old_response = SyncResponseChanges {
        acked_uuids: vec![],
        config_json: old_winner.config_json,
        winner_challenge_id: Some(winner_id.clone()),
        events: old_winner.events,
        new_last_server_seq: 1,
    };

    let second_request = loser.prepare_sync(CTX.into(), 10).unwrap();
    winner
        .set_current_book("The newer book".into(), at(day, 11, 0))
        .unwrap();
    winner.log_water(500, at(day, 11, 1), None).unwrap();
    let new_winner = winner.prepare_sync(CTX.into(), 10).unwrap();
    let new_response = SyncResponseChanges {
        acked_uuids: vec![],
        config_json: new_winner.config_json,
        winner_challenge_id: Some(winner_id),
        events: new_winner.events,
        new_last_server_seq: 2,
    };

    loser
        .apply_sync_response(second_request.local_context, new_response)
        .unwrap();
    assert_eq!(book(&loser), "The newer book");
    loser
        .apply_sync_response(first_request.local_context, old_response)
        .unwrap();
    assert_eq!(book(&loser), "The newer book");
}

/// Starting the next challenge while a sync of the last one is on its way:
/// the answer, stamped by an edit made earlier, must not bring the old one back.
#[test]
fn a_new_challenge_outlives_an_answer_already_on_its_way() {
    let (_dir, store) = store_a();
    store
        .set_current_book("Dune".into(), at("2026-09-04", 8, 0))
        .expect("edit the old challenge");
    let on_its_way = store.prepare_sync(CTX.into(), 500).expect("prepare");

    let next = store
        .create_challenge(challenge_cfg("2026-09-05", at("2026-09-05", 8, 0)))
        .expect("the next challenge");
    let stamped = store.prepare_sync(CTX.into(), 500).expect("prepare");
    let config: serde_json::Value = serde_json::from_str(&stamped.config_json).unwrap();
    assert_eq!(config["challenge"]["challenge"]["id"], next.id.as_str());
    assert_eq!(
        config["challenge"]["updated_at_epoch"],
        at("2026-09-05", 8, 0).epoch_secs
    );

    apply_config(&store, on_its_way.config_json);
    let active = store.active_challenge().expect("read").expect("active");
    assert_eq!(active.id, next.id);
}

/// Every read parses these, so one bad event would lock a person out of all
/// their days. The whole answer is refused and the store stays readable.
#[test]
fn a_malformed_synced_event_is_refused_and_the_store_stays_readable() {
    let (_dir, store) = store_a();
    let challenge_id = store.active_challenge().unwrap().unwrap().id;
    let now = at("2026-07-04", 12, 0);
    for (kind, payload) in [
        ("day_closed", "{}"),
        ("day_closed", r#"{"date":"nope"}"#),
        ("day_closed", "null"),
        ("day_backfilled", r#"{"date":"2026-07-01"}"#),
        ("extra_done", "{}"),
        ("revoked", r#"{"event_uuid":7}"#),
        ("workout", r#"{"duration_min":45}"#),
    ] {
        let prepared = store.prepare_sync(CTX.into(), 500).expect("prepare");
        let mut response = config_response(prepared.config_json);
        response.events = vec![WireEvent {
            uuid: "bad-1".into(),
            challenge_id: challenge_id.clone(),
            logged_at_epoch: now.epoch_secs,
            tz_offset_secs: TZ,
            effective_date: None,
            kind: kind.into(),
            payload_json: payload.into(),
            schema_version: 1,
        }];
        let refused = store.apply_sync_response(prepared.local_context, response);
        assert!(refused.is_err(), "{kind} {payload}");
        store.day_board_snapshot(now, true).expect("board");
        store.export_json(now).expect("export");
    }
}

/// The first instants chrono cannot give a day to, either way. Stored, one of
/// them made every later read fail, whatever date it was logged for.
#[test]
fn an_instant_no_clock_shows_is_refused_everywhere() {
    let (_dir, store) = store_a();
    let challenge = store.active_challenge().unwrap().unwrap();
    let real = at("2026-07-04", 12, 0);
    for epoch_secs in [8_210_266_876_800, -8_334_601_228_801, i64::MAX, i64::MIN] {
        let never = LocalInstant {
            epoch_secs,
            tz_offset_secs: 0,
        };
        assert!(store.set_water_goal(4_000, never).is_err());
        assert!(store.set_day_cutoff(200, never).is_err());
        assert!(store.revoke_event("x".into(), never).is_err());

        let prepared = store.prepare_sync(CTX.into(), 500).expect("prepare");
        let mut event = config_response(prepared.config_json.clone());
        event.events = vec![WireEvent {
            uuid: "far".into(),
            challenge_id: challenge.id.clone(),
            logged_at_epoch: epoch_secs,
            tz_offset_secs: 0,
            effective_date: Some("2026-07-04".into()),
            kind: "diet_ok".into(),
            payload_json: "{}".into(),
            schema_version: 2,
        }];
        assert!(store
            .apply_sync_response(prepared.local_context.clone(), event)
            .is_err());

        let mut config: serde_json::Value = serde_json::from_str(&prepared.config_json).unwrap();
        config["challenge"]["updated_at_epoch"] = (real.epoch_secs + 9).into();
        config["challenge"]["challenge"]["created_at"]["epoch_secs"] = epoch_secs.into();
        assert!(store
            .apply_sync_response(prepared.local_context, config_response(config.to_string()))
            .is_err());

        let (_other_dir, other) = open_store();
        assert!(other
            .create_challenge(challenge_cfg("2026-07-04", never))
            .is_err());
        let mut backup: serde_json::Value =
            serde_json::from_str(&store.export_json(real).unwrap()).unwrap();
        backup["challenge"]["created_at"]["epoch_secs"] = epoch_secs.into();
        assert!(other.import_json(backup.to_string()).is_err());

        store.export_json(real).expect("still readable");
    }
}
