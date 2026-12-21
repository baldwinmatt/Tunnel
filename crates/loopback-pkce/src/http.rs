use std::future::Future;

use thiserror::Error;

pub struct HttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
}

/// A transport failure. The message must not contain the request body, which
/// carries codes and tokens.
#[derive(Debug, Error)]
#[error("{0}")]
pub struct HttpError(pub String);

/// The only HTTP the login needs: a form POST to the token endpoint.
pub trait HttpClient: Send + Sync {
    fn post_form(
        &self,
        url: &str,
        form: &[(&str, &str)],
    ) -> impl Future<Output = Result<HttpResponse, HttpError>> + Send;
}
