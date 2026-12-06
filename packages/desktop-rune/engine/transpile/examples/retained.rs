//! Live heap a `Pipeline` keeps: `cargo run --release --example retained -- <config.json> <file to edit>`.

use std::time::Instant;

use stella_transpile::{Config, ModulesRequest, Pipeline, release_freed_memory};

#[repr(C)]
#[derive(Default)]
struct Mallinfo2 {
    arena: usize,
    ordblks: usize,
    smblks: usize,
    hblks: usize,
    hblkhd: usize,
    usmblks: usize,
    fsmblks: usize,
    uordblks: usize,
    fordblks: usize,
    keepcost: usize,
}

unsafe extern "C" {
    fn mallinfo2() -> Mallinfo2;
}

fn report(label: &str) {
    let m = unsafe { mallinfo2() };
    let rss = std::fs::read_to_string("/proc/self/status").unwrap_or_default().lines().find(|l| l.starts_with("RssAnon:")).map(|l| l.split_whitespace().nth(1).unwrap_or("0").parse::<f64>().unwrap_or(0.0) / 1024.0).unwrap_or(0.0);
    println!("{label:<34} live {:>7.1} MB   free-in-arenas {:>7.1} MB   RssAnon {:>7.1} MB", (m.uordblks + m.hblkhd) as f64 / 1048576.0, m.fordblks as f64 / 1048576.0, rss);
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let config: Config = serde_json::from_str(&std::fs::read_to_string(&args[1]).unwrap()).unwrap();
    let edit = &args[2];
    let original = std::fs::read_to_string(edit).unwrap();
    report("start");
    let mut p = Pipeline::new();
    let t = Instant::now();
    let cold = p.build(&config, &ModulesRequest::default()).unwrap();
    println!("cold build {:.0} ms, {} modules", t.elapsed().as_secs_f64() * 1000.0, cold.graph.len());
    report("cold build, reply alive");
    let (hash, token) = (cold.deps.hash.clone(), cold.sync_token.clone());
    drop(cold);
    report("cold build, reply dropped");
    release_freed_memory();
    report("cold build, after malloc_trim");
    let mut token = token;
    for i in 0..5 {
        std::fs::write(edit, original.replacen("export ", &format!("const __edit{i} = {i};\nexport "), 1)).unwrap();
        let t = Instant::now();
        let d = p.build(&config, &ModulesRequest { deps: Some(hash.clone()), sync_token: Some(token.clone()), ..Default::default() }).unwrap();
        token = d.sync_token.clone();
        if i == 4 {
            println!("edit build {:.1} ms, {} modules sent", t.elapsed().as_secs_f64() * 1000.0, d.code.len());
        }
    }
    std::fs::write(edit, &original).unwrap();
    release_freed_memory();
    report("after 5 edits, after malloc_trim");
    drop(p);
    release_freed_memory();
    report("pipeline dropped, after malloc_trim");
}