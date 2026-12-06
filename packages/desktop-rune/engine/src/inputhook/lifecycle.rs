use serde_json::{Value, json};
use std::sync::{Mutex, MutexGuard};

pub type Replies = Vec<(Option<u64>, Result<Value, String>)>;

enum Phase<H> {
    Idle,
    Starting,
    Running(H),
    Stopping,
}

struct State<H> {
    generation: u64,
    phase: Phase<H>,
    starts: Vec<Option<u64>>,
    stops: Vec<Option<u64>>,
    restart: bool,
}

pub struct Lifecycle<H> {
    state: Mutex<State<H>>,
}

pub enum Start {
    Spawn(u64),
    Pending,
    Replies(Replies),
}

fn started(rids: Vec<Option<u64>>, value: bool) -> Replies {
    rids.into_iter().map(|rid| (rid, Ok(json!({ "started": value })))).collect()
}

fn stopped(rids: Vec<Option<u64>>) -> Replies {
    rids.into_iter().map(|rid| (rid, Ok(json!({ "stopped": true })))).collect()
}

impl<H> Lifecycle<H> {
    pub const fn new() -> Self {
        Self { state: Mutex::new(State { generation: 0, phase: Phase::Idle, starts: Vec::new(), stops: Vec::new(), restart: false }) }
    }

    fn lock(&self) -> MutexGuard<'_, State<H>> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn start(&self, rid: Option<u64>) -> Start {
        let mut state = self.lock();
        match state.phase {
            Phase::Idle => {
                state.generation += 1;
                state.phase = Phase::Starting;
                state.starts.push(rid);
                Start::Spawn(state.generation)
            }
            Phase::Starting => {
                state.starts.push(rid);
                Start::Pending
            }
            Phase::Running(_) => Start::Replies(started(vec![rid], true)),
            Phase::Stopping => {
                state.restart = true;
                state.starts.push(rid);
                Start::Pending
            }
        }
    }

    /// `signal` runs under the lock, while the worker that published `H` is still waiting on it.
    pub fn stop(&self, rid: Option<u64>, signal: impl FnOnce(&H)) -> Replies {
        let mut state = self.lock();
        state.restart = false;
        match std::mem::replace(&mut state.phase, Phase::Stopping) {
            Phase::Idle => {
                state.phase = Phase::Idle;
                return stopped(vec![rid]);
            }
            Phase::Running(handle) => signal(&handle),
            Phase::Starting | Phase::Stopping => {}
        }
        state.stops.push(rid);
        Replies::new()
    }

    /// Whether a hook is installed or on its way in or out.
    pub fn active(&self) -> bool {
        !matches!(self.lock().phase, Phase::Idle)
    }

    pub fn wanted(&self, generation: u64) -> bool {
        let state = self.lock();
        state.generation == generation && matches!(state.phase, Phase::Starting | Phase::Running(_))
    }

    /// Publishes an installed hook. `None` means a stop came first: tear the hook down and `finish`.
    pub fn publish(&self, generation: u64, handle: H) -> Option<Replies> {
        let mut state = self.lock();
        if state.generation != generation || !matches!(state.phase, Phase::Starting) {
            return None;
        }
        state.phase = Phase::Running(handle);
        Some(started(std::mem::take(&mut state.starts), true))
    }

    /// The worker's hook is gone (or was never installed). Answers the stops, then either hands the
    /// worker the next generation (a start came while it was stopping) or settles idle.
    pub fn finish(&self, generation: u64) -> (Option<u64>, Replies) {
        let mut state = self.lock();
        if state.generation != generation {
            return (None, Replies::new());
        }
        let mut replies = stopped(std::mem::take(&mut state.stops));
        if std::mem::take(&mut state.restart) {
            state.generation += 1;
            state.phase = Phase::Starting;
            return (Some(state.generation), replies);
        }
        state.phase = Phase::Idle;
        replies.extend(started(std::mem::take(&mut state.starts), false));
        (None, replies)
    }

    pub fn fail(&self, generation: u64, error: &str) -> Replies {
        let mut state = self.lock();
        if state.generation != generation {
            return Replies::new();
        }
        state.phase = Phase::Idle;
        state.restart = false;
        let mut replies = stopped(std::mem::take(&mut state.stops));
        replies.extend(std::mem::take(&mut state.starts).into_iter().map(|rid| (rid, Err(error.to_owned()))));
        replies
    }
}