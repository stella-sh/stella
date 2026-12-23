//! The Win32 windows: the 380x460 launcher window (launcher/common/launcher_ui.c lays it out; this paints its
//! LuiPainter calls with GDI+ and forwards input), and the update hold (`Stella.exe --hold-window`), a
//! layered, click-through picture of Stella's last frame shown while Stella restarts.
use crate::ffi::Lui;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

/// Stella's AppUserModelID (STELLA_WINDOWS_APP_USER_MODEL_ID); the Start menu shortcut carries it too.
pub const APP_ID: &str = "com.stella.app";

static CLOSE: AtomicBool = AtomicBool::new(false);
/// stella:// links a second start handed over (WM_COPYDATA), passed on with its activate message; each with what its
/// message names it by (0 from a launcher that doesn't).
static OPENED_LINKS: Mutex<Vec<(usize, String)>> = Mutex::new(Vec::new());

/// True once after the user closed the window (the caption's close button, Alt+F4); the window is hidden.
pub fn take_close() -> bool {
    CLOSE.swap(false, Ordering::SeqCst)
}

#[cfg(sup_no_native)]
mod imp {
    use super::*;
    pub fn init(_ui: *mut Lui) -> bool { false }
    pub fn show(_f: bool) {}
    pub fn hide() {}
    pub fn invalidate() {}
    pub fn lock() {}
    pub fn unlock() {}
    pub fn drag() {}
    pub fn set_quiet(_mode: &str) {}
    pub fn copy_text(_t: &str) {}
    pub fn run_with(worker: impl FnOnce() + Send + 'static) { worker() }
    pub fn start_hold(_m: &serde_json::Value) -> Option<u32> { None }
    pub fn end_hold(_p: u32) {}
    pub fn hold_main(_h: &crate::cli::HoldWindow) -> i32 { 0 }
}

#[cfg(not(sup_no_native))]
mod imp {
    use super::*;
    use super::super::{from_wide, own_exe, root_tag, wide, Handle};
    use crate::log;
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::os::raw::{c_char, c_int};
    use std::sync::atomic::{AtomicIsize, AtomicPtr, AtomicU32};
    use windows_sys::Win32::Foundation::*;
    use windows_sys::Win32::Graphics::Dwm::{DwmFlush, DwmGetWindowAttribute, DwmSetWindowAttribute, DWMWA_CLOAKED};
    use windows_sys::Win32::Graphics::Gdi::*;
    use windows_sys::Win32::Graphics::GdiPlus::*;
    use windows_sys::Win32::System::LibraryLoader::{FindResourceW, GetModuleHandleW, LoadResource, LockResource, SizeofResource};
    use windows_sys::Win32::System::Threading::*;
    use windows_sys::Win32::UI::HiDpi::{AdjustWindowRectExForDpi, GetDpiForWindow};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::*;
    use windows_sys::Win32::UI::WindowsAndMessaging::*;

    // ---- launcher_ui.h ----
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct LuiColor { r: f32, g: f32, b: f32, a: f32 }
    #[repr(C)]
    struct LuiTextStyle { font: c_int, size: f32, tracking: f32, tabular: c_int }
    #[repr(C)]
    struct LuiPathOp { verb: c_int, x: f32, y: f32, x1: f32, y1: f32, x2: f32, y2: f32 }
    #[repr(C)]
    struct LuiStop { offset: f32, color: LuiColor }
    #[repr(C)]
    struct LuiPaint { kind: c_int, color: LuiColor, x1: f32, y1: f32, x2: f32, y2: f32, r: f32, stops: *const LuiStop, stop_count: c_int }
    #[repr(C)]
    struct LuiPainter {
        ctx: *mut c_void,
        fill_rect: unsafe extern "C" fn(*mut c_void, f32, f32, f32, f32, f32, LuiColor),
        stroke_rect: unsafe extern "C" fn(*mut c_void, f32, f32, f32, f32, f32, f32, LuiColor),
        fill_path: unsafe extern "C" fn(*mut c_void, *const LuiPathOp, c_int, *const LuiPaint),
        stroke_path: unsafe extern "C" fn(*mut c_void, *const LuiPathOp, c_int, f32, LuiColor),
        metrics: unsafe extern "C" fn(*mut c_void, *const LuiTextStyle, *mut f32, *mut f32),
        measure: unsafe extern "C" fn(*mut c_void, *const LuiTextStyle, *const c_char, c_int) -> f32,
        draw_text: unsafe extern "C" fn(*mut c_void, *const LuiTextStyle, f32, f32, LuiColor, *const c_char, c_int),
        push_clip: unsafe extern "C" fn(*mut c_void, f32, f32, f32, f32),
        pop_clip: unsafe extern "C" fn(*mut c_void),
    }
    const LUI_FONT_TEXT_600: c_int = 3;
    const LUI_FONT_MONO: c_int = 5;
    const LUI_KEY_ENTER: c_int = 0;
    const LUI_KEY_SPACE: c_int = 1;
    const LUI_KEY_ESCAPE: c_int = 2;
    const LUI_KEY_TAB: c_int = 3;
    const LUI_KEY_COPY: c_int = 4;
    extern "C" {
        fn lui_paint(ui: *mut Lui, painter: *const LuiPainter, now: f64) -> c_int;
        fn lui_dirty(ui: *const Lui) -> c_int;
        fn lui_set_dark(ui: *mut Lui, dark: c_int);
        fn lui_background(ui: *const Lui) -> LuiColor;
        fn lui_pointer_move(ui: *mut Lui, x: f32, y: f32, now: f64);
        fn lui_pointer_leave(ui: *mut Lui, now: f64);
        fn lui_pointer_down(ui: *mut Lui, x: f32, y: f32, now: f64);
        fn lui_pointer_up(ui: *mut Lui, x: f32, y: f32, now: f64);
        fn lui_scroll(ui: *mut Lui, x: f32, y: f32, dy: f32, now: f64);
        fn lui_key(ui: *mut Lui, key: c_int, shift: c_int, now: f64);
    }

    const WM_UI_INIT: u32 = WM_APP + 1;
    const WM_UI_VISIBLE: u32 = WM_APP + 2;
    const WM_UI_COPY: u32 = WM_APP + 3;
    const WM_UI_ACTIVATE: u32 = WM_APP + 6; // the C++ launcher's number: either launcher can ask the other
    const FRAME_TIMER: usize = 1;

    static HWND_: AtomicIsize = AtomicIsize::new(0);
    static LUI: AtomicPtr<Lui> = AtomicPtr::new(std::ptr::null_mut());
    static mut UI_LOCK: windows_sys::Win32::System::Threading::SRWLOCK = windows_sys::Win32::System::Threading::SRWLOCK { Ptr: std::ptr::null_mut() };
    static COPY_TEXT: Mutex<String> = Mutex::new(String::new());

    fn hwnd() -> HWND {
        HWND_.load(Ordering::SeqCst) as HWND
    }
    fn now() -> f64 {
        crate::util::monotonic()
    }
    pub fn lock() {
        unsafe { AcquireSRWLockExclusive(std::ptr::addr_of_mut!(UI_LOCK)) }
    }
    pub fn unlock() {
        unsafe { ReleaseSRWLockExclusive(std::ptr::addr_of_mut!(UI_LOCK)) }
    }

    pub fn init(ui: *mut Lui) -> bool {
        LUI.store(ui, Ordering::SeqCst);
        let w = hwnd();
        if w.is_null() {
            return false;
        }
        unsafe { PostMessageW(w, WM_UI_INIT, 0, 0) };
        true
    }
    /// On a quiet relaunch the window never activates: it shows minimized, without taking focus.
    pub fn show(focus: bool) {
        let mode = if super::super::launch_quiet().is_some() { 2 } else { focus as isize };
        unsafe { PostMessageW(hwnd(), WM_UI_VISIBLE, 1, mode) };
    }
    pub fn hide() {
        unsafe { PostMessageW(hwnd(), WM_UI_VISIBLE, 0, 0) };
    }
    pub fn invalidate() {
        unsafe { InvalidateRect(hwnd(), std::ptr::null(), 0) };
    }
    /// Windows' caption moves the window; launcher_ui.c never asks for a drag here.
    pub fn drag() {}
    /// A quiet relaunch began ("behind" | "minimized" | "hidden") or ended (""): while quiet, show() never
    /// activates (minimized, no focus) and the update hold isn't shown.
    pub fn set_quiet(mode: &str) {
        log!("ui: quiet relaunch {}", if mode.is_empty() { "over" } else { mode });
    }
    pub fn copy_text(t: &str) {
        *COPY_TEXT.lock().unwrap() = t.to_string();
        unsafe { PostMessageW(hwnd(), WM_UI_COPY, 0, 0) };
    }

    // ---- GDI+ ----

    fn gdiplus_start() -> bool {
        static STARTED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
        *STARTED.get_or_init(|| {
            let input = GdiplusStartupInput { GdiplusVersion: 1, DebugEventCallback: 0, SuppressBackgroundThread: 0, SuppressExternalCodecs: 0 };
            let mut token = 0usize;
            unsafe { GdiplusStartup(&mut token, &input, std::ptr::null_mut()) == 0 }
        })
    }

    fn argb(c: LuiColor) -> u32 {
        let b = |v: f32| (v.clamp(0.0, 1.0) * 255.0 + 0.5) as u32;
        (b(c.a) << 24) | (b(c.r) << 16) | (b(c.g) << 8) | b(c.b)
    }

    /// The faces in launcher/common/fonts (FONT_* RCDATA in stella-launcher.rc), loaded into a private
    /// collection; without them, Segoe UI at matching weights.
    struct Fonts {
        families: Vec<*mut GpFontFamily>,
        styles: Vec<i32>,
        mono: *mut GpFontFamily,
        fonts: HashMap<(c_int, i32), *mut GpFont>,
        format: *mut GpStringFormat,
    }

    fn family(name: &str, collection: *mut GpFontCollection) -> *mut GpFontFamily {
        let mut f: *mut GpFontFamily = std::ptr::null_mut();
        let n = wide(name);
        if unsafe { GdipCreateFontFamilyFromName(n.as_ptr(), collection, &mut f) } != 0 {
            return std::ptr::null_mut();
        }
        f
    }

    impl Fonts {
        fn load() -> Fonts {
            let mut collection: *mut GpFontCollection = std::ptr::null_mut();
            let mut ok = unsafe { GdipNewPrivateFontCollection(&mut collection) } == 0;
            let module = unsafe { GetModuleHandleW(std::ptr::null()) };
            for name in ["FONT_DISPLAY_600", "FONT_TEXT_400", "FONT_TEXT_500", "FONT_TEXT_600", "FONT_TEXT_650"] {
                if !ok {
                    break;
                }
                let n = wide(name);
                unsafe {
                    let res = FindResourceW(module, n.as_ptr(), 10 as *const u16); // RT_RCDATA
                    let data = if res.is_null() { std::ptr::null_mut() } else { LoadResource(module, res) };
                    let bytes = if data.is_null() { std::ptr::null_mut() } else { LockResource(data) };
                    ok = !bytes.is_null() && GdipPrivateAddMemoryFont(collection, bytes, SizeofResource(module, res) as i32) == 0;
                }
            }
            let names = ["Stella Display", "Stella Text 400", "Stella Text 500", "Stella Text 600", "Stella Text 650"];
            let mut families: Vec<*mut GpFontFamily> = if ok { names.iter().map(|n| family(n, collection)).collect() } else { vec![] };
            let mut styles = vec![0; 5];
            if families.len() != 5 || families.iter().any(|f| f.is_null()) {
                log!("ui: the embedded fonts did not load; using Segoe UI");
                let regular = family("Segoe UI", std::ptr::null_mut());
                let semibold = family("Segoe UI Semibold", std::ptr::null_mut());
                let semibold = if semibold.is_null() { regular } else { semibold };
                families = vec![semibold, regular, regular, semibold, semibold];
                styles = vec![0, 0, 0, 0, if semibold == regular { 1 } else { 0 }];
            }
            let mut mono = family("Consolas", std::ptr::null_mut());
            if mono.is_null() {
                mono = families[1];
            }
            let mut generic: *mut GpStringFormat = std::ptr::null_mut();
            let mut format: *mut GpStringFormat = std::ptr::null_mut();
            unsafe {
                GdipStringFormatGetGenericTypographic(&mut generic);
                GdipCloneStringFormat(generic, &mut format);
                GdipSetStringFormatFlags(format, StringFormatFlagsMeasureTrailingSpaces | StringFormatFlagsNoWrap | StringFormatFlagsNoClip);
            }
            Fonts { families, styles, mono, fonts: HashMap::new(), format }
        }
        fn family_of(&self, font: c_int) -> (*mut GpFontFamily, i32) {
            if font == LUI_FONT_MONO || !(0..5).contains(&font) {
                (self.mono, 0)
            } else {
                (self.families[font as usize], self.styles[font as usize])
            }
        }
        fn font(&mut self, font: c_int, size: f32) -> *mut GpFont {
            let key = (font, (size * 100.0) as i32);
            if let Some(f) = self.fonts.get(&key) {
                return *f;
            }
            let (fam, style) = self.family_of(font);
            let mut f: *mut GpFont = std::ptr::null_mut();
            unsafe { GdipCreateFont(fam, size.max(1.0), style, UnitWorld, &mut f) };
            self.fonts.insert(key, f);
            f
        }
        fn ratios(&self, font: c_int) -> (f32, f32) {
            let (fam, style) = self.family_of(font);
            let (mut a, mut d, mut em) = (0u16, 0u16, 0u16);
            unsafe {
                GdipGetCellAscent(fam, style, &mut a);
                GdipGetCellDescent(fam, style, &mut d);
                GdipGetEmHeight(fam, style, &mut em);
            }
            if em == 0 { (0.9, 0.25) } else { (a as f32 / em as f32, d as f32 / em as f32) }
        }
    }

    thread_local! {
        static FONTS: RefCell<Option<Fonts>> = const { RefCell::new(None) };
    }
    fn with_fonts<R>(f: impl FnOnce(&mut Fonts) -> R) -> R {
        FONTS.with(|c| {
            let mut c = c.borrow_mut();
            if c.is_none() {
                *c = Some(Fonts::load());
            }
            f(c.as_mut().unwrap())
        })
    }

    struct Canvas {
        g: *mut GpGraphics,
        clips: Vec<u32>,
    }
    unsafe fn cv<'a>(ctx: *mut c_void) -> &'a mut Canvas {
        &mut *(ctx as *mut Canvas)
    }

    unsafe fn round_rect(x: f32, y: f32, w: f32, h: f32, radius: f32) -> *mut GpPath {
        let mut p: *mut GpPath = std::ptr::null_mut();
        GdipCreatePath(FillModeWinding, &mut p);
        let r = radius.min(w / 2.0).min(h / 2.0).max(0.0);
        if r <= 0.01 {
            GdipAddPathRectangle(p, x, y, w, h);
            return p;
        }
        let d = r * 2.0;
        GdipAddPathArc(p, x, y, d, d, 180.0, 90.0);
        GdipAddPathArc(p, x + w - d, y, d, d, 270.0, 90.0);
        GdipAddPathArc(p, x + w - d, y + h - d, d, d, 0.0, 90.0);
        GdipAddPathArc(p, x, y + h - d, d, d, 90.0, 90.0);
        GdipClosePathFigure(p);
        p
    }

    unsafe fn path_of(ops: *const LuiPathOp, count: c_int) -> *mut GpPath {
        let mut p: *mut GpPath = std::ptr::null_mut();
        GdipCreatePath(FillModeWinding, &mut p);
        let ops = std::slice::from_raw_parts(ops, count.max(0) as usize);
        let (mut cx, mut cy, mut open) = (0f32, 0f32, false);
        for o in ops {
            match o.verb {
                0 => {
                    GdipStartPathFigure(p);
                    cx = o.x;
                    cy = o.y;
                    open = true;
                }
                1 if open => {
                    GdipAddPathLine(p, cx, cy, o.x, o.y);
                    cx = o.x;
                    cy = o.y;
                }
                2 if open => {
                    GdipAddPathBezier(p, cx, cy, o.x1, o.y1, o.x2, o.y2, o.x, o.y);
                    cx = o.x;
                    cy = o.y;
                }
                3 => {
                    if open {
                        GdipClosePathFigure(p);
                    }
                    open = false;
                }
                _ => {}
            }
        }
        p
    }

    unsafe fn solid(c: LuiColor) -> *mut GpBrush {
        let mut b: *mut GpSolidFill = std::ptr::null_mut();
        GdipCreateSolidFill(argb(c), &mut b);
        b as *mut GpBrush
    }

    unsafe extern "C" fn p_fill_rect(ctx: *mut c_void, x: f32, y: f32, w: f32, h: f32, radius: f32, c: LuiColor) {
        if c.a <= 0.0 || w <= 0.0 || h <= 0.0 {
            return;
        }
        let g = cv(ctx).g;
        let b = solid(c);
        if radius <= 0.0 {
            GdipFillRectangle(g, b, x, y, w, h);
        } else {
            let p = round_rect(x, y, w, h, radius);
            GdipFillPath(g, b, p);
            GdipDeletePath(p);
        }
        GdipDeleteBrush(b);
    }

    unsafe fn pen(width: f32, c: LuiColor) -> *mut GpPen {
        let mut pen: *mut GpPen = std::ptr::null_mut();
        GdipCreatePen1(argb(c), width, UnitWorld, &mut pen);
        GdipSetPenLineCap197819(pen, LineCapRound, LineCapRound, DashCapRound);
        GdipSetPenLineJoin(pen, LineJoinRound);
        pen
    }

    unsafe extern "C" fn p_stroke_rect(ctx: *mut c_void, x: f32, y: f32, w: f32, h: f32, radius: f32, width: f32, c: LuiColor) {
        if c.a <= 0.0 {
            return;
        }
        let g = cv(ctx).g;
        let pn = pen(width, c);
        GdipSetPenLineJoin(pn, LineJoinMiter);
        let p = round_rect(x, y, w, h, radius);
        GdipDrawPath(g, pn, p);
        GdipDeletePath(p);
        GdipDeletePen(pn);
    }

    /// Gradient stops padded to start at 0 and end at 1, as GDI+'s preset blends need.
    fn stops_of(paint: &LuiPaint) -> (Vec<u32>, Vec<f32>) {
        let s = if paint.stops.is_null() || paint.stop_count <= 0 { &[][..] } else { unsafe { std::slice::from_raw_parts(paint.stops, paint.stop_count as usize) } };
        let mut colors = vec![];
        let mut pos = vec![];
        for st in s {
            colors.push(argb(st.color));
            pos.push(st.offset.clamp(0.0, 1.0));
        }
        if colors.is_empty() {
            return (vec![argb(paint.color); 2], vec![0.0, 1.0]);
        }
        if pos[0] > 0.0 {
            colors.insert(0, colors[0]);
            pos.insert(0, 0.0);
        }
        if *pos.last().unwrap() < 1.0 {
            colors.push(*colors.last().unwrap());
            pos.push(1.0);
        }
        (colors, pos)
    }

    unsafe extern "C" fn p_fill_path(ctx: *mut c_void, ops: *const LuiPathOp, count: c_int, paint: *const LuiPaint) {
        let g = cv(ctx).g;
        let paint = &*paint;
        let p = path_of(ops, count);
        match paint.kind {
            1 => {
                // Linear, clamped at both ends (Direct2D's default): the gradient line is stretched far past
                // the shape and the stops squeezed into its middle.
                let (colors, pos) = stops_of(paint);
                let (dx, dy) = (paint.x2 - paint.x1, paint.y2 - paint.y1);
                let len = (dx * dx + dy * dy).sqrt().max(0.001);
                let e = (4000.0 / len).max(4.0);
                let a = PointF { X: paint.x1 - dx * e, Y: paint.y1 - dy * e };
                let b = PointF { X: paint.x2 + dx * e, Y: paint.y2 + dy * e };
                let mut c2 = vec![colors[0]];
                let mut p2 = vec![0.0f32];
                for (c, o) in colors.iter().zip(pos.iter()) {
                    c2.push(*c);
                    p2.push((e + o) / (1.0 + 2.0 * e));
                }
                c2.push(*colors.last().unwrap());
                p2.push(1.0);
                let mut brush: *mut GpLineGradient = std::ptr::null_mut();
                GdipCreateLineBrush(&a, &b, c2[0], *c2.last().unwrap(), WrapModeTile, &mut brush);
                GdipSetLinePresetBlend(brush, c2.as_ptr(), p2.as_ptr(), c2.len() as i32);
                GdipFillPath(g, brush as *mut GpBrush, p);
                GdipDeleteBrush(brush as *mut GpBrush);
            }
            2 => {
                // Radial: outside the circle the last stop's color, inside a path gradient (whose blend
                // positions run from the edge, 0, to the centre, 1).
                let (colors, pos) = stops_of(paint);
                let outer = solid(LuiColor { r: 0.0, g: 0.0, b: 0.0, a: 0.0 });
                GdipDeleteBrush(outer);
                let last = solid(LuiColor {
                    a: ((colors.last().unwrap() >> 24) & 255) as f32 / 255.0,
                    r: ((colors.last().unwrap() >> 16) & 255) as f32 / 255.0,
                    g: ((colors.last().unwrap() >> 8) & 255) as f32 / 255.0,
                    b: (colors.last().unwrap() & 255) as f32 / 255.0,
                });
                GdipFillPath(g, last, p);
                GdipDeleteBrush(last);
                let mut circle: *mut GpPath = std::ptr::null_mut();
                GdipCreatePath(FillModeWinding, &mut circle);
                let r = paint.r.max(0.5);
                GdipAddPathEllipse(circle, paint.x1 - r, paint.y1 - r, r * 2.0, r * 2.0);
                let mut brush: *mut GpPathGradient = std::ptr::null_mut();
                if GdipCreatePathGradientFromPath(circle, &mut brush) == 0 {
                    let centre = PointF { X: paint.x1, Y: paint.y1 };
                    GdipSetPathGradientCenterPoint(brush, &centre);
                    let rc: Vec<u32> = colors.iter().rev().copied().collect();
                    let rp: Vec<f32> = pos.iter().rev().map(|o| 1.0 - o).collect();
                    GdipSetPathGradientPresetBlend(brush, rc.as_ptr(), rp.as_ptr(), rc.len() as i32);
                    GdipFillPath(g, brush as *mut GpBrush, p);
                    GdipDeleteBrush(brush as *mut GpBrush);
                }
                GdipDeletePath(circle);
            }
            _ => {
                let b = solid(paint.color);
                GdipFillPath(g, b, p);
                GdipDeleteBrush(b);
            }
        }
        GdipDeletePath(p);
    }

    unsafe extern "C" fn p_stroke_path(ctx: *mut c_void, ops: *const LuiPathOp, count: c_int, width: f32, c: LuiColor) {
        if c.a <= 0.0 {
            return;
        }
        let g = cv(ctx).g;
        let p = path_of(ops, count);
        let pn = pen(width, c);
        GdipDrawPath(g, pn, p);
        GdipDeletePen(pn);
        GdipDeletePath(p);
    }

    unsafe extern "C" fn p_metrics(_ctx: *mut c_void, s: *const LuiTextStyle, ascent: *mut f32, descent: *mut f32) {
        let s = &*s;
        let (a, d) = with_fonts(|f| f.ratios(s.font));
        *ascent = a * s.size;
        *descent = d * s.size;
    }

    fn text_of(text: *const c_char, len: c_int) -> Vec<u16> {
        if text.is_null() || len <= 0 {
            return vec![];
        }
        let bytes = unsafe { std::slice::from_raw_parts(text as *const u8, len as usize) };
        String::from_utf8_lossy(bytes).encode_utf16().collect()
    }

    unsafe fn measure_units(g: *mut GpGraphics, font: *mut GpFont, format: *mut GpStringFormat, units: &[u16]) -> f32 {
        if units.is_empty() {
            return 0.0;
        }
        let layout = RectF { X: 0.0, Y: 0.0, Width: 100000.0, Height: 10000.0 };
        let mut bounds = RectF { X: 0.0, Y: 0.0, Width: 0.0, Height: 0.0 };
        GdipMeasureString(g, units.as_ptr(), units.len() as i32, font, &layout, format, &mut bounds, std::ptr::null_mut(), std::ptr::null_mut());
        bounds.Width
    }

    /// Splits text into characters (surrogate pairs kept together) for letter spacing, which GDI+ lacks.
    fn chars(units: &[u16]) -> Vec<&[u16]> {
        let mut out = vec![];
        let mut i = 0;
        while i < units.len() {
            let n = if (0xD800..0xDC00).contains(&units[i]) && i + 1 < units.len() { 2 } else { 1 };
            out.push(&units[i..i + n]);
            i += n;
        }
        out
    }

    unsafe extern "C" fn p_measure(ctx: *mut c_void, s: *const LuiTextStyle, text: *const c_char, len: c_int) -> f32 {
        let s = &*s;
        let g = cv(ctx).g;
        let units = text_of(text, len);
        with_fonts(|f| {
            let font = f.font(s.font, s.size);
            if s.tracking == 0.0 {
                measure_units(g, font, f.format, &units)
            } else {
                chars(&units).iter().map(|c| measure_units(g, font, f.format, c) + s.tracking).sum()
            }
        })
    }

    unsafe extern "C" fn p_draw_text(ctx: *mut c_void, s: *const LuiTextStyle, x: f32, y: f32, c: LuiColor, text: *const c_char, len: c_int) {
        let s = &*s;
        let g = cv(ctx).g;
        let units = text_of(text, len);
        if units.is_empty() || c.a <= 0.0 {
            return;
        }
        with_fonts(|f| {
            let font = f.font(s.font, s.size);
            let (ascent, _) = f.ratios(s.font);
            let top = y - ascent * s.size;
            let brush = solid(c);
            if s.tracking == 0.0 {
                let r = RectF { X: x, Y: top, Width: 100000.0, Height: s.size * 4.0 };
                GdipDrawString(g, units.as_ptr(), units.len() as i32, font, &r, f.format, brush);
            } else {
                let mut at = x;
                for ch in chars(&units) {
                    let r = RectF { X: at, Y: top, Width: 100000.0, Height: s.size * 4.0 };
                    GdipDrawString(g, ch.as_ptr(), ch.len() as i32, font, &r, f.format, brush);
                    at += measure_units(g, font, f.format, ch) + s.tracking;
                }
            }
            GdipDeleteBrush(brush);
        });
    }

    unsafe extern "C" fn p_push_clip(ctx: *mut c_void, x: f32, y: f32, w: f32, h: f32) {
        let c = cv(ctx);
        let mut state = 0u32;
        GdipSaveGraphics(c.g, &mut state);
        c.clips.push(state);
        GdipSetClipRect(c.g, x, y, w, h, CombineModeIntersect);
    }

    unsafe extern "C" fn p_pop_clip(ctx: *mut c_void) {
        let c = cv(ctx);
        if let Some(state) = c.clips.pop() {
            GdipRestoreGraphics(c.g, state);
        }
    }

    /// Paints the launcher UI at dpi into dc (w x h pixels). Returns whether it is animating.
    unsafe fn paint_ui(dc: HDC, w: i32, h: i32, dpi: u32) -> bool {
        let lui = LUI.load(Ordering::SeqCst);
        let mut g: *mut GpGraphics = std::ptr::null_mut();
        if GdipCreateFromHDC(dc, &mut g) != 0 {
            return false;
        }
        GdipSetSmoothingMode(g, SmoothingModeAntiAlias);
        GdipSetPixelOffsetMode(g, PixelOffsetModeHalf);
        GdipSetTextRenderingHint(g, TextRenderingHintAntiAlias);
        lock();
        let bg = if lui.is_null() { LuiColor { r: 0.99, g: 0.99, b: 0.98, a: 1.0 } } else { lui_background(lui) };
        GdipGraphicsClear(g, argb(LuiColor { a: 1.0, ..bg }));
        let _ = (w, h);
        let scale = dpi as f32 / 96.0;
        GdipScaleWorldTransform(g, scale, scale, MatrixOrderPrepend);
        let mut canvas = Canvas { g, clips: vec![] };
        let painter = LuiPainter {
            ctx: &mut canvas as *mut Canvas as *mut c_void,
            fill_rect: p_fill_rect,
            stroke_rect: p_stroke_rect,
            fill_path: p_fill_path,
            stroke_path: p_stroke_path,
            metrics: p_metrics,
            measure: p_measure,
            draw_text: p_draw_text,
            push_clip: p_push_clip,
            pop_clip: p_pop_clip,
        };
        let moving = if lui.is_null() { 0 } else { lui_paint(lui, &painter, now()) };
        unlock();
        GdipDeleteGraphics(g);
        moving != 0
    }

    fn dark_theme() -> bool {
        use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
        let key = wide(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
        let name = wide("AppsUseLightTheme");
        let mut light = 1u32;
        let mut size = 4u32;
        unsafe { RegGetValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr(), RRF_RT_REG_DWORD, std::ptr::null_mut(), &mut light as *mut u32 as *mut c_void, &mut size) };
        light == 0
    }

    fn apply_theme(w: HWND) {
        let dark = dark_theme();
        let color: u32 = if dark { 0x000d0f0f } else { 0x00fbfdfd }; // COLORREF 0x00bbggrr
        let immersive: i32 = dark as i32;
        unsafe {
            DwmSetWindowAttribute(w, 20, &immersive as *const i32 as *const c_void, 4);
            DwmSetWindowAttribute(w, 35, &color as *const u32 as *const c_void, 4);
            DwmSetWindowAttribute(w, 34, &color as *const u32 as *const c_void, 4);
        }
        let lui = LUI.load(Ordering::SeqCst);
        if !lui.is_null() {
            lock();
            unsafe { lui_set_dark(lui, dark as c_int) };
            unlock();
        }
        unsafe { InvalidateRect(w, std::ptr::null(), 0) };
    }

    fn points(w: HWND, px: i32) -> f32 {
        px as f32 * 96.0 / unsafe { GetDpiForWindow(w) }.max(1) as f32
    }
    fn lparam_xy(l: LPARAM) -> (i32, i32) {
        ((l & 0xffff) as u16 as i16 as i32, ((l >> 16) & 0xffff) as u16 as i16 as i32)
    }

    fn input(w: HWND, f: impl FnOnce(*mut Lui)) {
        let lui = LUI.load(Ordering::SeqCst);
        if lui.is_null() {
            return;
        }
        lock();
        f(lui);
        let dirty = unsafe { lui_dirty(lui) } != 0;
        unlock();
        if dirty {
            unsafe { InvalidateRect(w, std::ptr::null(), 0) };
        }
    }

    fn set_clipboard(w: HWND, text: &str) {
        use windows_sys::Win32::System::DataExchange::{CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData};
        use windows_sys::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
        let units: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
        if text.is_empty() || unsafe { OpenClipboard(w) } == 0 {
            return;
        }
        unsafe {
            EmptyClipboard();
            let mem = GlobalAlloc(GMEM_MOVEABLE, units.len() * 2);
            if !mem.is_null() {
                let p = GlobalLock(mem) as *mut u16;
                std::ptr::copy_nonoverlapping(units.as_ptr(), p, units.len());
                GlobalUnlock(mem);
                if SetClipboardData(13, mem as HANDLE).is_null() {
                    GlobalFree(mem);
                }
            }
            CloseClipboard();
        }
        log!("ui: copied the last error");
    }

    static ANIMATING: AtomicBool = AtomicBool::new(false);

    unsafe extern "system" fn window_proc(w: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
        static TRACKING: AtomicBool = AtomicBool::new(false);
        match msg {
            WM_PAINT => {
                let mut ps: PAINTSTRUCT = std::mem::zeroed();
                let dc = BeginPaint(w, &mut ps);
                let mut rc: RECT = std::mem::zeroed();
                GetClientRect(w, &mut rc);
                let (cw, ch) = (rc.right - rc.left, rc.bottom - rc.top);
                if cw > 0 && ch > 0 {
                    let mem = CreateCompatibleDC(dc);
                    let bmp = CreateCompatibleBitmap(dc, cw, ch);
                    let old = SelectObject(mem, bmp);
                    let moving = paint_ui(mem, cw, ch, GetDpiForWindow(w));
                    BitBlt(dc, 0, 0, cw, ch, mem, 0, 0, SRCCOPY);
                    SelectObject(mem, old);
                    DeleteObject(bmp);
                    DeleteDC(mem);
                    if moving && !ANIMATING.swap(true, Ordering::SeqCst) {
                        SetTimer(w, FRAME_TIMER, 15, None);
                    } else if !moving && ANIMATING.swap(false, Ordering::SeqCst) {
                        KillTimer(w, FRAME_TIMER);
                    }
                }
                EndPaint(w, &ps);
                0
            }
            WM_ERASEBKGND => 1,
            WM_TIMER => {
                if wp == FRAME_TIMER {
                    if IsWindowVisible(w) != 0 {
                        InvalidateRect(w, std::ptr::null(), 0);
                    } else if ANIMATING.swap(false, Ordering::SeqCst) {
                        KillTimer(w, FRAME_TIMER);
                    }
                }
                0
            }
            WM_DPICHANGED => {
                let r = &*(lp as *const RECT);
                SetWindowPos(w, std::ptr::null_mut(), r.left, r.top, r.right - r.left, r.bottom - r.top, SWP_NOZORDER | SWP_NOACTIVATE);
                InvalidateRect(w, std::ptr::null(), 0);
                0
            }
            WM_SETTINGCHANGE => {
                if lp != 0 && from_wide(lp as *const u16) == "ImmersiveColorSet" {
                    apply_theme(w);
                }
                DefWindowProcW(w, msg, wp, lp)
            }
            WM_CLOSE => {
                CLOSE.store(true, Ordering::SeqCst);
                ShowWindow(w, SW_HIDE);
                0
            }
            WM_QUERYENDSESSION => 1,
            WM_ENDSESSION => {
                if wp != 0 {
                    super::super::request_quit();
                    crate::util::sleep_ms(3000);
                }
                0
            }
            WM_MOUSEMOVE => {
                if !TRACKING.load(Ordering::Relaxed) {
                    let mut t = TRACKMOUSEEVENT { cbSize: std::mem::size_of::<TRACKMOUSEEVENT>() as u32, dwFlags: TME_LEAVE, hwndTrack: w, dwHoverTime: 0 };
                    TRACKING.store(TrackMouseEvent(&mut t) != 0, Ordering::Relaxed);
                }
                let (x, y) = lparam_xy(lp);
                input(w, |l| lui_pointer_move(l, points(w, x), points(w, y), now()));
                0
            }
            0x02A3 /* WM_MOUSELEAVE */ => {
                TRACKING.store(false, Ordering::Relaxed);
                input(w, |l| lui_pointer_leave(l, now()));
                0
            }
            WM_LBUTTONDOWN => {
                SetFocus(w);
                SetCapture(w);
                let (x, y) = lparam_xy(lp);
                input(w, |l| lui_pointer_down(l, points(w, x), points(w, y), now()));
                0
            }
            WM_LBUTTONUP => {
                ReleaseCapture();
                let (x, y) = lparam_xy(lp);
                input(w, |l| lui_pointer_up(l, points(w, x), points(w, y), now()));
                0
            }
            WM_MOUSEWHEEL => {
                let (sx, sy) = lparam_xy(lp);
                let mut p = POINT { x: sx, y: sy };
                ScreenToClient(w, &mut p);
                let mut lines = 3u32;
                SystemParametersInfoW(SPI_GETWHEELSCROLLLINES, 0, &mut lines as *mut u32 as *mut c_void, 0);
                let delta = ((wp >> 16) & 0xffff) as u16 as i16 as f32;
                let dy = -delta / 120.0 * (if lines == u32::MAX { 10 } else { lines }) as f32 * 16.0;
                input(w, |l| lui_scroll(l, points(w, p.x), points(w, p.y), dy, now()));
                0
            }
            WM_KEYDOWN => {
                let shift = (GetKeyState(VK_SHIFT as i32) as u16 & 0x8000 != 0) as c_int;
                let ctrl = GetKeyState(VK_CONTROL as i32) as u16 & 0x8000 != 0;
                let key = match wp as u16 {
                    VK_RETURN => LUI_KEY_ENTER,
                    VK_SPACE => LUI_KEY_SPACE,
                    VK_ESCAPE => LUI_KEY_ESCAPE,
                    VK_TAB => LUI_KEY_TAB,
                    0x43 if ctrl => LUI_KEY_COPY,
                    _ => return DefWindowProcW(w, msg, wp, lp),
                };
                input(w, |l| lui_key(l, key, shift, now()));
                0
            }
            WM_UI_INIT => {
                apply_theme(w);
                0
            }
            WM_UI_VISIBLE => {
                if wp != 0 && lp == 2 {
                    if IsWindowVisible(w) == 0 {
                        ShowWindow(w, SW_SHOWMINNOACTIVE);
                    }
                } else if wp != 0 {
                    ShowWindow(w, if IsIconic(w) != 0 { SW_RESTORE } else if lp != 0 { SW_SHOW } else { SW_SHOWNOACTIVATE });
                    if lp != 0 {
                        SetForegroundWindow(w);
                        SetFocus(w);
                    }
                    InvalidateRect(w, std::ptr::null(), 0);
                } else {
                    ShowWindow(w, SW_HIDE);
                }
                0
            }
            WM_UI_COPY => {
                let t = std::mem::take(&mut *COPY_TEXT.lock().unwrap());
                set_clipboard(w, &t);
                0
            }
            WM_COPYDATA => {
                let d = &*(lp as *const windows_sys::Win32::System::DataExchange::COPYDATASTRUCT);
                if d.dwData != 0x5354_4c4b || d.lpData.is_null() || d.cbData as usize > 8192 * 2 {
                    return 0;
                }
                let units = std::slice::from_raw_parts(d.lpData as *const u16, d.cbData as usize / 2);
                let url = String::from_utf16_lossy(units);
                if !crate::cli::is_stella_link(&url) {
                    return 0;
                }
                let mut q = OPENED_LINKS.lock().unwrap();
                // Sent again when the answer came too late: once is enough. The same link from another launch is another.
                let link = (wp, url);
                if q.len() < 16 && (wp == 0 || !q.contains(&link)) {
                    q.push(link);
                }
                1
            }
            WM_UI_ACTIVATE => {
                // The second launcher allowed any process the foreground; pass that on to Stella's processes
                // so the one asked to come forward may.
                let links = std::mem::take(&mut *OPENED_LINKS.lock().unwrap()).into_iter().map(|(_, l)| l).collect();
                let taken = crate::reopen::ask(wp == 1, None, links);
                if crate::quiet::get().is_none() {
                    for pid in super::super::current_job_pids() {
                        AllowSetForegroundWindow(pid);
                    }
                }
                (if taken { super::super::REOPEN_TAKEN } else { super::super::REOPEN_REFUSED }) as LRESULT
            }
            _ => DefWindowProcW(w, msg, wp, lp),
        }
    }

    fn create_window() -> HWND {
        if !gdiplus_start() {
            log!("ui: GDI+ is unavailable; running without windows");
            return std::ptr::null_mut();
        }
        unsafe {
            let app_id = wide(super::APP_ID);
            windows_sys::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID(app_id.as_ptr());
            let module = GetModuleHandleW(std::ptr::null());
            let class = wide(super::super::WINDOW_CLASS);
            let mut wc: WNDCLASSEXW = std::mem::zeroed();
            wc.cbSize = std::mem::size_of::<WNDCLASSEXW>() as u32;
            wc.lpfnWndProc = Some(window_proc);
            wc.hInstance = module;
            wc.hIcon = LoadIconW(module, 1 as *const u16);
            wc.hIconSm = LoadImageW(module, 1 as *const u16, IMAGE_ICON, GetSystemMetrics(SM_CXSMICON), GetSystemMetrics(SM_CYSMICON), 0) as HICON;
            wc.hCursor = LoadCursorW(std::ptr::null_mut(), IDC_ARROW);
            wc.lpszClassName = class.as_ptr();
            RegisterClassExW(&wc);
            let mut cursor = POINT { x: 0, y: 0 };
            GetCursorPos(&mut cursor);
            let mut mi: MONITORINFO = std::mem::zeroed();
            mi.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
            GetMonitorInfoW(MonitorFromPoint(cursor, MONITOR_DEFAULTTOPRIMARY), &mut mi);
            let work = mi.rcWork;
            let style = WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX;
            let title = wide("Stella");
            let w = CreateWindowExW(0, class.as_ptr(), title.as_ptr(), style, work.left, work.top, crate::ffi::LUI_WIDTH, crate::ffi::LUI_HEIGHT, std::ptr::null_mut(), std::ptr::null_mut(), module, std::ptr::null());
            if w.is_null() {
                log!("ui: could not create the window (error {}); running without windows", GetLastError());
                return w;
            }
            let prop = wide(property());
            SetPropW(w, prop.as_ptr(), root_tag(&crate::paths::Paths::resolve().root) as HANDLE);
            let dpi = GetDpiForWindow(w).max(96);
            let mut rc = RECT { left: 0, top: 0, right: crate::ffi::LUI_WIDTH * dpi as i32 / 96, bottom: crate::ffi::LUI_HEIGHT * dpi as i32 / 96 };
            AdjustWindowRectExForDpi(&mut rc, style, 0, 0, dpi);
            let (ww, wh) = (rc.right - rc.left, rc.bottom - rc.top);
            SetWindowPos(w, std::ptr::null_mut(), (work.left + work.right - ww) / 2, (work.top + work.bottom - wh) / 2, ww, wh, SWP_NOZORDER | SWP_NOACTIVATE);
            apply_theme(w);
            w
        }
    }

    /// The window and its message loop run on this (the main) thread, the launcher on a worker; the
    /// worker ends the process when it is done.
    pub fn run_with(worker: impl FnOnce() + Send + 'static) {
        let w = create_window();
        if w.is_null() {
            worker();
            return;
        }
        HWND_.store(w as isize, Ordering::SeqCst);
        std::thread::spawn(worker);
        unsafe {
            let mut msg: MSG = std::mem::zeroed();
            while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
    }

    static UNINSTALLS: AtomicBool = AtomicBool::new(false);
    fn property() -> &'static str {
        if UNINSTALLS.load(Ordering::SeqCst) { super::super::UNINSTALL_PROPERTY } else { super::super::ROOT_PROPERTY }
    }
    /// run_with for an uninstall: until forget(), launchers see that it is under way (being_uninstalled).
    pub fn run_uninstall(worker: impl FnOnce() + Send + 'static) {
        UNINSTALLS.store(true, Ordering::SeqCst);
        run_with(worker);
    }
    /// No launcher finds this window from here on.
    pub fn forget() {
        let prop = wide(property());
        unsafe { RemovePropW(HWND_.load(Ordering::SeqCst) as HWND, prop.as_ptr()) };
    }

    // ---- The update hold ----

    struct Target {
        window: HWND,
        above: HWND,
        rect: RECT,
        dpi: u32,
        affinity: u32,
        square: bool,
        pid: u32,
    }

    /// Stella's main window: a visible, unowned top-level window of a process in the current spawn's job,
    /// the one whose size (in points) is closest to the frame the host reported.
    fn find_target(width: f64, height: f64) -> Option<Target> {
        let pids = super::super::current_job_pids();
        if pids.is_empty() {
            return None;
        }
        struct Search {
            pids: Vec<u32>,
            width: f64,
            height: f64,
            best: Option<Target>,
            distance: f64,
        }
        unsafe extern "system" fn each(w: HWND, param: LPARAM) -> BOOL {
            let s = &mut *(param as *mut Search);
            let mut pid = 0u32;
            GetWindowThreadProcessId(w, &mut pid);
            if !s.pids.contains(&pid) || IsWindowVisible(w) == 0 || IsIconic(w) != 0 || !GetWindow(w, GW_OWNER).is_null() || (GetWindowLongPtrW(w, GWL_EXSTYLE) as u32 & WS_EX_TOOLWINDOW) != 0 {
                return 1;
            }
            let mut cloaked = 0u32;
            if DwmGetWindowAttribute(w, DWMWA_CLOAKED as u32, &mut cloaked as *mut u32 as *mut c_void, 4) >= 0 && cloaked != 0 {
                return 1;
            }
            let mut rc: RECT = std::mem::zeroed();
            if GetClientRect(w, &mut rc) == 0 {
                return 1;
            }
            let (cw, ch) = (rc.right - rc.left, rc.bottom - rc.top);
            let dpi = GetDpiForWindow(w);
            if dpi == 0 || cw < 64 || ch < 64 || cw > 16384 || ch > 16384 {
                return 1;
            }
            let d = (cw as f64 * 96.0 / dpi as f64 - s.width).abs() + (ch as f64 * 96.0 / dpi as f64 - s.height).abs();
            if d >= s.distance {
                return 1;
            }
            let mut origin = POINT { x: 0, y: 0 };
            if ClientToScreen(w, &mut origin) == 0 {
                return 1;
            }
            let rect = RECT { left: origin.x, top: origin.y, right: origin.x + cw, bottom: origin.y + ch };
            let mut affinity = 0u32;
            GetWindowDisplayAffinity(w, &mut affinity);
            let mut mi: MONITORINFO = std::mem::zeroed();
            mi.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
            let eq = |a: &RECT, b: &RECT| a.left == b.left && a.top == b.top && a.right == b.right && a.bottom == b.bottom;
            let square = IsZoomed(w) != 0 || (GetMonitorInfoW(MonitorFromWindow(w, MONITOR_DEFAULTTONEAREST), &mut mi) != 0 && (eq(&rect, &mi.rcMonitor) || eq(&rect, &mi.rcWork)));
            s.distance = d;
            s.best = Some(Target { window: w, above: GetWindow(w, GW_HWNDPREV), rect, dpi, affinity, square, pid });
            1
        }
        let mut s = Search { pids, width, height, best: None, distance: f64::MAX };
        unsafe { EnumWindows(Some(each), &mut s as *mut Search as LPARAM) };
        s.best
    }

    /// {"op":"hold","image":…,"frame":{"width","height"},"label"?,"mark"?,"dark"?}: shows Stella's last
    /// frame over its window while it restarts, in a separate process (Stella.exe --hold-window).
    pub fn start_hold(msg: &serde_json::Value) -> Option<u32> {
        if super::super::launch_quiet().is_some() {
            log!("ui: update hold skipped (quiet relaunch)");
            return None;
        }
        let image = msg.get("image").and_then(|v| v.as_str()).filter(|s| !s.is_empty())?;
        let frame = msg.get("frame")?;
        let (fw, fh) = (frame.get("width")?.as_f64()?, frame.get("height")?.as_f64()?);
        if !(64.0..=16384.0).contains(&fw) || !(64.0..=16384.0).contains(&fh) {
            return None;
        }
        let label = msg.get("label").and_then(|v| v.as_str()).filter(|s| !s.is_empty() && s.len() <= 512).unwrap_or("Updating Stella");
        let mark = msg.get("mark").and_then(|v| v.as_str()).unwrap_or("");
        let dark = msg.get("dark").and_then(|v| v.as_bool()).unwrap_or(false);
        let Some(t) = find_target(fw, fh) else {
            log!("ui: update hold: Stella's window wasn't found");
            return None;
        };
        let mut front = 0u32;
        unsafe { GetWindowThreadProcessId(GetForegroundWindow(), &mut front) };
        let covering = front == t.pid;
        let r = t.rect;
        let mut cmd = std::process::Command::new(own_exe());
        cmd.args(["--hold-window", image, &r.left.to_string(), &r.top.to_string(), &(r.right - r.left).to_string(), &(r.bottom - r.top).to_string()]);
        cmd.env("STELLA_HOLD_LABEL", label)
            .env("STELLA_HOLD_MARK", mark)
            .env("STELLA_HOLD_DARK", if dark { "1" } else { "0" })
            .env("STELLA_HOLD_SQUARE", if t.square { "1" } else { "0" })
            .env("STELLA_HOLD_COVER", if covering { "1" } else { "0" })
            .env("STELLA_HOLD_WINDOW", (t.window as isize).to_string())
            .env("STELLA_HOLD_ABOVE", (t.above as isize).to_string())
            .env("STELLA_HOLD_DPI", t.dpi.to_string())
            .env("STELLA_HOLD_AFFINITY", t.affinity.to_string())
            .env("STELLA_HOLD_OUTGOING", t.pid.to_string())
            .env("STELLA_HOLD_PARENT", std::process::id().to_string());
        match cmd.spawn() {
            std::result::Result::Ok(c) => {
                log!("ui: update hold shown ({}, pid {})", if covering { "foreground" } else { "background" }, c.id());
                Some(c.id())
            }
            Err(e) => {
                log!("ui: update hold could not be shown: {e}");
                None
            }
        }
    }

    /// Closes the hold once Stella painted again (after DWM presented that frame).
    pub fn end_hold(pid: u32) {
        let h = Handle(unsafe { OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) });
        if !h.valid() {
            return;
        }
        let mut buf = vec![0u16; 1024];
        let mut n = buf.len() as u32;
        let image = if unsafe { QueryFullProcessImageNameW(h.0, PROCESS_NAME_WIN32, buf.as_mut_ptr(), &mut n) } != 0 { String::from_utf16_lossy(&buf[..n as usize]) } else { String::new() };
        if !image.eq_ignore_ascii_case(&own_exe().to_string_lossy()) {
            return;
        }
        unsafe {
            DwmFlush();
            TerminateProcess(h.0, 0);
        }
        log!("ui: update hold closed");
    }

    fn env_num(name: &str) -> i64 {
        std::env::var(name).ok().and_then(|v| v.trim().parse().ok()).unwrap_or(0)
    }

    unsafe fn load_image(path: &str) -> *mut GpBitmap {
        let p = std::path::Path::new(path);
        if path.is_empty() || !p.is_absolute() || path.starts_with(r"\\") {
            return std::ptr::null_mut();
        }
        let w = wide(p);
        let mut b: *mut GpBitmap = std::ptr::null_mut();
        if GdipCreateBitmapFromFile(w.as_ptr(), &mut b) != 0 {
            return std::ptr::null_mut();
        }
        b
    }

    /// The hold process: a layered, click-through, non-activating window at rect showing the screenshot
    /// (rounded unless Stella was maximized), the mark and the label; it ends when the launcher ends it,
    /// after 30 s, when the launcher is gone, or (in front) once the person uses another app.
    pub fn hold_main(h: &crate::cli::HoldWindow) -> i32 {
        let [x, y, w, hgt] = h.rect;
        if w < 64 || hgt < 64 || w > 16384 || hgt > 16384 || !gdiplus_start() {
            return 1;
        }
        let label = std::env::var("STELLA_HOLD_LABEL").unwrap_or_else(|_| "Updating Stella".into());
        let mark = std::env::var("STELLA_HOLD_MARK").unwrap_or_default();
        let dark = env_num("STELLA_HOLD_DARK") == 1;
        let square = env_num("STELLA_HOLD_SQUARE") == 1;
        let covering = env_num("STELLA_HOLD_COVER") == 1;
        let target = env_num("STELLA_HOLD_WINDOW") as isize as HWND;
        let above = env_num("STELLA_HOLD_ABOVE") as isize as HWND;
        let dpi = (env_num("STELLA_HOLD_DPI") as u32).max(96);
        let affinity = env_num("STELLA_HOLD_AFFINITY") as u32;
        let outgoing = env_num("STELLA_HOLD_OUTGOING") as u32;
        let parent = Handle(unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, env_num("STELLA_HOLD_PARENT") as u32) });
        unsafe {
            let module = GetModuleHandleW(std::ptr::null());
            let class = wide("StellaLauncherUpdateHold");
            let mut wc: WNDCLASSW = std::mem::zeroed();
            wc.hInstance = module;
            wc.lpfnWndProc = Some(DefWindowProcW);
            wc.lpszClassName = class.as_ptr();
            RegisterClassW(&wc);
            let title = wide("Updating Stella");
            let win = CreateWindowExW(WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW, class.as_ptr(), title.as_ptr(), WS_POPUP, x, y, w, hgt, std::ptr::null_mut(), std::ptr::null_mut(), module, std::ptr::null());
            if win.is_null() {
                return 1;
            }
            if affinity != 0 && SetWindowDisplayAffinity(win, affinity) == 0 {
                return 1;
            }
            // Draw into a premultiplied 32-bit DIB.
            let mut bi: BITMAPINFO = std::mem::zeroed();
            bi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
            bi.bmiHeader.biWidth = w;
            bi.bmiHeader.biHeight = -hgt;
            bi.bmiHeader.biPlanes = 1;
            bi.bmiHeader.biBitCount = 32;
            bi.bmiHeader.biCompression = BI_RGB;
            let dc = CreateCompatibleDC(std::ptr::null_mut());
            let mut bits: *mut c_void = std::ptr::null_mut();
            let surface = CreateDIBSection(dc, &bi, DIB_RGB_COLORS, &mut bits, std::ptr::null_mut(), 0);
            if surface.is_null() {
                return 1;
            }
            let old = SelectObject(dc, surface);
            let mut bitmap: *mut GpBitmap = std::ptr::null_mut();
            GdipCreateBitmapFromScan0(w, hgt, w * 4, 0x000E_200B /* PixelFormat32bppPARGB */, bits as *const u8, &mut bitmap);
            let mut g: *mut GpGraphics = std::ptr::null_mut();
            GdipGetImageGraphicsContext(bitmap as *mut GpImage, &mut g);
            GdipSetSmoothingMode(g, SmoothingModeAntiAlias);
            GdipSetInterpolationMode(g, InterpolationModeHighQualityBicubic);
            GdipSetTextRenderingHint(g, TextRenderingHintAntiAlias);
            GdipGraphicsClear(g, 0);
            let picture = load_image(&h.screenshot);
            if picture.is_null() {
                return 1;
            }
            let scale = dpi as f32 / 96.0;
            if !square {
                let clip = round_rect(0.0, 0.0, w as f32, hgt as f32, 10.0 * scale);
                GdipSetClipPath(g, clip, CombineModeReplace);
                GdipDeletePath(clip);
            }
            GdipDrawImageRect(g, picture as *mut GpImage, 0.0, 0.0, w as f32, hgt as f32);
            let mark_img = load_image(&mark);
            let (size, gap, line) = (34.0 * scale, 12.0 * scale, 18.0 * scale);
            let top = (hgt as f32 - if mark_img.is_null() { 0.0 } else { size + gap } - line) / 2.0;
            if !mark_img.is_null() {
                GdipDrawImageRect(g, mark_img as *mut GpImage, (w as f32 - size) / 2.0, top, size, size);
                GdipDisposeImage(mark_img as *mut GpImage);
            }
            with_fonts(|f| {
                let font = f.font(LUI_FONT_TEXT_600, 13.0 * scale);
                let units: Vec<u16> = label.encode_utf16().collect();
                let mut format: *mut GpStringFormat = std::ptr::null_mut();
                GdipCloneStringFormat(f.format, &mut format);
                GdipSetStringFormatAlign(format, StringAlignmentCenter);
                let color = if dark { 0xfff5f5f7 } else { 0xff1d1d1f };
                let mut brush: *mut GpSolidFill = std::ptr::null_mut();
                GdipCreateSolidFill(color, &mut brush);
                let r = RectF { X: 0.0, Y: top + if mark_img.is_null() { 0.0 } else { size + gap }, Width: w as f32, Height: line * 2.0 };
                GdipDrawString(g, units.as_ptr(), units.len() as i32, font, &r, format, brush as *mut GpBrush);
                GdipDeleteBrush(brush as *mut GpBrush);
                GdipDeleteStringFormat(format);
            });
            GdipDeleteGraphics(g);
            GdipDisposeImage(picture as *mut GpImage);
            GdipDisposeImage(bitmap as *mut GpImage);
            let dest = POINT { x, y };
            let src = POINT { x: 0, y: 0 };
            let sz = SIZE { cx: w, cy: hgt };
            let blend = BLENDFUNCTION { BlendOp: AC_SRC_OVER as u8, BlendFlags: 0, SourceConstantAlpha: 255, AlphaFormat: AC_SRC_ALPHA as u8 };
            let shown = UpdateLayeredWindow(win, std::ptr::null_mut(), &dest, &sz, dc, &src, 0, &blend, ULW_ALPHA) != 0;
            SelectObject(dc, old);
            DeleteObject(surface);
            DeleteDC(dc);
            if !shown {
                return 1;
            }
            // In front only when Stella was in front (closing its window hands the foreground on); otherwise
            // just above Stella's window, behind whatever the person is using.
            let z = if covering { HWND_TOPMOST } else if IsWindow(target) != 0 { target } else if IsWindow(above) != 0 { above } else { HWND_TOP };
            SetWindowPos(win, z, 0, 0, 0, 0, SWP_SHOWWINDOW | SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
            let mut last = LASTINPUTINFO { cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
            GetLastInputInfo(&mut last);
            let mut cursor = POINT { x: 0, y: 0 };
            GetCursorPos(&mut cursor);
            let deadline = crate::util::monotonic() + 30.0;
            let incoming = AtomicU32::new(0);
            loop {
                let mut msg: MSG = std::mem::zeroed();
                while PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, PM_REMOVE) != 0 {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                if crate::util::monotonic() > deadline || (parent.valid() && WaitForSingleObject(parent.0, 0) == WAIT_OBJECT_0) {
                    break;
                }
                if covering {
                    // The automatic focus handoff isn't input; the person clicking or typing into another app is.
                    let mut front = 0u32;
                    GetWindowThreadProcessId(GetForegroundWindow(), &mut front);
                    let mut now_in = LASTINPUTINFO { cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
                    let mut c = cursor;
                    GetCursorPos(&mut c);
                    let moved = c.x != cursor.x || c.y != cursor.y;
                    cursor = c;
                    if GetLastInputInfo(&mut now_in) != 0 && now_in.dwTime != last.dwTime {
                        last = now_in;
                        let buttons = (GetAsyncKeyState(VK_LBUTTON as i32) | GetAsyncKeyState(VK_RBUTTON as i32) | GetAsyncKeyState(VK_MBUTTON as i32)) as u16 & 0x8000 != 0;
                        if front != 0 && front != outgoing && front != incoming.load(Ordering::Relaxed) && !super::super::current_job_pids().contains(&front) && (!moved || buttons) {
                            break;
                        }
                    }
                }
                crate::util::sleep_ms(60);
            }
            DestroyWindow(win);
        }
        0
    }
}

pub use imp::*;