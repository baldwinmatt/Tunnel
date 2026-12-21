//! The plain output on stdout: banner, state changes and one line per request
//! (spec section 7). Diagnostics go through `tracing` instead and never carry
//! query strings.

use std::time::Duration;

use tokio::sync::mpsc;

const LINE_BACKLOG: usize = 256;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConnectionState {
    Connecting,
    Online,
    Reconnecting { retry_in: Duration },
}

/// Sends output lines to whoever prints them. A full backlog drops the line:
/// a stalled terminal must not stall a stream.
#[derive(Clone)]
pub struct Reporter {
    lines: mpsc::Sender<String>,
}

impl Reporter {
    pub fn channel() -> (Self, mpsc::Receiver<String>) {
        let (lines, receiver) = mpsc::channel(LINE_BACKLOG);
        (Self { lines }, receiver)
    }

    pub fn banner(&self, url: &str, origin_port: u16) {
        self.line(format!("Tunnel {url} -> http://127.0.0.1:{origin_port}"));
    }

    pub fn state(&self, state: ConnectionState) {
        let text = match state {
            ConnectionState::Connecting => "connecting".to_owned(),
            ConnectionState::Online => "online".to_owned(),
            ConnectionState::Reconnecting { retry_in } => {
                format!("reconnecting in {:.1}s", retry_in.as_secs_f32())
            }
        };
        self.line(format!("state: {text}"));
    }

    /// `status` is `None` when the request ended before a response head.
    pub fn request(
        &self,
        method: &str,
        path: &str,
        status: Option<u16>,
        elapsed: Duration,
        visitor: Option<&str>,
    ) {
        let status = status.map_or_else(|| "-".to_owned(), |code| code.to_string());
        let visitor = visitor.unwrap_or("-");
        self.line(format!(
            "{method} {path} {status} {}ms {visitor}",
            elapsed.as_millis()
        ));
    }

    /// A protocol anomaly, printed under the request it affected.
    pub fn warning(&self, message: &str) {
        self.line(format!("  ! {message}"));
    }

    /// Control characters are shown escaped: method, path and Visitor identity
    /// come from the network and must not drive the terminal.
    pub fn line(&self, text: String) {
        let _ = self.lines.try_send(escape_controls(&text));
    }
}

fn escape_controls(text: &str) -> String {
    text.chars()
        .flat_map(|character| {
            let escaped: Vec<char> = if character.is_control() {
                character.escape_default().collect()
            } else {
                vec![character]
            };
            escaped
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn control_characters_are_escaped_in_every_field() {
        let (reporter, mut lines) = Reporter::channel();
        reporter.request(
            "GE\x1bT",
            "/a\x1b[2J\u{9b}\u{7f}\nforged",
            Some(200),
            Duration::from_millis(5),
            Some("v\x07@example.test"),
        );
        let line = lines.try_recv().unwrap();
        assert!(line.chars().all(|c| !c.is_control()), "{line:?}");
        assert!(line.contains("\\u{1b}[2J"), "{line}");
        assert!(line.contains("\\n"), "{line}");
    }
}
