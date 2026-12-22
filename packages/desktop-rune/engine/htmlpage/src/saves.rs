//! What a pinned game keeps: one JSON object in a file the UI names, read as the game starts and replaced whole on
//! every change. A thread of its own writes, so the game never waits for the disk; closing the page waits for the last
//! write.
use std::path::{Path, PathBuf};
use std::sync::mpsc::{Sender, channel};
use std::thread::JoinHandle;

/// All of a game's saved values, as JSON text.
pub const MAX_SAVE: usize = 1 << 20;

pub struct Saves {
    tx: Option<Sender<String>>,
    writer: Option<JoinHandle<()>>,
}
/// The saved values, or none for a first run or a file that isn't one.
pub fn read(path: &Path) -> Option<String> {
    let size = std::fs::metadata(path).ok()?.len();
    (size <= MAX_SAVE as u64).then(|| std::fs::read_to_string(path).ok())?
}
fn write(path: &Path, json: &str) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let draft = path.with_extension("tmp");
    let mut file = std::fs::File::create(&draft)?;
    std::io::Write::write_all(&mut file, json.as_bytes())?;
    file.sync_all()?;
    std::fs::rename(&draft, path)
}
impl Saves {
    pub fn open(path: PathBuf) -> Saves {
        let (tx, rx) = channel::<String>();
        let writer = std::thread::Builder::new()
            .name("game-save".into())
            .spawn(move || {
                while let Ok(mut json) = rx.recv() {
                    while let Ok(newer) = rx.try_recv() {
                        json = newer;
                    }
                    if let Err(e) = write(&path, &json) {
                        eprintln!("[htmlpage] game save: {e}");
                    }
                }
            })
            .ok();
        Saves { tx: Some(tx), writer }
    }
    pub fn save(&self, json: String) {
        if let Some(tx) = &self.tx {
            let _ = tx.send(json);
        }
    }
}
impl Drop for Saves {
    fn drop(&mut self) {
        self.tx = None;
        if let Some(writer) = self.writer.take() {
            let _ = writer.join();
        }
    }
}
