use ml_dsa::{MlDsa44, MlDsa65, MlDsaParams};
#[expect(
    deprecated,
    reason = "noble and FIPS 203 hand secret keys around in the expanded encoding"
)]
use ml_kem::ExpandedKeyEncoding as _;
use ml_kem::kem::Decapsulate as _;
use ml_kem::{EncapsulationKey, KeyExport as _, MlKem768};
use sha3::Digest as _;
use sha3::digest::{ExtendableOutput as _, Update as _, XofReader as _};

use zeroize::Zeroize as _;

use crate::crypto::fill_random;
use crate::error::{NodeError, Result};

pub struct KeyPair {
    pub public_key: Vec<u8>,
    pub secret_key: Vec<u8>,
}

pub struct Encapsulated {
    pub cipher_text: Vec<u8>,
    pub shared_secret: Vec<u8>,
}

fn bad(what: &str) -> NodeError {
    NodeError::new("ERR_CRYPTO_INVALID_KEYLEN", format!("Invalid {what}"))
}

fn seed32(seed: Option<&[u8]>) -> Result<[u8; 32]> {
    match seed {
        Some(s) => s.try_into().map_err(|_| bad("seed length")),
        None => {
            let mut s = [0u8; 32];
            fill_random(&mut s)?;
            Ok(s)
        }
    }
}

#[expect(
    deprecated,
    reason = "noble and FIPS 204 hand secret keys around in the expanded encoding"
)]
fn dsa_keygen<P: MlDsaParams>(seed: [u8; 32]) -> KeyPair {
    let sk = ml_dsa::ExpandedSigningKey::<P>::from_seed(&seed.into());
    KeyPair {
        public_key: sk.verifying_key().encode().to_vec(),
        secret_key: sk.to_expanded().to_vec(),
    }
}

#[expect(
    deprecated,
    reason = "noble and FIPS 204 hand secret keys around in the expanded encoding"
)]
fn dsa_sign<P: MlDsaParams>(
    secret: &[u8],
    message: &[u8],
    context: &[u8],
    rnd: Option<&[u8]>,
) -> Result<Vec<u8>> {
    let enc = secret.try_into().map_err(|_| bad("ML-DSA secret key"))?;
    let sk = ml_dsa::ExpandedSigningKey::<P>::from_expanded(enc);
    let rnd: [u8; 32] = match rnd {
        Some(r) => r.try_into().map_err(|_| bad("ML-DSA signing randomness"))?,
        None => {
            let mut r = [0u8; 32];
            fill_random(&mut r)?;
            r
        }
    };
    let sig = sk.sign_internal(
        &[&[0u8, context.len() as u8], context, message],
        &rnd.into(),
    );
    Ok(sig.encode().to_vec())
}

fn dsa_verify<P: MlDsaParams>(
    public: &[u8],
    message: &[u8],
    signature: &[u8],
    context: &[u8],
) -> bool {
    let (Ok(pk), Ok(sig)) = (public.try_into(), signature.try_into()) else {
        return false;
    };
    let Some(sig) = ml_dsa::Signature::<P>::decode(sig) else {
        return false;
    };
    ml_dsa::VerifyingKey::<P>::decode(pk).verify_with_context(message, context, &sig)
}

pub fn mldsa_keygen(level: u32, seed: Option<&[u8]>) -> Result<KeyPair> {
    let seed = seed32(seed)?;
    match level {
        44 => Ok(dsa_keygen::<MlDsa44>(seed)),
        65 => Ok(dsa_keygen::<MlDsa65>(seed)),
        _ => Err(bad("ML-DSA level")),
    }
}

pub fn mldsa_sign(
    level: u32,
    secret: &[u8],
    message: &[u8],
    context: Option<&[u8]>,
    rnd: Option<&[u8]>,
) -> Result<Vec<u8>> {
    let ctx = context.unwrap_or_default();
    if ctx.len() > 255 {
        return Err(bad("ML-DSA context"));
    }
    match level {
        44 => dsa_sign::<MlDsa44>(secret, message, ctx, rnd),
        65 => dsa_sign::<MlDsa65>(secret, message, ctx, rnd),
        _ => Err(bad("ML-DSA level")),
    }
}

pub fn mldsa_verify(
    level: u32,
    public: &[u8],
    message: &[u8],
    signature: &[u8],
    context: Option<&[u8]>,
) -> bool {
    let ctx = context.unwrap_or_default();
    match level {
        44 => dsa_verify::<MlDsa44>(public, message, signature, ctx),
        65 => dsa_verify::<MlDsa65>(public, message, signature, ctx),
        _ => false,
    }
}

type Dk = ml_kem::DecapsulationKey<MlKem768>;
type Ek = EncapsulationKey<MlKem768>;

fn kem_from_seed(seed: &[u8; 64]) -> Dk {
    Dk::from_seed((*seed).into())
}

#[expect(
    deprecated,
    reason = "noble and FIPS 203 hand secret keys around in the expanded encoding"
)]
pub fn mlkem_keygen(seed: Option<&[u8]>) -> Result<KeyPair> {
    let seed: [u8; 64] = match seed {
        Some(s) => s.try_into().map_err(|_| bad("ML-KEM seed length"))?,
        None => {
            let mut s = [0u8; 64];
            fill_random(&mut s)?;
            s
        }
    };
    let dk = kem_from_seed(&seed);
    Ok(KeyPair {
        public_key: dk.encapsulation_key().to_bytes().to_vec(),
        secret_key: dk.to_expanded_bytes().to_vec(),
    })
}

fn kem_encapsulate(public: &[u8], m: Option<&[u8; 32]>) -> Result<(Vec<u8>, [u8; 32])> {
    let ek = Ek::new(public.try_into().map_err(|_| bad("ML-KEM public key"))?)
        .map_err(|_| bad("ML-KEM public key"))?;
    let m = match m {
        Some(m) => *m,
        None => {
            let mut m = [0u8; 32];
            fill_random(&mut m)?;
            m
        }
    };
    let (ct, ss) = ek.encapsulate_deterministic(&m.into());
    Ok((ct.to_vec(), ss.into()))
}

pub fn mlkem_encapsulate(public: &[u8]) -> Result<Encapsulated> {
    let (cipher_text, ss) = kem_encapsulate(public, None)?;
    Ok(Encapsulated {
        cipher_text,
        shared_secret: ss.to_vec(),
    })
}

#[expect(
    deprecated,
    reason = "noble and FIPS 203 hand secret keys around in the expanded encoding"
)]
pub fn mlkem_decapsulate(secret: &[u8], cipher_text: &[u8]) -> Result<Vec<u8>> {
    let dk = Dk::from_expanded(secret.try_into().map_err(|_| bad("ML-KEM secret key"))?)
        .map_err(|_| bad("ML-KEM secret key"))?;
    let ct = cipher_text
        .try_into()
        .map_err(|_| bad("ML-KEM cipher text"))?;
    Ok(dk.decapsulate(ct).to_vec())
}

const XWING_LABEL: &[u8] = b"\\.//^\\";

fn xwing_expand(secret: &[u8]) -> Result<(Dk, [u8; 32])> {
    let secret: [u8; 32] = secret.try_into().map_err(|_| bad("X-Wing secret key"))?;
    let mut xof = sha3::Shake256::default();
    xof.update(&secret);
    let mut expanded = [0u8; 96];
    xof.finalize_xof().read(&mut expanded);
    let kem_seed: [u8; 64] = expanded[..64].try_into().expect("64");
    let x_secret: [u8; 32] = expanded[64..].try_into().expect("32");
    expanded.zeroize();
    Ok((kem_from_seed(&kem_seed), x_secret))
}

fn x25519_base(s: [u8; 32]) -> [u8; 32] {
    curve25519_dalek::MontgomeryPoint::mul_base_clamped(s).to_bytes()
}

fn x25519(s: [u8; 32], p: &[u8]) -> Result<[u8; 32]> {
    let p: [u8; 32] = p.try_into().map_err(|_| bad("X25519 public key"))?;
    let out = curve25519_dalek::MontgomeryPoint(p)
        .mul_clamped(s)
        .to_bytes();
    if out == [0u8; 32] {
        return Err(NodeError::new(
            "ERR_CRYPTO_OPERATION_FAILED",
            "invalid private or public key received",
        ));
    }
    Ok(out)
}

fn xwing_combine(ss_m: &[u8], ss_x: &[u8], ct_x: &[u8], pk_x: &[u8]) -> Vec<u8> {
    let mut h = sha3::Sha3_256::new();
    sha3::Digest::update(&mut h, ss_m);
    sha3::Digest::update(&mut h, ss_x);
    sha3::Digest::update(&mut h, ct_x);
    sha3::Digest::update(&mut h, pk_x);
    sha3::Digest::update(&mut h, XWING_LABEL);
    h.finalize().to_vec()
}

pub fn xwing_keygen(seed: Option<&[u8]>) -> Result<KeyPair> {
    let secret = seed32(seed)?;
    let (dk, x_secret) = xwing_expand(&secret)?;
    let mut public_key = dk.encapsulation_key().to_bytes().to_vec();
    public_key.extend_from_slice(&x25519_base(x_secret));
    Ok(KeyPair {
        public_key,
        secret_key: secret.to_vec(),
    })
}

pub fn xwing_encapsulate(public: &[u8], randomness: Option<&[u8]>) -> Result<Encapsulated> {
    if public.len() != 1216 {
        return Err(bad("X-Wing public key"));
    }
    let (pk_m, pk_x) = public.split_at(1184);
    let randomness: Option<&[u8; 64]> = randomness
        .map(|r| {
            r.try_into()
                .map_err(|_| bad("X-Wing encapsulation randomness"))
        })
        .transpose()?;
    let (ct_m, ss_m) = kem_encapsulate(pk_m, randomness.and_then(|r| r[..32].try_into().ok()))?;
    let mut ek = [0u8; 32];
    match randomness {
        Some(r) => ek.copy_from_slice(&r[32..]),
        None => fill_random(&mut ek)?,
    }
    let ct_x = x25519_base(ek);
    let ss_x = x25519(ek, pk_x)?;
    let shared_secret = xwing_combine(&ss_m, &ss_x, &ct_x, pk_x);
    let mut cipher_text = ct_m;
    cipher_text.extend_from_slice(&ct_x);
    Ok(Encapsulated {
        cipher_text,
        shared_secret,
    })
}

pub fn xwing_decapsulate(secret: &[u8], cipher_text: &[u8]) -> Result<Vec<u8>> {
    if cipher_text.len() != 1120 {
        return Err(bad("X-Wing cipher text"));
    }
    let (dk, x_secret) = xwing_expand(secret)?;
    let (ct_m, ct_x) = cipher_text.split_at(1088);
    let ss_m = dk.decapsulate(ct_m.try_into().map_err(|_| bad("X-Wing cipher text"))?);
    let ss_x = x25519(x_secret, ct_x)?;
    Ok(xwing_combine(&ss_m, &ss_x, ct_x, &x25519_base(x_secret)))
}
