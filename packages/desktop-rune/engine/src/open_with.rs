//! The apps that open a file, as the system lists them (`shell.appsFor`). Linux has no such call: the host reads the
//! desktop entries itself.

use serde_json::{Value, json};

#[derive(Debug)]
struct App {
    name: String,
    path: String,
    default: bool,
}

pub fn apps_for(path: String, done: impl FnOnce(Result<Value, String>) + Send + 'static) {
    let spawned = std::thread::Builder::new().name("stella-open-with".into()).spawn(move || {
        done(Ok(Value::Array(imp::apps(&path).into_iter().map(|a| json!({ "name": a.name, "path": a.path, "default": a.default })).collect())));
    });
    if let Err(e) = spawned {
        eprintln!("stella-engine: open-with: {e}");
    }
}

/// Opens `paths` in the app `apps_for` listed as `program` (`shell.openPathsWith` on Windows). The shell's own handler
/// starts it: a packaged app (Notepad, Paint, Photos) lists a program under WindowsApps that no one may start by its path.
#[cfg(windows)]
pub fn open_with(program: String, paths: Vec<String>, done: impl FnOnce(Result<Value, String>) + Send + 'static) {
    let spawned = std::thread::Builder::new().name("stella-open-with".into()).spawn(move || {
        done(imp::open_with(&program, &paths).map(|()| Value::Null));
    });
    if let Err(e) = spawned {
        eprintln!("stella-engine: open-with: {e}");
    }
}

/// Windows' own "Open with" window for a file (`shell.chooseAppFor`); answers when it closes, a dismissal included.
#[cfg(windows)]
pub fn choose(path: String, done: impl FnOnce(Result<Value, String>) + Send + 'static) {
    let spawned = std::thread::Builder::new().name("stella-open-with".into()).spawn(move || {
        done(imp::choose(&path).map(|()| Value::Null));
    });
    if let Err(e) = spawned {
        eprintln!("stella-engine: open-with: {e}");
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use objc2::msg_send;
    use objc2::rc::{Retained, autoreleasepool};
    use objc2::runtime::AnyObject;
    use objc2_foundation::{NSArray, NSString, NSURL};

    use super::App;

    pub fn apps(path: &str) -> Vec<App> {
        autoreleasepool(|_| {
            let url = NSURL::fileURLWithPath(&NSString::from_str(path));
            // SAFETY: NSWorkspace's Launch Services look-ups and NSFileManager's display names work on any thread.
            unsafe {
                let workspace: Retained<AnyObject> = msg_send![objc2::class!(NSWorkspace), sharedWorkspace];
                let files: Retained<AnyObject> = msg_send![objc2::class!(NSFileManager), defaultManager];
                let default: Option<Retained<NSURL>> = msg_send![&*workspace, URLForApplicationToOpenURL: &*url];
                let default = default.and_then(|u| u.path()).map(|p| p.to_string());
                let all: Option<Retained<NSArray<NSURL>>> = msg_send![&*workspace, URLsForApplicationsToOpenURL: &*url];
                let mut apps: Vec<App> = Vec::new();
                for path in all.iter().flat_map(|a| a.iter()).filter_map(|u| u.path()) {
                    let name: Retained<NSString> = msg_send![&*files, displayNameAtPath: &*path];
                    let (path, name) = (path.to_string(), name.to_string());
                    let name = name.strip_suffix(".app").unwrap_or(&name).to_owned();
                    let is_default = default.as_deref() == Some(path.as_str());
                    // Launch Services also knows copies in build folders, disk images and the Trash.
                    if !is_default && !installed(&path) {
                        continue;
                    }
                    match apps.iter_mut().find(|a| a.name == name) {
                        Some(known) if is_default => *known = App { name, path, default: true },
                        Some(_) => {}
                        None => apps.push(App { name, path, default: is_default }),
                    }
                }
                apps
            }
        })
    }

    fn installed(path: &str) -> bool {
        let home = std::env::var("HOME").unwrap_or_default();
        path.starts_with("/Applications/") || path.starts_with("/System/") || (!home.is_empty() && path.starts_with(&format!("{home}/Applications/")))
    }
}

#[cfg(windows)]
mod imp {
    use windows::Win32::System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx, CoTaskMemFree, CoUninitialize, IBindCtx, IDataObject};
    use windows::Win32::Foundation::ERROR_CANCELLED;
    use windows::Win32::UI::Shell::{
        ASSOC_FILTER_RECOMMENDED, BHID_DataObject, IShellItem, OAIF_ALLOW_REGISTRATION, OAIF_EXEC, OPENASINFO, SHAssocEnumHandlers,
        SHCreateItemFromParsingName, SHOpenWithDialog,
    };
    use windows::core::{HRESULT, HSTRING, PCWSTR, PWSTR};

    use super::App;

    pub fn apps(path: &str) -> Vec<App> {
        let Some(ext) = std::path::Path::new(path).extension() else { return Vec::new() };
        let ext = HSTRING::from(format!(".{}", ext.to_string_lossy()));
        // SAFETY: COM on this thread, balanced; the handlers go before it does.
        unsafe {
            let init = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            let apps = handlers(&ext);
            if init.is_ok() {
                CoUninitialize();
            }
            apps
        }
    }

    pub fn open_with(program: &str, paths: &[String]) -> Result<(), String> {
        // SAFETY: COM on this thread, balanced; every handler and item goes before it does.
        unsafe {
            let init = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            let opened = paths.iter().try_for_each(|path| open_one(program, path));
            if init.is_ok() {
                CoUninitialize();
            }
            opened
        }
    }

    pub fn choose(path: &str) -> Result<(), String> {
        let path = HSTRING::from(path);
        let info = OPENASINFO { pcszFile: PCWSTR(path.as_ptr()), pcszClass: PCWSTR::null(), oaifInFlags: OAIF_ALLOW_REGISTRATION | OAIF_EXEC };
        // SAFETY: COM on this thread, balanced; `path` outlives the call that reads it.
        let chosen = unsafe {
            let init = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            let chosen = SHOpenWithDialog(None, &info);
            if init.is_ok() {
                CoUninitialize();
            }
            chosen
        };
        match chosen {
            Err(e) if e.code() != HRESULT::from_win32(ERROR_CANCELLED.0) => Err(e.to_string()),
            _ => Ok(()),
        }
    }

    /// The handler `handlers` listed for this program, asked to open one file.
    unsafe fn open_one(program: &str, path: &str) -> Result<(), String> {
        let Some(ext) = std::path::Path::new(path).extension() else { return Err(format!("{path} has no extension")) };
        let ext = HSTRING::from(format!(".{}", ext.to_string_lossy()));
        // SAFETY: called with COM up; each string the shell hands out is freed by `text`.
        unsafe {
            let all = SHAssocEnumHandlers(&ext, ASSOC_FILTER_RECOMMENDED).map_err(|e| e.to_string())?;
            loop {
                let mut next = [None];
                let mut got = 0;
                if all.Next(&mut next, Some(&mut got)).is_err() || got == 0 {
                    break;
                }
                let Some(handler) = next[0].take() else { break };
                if !handler.GetName().ok().and_then(|s| text(s)).is_some_and(|name| name.eq_ignore_ascii_case(program)) {
                    continue;
                }
                let item: IShellItem = SHCreateItemFromParsingName(&HSTRING::from(path), None::<&IBindCtx>).map_err(|e| e.to_string())?;
                let data: IDataObject = item.BindToHandler(None::<&IBindCtx>, &BHID_DataObject).map_err(|e| e.to_string())?;
                return handler.Invoke(&data).map_err(|e| e.to_string());
            }
        }
        Err(format!("{program} no longer opens {ext}"))
    }

    unsafe fn handlers(ext: &HSTRING) -> Vec<App> {
        let mut apps: Vec<App> = Vec::new();
        // SAFETY: called with COM up; each string the shell hands out is freed by `text`.
        unsafe {
            let Ok(all) = SHAssocEnumHandlers(ext, ASSOC_FILTER_RECOMMENDED) else { return apps };
            loop {
                let mut next = [None];
                let mut got = 0;
                if all.Next(&mut next, Some(&mut got)).is_err() || got == 0 {
                    break;
                }
                let Some(handler) = next[0].take() else { break };
                let (Some(name), Some(path)) = (handler.GetUIName().ok().and_then(|s| text(s)), handler.GetName().ok().and_then(|s| text(s))) else { continue };
                // A packaged app names its package instead of a program; the system's own chooser opens those.
                let program = std::path::Path::new(&path);
                if program.is_absolute() && program.exists() && !apps.iter().any(|a| a.path.eq_ignore_ascii_case(&path)) {
                    apps.push(App { name, path, default: false });
                }
            }
        }
        apps
    }

    unsafe fn text(s: PWSTR) -> Option<String> {
        // SAFETY: a string the shell allocated for us, read once and freed.
        unsafe {
            let out = (!s.is_null()).then(|| s.to_string().ok()).flatten();
            CoTaskMemFree(Some(s.0.cast()));
            out.filter(|s| !s.is_empty())
        }
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
mod imp {
    pub fn apps(_path: &str) -> Vec<super::App> {
        Vec::new()
    }
}