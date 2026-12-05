//! The one tokio runtime behind net, http, fetch, ws and proc: current-thread, on its own thread, started on first use.
//! With nothing in flight it is parked in the OS poller, so idle costs no wakeups.

use std::future::Future;
use std::sync::OnceLock;

use tokio::runtime::{Builder, Handle};

static IO: OnceLock<Handle> = OnceLock::new();

pub fn handle() -> &'static Handle {
    IO.get_or_init(|| {
        let rt = Builder::new_current_thread().enable_all().thread_name("stella-io").build().expect("the io runtime starts");
        let handle = rt.handle().clone();
        std::thread::Builder::new()
            .name("stella-io".into())
            .stack_size(1 << 20)
            .spawn(move || rt.block_on(std::future::pending::<()>()))
            .expect("the io thread starts");
        handle
    })
}

pub fn spawn<F: Future<Output = ()> + Send + 'static>(f: F) -> tokio::task::JoinHandle<()> {
    handle().spawn(f)
}