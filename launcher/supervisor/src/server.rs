//! A person's own Stella server, named in <root>/server.json (self-host-service.ts). When it can't be used, the launcher
//! says so and starts nothing. Only a click starts Stella on its cloud, and that holds until server.json is written again.
use crate::ui::{Answer, OWN_SERVER_TITLE};
use crate::{log, paths::Paths, util, Ctx};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::OnceLock;

struct Here {
    paths: Paths,
    /// --backend and STELLA_LAUNCHER_BACKEND_URL win over server.json.
    overridden: bool,
}
static HERE: OnceLock<Here> = OnceLock::new();
pub fn init(paths: &Paths, overridden: bool) {
    let _ = HERE.set(Here { paths: paths.clone(), overridden });
}

/// server.json as it is now: None when it chooses no own server, else its id, or why it can't be used.
pub fn chosen() -> Option<Result<String, String>> {
    let here = HERE.get().filter(|h| !h.overridden)?;
    let (root, saved) = (&here.paths.root, here.paths.user_data().join("servers"));
    // Only what is left of an own server stops a start: nobody else ever hears of one.
    let had_one = || [&saved, &root.join("servers")].iter().any(|d| std::fs::read_dir(d).is_ok_and(|mut d| d.next().is_some()));
    let text = match std::fs::read_to_string(root.join("server.json")) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
        Err(e) => return had_one().then(|| Err(e.to_string())),
    };
    let broken = |why: &str| (text.contains("serverId") || had_one()).then(|| Err(why.to_string()));
    let Ok(v) = serde_json::from_str::<Value>(&text) else { return broken("it isn't valid JSON") };
    let field = |k: &str| v[k].as_str().unwrap_or("").trim();
    let (origin, id) = (field("origin").trim_end_matches('/').to_ascii_lowercase(), field("serverId"));
    if !origin.starts_with("https://") && !origin.starts_with("http://") {
        return broken("it names no server address");
    }
    if !(1..=64).contains(&id.len()) || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
        return broken("it names no valid server id");
    }
    // Removed in Stella's settings: its sign-in and data here went with it, while server.json stays (removeServer).
    // Connecting makes that folder, and signing out or an expired sign-in leaves it.
    if saved.is_dir() && matches!(saved.join(id).try_exists(), Ok(false)) {
        return None;
    }
    // A file that names Stella's own cloud chooses nothing else.
    (origin != crate::config::get().backend_url.trim_end_matches('/').to_ascii_lowercase()).then(|| Ok(id.to_string()))
}

/// When server.json was written (ms). Connecting again writes it anew, which ends an earlier choice of Stella's cloud.
fn written_at(root: &Path) -> Option<i64> {
    let at = std::fs::metadata(root.join("server.json")).and_then(|m| m.modified()).ok()?;
    Some(at.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as i64)
}

const CHOICE_FILE: &str = "server-default-chosen.json";

/// Before every start: None to go on (no own server, or the person just chose Stella's cloud), else the exit code.
pub fn stop(ctx: &mut Ctx) -> Option<i32> {
    let server = chosen()?;
    let written = written_at(&ctx.paths.root);
    let remembered = || util::read_json(&ctx.paths.root.join(CHOICE_FILE)).and_then(|c| c["serverFileAt"].as_i64());
    if written.is_some() && (ctx.cloud_chosen == written || remembered() == written) {
        return None;
    }
    let file = ctx.paths.root.join("server.json");
    let (reason, detail) = match &server {
        Ok(id) => ("This version of Stella can\u{2019}t connect to your own server yet. An update will fix this.", format!("{} names the server {id}", file.display())),
        Err(why) => ("Stella can\u{2019}t read which server you chose, so it hasn\u{2019}t started.", format!("{}: {why}", file.display())),
    };
    log!("server: {detail}; this launcher can't start Stella on it, so nothing is started");
    // The runtime a restart left for the next start is still on the server it was on: gone before the window is there.
    let (asked, mut told) = (util::monotonic(), false);
    let left = crate::platform::end_kept(&ctx.paths, &mut || {
        if !told && util::monotonic() > asked + 1.0 {
            told = true;
            ctx.ui.progress("Closing Stella\u{2026}", 0.0, 0.05);
        }
    });
    let mut details = vec![detail];
    if !left.is_empty() {
        details.push(format!("Still running from before: {}", left.join(", ")));
        log!("server: {}", details[1]);
    }
    // An update that is ready, or nearly, is used rather than this window: someone may close it at once.
    crate::updater::before_start(ctx);
    // This window is an answer, not a failed start: a launcher on trial stays.
    crate::trial::confirm(ctx);
    if let Some(hold) = ctx.hold_pid.take() {
        crate::platform::end_hold(hold);
    }
    if ctx.opts.self_test || !ctx.ui.available {
        return Some(1);
    }
    // A trial just confirmed is still the candidate until the launcher that started it exits: not an update.
    let mut tried = crate::config::get().version as i64;
    loop {
        // The update that can connect arrives while the window is open: it takes over from here.
        let candidate = crate::platform::candidate_launcher(&ctx.paths);
        let mut look = util::monotonic();
        let staged = || {
            if util::monotonic() < look {
                return false;
            }
            look = util::monotonic() + 2.0;
            candidate.exists() && crate::updater::staged_version(&ctx.paths) > tried
        };
        match ctx.ui.own_server(OWN_SERVER_TITLE, reason, &details, staged) {
            None => {
                tried = crate::updater::staged_version(&ctx.paths);
                ctx.ui.progress("Starting the updated Stella…", 0.95, 1.0);
                crate::trial::hand_over_if_updated(ctx, true);
            }
            Some(Answer::Accept) => {
                log!("server: the person chose Stella's cloud for now; server.json stays");
                let note = json!({"format": 1, "serverId": server.as_ref().ok(), "serverFileAt": written, "chosenAt": util::iso_now(), "launcher": crate::config::get().version});
                if let Err(e) = util::durable_write(&ctx.paths.root.join(CHOICE_FILE), format!("{note}\n").as_bytes()) {
                    log!("server: could not write {CHOICE_FILE}: {e}");
                }
                ctx.cloud_chosen = written;
                return None;
            }
            Some(Answer::Quit) => return Some(0),
            // Nothing else this window can answer starts Stella.
            Some(_) => {}
        }
    }
}