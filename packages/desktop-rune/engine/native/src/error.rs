use std::fmt;
use std::ops::{Deref, DerefMut};

/// A failure in Node's shape: the JS side throws or rejects an `Error` carrying these fields. Boxed so `Result<T, NodeError>` stays one word.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeError(Box<NodeErrorFields>);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeErrorFields {
    pub code: String,
    pub errno: Option<i32>,
    pub syscall: Option<String>,
    pub path: Option<String>,
    pub dest: Option<String>,
    pub message: String,
    /// The JS constructor: "Error", "TypeError" or "RangeError".
    pub name: &'static str,
}

impl Deref for NodeError {
    type Target = NodeErrorFields;
    fn deref(&self) -> &NodeErrorFields {
        &self.0
    }
}

impl DerefMut for NodeError {
    fn deref_mut(&mut self) -> &mut NodeErrorFields {
        &mut self.0
    }
}

impl NodeError {
    /// An error with a code and message only (`ERR_*` codes, library failures).
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        NodeError(Box::new(NodeErrorFields { code: code.into(), errno: None, syscall: None, path: None, dest: None, message: message.into(), name: "Error" }))
    }
    pub fn type_error(code: impl Into<String>, message: impl Into<String>) -> Self {
        let mut e = NodeError::new(code, message);
        e.name = "TypeError";
        e
    }
    pub fn range_error(code: impl Into<String>, message: impl Into<String>) -> Self {
        let mut e = NodeError::new(code, message);
        e.name = "RangeError";
        e
    }
}

impl fmt::Display for NodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for NodeError {}

/// Node's error code, its libuv errno for this OS, and libuv's description.
struct Known {
    code: &'static str,
    text: &'static str,
    #[cfg(unix)]
    errno: i32,
    #[cfg(windows)]
    uv: i32,
}

macro_rules! known {
    ($($code:ident $uv:literal $text:literal),* $(,)?) => {
        const KNOWN: &[Known] = &[$(Known {
            code: stringify!($code),
            text: $text,
            #[cfg(unix)]
            errno: libc::$code,
            #[cfg(windows)]
            uv: $uv,
        }),*];
    };
}

known! {
    E2BIG -4093 "argument list too long",
    EACCES -4092 "permission denied",
    EADDRINUSE -4091 "address already in use",
    EADDRNOTAVAIL -4090 "address not available",
    EAFNOSUPPORT -4089 "address family not supported",
    EAGAIN -4088 "resource temporarily unavailable",
    EALREADY -4084 "connection already in progress",
    EBADF -4083 "bad file descriptor",
    EBUSY -4082 "resource busy or locked",
    ECANCELED -4081 "operation canceled",
    ECONNABORTED -4079 "software caused connection abort",
    ECONNREFUSED -4078 "connection refused",
    ECONNRESET -4077 "connection reset by peer",
    EEXIST -4075 "file already exists",
    EFAULT -4074 "bad address in system call argument",
    EHOSTUNREACH -4073 "host is unreachable",
    EINTR -4072 "interrupted system call",
    EINVAL -4071 "invalid argument",
    EIO -4070 "i/o error",
    EISCONN -4069 "socket is already connected",
    EISDIR -4068 "illegal operation on a directory",
    ELOOP -4067 "too many symbolic links encountered",
    EMFILE -4066 "too many open files",
    EMSGSIZE -4065 "message too long",
    ENAMETOOLONG -4064 "name too long",
    ENETDOWN -4063 "network is down",
    ENETUNREACH -4062 "network is unreachable",
    ENFILE -4061 "file table overflow",
    ENOBUFS -4060 "no buffer space available",
    ENODEV -4059 "no such device",
    ENOENT -4058 "no such file or directory",
    ENOMEM -4057 "not enough memory",
    ENOSPC -4055 "no space left on device",
    ENOSYS -4054 "function not implemented",
    ENOTCONN -4053 "socket is not connected",
    ENOTDIR -4052 "not a directory",
    ENOTEMPTY -4051 "directory not empty",
    ENOTSOCK -4050 "socket operation on non-socket",
    ENOTSUP -4049 "operation not supported on socket",
    EPERM -4048 "operation not permitted",
    EPIPE -4047 "broken pipe",
    EPROTO -4046 "protocol error",
    EROFS -4043 "read-only file system",
    ESPIPE -4041 "invalid seek",
    ESRCH -4040 "no such process",
    ETIMEDOUT -4039 "connection timed out",
    ETXTBSY -4038 "text file is busy",
    EXDEV -4037 "cross-device link not permitted",
    EFBIG -4036 "file too large",
    ERANGE -4034 "result too large",
    ENXIO -4033 "no such device or address",
    EMLINK -4032 "too many links",
}

/// libuv's `uv_translate_sys_error` for the Win32 and Winsock codes the host can meet.
#[cfg(windows)]
fn win32_code(e: i32) -> &'static str {
    match e {
        2 | 3 | 15 | 123 | 161 | 1231 => "ENOENT",
        4 => "EMFILE",
        5 => "EPERM",
        6 => "EBADF",
        8 | 14 => "ENOMEM",
        17 => "EXDEV",
        19 => "EROFS",
        32 | 33 | 231 => "EBUSY",
        50 => "ENOTSUP",
        80 | 183 => "EEXIST",
        87 | 131 => "EINVAL",
        109 | 232 => "EPIPE",
        112 => "ENOSPC",
        121 | 1460 | 10060 => "ETIMEDOUT",
        145 => "ENOTEMPTY",
        206 => "ENAMETOOLONG",
        267 => "ENOTDIR",
        740 | 998 | 10013 => "EACCES",
        995 => "ECANCELED",
        1314 => "EPERM",
        1921 => "ELOOP",
        10035 => "EAGAIN",
        10048 => "EADDRINUSE",
        10049 => "EADDRNOTAVAIL",
        10050 => "ENETDOWN",
        10051 => "ENETUNREACH",
        10053 => "ECONNABORTED",
        10054 => "ECONNRESET",
        10055 => "ENOBUFS",
        10056 => "EISCONN",
        10057 => "ENOTCONN",
        10061 => "ECONNREFUSED",
        10065 => "EHOSTUNREACH",
        _ => "EIO",
    }
}

fn known(code: &str) -> Option<&'static Known> {
    KNOWN.iter().find(|k| k.code == code)
}

fn kind_code(kind: std::io::ErrorKind) -> &'static str {
    use std::io::ErrorKind as K;
    match kind {
        K::NotFound => "ENOENT",
        K::PermissionDenied => "EACCES",
        K::AlreadyExists => "EEXIST",
        K::ConnectionRefused => "ECONNREFUSED",
        K::ConnectionReset => "ECONNRESET",
        K::ConnectionAborted => "ECONNABORTED",
        K::NotConnected => "ENOTCONN",
        K::AddrInUse => "EADDRINUSE",
        K::AddrNotAvailable => "EADDRNOTAVAIL",
        K::BrokenPipe => "EPIPE",
        K::WouldBlock => "EAGAIN",
        K::InvalidInput => "EINVAL",
        K::TimedOut => "ETIMEDOUT",
        K::Interrupted => "EINTR",
        K::Unsupported => "ENOTSUP",
        K::OutOfMemory => "ENOMEM",
        K::NotADirectory => "ENOTDIR",
        K::IsADirectory => "EISDIR",
        K::DirectoryNotEmpty => "ENOTEMPTY",
        K::ReadOnlyFilesystem => "EROFS",
        K::CrossesDevices => "EXDEV",
        K::InvalidFilename => "ENAMETOOLONG",
        K::StorageFull => "ENOSPC",
        K::FileTooLarge => "EFBIG",
        K::ResourceBusy => "EBUSY",
        K::ExecutableFileBusy => "ETXTBSY",
        K::Deadlock => "EDEADLK",
        K::TooManyLinks => "EMLINK",
        K::NotSeekable => "ESPIPE",
        K::HostUnreachable => "EHOSTUNREACH",
        K::NetworkUnreachable => "ENETUNREACH",
        K::NetworkDown => "ENETDOWN",
        _ => "EIO",
    }
}

/// Node's code and negative errno for an OS error.
pub fn code_of(e: &std::io::Error) -> (&'static str, i32) {
    #[cfg(unix)]
    if let Some(raw) = e.raw_os_error() {
        return match KNOWN.iter().find(|k| k.errno == raw) {
            Some(k) => (k.code, -raw),
            None => ("UNKNOWN", -raw),
        };
    }
    #[cfg(windows)]
    if let Some(raw) = e.raw_os_error() {
        let code = win32_code(raw);
        return (code, known(code).map_or(-4094, |k| k.uv));
    }
    let code = kind_code(e.kind());
    (code, errno_of(code))
}

/// The negative errno Node reports for a code on this OS (-4094, UV_UNKNOWN, when it has none).
pub fn errno_of(code: &str) -> i32 {
    match known(code) {
        #[cfg(unix)]
        Some(k) => -k.errno,
        #[cfg(windows)]
        Some(k) => k.uv,
        None => -4094,
    }
}

pub fn describe(code: &str) -> &'static str {
    known(code).map_or("unknown error", |k| k.text)
}

impl NodeError {
    /// Node's error for a failed system call: `ENOENT: no such file or directory, open '/x'`.
    pub fn sys(code: &str, syscall: &str, path: Option<&str>, dest: Option<&str>) -> Self {
        let mut message = format!("{code}: {}, {syscall}", describe(code));
        if let Some(p) = path {
            message.push_str(&format!(" '{p}'"));
        }
        if let Some(d) = dest {
            message.push_str(&format!(" -> '{d}'"));
        }
        let mut e = NodeError::new(code, message);
        e.errno = Some(errno_of(code));
        e.syscall = Some(syscall.to_owned());
        e.path = path.map(str::to_owned);
        e.dest = dest.map(str::to_owned);
        e
    }

    pub fn io(e: &std::io::Error, syscall: &str, path: Option<&str>, dest: Option<&str>) -> Self {
        if let Some(inner) = e.get_ref().and_then(|i| i.downcast_ref::<NodeError>()) {
            return inner.clone();
        }
        let (code, errno) = code_of(e);
        let mut err = NodeError::sys(code, syscall, path, dest);
        err.errno = Some(errno);
        if code == "UNKNOWN" {
            err.message = format!("UNKNOWN: {e}, {syscall}");
        }
        err
    }

    pub fn from_io(e: std::io::Error, syscall: &str, path: &str) -> Self {
        NodeError::io(&e, syscall, Some(path), None)
    }
}

pub type Result<T> = std::result::Result<T, NodeError>;
