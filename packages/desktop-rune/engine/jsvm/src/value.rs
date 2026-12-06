use std::sync::Arc;

use crate::host::{Control, DeferredId, FnId, HostHandle, Msg, Settlement};
use crate::HeapStats;

#[derive(Debug, Clone)]
pub enum Value {
    Undefined,
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Bytes(Vec<u8>),
    Shared(Arc<[u8]>),
    /// Handed to JS as an external `Uint8Array`, no copy.
    U8Array(Vec<u8>),
    I32Array(Vec<i32>),
    F64Array(Vec<f64>),
    BigInt(i64),
    Array(Vec<Value>),
    Object(Vec<(String, Value)>),
    /// An array of objects sharing one set of keys (e.g. SQL rows); each key string is made once per call.
    Rows { columns: Vec<String>, rows: Vec<Vec<Value>> },
    Json(String),
    Function(FnId),
}

impl From<()> for Value {
    fn from(_: ()) -> Self {
        Value::Undefined
    }
}
impl From<bool> for Value {
    fn from(v: bool) -> Self {
        Value::Bool(v)
    }
}
impl From<f64> for Value {
    fn from(v: f64) -> Self {
        Value::Number(v)
    }
}
impl From<u32> for Value {
    fn from(v: u32) -> Self {
        Value::Number(v.into())
    }
}
impl From<i64> for Value {
    fn from(v: i64) -> Self {
        Value::Number(v as f64)
    }
}
impl From<String> for Value {
    fn from(v: String) -> Self {
        Value::String(v)
    }
}
impl From<&str> for Value {
    fn from(v: &str) -> Self {
        Value::String(v.to_owned())
    }
}
impl From<Vec<u8>> for Value {
    fn from(v: Vec<u8>) -> Self {
        Value::Bytes(v)
    }
}
impl<T: Into<Value>> From<Option<T>> for Value {
    fn from(v: Option<T>) -> Self {
        v.map_or(Value::Null, Into::into)
    }
}

#[derive(Debug, Clone)]
pub struct JsError {
    pub name: String,
    pub message: String,
    pub stack: Option<String>,
    /// Extra own properties of the thrown or rejected error (Node's `code`, `errno`, `syscall`, `path`, `dest`).
    pub props: Vec<(String, Value)>,
}

impl JsError {
    pub fn new(message: impl Into<String>) -> Self {
        JsError { name: "Error".into(), message: message.into(), stack: None, props: Vec::new() }
    }
    pub fn named(name: impl Into<String>, message: impl Into<String>) -> Self {
        JsError { name: name.into(), ..JsError::new(message) }
    }
    pub fn type_error(message: impl Into<String>) -> Self {
        JsError::named("TypeError", message)
    }
    pub fn range_error(message: impl Into<String>) -> Self {
        JsError::named("RangeError", message)
    }
    pub fn with(mut self, key: impl Into<String>, value: impl Into<Value>) -> Self {
        self.props.push((key.into(), value.into()));
        self
    }
    pub fn prop(&self, key: &str) -> Option<&Value> {
        self.props.iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }
}

impl std::fmt::Display for JsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.stack {
            Some(stack) => f.write_str(stack),
            None => write!(f, "{}: {}", self.name, self.message),
        }
    }
}

impl From<std::io::Error> for JsError {
    fn from(e: std::io::Error) -> Self {
        let code = match e.kind() {
            std::io::ErrorKind::NotFound => "ENOENT",
            std::io::ErrorKind::PermissionDenied => "EACCES",
            std::io::ErrorKind::AlreadyExists => "EEXIST",
            std::io::ErrorKind::NotADirectory => "ENOTDIR",
            std::io::ErrorKind::IsADirectory => "EISDIR",
            std::io::ErrorKind::DirectoryNotEmpty => "ENOTEMPTY",
            std::io::ErrorKind::InvalidInput => "EINVAL",
            std::io::ErrorKind::BrokenPipe => "EPIPE",
            std::io::ErrorKind::ConnectionRefused => "ECONNREFUSED",
            std::io::ErrorKind::ConnectionReset => "ECONNRESET",
            std::io::ErrorKind::TimedOut => "ETIMEDOUT",
            std::io::ErrorKind::AddrInUse => "EADDRINUSE",
            _ => "EIO",
        };
        let mut err = JsError::new(format!("{code}: {e}")).with("code", code);
        if let Some(n) = e.raw_os_error() {
            err = err.with("errno", Value::Number(-(n as f64)));
        }
        err
    }
}

/// Most elements an array or object argument may have when read whole by `Args::value`/`prop`.
pub(crate) const MAX_ARG_ELEMENTS: u32 = 1 << 24;

pub(crate) fn check_arg_len(len: u32) -> Result<(), JsError> {
    if len > MAX_ARG_ELEMENTS {
        return Err(JsError::range_error(format!("array too long for a native argument (length {len})")));
    }
    Ok(())
}

/// Capacity to reserve for `len` elements a JS value claims to have: sparse arrays report lengths they don't hold.
pub(crate) fn reserve_for(len: u32) -> usize {
    len.min(4096) as usize
}

/// Arguments of one native call. Borrowed views (`bytes`, `str_ref`) are valid only during the call.
pub trait Args {
    fn len(&self) -> usize;
    fn is_empty(&self) -> bool {
        self.len() == 0
    }
    fn kind(&self, i: usize) -> &'static str;
    fn f64(&self, i: usize) -> Result<f64, JsError>;
    fn bool(&self, i: usize) -> Result<bool, JsError>;
    fn string(&self, i: usize) -> Result<String, JsError>;
    fn bytes(&self, i: usize) -> Result<&[u8], JsError>;
    /// Writable view of a caller's ArrayBuffer/typed array, for filling it in place during the call.
    #[allow(clippy::mut_from_ref)]
    fn bytes_mut(&self, i: usize) -> Result<&mut [u8], JsError>;
    fn bigint(&self, i: usize) -> Result<i64, JsError>;
    /// Property `name` of object argument `i`, converted like [`Args::value`].
    fn prop(&self, i: usize, name: &str) -> Result<Value, JsError>;
    fn json(&self, i: usize) -> Result<String, JsError>;
    fn function(&self, i: usize) -> Result<FnId, JsError>;
    /// The whole argument as a tree: objects, arrays, bytes (copied), BigInt, scalars; functions are kept as [`FnId`].
    fn value(&self, i: usize) -> Result<Value, JsError>;
    fn u32(&self, i: usize) -> Result<u32, JsError> {
        self.f64(i).map(|v| v as u32)
    }
    fn opt_string(&self, i: usize) -> Result<Option<String>, JsError> {
        match self.kind(i) {
            "undefined" | "null" => Ok(None),
            _ => self.string(i).map(Some),
        }
    }
}

/// What a native function may do besides returning a value.
pub struct Cx<'a> {
    pub(crate) shared: &'a CxShared,
    pub(crate) heap: &'a dyn Fn() -> HeapStats,
}

#[derive(Clone)]
pub struct CxShared {
    pub(crate) host: HostHandle,
}

impl Cx<'_> {
    /// Keeps a JS function alive as a [`Callback`] callable from any thread.
    pub fn callback(&self, f: FnId) -> Callback {
        Callback(Arc::new(CallbackInner { f, host: self.shared.host.clone() }))
    }
    pub fn host(&self) -> &HostHandle {
        &self.shared.host
    }
    pub fn heap(&self) -> HeapStats {
        (self.heap)()
    }
}

/// Settles the Promise a `Module::promise` function returned, from any thread. Dropping it unsettled rejects.
pub struct Resolver {
    pub(crate) host: HostHandle,
    pub(crate) id: DeferredId,
    pub(crate) done: bool,
}

impl Resolver {
    pub fn resolve(mut self, v: Value) -> bool {
        self.done = true;
        self.host.send(Msg::Settle(self.id, Settlement::Done(Ok(v))))
    }
    pub fn reject(mut self, e: JsError) -> bool {
        self.done = true;
        self.host.send(Msg::Settle(self.id, Settlement::Done(Err(e))))
    }
    /// Settles with what `f` returns, run on the JS thread (e.g. to copy into a caller's buffer).
    pub fn settle_with(mut self, f: impl FnOnce(&mut Control) -> Result<Value, JsError> + Send + 'static) -> bool {
        self.done = true;
        self.host.send(Msg::Settle(self.id, Settlement::With(Box::new(f))))
    }
}

impl Drop for Resolver {
    fn drop(&mut self) {
        if !self.done {
            self.host.send(Msg::Settle(self.id, Settlement::Done(Err(JsError::new("the native operation was dropped before it settled")))));
        }
    }
}

pub type Job = Box<dyn FnOnce() -> Result<Value, JsError> + Send>;

pub type SyncFn = Box<dyn Fn(&mut Cx, &dyn Args) -> Result<Value, JsError> + Send + Sync>;
pub type TaskFn = Box<dyn Fn(&mut Cx, &dyn Args) -> Result<Job, JsError> + Send + Sync>;
pub type PromiseFn = Box<dyn Fn(&mut Cx, &dyn Args, Resolver) -> Result<(), JsError> + Send + Sync>;

pub enum NativeFn {
    Sync(SyncFn),
    /// Reads its arguments on the JS thread, runs the returned job on a worker thread and resolves a Promise.
    Task(TaskFn),
    /// Returns a Promise settled through the [`Resolver`] from any thread; an `Err` rejects it at once.
    Promise(PromiseFn),
}

/// Native functions and constants installed as `globalThis.__stellaNative.<name>`; modules sharing a name merge, later ones winning.
pub struct Module {
    pub name: String,
    pub functions: Vec<(String, NativeFn)>,
    pub constants: Vec<(String, Value)>,
    pub on_reset: Option<Arc<dyn Fn() + Send + Sync>>,
}

impl Module {
    pub fn new(name: impl Into<String>) -> Self {
        Module { name: name.into(), functions: Vec::new(), constants: Vec::new(), on_reset: None }
    }
    /// Runs on the JS thread after a VM died or was reloaded, before the fresh VM boots: release what the dead
    /// generation owned (servers, sockets, watchers), since none of its callbacks can run again.
    pub fn on_reset(mut self, f: impl Fn() + Send + Sync + 'static) -> Self {
        self.on_reset = Some(Arc::new(f));
        self
    }
    pub fn constant(mut self, name: &str, v: impl Into<Value>) -> Self {
        self.constants.push((name.into(), v.into()));
        self
    }
    pub fn promise(mut self, name: &str, f: impl Fn(&mut Cx, &dyn Args, Resolver) -> Result<(), JsError> + Send + Sync + 'static) -> Self {
        self.functions.push((name.into(), NativeFn::Promise(Box::new(f))));
        self
    }
    pub fn sync(mut self, name: &str, f: impl Fn(&mut Cx, &dyn Args) -> Result<Value, JsError> + Send + Sync + 'static) -> Self {
        self.functions.push((name.into(), NativeFn::Sync(Box::new(f))));
        self
    }
    pub fn task(mut self, name: &str, f: impl Fn(&mut Cx, &dyn Args) -> Result<Job, JsError> + Send + Sync + 'static) -> Self {
        self.functions.push((name.into(), NativeFn::Task(Box::new(f))));
        self
    }
}

pub(crate) struct CallbackInner {
    f: FnId,
    host: HostHandle,
}

impl Drop for CallbackInner {
    fn drop(&mut self) {
        self.host.send(Msg::Release(self.f));
    }
}

/// A JS function callable from any thread; each call is queued as a task on the JS thread.
#[derive(Clone)]
pub struct Callback(Arc<CallbackInner>);

impl Callback {
    pub fn call(&self, args: Vec<Value>) -> bool {
        self.0.host.send(Msg::Call(self.0.f, args))
    }
    pub fn id(&self) -> FnId {
        self.0.f
    }
}

pub(crate) fn run_task(host: &HostHandle, d: DeferredId, job: Job) {
    host.spawn_blocking(d, job);
}