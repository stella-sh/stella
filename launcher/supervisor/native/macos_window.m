/* The macOS window for the Rust supervisor: NSApplication on the main thread, the 380x460 launcher window
 * (launcher/common/launcher_ui.c lays it out and draws it through the LuiPainter below, on CoreGraphics and
 * CoreText with the bundled fonts), and the update hold window. The launcher runs on a worker thread and
 * reaches this only through the sw_* calls (src/platform/macos.rs), which hop to the main queue.
 * Objective-C with ARC (build.rs: -fobjc-arc). */
#import <AppKit/AppKit.h>
#import <CoreText/CoreText.h>
#import <QuartzCore/QuartzCore.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include "launcher_ui.h"

/* Rust (src/platform/macos.rs) */
extern int sup_mac_launched(void);
extern void sup_mac_log(const char *line);

static void sw_log(NSString *s) { sup_mac_log(s.UTF8String); }

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static Lui *g_ui;
static int g_display = -1;
static BOOL g_launched;
static NSString *g_fonts_dir;
static NSWindow *g_window;
static NSView *g_view;
static BOOL g_wanted;
static NSEvent *g_last_down;
static atomic_int g_close;
static atomic_int g_reopen;
static atomic_int g_quiet; /* 0 normal, 1 behind, 2 minimized, 3 hidden: an unattended update restart */
static NSMutableArray<NSString *> *g_links;

static double now_s(void) { return [NSProcessInfo processInfo].systemUptime; }

void sw_lock(void) { pthread_mutex_lock(&g_lock); }
void sw_unlock(void) { pthread_mutex_unlock(&g_lock); }

static void on_main(dispatch_block_t b) {
    if ([NSThread isMainThread]) b();
    else dispatch_async(dispatch_get_main_queue(), b);
}

static BOOL valid_link(NSString *s) {
    const char *u = s.UTF8String;
    size_t n = u ? strlen(u) : 0;
    if (n < 10 || n > 8192 || strncasecmp(u, "stella://", 9) != 0) return NO;
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)u[i];
        if (c <= 0x20 || c == 0x7f || c == '"') return NO;
    }
    return YES;
}

/* ---- Painting: the LuiPainter on a CGContext ---- */

typedef struct {
    CGContextRef cg;
} Canvas;

static CGColorSpaceRef srgb(void) {
    static CGColorSpaceRef space;
    if (!space) space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    return space;
}

static CGColorRef make_color(LuiColor c) {
    CGFloat comps[4] = {c.r, c.g, c.b, c.a};
    return CGColorCreate(srgb(), comps);
}

static CGFontRef g_faces[5];
static NSMutableDictionary<NSString *, id> *g_font_cache;

static void load_faces(void) {
    static BOOL loaded;
    if (loaded) return;
    loaded = YES;
    NSArray *names = @[ @"stella-display-600", @"stella-text-400", @"stella-text-500", @"stella-text-600", @"stella-text-650" ];
    for (NSUInteger i = 0; i < names.count; i++) {
        NSString *path = [[NSBundle mainBundle] pathForResource:names[i] ofType:@"ttf"];
        if (!path && g_fonts_dir) {
            NSString *p = [[g_fonts_dir stringByAppendingPathComponent:names[i]] stringByAppendingPathExtension:@"ttf"];
            if ([[NSFileManager defaultManager] fileExistsAtPath:p]) path = p;
        }
        CGDataProviderRef provider = path ? CGDataProviderCreateWithFilename(path.fileSystemRepresentation) : NULL;
        if (provider) {
            g_faces[i] = CGFontCreateWithDataProvider(provider);
            CGDataProviderRelease(provider);
        }
        if (!g_faces[i]) sw_log([NSString stringWithFormat:@"ui: %@.ttf is missing from the app bundle; using the system font", names[i]]);
    }
}

static CTFontRef font_for(const LuiTextStyle *s) {
    if (!g_font_cache) g_font_cache = [NSMutableDictionary dictionary];
    NSString *key = [NSString stringWithFormat:@"%d/%.3f/%d", (int)s->font, s->size, s->tabular ? 1 : 0];
    id cached = g_font_cache[key];
    if (cached) return (__bridge CTFontRef)cached;
    load_faces();
    CGFloat size = s->size;
    NSDictionary *attrs = @{};
    if (s->tabular)
        attrs = @{(__bridge id)kCTFontFeatureSettingsAttribute : @[ @{(__bridge id)kCTFontOpenTypeFeatureTag : @"tnum", (__bridge id)kCTFontOpenTypeFeatureValue : @1} ]};
    CTFontDescriptorRef desc = CTFontDescriptorCreateWithAttributes((__bridge CFDictionaryRef)attrs);
    static const CGFloat *weights;
    static CGFloat w[5];
    if (!weights) {
        w[0] = NSFontWeightSemibold; w[1] = NSFontWeightRegular; w[2] = NSFontWeightMedium; w[3] = NSFontWeightSemibold; w[4] = NSFontWeightBold;
        weights = w;
    }
    int index = (int)s->font;
    CTFontRef font;
    if (s->font == LUI_FONT_MONO) {
        font = CTFontCreateCopyWithAttributes((__bridge CTFontRef)[NSFont monospacedSystemFontOfSize:size weight:NSFontWeightRegular], size, NULL, desc);
    } else if (index >= 0 && index < 5 && g_faces[index]) {
        font = CTFontCreateWithGraphicsFont(g_faces[index], size, NULL, desc);
    } else {
        CGFloat weight = index >= 0 && index < 5 ? weights[index] : NSFontWeightRegular;
        font = CTFontCreateCopyWithAttributes((__bridge CTFontRef)[NSFont systemFontOfSize:size weight:weight], size, NULL, desc);
    }
    CFRelease(desc);
    g_font_cache[key] = (__bridge_transfer id)font;
    return font;
}

/* Text as launcher_ui.c hands it: a UTF-8 byte range, which may end inside a character. */
static NSString *string_of(const char *text, int len) {
    if (!text || len <= 0) return @"";
    for (int cut = 0; cut < 4 && len - cut > 0; cut++) {
        NSString *s = [[NSString alloc] initWithBytes:text length:(NSUInteger)(len - cut) encoding:NSUTF8StringEncoding];
        if (s) return s;
    }
    NSString *s = [[NSString alloc] initWithBytes:text length:(NSUInteger)len encoding:NSISOLatin1StringEncoding];
    return s ? s : @"";
}

static CTLineRef make_line(const LuiTextStyle *s, const char *text, int len, CGColorRef color) {
    NSMutableDictionary *a = [NSMutableDictionary dictionary];
    a[(__bridge id)kCTFontAttributeName] = (__bridge id)font_for(s);
    if (s->tracking != 0) a[(__bridge id)kCTKernAttributeName] = @(s->tracking);
    if (color) a[(__bridge id)kCTForegroundColorAttributeName] = (__bridge id)color;
    NSAttributedString *as = [[NSAttributedString alloc] initWithString:string_of(text, len) attributes:a];
    return CTLineCreateWithAttributedString((__bridge CFAttributedStringRef)as);
}

static CGPathRef rounded(float x, float y, float w, float h, float radius) {
    CGRect rect = CGRectMake(x, y, w, h);
    CGFloat r = MIN(radius, MIN(w / 2, h / 2));
    if (r <= 0) return CGPathCreateWithRect(rect, NULL);
    return CGPathCreateWithRoundedRect(rect, r, r, NULL);
}

static CGPathRef make_path(const LuiPathOp *ops, int count) {
    CGMutablePathRef path = CGPathCreateMutable();
    for (int i = 0; ops && i < count; i++) {
        const LuiPathOp *op = &ops[i];
        switch (op->verb) {
        case LUI_PATH_MOVE: CGPathMoveToPoint(path, NULL, op->x, op->y); break;
        case LUI_PATH_LINE: CGPathAddLineToPoint(path, NULL, op->x, op->y); break;
        case LUI_PATH_CUBIC: CGPathAddCurveToPoint(path, NULL, op->x1, op->y1, op->x2, op->y2, op->x, op->y); break;
        case LUI_PATH_CLOSE: CGPathCloseSubpath(path); break;
        }
    }
    return path;
}

static void p_fill_rect(void *ctx, float x, float y, float w, float h, float radius, LuiColor c) {
    CGContextRef cg = ((Canvas *)ctx)->cg;
    if (!cg || c.a <= 0 || w <= 0 || h <= 0) return;
    CGPathRef path = rounded(x, y, w, h, radius);
    CGColorRef color = make_color(c);
    CGContextAddPath(cg, path);
    CGContextSetFillColorWithColor(cg, color);
    CGContextFillPath(cg);
    CGColorRelease(color);
    CGPathRelease(path);
}

static void p_stroke_rect(void *ctx, float x, float y, float w, float h, float radius, float width, LuiColor c) {
    CGContextRef cg = ((Canvas *)ctx)->cg;
    if (!cg || c.a <= 0) return;
    CGPathRef path = rounded(x, y, w, h, radius);
    CGColorRef color = make_color(c);
    CGContextAddPath(cg, path);
    CGContextSetStrokeColorWithColor(cg, color);
    CGContextSetLineWidth(cg, width);
    CGContextStrokePath(cg);
    CGColorRelease(color);
    CGPathRelease(path);
}

static void p_fill_path(void *ctx, const LuiPathOp *ops, int count, const LuiPaint *paint) {
    CGContextRef cg = ((Canvas *)ctx)->cg;
    if (!cg || !paint) return;
    CGPathRef path = make_path(ops, count);
    if (paint->kind == LUI_PAINT_SOLID) {
        CGColorRef color = make_color(paint->color);
        CGContextAddPath(cg, path);
        CGContextSetFillColorWithColor(cg, color);
        CGContextFillPath(cg);
        CGColorRelease(color);
        CGPathRelease(path);
        return;
    }
    NSMutableArray *colors = [NSMutableArray array];
    CGFloat *locations = calloc((size_t)(paint->stop_count > 0 ? paint->stop_count : 1), sizeof(CGFloat));
    for (int i = 0; paint->stops && i < paint->stop_count; i++) {
        [colors addObject:(__bridge_transfer id)make_color(paint->stops[i].color)];
        locations[i] = paint->stops[i].offset;
    }
    CGGradientRef gradient = colors.count ? CGGradientCreateWithColors(srgb(), (__bridge CFArrayRef)colors, locations) : NULL;
    free(locations);
    if (gradient) {
        CGContextSaveGState(cg);
        CGContextAddPath(cg, path);
        CGContextClip(cg);
        CGGradientDrawingOptions options = kCGGradientDrawsBeforeStartLocation | kCGGradientDrawsAfterEndLocation;
        if (paint->kind == LUI_PAINT_LINEAR) {
            CGContextDrawLinearGradient(cg, gradient, CGPointMake(paint->x1, paint->y1), CGPointMake(paint->x2, paint->y2), options);
        } else {
            CGPoint centre = CGPointMake(paint->x1, paint->y1);
            CGContextDrawRadialGradient(cg, gradient, centre, 0, centre, paint->r, options);
        }
        CGContextRestoreGState(cg);
        CGGradientRelease(gradient);
    }
    CGPathRelease(path);
}

static void p_stroke_path(void *ctx, const LuiPathOp *ops, int count, float width, LuiColor c) {
    CGContextRef cg = ((Canvas *)ctx)->cg;
    if (!cg || c.a <= 0) return;
    CGPathRef path = make_path(ops, count);
    CGColorRef color = make_color(c);
    CGContextAddPath(cg, path);
    CGContextSetStrokeColorWithColor(cg, color);
    CGContextSetLineWidth(cg, width);
    CGContextSetLineCap(cg, kCGLineCapRound);
    CGContextSetLineJoin(cg, kCGLineJoinRound);
    CGContextStrokePath(cg);
    CGColorRelease(color);
    CGPathRelease(path);
}

static void p_metrics(void *ctx, const LuiTextStyle *style, float *ascent, float *descent) {
    (void)ctx;
    if (!style) return;
    CTFontRef font = font_for(style);
    if (ascent) *ascent = (float)CTFontGetAscent(font);
    if (descent) *descent = (float)CTFontGetDescent(font);
}

static float p_measure(void *ctx, const LuiTextStyle *style, const char *text, int len) {
    (void)ctx;
    if (!style) return 0;
    CTLineRef line = make_line(style, text, len, NULL);
    float w = (float)CTLineGetTypographicBounds(line, NULL, NULL, NULL);
    CFRelease(line);
    return w;
}

static void p_draw_text(void *ctx, const LuiTextStyle *style, float x, float y, LuiColor c, const char *text, int len) {
    CGContextRef cg = ((Canvas *)ctx)->cg;
    if (!cg || !style) return;
    CGColorRef color = make_color(c);
    CTLineRef line = make_line(style, text, len, color);
    CGContextSaveGState(cg);
    CGContextSetTextMatrix(cg, CGAffineTransformMakeScale(1, -1));
    CGContextSetTextPosition(cg, x, y);
    CTLineDraw(line, cg);
    CGContextRestoreGState(cg);
    CFRelease(line);
    CGColorRelease(color);
}

static void p_push_clip(void *ctx, float x, float y, float w, float h) {
    CGContextRef cg = ((Canvas *)ctx)->cg;
    if (!cg) return;
    CGContextSaveGState(cg);
    CGContextClipToRect(cg, CGRectMake(x, y, w, h));
}

static void p_pop_clip(void *ctx) {
    CGContextRef cg = ((Canvas *)ctx)->cg;
    if (cg) CGContextRestoreGState(cg);
}

/* ---- The launcher window ---- */

@interface SupView : NSView
@end

@implementation SupView {
    NSTimer *_timer;
    NSTrackingArea *_tracking;
}

- (BOOL)isFlipped { return YES; }
- (BOOL)isOpaque { return YES; }
- (BOOL)acceptsFirstResponder { return YES; }
- (BOOL)mouseDownCanMoveWindow { return NO; }
- (BOOL)acceptsFirstMouse:(NSEvent *)event { return YES; }

- (BOOL)isDark {
    return [[self.effectiveAppearance bestMatchFromAppearancesWithNames:@[ NSAppearanceNameAqua, NSAppearanceNameDarkAqua ]] isEqualToString:NSAppearanceNameDarkAqua];
}

- (void)syncDark {
    int dark = [self isDark] ? 1 : 0;
    sw_lock();
    if (g_ui) lui_set_dark(g_ui, dark);
    sw_unlock();
    self.needsDisplay = YES;
}

- (void)drawRect:(NSRect)dirty {
    CGContextRef cg = [NSGraphicsContext currentContext].CGContext;
    if (!cg || !g_ui) return;
    Canvas canvas = {cg};
    LuiPainter painter = {&canvas, p_fill_rect, p_stroke_rect, p_fill_path, p_stroke_path, p_metrics, p_measure, p_draw_text, p_push_clip, p_pop_clip};
    sw_lock();
    int moving = lui_paint(g_ui, &painter, now_s());
    sw_unlock();
    if (moving && self.window.isVisible) {
        if (!_timer) {
            __weak SupView *weak = self;
            _timer = [NSTimer timerWithTimeInterval:1.0 / 60 repeats:YES block:^(NSTimer *t) { weak.needsDisplay = YES; }];
            [[NSRunLoop mainRunLoop] addTimer:_timer forMode:NSRunLoopCommonModes];
        }
    } else {
        [_timer invalidate];
        _timer = nil;
    }
}

- (void)viewDidChangeEffectiveAppearance {
    [super viewDidChangeEffectiveAppearance];
    [self syncDark];
}

- (void)viewDidMoveToWindow {
    [super viewDidMoveToWindow];
    self.needsDisplay = YES;
}

- (void)updateTrackingAreas {
    [super updateTrackingAreas];
    if (_tracking) [self removeTrackingArea:_tracking];
    _tracking = [[NSTrackingArea alloc] initWithRect:NSZeroRect
                                             options:NSTrackingMouseMoved | NSTrackingMouseEnteredAndExited | NSTrackingActiveAlways | NSTrackingInVisibleRect
                                               owner:self
                                            userInfo:nil];
    [self addTrackingArea:_tracking];
}

- (NSPoint)at:(NSEvent *)e { return [self convertPoint:e.locationInWindow fromView:nil]; }

- (void)afterInput {
    sw_lock();
    int dirty = g_ui ? lui_dirty(g_ui) : 0;
    sw_unlock();
    if (dirty) self.needsDisplay = YES;
}

- (void)mouseMoved:(NSEvent *)e {
    NSPoint p = [self at:e];
    sw_lock();
    lui_pointer_move(g_ui, (float)p.x, (float)p.y, now_s());
    sw_unlock();
    [self afterInput];
}
- (void)mouseEntered:(NSEvent *)e { [self mouseMoved:e]; }
- (void)mouseDragged:(NSEvent *)e { [self mouseMoved:e]; }
- (void)mouseExited:(NSEvent *)e {
    sw_lock();
    lui_pointer_leave(g_ui, now_s());
    sw_unlock();
    [self afterInput];
}
- (void)mouseDown:(NSEvent *)e {
    [self.window makeFirstResponder:self];
    g_last_down = e;
    NSPoint p = [self at:e];
    sw_lock();
    lui_pointer_down(g_ui, (float)p.x, (float)p.y, now_s());
    sw_unlock();
    [self afterInput];
}
- (void)mouseUp:(NSEvent *)e {
    NSPoint p = [self at:e];
    sw_lock();
    lui_pointer_up(g_ui, (float)p.x, (float)p.y, now_s());
    sw_unlock();
    [self afterInput];
}
- (void)scrollWheel:(NSEvent *)e {
    NSPoint p = [self at:e];
    CGFloat dy = e.hasPreciseScrollingDeltas ? e.scrollingDeltaY : e.scrollingDeltaY * 16;
    sw_lock();
    lui_scroll(g_ui, (float)p.x, (float)p.y, (float)-dy, now_s());
    sw_unlock();
    [self afterInput];
}
- (void)keyDown:(NSEvent *)e {
    LuiKey key;
    switch (e.keyCode) {
    case 36: case 76: key = LUI_KEY_ENTER; break;
    case 49: key = LUI_KEY_SPACE; break;
    case 53: key = LUI_KEY_ESCAPE; break;
    case 48: key = LUI_KEY_TAB; break;
    default: [super keyDown:e]; return;
    }
    int shift = (e.modifierFlags & NSEventModifierFlagShift) ? 1 : 0;
    sw_lock();
    lui_key(g_ui, key, shift, now_s());
    sw_unlock();
    [self afterInput];
}
- (void)copy:(id)sender {
    sw_lock();
    lui_key(g_ui, LUI_KEY_COPY, 0, now_s());
    sw_unlock();
    [self afterInput];
}
@end

static void hide_window(void) {
    g_wanted = NO;
    [g_window orderOut:nil];
}

/* The window's close button, Cmd+W and Quit: hidden, not destroyed; the launcher hears it through
 * sw_take_close (during a failure card that answers Quit). */
static void user_closed(void) {
    hide_window();
    atomic_store(&g_close, 1);
    sw_log(@"ui: closed");
}

@interface SupDelegate : NSObject <NSApplicationDelegate, NSWindowDelegate>
@end

@implementation SupDelegate
- (void)applicationDidFinishLaunching:(NSNotification *)n {
    g_launched = YES;
    sup_mac_launched();
}
- (BOOL)applicationShouldHandleReopen:(NSApplication *)app hasVisibleWindows:(BOOL)visible {
    sw_log(@"launcher: reopened");
    atomic_store(&g_reopen, 1);
    atomic_store(&g_quiet, 0); /* the user opened Stella: its windows may come forward again */
    if (g_window && g_wanted) {
        [NSApp activateIgnoringOtherApps:YES];
        [g_window makeKeyAndOrderFront:nil];
    }
    return NO;
}
/* stella:// links (Info.plist CFBundleURLTypes): a cold launch's arrive before applicationDidFinishLaunching. */
- (void)application:(NSApplication *)app openURLs:(NSArray<NSURL *> *)urls {
    int added = 0;
    @synchronized(g_links) {
        for (NSURL *u in urls) {
            NSString *s = u.absoluteString;
            if (!valid_link(s)) continue;
            if (g_links.count >= 16) [g_links removeObjectAtIndex:0];
            [g_links addObject:s];
            added++;
        }
    }
    if (added) sw_log([NSString stringWithFormat:@"launcher: opened with %d stella:// link(s)", added]);
}
- (BOOL)windowShouldClose:(NSWindow *)w {
    user_closed();
    return NO;
}
- (void)closeFromMenu:(id)sender {
    user_closed();
}
@end

static SupDelegate *g_delegate;

static void install_menu(void) {
    NSMenu *app = [[NSMenu alloc] init];
    [app addItemWithTitle:@"Close Window" action:@selector(closeFromMenu:) keyEquivalent:@"w"].target = g_delegate;
    [app addItemWithTitle:@"Quit Stella" action:@selector(closeFromMenu:) keyEquivalent:@"q"].target = g_delegate;
    NSMenu *edit = [[NSMenu alloc] initWithTitle:@"Edit"];
    [edit addItemWithTitle:@"Copy" action:@selector(copy:) keyEquivalent:@"c"];
    NSMenu *menu = [[NSMenu alloc] init];
    for (NSMenu *sub in @[ app, edit ]) {
        NSMenuItem *item = [[NSMenuItem alloc] init];
        item.submenu = sub;
        [menu addItem:item];
    }
    NSApp.mainMenu = menu;
}

/* Main thread only. 0 when this process has no window server (an ssh session): the launcher runs without
 * windows. */
int sw_open_display(void) {
    if (g_display >= 0) return g_display;
    if (![NSThread isMainThread]) return 0;
    CFDictionaryRef session = CGSessionCopyCurrentDictionary();
    if (!session) {
        g_display = 0;
        return 0;
    }
    CFRelease(session);
    @autoreleasepool {
        g_links = [NSMutableArray array];
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        g_delegate = [[SupDelegate alloc] init];
        NSApp.delegate = g_delegate;
        install_menu();
    }
    g_display = 1;
    return 1;
}

void sw_set_fonts_dir(const char *dir) {
    if (dir && *dir && !g_fonts_dir) g_fonts_dir = [NSString stringWithUTF8String:dir];
}

static void build_window(void) {
    if (g_window) return;
    NSRect frame = NSMakeRect(0, 0, LUI_WIDTH, LUI_HEIGHT);
    NSWindow *w = [[NSWindow alloc] initWithContentRect:frame
                                              styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskFullSizeContentView
                                                backing:NSBackingStoreBuffered
                                                  defer:NO];
    w.title = @"Stella";
    w.titlebarAppearsTransparent = YES;
    w.titleVisibility = NSWindowTitleHidden;
    w.releasedWhenClosed = NO;
    w.delegate = g_delegate;
    w.backgroundColor = [NSColor colorWithName:nil
                                 dynamicProvider:^NSColor *(NSAppearance *a) {
                                     BOOL dark = [[a bestMatchFromAppearancesWithNames:@[ NSAppearanceNameAqua, NSAppearanceNameDarkAqua ]] isEqualToString:NSAppearanceNameDarkAqua];
                                     return dark ? [NSColor colorWithSRGBRed:0x0F / 255.0 green:0x0F / 255.0 blue:0x0D / 255.0 alpha:1]
                                                 : [NSColor colorWithSRGBRed:0xFD / 255.0 green:0xFD / 255.0 blue:0xFB / 255.0 alpha:1];
                                 }];
    SupView *view = [[SupView alloc] initWithFrame:frame];
    view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    w.contentView = view;
    w.initialFirstResponder = view;
    [w center];
    g_window = w;
    g_view = view;
    [view syncDark];
}

int sw_init(Lui *ui) {
    if (g_display != 1 || !ui) return 0;
    sw_lock();
    g_ui = ui;
    sw_unlock();
    on_main(^{ build_window(); });
    return 1;
}

/* Runs AppKit on the main thread; the launcher's worker starts once it has finished launching. Now and then macOS never
 * says so (seen with the first start of a new copy) while its events arrive as ever: then the worker starts without it. */
#define LAUNCH_SECONDS 3
void sw_run(void) {
    if (g_display != 1) return;
    if (g_launched) sup_mac_launched();
    else dispatch_after(dispatch_time(DISPATCH_TIME_NOW, LAUNCH_SECONDS * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (!g_launched && sup_mac_launched()) sw_log(@"launcher: macOS hasn't said that this start is complete; going on without it");
    });
    [NSApp run];
}

void sw_set_quiet(int mode) { atomic_store(&g_quiet, mode); }

/* After a quiet relaunch nothing comes forward or takes focus: the window opens behind the others
 * (miniaturized for "minimized") and the launcher is never activated. */
void sw_show(int focus) {
    on_main(^{
        build_window();
        g_wanted = YES;
        int quiet = atomic_load(&g_quiet);
        if (quiet) {
            [g_window orderBack:nil];
            if (quiet == 2 && !g_window.miniaturized) [g_window miniaturize:nil];
        } else if (focus) {
            [NSApp activateIgnoringOtherApps:YES];
            [g_window makeKeyAndOrderFront:nil];
        } else {
            [g_window orderFrontRegardless];
        }
        [g_window makeFirstResponder:g_view];
        g_view.needsDisplay = YES;
    });
}

void sw_hide(void) {
    on_main(^{ hide_window(); });
}

void sw_invalidate(void) {
    on_main(^{ g_view.needsDisplay = YES; });
}

/* LUI_ACT_DRAG: moves the window with the press that asked for it, while the button is still down. */
void sw_begin_drag(void) {
    on_main(^{
        NSEvent *down = g_last_down;
        if (g_window && down && ([NSEvent pressedMouseButtons] & 1)) [g_window performWindowDragWithEvent:down];
    });
}

void sw_copy_text(const char *text) {
    NSString *s = text ? [NSString stringWithUTF8String:text] : nil;
    if (!s.length) return;
    on_main(^{
        [[NSPasteboard generalPasteboard] clearContents];
        [[NSPasteboard generalPasteboard] setString:s forType:NSPasteboardTypeString];
        sw_log(@"ui: copied the last error");
    });
}

int sw_take_close(void) {
    int one = 1;
    return atomic_compare_exchange_strong(&g_close, &one, 0) ? 1 : 0;
}

int sw_take_reopen(void) {
    return atomic_exchange(&g_reopen, 0) ? 1 : 0;
}

/* The next stella:// link Launch Services opened this launcher with (malloc'd; the caller frees), or NULL. */
char *sw_take_link(void) {
    if (!g_links) return NULL;
    NSString *s = nil;
    @synchronized(g_links) {
        if (g_links.count) {
            s = g_links[0];
            [g_links removeObjectAtIndex:0];
        }
    }
    return s ? strdup(s.UTF8String) : NULL;
}

/* A candidate opened by Launch Services: run AppKit just long enough to receive the launch's open-URL
 * events, without the worker. Main thread only. */
void sw_collect_launch_events(double seconds) {
    if (g_display != 1 || ![NSThread isMainThread]) return;
    @autoreleasepool {
        if (!g_launched) [NSApp finishLaunching];
        NSDate *until = [NSDate dateWithTimeIntervalSinceNow:seconds];
        NSDate *quiet = [NSDate dateWithTimeIntervalSinceNow:0.25];
        while ([until timeIntervalSinceNow] > 0) {
            NSEvent *e = [NSApp nextEventMatchingMask:NSEventMaskAny untilDate:[NSDate dateWithTimeIntervalSinceNow:0.05] inMode:NSDefaultRunLoopMode dequeue:YES];
            if (e) [NSApp sendEvent:e];
            if (g_launched && [quiet timeIntervalSinceNow] <= 0) break;
        }
    }
}

/* ---- The update hold window: Stella's last frame where its window was, while it restarts ---- */

static NSWindow *g_hold;
static atomic_int g_hold_generation;

static void hold_close(void) {
    [g_hold orderOut:nil];
    g_hold = nil;
}

static CAGradientLayer *shimmer_mask(CGRect bounds) {
    CAGradientLayer *mask = [CAGradientLayer layer];
    mask.frame = bounds;
    mask.startPoint = CGPointMake(0, 0.5);
    mask.endPoint = CGPointMake(1, 0.5);
    id dim = (__bridge id)[NSColor colorWithWhite:1 alpha:0.45].CGColor;
    mask.colors = @[ dim, (__bridge id)[NSColor whiteColor].CGColor, dim ];
    mask.locations = @[ @-0.3, @-0.15, @0 ];
    CABasicAnimation *sweep = [CABasicAnimation animationWithKeyPath:@"locations"];
    sweep.fromValue = @[ @-0.3, @-0.15, @0 ];
    sweep.toValue = @[ @1, @1.15, @1.3 ];
    sweep.duration = 1.8;
    sweep.repeatCount = HUGE_VALF;
    [mask addAnimation:sweep forKey:@"shimmer"];
    return mask;
}

static NSView *hold_content(NSImage *picture, NSString *markPath, NSString *label, NSSize size, double since_ms, BOOL dark) {
    NSView *root = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, size.width, size.height)];
    root.wantsLayer = YES;
    root.layer.cornerRadius = 10;
    root.layer.masksToBounds = YES;

    NSImageView *image = [[NSImageView alloc] initWithFrame:root.bounds];
    image.image = picture;
    image.imageScaling = NSImageScaleAxesIndependently;
    image.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    [root addSubview:image];

    NSColor *fg = dark ? [NSColor colorWithSRGBRed:0.961 green:0.961 blue:0.969 alpha:1] : [NSColor colorWithSRGBRed:0.114 green:0.114 blue:0.122 alpha:1];
    NSTextField *text = [NSTextField labelWithString:label];
    text.font = [NSFont systemFontOfSize:13 weight:NSFontWeightSemibold];
    text.textColor = fg;
    [text sizeToFit];

    CGFloat markSize = 34, gap = 12;
    CGFloat width = MAX(markSize, text.frame.size.width);
    CGFloat height = markSize + gap + text.frame.size.height;
    NSView *group = [[NSView alloc] initWithFrame:NSMakeRect((size.width - width) / 2, (size.height - height) / 2, width, height)];
    group.wantsLayer = YES;
    group.alphaValue = 0;
    NSImage *markImage = markPath.length ? [[NSImage alloc] initWithContentsOfFile:markPath] : nil;
    if (markImage) {
        NSImageView *mark = [[NSImageView alloc] initWithFrame:NSMakeRect((width - markSize) / 2, height - markSize, markSize, markSize)];
        mark.image = markImage;
        mark.imageScaling = NSImageScaleProportionallyUpOrDown;
        [group addSubview:mark];
    }
    NSView *shimmer = [[NSView alloc] initWithFrame:NSMakeRect((width - text.frame.size.width) / 2, 0, text.frame.size.width, text.frame.size.height)];
    shimmer.wantsLayer = YES;
    [text setFrameOrigin:NSZeroPoint];
    [shimmer addSubview:text];
    shimmer.layer.mask = shimmer_mask(shimmer.bounds);
    [group addSubview:shimmer];
    [root addSubview:group];

    double delay = MAX(0, (since_ms / 1000.0 + 0.7) - [[NSDate date] timeIntervalSince1970]);
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(delay * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        [NSAnimationContext runAnimationGroup:^(NSAnimationContext *context) {
            context.duration = 0.35;
            context.timingFunction = [CAMediaTimingFunction functionWithControlPoints:0.2:0.8:0.2:1];
            group.animator.alphaValue = 1;
        } completionHandler:nil];
    });
    return root;
}

/* Shows the hold window (frame in screen points from the top-left of the primary screen) and gives up after
 * limit seconds; returns its generation (> 0), or 0 without a window server. */
int sw_hold_show(const char *image, const char *mark, const char *label, double x, double y, double w, double h, double since_ms, int dark, double limit) {
    if (g_display != 1 || !image || w <= 0 || h <= 0) return 0;
    NSString *imagePath = [NSString stringWithUTF8String:image];
    NSString *markPath = mark ? [NSString stringWithUTF8String:mark] : @"";
    NSString *text = label && *label ? [NSString stringWithUTF8String:label] : @"Updating Stella";
    if (!imagePath || !text) return 0;
    int generation = atomic_fetch_add(&g_hold_generation, 1) + 1;
    on_main(^{
        if (generation != atomic_load(&g_hold_generation)) return;
        hold_close();
        NSImage *picture = [[NSImage alloc] initWithContentsOfFile:imagePath];
        NSScreen *primary = [NSScreen screens].firstObject;
        if (!picture || !primary) {
            sw_log([NSString stringWithFormat:@"supervisor: the hold window has nothing to show (%@)", imagePath]);
            return;
        }
        NSRect rect = NSMakeRect(x, NSMaxY(primary.frame) - (y + h), w, h);
        NSWindow *win = [[NSWindow alloc] initWithContentRect:rect styleMask:NSWindowStyleMaskBorderless backing:NSBackingStoreBuffered defer:NO];
        win.opaque = NO;
        win.backgroundColor = [NSColor clearColor];
        win.hasShadow = YES;
        win.releasedWhenClosed = NO;
        win.ignoresMouseEvents = YES;
        win.contentView = hold_content(picture, markPath, text, rect.size, since_ms, dark != 0);
        [win orderFrontRegardless];
        g_hold = win;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(limit * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
            if (generation == atomic_load(&g_hold_generation)) hold_close();
        });
    });
    return generation;
}

/* Ends the hold window after delay seconds, unless a newer one was shown since. */
void sw_hold_hide(int generation, double delay) {
    if (g_display != 1) return;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(MAX(0, delay) * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        if (generation == atomic_load(&g_hold_generation)) hold_close();
    });
}