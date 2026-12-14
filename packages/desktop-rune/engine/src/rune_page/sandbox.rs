//! Fence Rune's native constructors before the VM snapshots them for JSX. In particular,
//! script keys must not address Stella controls, and rich links must not invoke OS handlers.
use std::collections::HashMap;
use std::rc::Rc;
use std::time::{Duration, Instant};

use rune_psychoscript::{
    Host, HostCtx, HostNode, JsError, JsResult, ScriptOptions, Val, bridge::TokenBits,
};

use super::{Bridge, Win};

#[derive(Default)]
pub(super) struct Budget {
    rows: Rows,
    in_row: bool,
    lists: usize,
    read_start: Option<Instant>,
    read_time: Duration,
    remaining: usize,
    nodes: usize,
    text: usize,
    pub(super) geometry: usize,
    depth: HashMap<TokenBits, usize>,
    pub(super) fields: HashMap<String, rune::TextEdit>,
    pub(super) inputs: std::collections::HashSet<String>,
}

impl Budget {
    pub(super) fn begin(&mut self, s: &Win, namespace: &str) {
        self.rows = Rows::default();
        self.lists = 0;
        self.read_start = None;
        self.remaining = 80_000;
        self.nodes = 8192;
        self.text = 2 << 20;
        self.geometry = 1 << 20;
        self.fields = s.rune_fields.snapshot(namespace);
        self.inputs.clear();
    }

    pub(super) fn finish(&mut self) {
        self.remaining = 0;
        self.nodes = 0;
        self.depth.clear();
        self.fields.clear();
    }

    // JS getters can return different values on successive reads. Snapshot once, into
    // dense arrays and null-prototype records; only hand those to the raw constructors.
    // The heap quota alone doesn't bound the native tree produced from shared objects.
    fn copy(
        &mut self,
        ctx: &mut HostCtx<'_>,
        val: Val,
        nesting: usize,
        frame: &mut Frame<'_>,
    ) -> Result<Val, Val> {
        if self.remaining == 0 || nesting > 12 {
            return Err(ctx.error("Rune view is too large or nested"));
        }
        self.remaining -= 1;
        if let Val::Token(token) = val {
            frame.depth = frame
                .depth
                .max(1 + self.depth.get(&token).copied().unwrap_or_default());
            if frame.depth > 96 {
                return Err(ctx.error("Rune view is too deeply nested"));
            }
        } else if let Some(len) = ctx.array_len(val) {
            if len > 8192 {
                return Err(ctx.error("Too many Rune children"));
            }
            let mut items = Vec::with_capacity(len);
            for i in 0..len {
                let child = ctx.array_get(val, i).unwrap_or(Val::UNDEFINED);
                items.push(self.copy(ctx, child, nesting + 1, frame)?);
            }
            return Ok(ctx.new_array_from(&items));
        } else if ctx.is_plain_object(val) {
            let mut fields = Vec::new();
            ctx.obj_for_each(val, |name, v| {
                if fields.len() <= 128 {
                    fields.push((name.to_owned(), v));
                }
            });
            if fields.len() > 128 {
                return Err(ctx.error("Too many Rune props"));
            }
            let out = ctx.call_fn_val(frame.create, Val::UNDEFINED, &[Val::NULL])?;
            for (name, value) in fields {
                let value = match name.as_str() {
                    "matched" | "matchedCrop" | "help" | "helpSide" | "helpOpen" | "href"
                    | "onLink" | "menuTrigger" => {
                        return Err(
                            ctx.error("Unavailable Rune view prop; use a Stella action instead")
                        );
                    }
                    "size" if value.as_f64().is_some_and(|n| !(1.0..=512.0).contains(&n)) => {
                        return Err(ctx.error("Invalid Rune size"));
                    }
                    "key" if !value.is_nullish() => {
                        let key = ctx
                            .as_str(value)
                            .or_else(|| value.as_f64().map(|n| n.to_string()))
                            .ok_or_else(|| ctx.type_error("Rune key must be a string or number"))?;
                        if key.len() > 256 {
                            return Err(ctx.error("Rune key is too long"));
                        }
                        ctx.new_str(&format!("{}:{key}", frame.namespace))
                    }
                    _ => self.copy(ctx, value, nesting + 1, frame)?,
                };
                ctx.obj_set_str(out, &name, value);
            }
            return Ok(out);
        } else if val.is_str() {
            let len = ctx.with_str(val, str::len).unwrap_or_default();
            self.text = self
                .text
                .checked_sub(len)
                .ok_or_else(|| ctx.error("Too much text in Rune view"))?;
        } else if ctx.is_bytes(val) {
            return Err(ctx.error("Binary props are not supported"));
        }
        Ok(val)
    }
}

// The compiler's estimates are hints, not authority. Reserve the largest row
// allowance for *each* slot before admitting a stack (including memo hits and
// offscreen rows). Every later VM entry is independently capped to that size;
// scrolling back through an evicted row doesn't spend the page budget twice.
#[derive(Default, Clone, Copy)]
struct Rows {
    count: usize,
    nodes: usize,
    text: usize,
}

impl Rows {
    fn values(self) -> usize {
        // At most 110 props, plus props/child arrays and node references.
        self.nodes * 3 + 110
    }
}

impl Budget {
    fn reserve_rows(&mut self, count: usize, nodes: f64, text: f64) -> bool {
        if self.in_row
            || !(1..=2048).contains(&count)
            || !(1.0..=32.0).contains(&nodes)
            || !(0.0..=65536.0).contains(&text)
        {
            return false;
        }
        let used = self.rows;
        let next = Rows {
            count: used.count + count,
            nodes: used.nodes.max(nodes as usize),
            text: used.text.max(text as usize),
        };
        let n = next.count * next.nodes - used.count * used.nodes + 2;
        let v = next.count * next.values() - used.count * used.values();
        let t = next.count * next.text - used.count * used.text;
        if self.nodes < n || self.remaining < v || self.text < t {
            return false;
        }
        self.nodes -= n;
        self.remaining -= v;
        self.text -= t;
        self.rows = next;
        self.lists += 1;
        true
    }
}

pub(super) fn rows(options: ScriptOptions, bridge: &Rc<Bridge>) -> ScriptOptions {
    let page = bridge.clone();
    options
        // The upstream default keeps five viewports of rows mounted. We have an
        // exact height and can advance the window in smaller increments.
        .node(
            HostNode::new("rowWindow", |args| {
                let list = args.children.pop().ok_or("Expected a Rune list")?;
                Ok(list.virtual_overscan(0.5, 0.25))
            })
            .props(|_| false),
        )
        .around_read(move |state, run| {
            if !page.alive.get()
                || page.failed.get()
                || !state
                    .downcast_ref::<Win>()
                    .is_some_and(|s| s.node == page.window)
            {
                return;
            }
            let start = Instant::now();
            {
                let mut b = page.render.borrow_mut();
                if b.in_row || b.nodes != 0 {
                    return;
                }
                // A guest must not be able to multiply the VM watchdog by the
                // list length. Charge a burst of row reads together.
                if b.read_start
                    .is_none_or(|last| start.duration_since(last) > Duration::from_millis(250))
                {
                    b.read_start = Some(start);
                    b.read_time = Duration::ZERO;
                }
                if b.read_time >= Duration::from_millis(75) {
                    drop(b);
                    page.error("Rune row time limit exceeded");
                    return;
                }
                b.in_row = true;
                b.nodes = b.rows.nodes;
                b.remaining = b.rows.values();
                b.text = b.rows.text;
                b.geometry = 0;
            }
            run();
            let mut b = page.render.borrow_mut();
            b.finish();
            b.in_row = false;
            b.read_time += start.elapsed();
        })
}

struct Frame<'a> {
    namespace: &'a str,
    create: Val,
    depth: usize,
}
fn install_ui(host: &mut Host<'_>, bridge: &Rc<Bridge>) -> JsResult<Val> {
    let ui = host
        .get_module("@rune/ui")
        .ok_or_else(|| JsError::missing("Missing Rune UI"))?;
    let ctx = host.ctx();
    // Custom HostNodes are lazy getters. Resolve those in the pristine VM, before page
    // code can run. Only the checked functions are reachable by require() or JSX.
    let create = ctx
        .get_global("Object")
        .and_then(|obj| ctx.obj_get_str(obj, "create"))
        .and_then(|f| ctx.pin_fn(f))
        .ok_or_else(|| JsError::missing("Missing Object.create"))?;
    let constructors = ctx
        .eval_module(
            "return u => [u.row, u.col, u.box, u.spacer, u.text, u.rich, u.glass, u.icon, u.input, u.vector, u.virtualList, u.rowWindow]",
            "stella-ui.js",
        )
        .and_then(|read| ctx.call_fn_val(read, Val::UNDEFINED, &[ui]))
        .map_err(|e| JsError::runtime(ctx.format_val(e)))?;
    let safe = ctx.new_object(12);
    let hex = ctx
        .obj_get_str(ui, "hex")
        .ok_or_else(|| JsError::missing("Missing ui.hex"))?;
    ctx.obj_set_str(safe, "hex", hex);
    for (i, name) in [
        "row", "col", "box", "spacer", "text", "rich", "glass", "icon", "input", "vector",
    ]
    .into_iter()
    .enumerate()
    {
        let ctor = ctx
            .array_get(constructors, i)
            .and_then(|f| ctx.pin_fn(f))
            .ok_or_else(|| JsError::missing(format!("Missing ui.{name}")))?;
        let page = bridge.clone();
        let checked = ctx.new_local_fn(name, move |ctx, args| {
            if args.len() > 2 {
                return Err(ctx.type_error("Use one props object and a child list"));
            }
            // The upstream variadic text formatter expands every {1} occurrence
            // into a Rust String outside the VM. Only accept text(content, props?).
            let text = matches!(name, "text" | "rich");
            if text && !args.get(1).is_nullish() && !ctx.is_plain_object(args.get(1)) {
                return Err(
                    ctx.type_error("Use ui.text(content, props?) or ui.rich(items, props?)")
                );
            }
            let mut frame = Frame {
                namespace: &page.namespace,
                create: ctx.get_fn(create),
                depth: 1,
            };
            let mut values = [args.get(0), args.get(1)];
            {
                let mut budget = page
                    .render
                    .try_borrow_mut()
                    .map_err(|_| ctx.error("Rune prop getters cannot build nodes"))?;
                if budget.in_row && matches!(name, "vector" | "input") {
                    return Err(ctx.error("Unsupported node in deferred Rune row"));
                }
                budget.nodes = budget
                    .nodes
                    .checked_sub(1)
                    .ok_or_else(|| ctx.error("Too many Rune nodes"))?;
                for value in values.iter_mut().take(args.len()) {
                    *value = budget.copy(ctx, *value, 0, &mut frame)?;
                }
            }
            // Upstream text is unwrapped by default. Only edit our snapshot, never the
            // caller's props. Keep intrinsic widths for labels and honor one-line modes.
            let mut argc = args.len();
            if text && argc > 0 {
                if values[1].is_nullish() {
                    values[1] = ctx.call_fn_val(frame.create, Val::UNDEFINED, &[Val::NULL])?;
                    argc = 2;
                }
                let props = values[1];
                let single = ["noWrap", "truncate", "fadeOut"]
                    .iter()
                    .any(|k| ctx.obj_get_str(props, k).and_then(|v| v.as_bool()) == Some(true));
                if single
                    || ctx
                        .obj_get_str(props, "wrap")
                        .is_none_or(|v| v.is_nullish())
                {
                    ctx.obj_set_str(props, "wrap", Val::Bool(!single));
                }
            }
            let f = ctx.get_fn(ctor);
            let out = ctx.call_fn_val(f, Val::UNDEFINED, &values[..argc])?;
            if let Val::Token(token) = out {
                page.render.borrow_mut().depth.insert(token, frame.depth);
            }
            Ok(out)
        });
        ctx.obj_set_str(safe, name, checked);
    }
    // Never export the raw list constructor. In particular, do not accept an
    // options bag, row-key callback, scroll target, or arbitrary native key. Rune
    // validates and hashes the bounded version arrays, mixing in theme and motion.
    let list = ctx
        .array_get(constructors, 10)
        .and_then(|v| ctx.pin_fn(v))
        .ok_or_else(|| JsError::missing("Missing virtualList"))?;
    let window = ctx
        .array_get(constructors, 11)
        .and_then(|v| ctx.pin_fn(v))
        .ok_or_else(|| JsError::missing("Missing rowWindow"))?;
    let page = bridge.clone();
    let rows = ctx.new_local_fn("rows", move |ctx, args| {
        let (Some(site), Some(height), Some(gap), Some(count)) = (
            args.get(0).as_f64(),
            args.get(1).as_f64(),
            args.get(2).as_f64(),
            ctx.array_len(args.get(3)),
        ) else {
            return Ok(Val::UNDEFINED);
        };
        if !site.is_finite()
            || !(1.0..=4096.0).contains(&height)
            || !(0.0..=4096.0).contains(&gap)
            || !ctx.is_fn(args.get(4))
        {
            return Ok(Val::UNDEFINED);
        }
        let mut b = page
            .render
            .try_borrow_mut()
            .map_err(|_| ctx.error("Invalid nested Rune list"))?;
        let (Some(nodes), Some(text)) = (args.get(5).as_f64(), args.get(6).as_f64()) else {
            return Ok(Val::UNDEFINED);
        };
        if !b.reserve_rows(count, nodes, text) {
            return Ok(Val::UNDEFINED);
        }
        let key = ctx.new_str(&format!("{}/list/{}", page.namespace, b.lists));
        let config = ctx.call_fn_val(ctx.get_fn(create), Val::UNDEFINED, &[Val::NULL])?;
        for (name, value) in [
            ("key", key),
            ("scrollY", Val::Bool(false)),
            ("count", Val::from(count)),
            ("estimatedRowHeight", Val::Num(height)),
            ("gap", Val::Num(gap)),
            ("version", Val::Num(site)),
            ("rowVersions", args.get(3)),
            ("renderRow", args.get(4)),
        ] {
            ctx.obj_set_str(config, name, value);
        }
        let stack = ctx.call_fn_val(ctx.get_fn(list), Val::UNDEFINED, &[config])?;
        let out = ctx.call_fn_val(ctx.get_fn(window), Val::UNDEFINED, &[stack])?;
        if let Val::Token(token) = out {
            b.depth.insert(token, nodes as usize + 1);
        }
        Ok(out)
    });
    host.register_module("@rune/ui", safe);
    Ok(rows)
}

pub(super) fn bind(host: &mut Host<'_>, bridge: &Rc<Bridge>, initial: &str) -> JsResult<()> {
    let rows = install_ui(host, bridge)?;
    // Upstream console joins arbitrary strings in the host and retains the last
    // 256 entries outside the VM heap. Views have no external console or log sink.
    let ctx = host.ctx();
    let console = ctx.new_object(5);
    let ignore = ctx.new_local_fn("log", |_, _| Ok(Val::UNDEFINED));
    for method in ["debug", "log", "info", "warn", "error"] {
        ctx.obj_set_str(console, method, ignore);
    }
    host.global("console", console);
    let signal = host.signal("message")?;
    let ctx = host.ctx();
    let api = ctx.new_object(4);
    ctx.obj_set_str(api, "rows", rows);
    let initial = ctx.new_str(initial);
    let page = bridge.clone();
    let post = ctx.new_local_fn("post", move |ctx, args| {
        let result = ctx.with_str(args.get(0), |message| page.post(message));
        match result {
            Some(Ok(())) => Ok(Val::UNDEFINED),
            Some(Err(error)) => Err(ctx.error(error)),
            None => Err(ctx.type_error("post requires a JSON string")),
        }
    });
    ctx.obj_set_str(api, "initial", initial);
    ctx.obj_set_str(api, "message", signal);
    ctx.obj_set_str(api, "post", post);
    host.register_module("@stella/host", api);
    Ok(())
}
