//! Proactive reconnect before the 24 h SigV4 cap (spec section 4, Concurrency
//! and reconnect), with the schedule shrunk to seconds.

mod support;

use std::time::Duration;

use support::registry::Write;
use support::rig::{advance, get, stream, Rig};
use tunnel_cli::timing::Timing;

// Under the 30 s a request may take to complete, so a waiting stream stays open throughout.
const IDLE_AFTER: Duration = Duration::from_secs(10);
const AT_LATEST: Duration = Duration::from_secs(20);

fn timing() -> Timing {
    Timing::default().with_refresh_schedule(IDLE_AFTER, AT_LATEST)
}

fn connect_count(rig: &Rig) -> usize {
    rig.connect_log.lock().unwrap().attempts.len()
}

fn claims(rig: &Rig) -> Vec<(String, Option<String>)> {
    rig.registry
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
        .collect()
}

#[tokio::test(start_paused = true)]
async fn an_idle_connection_is_replaced_once_it_is_old_enough() {
    let mut rig = Rig::start_with_timing(1, timing()).await;

    advance(IDLE_AFTER - Duration::from_secs(2)).await;
    assert_eq!(connect_count(&rig), 1, "replaced too early");

    advance(Duration::from_secs(4)).await;
    rig.wait_until_ready().await;

    assert_eq!(connect_count(&rig), 2);
    let claims = claims(&rig);
    assert_eq!(
        claims[1].1.as_ref(),
        Some(&claims[0].0),
        "the replacement continues the old generation without --takeover"
    );
    assert!(!rig.supervisor.is_finished());
}

/// A request still waiting for its body keeps a stream open without touching
/// the real network, which paused time cannot account for.
fn open_a_stream(rig: &mut Rig) {
    rig.bridge.req_head(
        stream(1),
        &get("/waiting", None, &[("host", "demo.t.example.test")]),
    );
}

#[tokio::test(start_paused = true)]
async fn open_streams_keep_the_connection_until_the_latest_moment() {
    let mut rig = Rig::start_with_timing(1, timing()).await;
    open_a_stream(&mut rig);

    advance(AT_LATEST - Duration::from_secs(2)).await;
    assert_eq!(
        connect_count(&rig),
        1,
        "a busy connection was replaced early"
    );

    advance(Duration::from_secs(6)).await;
    rig.wait_until_ready().await;
    assert_eq!(connect_count(&rig), 2);

    let frames = rig.bridge.drain_for(Duration::from_millis(10)).await;
    assert!(
        frames
            .iter()
            .any(|f| f.stream_id == stream(1) && f.kind == tunnel_proto::frame::FrameType::Cancel),
        "the open stream was not cancelled toward the bridge: {frames:?}"
    );
}

#[tokio::test(start_paused = true)]
async fn the_replacement_is_claimed_at_once_without_a_backoff_wait() {
    let mut rig = Rig::start_with_timing(1, timing()).await;
    advance(IDLE_AFTER + Duration::from_secs(3)).await;
    rig.wait_until_ready().await;

    let attempts = rig.connect_log.lock().unwrap().attempts.clone();
    assert_eq!(attempts.len(), 2);
    let gap = attempts[1].0 - attempts[0].0;
    assert!(
        gap >= IDLE_AFTER && gap < IDLE_AFTER + Duration::from_millis(300),
        "waited {gap:?} after the refresh was due"
    );
}

#[tokio::test(start_paused = true)]
async fn the_last_stream_finishing_after_the_idle_age_lets_the_connection_go() {
    let mut rig = Rig::start_with_timing(1, timing()).await;
    open_a_stream(&mut rig);
    advance(IDLE_AFTER + Duration::from_secs(3)).await;
    assert_eq!(connect_count(&rig), 1);

    rig.bridge.cancel(stream(1));
    advance(Duration::from_secs(3)).await;
    rig.wait_until_ready().await;

    assert_eq!(connect_count(&rig), 2);
}
