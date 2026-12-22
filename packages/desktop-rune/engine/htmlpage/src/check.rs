//! The compatibility check a page passes before it opens natively: a scan of its HTML for what this
//! engine doesn't draw (video, iframes, unsupported GL) and script libraries built on those.
//! What the scan can't see (a script that throws, an API the bridge doesn't have) is caught while the page
//! loads, see `js`.

use std::sync::OnceLock;

use regex::Regex;

#[derive(Debug, Clone, Default)]
pub struct Verdict {
    /// Why the page can't open natively; empty when it can.
    pub reasons: Vec<String>,
    /// Whether the page has scripts (including inline event handlers) to run.
    pub scripts: bool,
    /// This page should install the optional GL bindings.
    pub webgl: bool,
}

impl Verdict {
    pub fn native(&self) -> bool {
        self.reasons.is_empty()
    }
}

struct Rule {
    why: &'static str,
    re: Regex,
}

fn rules() -> &'static [Rule] {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        let r = |why: &'static str, re: &str| Rule { why, re: Regex::new(re).expect("check rule") };
        vec![
            r("video", r"(?i)<video[\s>]"),
            r("audio controls", r"(?i)<audio[^>]*\scontrols"),
            r("iframe", r"(?i)<iframe[\s>]"),
            r("embedded object", r"(?i)<(object|embed)[\s>]"),
            r("WebGL", r"(?i)webgl|three(\.module)?(\.min)?\.js|babylon"),
            r(
                "chart library",
                r"(?i)echarts|highcharts|apexcharts|plotly|vega(-lite)?(\.min)?\.js|chartist|uplot",
            ),
            r("D3", r#"(?i)d3(\.v\d)?(\.min)?\.js|["']d3@|\bd3\.(select|scale|axis|line|arc|pie|forceSimulation)"#),
            r("map library", r"(?i)leaflet(\.min)?\.js|mapbox-gl|maplibre|openlayers"),
            r("in-browser compiler", r"(?i)cdn\.tailwindcss\.com|babel(\.standalone)?(\.min)?\.js|@babel/standalone|type\s*=\s*.text/babel"),
            r("diagram library", r"(?i)mermaid(\.min)?\.js|mermaid@|cytoscape|vis-network|jointjs|gojs"),
            r("canvas library", r"(?i)p5(\.min)?\.js|pixi(\.min)?\.js|fabric(\.min)?\.js|konva|paper(-full)?(\.min)?\.js|rough(\.min)?\.js"),
            r("document.write", r"\bdocument\.write(ln)?\s*\("),
            // SVG paints come from usvg, which takes presentation attributes literally: var() there paints black.
            r("svg var() paint", r#"(?i)\s(fill|stroke|stop-color)\s*=\s*["']\s*var\("#),
            r("shared or service worker", r"\bnew\s+SharedWorker\s*\(|serviceWorker"),
            r("web audio", r"\b(AudioContext|webkitAudioContext)\b"),
            r("media capture", r"\bgetUserMedia\b|RTCPeerConnection"),
        ]
    })
}

fn script_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"(?i)<script[\s>]|\son[a-z]+\s*=\s*["']|href\s*=\s*["']?javascript:"#).expect("script re"))
}

/// Cheap candidate check shared with the embedder. This only provisions the
/// optional bindings and paint slot, never creates a device or a GL process.
pub fn gpu_candidate(code: &str) -> bool {
    static GL: OnceLock<Regex> = OnceLock::new();
    let gl = GL.get_or_init(|| {
        Regex::new(r#"(?i:webgl|<script\b[^>]*\b(?:type\s*=\s*["']?module|src\s*=))|\b(?:OffscreenCanvas|Worker)\b|\bimport\s*\("#)
            .expect("GPU script indicator")
    });
    if let Some((head, bridge)) = code.split_once(BRIDGE_OPEN)
        && let Some((_, body)) = bridge.split_once("</script>")
    {
        return gl.is_match(head) || gl.is_match(body);
    }
    gl.is_match(code)
}

/// Scans a page's HTML; `js` says whether this build can run page scripts.
///
/// Only the page's own code is judged: the block Stella puts in ahead of it (`<script data-stella-view-bridge>`,
/// which carries `window.stella` plus the view's data and saved values) is left out of the rules, so a word in the
/// data (a base64 picture that happens to spell "gojs", a note that mentions WebGL) can't send the page to the WebView.
pub fn scan(html: &str, js: bool) -> Verdict {
    let stripped = crate::inert::strip_for_scan(html);
    let html = stripped.as_ref();
    let mut v = Verdict { scripts: script_re().is_match(html), ..Default::default() };
    let code = without_view_bridge(html);
    // Data URLs in inert media elements can accidentally spell a library name.
    // Judge JS support from code, not from the encoded audio/image payload.
    static DATA: OnceLock<Regex> = OnceLock::new();
    let code = if code.len() > 4096 && code.contains(";base64,") {
        DATA.get_or_init(|| Regex::new(r";base64,[A-Za-z0-9+/=]{64,}").unwrap()).replace_all(&code, ";base64,")
    } else {
        std::borrow::Cow::Borrowed(code.as_ref())
    };
    #[cfg(feature = "js")]
    {
        v.webgl = js && v.scripts
            && gpu_candidate(&code)
            && stella_webgl::available();
    }
    for rule in rules() {
        if v.webgl && matches!(rule.why, "WebGL" | "web audio") {
            continue;
        }
        if rule.re.is_match(&code) {
            v.reasons.push(rule.why.to_owned());
        }
    }
    if v.scripts && !js {
        v.reasons.push("scripts (this build has no page VM)".into());
    }
    v
}

const BRIDGE_OPEN: &str = "<script data-stella-view-bridge>";

/// The HTML without Stella's bridge block (the first `<script data-stella-view-bridge>` up to its `</script>`). Stella
/// writes the tag in lowercase and its JSON escapes `<`, so the block's first `</script>` is its own end. A page that
/// writes the marker itself only hides its own script from the check; that script still has to run natively.
fn without_view_bridge(html: &str) -> std::borrow::Cow<'_, str> {
    let Some(start) = html.find(BRIDGE_OPEN) else { return html.into() };
    let body = start + BRIDGE_OPEN.len();
    let Some(close) = html[body..].find("</script>") else { return html.into() };
    let end = body + close + "</script>".len();
    let mut out = String::with_capacity(html.len() - (end - start));
    out.push_str(&html[..start]);
    out.push_str(&html[end..]);
    out.into()
}

