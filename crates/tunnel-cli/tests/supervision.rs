//! Reconnect and presence behaviour of the supervisor.

mod support;

use std::time::Duration;

use support::registry::Write;
use support::rig::{advance, get, stream, Rig};
use tunnel_cli::supervisor::{Exit, SupervisorError};
use tunnel_proto::frame::FrameType;

const HEARTBEAT: Duration = Duration::from_secs(30);

#[tokio::test(start_paused = true)]
async fn reconnect_attempts_back_off_from_one_second_doubling_to_thirty() {
    let mut rig = Rig::start_offline(1).await;
    *rig.fail_next_connects.lock().unwrap() = 7;
    advance(Duration::from_secs(400)).await;
    rig.wait_until_ready().await;

    let attempts = rig.connect_log.lock().unwrap().attempts.clone();
    assert_eq!(attempts.len(), 8, "seven refusals, then a connection");
    let bases = [1u64, 2, 4, 8, 16, 30, 30];
    for (pair, base) in attempts.windows(2).zip(bases) {
        let waited = pair[1].0 - pair[0].0;
        let base = Duration::from_secs(base);
        assert!(
            waited >= base / 2 && waited <= base + Duration::from_millis(300),
            "waited {waited:?} for a base of {base:?}"
        );
    }

    let lines = rig.drain_lines();
    assert!(
        lines
            .iter()
            .any(|l| l.starts_with("state: reconnecting in")),
        "{lines:?}"
    );
    assert_eq!(lines.last().map(String::as_str), Some("state: online"));
}

#[tokio::test(start_paused = true)]
async fn every_attempt_uses_a_fresh_generation_and_continues_the_previous_one() {
    let mut rig = Rig::start_offline(1).await;
    *rig.fail_next_connects.lock().unwrap() = 2;
    advance(Duration::from_secs(60)).await;
    rig.wait_until_ready().await;

    let claims: Vec<(String, Option<String>)> = rig
        .registry
        .writes
        .lock()
        .unwrap()
        .iter()
        .filter_map(|write| match write {
            Write::Claim {
                generation,
                previous,
            } => Some((generation.clone(), previous.clone())),
            Write::Renew { .. } => None,
        })
        .collect();
    assert_eq!(claims.len(), 3);
    assert_eq!(claims[0].1, None);
    assert_eq!(claims[1].1.as_ref(), Some(&claims[0].0));
    assert_eq!(claims[2].1.as_ref(), Some(&claims[1].0));
    assert!(claims[0].0 != claims[1].0 && claims[1].0 != claims[2].0);

    let attempts = rig.connect_log.lock().unwrap().attempts.clone();
    let expected_ids: Vec<String> = claims.iter().map(|(g, _)| format!("demo-{g}")).collect();
    let ids: Vec<String> = attempts.into_iter().map(|(_, id)| id).collect();
    assert_eq!(ids, expected_ids);
}

#[tokio::test(start_paused = true)]
async fn lost_connection_reconnects_with_a_new_generation_on_a_new_topic() {
    let mut rig = Rig::start(1).await;
    let first_generation = rig.registry.generation().unwrap();
    let connection = rig.connect_log.lock().unwrap().cutters[0];

    rig.hub.cut(connection);
    advance(Duration::from_secs(3)).await;
    rig.wait_until_ready().await;

    let second_generation = rig.registry.generation().unwrap();
    assert_ne!(first_generation, second_generation);
    rig.bridge.req_head(
        stream(1),
        &get("/after", None, &[("host", "demo.t.example.test")]),
    );
    assert_eq!(rig.bridge.recv_for(stream(1)).await.kind, FrameType::Ack);
}

#[tokio::test(start_paused = true)]
async fn heartbeats_every_thirty_seconds_carry_the_held_generation() {
    let rig = Rig::start(1).await;
    let generation = rig.registry.generation().unwrap();

    advance(HEARTBEAT * 3 + Duration::from_secs(1)).await;

    let renews = rig.registry.renews();
    assert_eq!(renews.len(), 4, "the ready write and three heartbeats");
    assert!(renews.iter().all(|(held, _)| *held == generation));
    for pair in renews.windows(2) {
        let gap = pair[1].1 - pair[0].1;
        assert!(
            gap >= HEARTBEAT - Duration::from_millis(300)
                && gap <= HEARTBEAT + Duration::from_millis(300),
            "{gap:?}"
        );
    }
}

#[tokio::test(start_paused = true)]
async fn a_takeover_by_another_cli_ends_the_run_as_displaced() {
    let mut rig = Rig::start(1).await;
    rig.registry.take_over("someone-else");

    advance(HEARTBEAT + Duration::from_secs(1)).await;

    let exit = (&mut rig.supervisor).await.unwrap().unwrap();
    assert_eq!(exit, Exit::Displaced);
}

#[tokio::test(start_paused = true)]
async fn a_released_name_ends_the_run_as_released() {
    let mut rig = Rig::start(1).await;
    rig.registry.release();

    advance(HEARTBEAT + Duration::from_secs(1)).await;

    let exit = (&mut rig.supervisor).await.unwrap().unwrap();
    assert_eq!(exit, Exit::Released);
}

#[tokio::test(start_paused = true)]
async fn a_name_with_a_live_lease_elsewhere_is_refused() {
    // The supervisor task has not run yet, so the other CLI's lease is in place before the claim.
    let rig = Rig::start_offline(1).await;
    rig.registry.take_over("someone-else");

    let result = rig.supervisor.await.unwrap();
    let Err(SupervisorError::NameInUse {
        name,
        state,
        lease_remaining_secs,
    }) = result
    else {
        panic!("{result:?}");
    };
    assert_eq!(name, "demo");
    assert_eq!(state, "connecting");
    assert!(
        (85..=90).contains(&lease_remaining_secs),
        "{lease_remaining_secs}"
    );
}

#[tokio::test(start_paused = true)]
async fn the_refusal_names_the_state_the_lease_and_the_takeover_flag() {
    let rig = Rig::start_offline(1).await;
    rig.registry.take_over("someone-else");

    let error = rig.supervisor.await.unwrap().unwrap_err().to_string();
    assert!(
        error.contains("`demo` is already online elsewhere"),
        "{error}"
    );
    assert!(error.contains("state connecting"), "{error}");
    assert!(error.contains("lease expires in"), "{error}");
    assert!(error.contains("--takeover"), "{error}");
}

#[tokio::test(start_paused = true)]
async fn takeover_overwrites_a_live_lease_and_displaces_the_other_cli() {
    let mut rig = Rig::start_offline_takeover(1).await;
    rig.registry.take_over("someone-else");
    rig.wait_until_ready().await;

    assert_ne!(rig.registry.generation().as_deref(), Some("someone-else"));
    assert_eq!(*rig.registry.takeover_claims.lock().unwrap(), 1);
    assert!(!rig.supervisor.is_finished());
}

#[tokio::test(start_paused = true)]
async fn takeover_applies_to_the_first_claim_only() {
    let mut rig = Rig::start_offline_takeover(1).await;
    rig.wait_until_ready().await;
    let connection = rig.connect_log.lock().unwrap().cutters[0];
    rig.hub.cut(connection);
    advance(Duration::from_secs(30)).await;
    rig.wait_until_ready().await;

    assert_eq!(*rig.registry.takeover_claims.lock().unwrap(), 1);
    assert_eq!(rig.registry.writes.lock().unwrap().len(), 4);
}

#[tokio::test(start_paused = true)]
async fn a_claim_on_a_released_name_ends_the_run_as_released() {
    let mut rig = Rig::start(1).await;
    let connection = rig.connect_log.lock().unwrap().cutters[0];
    rig.registry.release();

    rig.hub.cut(connection);
    advance(Duration::from_secs(3)).await;

    let exit = (&mut rig.supervisor).await.unwrap().unwrap();
    assert_eq!(exit, Exit::Released);
}

#[tokio::test(start_paused = true)]
async fn a_heartbeat_after_the_lifecycle_rule_cleared_presence_reconnects_with_a_fresh_claim() {
    let mut rig = Rig::start(1).await;
    let first = rig.registry.generation().unwrap();
    rig.registry.clear_presence();

    advance(HEARTBEAT + Duration::from_secs(5)).await;
    rig.wait_until_ready().await;

    assert!(!rig.supervisor.is_finished(), "cleared is not displaced");
    let second = rig.registry.generation().unwrap();
    assert_ne!(first, second);
    let claims: Vec<Option<String>> = rig
        .registry
        .writes
        .lock()
        .unwrap()
        .iter()
        .filter_map(|write| match write {
            Write::Claim { previous, .. } => Some(previous.clone()),
            Write::Renew { .. } => None,
        })
        .collect();
    assert_eq!(claims, [None, Some(first)]);
}

#[tokio::test(start_paused = true)]
async fn shutdown_stops_a_running_tunnel() {
    let mut rig = Rig::start(1).await;
    rig.trigger.request();
    let exit = (&mut rig.supervisor).await.unwrap().unwrap();
    assert_eq!(exit, Exit::Shutdown);
}

#[tokio::test(start_paused = true)]
async fn a_failed_claim_never_becomes_the_previous_generation() {
    let mut rig = Rig::start(1).await;
    let held = rig.registry.generation().unwrap();
    let connection = rig.connect_log.lock().unwrap().cutters[0];

    *rig.registry.fail_next_claims.lock().unwrap() = 2;
    rig.hub.cut(connection);
    advance(Duration::from_secs(30)).await;
    rig.wait_until_ready().await;

    assert!(
        !rig.supervisor.is_finished(),
        "a transient claim failure ended the run"
    );
    let claims: Vec<Option<String>> = rig
        .registry
        .writes
        .lock()
        .unwrap()
        .iter()
        .filter_map(|write| match write {
            Write::Claim { previous, .. } => Some(previous.clone()),
            Write::Renew { .. } => None,
        })
        .collect();
    assert_eq!(
        claims,
        [None, Some(held)],
        "only the landed claim is remembered"
    );
}

#[tokio::test(start_paused = true)]
async fn a_reconnect_refused_by_the_condition_means_another_cli_took_over() {
    let mut rig = Rig::start(1).await;
    let connection = rig.connect_log.lock().unwrap().cutters[0];
    rig.registry.take_over("someone-else");

    rig.hub.cut(connection);
    advance(Duration::from_secs(3)).await;

    let exit = (&mut rig.supervisor).await.unwrap().unwrap();
    assert_eq!(exit, Exit::Displaced);
}

#[tokio::test(start_paused = true)]
async fn shutdown_during_a_claim_that_never_returns_stops_the_run() {
    let mut rig = Rig::start_offline(1).await;
    *rig.registry.hang_claims.lock().unwrap() = true;
    advance(Duration::from_secs(1)).await;

    rig.trigger.request();

    let exit = (&mut rig.supervisor).await.unwrap().unwrap();
    assert_eq!(exit, Exit::Shutdown);
}

#[tokio::test(start_paused = true)]
async fn shutdown_clears_the_held_presence_so_a_quick_restart_needs_no_lease_expiry() {
    let mut rig = Rig::start(1).await;
    let held = rig.registry.generation().unwrap();

    rig.trigger.request();
    let exit = (&mut rig.supervisor).await.unwrap().unwrap();

    assert_eq!(exit, Exit::Shutdown);
    assert_eq!(*rig.registry.clears.lock().unwrap(), [held]);
    assert_eq!(rig.registry.generation(), None);
    assert!(!rig.registry.is_ready());
}

#[tokio::test(start_paused = true)]
async fn a_clear_that_loses_its_condition_is_ignored() {
    let mut rig = Rig::start(1).await;
    rig.registry.take_over("someone-else");

    rig.trigger.request();
    let exit = (&mut rig.supervisor).await.unwrap().unwrap();

    assert_eq!(exit, Exit::Shutdown);
    assert_eq!(rig.registry.clears.lock().unwrap().len(), 1);
    assert_eq!(rig.registry.generation().as_deref(), Some("someone-else"));
}

#[tokio::test(start_paused = true)]
async fn a_clear_that_never_returns_does_not_hold_up_shutdown() {
    let mut rig = Rig::start(1).await;
    *rig.registry.hang_clears.lock().unwrap() = true;

    rig.trigger.request();
    let exit = (&mut rig.supervisor).await.unwrap().unwrap();

    assert_eq!(exit, Exit::Shutdown);
}

#[tokio::test(start_paused = true)]
async fn shutdown_during_a_reconnect_wait_clears_the_last_claimed_generation() {
    let mut rig = Rig::start(1).await;
    let connection = rig.connect_log.lock().unwrap().cutters[0];
    *rig.fail_next_connects.lock().unwrap() = 10;
    rig.hub.cut(connection);
    advance(Duration::from_secs(2)).await;
    let latest = rig.registry.generation().unwrap();

    rig.trigger.request();
    let exit = (&mut rig.supervisor).await.unwrap().unwrap();

    assert_eq!(exit, Exit::Shutdown);
    assert_eq!(rig.registry.clears.lock().unwrap().last(), Some(&latest));
}

#[tokio::test(start_paused = true)]
async fn a_displaced_or_released_run_does_not_clear_anything() {
    let mut rig = Rig::start(1).await;
    rig.registry.take_over("someone-else");
    advance(HEARTBEAT + Duration::from_secs(1)).await;

    let exit = (&mut rig.supervisor).await.unwrap().unwrap();

    assert_eq!(exit, Exit::Displaced);
    assert!(rig.registry.clears.lock().unwrap().is_empty());
}

#[tokio::test(start_paused = true)]
async fn shutdown_during_a_claim_that_never_returns_still_clears_the_pending_generation() {
    let mut rig = Rig::start(1).await;
    let confirmed = rig.registry.generation().unwrap();
    let connection = rig.connect_log.lock().unwrap().cutters[0];
    *rig.registry.hang_claims.lock().unwrap() = true;
    rig.hub.cut(connection);
    advance(Duration::from_secs(3)).await;

    rig.trigger.request();
    let exit = (&mut rig.supervisor).await.unwrap().unwrap();

    assert_eq!(exit, Exit::Shutdown);
    let clears = rig.registry.clears.lock().unwrap().clone();
    assert_eq!(clears.len(), 2, "pending and confirmed: {clears:?}");
    assert!(clears.contains(&confirmed));
}

#[tokio::test(start_paused = true)]
async fn a_claim_whose_response_was_lost_is_continued_not_refused() {
    let mut rig = Rig::start_offline(1).await;
    *rig.registry.land_then_fail_claims.lock().unwrap() = 1;
    advance(Duration::from_secs(10)).await;
    rig.wait_until_ready().await;

    assert!(
        !rig.supervisor.is_finished(),
        "refused against its own write"
    );
    let claims: Vec<(String, Option<String>)> = rig
        .registry
        .writes
        .lock()
        .unwrap()
        .iter()
        .filter_map(|write| match write {
            Write::Claim {
                generation,
                previous,
            } => Some((generation.clone(), previous.clone())),
            Write::Renew { .. } => None,
        })
        .collect();
    assert_eq!(claims.len(), 2);
    assert_eq!(claims[1].1.as_ref(), Some(&claims[0].0));
}

#[tokio::test(start_paused = true)]
async fn a_takeover_whose_response_was_lost_is_retried_as_a_takeover() {
    let mut rig = Rig::start_offline_takeover(1).await;
    rig.registry.take_over("someone-else");
    *rig.registry.land_then_fail_claims.lock().unwrap() = 1;
    advance(Duration::from_secs(10)).await;
    rig.wait_until_ready().await;

    assert!(!rig.supervisor.is_finished());
    assert_eq!(*rig.registry.takeover_claims.lock().unwrap(), 2);
}
