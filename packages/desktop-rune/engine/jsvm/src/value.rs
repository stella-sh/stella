use std::sync::Arc;

use crate::host::{DeferredId, FnId, HostHandle, Msg};


pub enum Value {
    Undefined,
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Bytes(Vec<u8>),
    Shared(Arc<[u8]>),
    Array(Vec<Value>),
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
}

impl JsError {
    pub fn new(message: impl Into<String>) -> Self {
        JsError { name: "Error".into(), message: message.into(), stack: None }
    }
    pub fn type_error(message: impl Into<String>) -> Self {
        JsError { name: "TypeError".into(), message: message.into(), stack: None }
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
            _ => "EIO",
        };
        JsError { name: "Error".into(), message: format!("{code}: {e}"), stack: None }
    }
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
    fn json(&self, i: usize) -> Result<String, JsError>;
    fn function(&self, i: usize) -> Result<FnId, JsError>;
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
}

pub type Job = Box<dyn FnOnce() -> Result<Value, JsError> + Send>;

pub type SyncFn = Box<dyn Fn(&mut Cx, &dyn Args) -> Result<Value, JsError> + Send + Sync>;
pub type TaskFn = Box<dyn Fn(&mut Cx, &dyn Args) -> Result<Job, JsError> + Send + Sync>;

pub enum NativeFn {
    Sync(SyncFn),
    /// Reads its arguments on the JS thread, runs the returned job on a worker thread and resolves a Promise.
    Task(TaskFn),
}

pub struct Module {
    pub name: String,
    pub functions: Vec<(String, NativeFn)>,
}

impl Module {
    pub fn new(name: impl Into<String>) -> Self {
        Module { name: name.into(), functions: Vec::new() }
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