//! Where the refresh token lives between runs: the OS keychain, or a `0600`
//! file under `~/.config/tunnel/` when the keychain cannot be used (spec
//! section 3.1). Only the refresh token is ever stored; ID and access tokens
//! and AWS credentials stay in memory.

use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use loopback_pkce::Secret;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tracing::warn;

const KEYCHAIN_SERVICE: &str = "tunnel";
const KEYCHAIN_ACCOUNT: &str = "refresh-token";
const FILE_NAME: &str = "credentials.json";

#[derive(Debug, Error)]
pub enum StoreError {
    /// No usable keychain here: no store, no session bus, or a locked or
    /// missing collection. The caller falls back to the file.
    #[error("the keychain is unavailable: {0}")]
    Unavailable(String),
    #[error("cannot use the stored login: {0}")]
    Failed(String),
}

pub trait TokenStore: Send + Sync {
    /// `None` when nothing is stored.
    fn load(&self) -> Result<Option<Secret>, StoreError>;
    fn save(&self, token: &Secret) -> Result<(), StoreError>;
}

pub struct KeychainStore;

impl KeychainStore {
    fn entry() -> Result<keyring::Entry, StoreError> {
        keyring::Entry::new(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT).map_err(classify_keyring_error)
    }
}

impl TokenStore for KeychainStore {
    fn load(&self) -> Result<Option<Secret>, StoreError> {
        match Self::entry()?.get_password() {
            Ok(token) => Ok(Some(Secret::new(token))),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(classify_keyring_error(error)),
        }
    }

    fn save(&self, token: &Secret) -> Result<(), StoreError> {
        Self::entry()?
            .set_password(token.expose())
            .map_err(classify_keyring_error)
    }
}

/// NoDefaultStore, PlatformFailure and NoStorageAccess all mean "keyring
/// unavailable" (spike 6); anything else is a real fault.
fn classify_keyring_error(error: keyring::Error) -> StoreError {
    match error {
        keyring::Error::NoDefaultStore
        | keyring::Error::PlatformFailure(_)
        | keyring::Error::NoStorageAccess(_) => StoreError::Unavailable(error.to_string()),
        other => StoreError::Failed(other.to_string()),
    }
}

#[derive(Serialize, Deserialize)]
struct StoredLogin {
    refresh_token: String,
}

pub struct FileStore {
    path: PathBuf,
}

impl FileStore {
    pub fn new(path: PathBuf) -> Self {
        Self { path }
    }

    /// `~/.config/tunnel/credentials.json`.
    pub fn in_home() -> Result<Self, StoreError> {
        let home = std::env::var_os("HOME")
            .ok_or_else(|| StoreError::Failed("HOME is not set".to_owned()))?;
        Ok(Self::new(
            Path::new(&home).join(".config/tunnel").join(FILE_NAME),
        ))
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl TokenStore for FileStore {
    fn load(&self) -> Result<Option<Secret>, StoreError> {
        let text = match std::fs::read_to_string(&self.path) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(StoreError::Failed(error.to_string())),
        };
        let stored: StoredLogin = serde_json::from_str(&text)
            .map_err(|_| StoreError::Failed(format!("{} is not valid", self.path.display())))?;
        Ok(Some(Secret::new(stored.refresh_token)))
    }

    /// Written to a sibling file created `0600` and renamed into place, so the
    /// token is never readable by others, even for an instant.
    fn save(&self, token: &Secret) -> Result<(), StoreError> {
        let failed = |error: std::io::Error| StoreError::Failed(error.to_string());
        let directory = self.path.parent().unwrap_or_else(|| Path::new("."));
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(directory)
            .map_err(failed)?;
        let body = serde_json::to_vec(&StoredLogin {
            refresh_token: token.expose().to_owned(),
        })
        .map_err(|error| StoreError::Failed(error.to_string()))?;

        let pending = self.path.with_extension("json.pending");
        let _ = std::fs::remove_file(&pending);
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&pending)
            .map_err(failed)?;
        file.write_all(&body).map_err(failed)?;
        file.sync_all().map_err(failed)?;
        std::fs::rename(&pending, &self.path).map_err(failed)
    }
}

/// The keychain when it works, the file when it does not.
pub struct FallbackStore<K, F> {
    keychain: K,
    file: F,
}

impl<K, F> FallbackStore<K, F> {
    pub fn new(keychain: K, file: F) -> Self {
        Self { keychain, file }
    }
}

impl<K: TokenStore, F: TokenStore> TokenStore for FallbackStore<K, F> {
    fn load(&self) -> Result<Option<Secret>, StoreError> {
        match self.keychain.load() {
            Ok(Some(token)) => Ok(Some(token)),
            Ok(None) | Err(StoreError::Unavailable(_)) => self.file.load(),
            Err(error) => Err(error),
        }
    }

    fn save(&self, token: &Secret) -> Result<(), StoreError> {
        match self.keychain.save(token) {
            Err(StoreError::Unavailable(reason)) => {
                warn!(%reason, "keychain unavailable; keeping the login in a private file instead");
                self.file.save(token)
            }
            other => other,
        }
    }
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt;
    use std::sync::Mutex;

    use super::*;

    #[derive(Default)]
    struct FakeStore {
        token: Mutex<Option<String>>,
        unavailable: bool,
        broken: bool,
    }

    impl FakeStore {
        fn unavailable() -> Self {
            Self {
                unavailable: true,
                ..Self::default()
            }
        }

        fn holding(token: &str) -> Self {
            Self {
                token: Mutex::new(Some(token.to_owned())),
                ..Self::default()
            }
        }

        fn stored(&self) -> Option<String> {
            self.token.lock().unwrap().clone()
        }

        fn check(&self) -> Result<(), StoreError> {
            if self.unavailable {
                return Err(StoreError::Unavailable("no session bus".into()));
            }
            if self.broken {
                return Err(StoreError::Failed("corrupt".into()));
            }
            Ok(())
        }
    }

    impl TokenStore for FakeStore {
        fn load(&self) -> Result<Option<Secret>, StoreError> {
            self.check()?;
            Ok(self.stored().map(Secret::new))
        }

        fn save(&self, token: &Secret) -> Result<(), StoreError> {
            self.check()?;
            *self.token.lock().unwrap() = Some(token.expose().to_owned());
            Ok(())
        }
    }

    fn secret(value: &str) -> Secret {
        Secret::new(value.to_owned())
    }

    #[test]
    fn saves_to_the_keychain_when_it_works() {
        let store = FallbackStore::new(FakeStore::default(), FakeStore::default());
        store.save(&secret("R1")).unwrap();
        assert_eq!(store.keychain.stored().as_deref(), Some("R1"));
        assert_eq!(store.file.stored(), None);
    }

    #[test]
    fn saves_to_the_file_when_the_keychain_is_unavailable() {
        let store = FallbackStore::new(FakeStore::unavailable(), FakeStore::default());
        store.save(&secret("R1")).unwrap();
        assert_eq!(store.file.stored().as_deref(), Some("R1"));
        assert_eq!(store.load().unwrap().unwrap().expose(), "R1");
    }

    #[test]
    fn a_keychain_that_is_merely_empty_falls_through_to_the_file() {
        let store = FallbackStore::new(FakeStore::default(), FakeStore::holding("R-file"));
        assert_eq!(store.load().unwrap().unwrap().expose(), "R-file");
    }

    #[test]
    fn the_keychain_wins_over_the_file() {
        let store = FallbackStore::new(FakeStore::holding("R-key"), FakeStore::holding("R-file"));
        assert_eq!(store.load().unwrap().unwrap().expose(), "R-key");
    }

    #[test]
    fn a_real_keychain_fault_is_not_hidden_by_the_file() {
        let broken = FakeStore {
            broken: true,
            ..FakeStore::default()
        };
        let store = FallbackStore::new(broken, FakeStore::holding("R-file"));
        assert!(matches!(store.load(), Err(StoreError::Failed(_))));
        assert!(matches!(
            store.save(&secret("R1")),
            Err(StoreError::Failed(_))
        ));
        assert_eq!(store.file.stored().as_deref(), Some("R-file"));
    }

    #[test]
    fn nothing_stored_anywhere_is_none() {
        let store = FallbackStore::new(FakeStore::unavailable(), FakeStore::default());
        assert!(store.load().unwrap().is_none());
    }

    #[test]
    fn keyring_errors_that_mean_no_keychain_are_unavailable() {
        let platform = || Box::<dyn std::error::Error + Send + Sync>::from("dbus");
        for error in [
            keyring::Error::NoDefaultStore,
            keyring::Error::PlatformFailure(platform()),
            keyring::Error::NoStorageAccess(platform()),
        ] {
            assert!(matches!(
                classify_keyring_error(error),
                StoreError::Unavailable(_)
            ));
        }
        assert!(matches!(
            classify_keyring_error(keyring::Error::Invalid("a".into(), "b".into())),
            StoreError::Failed(_)
        ));
    }

    #[test]
    fn the_file_is_private_and_round_trips() {
        let directory = tempfile::tempdir().unwrap();
        let store = FileStore::new(directory.path().join("config/tunnel/credentials.json"));
        store.save(&secret("R1")).unwrap();

        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(store.path()), 0o600);
        assert_eq!(mode(store.path().parent().unwrap()), 0o700);
        assert_eq!(store.load().unwrap().unwrap().expose(), "R1");
    }

    #[test]
    fn saving_over_a_loose_file_leaves_it_private() {
        let directory = tempfile::tempdir().unwrap();
        let store = FileStore::new(directory.path().join("credentials.json"));
        std::fs::write(store.path(), "{}").unwrap();
        std::fs::set_permissions(store.path(), std::fs::Permissions::from_mode(0o644)).unwrap();

        store.save(&secret("R2")).unwrap();

        let mode = std::fs::metadata(store.path())
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
        assert!(!store.path().with_extension("json.pending").exists());
    }

    #[test]
    fn a_missing_file_is_nothing_stored_and_a_corrupt_one_is_an_error_without_its_text() {
        let directory = tempfile::tempdir().unwrap();
        let store = FileStore::new(directory.path().join("credentials.json"));
        assert!(store.load().unwrap().is_none());

        std::fs::write(store.path(), "refresh_token=SECRET-TEXT").unwrap();
        let error = store.load().err().unwrap();
        assert!(!error.to_string().contains("SECRET-TEXT"));
    }
}
