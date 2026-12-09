use std::num::NonZeroU32;
use std::sync::LazyLock;

use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use ring::rand::SecureRandom as _;

use crate::error::{NodeError, Result};
use crate::handles::Handles;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum HashAlg {
    Md5,
    Sha1,
    Sha256,
    Sha384,
    Sha512,
    Blake3,
}

impl HashAlg {
    pub fn parse(name: &str) -> Result<HashAlg> {
        Ok(match name.to_ascii_lowercase().as_str() {
            "md5" => HashAlg::Md5,
            "sha1" | "sha-1" => HashAlg::Sha1,
            "sha256" | "sha-256" => HashAlg::Sha256,
            "sha384" | "sha-384" => HashAlg::Sha384,
            "sha512" | "sha-512" => HashAlg::Sha512,
            "blake3" => HashAlg::Blake3,
            _ => {
                return Err(NodeError::new(
                    "ERR_CRYPTO_INVALID_DIGEST",
                    format!("Invalid digest: {name}"),
                ));
            }
        })
    }
    fn ring(self) -> Option<&'static ring::digest::Algorithm> {
        Some(match self {
            HashAlg::Sha1 => &ring::digest::SHA1_FOR_LEGACY_USE_ONLY,
            HashAlg::Sha256 => &ring::digest::SHA256,
            HashAlg::Sha384 => &ring::digest::SHA384,
            HashAlg::Sha512 => &ring::digest::SHA512,
            HashAlg::Md5 | HashAlg::Blake3 => return None,
        })
    }
    fn hmac(self) -> Option<ring::hmac::Algorithm> {
        Some(match self {
            HashAlg::Sha1 => ring::hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY,
            HashAlg::Sha256 => ring::hmac::HMAC_SHA256,
            HashAlg::Sha384 => ring::hmac::HMAC_SHA384,
            HashAlg::Sha512 => ring::hmac::HMAC_SHA512,
            HashAlg::Md5 | HashAlg::Blake3 => return None,
        })
    }
    pub fn output_len(self) -> usize {
        match self {
            HashAlg::Md5 => 16,
            HashAlg::Sha1 => 20,
            HashAlg::Sha256 | HashAlg::Blake3 => 32,
            HashAlg::Sha384 => 48,
            HashAlg::Sha512 => 64,
        }
    }
}

#[derive(Clone)]
pub enum Hasher {
    Ring(ring::digest::Context),
    Md5(md5::Md5),
    Blake3(Box<blake3::Hasher>),
    Hmac(ring::hmac::Context),
    HmacMd5(hmac::Hmac<md5::Md5>),
}

impl Hasher {
    pub fn new(alg: HashAlg) -> Hasher {
        use md5::Digest as _;
        match alg {
            HashAlg::Md5 => Hasher::Md5(md5::Md5::new()),
            HashAlg::Blake3 => Hasher::Blake3(Box::new(blake3::Hasher::new())),
            _ => Hasher::Ring(ring::digest::Context::new(alg.ring().expect("ring digest"))),
        }
    }
    pub fn hmac(alg: HashAlg, key: &[u8]) -> Result<Hasher> {
        use hmac::KeyInit as _;
        match (alg, alg.hmac()) {
            (_, Some(a)) => Ok(Hasher::Hmac(ring::hmac::Context::with_key(
                &ring::hmac::Key::new(a, key),
            ))),
            (HashAlg::Md5, None) => Ok(Hasher::HmacMd5(
                hmac::Hmac::<md5::Md5>::new_from_slice(key)
                    .map_err(|e| NodeError::new("ERR_CRYPTO_INVALID_KEYLEN", e.to_string()))?,
            )),
            _ => Err(NodeError::new(
                "ERR_CRYPTO_INVALID_DIGEST",
                "Invalid digest: blake3",
            )),
        }
    }
    pub fn update(&mut self, data: &[u8]) {
        match self {
            Hasher::Ring(c) => c.update(data),
            Hasher::Md5(c) => md5::Digest::update(c, data),
            Hasher::Blake3(c) => {
                if data.len() >= 128 * 1024 {
                    c.update_rayon_free(data);
                } else {
                    c.update(data);
                }
            }
            Hasher::Hmac(c) => c.update(data),
            Hasher::HmacMd5(c) => hmac::Mac::update(c, data),
        }
    }
    pub fn finish(self) -> Vec<u8> {
        match self {
            Hasher::Ring(c) => c.finish().as_ref().to_vec(),
            Hasher::Md5(c) => md5::Digest::finalize(c).to_vec(),
            Hasher::Blake3(c) => c.finalize().as_bytes().to_vec(),
            Hasher::Hmac(c) => c.sign().as_ref().to_vec(),
            Hasher::HmacMd5(c) => hmac::Mac::finalize(c).into_bytes().to_vec(),
        }
    }
}

trait Blake3Ext {
    fn update_rayon_free(&mut self, data: &[u8]);
}
impl Blake3Ext for blake3::Hasher {
    fn update_rayon_free(&mut self, data: &[u8]) {
        self.update(data);
    }
}

pub fn hash(alg: HashAlg, data: &[u8]) -> Vec<u8> {
    match alg.ring() {
        Some(a) => ring::digest::digest(a, data).as_ref().to_vec(),
        None => {
            let mut h = Hasher::new(alg);
            h.update(data);
            h.finish()
        }
    }
}

pub static HASHERS: LazyLock<Handles<Hasher>> = LazyLock::new(Handles::default);

pub fn hash_create(alg: HashAlg) -> u32 {
    HASHERS.insert(Hasher::new(alg))
}
pub fn hmac_create(alg: HashAlg, key: &[u8]) -> Result<u32> {
    Ok(HASHERS.insert(Hasher::hmac(alg, key)?))
}
fn gone() -> NodeError {
    NodeError::new("ERR_CRYPTO_HASH_FINALIZED", "Digest already called")
}
pub fn hash_update(h: u32, data: &[u8]) -> Result<()> {
    HASHERS.with(h, |x| x.update(data)).ok_or_else(gone)
}
/// Drops (zeroizing secrets) every key and hasher `owner` (a VM's natives) left behind.
pub fn reset_owner(owner: u32) {
    drop(HASHERS.drain_owner(owner));
    drop(KEYS.drain_owner(owner));
}

pub fn hash_digest(h: u32) -> Result<Vec<u8>> {
    HASHERS.remove(h).map(Hasher::finish).ok_or_else(gone)
}
pub fn hash_copy(h: u32) -> Result<u32> {
    let copy = HASHERS.with(h, |x| x.clone()).ok_or_else(gone)?;
    Ok(HASHERS.insert(copy))
}

pub fn fill_random(target: &mut [u8]) -> Result<()> {
    ring::rand::SystemRandom::new()
        .fill(target)
        .map_err(|_| NodeError::new("ERR_CRYPTO_OPERATION_FAILED", "random source failed"))
}
fn random<const N: usize>() -> Result<[u8; N]> {
    let mut b = [0u8; N];
    fill_random(&mut b)?;
    Ok(b)
}

pub fn pbkdf2(
    password: &[u8],
    salt: &[u8],
    iterations: u32,
    length: usize,
    digest: HashAlg,
) -> Result<Vec<u8>> {
    let iterations = NonZeroU32::new(iterations).ok_or_else(|| NodeError::range_error("ERR_OUT_OF_RANGE", "The value of \"iterations\" is out of range. It must be >= 1 && <= 2147483647. Received 0"))?;
    let alg = match digest {
        HashAlg::Sha1 => ring::pbkdf2::PBKDF2_HMAC_SHA1,
        HashAlg::Sha256 => ring::pbkdf2::PBKDF2_HMAC_SHA256,
        HashAlg::Sha384 => ring::pbkdf2::PBKDF2_HMAC_SHA384,
        HashAlg::Sha512 => ring::pbkdf2::PBKDF2_HMAC_SHA512,
        _ => {
            return Err(NodeError::new(
                "ERR_CRYPTO_INVALID_DIGEST",
                "Invalid digest for pbkdf2",
            ));
        }
    };
    let mut out = vec![0u8; length];
    if length > 0 {
        ring::pbkdf2::derive(alg, iterations, salt, password, &mut out);
    }
    Ok(out)
}

struct Len(usize);
impl ring::hkdf::KeyType for Len {
    fn len(&self) -> usize {
        self.0
    }
}

pub fn hkdf(
    digest: HashAlg,
    ikm: &[u8],
    salt: &[u8],
    info: &[u8],
    length: usize,
) -> Result<Vec<u8>> {
    let alg = match digest {
        HashAlg::Sha1 => ring::hkdf::HKDF_SHA1_FOR_LEGACY_USE_ONLY,
        HashAlg::Sha256 => ring::hkdf::HKDF_SHA256,
        HashAlg::Sha384 => ring::hkdf::HKDF_SHA384,
        HashAlg::Sha512 => ring::hkdf::HKDF_SHA512,
        _ => {
            return Err(NodeError::new(
                "ERR_CRYPTO_INVALID_DIGEST",
                "Invalid digest for hkdf",
            ));
        }
    };
    if length > 255 * digest.output_len() {
        return Err(NodeError::range_error(
            "ERR_CRYPTO_INVALID_KEYLEN",
            "Invalid key length",
        ));
    }
    let prk = ring::hkdf::Salt::new(alg, salt).extract(ikm);
    let info = [info];
    let okm = prk
        .expand(&info, Len(length))
        .map_err(|_| NodeError::range_error("ERR_CRYPTO_INVALID_KEYLEN", "Invalid key length"))?;
    let mut out = vec![0u8; length];
    okm.fill(&mut out)
        .map_err(|_| NodeError::range_error("ERR_CRYPTO_INVALID_KEYLEN", "Invalid key length"))?;
    Ok(out)
}

pub struct CipherOut {
    pub data: Vec<u8>,
    pub tag: Option<Vec<u8>>,
}

fn invalid_key() -> NodeError {
    NodeError::range_error("ERR_CRYPTO_INVALID_KEYLEN", "Invalid key length")
}
fn invalid_iv() -> NodeError {
    NodeError::type_error("ERR_CRYPTO_INVALID_IV", "Invalid initialization vector")
}
fn auth_failed() -> NodeError {
    NodeError::new(
        "ERR_CRYPTO_OPERATION_FAILED",
        "Unsupported state or unable to authenticate data",
    )
}

#[allow(clippy::too_many_arguments)]
pub fn cipher(
    algorithm: &str,
    encrypt: bool,
    key: &[u8],
    iv: &[u8],
    data: &[u8],
    aad: Option<&[u8]>,
    tag: Option<&[u8]>,
    padding: bool,
) -> Result<CipherOut> {
    match algorithm.to_ascii_lowercase().as_str() {
        a @ ("aes-128-gcm" | "aes-256-gcm" | "chacha20-poly1305")
            if a == "chacha20-poly1305" || iv.len() == 12 =>
        {
            let (alg, key_len) = match a {
                "aes-128-gcm" => (&ring::aead::AES_128_GCM, 16),
                "aes-256-gcm" => (&ring::aead::AES_256_GCM, 32),
                _ => (&ring::aead::CHACHA20_POLY1305, 32),
            };
            if key.len() != key_len {
                return Err(invalid_key());
            }
            let nonce =
                ring::aead::Nonce::try_assume_unique_for_key(iv).map_err(|_| invalid_iv())?;
            let key = ring::aead::LessSafeKey::new(
                ring::aead::UnboundKey::new(alg, key).map_err(|_| invalid_key())?,
            );
            let aad = ring::aead::Aad::from(aad.unwrap_or_default());
            let mut buf = data.to_vec();
            if encrypt {
                let t = key
                    .seal_in_place_separate_tag(nonce, aad, &mut buf)
                    .map_err(|_| auth_failed())?;
                Ok(CipherOut {
                    data: buf,
                    tag: Some(t.as_ref().to_vec()),
                })
            } else {
                let tag = tag.filter(|t| t.len() == 16).ok_or_else(auth_failed)?;
                buf.extend_from_slice(tag);
                let n = key
                    .open_in_place(nonce, aad, &mut buf)
                    .map_err(|_| auth_failed())?
                    .len();
                buf.truncate(n);
                Ok(CipherOut {
                    data: buf,
                    tag: None,
                })
            }
        }
        "aes-128-gcm" => gcm::<aes::Aes128>(encrypt, key, iv, data, aad, tag),
        "aes-192-gcm" => gcm::<aes::Aes192>(encrypt, key, iv, data, aad, tag),
        "aes-256-gcm" => gcm::<aes::Aes256>(encrypt, key, iv, data, aad, tag),
        "aes-128-cbc" => cbc::<aes::Aes128>(encrypt, key, iv, data, padding),
        "aes-192-cbc" => cbc::<aes::Aes192>(encrypt, key, iv, data, padding),
        "aes-256-cbc" => cbc::<aes::Aes256>(encrypt, key, iv, data, padding),
        other => Err(NodeError::new(
            "ERR_CRYPTO_UNKNOWN_CIPHER",
            format!("Unknown cipher: {other}"),
        )),
    }
}

/// GCM for the key sizes and IV lengths ring's AEAD doesn't take (AES-192, IVs other than 96 bits; NIST SP 800-38D §7.1).
fn gcm<C>(
    encrypt: bool,
    key: &[u8],
    iv: &[u8],
    data: &[u8],
    aad: Option<&[u8]>,
    tag: Option<&[u8]>,
) -> Result<CipherOut>
where
    C: aes::cipher::KeyInit
        + aes::cipher::BlockEncrypt
        + aes::cipher::BlockSizeUser<BlockSize = aes::cipher::consts::U16>,
{
    use ghash::universal_hash::{KeyInit as _, UniversalHash as _};
    let cipher = C::new_from_slice(key).map_err(|_| invalid_key())?;
    if iv.is_empty() {
        return Err(invalid_iv());
    }
    let mut h = aes::Block::default();
    cipher.encrypt_block(&mut h);
    let lengths = |a: usize, b: usize| {
        let mut block = [0u8; 16];
        block[..8].copy_from_slice(&(a as u64 * 8).to_be_bytes());
        block[8..].copy_from_slice(&(b as u64 * 8).to_be_bytes());
        block
    };
    let mut j0 = aes::Block::default();
    if iv.len() == 12 {
        j0[..12].copy_from_slice(iv);
        j0[15] = 1;
    } else {
        let mut g = ghash::GHash::new(&h);
        g.update_padded(iv);
        g.update_padded(&lengths(0, iv.len()));
        j0 = g.finalize();
    }
    let tag_of = |cipher_text: &[u8]| {
        let aad = aad.unwrap_or_default();
        let mut g = ghash::GHash::new(&h);
        g.update_padded(aad);
        g.update_padded(cipher_text);
        g.update_padded(&lengths(aad.len(), cipher_text.len()));
        let mut mask = j0;
        cipher.encrypt_block(&mut mask);
        let mut tag = g.finalize();
        for (t, m) in tag.iter_mut().zip(mask) {
            *t ^= m;
        }
        tag
    };
    let ctr = |input: &[u8]| {
        let mut counter = j0;
        let mut out = input.to_vec();
        for chunk in out.chunks_mut(16) {
            let n =
                u32::from_be_bytes(counter[12..].try_into().unwrap_or_default()).wrapping_add(1);
            counter[12..].copy_from_slice(&n.to_be_bytes());
            let mut stream = counter;
            cipher.encrypt_block(&mut stream);
            for (b, s) in chunk.iter_mut().zip(stream) {
                *b ^= s;
            }
        }
        out
    };
    if encrypt {
        let out = ctr(data);
        let tag = tag_of(&out).to_vec();
        Ok(CipherOut {
            data: out,
            tag: Some(tag),
        })
    } else {
        let passed = tag.filter(|t| t.len() == 16).ok_or_else(auth_failed)?;
        let expected = tag_of(data);
        let diff = expected
            .iter()
            .zip(passed)
            .fold(0u8, |acc, (a, b)| acc | (a ^ b));
        if std::hint::black_box(diff) != 0 {
            return Err(auth_failed());
        }
        Ok(CipherOut {
            data: ctr(data),
            tag: None,
        })
    }
}

fn cbc<C>(encrypt: bool, key: &[u8], iv: &[u8], data: &[u8], padding: bool) -> Result<CipherOut>
where
    C: aes::cipher::KeyInit
        + aes::cipher::BlockEncrypt
        + aes::cipher::BlockDecrypt
        + aes::cipher::BlockSizeUser<BlockSize = aes::cipher::consts::U16>,
{
    let cipher = C::new_from_slice(key).map_err(|_| invalid_key())?;
    let mut prev: [u8; 16] = iv.try_into().map_err(|_| invalid_iv())?;
    if encrypt {
        let pad = if padding { 16 - data.len() % 16 } else { 0 };
        if !padding && !data.len().is_multiple_of(16) {
            return Err(NodeError::new(
                "ERR_CRYPTO_OPERATION_FAILED",
                "wrong final block length",
            ));
        }
        let mut out = Vec::with_capacity(data.len() + pad);
        out.extend_from_slice(data);
        out.resize(data.len() + pad, pad as u8);
        for chunk in out.as_chunks_mut::<16>().0 {
            for (b, p) in chunk.iter_mut().zip(prev) {
                *b ^= p;
            }
            cipher.encrypt_block(aes::Block::from_mut_slice(chunk));
            prev.copy_from_slice(chunk);
        }
        Ok(CipherOut {
            data: out,
            tag: None,
        })
    } else {
        if !data.len().is_multiple_of(16) || (padding && data.is_empty()) {
            return Err(NodeError::new(
                "ERR_CRYPTO_OPERATION_FAILED",
                "wrong final block length",
            ));
        }
        let mut out = data.to_vec();
        for chunk in out.as_chunks_mut::<16>().0 {
            let cur: [u8; 16] = *chunk;
            cipher.decrypt_block(aes::Block::from_mut_slice(chunk));
            for (b, p) in chunk.iter_mut().zip(prev) {
                *b ^= p;
            }
            prev = cur;
        }
        if padding {
            let pad = *out.last().unwrap_or(&0) as usize;
            if pad == 0 || pad > 16 || out[out.len() - pad..].iter().any(|&b| b as usize != pad) {
                return Err(NodeError::new("ERR_CRYPTO_OPERATION_FAILED", "bad decrypt"));
            }
            out.truncate(out.len() - pad);
        }
        Ok(CipherOut {
            data: out,
            tag: None,
        })
    }
}

#[derive(Clone)]
pub enum Key {
    Secret(Vec<u8>),
    Ed25519 {
        seed: Option<[u8; 32]>,
        public: [u8; 32],
    },
    X25519 {
        secret: Option<[u8; 32]>,
        public: [u8; 32],
    },
    P256 {
        secret: Option<p256::SecretKey>,
        public: p256::PublicKey,
    },
    RsaPublic {
        n: Vec<u8>,
        e: Vec<u8>,
    },
}

impl Drop for Key {
    fn drop(&mut self) {
        use zeroize::Zeroize as _;
        match self {
            Key::Secret(bytes) => bytes.zeroize(),
            Key::Ed25519 {
                seed: Some(seed), ..
            } => seed.zeroize(),
            Key::X25519 {
                secret: Some(secret),
                ..
            } => secret.zeroize(),
            _ => {}
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum KeyFormat {
    Pem,
    Der,
    Jwk,
    Raw,
    Spki,
    Pkcs8,
}

impl KeyFormat {
    pub fn parse(s: &str) -> Result<KeyFormat> {
        Ok(match s {
            "pem" => KeyFormat::Pem,
            "der" => KeyFormat::Der,
            "jwk" => KeyFormat::Jwk,
            "raw" => KeyFormat::Raw,
            "spki" => KeyFormat::Spki,
            "pkcs8" => KeyFormat::Pkcs8,
            _ => {
                return Err(NodeError::type_error(
                    "ERR_INVALID_ARG_VALUE",
                    format!("The property 'options.format' is invalid. Received '{s}'"),
                ));
            }
        })
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum KeyKind {
    Public,
    Private,
    Secret,
}

impl KeyKind {
    pub fn parse(s: &str) -> Result<KeyKind> {
        Ok(match s {
            "public" => KeyKind::Public,
            "private" => KeyKind::Private,
            "secret" => KeyKind::Secret,
            _ => {
                return Err(NodeError::type_error(
                    "ERR_INVALID_ARG_VALUE",
                    format!("Invalid key kind: {s}"),
                ));
            }
        })
    }
}

pub enum Exported {
    Bytes(Vec<u8>),
    Text(String),
}

pub struct KeyInfo {
    pub kind: &'static str,
    pub asymmetric_key_type: Option<&'static str>,
    pub named_curve: Option<&'static str>,
    pub modulus_bits: Option<u32>,
    pub size: usize,
}

pub static KEYS: LazyLock<Handles<Key>> = LazyLock::new(Handles::default);

const OID_ED25519: &[u8] = &[0x2b, 0x65, 0x70];
const OID_X25519: &[u8] = &[0x2b, 0x65, 0x6e];
const OID_EC: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01];
const OID_P256: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07];
const OID_RSA: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01];

fn bad_key(what: &str) -> NodeError {
    NodeError::new(
        "ERR_OSSL_UNSUPPORTED",
        format!("error:1E08010C:DECODER routines::unsupported ({what})"),
    )
}

impl Key {
    fn is_private(&self) -> bool {
        match self {
            Key::Secret(_) => false,
            Key::Ed25519 { seed, .. } => seed.is_some(),
            Key::X25519 { secret, .. } => secret.is_some(),
            Key::P256 { secret, .. } => secret.is_some(),
            Key::RsaPublic { .. } => false,
        }
    }
    pub fn info(&self) -> KeyInfo {
        let (kind, t, c, size) = match self {
            Key::Secret(b) => ("secret", None, None, b.len()),
            Key::Ed25519 { .. } => ("", Some("ed25519"), None, 0),
            Key::X25519 { .. } => ("", Some("x25519"), None, 0),
            Key::P256 { .. } => ("", Some("ec"), Some("prime256v1"), 0),
            Key::RsaPublic { .. } => ("", Some("rsa"), None, 0),
        };
        let modulus_bits = match self {
            Key::RsaPublic { n, .. } => n
                .first()
                .map(|&top| (n.len() as u32 - 1) * 8 + (8 - top.leading_zeros())),
            _ => None,
        };
        let kind = if kind == "secret" {
            kind
        } else if self.is_private() {
            "private"
        } else {
            "public"
        };
        KeyInfo {
            kind,
            asymmetric_key_type: t,
            named_curve: c,
            modulus_bits,
            size,
        }
    }
    pub fn public(&self) -> Result<Key> {
        Ok(match self {
            Key::Secret(_) => {
                return Err(NodeError::type_error(
                    "ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE",
                    "Invalid key object type secret, expected private.",
                ));
            }
            Key::Ed25519 { public, .. } => Key::Ed25519 {
                seed: None,
                public: *public,
            },
            Key::X25519 { public, .. } => Key::X25519 {
                secret: None,
                public: *public,
            },
            Key::P256 { public, .. } => Key::P256 {
                secret: None,
                public: *public,
            },
            Key::RsaPublic { .. } => self.clone(),
        })
    }
    fn ed25519(seed: [u8; 32]) -> Key {
        let public = ed25519_dalek::SigningKey::from_bytes(&seed)
            .verifying_key()
            .to_bytes();
        Key::Ed25519 {
            seed: Some(seed),
            public,
        }
    }
    fn x25519(secret: [u8; 32]) -> Key {
        let public = curve25519_dalek::MontgomeryPoint::mul_base_clamped(secret).to_bytes();
        Key::X25519 {
            secret: Some(secret),
            public,
        }
    }
    fn p256_secret(d: &[u8]) -> Result<Key> {
        let secret = p256::SecretKey::from_slice(d).map_err(|_| bad_key("ec private key"))?;
        let public = secret.public_key();
        Ok(Key::P256 {
            secret: Some(secret),
            public,
        })
    }
    fn p256_public(point: &[u8]) -> Result<Key> {
        let public = crate::curves::sec1_public(point).ok_or_else(|| bad_key("ec point"))?;
        Ok(Key::P256 {
            secret: None,
            public,
        })
    }

    pub fn import(
        format: KeyFormat,
        kind: KeyKind,
        data: &[u8],
        algorithm: Option<&str>,
    ) -> Result<Key> {
        if kind == KeyKind::Secret {
            return match format {
                KeyFormat::Jwk => {
                    let v: serde_json::Value = serde_json::from_slice(data)
                        .map_err(|e| NodeError::new("ERR_CRYPTO_INVALID_JWK", e.to_string()))?;
                    Ok(Key::Secret(b64url(v.get("k"))?))
                }
                _ => Ok(Key::Secret(data.to_vec())),
            };
        }
        match format {
            KeyFormat::Pem => {
                let text = std::str::from_utf8(data).map_err(|_| bad_key("pem"))?;
                let (label, der) = pem_decode(text)?;
                match label.as_str() {
                    "PUBLIC KEY" => Key::from_spki(&der).and_then(|k| {
                        if kind == KeyKind::Private {
                            Err(bad_key("expected a private key"))
                        } else {
                            Ok(k)
                        }
                    }),
                    "PRIVATE KEY" => Key::from_pkcs8(&der).and_then(|k| {
                        if kind == KeyKind::Public {
                            k.public()
                        } else {
                            Ok(k)
                        }
                    }),
                    "RSA PUBLIC KEY" if kind != KeyKind::Private => Key::rsa_pkcs1(&der),
                    "EC PRIVATE KEY" => Key::from_sec1(&der, None).and_then(|k| {
                        if kind == KeyKind::Public {
                            k.public()
                        } else {
                            Ok(k)
                        }
                    }),
                    _ => Err(bad_key("pem label")),
                }
            }
            KeyFormat::Spki => Key::from_spki(data),
            KeyFormat::Pkcs8 => Key::from_pkcs8(data).and_then(|k| {
                if kind == KeyKind::Public {
                    k.public()
                } else {
                    Ok(k)
                }
            }),
            KeyFormat::Der => match kind {
                KeyKind::Public => Key::from_spki(data),
                _ => Key::from_pkcs8(data),
            },
            KeyFormat::Raw => {
                let alg = algorithm.unwrap_or_default().to_ascii_uppercase();
                let arr = |d: &[u8]| -> Result<[u8; 32]> {
                    d.try_into().map_err(|_| {
                        NodeError::new("ERR_CRYPTO_INVALID_KEYLEN", "Invalid key length")
                    })
                };
                match (alg.as_str(), kind) {
                    ("ED25519", KeyKind::Public) => Ok(Key::Ed25519 {
                        seed: None,
                        public: arr(data)?,
                    }),
                    ("ED25519", _) => Ok(Key::ed25519(arr(data)?)),
                    ("X25519", KeyKind::Public) => Ok(Key::X25519 {
                        secret: None,
                        public: arr(data)?,
                    }),
                    ("X25519", _) => Ok(Key::x25519(arr(data)?)),
                    ("P-256" | "ECDSA" | "ECDH", KeyKind::Public) => Key::p256_public(data),
                    ("P-256" | "ECDSA" | "ECDH", _) => Key::p256_secret(data),
                    _ => Err(NodeError::new(
                        "ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE",
                        format!("Unsupported raw key algorithm: {alg}"),
                    )),
                }
            }
            KeyFormat::Jwk => {
                let v: serde_json::Value = serde_json::from_slice(data)
                    .map_err(|e| NodeError::new("ERR_CRYPTO_INVALID_JWK", e.to_string()))?;
                let field = |k: &str| v.get(k).and_then(|x| x.as_str()).unwrap_or_default();
                let private = kind != KeyKind::Public && v.get("d").is_some();
                let key = match (field("kty"), field("crv")) {
                    ("OKP", "Ed25519") => match private {
                        true => Key::ed25519(arr32(&b64url(v.get("d"))?)?),
                        false => Key::Ed25519 {
                            seed: None,
                            public: arr32(&b64url(v.get("x"))?)?,
                        },
                    },
                    ("OKP", "X25519") => match private {
                        true => Key::x25519(arr32(&b64url(v.get("d"))?)?),
                        false => Key::X25519 {
                            secret: None,
                            public: arr32(&b64url(v.get("x"))?)?,
                        },
                    },
                    ("EC", "P-256") => match private {
                        true => Key::p256_secret(&b64url(v.get("d"))?)?,
                        false => {
                            let mut point = vec![4u8];
                            point.extend(b64url(v.get("x"))?);
                            point.extend(b64url(v.get("y"))?);
                            Key::p256_public(&point)?
                        }
                    },
                    ("RSA", _) if !private => Key::rsa(b64url(v.get("n"))?, b64url(v.get("e"))?)?,
                    ("oct", _) => Key::Secret(b64url(v.get("k"))?),
                    (kty, crv) => {
                        return Err(NodeError::new(
                            "ERR_CRYPTO_INVALID_JWK",
                            format!("Unsupported JWK key type {kty} {crv}"),
                        ));
                    }
                };
                Ok(key)
            }
        }
    }

    fn rsa(n: Vec<u8>, e: Vec<u8>) -> Result<Key> {
        let strip = |mut v: Vec<u8>| {
            let lead = v.iter().take_while(|&&b| b == 0).count();
            v.drain(..lead);
            v
        };
        let (n, e) = (strip(n), strip(e));
        if n.len() < 128 || e.is_empty() {
            return Err(bad_key("rsa key"));
        }
        Ok(Key::RsaPublic { n, e })
    }

    fn rsa_pkcs1(der: &[u8]) -> Result<Key> {
        let mut seq = Der::new(der).seq()?;
        let n = seq.tlv(0x02)?.to_vec();
        let e = seq.tlv(0x02)?.to_vec();
        Key::rsa(n, e)
    }

    fn from_spki(der: &[u8]) -> Result<Key> {
        let mut r = Der::new(der);
        let mut seq = r.seq()?;
        let mut alg = seq.seq()?;
        let oid = alg.tlv(0x06)?;
        let bits = seq.tlv(0x03)?;
        let bits = bits.get(1..).ok_or_else(|| bad_key("spki bits"))?;
        match oid {
            OID_ED25519 => Ok(Key::Ed25519 {
                seed: None,
                public: arr32(bits)?,
            }),
            OID_X25519 => Ok(Key::X25519 {
                secret: None,
                public: arr32(bits)?,
            }),
            OID_EC => {
                let curve = alg.tlv(0x06)?;
                if curve != OID_P256 {
                    return Err(bad_key("ec curve"));
                }
                Key::p256_public(bits)
            }
            OID_RSA => Key::rsa_pkcs1(bits),
            _ => Err(bad_key("spki algorithm")),
        }
    }

    fn from_pkcs8(der: &[u8]) -> Result<Key> {
        let mut r = Der::new(der);
        let mut seq = r.seq()?;
        seq.tlv(0x02)?;
        let mut alg = seq.seq()?;
        let oid = alg.tlv(0x06)?;
        let inner = seq.tlv(0x04)?;
        match oid {
            OID_ED25519 | OID_X25519 => {
                let raw = Der::new(inner).tlv(0x04)?;
                let raw = arr32(raw)?;
                Ok(if oid == OID_ED25519 {
                    Key::ed25519(raw)
                } else {
                    Key::x25519(raw)
                })
            }
            OID_EC => {
                let curve = alg.tlv(0x06).ok();
                Key::from_sec1(inner, curve)
            }
            _ => Err(bad_key("pkcs8 algorithm")),
        }
    }

    fn from_sec1(der: &[u8], curve: Option<&[u8]>) -> Result<Key> {
        let mut r = Der::new(der);
        let mut seq = r.seq()?;
        seq.tlv(0x02)?;
        let d = seq.tlv(0x04)?;
        let mut curve = curve.map(<[u8]>::to_vec);
        while !seq.done() {
            let (tag, body) = seq.any()?;
            if tag == 0xa0 {
                curve = Some(Der::new(body).tlv(0x06)?.to_vec());
            }
        }
        if curve.as_deref().is_some_and(|c| c != OID_P256) {
            return Err(bad_key("ec curve"));
        }
        Key::p256_secret(d)
    }

    fn spki(&self) -> Result<Vec<u8>> {
        Ok(match self {
            Key::Ed25519 { public, .. } => [
                &[
                    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
                ][..],
                public,
            ]
            .concat(),
            Key::X25519 { public, .. } => [
                &[
                    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x03, 0x21, 0x00,
                ][..],
                public,
            ]
            .concat(),
            Key::P256 { public, .. } => {
                let point = sec1(public);
                [
                    &[
                        0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02,
                        0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03,
                        0x42, 0x00,
                    ][..],
                    &point,
                ]
                .concat()
            }
            Key::RsaPublic { n, e } => {
                let int = |v: &[u8]| {
                    let mut body = Vec::with_capacity(v.len() + 1);
                    if v.first().is_some_and(|&b| b & 0x80 != 0) {
                        body.push(0);
                    }
                    body.extend_from_slice(v);
                    der_tlv(0x02, &body)
                };
                let pkcs1 = der_tlv(0x30, &[int(n), int(e)].concat());
                let mut bits = vec![0u8];
                bits.extend(pkcs1);
                let alg = der_tlv(0x30, &[der_tlv(0x06, OID_RSA), vec![0x05, 0x00]].concat());
                der_tlv(0x30, &[alg, der_tlv(0x03, &bits)].concat())
            }
            Key::Secret(_) => return Err(secret_export()),
        })
    }

    fn pkcs8(&self) -> Result<Vec<u8>> {
        Ok(match self {
            Key::Ed25519 {
                seed: Some(seed), ..
            } => [
                &[
                    0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04,
                    0x22, 0x04, 0x20,
                ][..],
                seed,
            ]
            .concat(),
            Key::X25519 {
                secret: Some(s), ..
            } => [
                &[
                    0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04,
                    0x22, 0x04, 0x20,
                ][..],
                s,
            ]
            .concat(),
            Key::P256 {
                secret: Some(s),
                public,
            } => {
                let point = sec1(public);
                let d = s.to_bytes();
                [
                    &[
                        0x30, 0x81, 0x87, 0x02, 0x01, 0x00, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86,
                        0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d,
                        0x03, 0x01, 0x07, 0x04, 0x6d, 0x30, 0x6b, 0x02, 0x01, 0x01, 0x04, 0x20,
                    ][..],
                    d.as_slice(),
                    &[0xa1, 0x44, 0x03, 0x42, 0x00],
                    &point,
                ]
                .concat()
            }
            Key::Secret(_) => return Err(secret_export()),
            _ => {
                return Err(NodeError::type_error(
                    "ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE",
                    "Invalid key object type public, expected private.",
                ));
            }
        })
    }

    pub fn export(&self, format: KeyFormat) -> Result<Exported> {
        let private = self.is_private();
        Ok(match format {
            KeyFormat::Raw => Exported::Bytes(match self {
                Key::Secret(b) => b.clone(),
                Key::Ed25519 { public, .. } | Key::X25519 { public, .. } => public.to_vec(),
                Key::P256 { public, .. } => sec1(public),
                Key::RsaPublic { .. } => return Err(bad_key("raw export of an rsa key")),
            }),
            KeyFormat::Spki => Exported::Bytes(self.spki()?),
            KeyFormat::Pkcs8 => Exported::Bytes(self.pkcs8()?),
            KeyFormat::Der => Exported::Bytes(if private { self.pkcs8()? } else { self.spki()? }),
            KeyFormat::Pem => Exported::Text(if private {
                pem_encode("PRIVATE KEY", &self.pkcs8()?)
            } else {
                pem_encode("PUBLIC KEY", &self.spki()?)
            }),
            KeyFormat::Jwk => Exported::Text(self.jwk()),
        })
    }

    fn jwk(&self) -> String {
        let e = |b: &[u8]| URL_SAFE_NO_PAD.encode(b);
        match self {
            Key::Secret(b) => format!("{{\"kty\":\"oct\",\"k\":\"{}\"}}", e(b)),
            Key::RsaPublic { n, e: exp } => format!(
                "{{\"kty\":\"RSA\",\"n\":\"{}\",\"e\":\"{}\"}}",
                e(n),
                e(exp)
            ),
            Key::Ed25519 {
                seed: Some(s),
                public,
            } => format!(
                "{{\"kty\":\"OKP\",\"crv\":\"Ed25519\",\"x\":\"{}\",\"d\":\"{}\"}}",
                e(public),
                e(s)
            ),
            Key::Ed25519 { public, .. } => format!(
                "{{\"kty\":\"OKP\",\"crv\":\"Ed25519\",\"x\":\"{}\"}}",
                e(public)
            ),
            Key::X25519 {
                secret: Some(s),
                public,
            } => format!(
                "{{\"kty\":\"OKP\",\"crv\":\"X25519\",\"x\":\"{}\",\"d\":\"{}\"}}",
                e(public),
                e(s)
            ),
            Key::X25519 { public, .. } => format!(
                "{{\"kty\":\"OKP\",\"crv\":\"X25519\",\"x\":\"{}\"}}",
                e(public)
            ),
            Key::P256 { secret, public } => {
                let point = sec1(public);
                let (x, y) = (e(&point[1..33]), e(&point[33..65]));
                match secret {
                    Some(s) => format!(
                        "{{\"kty\":\"EC\",\"x\":\"{x}\",\"y\":\"{y}\",\"crv\":\"P-256\",\"d\":\"{}\"}}",
                        e(&s.to_bytes())
                    ),
                    None => {
                        format!("{{\"kty\":\"EC\",\"x\":\"{x}\",\"y\":\"{y}\",\"crv\":\"P-256\"}}")
                    }
                }
            }
        }
    }

    pub fn generate(kind: &str) -> Result<Key> {
        match kind {
            "ed25519" => Ok(Key::ed25519(random()?)),
            "x25519" => Ok(Key::x25519(random()?)),
            "ec-p256" | "ec-prime256v1" => loop {
                if let Ok(k) = Key::p256_secret(&random::<32>()?) {
                    return Ok(k);
                }
            },
            other => Err(NodeError::new(
                "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
                format!("Key type {other} is not available in this host"),
            )),
        }
    }

    pub fn sign(&self, digest: Option<HashAlg>, data: &[u8], p1363: bool) -> Result<Vec<u8>> {
        match self {
            Key::Ed25519 {
                seed: Some(seed), ..
            } => {
                use ed25519_dalek::Signer as _;
                Ok(ed25519_dalek::SigningKey::from_bytes(seed)
                    .sign(data)
                    .to_bytes()
                    .to_vec())
            }
            Key::P256 {
                secret: Some(s), ..
            } => {
                use p256::ecdsa::signature::hazmat::PrehashSigner as _;
                let prehash = hash(digest.unwrap_or(HashAlg::Sha256), data);
                let sk = p256::ecdsa::SigningKey::from(s);
                let sig: p256::ecdsa::Signature = sk
                    .sign_prehash(&prehash)
                    .map_err(|e| NodeError::new("ERR_CRYPTO_OPERATION_FAILED", e.to_string()))?;
                let sig = sig.normalize_s();
                Ok(if p1363 {
                    sig.to_bytes().to_vec()
                } else {
                    sig.to_der().as_bytes().to_vec()
                })
            }
            _ => Err(NodeError::type_error(
                "ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE",
                "Invalid key object type, expected a private signing key.",
            )),
        }
    }

    pub fn verify(
        &self,
        digest: Option<HashAlg>,
        data: &[u8],
        signature: &[u8],
        p1363: bool,
    ) -> Result<bool> {
        match self {
            Key::Ed25519 { public, .. } => {
                let Ok(vk) = ed25519_dalek::VerifyingKey::from_bytes(public) else {
                    return Ok(false);
                };
                let Ok(sig) = ed25519_dalek::Signature::from_slice(signature) else {
                    return Ok(false);
                };
                Ok(vk.verify_strict(data, &sig).is_ok())
            }
            Key::P256 { public, .. } => {
                use p256::ecdsa::signature::hazmat::PrehashVerifier as _;
                let sig = if p1363 {
                    p256::ecdsa::Signature::from_slice(signature)
                } else {
                    p256::ecdsa::Signature::from_der(signature)
                };
                let Ok(sig) = sig else { return Ok(false) };
                let prehash = hash(digest.unwrap_or(HashAlg::Sha256), data);
                Ok(p256::ecdsa::VerifyingKey::from(public)
                    .verify_prehash(&prehash, &sig)
                    .is_ok())
            }
            Key::RsaPublic { n, e } => {
                use ring::signature as rs;
                let alg: &rs::RsaParameters = match digest.unwrap_or(HashAlg::Sha256) {
                    HashAlg::Sha256 => &rs::RSA_PKCS1_2048_8192_SHA256,
                    HashAlg::Sha384 => &rs::RSA_PKCS1_2048_8192_SHA384,
                    HashAlg::Sha512 => &rs::RSA_PKCS1_2048_8192_SHA512,
                    HashAlg::Sha1 => &rs::RSA_PKCS1_1024_8192_SHA1_FOR_LEGACY_USE_ONLY,
                    HashAlg::Md5 | HashAlg::Blake3 => {
                        return Err(NodeError::new(
                            "ERR_OSSL_EVP_INVALID_DIGEST",
                            "Invalid digest",
                        ));
                    }
                };
                Ok(rs::RsaPublicKeyComponents {
                    n: n.as_slice(),
                    e: e.as_slice(),
                }
                .verify(alg, data, signature)
                .is_ok())
            }
            _ => Err(NodeError::type_error(
                "ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE",
                "Invalid key object type, expected a verifying key.",
            )),
        }
    }

    pub fn ecdh(&self, public: &Key) -> Result<Vec<u8>> {
        match (self, public) {
            (
                Key::X25519 {
                    secret: Some(s), ..
                },
                Key::X25519 { public, .. },
            ) => {
                let out = curve25519_dalek::MontgomeryPoint(*public)
                    .mul_clamped(*s)
                    .to_bytes();
                if out == [0u8; 32] {
                    return Err(NodeError::new(
                        "ERR_CRYPTO_OPERATION_FAILED",
                        "Failed to derive shared secret",
                    ));
                }
                Ok(out.to_vec())
            }
            (
                Key::P256 {
                    secret: Some(s), ..
                },
                Key::P256 { public, .. },
            ) => Ok(
                p256::ecdh::diffie_hellman(s.to_nonzero_scalar(), public.as_affine())
                    .raw_secret_bytes()
                    .to_vec(),
            ),
            _ => Err(NodeError::new(
                "ERR_CRYPTO_INCOMPATIBLE_KEY",
                "Incompatible key types for Diffie-Hellman",
            )),
        }
    }
}

fn sec1(p: &p256::PublicKey) -> Vec<u8> {
    p.to_sec1_bytes().into_vec()
}

fn secret_export() -> NodeError {
    NodeError::type_error(
        "ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE",
        "Invalid key object type secret, expected an asymmetric key.",
    )
}

fn arr32(b: &[u8]) -> Result<[u8; 32]> {
    b.try_into().map_err(|_| bad_key("key length"))
}

fn b64url(v: Option<&serde_json::Value>) -> Result<Vec<u8>> {
    let s = v
        .and_then(|x| x.as_str())
        .ok_or_else(|| NodeError::new("ERR_CRYPTO_INVALID_JWK", "Invalid JWK data"))?;
    URL_SAFE_NO_PAD
        .decode(s.trim_end_matches('='))
        .map_err(|_| NodeError::new("ERR_CRYPTO_INVALID_JWK", "Invalid JWK data"))
}

fn pem_decode(text: &str) -> Result<(String, Vec<u8>)> {
    let start = text.find("-----BEGIN ").ok_or_else(|| bad_key("pem"))?;
    let rest = &text[start + 11..];
    let label_end = rest.find("-----").ok_or_else(|| bad_key("pem"))?;
    let label = rest[..label_end].to_string();
    let body_start = label_end + 5;
    let end = rest
        .get(body_start..)
        .and_then(|body| body.find("-----END "))
        .map(|i| i + body_start)
        .ok_or_else(|| bad_key("pem"))?;
    let body: String = rest[body_start..end]
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    let der = STANDARD.decode(body).map_err(|_| bad_key("pem base64"))?;
    Ok((label, der))
}

fn pem_encode(label: &str, der: &[u8]) -> String {
    let b = STANDARD.encode(der);
    let mut out = format!("-----BEGIN {label}-----\n");
    for chunk in b.as_bytes().chunks(64) {
        out.push_str(std::str::from_utf8(chunk).unwrap_or_default());
        out.push('\n');
    }
    out.push_str(&format!("-----END {label}-----\n"));
    out
}

fn der_tlv(tag: u8, body: &[u8]) -> Vec<u8> {
    let mut out = vec![tag];
    let len = body.len();
    if len < 0x80 {
        out.push(len as u8);
    } else {
        let bytes = len.to_be_bytes();
        let skip = bytes.iter().take_while(|&&b| b == 0).count();
        out.push(0x80 | (bytes.len() - skip) as u8);
        out.extend_from_slice(&bytes[skip..]);
    }
    out.extend_from_slice(body);
    out
}

struct Der<'a> {
    b: &'a [u8],
}

impl<'a> Der<'a> {
    fn new(b: &'a [u8]) -> Self {
        Der { b }
    }
    fn done(&self) -> bool {
        self.b.is_empty()
    }
    fn any(&mut self) -> Result<(u8, &'a [u8])> {
        let err = || bad_key("der");
        let tag = *self.b.first().ok_or_else(err)?;
        let first = *self.b.get(1).ok_or_else(err)? as usize;
        let (len, head) = if first < 0x80 {
            (first, 2)
        } else {
            let n = first & 0x7f;
            if n == 0 || n > 4 {
                return Err(err());
            }
            let mut len = 0usize;
            for i in 0..n {
                len = (len << 8) | *self.b.get(2 + i).ok_or_else(err)? as usize;
            }
            (len, 2 + n)
        };
        let body = self.b.get(head..head + len).ok_or_else(err)?;
        self.b = &self.b[head + len..];
        Ok((tag, body))
    }
    fn tlv(&mut self, want: u8) -> Result<&'a [u8]> {
        let (tag, body) = self.any()?;
        if tag != want {
            return Err(bad_key("der tag"));
        }
        Ok(body)
    }
    fn seq(&mut self) -> Result<Der<'a>> {
        self.tlv(0x30).map(Der::new)
    }
}

pub fn key_import(format: &str, kind: &str, data: &[u8], algorithm: Option<&str>) -> Result<u32> {
    Ok(KEYS.insert(Key::import(
        KeyFormat::parse(format)?,
        KeyKind::parse(kind)?,
        data,
        algorithm,
    )?))
}
fn key(h: u32) -> Result<Key> {
    KEYS.with(h, |k| k.clone())
        .ok_or_else(|| NodeError::type_error("ERR_INVALID_ARG_TYPE", "The key handle is not valid"))
}
pub fn key_export(h: u32, format: &str) -> Result<Exported> {
    key(h)?.export(KeyFormat::parse(format)?)
}
pub fn key_info(h: u32) -> Result<KeyInfo> {
    Ok(key(h)?.info())
}
pub fn key_public(h: u32) -> Result<u32> {
    Ok(KEYS.insert(key(h)?.public()?))
}
pub fn key_generate(kind: &str) -> Result<(u32, u32)> {
    let k = Key::generate(kind)?;
    let public = KEYS.insert(k.public()?);
    Ok((public, KEYS.insert(k)))
}
pub fn key_free(h: u32) {
    KEYS.remove(h);
}
pub fn sign(digest: Option<HashAlg>, h: u32, data: &[u8], p1363: bool) -> Result<Vec<u8>> {
    key(h)?.sign(digest, data, p1363)
}
pub fn verify(
    digest: Option<HashAlg>,
    h: u32,
    data: &[u8],
    signature: &[u8],
    p1363: bool,
) -> Result<bool> {
    key(h)?.verify(digest, data, signature, p1363)
}
pub fn ecdh(private: u32, public: u32) -> Result<Vec<u8>> {
    key(private)?.ecdh(&key(public)?)
}

const WY: [u64; 4] = [
    0xa0761d6478bd642f,
    0xe7037ed1a0b428db,
    0x8ebc6af09c88c6e3,
    0x589965cc75374cc3,
];

fn wy_mum(a: u64, b: u64) -> (u64, u64) {
    let x = u128::from(a).wrapping_mul(u128::from(b));
    (x as u64, (x >> 64) as u64)
}

fn wy_mix(a: u64, b: u64) -> u64 {
    let (a, b) = wy_mum(a, b);
    a ^ b
}

fn wy_read(data: &[u8], at: usize, bytes: usize) -> u64 {
    let mut v = [0u8; 8];
    v[..bytes].copy_from_slice(&data[at..at + bytes]);
    u64::from_le_bytes(v)
}

/// Bun.hash: Zig's std.hash.Wyhash (wyhash final v4 constants), byte for byte.
pub fn wyhash(seed: u64, input: &[u8]) -> u64 {
    let s0 = seed ^ wy_mix(seed ^ WY[0], WY[1]);
    let mut state = [s0, s0, s0];
    let (a, b);
    if input.len() <= 16 {
        if input.len() >= 4 {
            let end = input.len() - 4;
            let quarter = (input.len() >> 3) << 2;
            a = (wy_read(input, 0, 4) << 32) | wy_read(input, quarter, 4);
            b = (wy_read(input, end, 4) << 32) | wy_read(input, end - quarter, 4);
        } else if !input.is_empty() {
            a = (u64::from(input[0]) << 16)
                | (u64::from(input[input.len() >> 1]) << 8)
                | u64::from(input[input.len() - 1]);
            b = 0;
        } else {
            a = 0;
            b = 0;
        }
    } else {
        let mut i = 0;
        if input.len() >= 48 {
            while i + 48 < input.len() {
                for (k, s) in state.iter_mut().enumerate() {
                    *s = wy_mix(
                        wy_read(input, i + 16 * k, 8) ^ WY[k + 1],
                        wy_read(input, i + 16 * k + 8, 8) ^ *s,
                    );
                }
                i += 48;
            }
            state[0] ^= state[1] ^ state[2];
        }
        let tail = &input[i..];
        let mut j = 0;
        while j + 16 < tail.len() {
            state[0] = wy_mix(
                wy_read(tail, j, 8) ^ WY[1],
                wy_read(tail, j + 8, 8) ^ state[0],
            );
            j += 16;
        }
        a = wy_read(input, input.len() - 16, 8);
        b = wy_read(input, input.len() - 8, 8);
    }
    let (a, b) = wy_mum(a ^ WY[1], b ^ state[0]);
    wy_mix(a ^ WY[0] ^ input.len() as u64, b ^ WY[1])
}
