//! An in-memory KeyValueStore with an ETag, for the rotation tests.

use std::sync::Mutex;

use loopback_pkce::Secret;
use tunnel_cli::signing_keys::{KeyPut, KeyStore, KeyStoreError, CURRENT, PREVIOUS};

pub const OLD_CURRENT: &str = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
pub const OLD_PREVIOUS: &str = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=";

#[derive(Debug, PartialEq)]
pub enum Call {
    Describe,
    Read(String),
    Update {
        if_match: String,
        slots: Vec<String>,
    },
}

pub struct FakeStore {
    pub etag: Mutex<u32>,
    pub keys: Mutex<[(String, String); 2]>,
    pub calls: Mutex<Vec<Call>>,
    /// Updates answered with a conflict before one is accepted: another
    /// writer changed the store since it was described.
    pub conflicts: Mutex<usize>,
    /// The next update is applied, but the caller sees a conflict: its first
    /// attempt landed and a retry of the same request met the new ETag.
    pub apply_then_conflict: Mutex<bool>,
    pub unavailable: bool,
    pub missing_current: bool,
}

impl FakeStore {
    pub fn seeded(current: &str, previous: &str) -> Self {
        Self {
            etag: Mutex::new(1),
            keys: Mutex::new([
                (CURRENT.to_owned(), current.to_owned()),
                (PREVIOUS.to_owned(), previous.to_owned()),
            ]),
            calls: Mutex::default(),
            conflicts: Mutex::new(0),
            apply_then_conflict: Mutex::new(false),
            unavailable: false,
            missing_current: false,
        }
    }

    pub fn value(&self, slot: &str) -> String {
        let keys = self.keys.lock().unwrap();
        keys.iter()
            .find(|(name, _)| name == slot)
            .unwrap()
            .1
            .clone()
    }

    pub fn calls(&self) -> Vec<Call> {
        std::mem::take(&mut self.calls.lock().unwrap())
    }
}

impl KeyStore for FakeStore {
    async fn describe(&self) -> Result<String, KeyStoreError> {
        self.calls.lock().unwrap().push(Call::Describe);
        if self.unavailable {
            return Err(KeyStoreError::Unavailable("unreachable".to_owned()));
        }
        Ok(format!("etag-{}", self.etag.lock().unwrap()))
    }

    async fn read(&self, slot: &str) -> Result<Secret, KeyStoreError> {
        self.calls.lock().unwrap().push(Call::Read(slot.to_owned()));
        if self.missing_current {
            return Err(KeyStoreError::Missing(slot.to_owned()));
        }
        Ok(Secret::new(self.value(slot)))
    }

    async fn update(&self, if_match: &str, puts: &[KeyPut]) -> Result<(), KeyStoreError> {
        self.calls.lock().unwrap().push(Call::Update {
            if_match: if_match.to_owned(),
            slots: puts.iter().map(|put| put.slot.to_owned()).collect(),
        });
        {
            let mut conflicts = self.conflicts.lock().unwrap();
            if *conflicts > 0 {
                *conflicts -= 1;
                *self.etag.lock().unwrap() += 1;
                return Err(KeyStoreError::Conflict);
            }
        }
        let mut etag = self.etag.lock().unwrap();
        assert_eq!(
            if_match,
            format!("etag-{etag}"),
            "IfMatch is the described ETag"
        );
        *etag += 1;
        let mut keys = self.keys.lock().unwrap();
        for put in puts {
            keys.iter_mut()
                .find(|(name, _)| name == put.slot)
                .unwrap()
                .1 = put.value.expose().to_owned();
        }
        if std::mem::take(&mut *self.apply_then_conflict.lock().unwrap()) {
            return Err(KeyStoreError::Conflict);
        }
        Ok(())
    }
}
