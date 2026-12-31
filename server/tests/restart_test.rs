//! Starting a second challenge on an account that already has one (docs/WEB.md
//! "Server additions", `replace_challenge_id`), driven by real client stores.
//! In every case the account's devices must end on the same challenge with the
//! same days, and no log may go missing.

mod common;

use axum::http::StatusCode;
use common::{
    at, challenge_cfg, json_request, new_client, sync, sync_replacing, sync_request_body,
    test_server_with_clock, valid_token, Client, TestServer, CTX,
};
use drome_core::{DromeStore, LocalInstant};
use serde_json::{json, Value};

const NOW_DATE: &str = "2026-07-04";

async fn server_at(now: LocalInstant) -> (TestServer, String) {
    let srv = test_server_with_clock(true, now.epoch_secs);
    let token = sign_in(&srv).await;
    (srv, token)
}

async fn sign_in(srv: &TestServer) -> String {
    let (status, body) = json_request(
        &srv.app,
        "POST",
        "/v1/auth/apple",
        None,
        json!({ "identity_token": valid_token("sub-restart") }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "auth failed: {body}");
    body["access_token"].as_str().expect("token").to_owned()
}

fn start(store: &DromeStore, start_date: &str, now: LocalInstant) -> String {
    store
        .create_challenge(challenge_cfg(start_date, now))
        .expect("create challenge")
        .id
}

fn active_id(client: &Client) -> String {
    client
        .store
        .active_challenge()
        .expect("read")
        .expect("active challenge")
        .id
}

fn water(client: &Client, now: LocalInstant) -> i64 {
    client
        .store
        .day_state(NOW_DATE.into(), now)
        .expect("day")
        .water_ml
}

/// Total events the server holds for a challenge.
fn stored_events(srv: &TestServer, challenge_id: &str) -> i64 {
    let conn = srv.state.db.lock().unwrap();
    conn.query_row(
        "SELECT COUNT(*) FROM event WHERE challenge_id = ?1",
        [challenge_id],
        |r| r.get(0),
    )
    .unwrap()
}

fn assert_same_day(a: &Client, b: &Client, now: LocalInstant) {
    assert_eq!(active_id(a), active_id(b), "same active challenge");
    assert_eq!(
        a.store.day_state(NOW_DATE.into(), now).expect("a"),
        b.store.day_state(NOW_DATE.into(), now).expect("b"),
        "same day"
    );
}

/// A pair of synced devices sharing one challenge with a log from each.
async fn shared_challenge(srv: &TestServer, token: &str) -> (Client, Client, String) {
    let (a, b) = (new_client(), new_client());
    let old = start(&a.store, "2026-06-21", at(NOW_DATE, 9, 0));
    a.store
        .log_water(500, at(NOW_DATE, 9, 1), None)
        .expect("log");
    sync(&srv.app, token, &a.store).await;
    sync(&srv.app, token, &b.store).await;
    b.store
        .log_water(300, at(NOW_DATE, 9, 5), None)
        .expect("log");
    sync(&srv.app, token, &b.store).await;
    sync(&srv.app, token, &a.store).await;
    assert_same_day(&a, &b, at(NOW_DATE, 22, 0));
    (a, b, old)
}

#[tokio::test]
async fn replacing_the_active_challenge_moves_every_device_without_a_conflict() {
    let (srv, token) = server_at(at(NOW_DATE, 12, 0)).await;
    let (a, b, old) = shared_challenge(&srv, &token).await;

    // B logs offline under the old challenge while A starts over.
    b.store
        .log_water(111, at(NOW_DATE, 10, 0), None)
        .expect("log");
    let new = start(&a.store, NOW_DATE, at(NOW_DATE, 11, 0));
    a.store
        .log_water(700, at(NOW_DATE, 11, 1), None)
        .expect("log");
    let resp = sync_replacing(&srv.app, &token, &a.store, Some(&old)).await;
    assert!(resp["active_challenge_conflict"].is_null());
    assert_eq!(resp["config"]["challenge"]["challenge"]["id"], json!(new));
    assert_eq!(
        resp["config"]["challenge"]["challenge"]["active"],
        json!(true)
    );
    assert_eq!(active_id(&a), new);

    // B follows through its ordinary sync: no conflict notice, and what it
    // logged in the meantime is on the server under the old challenge.
    let resp = sync(&srv.app, &token, &b.store).await;
    assert!(
        resp["active_challenge_conflict"].is_null(),
        "B is only behind: {resp}"
    );
    assert_same_day(&a, &b, at(NOW_DATE, 22, 0));
    assert_eq!(water(&b, at(NOW_DATE, 22, 0)), 700);
    assert_eq!(stored_events(&srv, &old), 3);

    // Both directions still work on the new challenge.
    b.store
        .log_water(50, at(NOW_DATE, 11, 30), None)
        .expect("log");
    sync(&srv.app, &token, &b.store).await;
    sync(&srv.app, &token, &a.store).await;
    assert_same_day(&a, &b, at(NOW_DATE, 22, 0));
    assert_eq!(water(&a, at(NOW_DATE, 22, 0)), 750);

    // The old challenge is archived, not labelled a conflict.
    {
        let conn = srv.state.db.lock().unwrap();
        let (payload, conflict): (String, i64) = conn
            .query_row(
                "SELECT payload, sync_conflict FROM config_slot
                 WHERE slot = 'challenge' AND challenge_id = ?1",
                [&old],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        let slot: Value = serde_json::from_str(&payload).unwrap();
        assert_eq!(slot["challenge"]["active"], json!(false));
        assert_eq!(conflict, 0);
    }

    // A new device gets the new challenge and only its logs.
    let fresh = new_client();
    sync(&srv.app, &token, &fresh.store).await;
    assert_same_day(&a, &fresh, at(NOW_DATE, 22, 0));
}

#[tokio::test]
async fn a_device_that_edited_the_old_challenge_later_still_follows() {
    let (srv, token) = server_at(at(NOW_DATE, 13, 0)).await;
    let (a, b, old) = shared_challenge(&srv, &token).await;
    let new = start(&a.store, NOW_DATE, at(NOW_DATE, 11, 0));
    a.store
        .log_water(700, at(NOW_DATE, 11, 1), None)
        .expect("log");
    sync_replacing(&srv.app, &token, &a.store, Some(&old)).await;

    // B's settings stamp is now newer than the new challenge's, so
    // last-writer-wins alone would leave B behind for good.
    b.store
        .set_current_book("Walden".into(), at(NOW_DATE, 12, 0))
        .expect("edit");
    let resp = sync(&srv.app, &token, &b.store).await;
    assert_eq!(
        resp["active_challenge_conflict"]["winner_challenge_id"],
        json!(new)
    );
    assert_same_day(&a, &b, at(NOW_DATE, 22, 0));
}

#[tokio::test]
async fn replacing_anything_but_the_current_challenge_is_the_usual_conflict() {
    let (srv, token) = server_at(at(NOW_DATE, 12, 0)).await;
    let (a, b, old) = shared_challenge(&srv, &token).await;

    // Both devices start over, each believing `old` is current. A gets there
    // first; B then names a challenge that is no longer the active one.
    let a_new = start(&a.store, NOW_DATE, at(NOW_DATE, 11, 0));
    let b_new = start(&b.store, NOW_DATE, at(NOW_DATE, 11, 5));
    b.store
        .log_water(40, at(NOW_DATE, 11, 6), None)
        .expect("log");
    sync_replacing(&srv.app, &token, &a.store, Some(&old)).await;
    let resp = sync_replacing(&srv.app, &token, &b.store, Some(&old)).await;
    assert_eq!(
        resp["active_challenge_conflict"],
        json!({ "archived_challenge_id": b_new, "winner_challenge_id": a_new })
    );
    assert_same_day(&a, &b, at(NOW_DATE, 22, 0));
    assert_eq!(stored_events(&srv, &b_new), 1, "kept, archived");

    let made_up = new_client();
    start(&made_up.store, NOW_DATE, at(NOW_DATE, 11, 30));
    let resp = sync_replacing(&srv.app, &token, &made_up.store, Some("no-such-id")).await;
    assert!(resp["active_challenge_conflict"].is_object());
    assert_eq!(active_id(&made_up), a_new);
}

/// Logs stored while their challenge was NOT the active one sit below cursors
/// that have already moved past them. Making the challenge active has to bring
/// them back into every device's reach.
#[tokio::test]
async fn logs_stored_before_the_challenge_became_active_reach_every_device() {
    let (srv, token) = server_at(at(NOW_DATE, 13, 0)).await;
    let (a, b, old) = shared_challenge(&srv, &token).await;

    // A starts over but its first sync doesn't say so, and the answer (a
    // conflict) is lost on the way back.
    let new = start(&a.store, NOW_DATE, at(NOW_DATE, 11, 0));
    for minute in 1..=3 {
        a.store
            .log_water(100, at(NOW_DATE, 11, minute), None)
            .expect("log");
    }
    let prepared = a.store.prepare_sync(CTX.into(), 10_000).expect("prepare");
    let (status, lost) = json_request(
        &srv.app,
        "POST",
        "/v1/sync",
        Some(&token),
        sync_request_body(&prepared),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(lost["active_challenge_conflict"].is_object());

    // B logs and syncs meanwhile: its cursor moves past A's three logs.
    b.store
        .log_water(20, at(NOW_DATE, 11, 30), None)
        .expect("log");
    sync(&srv.app, &token, &b.store).await;

    // A asks properly, with one more log.
    a.store
        .log_water(100, at(NOW_DATE, 12, 0), None)
        .expect("log");
    let resp = sync_replacing(&srv.app, &token, &a.store, Some(&old)).await;
    assert!(resp["active_challenge_conflict"].is_null());
    assert_eq!(
        resp["config"]["challenge"]["challenge"]["active"],
        json!(true),
        "the archived copy on file must not come back as the active one"
    );
    assert_eq!(active_id(&a), new);

    sync(&srv.app, &token, &b.store).await;
    assert_eq!(water(&b, at(NOW_DATE, 22, 0)), 400, "all four logs");
    assert_same_day(&a, &b, at(NOW_DATE, 22, 0));

    // Sequence numbers stay unique and the next one is past them all.
    let conn = srv.state.db.lock().unwrap();
    let (events, distinct, max, next): (i64, i64, i64, i64) = conn
        .query_row(
            "SELECT COUNT(*), COUNT(DISTINCT server_seq), MAX(server_seq),
                    (SELECT next_server_seq FROM account) FROM event",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .unwrap();
    assert_eq!(events, distinct);
    assert!(next > max);
}

#[tokio::test]
async fn retrying_a_replacement_whose_answer_was_lost_changes_nothing() {
    let (srv, token) = server_at(at(NOW_DATE, 12, 0)).await;
    let (a, b, old) = shared_challenge(&srv, &token).await;
    start(&a.store, NOW_DATE, at(NOW_DATE, 11, 0));
    a.store
        .log_water(700, at(NOW_DATE, 11, 1), None)
        .expect("log");
    let prepared = a.store.prepare_sync(CTX.into(), 10_000).expect("prepare");
    let mut body = sync_request_body(&prepared);
    body["replace_challenge_id"] = json!(old);
    let (status, _) = json_request(&srv.app, "POST", "/v1/sync", Some(&token), body).await;
    assert_eq!(status, StatusCode::OK);

    sync(&srv.app, &token, &b.store).await;
    let resp = sync_replacing(&srv.app, &token, &a.store, Some(&old)).await;
    assert!(resp["active_challenge_conflict"].is_null());
    assert_same_day(&a, &b, at(NOW_DATE, 22, 0));
}

/// An iPhone never sends `replace_challenge_id`. Once the account's challenge
/// has run out of days it can start again all the same.
#[tokio::test]
async fn a_finished_challenge_gives_way_to_a_newer_one() {
    // 75 days from 2026-04-20: the last is 2026-07-03, which ends at 4 am on
    // 2026-07-04.
    let finished = "2026-04-20";
    for (hour, minute, over) in [(3, 59, false), (4, 0, true)] {
        let now = at(NOW_DATE, hour, minute);
        let (srv, token) = server_at(now).await;
        let (a, b) = (new_client(), new_client());
        let old = start(&a.store, finished, at("2026-04-20", 9, 0));
        a.store
            .log_water(500, at("2026-05-01", 9, 0), None)
            .expect("log");
        sync(&srv.app, &token, &a.store).await;
        sync(&srv.app, &token, &b.store).await;

        let new = start(&b.store, NOW_DATE, now);
        b.store
            .log_water(250, now, Some(NOW_DATE.into()))
            .expect("log");
        let resp = sync(&srv.app, &token, &b.store).await;
        assert_eq!(
            resp["active_challenge_conflict"].is_null(),
            over,
            "{hour}:{minute}"
        );
        sync(&srv.app, &token, &a.store).await;
        assert_eq!(active_id(&a), if over { new } else { old });
        assert_same_day(&a, &b, at(NOW_DATE, 22, 0));
    }
}

#[tokio::test]
async fn an_older_or_equally_finished_challenge_never_takes_over() {
    let (srv, token) = server_at(at(NOW_DATE, 12, 0)).await;
    let current = new_client();
    let current_id = start(&current.store, "2026-04-01", at("2026-04-01", 9, 0));
    sync(&srv.app, &token, &current.store).await;

    // Newer, but just as finished.
    let finished = new_client();
    start(&finished.store, "2026-04-10", at("2026-04-10", 9, 0));
    let resp = sync(&srv.app, &token, &finished.store).await;
    assert!(resp["active_challenge_conflict"].is_object());

    // Still running, but created before the finished one.
    let older = new_client();
    start(&older.store, "2026-06-30", at("2026-03-01", 9, 0));
    let resp = sync(&srv.app, &token, &older.store).await;
    assert!(resp["active_challenge_conflict"].is_object());
    assert_eq!(active_id(&older), current_id);
}
