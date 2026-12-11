//! `scrollIndicator`: a scroll box's indicator, as UIScrollView's, moved by the engine itself.
//!
//! The box that shows it names its scroll box (`of`). That box's `on_scroll_offset`, which Rune
//! calls after a frame's scrolling and before it draws, places the bar and fades it through live
//! values, so it rides the scroll in the same frame with no commit, no layout and nothing sent to
//! TS. The box's own props (its track, sizes, colour) reach it through ordinary commits.
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;
use std::time::{Duration, Instant};

use rune::{El, Live};
use serde::Deserialize;

use crate::props::{MotionP, C};

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrollIndicatorP {
    /// The `id` of the scroll box it stands for.
    pub of: String,
    /// The track runs this far below the box's top and above its bottom.
    pub top: f32,
    pub bottom: f32,
    pub width: f32,
    pub min: f32,
    /// How short a pull past an end squeezes it.
    pub squeezed: f32,
    /// Seconds it stays after the scroll that showed it.
    pub hold: f32,
    pub fade: MotionP,
    pub fill: C,
}

/// How long after its end grew a list that follows it may still be rising to it: the chat's
/// follow ease (0.3 s) and a few frames, and as long again after each of the list's own moves
/// while it rises. Those moves don't show the bar.
const RISE: Duration = Duration::from_millis(400);
/// A scroll's own movement goes on as it was going for this long; after it, it starts from rest.
const MOVE_PAUSE: Duration = Duration::from_millis(150);

#[derive(Clone, Copy)]
struct Track {
    top: f32,
    bottom: f32,
    width: f32,
    min: f32,
    squeezed: f32,
    hold: Duration,
}

#[derive(Clone, Copy, PartialEq)]
struct At {
    y: f32,
    max_y: f32,
    viewport: f32,
}

struct Indicator {
    /// The indicator box's node, which owns this.
    node: Cell<u32>,
    rect: Live<[f32; 4]>,
    opacity: Live<f32>,
    track: Cell<Option<Track>>,
    at: Cell<Option<At>>,
    /// Last rect published to `self.rect`, avoiding atomic 128-bit swaps when geometry is unchanged.
    last_rect: Cell<Option<[f32; 4]>>,
    /// Whether `opacity` was pulsed since the last explicit zero-hide, avoiding redundant `KIND_SET`
    /// wakeups on repeated non-scrollable layout updates.
    shown: Cell<bool>,
    /// The scroll's last move of its own (content shifting it taken out), and when it was.
    moved: Cell<Option<(Instant, f32)>>,
    rising_until: Cell<Option<Instant>>,
}

thread_local! {
    /// By the id of the scroll box each stands for.
    static INDICATORS: RefCell<HashMap<String, Rc<Indicator>>> = RefCell::new(HashMap::new());
}

/// Builds the indicator box `e` (node `node`): it fades as the scroll shows it, and holds the bar.
pub fn attach(e: El, node: u32, p: &ScrollIndicatorP) -> El {
    let hold_secs = if p.hold.is_finite() { p.hold.clamp(0.0, 3600.0) } else { 0.0 };
    let track = Track {
        top: p.top,
        bottom: p.bottom,
        width: p.width,
        min: p.min,
        squeezed: p.squeezed,
        hold: Duration::from_secs_f32(hold_secs),
    };
    let ind = INDICATORS.with_borrow_mut(|m| {
        m.entry(p.of.clone())
            .or_insert_with(|| {
                let init = [0.0, track.top, track.width, track.min];
                Rc::new(Indicator {
                    node: Cell::new(node),
                    rect: Live::new(init),
                    opacity: Live::new(0.0),
                    track: Cell::new(None),
                    at: Cell::new(None),
                    last_rect: Cell::new(Some(init)),
                    shown: Cell::new(false),
                    moved: Cell::new(None),
                    rising_until: Cell::new(None),
                })
            })
            .clone()
    });
    ind.node.set(node);
    ind.track.set(Some(track));
    ind.place();
    let bar = rune::el()
        .pin(Some(0.0), Some(track.top), None, None)
        .size(track.width, track.min)
        .fill(p.fill.0)
        .radius(999.0)
        .live_rect(&ind.rect);
    e.live_opacity(ind.opacity.smooth(crate::style::spring(p.fade.dur, p.fade.bounce))).child(bar)
}

/// Node `node` is gone: the indicator it showed goes with it.
pub fn forget(node: u32) {
    INDICATORS.with_borrow_mut(|m| {
        if !m.is_empty() {
            m.retain(|_, ind| ind.node.get() != node);
        }
    });
}

/// The scroll box `key` reports where this frame scrolled it. `follow`: it sticks to its end.
pub fn scrolled(key: &str, pos: &rune::ScrollPos, follow: bool) {
    let Some(ind) = INDICATORS.with_borrow(|m| if m.is_empty() { None } else { m.get(key).cloned() }) else { return };
    ind.scrolled(At { y: pos.offset[1], max_y: pos.max[1], viewport: pos.viewport[1] }, pos.source, follow);
}

impl Indicator {
    fn scrolled(&self, next: At, source: rune::ScrollSource, follow: bool) {
        let Some(prev) = self.at.replace(Some(next)) else {
            self.place();
            return;
        };
        if prev == next {
            return;
        }
        let now = Instant::now();
        let raw = next.y - prev.y;
        let shifted = next.max_y - prev.max_y;
        let rising_before = self.rising_until.get().is_some_and(|until| now < until);
        if matches!(source, rune::ScrollSource::Direct) && raw.abs() > 0.5 {
            self.rising_until.set(None);
        } else if (shifted > 0.5 && follow) || (rising_before && matches!(source, rune::ScrollSource::Programmatic)) {
            self.rising_until.set(Some(now + RISE));
        }
        let rising = self.rising_until.get().is_some_and(|until| now < until);
        // Content that lands above what shows moves the offset with it, and the list holds its
        // place through that: of the two readings of a move whose content changed size, the
        // scroll's own is the one that goes on as it was going.
        let expected = self.moved.get().filter(|(at, _)| now.duration_since(*at) < MOVE_PAUSE).map_or(0.0, |(_, v)| v);
        let moved = if shifted != 0.0 && (raw - shifted - expected).abs() < (raw - expected).abs() { raw - shifted } else { raw };
        self.moved.set(Some((now, moved)));
        if raw == 0.0 && shifted == 0.0 {
            self.place();
            return;
        }
        let by_content = moved.abs() < 0.5 && shifted != 0.0;
        self.update(!(by_content || rising));
    }

    /// `show`: this move brings the bar up; one that doesn't only moves a bar already showing.
    fn update(&self, show: bool) {
        let (Some(m), Some(track)) = (self.at.get(), self.track.get()) else { return };
        if m.max_y <= 0.0 || m.viewport <= 0.0 {
            if self.shown.replace(false) {
                self.opacity.set(0.0);
            }
            return;
        }
        self.place();
        if show {
            self.shown.set(true);
            self.opacity.pulse(1.0, 0.0, track.hold);
        }
    }

    fn place(&self) {
        let (Some(m), Some(t)) = (self.at.get(), self.track.get()) else { return };
        let track = (m.viewport - t.top - t.bottom).max(0.0);
        let mut len = track.min(t.min.max(track * m.viewport / (m.max_y + m.viewport).max(1.0)));
        let mut at = if m.max_y > 0.0 { (m.y / m.max_y).clamp(0.0, 1.0) } else { 0.0 } * (track - len);
        if m.y < 0.0 {
            len = t.squeezed.max(len + m.y);
            at = 0.0;
        } else if m.y > m.max_y {
            len = t.squeezed.max(len - (m.y - m.max_y));
            at = track - len;
        }
        let next = [0.0, t.top + at, t.width, len];
        if self.last_rect.get() != Some(next) {
            self.last_rect.set(Some(next));
            self.rect.set(next);
        }
    }
}
