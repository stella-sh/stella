//! The compatibility check a page passes before it opens natively: a scan of its HTML for what this
//! engine doesn't draw (canvas, video, iframes, WebGL), script libraries built on those, and ES modules.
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
            r("canvas", r"(?i)<canvas[\s>]|\.getContext\s*\("),
            r("video", r"(?i)<video[\s>]"),
            r("audio controls", r"(?i)<audio[^>]*\scontrols"),
            r("iframe", r"(?i)<iframe[\s>]"),
            r("embedded object", r"(?i)<(object|embed)[\s>]"),
            r("WebGL", r"(?i)webgl|three(\.module)?(\.min)?\.js|babylon"),
            r("ES module script", r#"(?i)<script[^>]*type\s*=\s*["']?module"#),
            r(
                "chart library",
                r"(?i)chart(\.umd)?(\.min)?\.js|chart\.js@|new\s+Chart\s*\(|echarts|highcharts|apexcharts|plotly|vega(-lite)?(\.min)?\.js|chartist|uplot",
            ),
            r("D3", r#"(?i)d3(\.v\d)?(\.min)?\.js|["']d3@|\bd3\.(select|scale|axis|line|arc|pie|forceSimulation)"#),
            r("map library", r"(?i)leaflet(\.min)?\.js|mapbox-gl|maplibre|openlayers"),
            r("in-browser compiler", r"(?i)cdn\.tailwindcss\.com|babel(\.standalone)?(\.min)?\.js|@babel/standalone|type\s*=\s*.text/babel"),
            r("diagram library", r"(?i)mermaid(\.min)?\.js|mermaid@|cytoscape|vis-network|jointjs|gojs"),
            r("canvas library", r"(?i)p5(\.min)?\.js|pixi(\.min)?\.js|fabric(\.min)?\.js|konva|paper(-full)?(\.min)?\.js|rough(\.min)?\.js"),
            r("document.write", r"\bdocument\.write(ln)?\s*\("),
            // SVG paints come from usvg, which takes presentation attributes literally: var() there paints black.
            r("svg var() paint", r#"(?i)\s(fill|stroke|stop-color)\s*=\s*["']\s*var\("#),
            r("workers", r"\bnew\s+(Shared)?Worker\s*\(|serviceWorker"),
            r("web audio", r"\b(AudioContext|webkitAudioContext)\b"),
            r("media capture", r"\bgetUserMedia\b|RTCPeerConnection"),
        ]
    })
}

fn script_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"(?i)<script[\s>]|\son[a-z]+\s*=\s*["']|href\s*=\s*["']?javascript:"#).expect("script re"))
}

/// Scans a page's HTML; `js` says whether this build can run page scripts.
pub fn scan(html: &str, js: bool) -> Verdict {
    let mut v = Verdict { scripts: script_re().is_match(html), ..Default::default() };
    for rule in rules() {
        if rule.re.is_match(html) {
            v.reasons.push(rule.why.to_owned());
        }
    }
    if v.scripts && !js {
        v.reasons.push("scripts (this build has no page VM)".into());
    }
    v
}