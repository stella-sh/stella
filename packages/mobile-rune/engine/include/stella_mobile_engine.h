// C API of stella-mobile-engine (packages/mobile-rune/engine/src/ffi.rs).
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct SmeHost SmeHost;
typedef void (*sme_event_cb)(void *ctx, const uint8_t *json, size_t len);
typedef void (*sme_wake_cb)(void *ctx);

typedef struct {
  bool drew;
  bool animating;
  double wake_after; // seconds; negative = none scheduled
  uint64_t cpu_us;
  bool scrolling; // a finger, momentum or a glide moves a scroll viewport
} SmeFrame;

void sme_init(sme_event_cb events, sme_event_cb native, void *ctx);
void sme_push(const uint8_t *bytes, size_t len);
/** `views.deliver` ({id, messages} as JSON) to the view's run at once, from any thread. */
void sme_views_deliver(const uint8_t *json, size_t len);
/** A reload's new JS starts on an empty tree: what the old run mounted is removed, after its last ops. */
void sme_reset_tree(void);
/** The shared texts the engine keeps for the JS, and their UTF-8 bytes. */
void sme_kept_texts(uint64_t *count, uint64_t *bytes);
SmeHost *sme_create(void *metal_layer, float w, float h, float scale, bool dark, sme_wake_cb wake, void *ctx);
void sme_destroy(SmeHost *h);
SmeFrame sme_frame(SmeHost *h);
/// sme_frame for a frame that shows `ahead` seconds from now (targetTimestamp - CACurrentMediaTime()).
SmeFrame sme_frame_at(SmeHost *h, double ahead);
void sme_resize(SmeHost *h, float w, float ht, float scale);
void sme_safe_area(SmeHost *h, float top, float right, float bottom, float left);
/* The status bar was tapped: the focused, or else the largest scrolled-down, viewport glides to its top. */
void sme_status_bar_tap(SmeHost *h);
void sme_set_dark(SmeHost *h, bool dark);
void sme_keyboard(SmeHost *h, float height);
/// Where the keyboard is on the frame about to be drawn (points); call right before sme_frame.
void sme_keyboard_frame(SmeHost *h, float height);
/** Reduce Transparency (glass turns solid), Increase Contrast, Reduce Motion. */
void sme_accessibility(SmeHost *h, bool reduce_transparency, bool increase_contrast, bool reduce_motion);
/// A screen reader started or stopped asking for the app's elements (mobile/a11y.rs).
void sme_a11y_active(SmeHost *h, bool on);
/// The list a screen reader moves through, as one JSON object handed to `out`.
void sme_a11y_elements(SmeHost *h, sme_event_cb out, void *ctx);
/// What a reader asks of item `id`: 0 activate, 1 increment, 2 decrement, 3 scroll into view,
/// 4 scroll its list forward, 5 back, 6 focus. False when it can't.
bool sme_a11y_action(SmeHost *h, uint64_t id, uint32_t action);
/// The system's text size as a factor of the default (Android's font scale; iOS needs none).
void sme_text_scale(SmeHost *h, float scale);
/// The app has been left alone for a while (`all` false), or left the screen (`all` true): the
/// engine gives back the GPU textures and caches its next frames can make again.
void sme_rest(SmeHost *h, bool all);
/// While something keeps the screen moving by itself: gives back only what the last frame
/// didn't use, so the next frame costs what it did.
void sme_trim(SmeHost *h);
/// The system is short of memory: a rest, and every decoded image nothing draws goes too.
void sme_memory_low(SmeHost *h);
void sme_touch(SmeHost *h, uint64_t id, uint32_t phase, float x, float y, double time);
void sme_touch_reset(SmeHost *h, double time);
/* iOS `<video>` (Playback.swift): player `owner` plays into node `node`; its pictures are
   CVPixelBufferRefs shown as they are (retained by the engine). Main thread. */
bool sme_video_pixel_buffer(uint32_t node, uint64_t owner, void *pixel_buffer);
void sme_video_claim(uint32_t node, uint64_t owner);
void sme_video_clear(uint32_t node, uint64_t owner);
void sme_field_event(uint32_t node, const uint8_t *json, size_t len);
/// Whether a tap ending at window point (x, y) lands on a control marked `keepsKeyboard`, so the
/// focused text field stays focused instead of editing ending.
bool sme_keeps_keyboard(SmeHost *h, float x, float y);
/// Whether a touch at window point (x, y) is for web view `node`'s page rather than for
/// something Rune draws over it.
bool sme_web_hit(SmeHost *h, uint32_t node, float x, float y);
/// Web view `node`'s page event, as JSON: {"e":"message","data":…,"targetOrigin":…},
/// {"e":"load","phase":"started"|"finished","url":…}, {"e":"title","title":…}.
void sme_web_event(uint32_t node, const uint8_t *json, size_t len);
/** The last tick's main-thread phases (microseconds) and what it drew; kept in every build. */
typedef struct {
  uint32_t total_us, stage_us, acquire_us, update_us, poll_us, drain_us, view_us, prepare_us, encode_us, submit_us, sync_us;
  uint32_t ops;           // bridge ops applied in the tick
  uint32_t effects;       // effect sites on screen (glass, blur, shimmer)
  uint32_t effect_layers;
  uint32_t instances;     // instances in the frame's draw list
  uint32_t layer_targets; // offscreen layer targets alive
  uint32_t layer_passes;  // extra render passes they took
  uint32_t layer_mb;
  uint32_t nodes;         // elements in the engine's tree
  uint32_t flags;         // 1 drew, 2 animating, 4 an effect is moving
} SmeTick;
void sme_last_tick(SmeTick *out);
/** GPU time of all completed command buffers, microseconds (0 where not counted). */
uint64_t sme_gpu_busy_us(void);

/** What the engine holds, as JSON, for dev measurements. */
void sme_account(SmeHost *h, sme_event_cb out, void *ctx);
/** Frame trace for measurements: start, then stop hands its JSON to `out` before returning. */
void sme_pass_log(bool on, sme_event_cb out, void *ctx);
void sme_trace_start(void);
void sme_trace_stop(sme_event_cb out, void *ctx);

#ifdef __cplusplus
}
#endif
