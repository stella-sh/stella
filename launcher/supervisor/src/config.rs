//! Build-time configuration (launcher/*/build.sh pass the same variables they always did), and on macOS the
//! Info.plist keys launcher/macos/build.sh writes into Stella.app, which win when present.
use std::sync::OnceLock;

const fn parse_u32(s: &str) -> u32 {
    let b = s.as_bytes();
    let mut i = 0;
    let mut v: u32 = 0;
    while i < b.len() {
        let c = b[i];
        if c < b'0' || c > b'9' {
            return 0;
        }
        v = v * 10 + (c - b'0') as u32;
        i += 1;
    }
    v
}

const BUILT_VERSION: u32 = parse_u32(env!("SUP_LAUNCHER_VERSION"));
const BUILT_PUBLISHED: bool = matches!(env!("SUP_LAUNCHER_PUBLISHED").as_bytes(), b"1");
pub const DEFAULT_BACKEND_URL: &str = "https://stella-v2-cloud-builder-prod.fromyou.workers.dev";
pub const DEFAULT_RELEASES_URL: &str = "https://dl.stella.sh";
/// The same bucket's own public address (DEPLOY.md, Releases domain), for a network that cuts off dl.stella.sh.
pub const OTHER_RELEASES_URL: &str = "https://pub-a319aaada8144dc9be5a83625033769c.r2.dev";
/// The namespace the published app's releases are signed for (packages/contracts/app-release-keys.ts pins its key).
pub const PROD_APP_NAMESPACE: &str = "stella-app-prod";
pub const RELAUNCH_EXIT_CODE: i32 = 75;
pub const FONTS_DIR: &str = env!("SUP_FONTS_DIR");

#[derive(Debug, Clone)]
pub struct Config {
    pub version: u32,
    pub published: bool,
    pub backend_url: String,
    pub releases_url: String,
    pub linux_update_public_key: String,
    pub launcher_release_public_key: String,
    pub app_release_public_key: String,
    pub update_signer: String,
    pub apple_team_id: String,
}

fn or(value: &str, fallback: &str) -> String {
    if value.is_empty() { fallback.to_string() } else { value.to_string() }
}

/// `<key>K</key><string>V</string>` from an XML property list (what PlistBuddy writes).
pub fn plist_string(xml: &str, key: &str) -> Option<String> {
    let at = xml.find(&format!("<key>{key}</key>"))?;
    let rest = &xml[at..];
    let open = rest.find("<string>")? + "<string>".len();
    let close = rest[open..].find("</string>")?;
    let between = &rest[rest.find("</key>")? + 6..open - 8];
    if !between.trim().is_empty() {
        return None;
    }
    Some(rest[open..open + close].replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">"))
}

pub fn get() -> &'static Config {
    static CONFIG: OnceLock<Config> = OnceLock::new();
    CONFIG.get_or_init(|| {
        let mut c = Config {
            version: BUILT_VERSION,
            published: BUILT_PUBLISHED,
            backend_url: or(env!("SUP_BACKEND_URL"), DEFAULT_BACKEND_URL),
            releases_url: or(env!("SUP_RELEASES_URL"), DEFAULT_RELEASES_URL),
            linux_update_public_key: env!("SUP_LINUX_UPDATE_PUBLIC_KEY").to_string(),
            launcher_release_public_key: env!("SUP_LAUNCHER_RELEASE_PUBLIC_KEY").to_string(),
            app_release_public_key: env!("SUP_APP_RELEASE_PUBLIC_KEY").to_string(),
            update_signer: env!("SUP_UPDATE_SIGNER").to_string(),
            apple_team_id: env!("SUP_APPLE_TEAM_ID").to_string(),
        };
        if cfg!(target_os = "macos") {
            if let Some(xml) = crate::platform::bundle_info_plist() {
                if let Some(v) = plist_string(&xml, "CFBundleVersion") {
                    c.version = parse_u32(v.trim());
                }
                if let Some(v) = plist_string(&xml, "StellaLauncherPublished") {
                    c.published = v.trim() == "1";
                }
                if let Some(v) = plist_string(&xml, "StellaBackendURL") { c.backend_url = v; }
                if let Some(v) = plist_string(&xml, "StellaReleasesURL") { c.releases_url = v.trim_end_matches('/').to_string(); }
                if let Some(v) = plist_string(&xml, "StellaLauncherReleasePublicKey") { c.launcher_release_public_key = v; }
                if let Some(v) = plist_string(&xml, "StellaAppReleasePublicKey") { c.app_release_public_key = v; }
                if let Some(v) = plist_string(&xml, "StellaAppleTeamID") { c.apple_team_id = v; }
            }
        }
        c
    })
}

/// The app release keys this launcher pins: the build's, plus STELLA_APP_RELEASE_PUBLIC_KEY in a test root.
pub fn app_release_pins(isolated: bool) -> String {
    let mut pins = get().app_release_public_key.clone();
    if isolated {
        if let Ok(extra) = std::env::var("STELLA_APP_RELEASE_PUBLIC_KEY") {
            if !extra.trim().is_empty() {
                if !pins.is_empty() { pins.push(' '); }
                pins.push_str(extra.trim());
            }
        }
    }
    pins
}