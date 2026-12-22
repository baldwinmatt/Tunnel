//! Rotation and revocation of the signing keys in the CloudFront KeyValueStore.

use std::sync::Mutex;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use loopback_pkce::Secret;
use rand::rngs::StdRng;
use rand::SeedableRng;
use tunnel_cli::signing_keys::{
    change_keys, Change, KeyPut, KeyStore, KeyStoreError, KeysError, CURRENT, PREVIOUS,
};

const OLD_CURRENT: &str = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const OLD_PREVIOUS: &str = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=";

#[derive(Debug, PartialEq)]
enum Call {
    Describe,
    Read(String),
    Update {
        if_match: String,
        slots: Vec<String>,
    },
}

struct FakeStore {
    etag: Mutex<u32>,
    keys: Mutex<[(String, String); 2]>,
    calls: Mutex<Vec<Call>>,
    /// Updates answered with a conflict before one is accepted: another
    /// writer changed the store since it was described.
    conflicts: Mutex<usize>,
    unavailable: bool,
    missing_current: bool,
}

impl FakeStore {
    fn seeded(current: &str, previous: &str) -> Self {
        Self {
            etag: Mutex::new(1),
            keys: Mutex::new([
                (CURRENT.to_owned(), current.to_owned()),
                (PREVIOUS.to_owned(), previous.to_owned()),
            ]),
            calls: Mutex::default(),
            conflicts: Mutex::new(0),
            unavailable: false,
            missing_current: false,
        }
    }

    fn value(&self, slot: &str) -> String {
        let keys = self.keys.lock().unwrap();
        keys.iter()
            .find(|(name, _)| name == slot)
            .unwrap()
            .1
            .clone()
    }

    fn calls(&self) -> Vec<Call> {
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
        Ok(())
    }
}

fn rng() -> StdRng {
    StdRng::seed_from_u64(7)
}

fn is_valid_key(value: &str) -> bool {
    let Ok(bytes) = STANDARD.decode(value) else {
        return false;
    };
    bytes.len() >= 32 && STANDARD.encode(&bytes) == value
}

#[tokio::test]
async fn revoke_all_replaces_both_slots_in_one_update_after_describing_the_store() {
    let store = FakeStore::seeded(OLD_CURRENT, OLD_PREVIOUS);
    change_keys(&store, Change::RevokeAll, &mut rng())
        .await
        .unwrap();

    assert_eq!(
        store.calls(),
        [
            Call::Describe,
            Call::Update {
                if_match: "etag-1".to_owned(),
                slots: vec![CURRENT.to_owned(), PREVIOUS.to_owned()],
            }
        ]
    );
    let (current, previous) = (store.value(CURRENT), store.value(PREVIOUS));
    assert!(is_valid_key(&current) && is_valid_key(&previous));
    assert_ne!(current, OLD_CURRENT);
    assert_ne!(previous, OLD_PREVIOUS);
    assert_ne!(
        current, previous,
        "no old key survives, and the slots differ"
    );
    assert_ne!(
        previous, OLD_CURRENT,
        "revoking does not keep the old current key"
    );
}

#[tokio::test]
async fn rotate_moves_current_to_previous_and_writes_a_new_current_in_one_update() {
    let store = FakeStore::seeded(OLD_CURRENT, OLD_PREVIOUS);
    change_keys(&store, Change::Rotate, &mut rng())
        .await
        .unwrap();

    assert_eq!(
        store.calls(),
        [
            Call::Describe,
            Call::Read(CURRENT.to_owned()),
            Call::Update {
                if_match: "etag-1".to_owned(),
                slots: vec![CURRENT.to_owned(), PREVIOUS.to_owned()],
            }
        ]
    );
    assert_eq!(store.value(PREVIOUS), OLD_CURRENT);
    assert!(is_valid_key(&store.value(CURRENT)));
    assert_ne!(store.value(CURRENT), OLD_CURRENT);
}

#[tokio::test]
async fn generated_keys_are_thirty_two_random_bytes_in_canonical_base64() {
    let store = FakeStore::seeded(OLD_CURRENT, OLD_PREVIOUS);
    change_keys(&store, Change::RevokeAll, &mut rng())
        .await
        .unwrap();
    for slot in [CURRENT, PREVIOUS] {
        let bytes = STANDARD.decode(store.value(slot)).unwrap();
        assert_eq!(bytes.len(), 32);
    }
}

#[tokio::test]
async fn a_conflicting_update_is_retried_once_after_describing_again() {
    let store = FakeStore::seeded(OLD_CURRENT, OLD_PREVIOUS);
    *store.conflicts.lock().unwrap() = 1;
    change_keys(&store, Change::Rotate, &mut rng())
        .await
        .unwrap();

    let calls = store.calls();
    let describes = calls.iter().filter(|call| **call == Call::Describe).count();
    let updates = calls
        .iter()
        .filter(|call| matches!(call, Call::Update { .. }))
        .count();
    assert_eq!((describes, updates), (2, 2));
    assert!(matches!(&calls[5], Call::Update { if_match, .. } if if_match == "etag-2"));
    assert_eq!(store.value(PREVIOUS), OLD_CURRENT);
}

#[tokio::test]
async fn a_second_conflict_is_reported_and_nothing_is_written() {
    let store = FakeStore::seeded(OLD_CURRENT, OLD_PREVIOUS);
    *store.conflicts.lock().unwrap() = 2;
    let error = change_keys(&store, Change::RevokeAll, &mut rng())
        .await
        .unwrap_err();
    assert!(matches!(error, KeysError::Conflict), "{error:?}");
    assert_eq!(store.value(CURRENT), OLD_CURRENT);
    assert_eq!(store.value(PREVIOUS), OLD_PREVIOUS);
}

#[tokio::test]
async fn rotate_refuses_a_current_key_the_verifiers_would_not_accept() {
    for broken in [
        "",
        "not base64!",
        "AAAA",
        "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB=",
    ] {
        let store = FakeStore::seeded(broken, OLD_PREVIOUS);
        let error = change_keys(&store, Change::Rotate, &mut rng())
            .await
            .unwrap_err();
        assert!(
            matches!(error, KeysError::InvalidCurrent),
            "{broken}: {error:?}"
        );
        assert_eq!(store.value(CURRENT), broken, "nothing was written");
    }
}

#[tokio::test]
async fn revoke_all_does_not_need_a_readable_current_key() {
    let mut store = FakeStore::seeded("garbage", "garbage");
    store.missing_current = true;
    change_keys(&store, Change::RevokeAll, &mut rng())
        .await
        .unwrap();
    assert!(is_valid_key(&store.value(CURRENT)));
}

#[tokio::test]
async fn an_unreachable_store_is_reported_without_writing() {
    let mut store = FakeStore::seeded(OLD_CURRENT, OLD_PREVIOUS);
    store.unavailable = true;
    let error = change_keys(&store, Change::Rotate, &mut rng())
        .await
        .unwrap_err();
    assert!(matches!(
        error,
        KeysError::Store(KeyStoreError::Unavailable(_))
    ));
}

#[tokio::test]
async fn no_error_or_debug_text_carries_a_key() {
    let store = FakeStore::seeded(OLD_CURRENT, OLD_PREVIOUS);
    *store.conflicts.lock().unwrap() = 2;
    let error = change_keys(&store, Change::Rotate, &mut rng())
        .await
        .unwrap_err();
    let shown = format!("{error} {error:?}");
    assert!(
        !shown.contains(OLD_CURRENT) && !shown.contains(OLD_PREVIOUS),
        "{shown}"
    );

    let put = KeyPut {
        slot: CURRENT,
        value: Secret::new("SECRET-KEY".to_owned()),
    };
    assert!(!format!("{put:?}").contains("SECRET-KEY"));
}
