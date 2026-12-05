use std::ffi::{CString, c_char, c_void};
use std::io::{Read, Write};

type OsStatus = i32;
type SecKeychainRef = *mut c_void;
type SecKeychainItemRef = *mut c_void;

const ERR_SEC_ITEM_NOT_FOUND: OsStatus = -25300;
const EXIT_NOT_FOUND: i32 = 44;

#[link(name = "Security", kind = "framework")]
unsafe extern "C" {
    fn SecKeychainOpen(path_name: *const c_char, keychain: *mut SecKeychainRef) -> OsStatus;
    fn SecKeychainFindGenericPassword(
        keychain_or_array: *const c_void,
        service_name_length: u32,
        service_name: *const c_char,
        account_name_length: u32,
        account_name: *const c_char,
        password_length: *mut u32,
        password_data: *mut *mut c_void,
        item_ref: *mut SecKeychainItemRef,
    ) -> OsStatus;
    fn SecKeychainAddGenericPassword(
        keychain: SecKeychainRef,
        service_name_length: u32,
        service_name: *const c_char,
        account_name_length: u32,
        account_name: *const c_char,
        password_length: u32,
        password_data: *const c_void,
        item_ref: *mut SecKeychainItemRef,
    ) -> OsStatus;
    fn SecKeychainItemFreeContent(attr_list: *mut c_void, data: *mut c_void) -> OsStatus;
}

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    fn CFRelease(cf: *const c_void);
}

pub fn run_from_args() -> Option<i32> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) != Some("--keychain") {
        return None;
    }
    Some(run(&args[1..]))
}

fn fail(message: &str) -> i32 {
    eprintln!("stella-engine --keychain: {message}");
    1
}

fn run(args: &[String]) -> i32 {
    let (op, service, account, file) = match args {
        [op, service, account] => (op.as_str(), service.as_str(), account.as_str(), None),
        [op, service, account, file] => (op.as_str(), service.as_str(), account.as_str(), Some(file.as_str())),
        _ => return fail("usage: --keychain find|add <service> <account> [keychain-file]"),
    };
    let Some(app) = service.strip_suffix(" Safe Storage") else {
        return fail("only \"<app> Safe Storage\" items");
    };
    if app.is_empty() || account != format!("{app} Key") {
        return fail("only \"<app> Safe Storage\" / \"<app> Key\" items");
    }
    let keychain = match file {
        Some(path) => match open_keychain(path) {
            Ok(k) => k,
            Err(status) => return fail(&format!("could not open {path} ({status})")),
        },
        None => std::ptr::null_mut(),
    };
    let code = match op {
        "find" => find(keychain, service, account),
        "add" => add(keychain, service, account),
        _ => fail("usage: --keychain find|add <service> <account> [keychain-file]"),
    };
    if !keychain.is_null() {
        // SAFETY: a keychain reference SecKeychainOpen returned and nothing else holds.
        unsafe { CFRelease(keychain) };
    }
    code
}

fn open_keychain(path: &str) -> Result<SecKeychainRef, OsStatus> {
    let path = CString::new(path).map_err(|_| -50)?;
    let mut keychain: SecKeychainRef = std::ptr::null_mut();
    // SAFETY: a NUL-terminated path and an out pointer to a local.
    let status = unsafe { SecKeychainOpen(path.as_ptr(), &mut keychain) };
    if status == 0 { Ok(keychain) } else { Err(status) }
}

fn find(keychain: SecKeychainRef, service: &str, account: &str) -> i32 {
    let mut length: u32 = 0;
    let mut data: *mut c_void = std::ptr::null_mut();
    // SAFETY: lengths match the buffers; a null keychain searches the default list; out pointers
    // are locals, and the returned password buffer is freed below.
    let status = unsafe {
        SecKeychainFindGenericPassword(
            keychain as *const c_void,
            service.len() as u32,
            service.as_ptr().cast(),
            account.len() as u32,
            account.as_ptr().cast(),
            &mut length,
            &mut data,
            std::ptr::null_mut(),
        )
    };
    if status == ERR_SEC_ITEM_NOT_FOUND {
        return EXIT_NOT_FOUND;
    }
    if status != 0 || data.is_null() {
        return fail(&format!("find failed ({status})"));
    }
    // SAFETY: Security returned `length` bytes at `data`, valid until freed.
    let password = unsafe { std::slice::from_raw_parts(data as *const u8, length as usize) }.to_vec();
    // SAFETY: the buffer SecKeychainFindGenericPassword returned.
    unsafe { SecKeychainItemFreeContent(std::ptr::null_mut(), data) };
    let mut out = std::io::stdout().lock();
    if out.write_all(&password).and_then(|_| out.write_all(b"\n")).and_then(|_| out.flush()).is_err() {
        return 1;
    }
    0
}

fn add(keychain: SecKeychainRef, service: &str, account: &str) -> i32 {
    let mut password = Vec::new();
    if std::io::stdin().read_to_end(&mut password).is_err() || password.is_empty() {
        return fail("add needs the password on stdin");
    }
    // SAFETY: lengths match the buffers; a null keychain means the default keychain.
    let status = unsafe {
        SecKeychainAddGenericPassword(
            keychain,
            service.len() as u32,
            service.as_ptr().cast(),
            account.len() as u32,
            account.as_ptr().cast(),
            password.len() as u32,
            password.as_ptr().cast(),
            std::ptr::null_mut(),
        )
    };
    if status != 0 {
        return fail(&format!("add failed ({status})"));
    }
    0
}
