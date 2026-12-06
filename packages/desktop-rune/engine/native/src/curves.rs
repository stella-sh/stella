//! Curve operations with the encodings, defaults and edge cases of `@noble/curves`, for the modules that stand in
//! for it in engine VMs.

use curve25519_dalek::edwards::CompressedEdwardsY;
use curve25519_dalek::scalar::Scalar;
use curve25519_dalek::traits::IsIdentity as _;
use curve25519_dalek::{EdwardsPoint, MontgomeryPoint};
use p256::ecdsa::signature::hazmat::PrehashVerifier as _;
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
pub fn p256_sign(
    secret: &[u8],
    message: &[u8],
    prehash: bool,
    low_s: bool,
    extra_entropy: Option<&[u8]>,
    format: SigFormat,
) -> Result<Vec<u8>> {
    let digest = if prehash {
        hash(HashAlg::Sha256, message)
    } else {
        message.to_vec()
    };
    let secret = p256_secret(secret)?;
    let (sig, recovery) = ecdsa::hazmat::sign_prehashed_rfc6979::<
        p256::NistP256,
        <p256::NistP256 as ecdsa::DigestAlgorithm>::Digest,
    >(
        &secret.to_nonzero_scalar(),
        &digest,
        extra_entropy.unwrap_or_default(),
    );
    let normalized = sig.normalize_s();
    let (sig, recovery) = if low_s && normalized != sig {
        (
            normalized,
            ecdsa::RecoveryId::new(!recovery.is_y_odd(), recovery.is_x_reduced()),
        )
    } else {
        (sig, recovery)
    };
    Ok(match format {
        SigFormat::Compact => sig.to_bytes().to_vec(),
        SigFormat::Der => sig.to_der().as_bytes().to_vec(),
        SigFormat::Recovered => [&[recovery.to_byte()][..], &sig.to_bytes()].concat(),
    })
}

#[derive(Clone, Copy)]
pub enum SigFormat {
    Compact,
    Der,
    Recovered,
}

impl SigFormat {
    pub fn parse(format: &str) -> Result<Self> {
        match format {
            "compact" => Ok(Self::Compact),
            "der" => Ok(Self::Der),
            "recovered" => Ok(Self::Recovered),
            _ => Err(NodeError::new(
                "ERR_INVALID_ARG_VALUE",
                "Signature format must be \"compact\", \"recovered\", or \"der\"",
            )),
        }
    }
}

pub fn p256_verify(
    signature: &[u8],
    message: &[u8],
    public: &[u8],
    prehash: bool,
    low_s: bool,
    format: SigFormat,
) -> bool {
    let (parsed, recovery) = match format {
        SigFormat::Compact => (p256::ecdsa::Signature::from_slice(signature), None),
        SigFormat::Der => (p256::ecdsa::Signature::from_der(signature), None),
        SigFormat::Recovered => {
            let Some((id, rest)) = signature.split_first() else {
                return false;
            };
            let Some(id) = ecdsa::RecoveryId::from_byte(*id) else {
                return false;
            };
            (p256::ecdsa::Signature::from_slice(rest), Some(id))
        }
    };
    let Ok(sig) = parsed else {
        return false;
    };
    if low_s && sig.normalize_s() != sig {
        return false;
    }
    let Some(key) = sec1_public(public) else {
        return false;
    };
    let digest = if prehash {
        hash(HashAlg::Sha256, message)
    } else {
        message.to_vec()
    };
    let key = p256::ecdsa::VerifyingKey::from(key);
    key.verify_prehash(&digest, &sig).is_ok()
        && recovery.is_none_or(|id| {
            p256::ecdsa::VerifyingKey::recover_from_prehash(&digest, &sig, id)
                .is_ok_and(|recovered| recovered == key)
        })
}

/// A P-256 public key in the encodings noble and OpenSSL take: 33-byte compressed (02/03) or 65-byte uncompressed (04).
pub fn sec1_public(point: &[u8]) -> Option<p256::PublicKey> {
    match (point.len(), point.first()) {
        (33, Some(2 | 3)) | (65, Some(4)) => p256::PublicKey::from_sec1_bytes(point).ok(),
        _ => None,
    }
}
