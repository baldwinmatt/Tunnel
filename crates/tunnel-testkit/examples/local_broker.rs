//! Runs `rumqttd` on 127.0.0.1 for the shared-broker and end-to-end tests. The
//! MQTT port is the first argument and an optional second one adds a websocket
//! listener, which is what the CLI's connector speaks. The process serves until
//! it is killed. No IoT Core limits are modelled here.

use rumqttd::{Broker, Config};

fn main() {
    let mut args = std::env::args().skip(1);
    let port: u16 = args
        .next()
        .and_then(|arg| arg.parse().ok())
        .expect("usage: local_broker <port> [websocket-port]");
    let websocket = args.next().map(|arg| {
        let port: u16 = arg.parse().expect("the websocket port is a number");
        format!(
            r#"
        [ws.1]
        name = "e2e-ws"
        listen = "127.0.0.1:{port}"
        next_connection_delay_ms = 1

        [ws.1.connections]
        connection_timeout_ms = 60000
        max_client_id_len = 256
        max_payload_size = 262144
        max_inflight_count = 100
        "#
        )
    });

    // Payload and segment sizes sit above the largest frame the test sends
    // (header plus 100 KiB, and one oversize vector).
    let config: Config = toml::from_str(&format!(
        r#"
        id = 0

        [router]
        id = 0
        max_connections = 64
        max_outgoing_packet_count = 200
        max_segment_size = 4194304
        max_segment_count = 4

        [v4.1]
        name = "shared-broker-test"
        listen = "127.0.0.1:{port}"
        next_connection_delay_ms = 1

        [v4.1.connections]
        connection_timeout_ms = 60000
        max_payload_size = 262144
        max_inflight_count = 100
        dynamic_filters = true
        {}
        "#,
        websocket.unwrap_or_default()
    ))
    .expect("broker config is valid");

    println!("rumqttd listening on 127.0.0.1:{port}");
    Broker::new(config).start().expect("broker runs");
}
