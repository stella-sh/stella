use std::fmt;

/// A failure in Node's shape: the JS side throws or rejects an `Error` carrying these fields.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeError {
    pub code: String,
    pub errno: Option<i32>,
    pub syscall: Option<String>,
    pub path: Option<String>,
    pub dest: Option<String>,
    pub message: String,
    /// The JS constructor: "Error", "TypeError" or "RangeError".
    pub name: &'static str,
}

impl NodeError {
    /// An error with a code and message only (`ERR_*` codes, library failures).
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        NodeError { code: code.into(), errno: None, syscall: None, path: None, dest: None, message: message.into(), name: "Error" }
    }
    pub fn type_error(code: impl Into<String>, message: impl Into<String>) -> Self {
        NodeError { name: "TypeError", ..NodeError::new(code, message) }
    }
    pub fn range_error(code: impl Into<String>, message: impl Into<String>) -> Self {
        NodeError { name: "RangeError", ..NodeError::new(code, message) }
    }
}

impl fmt::Display for NodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for NodeError {}

pub type Result<T> = std::result::Result<T, NodeError>;
