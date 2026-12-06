//! Curve operations with the encodings, defaults and edge cases of `@noble/curves`, for the modules that stand in
//! for it in engine VMs.

use curve25519_dalek::edwards::CompressedEdwardsY;
use curve25519_dalek::scalar::Scalar;
use curve25519_dalek::traits::IsIdentity as _;
use curve25519_dalek::{EdwardsPoint, MontgomeryPoint};
use p256::ecdsa::signature::hazmat::{PrehashSigner as _, PrehashVerifier as _};
use p256::elliptic_curve::sec1::ToSec1Point as _;

use crate::crypto::{HashAlg, hash};
use crate::error::{NodeError, Result};

fn bytes32(b: &[u8], what: &str) -> Result<[u8; 32]> {
    b.try_into().map_err(|_| {
        NodeError::type_error(
            "ERR_INVALID_ARG_VALUE",
            format!(
                "\"{what}\" expected Uint8Array of length 32, got length={}",
                b.len()
            ),
        )
    })
}

pub fn ed25519_public(seed: &[u8]) -> Result<Vec<u8>> {
    let seed = bytes32(seed, "secretKey")?;
    Ok(ed25519_dalek::SigningKey::from_bytes(&seed)
        .verifying_key()
        .to_bytes()
        .to_vec())
}

pub fn ed25519_sign(seed: &[u8], message: &[u8]) -> Result<Vec<u8>> {
    use ed25519_dalek::Signer as _;
    let seed = bytes32(seed, "secretKey")?;
    Ok(ed25519_dalek::SigningKey::from_bytes(&seed)
        .sign(message)
        .to_bytes()
        .to_vec())
}

/// RFC 8032 with the cofactored equation, over the exact signature and key bytes. `zip215` accepts unreduced point
/// encodings; without it encodings must be canonical and a small-order public key is refused.
pub fn ed25519_verify(signature: &[u8], message: &[u8], public: &[u8], zip215: bool) -> bool {
    let (Ok(sig), Ok(a_bytes)) = (
        <&[u8; 64]>::try_from(signature),
        <[u8; 32]>::try_from(public),
    ) else {
        return false;
    };
    let (r_half, s_half) = sig.split_at(32);
    let (Ok(r_bytes), Ok(s_bytes)) = (<[u8; 32]>::try_from(r_half), <[u8; 32]>::try_from(s_half))
    else {
        return false;
    };
    let Some(s) = Option::<Scalar>::from(Scalar::from_canonical_bytes(s_bytes)) else {
        return false;
    };
    let decode = |b: [u8; 32]| {
        let p = CompressedEdwardsY(b).decompress()?;
        (zip215 || p.compress().to_bytes() == b).then_some(p)
    };
    let (Some(a), Some(r)) = (decode(a_bytes), decode(r_bytes)) else {
        return false;
    };
    if !zip215 && a.is_small_order() {
        return false;
    }
    let mut input = Vec::with_capacity(64 + message.len());
    input.extend_from_slice(&r_bytes);
    input.extend_from_slice(&a_bytes);
    input.extend_from_slice(message);
    let Ok(wide) = <[u8; 64]>::try_from(hash(HashAlg::Sha512, &input)) else {
        return false;
    };
    let k = Scalar::from_bytes_mod_order_wide(&wide);
    (r + EdwardsPoint::vartime_double_scalar_mul_basepoint(&k, &a, &-s))
        .mul_by_cofactor()
        .is_identity()
}

/// The X25519 public key of `secret`, or with `public` the shared secret; an all-zero result is refused.
pub fn x25519(secret: &[u8], public: Option<&[u8]>) -> Result<Vec<u8>> {
    let secret = bytes32(secret, "secretKey")?;
    let out = match public {
        None => MontgomeryPoint::mul_base_clamped(secret),
        Some(p) => MontgomeryPoint(bytes32(p, "publicKey")?).mul_clamped(secret),
    }
    .to_bytes();
    if out == [0u8; 32] {
        return Err(NodeError::new(
            "ERR_CRYPTO_OPERATION_FAILED",
            "invalid private or public key received",
        ));
    }
    Ok(out.to_vec())
}

fn p256_secret(secret: &[u8]) -> Result<p256::SecretKey> {
    let secret = bytes32(secret, "secretKey")?;
    if secret == [0u8; 32] {
        return Err(NodeError::new(
            "ERR_CRYPTO_INVALID_KEYLEN",
            "invalid scalar: out of range",
        ));
    }
    p256::SecretKey::from_slice(&secret).map_err(|_| {
        NodeError::new(
            "ERR_CRYPTO_INVALID_KEYLEN",
            "invalid field element: outside of range 0..ORDER",
        )
    })
}

pub fn p256_public(secret: &[u8], compressed: bool) -> Result<Vec<u8>> {
    Ok(p256_secret(secret)?
        .public_key()
        .to_sec1_point(compressed)
        .as_bytes()
        .to_vec())
}

/// RFC 6979 ECDSA, low-S, as 64-byte `r || s`; `prehash` hashes the message with SHA-256, otherwise it is the digest.
pub fn p256_sign(secret: &[u8], message: &[u8], prehash: bool) -> Result<Vec<u8>> {
    let digest = if prehash {
        hash(HashAlg::Sha256, message)
    } else {
        message.to_vec()
    };
    let key = p256::ecdsa::SigningKey::from(p256_secret(secret)?);
    let sig: p256::ecdsa::Signature = key
        .sign_prehash(&digest)
        .map_err(|e| NodeError::new("ERR_CRYPTO_OPERATION_FAILED", e.to_string()))?;
    Ok(sig.normalize_s().to_bytes().to_vec())
}

pub fn p256_verify(
    signature: &[u8],
    message: &[u8],
    public: &[u8],
    prehash: bool,
    low_s: bool,
) -> bool {
    let Ok(sig) = p256::ecdsa::Signature::from_slice(signature) else {
        return false;
    };
    if low_s && sig.normalize_s() != sig {
        return false;
    }
    let Ok(key) = p256::PublicKey::from_sec1_bytes(public) else {
        return false;
    };
    let digest = if prehash {
        hash(HashAlg::Sha256, message)
    } else {
        message.to_vec()
    };
    p256::ecdsa::VerifyingKey::from(key)
        .verify_prehash(&digest, &sig)
        .is_ok()
}
