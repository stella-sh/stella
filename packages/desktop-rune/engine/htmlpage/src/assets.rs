//! The assets of the owner's pinned game. They lead the file, one after another, before the module's script:
//!
//!   `// @rune/asset data:<type>;base64,<data>\n`                a text asset, given to the game as that string
//!   `// @rune/asset-bytes <type> <byte length>\n<bytes>\n`     a raw asset, read only when the game asks
//!
//! A raw asset stays in the file's own bytes, outside the script's memory. The game gets `{type, size, url, bytes()}`;
//! the `stella-asset:<n>` URL loads only in the page that owns it. The WebView fallback reads the same format
//! (desktop-rune/ui/views/pinned-game.ts).
use std::ops::Range;
use std::sync::Arc;

pub const MAX_ASSETS: usize = 2048;
/// One raw asset: what a page may load as one resource.
pub const MAX_ASSET_BYTES: usize = crate::net::MAX_BYTES as usize;
pub const SCHEME: &str = "stella-asset";
/// The script and its text assets: everything that goes into the script's own memory.
const MAX_TEXT: usize = 48 << 20;

enum Asset {
    Url(String),
    Raw { mime: String, range: Range<usize> },
}
#[derive(Default)]
pub struct Assets {
    file: Option<Arc<[u8]>>,
    list: Vec<Asset>,
}
impl std::fmt::Debug for Assets {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} assets", self.list.len())
    }
}

/// What a game is told of one asset.
pub enum Listed<'a> {
    Url(&'a str),
    Raw { mime: &'a str, size: usize },
}

impl Assets {
    /// Takes the leading assets off a pinned file; the rest is its script.
    pub fn split(file: Arc<[u8]>) -> Result<(Assets, String), String> {
        const TEXT: &[u8] = b"// @rune/asset ";
        const RAW: &[u8] = b"// @rune/asset-bytes ";
        let mut list = Vec::new();
        let mut raw = 0;
        let mut at = 0;
        loop {
            let rest = &file[at..];
            let (prefix, is_raw) = if rest.starts_with(TEXT) {
                (TEXT, false)
            } else if rest.starts_with(RAW) {
                (RAW, true)
            } else {
                break;
            };
            if list.len() >= MAX_ASSETS {
                return Err("too many game assets".into());
            }
            let end = rest.iter().position(|&b| b == b'\n').ok_or("missing game module after assets")?;
            let line = std::str::from_utf8(&rest[prefix.len()..end]).map_err(|_| "invalid game asset")?;
            let line = line.strip_suffix('\r').unwrap_or(line);
            at += end + 1;
            if !is_raw {
                if !line.starts_with("data:") {
                    return Err("invalid game asset".into());
                }
                list.push(Asset::Url(line.to_owned()));
                continue;
            }
            let (mime, size) = line.split_once(' ').ok_or("invalid game asset")?;
            let size = size.parse::<usize>().ok().filter(|&n| n <= MAX_ASSET_BYTES).ok_or("game asset size")?;
            if mime.len() > 100 || !mime.contains('/') || !mime.bytes().all(|b| b.is_ascii_graphic()) {
                return Err("game asset type".into());
            }
            if file.get(at + size) != Some(&b'\n') {
                return Err("game asset length".into());
            }
            list.push(Asset::Raw { mime: mime.to_owned(), range: at..at + size });
            raw += size;
            at += size + 1;
        }
        if file.len() - raw > MAX_TEXT {
            return Err("too much game text: pack large files as raw assets".into());
        }
        let script = std::str::from_utf8(&file[at..]).map_err(|_| "game script is not UTF-8")?.to_owned();
        Ok((Assets { file: (raw > 0).then_some(file), list }, script))
    }

    pub fn list(&self) -> impl Iterator<Item = Listed<'_>> {
        self.list.iter().map(|asset| match asset {
            Asset::Url(url) => Listed::Url(url),
            Asset::Raw { mime, range } => Listed::Raw { mime, size: range.len() },
        })
    }

    fn raw(&self, n: usize) -> Option<(&str, &[u8])> {
        match self.list.get(n)? {
            Asset::Raw { mime, range } => Some((mime, self.file.as_ref()?.get(range.clone())?)),
            Asset::Url(_) => None,
        }
    }

    pub fn read(&self, n: usize, offset: usize, length: usize) -> Option<Vec<u8>> {
        let (_, bytes) = self.raw(n)?;
        Some(bytes.get(offset..offset.checked_add(length)?)?.to_vec())
    }

    /// The type and bytes behind a `stella-asset:` URL.
    pub fn url(&self, url: &str) -> Option<(&str, &[u8])> {
        self.raw(url.strip_prefix(SCHEME)?.strip_prefix(':')?.parse().ok()?)
    }
}
