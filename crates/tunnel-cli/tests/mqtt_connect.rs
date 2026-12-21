//! The MQTT connector against a local listener: no AWS, no TLS. Checks what
//! goes out in the websocket upgrade, which is where SigV4 lives.

use aws_credential_types::provider::SharedCredentialsProvider;
use aws_credential_types::Credentials;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tunnel_cli::mqtt::MqttConnector;
use tunnel_cli::transport::{Connector, TransportError};

async fn upgrade_request_of_one_connect(session_token: Option<&str>) -> (String, String) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let host = listener.local_addr().unwrap().to_string();
    let credentials = Credentials::new(
        "AKIDEXAMPLE",
        "secret-example-key",
        session_token.map(str::to_owned),
        None,
        "test",
    );
    let mut connector = MqttConnector::new(
        host.clone(),
        "example-region-1".to_owned(),
        SharedCredentialsProvider::new(credentials),
    )
    .without_tls();

    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut request = Vec::new();
        let mut chunk = [0u8; 2048];
        while !request.windows(4).any(|w| w == b"\r\n\r\n") {
            let read = socket.read(&mut chunk).await.unwrap();
            assert!(
                read > 0,
                "client closed before finishing the upgrade request"
            );
            request.extend_from_slice(&chunk[..read]);
        }
        // Refuse the upgrade; the connect attempt must fail cleanly.
        socket
            .write_all(b"HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n")
            .await
            .unwrap();
        String::from_utf8(request).unwrap()
    });

    let outcome = connector.connect("demo-0123abcd").await;
    assert!(matches!(outcome, Err(TransportError::Connect(_))));
    (server.await.unwrap(), host)
}

#[tokio::test]
async fn upgrade_request_carries_a_presigned_query_for_the_connected_host() {
    let (request, host) = upgrade_request_of_one_connect(Some("session-token-value")).await;
    let request_line = request.lines().next().unwrap();
    assert!(
        request_line.starts_with("GET /mqtt?X-Amz-Algorithm=AWS4-HMAC-SHA256"),
        "{request_line}"
    );
    assert!(request_line.contains("iotdevicegateway"), "{request_line}");
    assert!(request_line.contains("X-Amz-Signature="), "{request_line}");
    assert_eq!(
        request_line.matches("X-Amz-Security-Token=").count(),
        1,
        "{request_line}"
    );

    let lowered = request.to_ascii_lowercase();
    assert!(lowered.contains(&format!("host: {host}")), "{request}");
    assert!(
        lowered.contains("sec-websocket-protocol: mqtt"),
        "{request}"
    );
}

#[derive(Debug)]
struct NoCredentials;

impl aws_credential_types::provider::ProvideCredentials for NoCredentials {
    fn provide_credentials<'a>(
        &'a self,
    ) -> aws_credential_types::provider::future::ProvideCredentials<'a>
    where
        Self: 'a,
    {
        aws_credential_types::provider::future::ProvideCredentials::ready(Err(
            aws_credential_types::provider::error::CredentialsError::not_loaded("none"),
        ))
    }
}

#[tokio::test]
async fn a_signing_failure_fails_the_attempt_without_touching_the_network() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let host = listener.local_addr().unwrap().to_string();
    let mut connector = MqttConnector::new(
        host,
        "example-region-1".to_owned(),
        SharedCredentialsProvider::new(NoCredentials),
    )
    .without_tls();

    let outcome = connector.connect("demo-0123abcd").await;

    assert!(matches!(outcome, Err(TransportError::Connect(_))));
    let accepted =
        tokio::time::timeout(std::time::Duration::from_millis(100), listener.accept()).await;
    assert!(accepted.is_err(), "the client connected without signing");
}
