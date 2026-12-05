use std::io::Write as _;
use std::sync::LazyLock;

use flate2::Compression;

use crate::error::{NodeError, Result};
use crate::handles::Handles;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Deflate,
    DeflateRaw,
    Gzip,
    Inflate,
    InflateRaw,
    Gunzip,
    BrotliCompress,
    BrotliDecompress,
}

impl Kind {
    pub fn parse(s: &str) -> Result<Kind> {
        Ok(match s {
            "deflate" => Kind::Deflate,
            "deflateRaw" => Kind::DeflateRaw,
            "gzip" => Kind::Gzip,
            "inflate" => Kind::Inflate,
            "inflateRaw" => Kind::InflateRaw,
            "gunzip" => Kind::Gunzip,
            "brotliCompress" => Kind::BrotliCompress,
            "brotliDecompress" => Kind::BrotliDecompress,
            _ => {
                return Err(NodeError::type_error(
                    "ERR_INVALID_ARG_VALUE",
                    format!("Unknown zlib kind: {s}"),
                ));
            }
        })
    }
}

/// zlib's OS_CODE in a gzip header, as Node's bundled zlib writes it.
const GZIP_OS: u8 = if cfg!(windows) {
    10
} else if cfg!(target_os = "macos") {
    19
} else {
    3
};

enum Stream {
    Deflate(flate2::write::ZlibEncoder<Vec<u8>>),
    DeflateRaw(flate2::write::DeflateEncoder<Vec<u8>>),
    Gzip(flate2::write::GzEncoder<Vec<u8>>),
    Inflate(flate2::write::ZlibDecoder<Vec<u8>>),
    InflateRaw(flate2::write::DeflateDecoder<Vec<u8>>),
    Gunzip(flate2::write::MultiGzDecoder<Vec<u8>>),
    Brotli(Box<brotli_decompressor::DecompressorWriter<Vec<u8>>>),
}

fn level(l: i32) -> Compression {
    if (0..=9).contains(&l) {
        Compression::new(l as u32)
    } else {
        Compression::new(6)
    }
}

fn zerr(kind: Kind, e: std::io::Error) -> NodeError {
    let (code, errno) = match kind {
        Kind::Inflate | Kind::InflateRaw | Kind::Gunzip => ("Z_DATA_ERROR", -3),
        Kind::BrotliDecompress => ("ERR__ERROR_FORMAT_PADDING_1", -14),
        _ => ("Z_STREAM_ERROR", -2),
    };
    let message = match kind {
        Kind::Gunzip if e.to_string().contains("header") => "incorrect header check".to_string(),
        Kind::Inflate if e.to_string().contains("header") => "incorrect header check".to_string(),
        Kind::Inflate | Kind::InflateRaw | Kind::Gunzip => {
            "invalid stored block lengths".to_string()
        }
        _ => e.to_string(),
    };
    let mut err = NodeError::new(code, message);
    err.errno = Some(errno);
    err
}

impl Stream {
    fn new(kind: Kind, l: i32) -> Result<Stream> {
        let v = Vec::new;
        Ok(match kind {
            Kind::Deflate => Stream::Deflate(flate2::write::ZlibEncoder::new(v(), level(l))),
            Kind::DeflateRaw => {
                Stream::DeflateRaw(flate2::write::DeflateEncoder::new(v(), level(l)))
            }
            Kind::Gzip => Stream::Gzip(
                flate2::GzBuilder::new()
                    .operating_system(GZIP_OS)
                    .write(v(), level(l)),
            ),
            Kind::Inflate => Stream::Inflate(flate2::write::ZlibDecoder::new(v())),
            Kind::InflateRaw => Stream::InflateRaw(flate2::write::DeflateDecoder::new(v())),
            Kind::Gunzip => Stream::Gunzip(flate2::write::MultiGzDecoder::new(v())),
            Kind::BrotliDecompress => Stream::Brotli(Box::new(
                brotli_decompressor::DecompressorWriter::new(v(), 4096),
            )),
            Kind::BrotliCompress => {
                return Err(NodeError::new(
                    "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
                    "brotliCompress is not available in this host",
                ));
            }
        })
    }
    fn kind(&self) -> Kind {
        match self {
            Stream::Deflate(_) => Kind::Deflate,
            Stream::DeflateRaw(_) => Kind::DeflateRaw,
            Stream::Gzip(_) => Kind::Gzip,
            Stream::Inflate(_) => Kind::Inflate,
            Stream::InflateRaw(_) => Kind::InflateRaw,
            Stream::Gunzip(_) => Kind::Gunzip,
            Stream::Brotli(_) => Kind::BrotliDecompress,
        }
    }
    fn write(&mut self, data: &[u8]) -> std::io::Result<()> {
        match self {
            Stream::Deflate(w) => w.write_all(data),
            Stream::DeflateRaw(w) => w.write_all(data),
            Stream::Gzip(w) => w.write_all(data),
            Stream::Inflate(w) => w.write_all(data),
            Stream::InflateRaw(w) => w.write_all(data),
            Stream::Gunzip(w) => w.write_all(data),
            Stream::Brotli(w) => w.write_all(data),
        }
    }
    fn take(&mut self) -> Vec<u8> {
        std::mem::take(match self {
            Stream::Deflate(w) => w.get_mut(),
            Stream::DeflateRaw(w) => w.get_mut(),
            Stream::Gzip(w) => w.get_mut(),
            Stream::Inflate(w) => w.get_mut(),
            Stream::InflateRaw(w) => w.get_mut(),
            Stream::Gunzip(w) => w.get_mut(),
            Stream::Brotli(w) => w.get_mut(),
        })
    }
    fn finish(self) -> std::io::Result<Vec<u8>> {
        match self {
            Stream::Deflate(w) => w.finish(),
            Stream::DeflateRaw(w) => w.finish(),
            Stream::Gzip(w) => w.finish(),
            Stream::Inflate(w) => w.finish(),
            Stream::InflateRaw(w) => w.finish(),
            Stream::Gunzip(w) => w.finish(),
            Stream::Brotli(w) => w.into_inner().map_err(|_| {
                std::io::Error::new(std::io::ErrorKind::InvalidData, "unexpected end of file")
            }),
        }
    }
}

fn unexpected_end() -> NodeError {
    let mut e = NodeError::new("Z_BUF_ERROR", "unexpected end of file");
    e.errno = Some(-5);
    e
}

/// One-shot (de)compression; `level` -1 is zlib's default.
pub fn process(kind: Kind, data: &[u8], level: i32) -> Result<Vec<u8>> {
    let mut s = Stream::new(kind, level)?;
    s.write(data).map_err(|e| zerr(kind, e))?;
    let out = s.finish().map_err(|e| {
        if e.kind() == std::io::ErrorKind::InvalidData && kind == Kind::BrotliDecompress {
            unexpected_end()
        } else {
            zerr(kind, e)
        }
    })?;
    Ok(out)
}

static STREAMS: LazyLock<Handles<Stream>> = LazyLock::new(Handles::default);

pub fn create(kind: Kind, level: i32) -> Result<u32> {
    Ok(STREAMS.insert(Stream::new(kind, level)?))
}

/// Feeds a chunk and returns what came out; `last` flushes and frees the stream.
pub fn push(handle: u32, data: &[u8], last: bool) -> Result<Vec<u8>> {
    let gone = || NodeError::new("ERR_ZLIB_BINDING_CLOSED", "zlib binding closed");
    if last {
        let mut s = STREAMS.remove(handle).ok_or_else(gone)?;
        let kind = s.kind();
        s.write(data).map_err(|e| zerr(kind, e))?;
        return s.finish().map_err(|e| {
            if kind == Kind::BrotliDecompress {
                unexpected_end()
            } else {
                zerr(kind, e)
            }
        });
    }
    let r = STREAMS
        .with(handle, |s| {
            let kind = s.kind();
            s.write(data).map(|_| s.take()).map_err(|e| zerr(kind, e))
        })
        .ok_or_else(gone)?;
    if r.is_err() {
        STREAMS.remove(handle);
    }
    r
}

pub fn free(handle: u32) {
    STREAMS.remove(handle);
}

pub fn crc32(data: &[u8], initial: u32) -> u32 {
    let mut h = crc32fast::Hasher::new_with_initial(initial);
    h.update(data);
    h.finalize()
}
