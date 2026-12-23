//! Stella as Windows knows it: Stella.exe in %LOCALAPPDATA%\Programs\Stella whatever folder the download ran from,
//! the Start menu shortcut, stella:// links and the entry in Settings > Installed apps; and its uninstall.
//! Everything is the user's own (HKCU, their Start menu): no admin rights.
use super::*;
use crate::paths::Paths;
use crate::util;
use windows_sys::core::GUID;
use windows_sys::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED};
use windows_sys::Win32::System::Registry::*;
use windows_sys::Win32::UI::Shell::*;

const LINKS_KEY: &str = r"Software\Classes\stella";
const LINKS_COMMAND: &str = r"Software\Classes\stella\shell\open\command";
const APPS_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\Stella";
/// Chrome's way to Stella's browser helper (register-stella-native-messaging-host.ts, chromium-browsers.ts).
const BROWSER_HOST: &str = "com.stella.browser_bridge";
const BROWSERS: &[&str] = &[r"Google\Chrome", r"Microsoft\Edge", r"BraveSoftware\Brave-Browser", "Chromium"];

fn same(a: &Path, b: &Path) -> bool {
    a.to_string_lossy().eq_ignore_ascii_case(&b.to_string_lossy())
}

/// Whether file is under dir.
fn under(file: &str, dir: &Path) -> bool {
    let (file, dir) = (file.replace('/', "\\").to_lowercase(), format!("{}\\", dir.display()).to_lowercase());
    file.starts_with(&dir)
}

/// The person's one Stella: root %LOCALAPPDATA%\Stella and Programs\Stella\Stella.exe, spelled out here rather than
/// taken from default_root. A test root, a second install (STELLA_LAUNCHER_ROOT, STELLA_LAUNCHER_INSTALL_DIR), an
/// unnumbered build and a product built on this launcher with a root or program name of its own (LYON) get None, so
/// none of them ever touches Stella's shortcut, links or entry.
fn the_install(paths: &Paths) -> Option<PathBuf> {
    let local = local_app_data();
    let installed = local.join("Programs").join("Stella").join("Stella.exe");
    (!paths.isolated && crate::config::get().version > 0 && same(&paths.root, &local.join("Stella")) && same(&installed_launcher(paths), &installed)).then_some(installed)
}

/// This process runs the installed Stella.exe, not a downloaded one.
pub fn is_installed_copy(paths: &Paths) -> bool {
    same(&own_exe(), &installed_launcher(paths))
}

/// Once Stella is ready, behind it: puts in place what is missing. Never fails a start.
pub fn settle(paths: &Paths) {
    let Some(installed) = the_install(paths) else { return };
    let paths = paths.clone();
    std::thread::spawn(move || {
        static ONE: Mutex<()> = Mutex::new(());
        let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
        unsafe {
            CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32);
            SetThreadPriority(GetCurrentThread(), THREAD_MODE_BACKGROUND_BEGIN);
        }
        let own = own_exe();
        // A launcher on trial is no install yet: promote_self puts it in place, and then this runs again.
        if same(&own, &candidate_launcher(&paths)) && file_version(&installed) != Some(crate::config::get().version) {
            return;
        }
        let first = place(&paths, &own, &installed);
        let Some(version) = file_version(&installed) else {
            log!("install: there is no launcher at {} yet; the shortcut and links wait for it", installed.display());
            return;
        };
        shortcut(&paths, &own, &installed, first);
        register_links(&paths, &installed);
        list_in_settings(&paths, &installed, version);
    });
}

// ---- The installed copy ----

/// The build number in a launcher's version resource (1.0.<n>.0), without running it. None: missing or damaged.
fn file_version(exe: &Path) -> Option<u32> {
    let p = wide(exe);
    unsafe {
        let len = GetFileVersionInfoSizeW(p.as_ptr(), std::ptr::null_mut());
        if len == 0 {
            return None;
        }
        let mut data = vec![0u8; len as usize];
        let (mut info, mut n): (*mut c_void, u32) = (std::ptr::null_mut(), 0);
        if GetFileVersionInfoW(p.as_ptr(), 0, len, data.as_mut_ptr() as *mut c_void) == 0
            || VerQueryValueW(data.as_ptr() as *const c_void, wide("\\").as_ptr(), &mut info, &mut n) == 0
            || (n as usize) < std::mem::size_of::<VS_FIXEDFILEINFO>()
        {
            return None;
        }
        Some((*(info as *const VS_FIXEDFILEINFO)).dwFileVersionLS >> 16)
    }
}

/// Copies this launcher into place when it runs from somewhere else (Downloads) and none or an older one is there.
/// True when there was none: a new install.
fn place(paths: &Paths, own: &Path, installed: &Path) -> bool {
    if same(own, installed) || same(own, &candidate_launcher(paths)) {
        return false;
    }
    // Nothing is staged or tried while the file changes, and a launcher that is on trial keeps the one it would replace.
    let _stage = crate::updater::STAGE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if crate::updater::TRIAL_RUNNING.load(Ordering::SeqCst) || crate::trial::read(paths).candidate != 0 && candidate_launcher(paths).exists() {
        return false;
    }
    let version = crate::config::get().version;
    match file_version(installed) {
        Some(there) if there > version => {
            log!("install: {} is {there}, newer than this {version}; leaving it", installed.display());
            return false;
        }
        Some(there) if there == version => return false,
        _ => {}
    }
    let first = !installed.exists();
    // The bytes, not CopyFile: the download's Mark of the Web would come along, and Windows would ask again at each
    // start about a program the person already chose to open. Replacing one that runs fails, and it stays.
    match std::fs::read(own).and_then(|b| util::durable_write(installed, &b)) {
        Ok(()) => {
            log!("install: put launcher {version} in place at {}", installed.display());
            first
        }
        Err(e) => {
            log!("install: could not put the launcher in place at {}: {e}", installed.display());
            false
        }
    }
}

// ---- COM, as much as a shortcut needs ----

struct Com(*mut c_void);
impl Drop for Com {
    fn drop(&mut self) {
        unsafe { self.method::<unsafe extern "system" fn(*mut c_void) -> u32>(2)(self.0) };
    }
}
impl Com {
    /// The function at `slot` of the interface's table.
    unsafe fn method<F: Copy>(&self, slot: usize) -> F {
        std::mem::transmute_copy(&*(*(self.0 as *const *const *const c_void)).add(slot))
    }
    fn new(class: u128, iid: u128) -> Option<Com> {
        let mut p = std::ptr::null_mut();
        let hr = unsafe { CoCreateInstance(&GUID::from_u128(class), std::ptr::null_mut(), CLSCTX_INPROC_SERVER, &GUID::from_u128(iid), &mut p) };
        (hr >= 0 && !p.is_null()).then_some(Com(p))
    }
    fn query(&self, iid: u128) -> Option<Com> {
        let mut p = std::ptr::null_mut();
        let hr = unsafe { self.method::<unsafe extern "system" fn(*mut c_void, *const GUID, *mut *mut c_void) -> i32>(0)(self.0, &GUID::from_u128(iid), &mut p) };
        (hr >= 0 && !p.is_null()).then_some(Com(p))
    }
    fn set(&self, slot: usize, text: impl AsRef<OsStr>) -> bool {
        unsafe { self.method::<unsafe extern "system" fn(*mut c_void, *const u16) -> i32>(slot)(self.0, wide(text).as_ptr()) >= 0 }
    }
}

const SHELL_LINK: u128 = 0x00021401_0000_0000_c000_000000000046;
const ISHELL_LINK: u128 = 0x000214f9_0000_0000_c000_000000000046;
const IPERSIST_FILE: u128 = 0x0000010b_0000_0000_c000_000000000046;
const IPROPERTY_STORE: u128 = 0x886d8eeb_8cf2_4446_8d02_cdba1dbdcf99;

/// What a .lnk opens.
fn shortcut_target(link: &Path) -> Option<PathBuf> {
    let shell = Com::new(SHELL_LINK, ISHELL_LINK)?;
    let file = shell.query(IPERSIST_FILE)?;
    let mut buf = [0u16; 1024];
    unsafe {
        let load = file.method::<unsafe extern "system" fn(*mut c_void, *const u16, u32) -> i32>(5);
        let path = shell.method::<unsafe extern "system" fn(*mut c_void, *mut u16, i32, *mut c_void, u32) -> i32>(3);
        if load(file.0, wide(link).as_ptr(), 0) < 0 || path(shell.0, buf.as_mut_ptr(), buf.len() as i32, std::ptr::null_mut(), 0) != 0 {
            return None;
        }
    }
    Some(PathBuf::from(from_wide(buf.as_ptr()))).filter(|p| !p.as_os_str().is_empty())
}

fn write_shortcut(link: &Path, target: &Path) -> bool {
    #[repr(C)]
    struct Key(GUID, u32);
    #[repr(C)]
    struct Text(u16, [u16; 3], *const u16, usize); // a PROPVARIANT holding VT_LPWSTR
    let Some(shell) = Com::new(SHELL_LINK, ISHELL_LINK) else { return false };
    // System.AppUserModel.ID, the id Stella's windows carry: a pinned Stella, its windows and its notifications are one.
    let id = wide(window::APP_ID);
    let key = Key(GUID::from_u128(0x9f4c2855_9f79_4b39_a8d0_e1d42de1d5f3), 5);
    let named = shell.query(IPROPERTY_STORE).map(|store| unsafe {
        let set = store.method::<unsafe extern "system" fn(*mut c_void, *const Key, *const Text) -> i32>(6);
        let commit = store.method::<unsafe extern "system" fn(*mut c_void) -> i32>(7);
        set(store.0, &key, &Text(31, [0; 3], id.as_ptr(), 0)) >= 0 && commit(store.0) >= 0
    });
    let icon = unsafe { shell.method::<unsafe extern "system" fn(*mut c_void, *const u16, i32) -> i32>(17)(shell.0, wide(target).as_ptr(), 0) >= 0 };
    let set = shell.set(20, target) && shell.set(9, target.parent().unwrap_or(target)) && shell.set(7, "Stella") && icon;
    let Some(file) = shell.query(IPERSIST_FILE).filter(|_| set && named == Some(true)) else { return false };
    unsafe { file.method::<unsafe extern "system" fn(*mut c_void, *const u16, i32) -> i32>(6)(file.0, wide(link).as_ptr(), 1) >= 0 }
}

// ---- The Start menu shortcut ----

fn known_folder(id: &GUID) -> Option<PathBuf> {
    let mut p: *mut u16 = std::ptr::null_mut();
    let hr = unsafe { SHGetKnownFolderPath(id, KF_FLAG_CREATE as u32, std::ptr::null_mut(), &mut p) };
    let out = (hr >= 0 && !p.is_null()).then(|| PathBuf::from(from_wide(p)));
    unsafe { windows_sys::Win32::System::Com::CoTaskMemFree(p as *const c_void) };
    out
}

/// The Start menu's shortcuts to the installed launcher: Stella.lnk, or where the person moved or renamed it to.
fn shortcuts_to(programs: &Path, installed: &Path) -> Vec<PathBuf> {
    let list = |dir: &Path| std::fs::read_dir(dir).map(|d| d.flatten().map(|e| e.path()).collect::<Vec<_>>()).unwrap_or_default();
    let mut all = list(programs);
    all.extend(all.clone().iter().filter(|p| p.is_dir()).flat_map(|p| list(p)));
    all.retain(|p| p.extension().is_some_and(|e| e.eq_ignore_ascii_case("lnk")) && shortcut_target(p).is_some_and(|t| same(&t, installed)));
    all
}

/// Written once per install, noted in launcher-menu.json: one the person removed later stays removed, until Stella is
/// installed anew (no launcher in place). One that is already there is left as it is, with whatever it carries.
fn shortcut(paths: &Paths, own: &Path, installed: &Path, first: bool) {
    let noted = paths.menu_file().exists();
    if noted && !first {
        return;
    }
    let Some(programs) = known_folder(&FOLDERID_Programs) else { return };
    let link = programs.join("Stella.lnk");
    if shortcuts_to(&programs, installed).is_empty() {
        // Another program's Stella.lnk (the Atari emulator) stays; one to a download or to nothing is replaced.
        if let Some(other) = shortcut_target(&link).filter(|t| t.exists() && !same(t, own)) {
            log!("install: {} opens {}; leaving it", link.display(), other.display());
        } else if write_shortcut(&link, installed) {
            log!("install: wrote {}", link.display());
        } else {
            log!("install: could not write {}", link.display());
            return;
        }
    }
    if let Err(e) = util::durable_write(&paths.menu_file(), format!("{}\n", serde_json::json!({"shortcut": util::iso_now()})).as_bytes()) {
        log!("install: could not note the shortcut: {e}");
    }
}

// ---- The registry (HKCU) ----

fn reg_read(key: &str, name: &str) -> Option<String> {
    let (key, name) = (wide(key), wide(name));
    let mut buf = [0u16; 2048];
    let mut size = std::mem::size_of_val(&buf) as u32;
    let r = unsafe { RegGetValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), buf.as_mut_ptr() as *mut c_void, &mut size) };
    (r == ERROR_SUCCESS).then(|| from_wide(buf.as_ptr()))
}
fn reg_write(key: &str, name: &str, value: &str) -> bool {
    let v = wide(value);
    unsafe { RegSetKeyValueW(HKEY_CURRENT_USER, wide(key).as_ptr(), wide(name).as_ptr(), REG_SZ, v.as_ptr() as *const c_void, (v.len() * 2) as u32) == ERROR_SUCCESS }
}
fn reg_number(key: &str, name: &str, value: u32) -> bool {
    unsafe { RegSetKeyValueW(HKEY_CURRENT_USER, wide(key).as_ptr(), wide(name).as_ptr(), REG_DWORD, &value as *const u32 as *const c_void, 4) == ERROR_SUCCESS }
}
fn reg_remove(key: &str) {
    unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, wide(key).as_ptr()) };
}

/// The program a shell\open\command starts.
fn command_program(command: &str) -> &str {
    let c = command.trim_start();
    match c.strip_prefix('"') {
        Some(rest) => rest.split('"').next().unwrap_or(rest),
        None => c.split([' ', '\t']).next().unwrap_or(c),
    }
}

/// Whether stella:// opens this install, or an earlier place of it.
fn links_are_ours(paths: &Paths, installed: &Path, program: &str) -> bool {
    same(Path::new(program), installed) || under(program, &paths.root) || Path::new(program).file_name().is_some_and(|n| n.eq_ignore_ascii_case("Stella.exe"))
}

/// stella:// links open the installed launcher, which hands them to the Stella that runs. Another program's
/// registration stays.
fn register_links(paths: &Paths, installed: &Path) {
    let exe = installed.display();
    let command = format!("\"{exe}\" \"%1\"");
    if let Some(now) = reg_read(LINKS_COMMAND, "") {
        if now.eq_ignore_ascii_case(&command) {
            return;
        }
        let program = command_program(&now);
        if !links_are_ours(paths, installed, program) {
            log!("install: stella:// links open {program}, which isn't Stella; leaving it");
            return;
        }
    }
    let ok = reg_write(LINKS_KEY, "", "URL:Stella")
        && reg_write(LINKS_KEY, "URL Protocol", "")
        && reg_write(&format!(r"{LINKS_KEY}\DefaultIcon"), "", &format!("\"{exe}\",0"))
        && reg_write(LINKS_COMMAND, "", &command);
    if ok {
        unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED as i32, SHCNF_IDLIST, std::ptr::null(), std::ptr::null()) };
        log!("install: stella:// links open {exe}");
    } else {
        log!("install: could not register stella:// links");
    }
}

/// What an uninstall removes of the root. The rest is the person's or holds their changes: app (their version of
/// Stella and its git), servers, server.json, slots.json, signing keys, and files Stella keeps there.
fn removable(paths: &Paths) -> [PathBuf; 4] {
    [paths.releases(), paths.runtimes(), paths.bin_dir(), paths.run_dir()]
}

fn size_of(path: &Path) -> u64 {
    let Ok(meta) = std::fs::symlink_metadata(path) else { return 0 };
    if !meta.is_dir() || is_link(path) {
        return meta.len();
    }
    std::fs::read_dir(path).map(|d| d.flatten().map(|e| size_of(&e.path())).sum()).unwrap_or(0)
}

/// Settings > Installed apps. The version is the installed launcher's, as Stella.exe's own and winget's; written again
/// (and the size measured) when that or the running release changed.
fn list_in_settings(paths: &Paths, installed: &Path, version: u32) {
    let active = match crate::slots::read(paths) {
        crate::slots::Read::Ok(s) => s.active,
        _ => String::new(),
    };
    let state = format!("{version} {active}");
    if reg_read(APPS_KEY, "StellaMeasured").as_deref() == Some(state.as_str()) {
        return;
    }
    let bytes = removable(paths).iter().map(|p| size_of(p)).sum::<u64>() + size_of(installed);
    let exe = installed.display().to_string();
    let ok = [
        ("DisplayName", "Stella".to_string()),
        ("DisplayIcon", format!("\"{exe}\",0")),
        ("DisplayVersion", format!("1.0.{version}")),
        ("Publisher", "FROMYOU, LLC".into()),
        ("InstallLocation", installed.parent().unwrap_or(installed).display().to_string()),
        ("URLInfoAbout", "https://stella.sh".into()),
        ("UninstallString", format!("\"{exe}\" --uninstall")),
    ]
    .iter()
    .all(|(name, value)| reg_write(APPS_KEY, name, value))
        && reg_number(APPS_KEY, "EstimatedSize", (bytes / 1024).min(u32::MAX as u64) as u32)
        && reg_number(APPS_KEY, "NoModify", 1)
        && reg_number(APPS_KEY, "NoRepair", 1)
        && reg_write(APPS_KEY, "StellaMeasured", &state);
    log!("install: {} Installed apps: 1.0.{version}, {} MB", if ok { "listed in" } else { "could not list Stella in" }, bytes >> 20);
}

// ---- Uninstall (Stella.exe --uninstall, from Settings) ----

fn ask(text: &str, buttons: u32) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, IDOK, IDYES, MB_SETFOREGROUND, MB_TOPMOST};
    // Topmost: once Stella or the launcher's window is gone, Windows no longer lets this process take the foreground.
    let r = unsafe { MessageBoxW(std::ptr::null_mut(), wide(text).as_ptr(), wide("Stella").as_ptr(), buttons | MB_SETFOREGROUND | MB_TOPMOST) };
    r == IDYES || r == IDOK
}

/// Asks, has a running Stella quit the way it always does, and removes the program and its entries. The person's
/// chats, files and changes stay: installing Stella again goes on with them.
pub fn uninstall(paths: &Paths) -> i32 {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MB_ICONERROR, MB_ICONQUESTION, MB_YESNO, WM_ENDSESSION};
    let Some(installed) = the_install(paths) else {
        log!("uninstall: this isn't the installed Stella; nothing to do");
        return 1;
    };
    // Held only while removing: a question or message may stay open for hours, and Stella must start meanwhile.
    let open = if InstanceLock::acquire(&paths.lock_file(), None).is_none() { "\n\nStella is open and will close first." } else { "" };
    if !ask(&format!("Uninstall Stella?\n\nYour chats, files and changes stay on this computer.{open}"), MB_YESNO | MB_ICONQUESTION) {
        return 1;
    }
    log!("uninstall: started");
    let paths = paths.clone();
    window::run_uninstall(move || {
        unsafe { CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32) };
        let ui = crate::ui::Ui::new();
        // The end of a session is what every launcher answers by asking Stella to quit and waiting until it has. This
        // never ends it by force: what it still writes (an update, a git step) is finished first.
        let (deadline, mut told) = (util::monotonic() + 300.0, std::ptr::null_mut());
        let mut lock = InstanceLock::acquire(&paths.lock_file(), None);
        while lock.is_none() && util::monotonic() < deadline {
            ui.progress("Closing Stella…", 0.0, 0.05);
            let w = find_launcher_window(&paths.root);
            if !w.is_null() && w != told {
                unsafe { PostMessageW(w, WM_ENDSESSION, 1, 0) };
                told = w;
            }
            util::sleep_ms(250);
            lock = InstanceLock::acquire(&paths.lock_file(), None);
        }
        let done = lock.is_some() && {
            ui.progress("Removing Stella…", 0.05, 0.95);
            remove(&paths, &installed)
        };
        // Nothing is touched from here on. A Stella started or installed again now is on its own.
        let removing = lock.take().is_some();
        window::forget();
        ui.hide();
        if !removing {
            log!("uninstall: Stella is still open; nothing was removed");
            ask("Stella is still open. Quit Stella, then uninstall it again.", MB_ICONERROR);
        } else if done {
            // data_dir: chats, Drive and files; the root: their version of Stella; AppData: the sign-in and settings.
            let settings = known_folder(&FOLDERID_RoamingAppData).map(|p| format!(", {}", p.join("Stella").display())).unwrap_or_default();
            let kept = format!("Stella is uninstalled. Your chats, files, changes and sign-in are still in {}{settings} and {}; delete those folders to remove them too.", paths.data_dir().display(), paths.root.display());
            ask(&kept, 0);
        } else {
            ask("Some of Stella's files couldn't be removed. Restart your computer, then uninstall Stella again.", MB_ICONERROR);
        }
        std::process::exit(if done { 0 } else { 1 });
    });
    0
}

fn remove(paths: &Paths, installed: &Path) -> bool {
    let gone = removable(paths);
    // Before anything goes: installed again, Stella fetches the releases anew (main.rs current_slots). One that is only
    // partly deleted below no longer counts as a release.
    if let Err(e) = util::durable_write(&paths.uninstalled_file(), format!("{}\n", serde_json::json!({"at": util::iso_now()})).as_bytes()) {
        log!("uninstall: could not note it: {e}");
        return false;
    }
    for release in std::fs::read_dir(paths.releases()).into_iter().flatten().flatten() {
        let _ = std::fs::remove_file(crate::slots::host_entry(&release.path()));
    }
    // Chrome's connections to Stella's browser helper end with their entry; the helpers they started run from releases.
    remove_browser_host(paths);
    for attempt in 0..20 {
        for (pid, name) in process_names() {
            let h = Handle(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) });
            let image = if h.valid() { process_image(h.0) } else { String::new() };
            // git is left to finish what it writes.
            if pid != std::process::id() && !super::super::is_git_name(&name) && gone.iter().any(|dir| under(&image, dir)) {
                log!("uninstall: ending {image} ({pid})");
                terminate_pid(pid);
            }
        }
        gone.iter().for_each(|dir| util::remove_tree(dir));
        if !gone.iter().any(|dir| dir.exists()) {
            break;
        }
        if attempt == 19 {
            log!("uninstall: files under {} are held", paths.root.display());
            return false;
        }
        util::sleep_ms(500);
    }
    if reg_read(LINKS_COMMAND, "").is_some_and(|c| same(Path::new(command_program(&c)), installed) || under(command_program(&c), &paths.root)) {
        reg_remove(LINKS_KEY);
        unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED as i32, SHCNF_IDLIST, std::ptr::null(), std::ptr::null()) };
    }
    for link in known_folder(&FOLDERID_Programs).map(|p| shortcuts_to(&p, installed)).unwrap_or_default() {
        unpin(&link);
        let _ = std::fs::remove_file(&link);
    }
    for file in [paths.menu_file(), paths.trial_file(), candidate_launcher(paths), PathBuf::from(format!("{}.hybrid", candidate_launcher(paths).display()))] {
        let _ = std::fs::remove_file(file);
    }
    // A running program can't be deleted, only moved: this one goes to Temp, which Windows clears.
    let aside = local_app_data().join("Temp").join(format!("Stella-uninstalled-{}.exe", std::process::id()));
    if let Err(e) = std::fs::remove_file(installed).or_else(|_| std::fs::rename(installed, &aside)) {
        log!("uninstall: could not remove {}: {e}", installed.display());
        return false;
    }
    if let Some(dir) = installed.parent() {
        let _ = std::fs::remove_dir(dir);
    }
    reg_remove(APPS_KEY);
    log!("uninstall: done; {} and {} stay", paths.data_dir().display(), paths.root.display());
    true
}

/// The browsers' entry for Stella's helper, only where its manifest names a program of this install.
fn remove_browser_host(paths: &Paths) {
    for browser in BROWSERS {
        let key = format!(r"Software\{browser}\NativeMessagingHosts\{BROWSER_HOST}");
        let Some(manifest) = reg_read(&key, "") else { continue };
        let program = util::read_json(Path::new(&manifest)).and_then(|j| j.get("path").and_then(|p| p.as_str()).map(str::to_string));
        if program.is_some_and(|p| under(&p, &paths.root)) {
            reg_remove(&key);
            log!("uninstall: removed {key}");
        }
    }
}

/// Takes the shortcut off the taskbar and Start, as Windows asks an uninstaller to before the shortcut goes.
fn unpin(link: &Path) {
    let Some(pins) = Com::new(0xa2a9545d_a0c2_42b4_9708_a0b2badd77c8, 0x4cd19ada_25a5_4a32_b3b7_347bee5be36b) else { return };
    let mut item = std::ptr::null_mut();
    unsafe {
        if SHCreateItemFromParsingName(wide(link).as_ptr(), std::ptr::null_mut(), &GUID::from_u128(0x43826d1e_e718_42ee_bc55_a1e261c37bfe), &mut item) < 0 {
            return;
        }
        let item = Com(item);
        pins.method::<unsafe extern "system" fn(*mut c_void, *mut c_void) -> i32>(3)(pins.0, item.0);
    }
}