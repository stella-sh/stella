//! Where an install keeps everything. The layout is the one every launcher before this one used, so an
//! install moves to this supervisor (and back) in place.
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct Paths {
    pub root: PathBuf,
    pub isolated: bool,
}

impl Paths {
    pub fn resolve() -> Paths {
        let raw = std::env::var("STELLA_LAUNCHER_ROOT").unwrap_or_default();
        let raw = raw.trim();
        if !raw.is_empty() {
            let mut p = PathBuf::from(raw);
            if let (Some(rest), Some(home)) = (raw.strip_prefix('~'), crate::platform::home_dir()) {
                p = PathBuf::from(format!("{}{}", home.display(), rest));
            }
            let _ = std::fs::create_dir_all(&p);
            let root = std::fs::canonicalize(&p).map(crate::platform::plain_path).unwrap_or(p);
            return Paths { root, isolated: true };
        }
        Paths { root: crate::platform::default_root(), isolated: false }
    }
    pub fn at(&self, rel: &str) -> PathBuf {
        let mut p = self.root.clone();
        for part in rel.split('/') {
            p.push(part);
        }
        p
    }
    pub fn app(&self) -> PathBuf { self.root.join("app") }
    pub fn releases(&self) -> PathBuf { self.root.join("releases") }
    pub fn runtimes(&self) -> PathBuf { self.root.join("runtimes") }
    pub fn logs(&self) -> PathBuf { self.root.join("logs") }
    pub fn launcher_log(&self) -> PathBuf { self.logs().join("launcher.log") }
    pub fn electron_log(&self) -> PathBuf { self.logs().join("electron.log") }
    pub fn run_dir(&self) -> PathBuf { self.root.join("run") }
    pub fn lock_file(&self) -> PathBuf { self.root.join("launcher.lock") }
    pub fn trial_file(&self) -> PathBuf { self.root.join("launcher-trial.json") }
    /// An uninstall took the releases (platform/windows_install.rs); here until a release is again.
    pub fn uninstalled_file(&self) -> PathBuf { self.root.join("launcher-uninstalled.json") }
    /// The Start menu shortcut (platform/windows_install.rs) or menu entry (linux_install.rs) was written once.
    #[cfg(not(target_os = "macos"))]
    pub fn menu_file(&self) -> PathBuf { self.root.join("launcher-menu.json") }
    pub fn slots_file(&self) -> PathBuf { self.root.join("slots.json") }
    pub fn recovery_file(&self) -> PathBuf { self.root.join("supervisor-recovery.json") }
    pub fn bin_dir(&self) -> PathBuf { self.root.join("bin") }
    pub fn signing_pub(&self) -> PathBuf { self.root.join("signing.pub") }
    pub fn state_file(&self) -> PathBuf { self.root.join("launcher-state.json") }
    pub fn isolated_user_data(&self) -> PathBuf { self.root.join("user-data") }
    /// Where Stella keeps its sign-in and each server's data (app.getPath("userData")).
    pub fn user_data(&self) -> PathBuf {
        if self.isolated { self.isolated_user_data() } else { app_data().join("Stella") }
    }
    pub fn isolated_home(&self) -> PathBuf { self.root.join("stella-home") }
    pub fn download_source(&self) -> PathBuf { self.root.join("download-source") }
    pub fn hydration_file(&self) -> PathBuf { self.root.join("hydration.json") }
    /// Stella's data folder (conversation stores live in <data>/agent): STELLA_DATA_DIR, the test root's
    /// stella-home, or ~/.stella.
    pub fn data_dir(&self) -> PathBuf {
        if self.isolated {
            return self.isolated_home();
        }
        if let Ok(d) = std::env::var("STELLA_DATA_DIR") {
            if !d.trim().is_empty() {
                return PathBuf::from(d.trim());
            }
        }
        crate::platform::home_dir().unwrap_or_else(|| PathBuf::from(".")).join(".stella")
    }
    pub fn rel_of(&self, path: &Path) -> Option<String> {
        let rel = path.strip_prefix(&self.root).ok()?;
        Some(rel.components().map(|c| c.as_os_str().to_string_lossy().to_string()).collect::<Vec<_>>().join("/"))
    }
}

/// app.getPath("appData") as the app has it (packages/desktop-rune/host/platform/app.ts).
fn app_data() -> PathBuf {
    let home = crate::platform::home_dir().unwrap_or_default();
    if cfg!(target_os = "macos") {
        return home.join("Library/Application Support");
    }
    let (var, default) = if cfg!(windows) { ("APPDATA", "AppData/Roaming") } else { ("XDG_CONFIG_HOME", ".config") };
    std::env::var_os(var).filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(|| home.join(default))
}
