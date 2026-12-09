use std::io::{self, Write as _};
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

/// Decompression that produces at most `max` bytes per `pull`, so a small hostile input can't expand into one
/// unbounded allocation: callers pull output as their consumer takes it.
pub enum Format {
    Gzip,
    Zlib,
    Raw,
    /// HTTP `deflate`: zlib when the first two bytes are a zlib header, raw deflate otherwise.
    Deflate,
    Brotli,
}

#[derive(Default)]
struct Feed {
    buf: Vec<u8>,
    pos: usize,
    eof: bool,
}

impl Feed {
    fn pending(&self) -> &[u8] {
        &self.buf[self.pos..]
    }
    fn push(&mut self, data: &[u8]) {
        if self.pos == self.buf.len() {
            self.buf.clear();
            self.pos = 0;
        } else if self.pos > self.buf.len() / 2 {
            self.buf.drain(..self.pos);
            self.pos = 0;
        }
        self.buf.extend_from_slice(data);
    }
}

fn would_block() -> io::Error {
    io::Error::from(io::ErrorKind::WouldBlock)
}

fn truncated() -> io::Error {
    io::Error::new(io::ErrorKind::UnexpectedEof, "unexpected end of file")
}

impl io::Read for Feed {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        let src = io::BufRead::fill_buf(self)?;
        let n = src.len().min(out.len());
        out[..n].copy_from_slice(&src[..n]);
        io::BufRead::consume(self, n);
        Ok(n)
    }
}

impl io::BufRead for Feed {
    fn fill_buf(&mut self) -> io::Result<&[u8]> {
        if self.pos == self.buf.len() && !self.eof {
            return Err(would_block());
        }
        Ok(&self.buf[self.pos..])
    }
    fn consume(&mut self, n: usize) {
        self.pos = (self.pos + n).min(self.buf.len());
    }
}

type BrotliStateStd = brotli_decompressor::BrotliState<
    brotli_decompressor::StandardAlloc,
    brotli_decompressor::StandardAlloc,
    brotli_decompressor::StandardAlloc,
>;

enum Engine {
    Gzip(Box<flate2::bufread::MultiGzDecoder<Feed>>),
    Deflate {
        feed: Feed,
        d: Option<flate2::Decompress>,
        auto: bool,
        zlib: bool,
    },
    Brotli {
        feed: Feed,
        state: Box<BrotliStateStd>,
    },
}

pub struct Inflater {
    engine: Engine,
    done: bool,
}

impl Inflater {
    pub fn new(format: Format) -> Inflater {
        let deflate = |zlib: bool, auto: bool| Engine::Deflate {
            feed: Feed::default(),
            d: None,
            auto,
            zlib,
        };
        let engine = match format {
            Format::Gzip => Engine::Gzip(Box::new(flate2::bufread::MultiGzDecoder::new(
                Feed::default(),
            ))),
            Format::Zlib => deflate(true, false),
            Format::Raw => deflate(false, false),
            Format::Deflate => deflate(false, true),
            Format::Brotli => Engine::Brotli {
                feed: Feed::default(),
                state: Box::new(brotli_decompressor::BrotliState::new(
                    brotli_decompressor::StandardAlloc::default(),
                    brotli_decompressor::StandardAlloc::default(),
                    brotli_decompressor::StandardAlloc::default(),
                )),
            },
        };
        Inflater {
            engine,
            done: false,
        }
    }

    /// For an HTTP `content-encoding`: gzip, x-gzip, deflate, br.
    pub fn for_encoding(encoding: &str) -> Option<Inflater> {
        Some(Inflater::new(match encoding {
            "gzip" | "x-gzip" => Format::Gzip,
            "deflate" => Format::Deflate,
            "br" => Format::Brotli,
            _ => return None,
        }))
    }

    fn feed(&mut self) -> &mut Feed {
        match &mut self.engine {
            Engine::Gzip(d) => d.get_mut(),
            Engine::Deflate { feed, .. } | Engine::Brotli { feed, .. } => feed,
        }
    }

    pub fn push(&mut self, data: &[u8]) {
        self.feed().push(data);
    }

    /// No more input: the following pulls drain what is left, and the one that finds the stream cut short fails
    /// with `UnexpectedEof`.
    pub fn finish(&mut self) {
        self.feed().eof = true;
    }

    /// The decoder reached the end of its stream (bytes after it are ignored).
    pub fn is_done(&self) -> bool {
        self.done
    }

    /// Up to `max` decoded bytes; empty when it needs more input, or after `finish` once everything was pulled.
    pub fn pull(&mut self, max: usize) -> io::Result<Vec<u8>> {
        let mut out = vec![0u8; max];
        let mut n = 0;
        while n < max && !self.done {
            match self.step(&mut out[n..]) {
                Ok(0) => break,
                Ok(k) => n += k,
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                Err(e) => return Err(e),
            }
        }
        out.truncate(n);
        Ok(out)
    }

    fn step(&mut self, out: &mut [u8]) -> io::Result<usize> {
        match &mut self.engine {
            Engine::Gzip(d) => {
                let k = io::Read::read(d.as_mut(), out)?;
                if k == 0 {
                    self.done = true;
                }
                Ok(k)
            }
            Engine::Deflate {
                feed,
                d,
                auto,
                zlib,
            } => {
                if d.is_none() {
                    if *auto {
                        let head = feed.pending();
                        if head.len() < 2 && !feed.eof {
                            return Err(would_block());
                        }
                        *zlib = head.len() >= 2
                            && head[0] & 0x0f == 8
                            && (u16::from(head[0]) << 8 | u16::from(head[1])) % 31 == 0;
                    }
                    *d = Some(flate2::Decompress::new(*zlib));
                }
                let Some(d) = d.as_mut() else { return Ok(0) };
                loop {
                    let input = feed.pending();
                    let had_input = !input.is_empty();
                    let flush = if feed.eof {
                        flate2::FlushDecompress::Finish
                    } else {
                        flate2::FlushDecompress::None
                    };
                    let (in0, out0) = (d.total_in(), d.total_out());
                    let status = d
                        .decompress(input, out, flush)
                        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
                    let consumed = (d.total_in() - in0) as usize;
                    let produced = (d.total_out() - out0) as usize;
                    feed.pos += consumed;
                    if status == flate2::Status::StreamEnd {
                        self.done = true;
                        return Ok(produced);
                    }
                    if produced > 0 {
                        return Ok(produced);
                    }
                    if consumed == 0 || !had_input {
                        return Err(if feed.eof { truncated() } else { would_block() });
                    }
                }
            }
            Engine::Brotli { feed, state } => {
                let (mut avail_in, mut in_off) = (feed.buf.len() - feed.pos, feed.pos);
                let (mut avail_out, mut out_off, mut total) = (out.len(), 0usize, 0usize);
                let result = brotli_decompressor::BrotliDecompressStream(
                    &mut avail_in,
                    &mut in_off,
                    &feed.buf,
                    &mut avail_out,
                    &mut out_off,
                    out,
                    &mut total,
                    state,
                );
                feed.pos = in_off;
                match result {
                    brotli_decompressor::BrotliResult::ResultSuccess => {
                        self.done = true;
                        Ok(out_off)
                    }
                    brotli_decompressor::BrotliResult::NeedsMoreOutput => Ok(out_off),
                    brotli_decompressor::BrotliResult::NeedsMoreInput if out_off > 0 => Ok(out_off),
                    brotli_decompressor::BrotliResult::NeedsMoreInput => {
                        Err(if feed.eof { truncated() } else { would_block() })
                    }
                    brotli_decompressor::BrotliResult::ResultFailure => Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "invalid brotli stream",
                    )),
                }
            }
        }
    }
}

/// Output per `pull` of a JS stream: Node's zlib chunk size times four.
pub const CHUNK: usize = 64 << 10;

enum Encoder {
    Deflate(flate2::write::ZlibEncoder<Vec<u8>>),
    DeflateRaw(flate2::write::DeflateEncoder<Vec<u8>>),
    Gzip(flate2::write::GzEncoder<Vec<u8>>),
}

impl Encoder {
    fn write(&mut self, data: &[u8]) -> io::Result<()> {
        match self {
            Encoder::Deflate(w) => w.write_all(data),
            Encoder::DeflateRaw(w) => w.write_all(data),
            Encoder::Gzip(w) => w.write_all(data),
        }
    }
    fn take(&mut self) -> Vec<u8> {
        std::mem::take(match self {
            Encoder::Deflate(w) => w.get_mut(),
            Encoder::DeflateRaw(w) => w.get_mut(),
            Encoder::Gzip(w) => w.get_mut(),
        })
    }
    fn finish(self) -> io::Result<Vec<u8>> {
        match self {
            Encoder::Deflate(w) => w.finish(),
            Encoder::DeflateRaw(w) => w.finish(),
            Encoder::Gzip(w) => w.finish(),
        }
    }
}

enum Coder {
    Encode(Option<Encoder>),
    Decode(Inflater),
}

struct Stream {
    kind: Kind,
    coder: Coder,
    finished: bool,
}

fn decode_error(kind: Kind, e: io::Error) -> NodeError {
    if e.kind() == io::ErrorKind::UnexpectedEof {
        unexpected_end()
    } else {
        zerr(kind, e)
    }
}

impl Stream {
    fn new(kind: Kind, l: i32) -> Result<Stream> {
        let v = Vec::new;
        let coder = match kind {
            Kind::Deflate => Coder::Encode(Some(Encoder::Deflate(
                flate2::write::ZlibEncoder::new(v(), level(l)),
            ))),
            Kind::DeflateRaw => Coder::Encode(Some(Encoder::DeflateRaw(
                flate2::write::DeflateEncoder::new(v(), level(l)),
            ))),
            Kind::Gzip => Coder::Encode(Some(Encoder::Gzip(
                flate2::GzBuilder::new()
                    .operating_system(GZIP_OS)
                    .write(v(), level(l)),
            ))),
            Kind::Inflate => Coder::Decode(Inflater::new(Format::Zlib)),
            Kind::InflateRaw => Coder::Decode(Inflater::new(Format::Raw)),
            Kind::Gunzip => Coder::Decode(Inflater::new(Format::Gzip)),
            Kind::BrotliDecompress => Coder::Decode(Inflater::new(Format::Brotli)),
            Kind::BrotliCompress => {
                return Err(NodeError::new(
                    "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
                    "brotliCompress is not available in this host",
                ));
            }
        };
        Ok(Stream {
            kind,
            coder,
            finished: false,
        })
    }

    fn push(&mut self, data: &[u8], last: bool, max: usize) -> Result<Vec<u8>> {
        let kind = self.kind;
        self.finished |= last;
        match &mut self.coder {
            Coder::Encode(slot) => {
                let Some(e) = slot.as_mut() else {
                    return Ok(Vec::new());
                };
                e.write(data).map_err(|err| zerr(kind, err))?;
                if last {
                    let Some(e) = slot.take() else {
                        return Ok(Vec::new());
                    };
                    e.finish().map_err(|err| zerr(kind, err))
                } else {
                    Ok(e.take())
                }
            }
            Coder::Decode(d) => {
                d.push(data);
                if last {
                    d.finish();
                }
                d.pull(max).map_err(|err| decode_error(kind, err))
            }
        }
    }

    fn pull(&mut self, max: usize) -> Result<Vec<u8>> {
        match &mut self.coder {
            Coder::Encode(_) => Ok(Vec::new()),
            Coder::Decode(d) => d.pull(max).map_err(|err| decode_error(self.kind, err)),
        }
    }
}

fn unexpected_end() -> NodeError {
    let mut e = NodeError::new("Z_BUF_ERROR", "unexpected end of file");
    e.errno = Some(-5);
    e
}

fn too_large(max: usize) -> NodeError {
    NodeError::range_error(
        "ERR_BUFFER_TOO_LARGE",
        format!("Cannot create a Buffer larger than {max} bytes"),
    )
}

/// One-shot (de)compression; `level` -1 is zlib's default. Decompressed output past `max_output` fails with
/// Node's ERR_BUFFER_TOO_LARGE.
pub fn process(kind: Kind, data: &[u8], level: i32, max_output: usize) -> Result<Vec<u8>> {
    let mut s = Stream::new(kind, level)?;
    let mut out = s.push(data, true, CHUNK.min(max_output.saturating_add(1)))?;
    if matches!(s.coder, Coder::Encode(_)) {
        return Ok(out);
    }
    loop {
        if out.len() > max_output {
            return Err(too_large(max_output));
        }
        let room = (max_output - out.len()).saturating_add(1).min(1 << 20);
        let more = s.pull(room)?;
        if more.is_empty() {
            return Ok(out);
        }
        out.extend_from_slice(&more);
    }
}

static STREAMS: LazyLock<Handles<Stream>> = LazyLock::new(Handles::default);

fn gone() -> NodeError {
    NodeError::new("ERR_ZLIB_BINDING_CLOSED", "zlib binding closed")
}

pub fn create(kind: Kind, level: i32) -> Result<u32> {
    Ok(STREAMS.insert(Stream::new(kind, level)?))
}

/// Feeds a chunk (`last`: the input ends here) and returns up to `max` bytes of output; `pull` returns the rest.
/// A stream is freed once it fails, or once `last` was pushed and its output is drained.
pub fn push(handle: u32, data: &[u8], last: bool, max: usize) -> Result<Vec<u8>> {
    settle(
        handle,
        STREAMS
            .with(handle, |s| s.push(data, last, max))
            .ok_or_else(gone)?,
    )
}

/// The next `max` bytes of output; empty when the stream needs input (or, after `last`, is drained and freed).
pub fn pull(handle: u32, max: usize) -> Result<Vec<u8>> {
    settle(
        handle,
        STREAMS.with(handle, |s| s.pull(max)).ok_or_else(gone)?,
    )
}

fn settle(handle: u32, r: Result<Vec<u8>>) -> Result<Vec<u8>> {
    let drained = matches!(&r, Ok(out) if out.is_empty());
    if r.is_err() || (drained && STREAMS.with(handle, |s| s.finished).unwrap_or(false)) {
        STREAMS.remove(handle);
    }
    r
}

pub fn free(handle: u32) {
    STREAMS.remove(handle);
}

pub fn reset_owner(owner: u32) {
    drop(STREAMS.drain_owner(owner));
}
pub fn crc32(data: &[u8], initial: u32) -> u32 {
    let mut h = crc32fast::Hasher::new_with_initial(initial);
    h.update(data);
    h.finalize()
}
