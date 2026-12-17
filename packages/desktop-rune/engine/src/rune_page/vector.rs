//! A closed path-only format, shared with runeVector in ui/views/rune-node-props.ts.
//! Render straight into Rune geometry: no XML, resource resolution or image decoding.
use rune::{Color, El, LineCap, Path, Shape};
use rune_psychoscript::{Data, NodeArgs, Prop};

use super::Bridge;

fn dimension(n: Option<f64>) -> Result<f32, &'static str> {
    n.filter(|n| (1.0..=4096.0).contains(n))
        .map(|n| n as f32)
        .ok_or("expected dimensions from 1 to 4096")
}

fn paint(value: Option<&Data>) -> Result<Option<Color>, &'static str> {
    let Some(value) = value else { return Ok(None) };
    value
        .as_str()
        .filter(|s| matches!(s.len(), 7 | 9))
        .and_then(rune::color::hex)
        .map(Some)
        .ok_or("expected #RRGGBB or #RRGGBBAA path paint")
}

// Let the same path parser as Stella's desktop vectors handle command arity,
// implicit repeats, shorthand, etc. Fence the alphabet and every decimal first.
fn valid_path(d: &str) -> bool {
    let d = d.trim_start_matches([' ', '\t', '\n', '\r']);
    if d.len() < 2 || !d.starts_with(['M', 'm']) {
        return false;
    }
    let bytes = d.as_bytes();
    let mut i = 1;
    while i < bytes.len() {
        match bytes[i] {
            b'0'..=b'9' | b'.' => {
                let start = i;
                while bytes.get(i).is_some_and(u8::is_ascii_digit) {
                    i += 1;
                }
                if bytes.get(i) == Some(&b'.') {
                    i += 1;
                    while bytes.get(i).is_some_and(u8::is_ascii_digit) {
                        i += 1;
                    }
                }
                if !d[start..i].parse::<f64>().is_ok_and(|n| n <= 65536.0) {
                    return false;
                }
            }
            b if b"MmLlHhVvCcSsQqTtAaZz \t\r\n,+-".contains(&b) => i += 1,
            _ => return false,
        }
    }
    true
}

pub(super) fn build(args: &mut NodeArgs, page: &Bridge) -> Result<El, String> {
    if args.content().is_some() || !args.children.is_empty() {
        return Err("vector takes paths, not children".into());
    }
    let w = dimension(args.number("w"))?;
    let h = dimension(args.number("h"))?;
    let (vw, vh) = match args.get("viewBox") {
        None => (w, h),
        Some(Prop::Data(Data::List(v)))
            if v.len() == 4 && v[0].as_f64() == Some(0.) && v[1].as_f64() == Some(0.) =>
        {
            (dimension(v[2].as_f64())?, dimension(v[3].as_f64())?)
        }
        _ => return Err("expected viewBox [0, 0, width, height]".into()),
    };
    let paths = match args.get("paths") {
        Some(Prop::Data(Data::List(paths))) if (1..=128).contains(&paths.len()) => paths,
        _ => return Err("expected 1 to 128 paths".into()),
    };
    let mut budget = page.render.borrow_mut();
    let mut remaining = 32768usize;
    let mut shape = Shape::new().view_box(vw, vh);
    for item in paths {
        let Data::Map(item) = item else {
            return Err("expected a path object".into());
        };
        let d = item
            .get("d")
            .and_then(Data::as_str)
            .ok_or("expected path data")?;
        if d.len() > 8192 || d.len() > remaining || !valid_path(d) {
            return Err("invalid or oversized path data".into());
        }
        remaining -= d.len();
        let fill = paint(item.get("fill"))?;
        let stroke = paint(item.get("stroke"))?;
        if fill.is_none() && stroke.is_none() {
            return Err("expected fill or stroke".into());
        }
        let width = match item.get("strokeWidth") {
            None => 1.0,
            Some(n) => n
                .as_f64()
                .filter(|n| *n > 0.0 && *n <= 512.0)
                .ok_or("expected strokeWidth in (0, 512]")? as f32,
        };
        let path = Path::from_svg(d);
        // Small input can expand into many flattened edges. Charge the whole frame,
        // including quadratic intersection work for fills and translucent strokes.
        let bytes = path.retained_bytes();
        let mut cost = bytes;
        if fill.is_some() || stroke.is_some_and(|c| c.a < 1.0) {
            cost = cost.saturating_add(bytes.saturating_mul(bytes) / 128);
        }
        budget.geometry = budget
            .geometry
            .checked_sub(cost)
            .ok_or("too much vector geometry")?;
        if path
            .bounds()
            .is_some_and(|b| b.iter().any(|v| !v.is_finite() || v.abs() > 1_048_576.0))
        {
            return Err("path extends too far outside the canvas".into());
        }
        if let Some(color) = fill {
            shape = shape.fill_path(&path, color);
        }
        if let Some(color) = stroke {
            shape = shape.stroke_path(&path, width, LineCap::Round, color);
        }
    }
    Ok(rune::canvas(shape).size(w, h).clip_rounded(0.0))
}
