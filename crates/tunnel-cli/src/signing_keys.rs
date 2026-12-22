//! The HMAC signing keys in the CloudFront KeyValueStore (spec section 3.4,
//! `docs/auth-tokens.md`): routine rotation and `revoke --all`. A key is
//! never printed or logged; it lives in a [`Secret`] from generation to write.

use std::future::Future;

use aws_sdk_cloudfrontkeyvaluestore::operation::get_key::GetKeyError;
use aws_sdk_cloudfrontkeyvaluestore::operation::update_keys::UpdateKeysError;
use aws_sdk_cloudfrontkeyvaluestore::types::error::ValidationException;
use aws_sdk_cloudfrontkeyvaluestore::types::PutKeyRequestListItem;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use loopback_pkce::Secret;
use rand::{CryptoRng, Rng};
use thiserror::Error;

pub const CURRENT: &str = "current";
pub const PREVIOUS: &str = "previous";

/// Verifiers reject a shorter key (`MIN_KEY_BYTES` in the CloudFront Function
/// and `kvs-signing-keys.ts` in the Auth Lambda).
const KEY_BYTES: usize = 32;

#[derive(Debug, Error)]
pub enum KeyStoreError {
    /// The store changed since it was described.
    #[error("the key store changed since it was read")]
    Conflict,
    #[error("the key `{0}` is not in the store")]
    Missing(String),
    #[error("the key store is unavailable: {0}")]
    Unavailable(String),
}

#[derive(Debug, Error)]
pub enum KeysError {
    #[error(transparent)]
    Store(#[from] KeyStoreError),
    #[error("the key store changed twice while it was being updated; run the command again")]
    Conflict,
    #[error(
        "the current signing key is not a valid key (canonical base64 of at least {KEY_BYTES} \
         bytes), so it cannot become the previous one; use `tunnel revoke --all`"
    )]
    InvalidCurrent,
}

pub struct KeyPut {
    pub slot: &'static str,
    pub value: Secret,
}

impl std::fmt::Debug for KeyPut {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "KeyPut({})", self.slot)
    }
}

pub trait KeyStore: Send + Sync {
    /// The store's current ETag.
    fn describe(&self) -> impl Future<Output = Result<String, KeyStoreError>> + Send;

    fn read(&self, slot: &str) -> impl Future<Output = Result<Secret, KeyStoreError>> + Send;

    /// All puts in one atomic call, `IfMatch` the ETag from `describe`.
    fn update(
        &self,
        if_match: &str,
        puts: &[KeyPut],
    ) -> impl Future<Output = Result<(), KeyStoreError>> + Send;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Change {
    /// `previous := current; current := new`. Nobody is logged out.
    Rotate,
    /// Both slots replaced with new keys. Every Session and Grant is invalid.
    RevokeAll,
}

pub fn generate_key(rng: &mut (impl Rng + CryptoRng)) -> Secret {
    let bytes: [u8; KEY_BYTES] = rng.random();
    Secret::new(STANDARD.encode(bytes))
}

/// The rule the verifiers apply: canonical base64 of at least 32 bytes.
fn is_valid_key(value: &str) -> bool {
    STANDARD
        .decode(value)
        .is_ok_and(|bytes| bytes.len() >= KEY_BYTES && STANDARD.encode(bytes) == value)
}

/// Describes the store, then writes both slots in one `UpdateKeys` with
/// `IfMatch`. A conflict means another writer got in between, or that our own
/// request landed and its retry met the new ETag. So the store is described
/// again, and a rotation that is already in place (`previous` is the `current`
/// we read, and `current` has changed) counts as done; otherwise the change is
/// made once more.
pub async fn change_keys(
    store: &impl KeyStore,
    change: Change,
    rng: &mut (impl Rng + CryptoRng),
) -> Result<(), KeysError> {
    let mut rotated_from: Option<Secret> = None;
    for _ in 0..2 {
        let etag = store.describe().await?;
        let previous = match change {
            Change::Rotate => {
                let current = store.read(CURRENT).await?;
                if let Some(old) = &rotated_from {
                    let applied = current != *old && store.read(PREVIOUS).await? == *old;
                    if applied {
                        return Ok(());
                    }
                }
                if !is_valid_key(current.expose()) {
                    return Err(KeysError::InvalidCurrent);
                }
                rotated_from = Some(current.clone());
                current
            }
            Change::RevokeAll => generate_key(rng),
        };
        let puts = [
            KeyPut {
                slot: CURRENT,
                value: generate_key(rng),
            },
            KeyPut {
                slot: PREVIOUS,
                value: previous,
            },
        ];
        match store.update(&etag, &puts).await {
            Err(KeyStoreError::Conflict) => {}
            other => return Ok(other?),
        }
    }
    Err(KeysError::Conflict)
}

/// A stale `IfMatch` is reported by the service as a `ValidationException`
/// ("Pre-Condition failed during ..."), not as a `ConflictException`; the
/// exception carries no code that tells the two kinds of validation failure
/// apart, so the message is the only discriminator.
fn is_stale_etag(failure: &ValidationException) -> bool {
    failure
        .message()
        .is_some_and(|message| message.contains("Pre-Condition failed"))
}

pub struct KvsKeyStore {
    client: aws_sdk_cloudfrontkeyvaluestore::Client,
    store_arn: String,
}

impl KvsKeyStore {
    pub fn new(client: aws_sdk_cloudfrontkeyvaluestore::Client, store_arn: String) -> Self {
        Self { client, store_arn }
    }
}

impl KeyStore for KvsKeyStore {
    async fn describe(&self) -> Result<String, KeyStoreError> {
        let described = self
            .client
            .describe_key_value_store()
            .kvs_arn(&self.store_arn)
            .send()
            .await
            .map_err(|error| KeyStoreError::Unavailable(error.into_service_error().to_string()))?;
        Ok(described.e_tag)
    }

    async fn read(&self, slot: &str) -> Result<Secret, KeyStoreError> {
        let read = self
            .client
            .get_key()
            .kvs_arn(&self.store_arn)
            .key(slot)
            .send()
            .await
            .map_err(|error| match error.into_service_error() {
                GetKeyError::ResourceNotFoundException(_) => {
                    KeyStoreError::Missing(slot.to_owned())
                }
                other => KeyStoreError::Unavailable(other.to_string()),
            })?;
        Ok(Secret::new(read.value))
    }

    async fn update(&self, if_match: &str, puts: &[KeyPut]) -> Result<(), KeyStoreError> {
        let items = puts
            .iter()
            .map(|put| {
                PutKeyRequestListItem::builder()
                    .key(put.slot)
                    .value(put.value.expose())
                    .build()
                    .map_err(|error| KeyStoreError::Unavailable(error.to_string()))
            })
            .collect::<Result<Vec<_>, _>>()?;
        self.client
            .update_keys()
            .kvs_arn(&self.store_arn)
            .if_match(if_match)
            .set_puts(Some(items))
            .send()
            .await
            .map(|_| ())
            .map_err(|error| match error.into_service_error() {
                UpdateKeysError::ConflictException(_) => KeyStoreError::Conflict,
                UpdateKeysError::ValidationException(failure) if is_stale_etag(&failure) => {
                    KeyStoreError::Conflict
                }
                other => KeyStoreError::Unavailable(other.to_string()),
            })
    }
}
