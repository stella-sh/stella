//! Streaming response-body decoding for fetch (gzip, deflate, br) on the engine's flate2 and brotli-decompressor.

use std::io::Write;

pub enum Decoder {
    Gzip(flate2::write::MultiGzDecoder<Vec<u8>>),
    /// Undecided until the first bytes show a zlib header or raw deflate.
    Deflate(Option<DeflateKind>, Vec<u8>),
    Brotli(Box<brotli_decompressor::DecompressorWriter<Vec<u8>>>),
}

pub enum DeflateKind {
    Zlib(flate2::write::ZlibDecoder<Vec<u8>>),
    Raw(flate2::write::DeflateDecoder<Vec<u8>>),
}

impl Decoder {
    pub fn for_encoding(encoding: &str) -> Option<Decoder> {
        match encoding {
            "gzip" | "x-gzip" => Some(Decoder::Gzip(flate2::write::MultiGzDecoder::new(Vec::new()))),
            "deflate" => Some(Decoder::Deflate(None, Vec::new())),
            "br" => Some(Decoder::Brotli(Box::new(brotli_decompressor::DecompressorWriter::new(Vec::new(), 64 << 10)))),
            _ => None,
        }
    }

    pub fn push(&mut self, chunk: &[u8]) -> std::io::Result<Vec<u8>> {
        match self {
            Decoder::Gzip(d) => {
                d.write_all(chunk)?;
                Ok(std::mem::take(d.get_mut()))
            }
            Decoder::Brotli(d) => {
                d.write_all(chunk)?;
                Ok(std::mem::take(d.get_mut()))
            }
            Decoder::Deflate(kind, head) => {
                if kind.is_none() {
                    head.extend_from_slice(chunk);
                    if head.len() < 2 {
                        return Ok(Vec::new());
                    }
                    let zlib = head[0] & 0x0f == 8 && (u16::from(head[0]) << 8 | u16::from(head[1])) % 31 == 0;
                    *kind = Some(if zlib { DeflateKind::Zlib(flate2::write::ZlibDecoder::new(Vec::new())) } else { DeflateKind::Raw(flate2::write::DeflateDecoder::new(Vec::new())) });
                    let first = std::mem::take(head);
                    return self.push(&first);
                }
                match kind {
                    Some(DeflateKind::Zlib(d)) => {
                        d.write_all(chunk)?;
                        Ok(std::mem::take(d.get_mut()))
                    }
                    Some(DeflateKind::Raw(d)) => {
                        d.write_all(chunk)?;
                        Ok(std::mem::take(d.get_mut()))
                    }
                    None => Ok(Vec::new()),
                }
            }
        }
    }

    pub fn finish(&mut self) -> std::io::Result<Vec<u8>> {
        match self {
            Decoder::Gzip(d) => {
                d.try_finish()?;
                Ok(std::mem::take(d.get_mut()))
            }
            Decoder::Brotli(d) => {
                d.flush()?;
                Ok(std::mem::take(d.get_mut()))
            }
            Decoder::Deflate(Some(DeflateKind::Zlib(d)), _) => {
                d.try_finish()?;
                Ok(std::mem::take(d.get_mut()))
            }
            Decoder::Deflate(Some(DeflateKind::Raw(d)), _) => {
                d.try_finish()?;
                Ok(std::mem::take(d.get_mut()))
            }
            Decoder::Deflate(None, head) if head.is_empty() => Ok(Vec::new()),
            Decoder::Deflate(None, _) => Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "truncated deflate body")),
        }
    }
}