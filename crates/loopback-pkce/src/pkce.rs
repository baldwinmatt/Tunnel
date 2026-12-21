//! PKCE (RFC 7636) with the S256 method, and the `state` parameter.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::{CryptoRng, Rng};
use sha2::{Digest, Sha256};

/// 32 random bytes encode to 43 characters, the RFC's minimum verifier length.
const VERIFIER_BYTES: usize = 32;
const STATE_BYTES: usize = 16;

pub fn generate_verifier(rng: &mut (impl Rng + CryptoRng)) -> String {
    random_token::<VERIFIER_BYTES>(rng)
}

pub fn generate_state(rng: &mut (impl Rng + CryptoRng)) -> String {
    random_token::<STATE_BYTES>(rng)
}

pub fn challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

fn random_token<const BYTES: usize>(rng: &mut (impl Rng + CryptoRng)) -> String {
    let bytes: [u8; BYTES] = rng.random();
    URL_SAFE_NO_PAD.encode(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn challenge_matches_the_rfc_7636_appendix_b_vector() {
        assert_eq!(
            challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn verifier_is_43_unreserved_characters_and_differs_per_call() {
        let first = generate_verifier(&mut rand::rng());
        let second = generate_verifier(&mut rand::rng());
        assert_eq!(first.len(), 43);
        assert!(first
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
        assert_ne!(first, second);
    }

    #[test]
    fn state_is_unpredictable_and_url_safe() {
        let first = generate_state(&mut rand::rng());
        assert_eq!(first.len(), 22);
        assert_ne!(first, generate_state(&mut rand::rng()));
    }
}
