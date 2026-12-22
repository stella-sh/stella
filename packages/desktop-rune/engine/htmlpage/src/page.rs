//! One HTML document: parse, cascade, layout and raster, owned by the thread that serves the page.

use std::sync::{Arc, Mutex};
use std::time::Instant;

#[cfg(feature = "js")]
#[path = "composite.rs"]
mod composite;

#[cfg(feature = "desktop")]
#[path = "gpu_layers.rs"]
mod gpu_layers;
#[cfg(feature = "desktop")]
pub use gpu_layers::Layer;

use anyrender::ImageRenderer;
use anyrender_vello_cpu::VelloCpuImageRenderer;
use blitz_dom::{BaseDocument, DocumentConfig, EventDriver, EventHandler};
use blitz_html::{HtmlDocument, HtmlProvider};
use blitz_traits::events::UiEvent;
use blitz_traits::net::NetProvider;
use blitz_traits::shell::{ClipboardError, ColorScheme, ShellProvider, Viewport};
pub use cursor_icon::CursorIcon;

/// What the page asks of its embedder: a redraw, the cursor, the clipboard.
pub struct Shell {
    pub redraw: Arc<dyn Fn() + Send + Sync>,
    pub cursor: Mutex<Option<CursorIcon>>,
    pub clipboard: Option<Arc<dyn Fn(String) + Send + Sync>>,
}

impl ShellProvider for Shell {
    fn request_redraw(&self) {
        (self.redraw)();
    }
    fn set_cursor(&self, icon: Option<CursorIcon>) {
        *self.cursor.lock().unwrap_or_else(|e| e.into_inner()) = icon;
    }
    fn set_clipboard_text(&self, text: String) -> Result<(), ClipboardError> {
        match &self.clipboard {
            Some(f) => {
                f(text);
                Ok(())
            }
            None => Err(ClipboardError),
        }
    }
}

pub struct PageConfig {
    pub html: String,
    /// The URL relative links, images and stylesheets resolve against (a `file:` URL for a file on disk).
    pub base_url: Option<String>,
    /// Physical pixels.
    pub width: u32,
    pub height: u32,
    pub scale: f32,
    pub dark: bool,
    pub net: Arc<dyn NetProvider>,
    pub shell: Arc<Shell>,
}

pub struct Page {
    pub doc: BaseDocument,
    renderer: Option<VelloCpuImageRenderer>,
    size: (u32, u32),
    scale: f32,
    pub(crate) dark: bool,
    started: Instant,
    /// The last raster, straight-alpha RGBA, `size.0 * size.1 * 4` bytes.
    pub frame: Vec<u8>,
    pub shell: Arc<Shell>,
}

fn viewport(w: u32, h: u32, scale: f32, dark: bool) -> Viewport {
    Viewport::new(w.max(1), h.max(1), scale, if dark { ColorScheme::Dark } else { ColorScheme::Light })
}

impl Page {
    pub fn new(c: PageConfig) -> Page {
        Self::surface(c, false)
    }

    pub(crate) fn surface(mut c: PageConfig, game: bool) -> Page {
        let inert = if game {
            crate::inert::InertScripts::default()
        } else {
            let (html, inert) = crate::inert::extract(c.html);
            c.html = html;
            inert
        };
        Self::surface_with_inert(c, inert, game)
    }

    pub(crate) fn surface_with_inert(c: PageConfig, inert: crate::inert::InertScripts, game: bool) -> Page {
        let config = DocumentConfig {
            viewport: Some(viewport(c.width, c.height, c.scale, c.dark)),
            base_url: c.base_url,
            net_provider: Some(c.net),
            shell_provider: Some(c.shell.clone() as Arc<dyn ShellProvider>),
            html_parser_provider: Some(Arc::new(HtmlProvider)),
            #[cfg(target_os = "macos")]
            font_ctx: crate::fonts::page_fonts(),
            ..Default::default()
        };
        let doc = if game {
            // The shared canvas bindings use Blitz node handles for backing stores, event targets,
            // font resolution and layer ordering. Create only their fixed roots, without parsing.
            use blitz_dom::{LocalName, QualName, ns};
            let mut doc = BaseDocument::new(config);
            let root = doc.root_node().id;
            let name = |s: &str| QualName::new(None, ns!(html), LocalName::from(s));
            let mut tree = doc.mutate();
            let surface = tree.create_element(name("html"), vec![]);
            let head = tree.create_element(name("head"), vec![]);
            let body = tree.create_element(name("body"), vec![]);
            tree.append_children(root, &[surface]);
            tree.append_children(surface, &[head, body]);
            drop(tree);
            doc
        } else {
            let mut doc = HtmlDocument::from_html(&c.html, config).into_inner();
            crate::inert::restore(&mut doc, inert);
            doc
        };
        Page { doc, renderer: None, size: (c.width.max(1), c.height.max(1)), scale: c.scale, dark: c.dark, started: Instant::now(), frame: Vec::new(), shell: c.shell }
    }

    pub fn size(&self) -> (u32, u32) {
        self.size
    }

    pub fn scale(&self) -> f32 {
        self.scale
    }

    /// Resizes the viewport (physical pixels); true when it changed.
    pub fn set_viewport(&mut self, w: u32, h: u32, scale: f32, dark: bool) -> bool {
        let (w, h) = (w.max(1), h.max(1));
        if (w, h) == self.size && scale == self.scale && dark == self.dark {
            return false;
        }
        self.size = (w, h);
        self.scale = scale;
        self.dark = dark;
        self.doc.set_viewport(viewport(w, h, scale, dark));
        if let Some(r) = &mut self.renderer {
            r.resize(w, h);
        }
        true
    }

    /// Takes in loaded resources and resolves style and layout.
    pub fn resolve(&mut self) {
        let t = self.started.elapsed().as_secs_f64();
        self.doc.resolve(t);
    }

    /// Whether render-blocking stylesheets are still loading.
    pub fn blocked(&self) -> bool {
        self.doc.has_pending_critical_resources()
    }

    pub fn animating(&self) -> bool {
        self.doc.is_animating()
    }

    /// Paint a page with native GPU canvases, keyed by the raster blob ids Blitz draws.
    #[cfg(feature = "desktop")]
    pub fn gpu_layers(&mut self, gl: &std::collections::HashMap<u64, bool>) -> Result<Vec<Layer>, String> {
        let (w, h) = self.size;
        gpu_layers::layers(&mut self.doc, self.scale.into(), w, h, self.dark, gl, &mut self.renderer)
    }

    /// Paints the viewport into [`Page::frame`] (opaque: the page lies on white, as in a browser).
    pub fn render(&mut self) {
        let (w, h) = self.size;
        let len = (w * h * 4) as usize;
        self.frame.resize(len, 0);
        let doc = &mut self.doc;
        let scale = self.scale as f64;
        #[cfg(feature = "js")]
        if crate::js::has_webgl() && composite::present(doc, scale, w, h, &mut self.frame).is_some() {
            return;
        }
        let renderer = self.renderer.get_or_insert_with(|| VelloCpuImageRenderer::new(w, h));
        // The renderer keeps the draw commands it was given until reset: without this every repaint draws all earlier
        // frames again underneath (stale text showing through, antialiased edges thickening, paint time growing).
        renderer.reset();
        renderer.render(|scene| blitz_paint::paint_scene(scene, doc, scale, w, h, 0, 0), &mut self.frame);
        flatten(&mut self.frame, self.dark);
    }

    /// Hands a UI event to the document; `handler` sees every DOM event first (page scripts).
    pub fn ui_event(&mut self, event: UiEvent, handler: impl EventHandler) {
        let mut driver = EventDriver::new(&mut self.doc, handler);
        driver.handle_ui_event(event);
    }

    /// Dispatches the events the document queued itself (scrolls, resizes) to `handler`.
    pub fn flush_events(&mut self, handler: impl EventHandler) {
        let mut driver = EventDriver::new(&mut self.doc, handler);
        driver.flush_pending_events();
    }

    /// The clock CSS animations run on, in seconds.
    pub fn anim_time(&self) -> f64 {
        self.started.elapsed().as_secs_f64()
    }

    pub fn cursor(&self) -> Option<CursorIcon> {
        *self.shell.cursor.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Bytes the page's raster keeps (frame plus the renderer's own target).
    pub fn raster_bytes(&self) -> usize {
        self.frame.capacity() * 2
    }
}

fn flatten(frame: &mut [u8], dark: bool) {
    // Premultiplied over the canvas colour.
    let base: u16 = if dark { 0 } else { 255 };
    for px in frame.chunks_exact_mut(4) {
        let a = px[3] as u16;
        if a != 255 {
            let k = 255 - a;
            px[0] = (px[0] as u16 + (base * k + 127) / 255).min(255) as u8;
            px[1] = (px[1] as u16 + (base * k + 127) / 255).min(255) as u8;
            px[2] = (px[2] as u16 + (base * k + 127) / 255).min(255) as u8;
            px[3] = 255;
        }
    }
}
