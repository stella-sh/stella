//! Process trees for the share's sound: the loopback API follows one process and everything it
//! started, so a window's app and Stella's own tree are both named by a root PID.

use std::collections::HashMap;
use std::ffi::c_void;

use windows::Win32::Foundation::{CloseHandle, FILETIME, HWND, LPARAM};
use windows::core::BOOL;
use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS};
use windows::Win32::System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
use windows::Win32::UI::WindowsAndMessaging::{EnumChildWindows, GetWindowThreadProcessId};

pub struct Process {
    pub parent: u32,
    pub name: String,
}

pub fn snapshot() -> HashMap<u32, Process> {
    let mut all = HashMap::new();
    unsafe {
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return all };
        let mut entry = PROCESSENTRY32W { dwSize: size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        let mut ok = Process32FirstW(snap, &mut entry).is_ok();
        while ok {
            let len = entry.szExeFile.iter().position(|&c| c == 0).unwrap_or(entry.szExeFile.len());
            all.insert(entry.th32ProcessID, Process { parent: entry.th32ParentProcessID, name: String::from_utf16_lossy(&entry.szExeFile[..len]) });
            ok = Process32NextW(snap, &mut entry).is_ok();
        }
        let _ = CloseHandle(snap);
    }
    all
}

fn created(pid: u32) -> Option<u64> {
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let (mut create, mut exit, mut kernel, mut user) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
        let result = GetProcessTimes(process, &mut create, &mut exit, &mut kernel, &mut user);
        let _ = CloseHandle(process);
        result.ok()?;
        Some(((create.dwHighDateTime as u64) << 32) | create.dwLowDateTime as u64)
    }
}

/// `pid` and its live ancestors, nearest first. A parent PID that was reused by a process
/// started after its child ends the chain.
pub fn ancestors(all: &HashMap<u32, Process>, pid: u32) -> Vec<u32> {
    let mut chain = vec![pid];
    let mut current = pid;
    let mut current_created = created(pid);
    while let Some(process) = all.get(&current) {
        let parent = process.parent;
        if parent == 0 || parent == current || chain.contains(&parent) || !all.contains_key(&parent) {
            break;
        }
        let parent_created = created(parent);
        if let (Some(parent_at), Some(child_at)) = (parent_created, current_created)
            && parent_at > child_at
        {
            break;
        }
        chain.push(parent);
        current = parent;
        current_created = parent_created;
    }
    chain
}

/// The root of Stella's tree around this helper: the furthest ancestor named `stella*`
/// (Stella.exe above stella-engine.exe above the host), so the call page's WebView2 and
/// everything else Stella plays is inside it. Without one, the helper's parent.
pub fn stella_root(all: &HashMap<u32, Process>) -> u32 {
    let own = std::process::id();
    let chain = ancestors(all, own);
    chain[1..]
        .iter()
        .rev()
        .find(|pid| all.get(pid).is_some_and(|p| p.name.to_ascii_lowercase().starts_with("stella")))
        .or(chain.get(1))
        .copied()
        .unwrap_or(own)
}

/// The process that draws a window. UWP windows belong to ApplicationFrameHost; their app is
/// the process behind the hosted CoreWindow.
pub fn window_pid(all: &HashMap<u32, Process>, hwnd: usize) -> Option<u32> {
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(HWND(hwnd as *mut c_void), Some(&mut pid)) };
    if pid == 0 {
        return None;
    }
    if all.get(&pid).is_some_and(|p| p.name.eq_ignore_ascii_case("ApplicationFrameHost.exe")) {
        let mut found = (pid, 0u32);
        unsafe extern "system" fn child(hwnd: HWND, data: LPARAM) -> BOOL {
            let found = unsafe { &mut *(data.0 as *mut (u32, u32)) };
            let mut pid = 0u32;
            unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
            if pid != 0 && pid != found.0 {
                found.1 = pid;
                return BOOL(0);
            }
            BOOL(1)
        }
        unsafe {
            let _ = EnumChildWindows(Some(HWND(hwnd as *mut c_void)), Some(child), LPARAM(&mut found as *mut _ as isize));
        }
        if found.1 != 0 {
            return Some(found.1);
        }
    }
    Some(pid)
}