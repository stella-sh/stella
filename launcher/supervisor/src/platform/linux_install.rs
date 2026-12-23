//! Stella as a Linux desktop knows it: the launcher in <root>/bin whatever folder the download ran from, the menu
//! entry with its icon, and stella:// links. A distribution package brings its own entry (packaging/README.md).
use super::*;
use crate::paths::Paths;
use crate::platform::{home_dir, is_link};
use crate::util;
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::process::Stdio;

const ICON: &[u8] = include_bytes!("../../../../packages/desktop/build/icon.png");
const LINKS: &str = "x-scheme-handler/stella";

/// Once Stella is ready, behind it: puts in place what is missing. Never fails a start. Only for the person's one
/// Stella: not a test root, an unnumbered build, or a product built on this launcher with a root of its own.
pub fn settle(paths: &Paths) {
    if paths.isolated || crate::config::get().version == 0 || paths.root.file_name() != Some("stella".as_ref()) {
        return;
    }
    let paths = paths.clone();
    std::thread::spawn(move || {
        static ONE: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
        let (own, installed) = (own_exe(), installed_launcher(&paths));
        // Not the installed launcher before its trial is over (promote_self).
        if own == candidate_launcher(&paths) {
            return;
        }
        let first = own != installed && place(&paths, &installed);
        if installed.is_file() {
            menu_entry(&paths, &installed, first);
        }
    });
}

/// Copies this launcher into place when none or an older one is there. True when there was none: a new install.
fn place(paths: &Paths, installed: &Path) -> bool {
    let _stage = crate::updater::STAGE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if crate::updater::TRIAL_RUNNING.load(std::sync::atomic::Ordering::SeqCst) || crate::trial::read(paths).candidate != 0 && candidate_launcher(paths).exists() {
        return false;
    }
    let version = crate::config::get().version;
    let first = !installed.exists();
    if !first && crate::trial::probe_version(installed) >= version as i64 {
        return false;
    }
    let staged = paths.bin_dir().join(format!(".stella-launcher.{}", std::process::id()));
    let put = (|| {
        std::fs::create_dir_all(paths.bin_dir())?;
        let mut f = std::fs::File::create(&staged)?;
        f.write_all(&std::fs::read("/proc/self/exe")?)?;
        f.set_permissions(std::fs::Permissions::from_mode(0o755))?;
        f.sync_all()?;
        std::fs::rename(&staged, installed)
    })();
    if let Err(e) = put {
        let _ = std::fs::remove_file(&staged);
        log!("install: could not put the launcher in place at {}: {e}", installed.display());
        return false;
    }
    log!("install: put launcher {version} in place at {}", installed.display());
    first
}

/// The launcher as the program of an Exec key: bare unless the path has a character the Desktop Entry spec reserves,
/// since xdg-open's own lookup (Hyprland, Sway, i3) takes the first word as written, quotes and all.
fn exec_program(path: &Path) -> String {
    let path = path.to_string_lossy().replace('%', "%%");
    if !path.contains(|c| " \t\n\"'\\><~|&;$*?#()`".contains(c)) {
        return path;
    }
    // Escaped for the quotes, then each backslash again as a string value.
    let quoted: String = path.chars().map(|c| if "\"`$\\".contains(c) { format!("\\{c}") } else { c.to_string() }).collect();
    format!("\"{}\"", quoted.replace('\\', "\\\\"))
}

fn entry(program: &str, icon: &Path, class: &str, more: &str) -> String {
    format!(
        "[Desktop Entry]\nType=Application\nName=Stella\nComment=Your personal AI assistant\nExec={program} %u\nIcon={}\nTerminal=false\nCategories=Utility;\nMimeType={LINKS};\nStartupWMClass={class}\nStartupNotify=true\n{more}",
        icon.display()
    )
}

/// Whether the system's own folders have this entry.
fn system_has(id: &str) -> bool {
    let dirs = std::env::var("XDG_DATA_DIRS").unwrap_or_default();
    let mut all = dirs.split(':').chain(["/usr/local/share", "/usr/share"]);
    all.any(|d| !d.is_empty() && Path::new(d).join("applications").join(id).is_file())
}

/// Written once per install, noted in launcher-menu.json: an entry the person removed later stays removed, until Stella
/// is installed anew. One that is there is left as it is.
fn menu_entry(paths: &Paths, installed: &Path, first: bool) {
    let Some(apps) = paths.root.parent().map(|d| d.join("applications")) else { return };
    let (program, icon) = (exec_program(installed), paths.root.join("stella.png"));
    let text = entry(&program, &icon, "stella-v2", "");
    // As the launchers before the Rust one wrote it, replaced by the text above. When that text changes, what it was
    // until then belongs here too: only an entry that is word for word one of ours is ever replaced.
    let recovery = |program: &str| format!("Actions=recovery;\n\n[Desktop Action recovery]\nName=Open the launcher (recovery)\nExec={program} --recovery\n");
    let quoted = format!("\"{}\"", installed.display());
    let without_links = entry(&quoted, &icon, "Stella", "").replace(" %u\n", "\n").replace(&format!("MimeType={LINKS};\n"), "");
    let earlier = [entry(&program, &icon, "Stella", &recovery(&program)), format!("{without_links}{}", recovery(&quoted)), without_links];
    let packaged = std::env::var("STELLA_LAUNCHER_PACKAGED").is_ok_and(|v| !v.is_empty() && v != "0") || system_has("stella-desktop.desktop");
    // Arch's stella, the Atari emulator, owns that name in the system's folder; one of ours would hide it.
    let id = if system_has("stella.desktop") { "stella-desktop.desktop" } else { "stella.desktop" };
    let file = apps.join(id);
    // A link is the person's own (dotfiles): writing would put a file in its place.
    if is_link(&file) {
        return;
    }
    let there = util::read_string(&file);
    if packaged {
        if there.is_some_and(|t| t == text || earlier.contains(&t)) && std::fs::remove_file(&file).is_ok() {
            log!("install: packaged; removed {}", file.display());
        }
        return;
    }
    let noted = paths.menu_file().exists();
    if there.is_none() && (!noted || first) || there.is_some_and(|t| earlier.contains(&t)) {
        let icon_put = if is_link(&icon) { Ok(()) } else { util::durable_write(&icon, ICON) };
        if let Err(e) = icon_put.and_then(|_| util::durable_write(&file, text.as_bytes())) {
            log!("install: could not write {}: {e}", file.display());
            return;
        }
        log!("install: wrote {}", file.display());
        register_links(&apps, id);
    }
    if noted {
        return;
    }
    if let Err(e) = util::durable_write(&paths.menu_file(), format!("{}\n", serde_json::json!({"entry": util::iso_now()})).as_bytes()) {
        log!("install: could not note the menu entry: {e}");
    }
}

fn output_of(program: &str, args: &[&std::ffi::OsStr]) -> Option<String> {
    let o = std::process::Command::new(program).args(args).stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    o.status.success().then(|| String::from_utf8_lossy(&o.stdout).trim().to_string())
}

/// The entry says it opens stella:// (MimeType); the folder's cache makes that known. Only where nothing opens the
/// links after that is the entry named as the default, and never through a mimeapps.list that is a link (dotfiles),
/// which xdg-mime would replace with a file.
fn register_links(apps: &Path, id: &str) {
    let _ = output_of("update-desktop-database", &["-q".as_ref(), apps.as_os_str()]);
    if output_of("xdg-mime", &["query".as_ref(), "default".as_ref(), LINKS.as_ref()]).is_none_or(|now| !now.is_empty()) {
        return;
    }
    let config = std::env::var("XDG_CONFIG_HOME").ok().filter(|v| !v.is_empty()).map(PathBuf::from).or_else(|| home_dir().map(|h| h.join(".config")));
    if config.is_some_and(|c| !is_link(&c.join("mimeapps.list"))) && output_of("xdg-mime", &["default".as_ref(), id.as_ref(), LINKS.as_ref()]).is_some() {
        log!("install: stella:// links open {id}");
    }
}