//! Where the refresh token lives between runs: the OS keychain, or a `0600`
//! file under `~/.config/tunnel/` when the keychain cannot be used (spec
//! section 3.1). Only the refresh token is ever stored; ID and access tokens
//! and AWS credentials stay in memory.

use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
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
    /// Removes the stored token; nothing stored is not an error.
    fn forget(&self) -> Result<(), StoreError>;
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

    fn forget(&self) -> Result<(), StoreError> {
        match Self::entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(classify_keyring_error(error)),
        }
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

    /// Written to an exclusive `0600` temporary file in the same directory and
    /// renamed into place, so the token is never readable by others, even for
    /// an instant, and a leftover file from a crash is never reused.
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

        let pending = directory.join(format!(".credentials-{:016x}.tmp", rand::random::<u64>()));
        let written = write_private(&pending, &body, directory)
            .and_then(|()| std::fs::rename(&pending, &self.path));
        if written.is_err() {
            let _ = std::fs::remove_file(&pending);
        }
        written.map_err(failed)
    }

    fn forget(&self) -> Result<(), StoreError> {
        match std::fs::remove_file(&self.path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(StoreError::Failed(error.to_string())),
        }
    }
}

fn write_private(path: &Path, body: &[u8], directory: &Path) -> std::io::Result<()> {
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(body)?;
    file.sync_all()?;
    // A directory that already existed keeps its mode unless it is ours (the
    // file just created tells whose that is) and open to others.
    let directory_metadata = std::fs::metadata(directory)?;
    if directory_metadata.uid() == file.metadata()?.uid() && directory_metadata.mode() & 0o077 != 0
    {
        std::fs::set_permissions(directory, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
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

/// The file exists only while the keychain could not take the latest save, so
/// when it is present it is newer than anything in the keychain.
impl<K: TokenStore, F: TokenStore> TokenStore for FallbackStore<K, F> {
    fn load(&self) -> Result<Option<Secret>, StoreError> {
        if let Some(token) = self.file.load()? {
            return Ok(Some(token));
        }
        match self.keychain.load() {
            Err(StoreError::Unavailable(_)) => Ok(None),
            other => other,
        }
    }

    fn save(&self, token: &Secret) -> Result<(), StoreError> {
        match self.keychain.save(token) {
            // A stale file would win on the next load, so a failure to remove
            // it must not pass silently.
            Ok(()) => self.file.forget(),
            Err(StoreError::Unavailable(reason)) => {
                warn!(%reason, "keychain unavailable; keeping the login in a private file instead");
                self.file.save(token)?;
                // Best effort: a locked keychain cannot be cleaned, which is
                // why `load` prefers the file.
                let _ = self.keychain.forget();
                Ok(())
            }
            Err(error) => Err(error),
        }
    }

    fn forget(&self) -> Result<(), StoreError> {
        let from_file = self.file.forget();
        match self.keychain.forget() {
            Err(StoreError::Unavailable(_)) | Ok(()) => from_file,
            Err(error) => Err(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;

    use super::*;

    #[derive(Default)]
    struct FakeStore {
        token: Mutex<Option<String>>,
        locked: AtomicBool,
        broken: bool,
    }

    impl FakeStore {
        fn locked() -> Self {
            Self {
                locked: AtomicBool::new(true),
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
            if self.locked.load(Ordering::SeqCst) {
                return Err(StoreError::Unavailable("locked".into()));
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

        fn forget(&self) -> Result<(), StoreError> {
            self.check()?;
            *self.token.lock().unwrap() = None;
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
    fn a_keychain_save_removes_the_fallback_file() {
        let store = FallbackStore::new(FakeStore::default(), FakeStore::holding("R-old"));
        store.save(&secret("R2")).unwrap();
        assert_eq!(store.file.stored(), None);
        assert_eq!(store.load().unwrap().unwrap().expose(), "R2");
    }

    #[test]
    fn a_stale_file_that_cannot_be_removed_is_an_error_after_a_keychain_save() {
        struct StuckFile;
        impl TokenStore for StuckFile {
            fn load(&self) -> Result<Option<Secret>, StoreError> {
                Ok(None)
            }
            fn save(&self, _: &Secret) -> Result<(), StoreError> {
                Ok(())
            }
            fn forget(&self) -> Result<(), StoreError> {
                Err(StoreError::Failed("permission denied".into()))
            }
        }
        let store = FallbackStore::new(FakeStore::default(), StuckFile);
        assert!(matches!(
            store.save(&secret("R1")),
            Err(StoreError::Failed(_))
        ));
    }

    #[test]
    fn saves_to_the_file_when_the_keychain_is_unavailable() {
        let store = FallbackStore::new(FakeStore::locked(), FakeStore::default());
        store.save(&secret("R1")).unwrap();
        assert_eq!(store.file.stored().as_deref(), Some("R1"));
        assert_eq!(store.load().unwrap().unwrap().expose(), "R1");
    }

    #[test]
    fn a_login_saved_while_the_keychain_was_locked_beats_the_stale_keychain_entry() {
        let store = FallbackStore::new(FakeStore::holding("R-old"), FakeStore::default());
        store.keychain.locked.store(true, Ordering::SeqCst);
        store.save(&secret("R-new")).unwrap();

        store.keychain.locked.store(false, Ordering::SeqCst);
        assert_eq!(store.keychain.stored().as_deref(), Some("R-old"));
        assert_eq!(store.load().unwrap().unwrap().expose(), "R-new");

        store.save(&secret("R-newest")).unwrap();
        assert_eq!(store.file.stored(), None);
        assert_eq!(store.load().unwrap().unwrap().expose(), "R-newest");
    }

    #[test]
    fn the_keychain_is_used_when_there_is_no_file() {
        let store = FallbackStore::new(FakeStore::holding("R-key"), FakeStore::default());
        assert_eq!(store.load().unwrap().unwrap().expose(), "R-key");
    }

    #[test]
    fn a_real_keychain_fault_is_not_hidden_by_the_file() {
        let broken = FakeStore {
            broken: true,
            ..FakeStore::default()
        };
        let store = FallbackStore::new(broken, FakeStore::default());
        assert!(matches!(store.load(), Err(StoreError::Failed(_))));
        assert!(matches!(
            store.save(&secret("R1")),
            Err(StoreError::Failed(_))
        ));
    }

    #[test]
    fn nothing_stored_anywhere_is_none() {
        let store = FallbackStore::new(FakeStore::locked(), FakeStore::default());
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
        let leftovers: Vec<_> = std::fs::read_dir(directory.path()).unwrap().collect();
        assert_eq!(leftovers.len(), 1, "no temporary file is left behind");
    }

    #[test]
    fn a_config_directory_of_ours_that_is_open_to_others_is_tightened() {
        let directory = tempfile::tempdir().unwrap();
        let config = directory.path().join("tunnel");
        std::fs::create_dir(&config).unwrap();
        std::fs::set_permissions(&config, std::fs::Permissions::from_mode(0o755)).unwrap();

        FileStore::new(config.join("credentials.json"))
            .save(&secret("R"))
            .unwrap();

        let mode = std::fs::metadata(&config).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700);
    }

    #[test]
    fn forgetting_removes_the_file_and_tolerates_its_absence() {
        let directory = tempfile::tempdir().unwrap();
        let store = FileStore::new(directory.path().join("credentials.json"));
        store.forget().unwrap();
        store.save(&secret("R")).unwrap();
        store.forget().unwrap();
        assert!(store.load().unwrap().is_none());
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
