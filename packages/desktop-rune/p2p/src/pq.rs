use std::fs;
use std::path::Path;
use std::sync::Arc;

use data_encoding::BASE64URL_NOPAD;
use hkdf::Hkdf;
use iroh::SecretKey;
use iroh::endpoint::Connection;
use kem::{Decapsulate, Encapsulate, Kem, KeyExport, TryKeyInit};
use ml_dsa::{EncodedSignature, Keypair, EncodedVerifyingKey, MlDsa44, Signature, SigningKey, VerifyingKey};
use ml_kem::MlKem768;
use rustls::crypto::{ActiveKeyExchange, CompletedKeyExchange, CryptoProvider, SharedSecret, SupportedKxGroup};
use rustls::{Error, NamedGroup, PeerMisbehaved, ProtocolVersion};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// Hybrid post-quantum pieces of the device link.
///
/// TLS key exchange: X25519MLKEM768 (draft-ietf-tls-ecdhe-mlkem, codepoint 0x11EC) offered first
/// on every QUIC handshake, with X25519 kept for peers on older builds.
///   client share = ML-KEM-768 encapsulation key (1184) || X25519 public (32)
///   server share = ML-KEM-768 ciphertext (1088) || X25519 public (32)
///   shared secret = ML-KEM-768 shared secret (32) || X25519 shared secret (32)
///
/// Device identity: `ed25519+mldsa44` from `@stella/contracts/pq-hybrid`, whose Ed25519 half is
/// the device's iroh secret key (so the hybrid public key starts with its endpoint id) and whose
/// ML-DSA-44 half comes from the 32-byte seed in `identity-pq.key`. A pin is
/// base64url(SHA-256(hybrid public key)).
///
/// Per-connection proof (both directions):
///   hybrid signature, label "stella-p2p link <role> v1", message = 32 bytes of TLS exporter
///   output (label "stella-p2p pq link v1", empty context), role "device" or "computer".
pub const KX_GROUP: NamedGroup = NamedGroup::X25519MLKEM768;
pub const IDENTITY_ALG: &str = "ed25519+mldsa44";
const SIG_PREFIX: &[u8] = b"stella-hybrid-sig-v1";
const ED25519_PUB: usize = 32;
const ED25519_SIG: usize = 64;
const MLDSA44_PUB: usize = 1312;
const MLDSA44_SIG: usize = 2420;
pub const IDENTITY_PUB: usize = ED25519_PUB + MLDSA44_PUB;
const MLKEM_EK: usize = 1184;
const MLKEM_CT: usize = 1088;
const X25519_LEN: usize = 32;
const EXPORTER_LABEL: &[u8] = b"stella-p2p pq link v1";

#[derive(Debug)]
struct X25519MlKem768;

static X25519_MLKEM768: X25519MlKem768 = X25519MlKem768;

struct Active {
    mlkem: <MlKem768 as Kem>::DecapsulationKey,
    x25519: x25519_dalek::EphemeralSecret,
    share: Vec<u8>,
}

fn x25519_agree(secret: x25519_dalek::EphemeralSecret, peer: &[u8]) -> Result<[u8; 32], Error> {
    let peer: [u8; X25519_LEN] = peer.try_into().map_err(|_| Error::from(PeerMisbehaved::InvalidKeyShare))?;
    let shared = secret.diffie_hellman(&x25519_dalek::PublicKey::from(peer));
    if !shared.was_contributory() {
        return Err(PeerMisbehaved::InvalidKeyShare.into());
    }
    Ok(shared.to_bytes())
}

impl SupportedKxGroup for X25519MlKem768 {
    fn start(&self) -> Result<Box<dyn ActiveKeyExchange>, Error> {
        let (mlkem, ek) = MlKem768::generate_keypair();
        let x25519 = x25519_dalek::EphemeralSecret::random();
        let mut share = ek.to_bytes().to_vec();
        share.extend_from_slice(x25519_dalek::PublicKey::from(&x25519).as_bytes());
        Ok(Box::new(Active { mlkem, x25519, share }))
    }

    fn start_and_complete(&self, client_share: &[u8]) -> Result<CompletedKeyExchange, Error> {
        if client_share.len() != MLKEM_EK + X25519_LEN {
            return Err(PeerMisbehaved::InvalidKeyShare.into());
        }
        let ek = <MlKem768 as Kem>::EncapsulationKey::new_from_slice(&client_share[..MLKEM_EK]).map_err(|_| Error::from(PeerMisbehaved::InvalidKeyShare))?;
        let (ct, mlkem_secret) = ek.encapsulate();
        let x25519 = x25519_dalek::EphemeralSecret::random();
        let x25519_public = x25519_dalek::PublicKey::from(&x25519);
        let x25519_secret = x25519_agree(x25519, &client_share[MLKEM_EK..])?;
        let mut pub_key = ct.to_vec();
        pub_key.extend_from_slice(x25519_public.as_bytes());
        let mut secret = mlkem_secret.to_vec();
        secret.extend_from_slice(&x25519_secret);
        Ok(CompletedKeyExchange { group: KX_GROUP, pub_key, secret: SharedSecret::from(&secret[..]) })
    }

    fn name(&self) -> NamedGroup {
        KX_GROUP
    }

    fn usable_for_version(&self, version: ProtocolVersion) -> bool {
        version == ProtocolVersion::TLSv1_3
    }
}

impl ActiveKeyExchange for Active {
    fn complete(self: Box<Self>, server_share: &[u8]) -> Result<SharedSecret, Error> {
        if server_share.len() != MLKEM_CT + X25519_LEN {
            return Err(PeerMisbehaved::InvalidKeyShare.into());
        }
        let mlkem_secret = self.mlkem.decapsulate_slice(&server_share[..MLKEM_CT]).map_err(|_| Error::from(PeerMisbehaved::InvalidKeyShare))?;
        let x25519_secret = x25519_agree(self.x25519, &server_share[MLKEM_CT..])?;
        let mut secret = mlkem_secret.to_vec();
        secret.extend_from_slice(&x25519_secret);
        Ok(SharedSecret::from(&secret[..]))
    }

    fn hybrid_component(&self) -> Option<(NamedGroup, &[u8])> {
        Some((NamedGroup::X25519, &self.share[MLKEM_EK..]))
    }

    fn complete_hybrid_component(self: Box<Self>, peer: &[u8]) -> Result<SharedSecret, Error> {
        Ok(SharedSecret::from(&x25519_agree(self.x25519, peer)?[..]))
    }

    fn pub_key(&self) -> &[u8] {
        &self.share
    }

    fn group(&self) -> NamedGroup {
        KX_GROUP
    }
}

/// ring's provider with X25519MLKEM768 preferred ahead of its classical groups.
pub fn provider() -> Arc<CryptoProvider> {
    let mut provider = rustls::crypto::ring::default_provider();
    provider.kx_groups.insert(0, &X25519_MLKEM768);
    Arc::new(provider)
}

pub fn group(conn: &Connection) -> Option<NamedGroup> {
    conn.handshake_data()?.downcast::<noq::crypto::rustls::HandshakeData>().ok()?.negotiated_key_exchange_group
}

pub fn hybrid(conn: &Connection) -> bool {
    group(conn) == Some(KX_GROUP)
}

pub fn group_name(conn: &Connection) -> String {
    group(conn).map_or_else(|| "unknown".to_owned(), |g| format!("{g:?}"))
}

pub fn signed_bytes(label: &str, message: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(SIG_PREFIX.len() + IDENTITY_ALG.len() + label.len() + message.len() + 3);
    for piece in [SIG_PREFIX, &[0], IDENTITY_ALG.as_bytes(), &[0], label.as_bytes(), &[0], message] {
        out.extend_from_slice(piece);
    }
    out
}

pub struct Identity {
    classical: SecretKey,
    mldsa: SigningKey<MlDsa44>,
    public: Vec<u8>,
    pin: String,
}

impl Identity {
    pub fn load(dir: &Path, classical: &SecretKey) -> Result<Identity, String> {
        let path = dir.join("identity-pq.key");
        let seed: [u8; 32] = match fs::read(&path) {
            Ok(bytes) => bytes.as_slice().try_into().map_err(|_| format!("{} is damaged; remove it with identity.key to give this device a new identity", path.display()))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let mut seed = [0u8; 32];
                getrandom::fill(&mut seed).expect("the OS has no random source");
                crate::store::write_private(&path, &seed).map_err(|e| format!("can't save the device's post-quantum key: {e}"))?;
                seed
            }
            Err(e) => return Err(format!("can't read the device's post-quantum key: {e}")),
        };
        Ok(Identity::from_parts(classical.clone(), seed))
    }

    pub fn from_parts(classical: SecretKey, seed: [u8; 32]) -> Identity {
        let mldsa = SigningKey::<MlDsa44>::from_seed(&seed.into());
        let mut public = classical.public().as_bytes().to_vec();
        public.extend_from_slice(&mldsa.verifying_key().encode());
        let pin = pin_of(&public);
        Identity { classical, mldsa, public, pin }
    }

    pub fn public(&self) -> &[u8] {
        &self.public
    }

    pub fn pin(&self) -> &str {
        &self.pin
    }

    pub fn sign(&self, label: &str, message: &[u8]) -> Vec<u8> {
        let signed = signed_bytes(label, message);
        let mut out = self.classical.sign(&signed).to_bytes().to_vec();
        let mldsa = self.mldsa.expanded_key().sign_randomized(&signed, &[], &mut ml_dsa::common::getrandom::rand_core::UnwrapErr(ml_dsa::common::getrandom::SysRng)).expect("ML-DSA signs with an empty context");
        out.extend_from_slice(&mldsa.encode());
        out
    }
}

pub fn pin_of(public: &[u8]) -> String {
    BASE64URL_NOPAD.encode(&Sha256::digest(public))
}

pub fn verify(public: &[u8], label: &str, message: &[u8], signature: &[u8]) -> bool {
    if public.len() != IDENTITY_PUB || signature.len() != ED25519_SIG + MLDSA44_SIG {
        return false;
    }
    let signed = signed_bytes(label, message);
    let classical = <&[u8; ED25519_PUB]>::try_from(&public[..ED25519_PUB])
        .ok()
        .and_then(|k| iroh::PublicKey::from_bytes(k).ok())
        .zip(<&[u8; ED25519_SIG]>::try_from(&signature[..ED25519_SIG]).ok())
        .is_some_and(|(key, sig)| key.verify(&signed, &iroh::Signature::from_bytes(sig)).is_ok());
    let pq = EncodedVerifyingKey::<MlDsa44>::try_from(&public[ED25519_PUB..])
        .ok()
        .map(|k| VerifyingKey::<MlDsa44>::decode(&k))
        .zip(EncodedSignature::<MlDsa44>::try_from(&signature[ED25519_SIG..]).ok().and_then(|s| Signature::<MlDsa44>::decode(&s)))
        .is_some_and(|(key, sig)| key.verify_with_context(&signed, &[], &sig));
    classical && pq
}

fn binding(conn: &Connection) -> Result<[u8; 32], String> {
    let mut out = [0u8; 32];
    conn.export_keying_material(&mut out, EXPORTER_LABEL, b"").map_err(|_| "the connection has no keys to bind to".to_owned())?;
    Ok(out)
}

fn link_label(role: &str) -> String {
    format!("stella-p2p link {role} v1")
}

/// This side's identity, proven on this connection.
pub fn prove(identity: &Identity, conn: &Connection, role: &str) -> Value {
    match binding(conn) {
        Ok(bound) => json!({ "alg": IDENTITY_ALG, "key": BASE64URL_NOPAD.encode(identity.public()), "sig": BASE64URL_NOPAD.encode(&identity.sign(&link_label(role), &bound)) }),
        Err(_) => Value::Null,
    }
}

/// The pin of the peer's identity, once its proof checks out for this connection and its iroh id.
pub fn check(conn: &Connection, role: &str, proof: &Value) -> Result<String, String> {
    let bytes = |k: &str| proof.get(k).and_then(|x| x.as_str()).and_then(|s| BASE64URL_NOPAD.decode(s.as_bytes()).ok()).unwrap_or_default();
    if proof.get("alg").and_then(|a| a.as_str()) != Some(IDENTITY_ALG) {
        return Err("the other side's identity uses an unknown algorithm".into());
    }
    let key = bytes("key");
    if key.get(..ED25519_PUB) != Some(conn.remote_id().as_bytes().as_slice()) {
        return Err("the other side's identity isn't its own".into());
    }
    if !verify(&key, &link_label(role), &binding(conn)?, &bytes("sig")) {
        return Err("the other side's identity didn't check out".into());
    }
    Ok(pin_of(&key))
}

/// What a link to a paired peer may go ahead with, from what this side remembers about it.
pub struct Admitted {
    pub pin: Option<String>,
    pub hybrid: bool,
}

pub const INSECURE: &str = "insecure";

/// Once a peer proved a hybrid identity or negotiated hybrid key exchange, it must keep doing both:
/// a classical-only link to it is refused, never accepted as an older build.
pub fn admit(pinned: Option<&str>, kx_pinned: bool, conn: &Connection, checked: Option<Result<String, String>>) -> Result<Admitted, String> {
    let hybrid = hybrid(conn);
    if (kx_pinned || pinned.is_some()) && !hybrid {
        return Err(INSECURE.into());
    }
    let pin = match (pinned, checked) {
        (_, Some(Err(_))) => return Err(INSECURE.into()),
        (Some(_), None) => return Err(INSECURE.into()),
        (Some(pinned), Some(Ok(pin))) if pinned != pin => return Err(INSECURE.into()),
        (_, Some(Ok(_))) if !hybrid => return Err(INSECURE.into()),
        (_, Some(Ok(pin))) => Some(pin),
        (None, None) => None,
    };
    Ok(Admitted { pin, hybrid })
}

/// What a nearby pairing's confirmations cover once both sides proved hybrid identities: this
/// connection's exporter output and both pins, so the six digits can't be relayed between two links.
pub fn nearby_binding(conn: &Connection, device_pin: &str, computer_pin: &str) -> Result<Vec<u8>, String> {
    let mut out = [0u8; 32];
    conn.export_keying_material(&mut out, b"stella-p2p nearby pq v1", b"").map_err(|_| "the connection has no keys to bind to".to_owned())?;
    let mut bound = out.to_vec();
    for pin in [device_pin, computer_pin] {
        bound.push(0);
        bound.extend_from_slice(pin.as_bytes());
    }
    Ok(bound)
}

/// The short-code mailbox's KEM: X-Wing (X25519 + ML-KEM-768), as in `@stella/contracts/pq-hybrid`.
pub struct XWing {
    secret: x_wing::DecapsulationKey,
    public: Vec<u8>,
}

impl XWing {
    pub fn generate() -> XWing {
        let (secret, public) = x_wing::XWingKem::generate_keypair();
        XWing { public: public.to_bytes().to_vec(), secret }
    }

    pub fn public(&self) -> &[u8] {
        &self.public
    }

    pub fn decapsulate(&self, ct: &[u8]) -> Result<[u8; 32], String> {
        let ct = x_wing::Ciphertext::try_from(ct).map_err(|_| "the other side sent a broken key exchange".to_owned())?;
        Ok(self.secret.decapsulate(&ct).into())
    }
}

pub fn xwing_encapsulate(public: &[u8]) -> Result<(Vec<u8>, [u8; 32]), String> {
    let key = x_wing::EncapsulationKey::try_from(public).map_err(|_| "the other side sent a broken key exchange".to_owned())?;
    let (ct, secret) = key.encapsulate();
    Ok((ct.to_vec(), secret.into()))
}

pub fn hkdf(salt: &[u8], ikm: &[u8], info: &[u8]) -> [u8; 32] {
    let mut out = [0u8; 32];
    Hkdf::<Sha256>::new(Some(salt), ikm).expand(info, &mut out).expect("32 bytes fit HKDF-SHA256");
    out
}