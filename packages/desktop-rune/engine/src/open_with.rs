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
    use windows::Win32::System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx, CoTaskMemFree, CoUninitialize};
    use windows::Win32::UI::Shell::{ASSOC_FILTER_RECOMMENDED, SHAssocEnumHandlers};
    use windows::core::{HSTRING, PWSTR};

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