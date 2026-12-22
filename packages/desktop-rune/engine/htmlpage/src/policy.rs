//! What a page may load, and from where: the same reach the WebView gave it.
//!
//! - A local document (a `file:` page, the canvas tab) gets the canvas CSP (`packages/contracts/canvas-host.ts`):
//!   scripts, styles, fonts and images from its own folder (canonical, no `..`, no hidden names, no symlink out),
//!   scripts, styles, fonts and `fetch` from the CDN list over https, images from any https host, and no `fetch` of
//!   files at all (`connect-src` has no `'self'`).
//! - An HTML View or App (an `html=` page, no folder) reads no files apart from the fonts Stella serves it, and reaches
//!   the network as a WebView page with no policy does.
//! - Either way the network is the public internet only (loopback, private, link-local, CGNAT and the like are refused
//!   at connect time, every redirect included), as Views' `publicFetch` is; `STELLA_VIEWS_LOCAL_NETWORK=1` lifts that.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::{Component, Path, PathBuf};
use std::sync::{OnceLock, RwLock};

use url::Url;

/// What a load is for (`Sec-Fetch-Dest`), which decides the origins it may reach.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Dest {
    Image,
    Style,
    Font,
    Script,
    /// `fetch` / `XMLHttpRequest`.
    Connect,
    Frame,
}

/// The request header Blitz's loads say their destination in.
pub const DEST_HEADER: &str = "sec-fetch-dest";

impl Dest {
    pub fn from_header(v: Option<&str>) -> Dest {
        match v {
            Some("image") => Dest::Image,
            Some("font") => Dest::Font,
            Some("script") => Dest::Script,
            Some("iframe") | Some("document") => Dest::Frame,
            // Stylesheets, and anything untagged, get the stricter subresource rule.
            _ => Dest::Style,
        }
    }
}

/// The canvas CSP's CDN origins (`CANVAS_CDN_SOURCES`).
pub const CDN_ORIGINS: &[&str] =
    &["cdn.jsdelivr.net", "unpkg.com", "cdnjs.cloudflare.com", "cdn.tailwindcss.com", "fonts.googleapis.com", "fonts.gstatic.com", "esm.sh"];

#[derive(Clone, Debug)]
enum Scope {
    /// A local document: its folder as written and as resolved.
    Folder { lexical: PathBuf, canonical: PathBuf },
    /// An HTML View or App, or a document whose folder can't be resolved: no files.
    NoFiles,
    /// A verified, standalone App: no network, local files, custom schemes or URL code.
    Offline,
}

/// What a page may load.
#[derive(Clone, Debug)]
pub struct Policy {
    scope: Scope,
    /// A pinned game's own raw assets: the one thing besides `data:` an offline page can load.
    pub(crate) assets: Option<std::sync::Arc<crate::assets::Assets>>,
}

/// Where an allowed load goes.
pub enum Allowed {
    Data,
    /// One of the page's own raw assets.
    Asset(std::sync::Arc<crate::assets::Assets>),
    File(PathBuf),
    Network,
    /// A scheme the embedder serves (its own), for images only; it decides.
    Embedder,
}

fn stella_fonts() -> &'static RwLock<Vec<PathBuf>> {
    static DIRS: OnceLock<RwLock<Vec<PathBuf>>> = OnceLock::new();
    DIRS.get_or_init(|| RwLock::new(Vec::new()))
}

/// Folders of font files Stella itself serves pages (its Mona Sans): any page may load a font file from them.
pub fn serve_fonts_from(dirs: &[PathBuf]) {
    let canonical: Vec<PathBuf> = dirs.iter().filter_map(|d| std::fs::canonicalize(d).ok()).collect();
    *stella_fonts().write().unwrap_or_else(|e| e.into_inner()) = canonical;
}

fn hidden(rest: &Path) -> bool {
    rest.components().any(|c| match c {
        Component::Normal(s) => s.to_string_lossy().starts_with('.'),
        _ => true,
    })
}

fn stella_font(path: &Path) -> Option<PathBuf> {
    let canon = std::fs::canonicalize(path).ok()?;
    let ext = canon.extension()?.to_string_lossy().to_ascii_lowercase();
    if !matches!(ext.as_str(), "ttf" | "otf" | "woff" | "woff2") {
        return None;
    }
    let dirs = stella_fonts().read().unwrap_or_else(|e| e.into_inner());
    dirs.iter().any(|d| canon.strip_prefix(d).is_ok_and(|rest| !rest.as_os_str().is_empty() && !hidden(rest))).then_some(canon)
}

fn private_network_allowed() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    *ON.get_or_init(|| std::env::var("STELLA_VIEWS_LOCAL_NETWORK").is_ok_and(|v| v == "1"))
}

impl Policy {
    pub(crate) fn offline(assets: Option<std::sync::Arc<crate::assets::Assets>>) -> Policy {
        Policy { scope: Scope::Offline, assets }
    }

    pub(crate) fn is_offline(&self) -> bool {
        matches!(self.scope, Scope::Offline)
    }

    /// The policy for a page opened with `base_url`: a `file:` URL is a local document in that folder; anything
    /// else (an HTML View's `html=`) is a page with no folder.
    pub fn for_page(base_url: Option<&str>) -> Policy {
        let folder = base_url
            .and_then(|u| Url::parse(u).ok())
            .filter(|u| u.scheme() == "file")
            .and_then(|u| u.to_file_path().ok())
            .and_then(|p| p.parent().map(Path::to_path_buf));
        let scope = match folder {
            Some(lexical) => match std::fs::canonicalize(&lexical) {
                Ok(canonical) => Scope::Folder { lexical, canonical },
                Err(_) => Scope::NoFiles,
            },
            None => Scope::NoFiles,
        };
        Policy { scope, assets: None }
    }

    /// Whether this page is a local document (the canvas tab) rather than an HTML View.
    pub fn is_document(&self) -> bool {
        matches!(self.scope, Scope::Folder { .. })
    }

    /// Whether `url` may be loaded for `dest`, and where it goes; the reason when not.
    pub fn check(&self, url: &Url, dest: Dest) -> Result<Allowed, String> {
        if self.is_offline() {
            return if url.scheme() == "data" && matches!(dest, Dest::Image | Dest::Font | Dest::Connect) {
                Ok(Allowed::Data)
            } else if url.scheme() == crate::assets::SCHEME
                && matches!(dest, Dest::Image | Dest::Connect)
                && let Some(assets) = &self.assets
            {
                Ok(Allowed::Asset(assets.clone()))
            } else {
                Err("standalone Apps can load only embedded resources".into())
            };
        }
        if dest == Dest::Frame {
            return Err("pages can't load frames".into());
        }
        match url.scheme() {
            "data" => Ok(Allowed::Data),
            "file" => self.file(url, dest).map(Allowed::File),
            "http" | "https" => self.origin(url, dest).map(|()| Allowed::Network),
            // A Stella scheme the embedder answers (a View's Drive picture) is something the page may show, never
            // read: only images go there, never fetch/XHR, scripts, styles or fonts (a drawn image taints its canvas).
            _ if dest == Dest::Image => Ok(Allowed::Embedder),
            scheme => Err(format!("{scheme}: is only for images")),
        }
    }

    fn file(&self, url: &Url, dest: Dest) -> Result<PathBuf, String> {
        let path = url.to_file_path().map_err(|()| "not a file path".to_string())?;
        if dest == Dest::Font
            && let Some(font) = stella_font(&path)
        {
            return Ok(font);
        }
        let Scope::Folder { lexical, canonical } = &self.scope else {
            return Err("this page may not read files".into());
        };
        if dest == Dest::Connect {
            return Err("pages may not fetch files".into());
        }
        // As written: inside the folder, no `..`, no hidden names. As resolved: still inside (no symlink out).
        let written = path.strip_prefix(lexical).map_err(|_| "outside the page's folder".to_string())?;
        if written.as_os_str().is_empty() || hidden(written) {
            return Err("outside the page's folder".into());
        }
        let resolved = std::fs::canonicalize(&path).map_err(|e| e.to_string())?;
        let rest = resolved.strip_prefix(canonical).map_err(|_| "outside the page's folder".to_string())?;
        if rest.as_os_str().is_empty() || hidden(rest) {
            return Err("outside the page's folder".into());
        }
        Ok(resolved)
    }

    fn origin(&self, url: &Url, dest: Dest) -> Result<(), String> {
        if !self.is_document() {
            return Ok(());
        }
        let https = url.scheme() == "https";
        let cdn = https && url.port().is_none() && url.host_str().is_some_and(|h| CDN_ORIGINS.contains(&h));
        match dest {
            Dest::Image if https => Ok(()),
            Dest::Style | Dest::Font | Dest::Script | Dest::Connect if cdn => Ok(()),
            _ => Err(format!("{} isn't an origin this page may load {dest:?} from", url.origin().ascii_serialization())),
        }
    }
}

/// Whether a connection to `ip` is allowed: the public internet only (see `packages/views/src/network.ts`).
pub fn reachable(ip: IpAddr) -> bool {
    private_network_allowed() || is_public(ip)
}

fn is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => public_v4(v4),
        IpAddr::V6(v6) => public_v6(v6),
    }
}

fn public_v4(ip: Ipv4Addr) -> bool {
    const PRIVATE: [(u32, u32); 15] = [
        (0x0000_0000, 8),  // "this network"
        (0x0a00_0000, 8),  // private
        (0x6440_0000, 10), // carrier-grade NAT (Tailscale)
        (0x7f00_0000, 8),  // loopback
        (0xa9fe_0000, 16), // link-local
        (0xac10_0000, 12), // private
        (0xc000_0000, 24), // IETF protocol assignments
        (0xc000_0200, 24), // documentation
        (0xc058_6300, 24), // 6to4 relay anycast
        (0xc0a8_0000, 16), // private
        (0xc612_0000, 15), // benchmarking
        (0xc633_6400, 24), // documentation
        (0xcb00_7100, 24), // documentation
        (0xe000_0000, 4),  // multicast
        (0xf000_0000, 4),  // reserved, broadcast
    ];
    let v = u32::from(ip);
    !PRIVATE.iter().any(|&(base, bits)| v & (u32::MAX << (32 - bits)) == base)
}

fn embedded_v4(high: u16, low: u16) -> Ipv4Addr {
    Ipv4Addr::from(((high as u32) << 16) | low as u32)
}

fn public_v6(ip: Ipv6Addr) -> bool {
    let g = ip.segments();
    let zero_until = |n: usize| g[..n].iter().all(|&x| x == 0);
    if zero_until(8) || (zero_until(7) && g[7] == 1) {
        return false; // unspecified, loopback
    }
    if zero_until(5) && g[5] == 0xffff {
        return public_v4(embedded_v4(g[6], g[7])); // IPv4-mapped
    }
    if zero_until(4) && g[4] == 0xffff && g[5] == 0 {
        return public_v4(embedded_v4(g[6], g[7])); // IPv4-translated
    }
    if zero_until(6) {
        return false; // IPv4-compatible (deprecated)
    }
    if g[0] == 0x64 && g[1] == 0xff9b {
        return public_v4(embedded_v4(g[6], g[7])); // NAT64
    }
    if g[0] == 0x2002 {
        return public_v4(embedded_v4(g[1], g[2])); // 6to4
    }
    if g[0] == 0x2001 && (g[1] == 0 || g[1] == 0x0db8) {
        return false; // Teredo, documentation
    }
    if g[0] == 0x0100 && g[1] == 0 && g[2] == 0 && g[3] == 0 {
        return false; // discard
    }
    let first = g[0];
    !((first & 0xfe00) == 0xfc00 || (first & 0xffc0) == 0xfe80 || (first & 0xffc0) == 0xfec0 || (first & 0xff00) == 0xff00)
}