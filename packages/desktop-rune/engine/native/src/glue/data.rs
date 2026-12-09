use stella_jsvm::{Args, JsError, Module, Value};

use crate::error::NodeError;
use crate::handles;
#[cfg(feature = "intl")]
use crate::intl;
use crate::{crypto, curves, image, markdown, pq, sqlite, sqlite_checkpoint, sqlite_lane, zlib};

type R<T> = Result<T, JsError>;

pub(crate) fn js(e: NodeError) -> JsError {
    let mut j = JsError::named(e.name, e.message.clone()).with("code", e.code.clone());
    if let Some(n) = e.errno {
        j = j.with("errno", Value::Number(n.into()));
    }
    for (k, v) in [
        ("syscall", &e.syscall),
        ("path", &e.path),
        ("dest", &e.dest),
    ] {
        if let Some(v) = v {
            j = j.with(k, v.clone());
        }
    }
    j
}

fn bytes(a: &dyn Args, i: usize) -> R<Vec<u8>> {
    if a.kind(i) == "string" {
        Ok(a.string(i)?.into_bytes())
    } else {
        Ok(a.bytes(i)?.to_vec())
    }
}

fn with_bytes<T>(a: &dyn Args, i: usize, f: impl FnOnce(&[u8]) -> T) -> R<T> {
    if a.kind(i) == "string" {
        Ok(f(a.string(i)?.as_bytes()))
    } else {
        Ok(f(a.bytes(i)?))
    }
}

fn opt_bytes(a: &dyn Args, i: usize) -> R<Option<Vec<u8>>> {
    match a.kind(i) {
        "undefined" | "null" => Ok(None),
        _ => bytes(a, i).map(Some),
    }
}

#[cfg_attr(
    not(feature = "intl"),
    expect(dead_code, reason = "only the Intl natives take locale lists")
)]
fn strings(v: Value) -> Vec<String> {
    match v {
        Value::Array(items) => items
            .into_iter()
            .filter_map(|x| {
                if let Value::String(s) = x {
                    Some(s)
                } else {
                    None
                }
            })
            .collect(),
        Value::String(s) => vec![s],
        _ => Vec::new(),
    }
}

fn field<'a>(v: &'a Value, k: &str) -> Option<&'a Value> {
    match v {
        Value::Object(fields) => fields.iter().find(|(n, _)| n == k).map(|(_, v)| v),
        _ => None,
    }
}
fn num(v: Option<&Value>) -> Option<f64> {
    match v {
        Some(Value::Number(n)) => Some(*n),
        Some(Value::BigInt(n)) => Some(*n as f64),
        _ => None,
    }
}
fn flag(v: Option<&Value>) -> bool {
    matches!(v, Some(Value::Bool(true)))
}
fn text(v: Option<&Value>) -> Option<&str> {
    match v {
        Some(Value::String(s)) => Some(s),
        _ => None,
    }
}

fn obj(fields: Vec<(&str, Value)>) -> Value {
    Value::Object(
        fields
            .into_iter()
            .map(|(k, v)| (k.to_string(), v))
            .collect(),
    )
}

fn digest(a: &dyn Args, i: usize) -> R<Option<crypto::HashAlg>> {
    match a.kind(i) {
        "undefined" | "null" => Ok(None),
        _ => crypto::HashAlg::parse(&a.string(i)?).map(Some).map_err(js),
    }
}

pub fn crypto_module(owner: u32) -> Module {
    Module::new("crypto")
        .on_reset(move || crypto::reset_owner(owner))
        .sync("fillRandom", |_, a| {
            crypto::fill_random(a.bytes_mut(0)?)
                .map(|_| Value::Undefined)
                .map_err(js)
        })
        .sync("wyhash", |_, a| {
            let seed = match a.kind(1) {
                "bigint" => a.bigint(1)? as u64,
                "number" => a.f64(1)? as u64,
                _ => 0,
            };
            with_bytes(a, 0, |d| Value::BigInt(crypto::wyhash(seed, d) as i64))
        })
        .sync("hash", |_, a| {
            let alg = crypto::HashAlg::parse(&a.string(0)?).map_err(js)?;
            with_bytes(a, 1, |d| Value::Bytes(crypto::hash(alg, d)))
        })
        .sync("hashCreate", move |_, a| {
            let _owner = handles::owned_by(owner);
            Ok(Value::Number(
                crypto::hash_create(crypto::HashAlg::parse(&a.string(0)?).map_err(js)?).into(),
            ))
        })
        .sync("hmacCreate", move |_, a| {
            let _owner = handles::owned_by(owner);
            let alg = crypto::HashAlg::parse(&a.string(0)?).map_err(js)?;
            with_bytes(a, 1, |k| crypto::hmac_create(alg, k))?
                .map(|h| Value::Number(h.into()))
                .map_err(js)
        })
        .sync("hashUpdate", |_, a| {
            let h = a.u32(0)?;
            with_bytes(a, 1, |d| crypto::hash_update(h, d))?
                .map(|_| Value::Undefined)
                .map_err(js)
        })
        .sync("hashDigest", |_, a| {
            crypto::hash_digest(a.u32(0)?).map(Value::Bytes).map_err(js)
        })
        .sync("hashCopy", move |_, a| {
            let _owner = handles::owned_by(owner);
            crypto::hash_copy(a.u32(0)?)
                .map(|h| Value::Number(h.into()))
                .map_err(js)
        })
        .sync("pbkdf2", |_, a| {
            let alg = crypto::HashAlg::parse(&a.string(4)?).map_err(js)?;
            crypto::pbkdf2(
                &bytes(a, 0)?,
                &bytes(a, 1)?,
                a.u32(2)?,
                a.u32(3)? as usize,
                alg,
            )
            .map(Value::Bytes)
            .map_err(js)
        })
        .task("pbkdf2Async", |_, a| {
            let (p, s, it, len) = (bytes(a, 0)?, bytes(a, 1)?, a.u32(2)?, a.u32(3)? as usize);
            let alg = crypto::HashAlg::parse(&a.string(4)?).map_err(js)?;
            Ok(Box::new(move || {
                crypto::pbkdf2(&p, &s, it, len, alg)
                    .map(Value::Bytes)
                    .map_err(js)
            }))
        })
        .sync("cipher", |_, a| {
            let aad = opt_bytes(a, 5)?;
            let tag = opt_bytes(a, 6)?;
            let out = crypto::cipher(
                &a.string(0)?,
                a.bool(1)?,
                &bytes(a, 2)?,
                &bytes(a, 3)?,
                a.bytes(4)?,
                aad.as_deref(),
                tag.as_deref(),
                a.bool(7)?,
            )
            .map_err(js)?;
            Ok(obj(vec![
                ("data", Value::Bytes(out.data)),
                ("tag", out.tag.map_or(Value::Null, Value::Bytes)),
            ]))
        })
        .sync("keyImport", move |_, a| {
            let _owner = handles::owned_by(owner);
            let alg = a.opt_string(3)?;
            crypto::key_import(&a.string(0)?, &a.string(1)?, &bytes(a, 2)?, alg.as_deref())
                .map(|h| Value::Number(h.into()))
                .map_err(js)
        })
        .sync("keyExport", |_, a| {
            match crypto::key_export(a.u32(0)?, &a.string(1)?).map_err(js)? {
                crypto::Exported::Bytes(b) => Ok(Value::Bytes(b)),
                crypto::Exported::Text(s) => Ok(Value::String(s)),
            }
        })
        .sync("keyInfo", |_, a| {
            let i = crypto::key_info(a.u32(0)?).map_err(js)?;
            Ok(obj(vec![
                ("type", i.kind.into()),
                (
                    "asymmetricKeyType",
                    i.asymmetric_key_type.map_or(Value::Null, Into::into),
                ),
                ("namedCurve", i.named_curve.map_or(Value::Null, Into::into)),
                (
                    "modulusLength",
                    i.modulus_bits
                        .map_or(Value::Null, |b| Value::Number(b.into())),
                ),
                ("size", Value::Number(i.size as f64)),
            ]))
        })
        .sync("keyPublic", move |_, a| {
            let _owner = handles::owned_by(owner);
            crypto::key_public(a.u32(0)?)
                .map(|h| Value::Number(h.into()))
                .map_err(js)
        })
        .sync("keyGenerate", move |_, a| {
            let _owner = handles::owned_by(owner);
            let (p, s) = crypto::key_generate(&a.string(0)?).map_err(js)?;
            Ok(Value::Array(vec![
                Value::Number(p.into()),
                Value::Number(s.into()),
            ]))
        })
        .sync("keyFree", |_, a| {
            crypto::key_free(a.u32(0)?);
            Ok(Value::Undefined)
        })
        .sync("sign", |_, a| {
            crypto::sign(
                digest(a, 0)?,
                a.u32(1)?,
                &bytes(a, 2)?,
                a.string(3)? == "ieee-p1363",
            )
            .map(Value::Bytes)
            .map_err(js)
        })
        .sync("verify", |_, a| {
            crypto::verify(
                digest(a, 0)?,
                a.u32(1)?,
                &bytes(a, 2)?,
                &bytes(a, 3)?,
                a.string(4)? == "ieee-p1363",
            )
            .map(Value::Bool)
            .map_err(js)
        })
        .sync("ecdh", |_, a| {
            crypto::ecdh(a.u32(0)?, a.u32(1)?)
                .map(Value::Bytes)
                .map_err(js)
        })
        .sync("hkdf", |_, a| {
            let alg = crypto::HashAlg::parse(&a.string(0)?).map_err(js)?;
            crypto::hkdf(
                alg,
                &bytes(a, 1)?,
                &bytes(a, 2)?,
                &bytes(a, 3)?,
                a.u32(4)? as usize,
            )
            .map(Value::Bytes)
            .map_err(js)
        })
        .sync("ed25519Public", |_, a| {
            curves::ed25519_public(&bytes(a, 0)?)
                .map(Value::Bytes)
                .map_err(js)
        })
        .sync("ed25519Sign", |_, a| {
            curves::ed25519_sign(&bytes(a, 0)?, &bytes(a, 1)?)
                .map(Value::Bytes)
                .map_err(js)
        })
        .sync("ed25519Verify", |_, a| {
            Ok(Value::Bool(curves::ed25519_verify(
                &bytes(a, 0)?,
                &bytes(a, 1)?,
                &bytes(a, 2)?,
                a.bool(3)?,
            )))
        })
        .sync("x25519", |_, a| {
            curves::x25519(&bytes(a, 0)?, opt_bytes(a, 1)?.as_deref())
                .map(Value::Bytes)
                .map_err(js)
        })
        .sync("p256Public", |_, a| {
            curves::p256_public(&bytes(a, 0)?, a.bool(1)?)
                .map(Value::Bytes)
                .map_err(js)
        })
        .sync("p256Sign", |_, a| {
            curves::p256_sign(
                &bytes(a, 0)?,
                &bytes(a, 1)?,
                a.bool(2)?,
                a.bool(3)?,
                opt_bytes(a, 4)?.as_deref(),
                curves::SigFormat::parse(&a.string(5)?).map_err(js)?,
            )
            .map(Value::Bytes)
            .map_err(js)
        })
        .sync("p256Verify", |_, a| {
            Ok(Value::Bool(curves::p256_verify(
                &bytes(a, 0)?,
                &bytes(a, 1)?,
                &bytes(a, 2)?,
                a.bool(3)?,
                a.bool(4)?,
                curves::SigFormat::parse(&a.string(5)?).map_err(js)?,
            )))
        })
        .sync("mldsaKeygen", |_, a| {
            pair(pq::mldsa_keygen(a.u32(0)?, opt_bytes(a, 1)?.as_deref()))
        })
        .sync("mldsaSign", |_, a| {
            pq::mldsa_sign(
                a.u32(0)?,
                &bytes(a, 1)?,
                &bytes(a, 2)?,
                opt_bytes(a, 3)?.as_deref(),
                opt_bytes(a, 4)?.as_deref(),
            )
            .map(Value::Bytes)
            .map_err(js)
        })
        .sync("mldsaVerify", |_, a| {
            Ok(Value::Bool(pq::mldsa_verify(
                a.u32(0)?,
                &bytes(a, 1)?,
                &bytes(a, 2)?,
                &bytes(a, 3)?,
                opt_bytes(a, 4)?.as_deref(),
            )))
        })
        .sync("mlkemKeygen", |_, a| {
            pair(pq::mlkem_keygen(opt_bytes(a, 0)?.as_deref()))
        })
        .sync("mlkemEncapsulate", |_, a| {
            encapsulated(pq::mlkem_encapsulate(&bytes(a, 0)?))
        })
        .sync("mlkemDecapsulate", |_, a| {
            pq::mlkem_decapsulate(&bytes(a, 0)?, &bytes(a, 1)?)
                .map(Value::Bytes)
                .map_err(js)
        })
        .sync("xwingKeygen", |_, a| {
            pair(pq::xwing_keygen(opt_bytes(a, 0)?.as_deref()))
        })
        .sync("xwingEncapsulate", |_, a| {
            encapsulated(pq::xwing_encapsulate(
                &bytes(a, 0)?,
                opt_bytes(a, 1)?.as_deref(),
            ))
        })
        .sync("xwingDecapsulate", |_, a| {
            pq::xwing_decapsulate(&bytes(a, 0)?, &bytes(a, 1)?)
                .map(Value::Bytes)
                .map_err(js)
        })
}

fn pair(r: crate::error::Result<pq::KeyPair>) -> R<Value> {
    let k = r.map_err(js)?;
    Ok(obj(vec![
        ("publicKey", Value::Bytes(k.public_key)),
        ("secretKey", Value::Bytes(k.secret_key)),
    ]))
}
fn encapsulated(r: crate::error::Result<pq::Encapsulated>) -> R<Value> {
    let e = r.map_err(js)?;
    Ok(obj(vec![
        ("cipherText", Value::Bytes(e.cipher_text)),
        ("sharedSecret", Value::Bytes(e.shared_secret)),
    ]))
}

fn level(a: &dyn Args, i: usize) -> R<i32> {
    Ok(if a.kind(i) == "number" {
        a.f64(i)? as i32
    } else {
        -1
    })
}

/// Node's buffer.kMaxLength in this host.
const MAX_OUTPUT: f64 = 4_294_967_295.0;

fn max_output(a: &dyn Args, i: usize) -> R<usize> {
    Ok(if a.kind(i) == "number" {
        a.f64(i)?.clamp(0.0, MAX_OUTPUT) as usize
    } else {
        MAX_OUTPUT as usize
    })
}

fn chunk(a: &dyn Args, i: usize) -> R<usize> {
    Ok(if a.kind(i) == "number" {
        (a.f64(i)? as usize).clamp(1, 16 << 20)
    } else {
        zlib::CHUNK
    })
}

pub fn zlib_module(owner: u32) -> Module {
    Module::new("zlib")
        .on_reset(move || zlib::reset_owner(owner))
        .sync("process", |_, a| {
            let kind = zlib::Kind::parse(&a.string(0)?).map_err(js)?;
            zlib::process(kind, a.bytes(1)?, level(a, 2)?, max_output(a, 3)?)
                .map(Value::Bytes)
                .map_err(js)
        })
        .task("processAsync", |_, a| {
            let kind = zlib::Kind::parse(&a.string(0)?).map_err(js)?;
            let (data, l, max) = (a.bytes(1)?.to_vec(), level(a, 2)?, max_output(a, 3)?);
            Ok(Box::new(move || {
                zlib::process(kind, &data, l, max)
                    .map(Value::Bytes)
                    .map_err(js)
            }))
        })
        .sync("create", move |_, a| {
            let _owner = handles::owned_by(owner);
            zlib::create(zlib::Kind::parse(&a.string(0)?).map_err(js)?, level(a, 1)?)
                .map(|h| Value::Number(h.into()))
                .map_err(js)
        })
        .sync("push", |_, a| {
            zlib::push(a.u32(0)?, a.bytes(1)?, a.bool(2)?, chunk(a, 3)?)
                .map(Value::Bytes)
                .map_err(js)
        })
        .sync("pull", |_, a| {
            zlib::pull(a.u32(0)?, chunk(a, 1)?)
                .map(Value::Bytes)
                .map_err(js)
        })
        .sync("free", |_, a| {
            zlib::free(a.u32(0)?);
            Ok(Value::Undefined)
        })
        .sync("crc32", |_, a| {
            let init = if a.kind(1) == "number" {
                a.f64(1)? as u32
            } else {
                0
            };
            with_bytes(a, 0, |d| Value::Number(zlib::crc32(d, init).into()))
        })
}

fn sql_in(v: Value) -> sqlite::SqlIn {
    match v {
        Value::Number(n) => sqlite::SqlIn::Number(n),
        Value::BigInt(n) => sqlite::SqlIn::BigInt(n),
        Value::Bool(b) => sqlite::SqlIn::Number(if b { 1.0 } else { 0.0 }),
        Value::String(s) => sqlite::SqlIn::Text(s),
        Value::Bytes(b) | Value::U8Array(b) => sqlite::SqlIn::Blob(b),
        Value::Shared(b) => sqlite::SqlIn::Blob(b.to_vec()),
        _ => sqlite::SqlIn::Null,
    }
}

fn params(a: &dyn Args, i: usize) -> R<sqlite::Params> {
    Ok(match a.value(i)? {
        Value::Array(items) => sqlite::Params::Positional(items.into_iter().map(sql_in).collect()),
        Value::Object(fields) => {
            sqlite::Params::Named(fields.into_iter().map(|(k, v)| (k, sql_in(v))).collect())
        }
        _ => sqlite::Params::None,
    })
}

fn lane_params(v: Value) -> sqlite::Params {
    match v {
        Value::Array(mut items) if items.len() == 1 && matches!(items[0], Value::Object(_)) => {
            let Some(Value::Object(fields)) = items.pop() else {
                unreachable!()
            };
            sqlite::Params::Named(fields.into_iter().map(|(k, v)| (k, sql_in(v))).collect())
        }
        Value::Array(items) => sqlite::Params::Positional(items.into_iter().map(sql_in).collect()),
        _ => sqlite::Params::None,
    }
}

fn lane_value(out: sqlite_lane::LaneOut) -> Value {
    match out {
        sqlite_lane::LaneOut::None | sqlite_lane::LaneOut::Row(None) => Value::Undefined,
        sqlite_lane::LaneOut::Count(n) => Value::Number(n as f64),
        sqlite_lane::LaneOut::Row(Some((cols, r))) => row(&cols, r, false, false),
        sqlite_lane::LaneOut::Rows(cols, rows) => Value::Rows {
            columns: cols.to_vec(),
            rows: rows
                .into_iter()
                .map(|r| r.into_iter().map(|v| sql_out(v, false)).collect())
                .collect(),
        },
    }
}

fn sql_out(v: sqlite::SqlOut, safe: bool) -> Value {
    match v {
        sqlite::SqlOut::Null => Value::Null,
        sqlite::SqlOut::Int(n) if safe => Value::BigInt(n),
        sqlite::SqlOut::Int(n) => Value::Number(n as f64),
        sqlite::SqlOut::Float(f) => Value::Number(f),
        sqlite::SqlOut::Text(s) => Value::String(s),
        sqlite::SqlOut::Blob(b) => Value::U8Array(b),
    }
}

fn row(cols: &[String], r: Vec<sqlite::SqlOut>, arrays: bool, safe: bool) -> Value {
    if arrays {
        Value::Array(r.into_iter().map(|v| sql_out(v, safe)).collect())
    } else {
        Value::Object(
            cols.iter()
                .cloned()
                .zip(r.into_iter().map(|v| sql_out(v, safe)))
                .collect(),
        )
    }
}

pub fn sqlite_module(owner: u32) -> Module {
    Module::new("sqlite")
        .on_reset(move || sqlite::reset_owner(owner))
        .sync("open", move |_, a| {
            let _owner = handles::owned_by(owner);
            sqlite::open(&a.string(0)?, a.bool(1)?, a.bool(2)?)
                .map(|h| Value::Number(h.into()))
                .map_err(js)
        })
        .sync("close", |_, a| {
            sqlite::close(a.u32(0)?)
                .map(|_| Value::Undefined)
                .map_err(js)
        })
        .sync("exec", |_, a| {
            sqlite::exec(a.u32(0)?, &a.string(1)?)
                .map(|_| Value::Undefined)
                .map_err(js)
        })
        .sync("prepare", move |_, a| {
            let _owner = handles::owned_by(owner);
            sqlite::prepare(a.u32(0)?, &a.string(1)?)
                .map(|h| Value::Number(h.into()))
                .map_err(js)
        })
        .sync("finalize", |_, a| {
            sqlite::finalize(a.u32(0)?);
            Ok(Value::Undefined)
        })
        .sync("columns", |_, a| {
            sqlite::columns(a.u32(0)?)
                .map(|c| Value::Array(c.iter().cloned().map(Value::String).collect()))
                .map_err(js)
        })
        .sync("run", |_, a| {
            let r = sqlite::run(a.u32(0)?, &params(a, 1)?).map_err(js)?;
            Ok(obj(vec![
                ("changes", Value::Number(r.changes as f64)),
                ("lastInsertRowid", Value::Number(r.last_insert_rowid as f64)),
            ]))
        })
        .sync("all", |_, a| {
            let h = a.u32(0)?;
            let (arrays, safe) = (a.bool(2)?, a.bool(3)?);
            let cols = sqlite::columns(h).map_err(js)?;
            let rows = sqlite::all(h, &params(a, 1)?).map_err(js)?;
            if !arrays {
                return Ok(Value::Rows {
                    columns: cols.to_vec(),
                    rows: rows
                        .into_iter()
                        .map(|r| r.into_iter().map(|v| sql_out(v, safe)).collect())
                        .collect(),
                });
            }
            Ok(Value::Array(
                rows.into_iter()
                    .map(|r| row(&cols, r, arrays, safe))
                    .collect(),
            ))
        })
        .sync("get", |_, a| {
            let h = a.u32(0)?;
            let (arrays, safe) = (a.bool(2)?, a.bool(3)?);
            let cols = sqlite::columns(h).map_err(js)?;
            Ok(sqlite::get(h, &params(a, 1)?)
                .map_err(js)?
                .map_or(Value::Undefined, |r| row(&cols, r, arrays, safe)))
        })
        .sync("laneOpen", move |_, a| {
            let _owner = handles::owned_by(owner);
            let n =
                |k: &str, d: f64| a.prop(0, k).ok().and_then(|v| num(Some(&v))).unwrap_or(d) as i64;
            sqlite_lane::lane_open(sqlite_lane::LaneConfig {
                busy_timeout_ms: n("busyTimeoutMs", 5000.0),
                auto_checkpoint_pages: n("autoCheckpointPages", 1000.0),
                journal_size_limit_bytes: n("journalSizeLimitBytes", 67_108_864.0),
                page_cache_kib: n("pageCacheKiB", -8192.0),
                cache_size: n("cacheSize", 256.0).max(1) as usize,
            })
            .map(|h| Value::Number(h.into()))
            .map_err(js)
        })
        .promise("laneRequest", |_, a, resolver| {
            let lane = a.u32(0)?;
            let db = a.u32(1)?;
            let op = a.string(2)?;
            let text = if matches!(a.kind(3), "string") {
                a.string(3)?
            } else {
                String::new()
            };
            let params = lane_params(a.value(4)?);
            let op = match op.as_str() {
                "open" => sqlite_lane::LaneOp::Open {
                    path: text,
                    auto_checkpoint_pages: num(Some(&a.value(5)?)).map(|v| v as i64),
                },
                "close" => sqlite_lane::LaneOp::Close,
                "exec" => sqlite_lane::LaneOp::Exec(text),
                "run" => sqlite_lane::LaneOp::Run(text, params),
                "runCounted" => sqlite_lane::LaneOp::RunCounted(text, params),
                "get" => sqlite_lane::LaneOp::Get(text, params),
                "all" => sqlite_lane::LaneOp::All(text, params),
                other => return Err(JsError::new(format!("Unknown database request {other}"))),
            };
            sqlite_lane::lane_request(lane, db, op, move |r| {
                match r {
                    Ok(out) => resolver.resolve(lane_value(out)),
                    Err(e) => resolver.reject(js(e)),
                };
            });
            Ok(())
        })
        .sync("checkpointOffThread", move |_, a| {
            let _owner = handles::owned_by(owner);
            sqlite_checkpoint::checkpoint_off_thread(a.u32(0)?)
                .map(|h| Value::Number(h.into()))
                .map_err(js)
        })
        .sync("checkpointRelease", |_, a| {
            sqlite_checkpoint::release(a.u32(0)?);
            Ok(Value::Undefined)
        })
        .sync("laneClose", |_, a| {
            sqlite_lane::lane_close(a.u32(0)?);
            Ok(Value::Undefined)
        })
        .sync("inTransaction", |_, a| {
            sqlite::in_transaction(a.u32(0)?)
                .map(Value::Bool)
                .map_err(js)
        })
}

enum Src {
    Bytes(Vec<u8>),
    Path(String),
}
impl Src {
    fn read(a: &dyn Args, i: usize) -> R<Src> {
        Ok(if a.kind(i) == "string" {
            Src::Path(a.string(i)?)
        } else {
            Src::Bytes(a.bytes(i)?.to_vec())
        })
    }
    fn get(&self) -> image::Source<'_> {
        match self {
            Src::Bytes(b) => image::Source::Bytes(b),
            Src::Path(p) => image::Source::Path(p),
        }
    }
}

fn rgb(v: Option<&Value>) -> image::Rgb {
    image::Rgb {
        r: num(v.and_then(|c| field(c, "r"))).unwrap_or(0.0),
        g: num(v.and_then(|c| field(c, "g"))).unwrap_or(0.0),
        b: num(v.and_then(|c| field(c, "b"))).unwrap_or(0.0),
    }
}

fn transform_args(a: &dyn Args) -> R<(Src, image::Ops, image::OutFormat, u8)> {
    let src = Src::read(a, 0)?;
    let o = a.value(1)?;
    let out = a.value(2)?;
    let mut ops = image::Ops::default();
    if let Some(r) = field(&o, "resize") {
        ops.resize = Some((
            num(field(r, "width")).unwrap_or(0.0) as u32,
            num(field(r, "height")).unwrap_or(0.0) as u32,
            text(field(r, "fit")).map(image::Fit::parse),
        ));
    }
    ops.rotate = num(field(&o, "rotate")).unwrap_or(0.0) as i32;
    ops.flip_x = flag(field(&o, "flipX"));
    ops.flip_y = flag(field(&o, "flipY"));
    if let Some(c) = field(&o, "crop") {
        let g = |k| num(field(c, k)).unwrap_or(0.0) as u32;
        ops.crop = Some((g("x"), g("y"), g("width"), g("height")));
    }
    if let Some(t) = field(&o, "trimBottom") {
        let g = |k, d| num(field(t, k)).unwrap_or(d).max(0.0) as u32;
        ops.trim_bottom = Some((g("pad", 0.0), g("minHeight", 1.0), g("tolerance", 18.0)));
    }
    let format = image::OutFormat::parse(text(field(&out, "format")).unwrap_or("png")).map_err(js)?;
    let quality = num(field(&out, "quality")).unwrap_or(80.0) as u8;
    Ok((src, ops, format, quality))
}

fn transformed(src: &Src, ops: &image::Ops, format: image::OutFormat, quality: u8) -> R<Value> {
    let t = image::transform(&src.get(), ops, format, quality).map_err(js)?;
    Ok(match t.drawn {
        Some(d) => obj(vec![("data", Value::Bytes(t.bytes)), ("drawn", Value::Number(d.into()))]),
        None => Value::Bytes(t.bytes),
    })
}

pub fn image_module() -> Module {
    Module::new("image")
        .sync("probe", |_, a| {
            let src = Src::read(a, 0)?;
            Ok(image::probe(&src.get()).map_or(Value::Null, |p| {
                obj(vec![
                    ("width", p.width.into()),
                    ("height", p.height.into()),
                    ("format", p.format.into()),
                    ("orientation", Value::Number(p.orientation.into())),
                ])
            }))
        })
        .task("transformAsync", |_, a| {
            let (src, ops, format, quality) = transform_args(a)?;
            Ok(Box::new(move || transformed(&src, &ops, format, quality)))
        })
        .sync("transform", |_, a| {
            let (src, ops, format, quality) = transform_args(a)?;
            transformed(&src, &ops, format, quality)
        })
        .sync("decodeRgba", |_, a| {
            let src = Src::read(a, 0)?;
            let d = image::decode_rgba(&src.get()).map_err(js)?;
            Ok(obj(vec![
                ("width", d.width.into()),
                ("height", d.height.into()),
                ("data", Value::Bytes(d.data)),
            ]))
        })
        .sync("encodeRgba", |_, a| {
            let format = image::OutFormat::parse(&a.string(3)?).map_err(js)?;
            let q = if a.kind(4) == "number" {
                a.f64(4)? as u8
            } else {
                80
            };
            image::encode_rgba(a.bytes(0)?, a.u32(1)?, a.u32(2)?, format, q)
                .map(Value::Bytes)
                .map_err(js)
        })
        .task("renderGradientAsync", |_, a| {
            let p = a.value(0)?;
            let blobs = match field(&p, "blobs") {
                Some(Value::Array(items)) => items
                    .iter()
                    .map(|b| image::Blob {
                        x: num(field(b, "x")).unwrap_or(0.0),
                        y: num(field(b, "y")).unwrap_or(0.0),
                        radius: num(field(b, "radius")).unwrap_or(0.0),
                        alpha: num(field(b, "alpha")).unwrap_or(0.0),
                        color: rgb(field(b, "color")),
                    })
                    .collect(),
                _ => Vec::new(),
            };
            let plan = image::GradientPlan {
                bg: rgb(field(&p, "bg")),
                blobs,
                overlay_alpha: num(field(&p, "overlayAlpha")).unwrap_or(0.25),
            };
            let (w, h) = (a.u32(1)?, a.u32(2)?);
            let out = a.value(3)?;
            let dir = text(field(&out, "dir")).unwrap_or_default().to_string();
            let name = text(field(&out, "fileName"))
                .unwrap_or_default()
                .to_string();
            Ok(Box::new(move || {
                let r = image::render_gradient_file(&plan, w, h, &dir, &name).map_err(js)?;
                Ok(obj(vec![
                    ("path", r.path.into()),
                    ("width", r.width.into()),
                    ("height", r.height.into()),
                ]))
            }))
        })
}

pub fn markdown_module() -> Module {
    Module::new("markdown")
        .sync("inlineText", |_, a| {
            let o = if a.len() > 1 {
                a.value(1)?
            } else {
                Value::Undefined
            };
            Ok(Value::String(markdown::inline_text(
                &a.string(0)?,
                &markdown::InlineOptions {
                    strikethrough: field(&o, "strikethrough")
                        .is_none_or(|v| matches!(v, Value::Bool(true))),
                },
            )))
        })
        .sync("plainText", |_, a| {
            let o = if a.len() > 1 {
                a.value(1)?
            } else {
                Value::Undefined
            };
            let on = |k| field(&o, k).is_none_or(|v| matches!(v, Value::Bool(true)));
            Ok(Value::String(markdown::plain_text(
                &a.string(0)?,
                &markdown::PlainOptions {
                    tables: on("tables"),
                    strikethrough: on("strikethrough"),
                    tasklists: on("tasklists"),
                },
            )))
        })
}

#[cfg(feature = "intl")]
type IntlInput = (Option<f64>, Option<String>, Option<Vec<String>>);

#[cfg(feature = "intl")]
fn intl_input(a: &dyn Args, i: usize) -> R<IntlInput> {
    Ok(match a.kind(i) {
        "string" => (None, Some(a.string(i)?), None),
        "array" => (None, None, Some(strings(a.value(i)?))),
        "bigint" => (Some(a.bigint(i)? as f64), None, None),
        _ => (Some(a.f64(i)?), None, None),
    })
}

#[cfg(feature = "intl")]
fn with_input<T>(
    a: &dyn Args,
    i: usize,
    f: impl FnOnce(intl::Input) -> crate::error::Result<T>,
) -> R<T> {
    let (n, s, l) = intl_input(a, i)?;
    let input = match (&n, &s, &l) {
        (Some(n), _, _) => intl::Input::Number(*n),
        (_, Some(s), _) => intl::Input::Text(s),
        (_, _, Some(l)) => intl::Input::List(l),
        _ => intl::Input::Number(f64::NAN),
    };
    f(input).map_err(js)
}

#[cfg(feature = "intl")]
pub fn intl_module(owner: u32) -> Module {
    Module::new("intl")
        .on_reset(move || intl::reset_owner(owner))
        .sync("create", move |_, a| {
            let _owner = handles::owned_by(owner);
            intl::create(&a.string(0)?, &strings(a.value(1)?), &a.string(2)?)
                .map(|h| Value::Number(h.into()))
                .map_err(js)
        })
        .sync("resolved", |_, a| {
            intl::resolved(a.u32(0)?).map(Value::String).map_err(js)
        })
        .sync("format", |_, a| {
            let (h, unit) = (a.u32(0)?, a.opt_string(2)?);
            with_input(a, 1, |v| intl::format(h, v, unit.as_deref())).map(Value::String)
        })
        .sync("formatToParts", |_, a| {
            let (h, unit) = (a.u32(0)?, a.opt_string(2)?);
            let parts = with_input(a, 1, |v| intl::format_to_parts(h, v, unit.as_deref()))?;
            Ok(Value::Array(
                parts
                    .into_iter()
                    .flat_map(|(k, v)| [Value::String(k.to_string()), Value::String(v)])
                    .collect(),
            ))
        })
        .sync("formatRange", |_, a| {
            intl::format_range(a.u32(0)?, a.f64(1)?, a.f64(2)?)
                .map(Value::String)
                .map_err(js)
        })
        .sync("select", |_, a| {
            intl::select(a.u32(0)?, a.f64(1)?)
                .map(Into::into)
                .map_err(js)
        })
        .sync("compare", |_, a| {
            intl::compare(a.u32(0)?, &a.string(1)?, &a.string(2)?)
                .map(|c| Value::Number(c.into()))
                .map_err(js)
        })
        .sync("segment", |_, a| {
            intl::segment(a.u32(0)?, &a.string(1)?)
                .map(Value::I32Array)
                .map_err(js)
        })
        .sync("canonicalize", |_, a| {
            intl::canonicalize(&strings(a.value(0)?))
                .map(|l| Value::Array(l.into_iter().map(Value::String).collect()))
                .map_err(js)
        })
        .sync("supported", |_, a| {
            Ok(Value::Array(
                intl::supported(&strings(a.value(1)?))
                    .into_iter()
                    .map(Value::String)
                    .collect(),
            ))
        })
        .sync("zoneOffset", |_, a| {
            intl::zone_offset(&a.string(0)?, a.f64(1)?)
                .map(Value::Number)
                .map_err(js)
        })
        .sync("free", |_, a| {
            intl::free(a.u32(0)?);
            Ok(Value::Undefined)
        })
}

/// The data namespaces: crypto, zlib, sqlite, image, markdown, intl.
/// The data namespaces for one VM: handles they create belong to it, and its resets (a reboot, or a worker VM
/// stopping) close them.
pub fn modules() -> Vec<Module> {
    let owner = handles::new_owner();
    vec![
        crypto_module(owner),
        zlib_module(owner),
        sqlite_module(owner),
        image_module(),
        markdown_module(),
        #[cfg(feature = "intl")]
        intl_module(owner),
    ]
}
