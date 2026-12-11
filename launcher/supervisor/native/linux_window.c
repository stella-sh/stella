/* The launcher's 380x460 window on Linux: GTK 3 hosts it, Cairo and Pango (with the bundled faces handed to
 * fontconfig) paint it, and launcher/common/launcher_ui.c lays it out and draws it. The supervisor (Rust, on a
 * worker thread) sets the window's state and reads its actions under sw_lock; GTK runs on the main thread, and
 * every lui_* call made here holds the same lock. The worker reaches GTK only through g_idle_add. */
#define _GNU_SOURCE
#include <errno.h>
#include <fontconfig/fontconfig.h>
#include <gtk/gtk.h>
#include <pango/pangocairo.h>
#include <pango/pangofc-fontmap.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <unistd.h>

#include "launcher_ui.h"

#ifndef LAUNCHER_FONTS
#error "LAUNCHER_FONTS must name launcher/common/fonts (build.rs defines it)"
#endif

#define FONT_INCBIN(sym, file)                                                                                        \
    __asm__(".section .rodata\n"                                                                                       \
            ".global " #sym "\n"                                                                                       \
            ".balign 16\n" #sym ":\n"                                                                                  \
            ".incbin \"" LAUNCHER_FONTS "/" file "\"\n"                                                                \
            ".global " #sym "_end\n" #sym "_end:\n"                                                                    \
            ".previous\n");                                                                                            \
    extern const unsigned char sym[], sym##_end[];
FONT_INCBIN(sw_font_display_600, "stella-display-600.ttf")
FONT_INCBIN(sw_font_text_400, "stella-text-400.ttf")
FONT_INCBIN(sw_font_text_500, "stella-text-500.ttf")
FONT_INCBIN(sw_font_text_600, "stella-text-600.ttf")
FONT_INCBIN(sw_font_text_650, "stella-text-650.ttf")

static struct {
    int display;                /* gtk_init_check succeeded */
    GMutex lock;                /* guards every lui_* call */
    Lui *lui;
    GtkWidget *window, *area;
    guint tick_id;
    int tick_wanted;
    gint invalidate_queued;     /* one pending redraw idle at a time */
    GSettings *interface_settings;
    /* The last primary press, for a move drag the supervisor asks for after the press was handled. */
    int pressed;
    guint press_button;
    double press_x_root, press_y_root;
    guint32 press_time;
} W;

static PangoFontDescription *g_font_desc[LUI_FONT_COUNT];
static PangoContext *g_pango;

static void sw_log(const char *fmt, const char *arg) {
    fprintf(stderr, "stella-launcher: ui: ");
    fprintf(stderr, fmt, arg);
    fputc('\n', stderr);
}

/* ---- fonts ---- */

/* fontconfig takes fonts by path: each embedded face goes into a memfd that stays open, named /proc/self/fd/N. */
static void fonts_load(void) {
    static const struct {
        const unsigned char *start, *end;
    } faces[] = {{sw_font_display_600, sw_font_display_600_end}, {sw_font_text_400, sw_font_text_400_end},
                 {sw_font_text_500, sw_font_text_500_end},       {sw_font_text_600, sw_font_text_600_end},
                 {sw_font_text_650, sw_font_text_650_end}};
    static const char *const families[LUI_FONT_COUNT] = {"Stella Display",  "Stella Text 400", "Stella Text 500",
                                                         "Stella Text 600", "Stella Text 650", "monospace"};
    size_t i;
    for (i = 0; i < sizeof(faces) / sizeof(faces[0]); i++) {
        size_t size = (size_t)(faces[i].end - faces[i].start);
        int fd = (int)syscall(SYS_memfd_create, "stella-launcher-font", 1u /* MFD_CLOEXEC */);
        char path[64];
        if (fd < 0 || write(fd, faces[i].start, size) != (ssize_t)size) {
            sw_log("could not stage a font (%s)", strerror(errno));
            if (fd >= 0) close(fd);
            continue;
        }
        snprintf(path, sizeof(path), "/proc/self/fd/%d", fd);
        if (!FcConfigAppFontAddFile(NULL, (const FcChar8 *)path)) sw_log("fontconfig refused %s", path);
    }
    pango_fc_font_map_config_changed(PANGO_FC_FONT_MAP(pango_cairo_font_map_get_default()));
    /* Set the family directly: parsing "Stella Text 400" would read 400 as a size. */
    for (i = 0; i < LUI_FONT_COUNT; i++) {
        g_font_desc[i] = pango_font_description_new();
        pango_font_description_set_family_static(g_font_desc[i], families[i]);
    }
    g_pango = pango_font_map_create_context(pango_cairo_font_map_get_default());
    pango_context_set_round_glyph_positions(g_pango, FALSE);
}

static void font_options(void) {
    GdkScreen *screen = gdk_screen_get_default();
    const cairo_font_options_t *from = screen ? gdk_screen_get_font_options(screen) : NULL;
    cairo_font_options_t *options = from ? cairo_font_options_copy(from) : cairo_font_options_create();
    cairo_font_options_set_hint_metrics(options, CAIRO_HINT_METRICS_OFF);
    pango_cairo_context_set_font_options(g_pango, options);
    cairo_font_options_destroy(options);
}

static PangoLayout *text_layout(const LuiTextStyle *s, const char *text, int len) {
    PangoLayout *layout = pango_layout_new(g_pango);
    PangoFontDescription *desc = pango_font_description_copy_static(g_font_desc[s->font]);
    PangoAttrList *attrs = pango_attr_list_new();
    pango_font_description_set_absolute_size(desc, s->size * PANGO_SCALE);
    pango_layout_set_font_description(layout, desc);
    pango_font_description_free(desc);
    if (s->tracking != 0)
        pango_attr_list_insert(attrs, pango_attr_letter_spacing_new(
                                          (int)(s->tracking * PANGO_SCALE + (s->tracking < 0 ? -0.5f : 0.5f))));
    if (s->tabular) pango_attr_list_insert(attrs, pango_attr_font_features_new("tnum"));
    pango_layout_set_attributes(layout, attrs);
    pango_attr_list_unref(attrs);
    pango_layout_set_text(layout, text, len);
    return layout;
}

/* ---- the painter ---- */

static void cr_color(cairo_t *cr, LuiColor c) { cairo_set_source_rgba(cr, c.r, c.g, c.b, c.a); }

static void cr_round_rect(cairo_t *cr, float x, float y, float w, float h, float r) {
    if (r > w / 2) r = w / 2;
    if (r > h / 2) r = h / 2;
    if (r <= 0) {
        cairo_rectangle(cr, x, y, w, h);
        return;
    }
    cairo_new_sub_path(cr);
    cairo_arc(cr, x + w - r, y + r, r, -G_PI / 2, 0);
    cairo_arc(cr, x + w - r, y + h - r, r, 0, G_PI / 2);
    cairo_arc(cr, x + r, y + h - r, r, G_PI / 2, G_PI);
    cairo_arc(cr, x + r, y + r, r, G_PI, 3 * G_PI / 2);
    cairo_close_path(cr);
}

static void cr_path(cairo_t *cr, const LuiPathOp *ops, int count) {
    int i;
    cairo_new_path(cr);
    for (i = 0; i < count; i++) {
        const LuiPathOp *o = &ops[i];
        switch (o->verb) {
        case LUI_PATH_MOVE: cairo_move_to(cr, o->x, o->y); break;
        case LUI_PATH_LINE: cairo_line_to(cr, o->x, o->y); break;
        case LUI_PATH_CUBIC: cairo_curve_to(cr, o->x1, o->y1, o->x2, o->y2, o->x, o->y); break;
        case LUI_PATH_CLOSE: cairo_close_path(cr); break;
        }
    }
}

static void p_fill_rect(void *ctx, float x, float y, float w, float h, float radius, LuiColor c) {
    cairo_t *cr = ctx;
    if (c.a <= 0 || w <= 0 || h <= 0) return;
    cr_round_rect(cr, x, y, w, h, radius);
    cr_color(cr, c);
    cairo_fill(cr);
}

static void p_stroke_rect(void *ctx, float x, float y, float w, float h, float radius, float width, LuiColor c) {
    cairo_t *cr = ctx;
    if (c.a <= 0) return;
    cr_round_rect(cr, x, y, w, h, radius);
    cr_color(cr, c);
    cairo_set_line_width(cr, width);
    cairo_stroke(cr);
}

static void p_fill_path(void *ctx, const LuiPathOp *ops, int count, const LuiPaint *paint) {
    cairo_t *cr = ctx;
    cairo_pattern_t *pattern = NULL;
    int i;
    cr_path(cr, ops, count);
    cairo_set_fill_rule(cr, CAIRO_FILL_RULE_WINDING);
    if (paint->kind == LUI_PAINT_SOLID) {
        cr_color(cr, paint->color);
    } else {
        pattern = paint->kind == LUI_PAINT_LINEAR
                      ? cairo_pattern_create_linear(paint->x1, paint->y1, paint->x2, paint->y2)
                      : cairo_pattern_create_radial(paint->x1, paint->y1, 0, paint->x1, paint->y1, paint->r);
        for (i = 0; i < paint->stop_count; i++) {
            LuiColor c = paint->stops[i].color;
            cairo_pattern_add_color_stop_rgba(pattern, paint->stops[i].offset, c.r, c.g, c.b, c.a);
        }
        cairo_set_source(cr, pattern);
    }
    cairo_fill(cr);
    if (pattern) cairo_pattern_destroy(pattern);
}

static void p_stroke_path(void *ctx, const LuiPathOp *ops, int count, float width, LuiColor c) {
    cairo_t *cr = ctx;
    if (c.a <= 0) return;
    cr_path(cr, ops, count);
    cr_color(cr, c);
    cairo_set_line_width(cr, width);
    cairo_set_line_cap(cr, CAIRO_LINE_CAP_ROUND);
    cairo_set_line_join(cr, CAIRO_LINE_JOIN_ROUND);
    cairo_stroke(cr);
}

static void p_metrics(void *ctx, const LuiTextStyle *s, float *ascent, float *descent) {
    PangoFontDescription *desc = pango_font_description_copy_static(g_font_desc[s->font]);
    PangoFontMetrics *m;
    (void)ctx;
    pango_font_description_set_absolute_size(desc, s->size * PANGO_SCALE);
    m = pango_context_get_metrics(g_pango, desc, NULL);
    *ascent = (float)pango_font_metrics_get_ascent(m) / PANGO_SCALE;
    *descent = (float)pango_font_metrics_get_descent(m) / PANGO_SCALE;
    pango_font_metrics_unref(m);
    pango_font_description_free(desc);
}

static float p_measure(void *ctx, const LuiTextStyle *s, const char *text, int len) {
    PangoLayout *layout = text_layout(s, text, len);
    PangoRectangle logical;
    (void)ctx;
    pango_layout_get_extents(layout, NULL, &logical);
    g_object_unref(layout);
    return (float)logical.width / PANGO_SCALE;
}

static void p_draw_text(void *ctx, const LuiTextStyle *s, float x, float y, LuiColor c, const char *text, int len) {
    cairo_t *cr = ctx;
    PangoLayout *layout = text_layout(s, text, len);
    cr_color(cr, c);
    cairo_move_to(cr, x, y - (float)pango_layout_get_baseline(layout) / PANGO_SCALE);
    pango_cairo_show_layout(cr, layout);
    g_object_unref(layout);
}

static void p_push_clip(void *ctx, float x, float y, float w, float h) {
    cairo_t *cr = ctx;
    cairo_save(cr);
    cairo_rectangle(cr, x, y, w, h);
    cairo_clip(cr);
}

static void p_pop_clip(void *ctx) { cairo_restore((cairo_t *)ctx); }

static double now(void) { return (double)g_get_monotonic_time() / 1e6; }

/* ---- drawing and animation (main thread) ---- */

static void redraw(void) {
    if (W.area) gtk_widget_queue_draw(W.area);
}

static gboolean on_tick(GtkWidget *widget, GdkFrameClock *clock, gpointer data) {
    (void)clock, (void)data;
    if (!W.tick_wanted) {
        W.tick_id = 0;
        return G_SOURCE_REMOVE;
    }
    gtk_widget_queue_draw(widget);
    return G_SOURCE_CONTINUE;
}

static gboolean on_draw(GtkWidget *widget, cairo_t *cr, gpointer data) {
    LuiPainter painter = {cr,         p_fill_rect, p_stroke_rect, p_fill_path, p_stroke_path, p_metrics,
                          p_measure,  p_draw_text, p_push_clip,   p_pop_clip};
    int more;
    (void)data;
    pango_cairo_update_context(cr, g_pango);
    g_mutex_lock(&W.lock);
    more = lui_paint(W.lui, &painter, now());
    g_mutex_unlock(&W.lock);
    W.tick_wanted = more;
    if (more && !W.tick_id) W.tick_id = gtk_widget_add_tick_callback(widget, on_tick, NULL, NULL);
    return TRUE;
}

/* ---- input (main thread): the supervisor reads the actions this queues ---- */

static void after_input(void) {
    int dirty;
    g_mutex_lock(&W.lock);
    dirty = lui_dirty(W.lui);
    g_mutex_unlock(&W.lock);
    if (dirty) redraw();
}

static gboolean on_motion(GtkWidget *w, GdkEventMotion *e, gpointer data) {
    (void)w, (void)data;
    g_mutex_lock(&W.lock);
    lui_pointer_move(W.lui, (float)e->x, (float)e->y, now());
    g_mutex_unlock(&W.lock);
    after_input();
    return TRUE;
}

static gboolean on_leave(GtkWidget *w, GdkEventCrossing *e, gpointer data) {
    (void)w, (void)data;
    /* A grab (the move drag) or a child window isn't the pointer leaving. */
    if (e->mode != GDK_CROSSING_NORMAL && e->mode != GDK_CROSSING_UNGRAB) return TRUE;
    g_mutex_lock(&W.lock);
    lui_pointer_leave(W.lui, now());
    g_mutex_unlock(&W.lock);
    after_input();
    return TRUE;
}

static gboolean on_button(GtkWidget *w, GdkEventButton *e, gpointer data) {
    (void)data;
    if (e->button != 1 || e->type == GDK_2BUTTON_PRESS || e->type == GDK_3BUTTON_PRESS) return TRUE;
    gtk_widget_grab_focus(w);
    if (e->type == GDK_BUTTON_PRESS) {
        W.pressed = 1;
        W.press_button = e->button;
        W.press_x_root = e->x_root;
        W.press_y_root = e->y_root;
        W.press_time = e->time;
    } else {
        W.pressed = 0;
    }
    g_mutex_lock(&W.lock);
    if (e->type == GDK_BUTTON_PRESS) lui_pointer_down(W.lui, (float)e->x, (float)e->y, now());
    else lui_pointer_up(W.lui, (float)e->x, (float)e->y, now());
    g_mutex_unlock(&W.lock);
    after_input();
    return TRUE;
}

static gboolean on_scroll(GtkWidget *w, GdkEventScroll *e, gpointer data) {
    double dy = 0;
    (void)w, (void)data;
    if (e->direction == GDK_SCROLL_SMOOTH) {
        double dx;
        gdk_event_get_scroll_deltas((GdkEvent *)e, &dx, &dy);
        dy *= 40;
    } else if (e->direction == GDK_SCROLL_UP) {
        dy = -40;
    } else if (e->direction == GDK_SCROLL_DOWN) {
        dy = 40;
    }
    if (dy != 0) {
        g_mutex_lock(&W.lock);
        lui_scroll(W.lui, (float)e->x, (float)e->y, (float)dy, now());
        g_mutex_unlock(&W.lock);
    }
    after_input();
    return TRUE;
}

static gboolean on_key(GtkWidget *w, GdkEventKey *e, gpointer data) {
    int shift = (e->state & GDK_SHIFT_MASK) != 0, ctrl = (e->state & GDK_CONTROL_MASK) != 0;
    LuiKey key;
    (void)w, (void)data;
    switch (e->keyval) {
    case GDK_KEY_Return:
    case GDK_KEY_KP_Enter: key = LUI_KEY_ENTER; break;
    case GDK_KEY_space: key = LUI_KEY_SPACE; break;
    case GDK_KEY_Escape: key = LUI_KEY_ESCAPE; break;
    case GDK_KEY_Tab: key = LUI_KEY_TAB; break;
    case GDK_KEY_ISO_Left_Tab:
        key = LUI_KEY_TAB;
        shift = 1;
        break;
    case GDK_KEY_c:
    case GDK_KEY_C:
        if (!ctrl) return FALSE;
        key = LUI_KEY_COPY;
        break;
    default: return FALSE;
    }
    g_mutex_lock(&W.lock);
    lui_key(W.lui, key, shift, now());
    g_mutex_unlock(&W.lock);
    after_input();
    return TRUE;
}

/* The compositor's close (a keybinding, a taskbar) hides the window, as its own close button does while Stella
 * runs; the window never destroys itself. The launcher takes it (sw_take_close) as the close button's action, so
 * a failure shown in it is answered with Quit rather than waiting on a window nobody can see. */
static volatile gint close_requested;
static gboolean on_delete(GtkWidget *w, GdkEvent *e, gpointer data) {
    (void)e, (void)data;
    W.pressed = 0;
    gtk_widget_hide(w);
    g_atomic_int_set(&close_requested, 1);
    return TRUE;
}

int sw_take_close(void) { return g_atomic_int_compare_and_exchange(&close_requested, 1, 0); }

/* ---- the GTK theme (light or dark) ---- */

static int prefers_dark(void) {
    GtkSettings *settings = gtk_settings_get_default();
    GSettingsSchemaSource *source = g_settings_schema_source_get_default();
    GSettingsSchema *schema =
        source ? g_settings_schema_source_lookup(source, "org.gnome.desktop.interface", TRUE) : NULL;
    gboolean prefer_dark = FALSE;
    char *theme = NULL;
    const char *env_theme = getenv("GTK_THEME");
    int dark;
    if (settings) g_object_get(settings, "gtk-application-prefer-dark-theme", &prefer_dark, "gtk-theme-name", &theme, NULL);
    dark = prefer_dark || (theme && g_str_has_suffix(theme, "-dark")) ||
           (env_theme && g_str_has_suffix(env_theme, ":dark"));
    if (schema && g_settings_schema_has_key(schema, "color-scheme")) {
        GSettings *gs = W.interface_settings ? g_object_ref(W.interface_settings)
                                             : g_settings_new("org.gnome.desktop.interface");
        char *scheme = g_settings_get_string(gs, "color-scheme");
        if (!strcmp(scheme, "prefer-dark")) dark = 1;
        else if (!strcmp(scheme, "prefer-light")) dark = 0;
        g_free(scheme);
        g_object_unref(gs);
    }
    if (schema) g_settings_schema_unref(schema);
    g_free(theme);
    return dark;
}

static void theme_changed(void) {
    int dark = prefers_dark();
    g_mutex_lock(&W.lock);
    lui_set_dark(W.lui, dark);
    g_mutex_unlock(&W.lock);
    redraw();
}

static void on_theme_notify(GObject *object, GParamSpec *spec, gpointer data) {
    (void)object, (void)spec, (void)data;
    theme_changed();
}

static void on_scheme_changed(GSettings *settings, gchar *key, gpointer data) {
    (void)settings, (void)key, (void)data;
    theme_changed();
}

/* ---- the window (built on the main thread, on the first idle after sw_init) ---- */

static gboolean build_cb(gpointer data) {
    GSettingsSchemaSource *source = g_settings_schema_source_get_default();
    GSettingsSchema *schema =
        source ? g_settings_schema_source_lookup(source, "org.gnome.desktop.interface", TRUE) : NULL;
    GtkSettings *settings = gtk_settings_get_default();
    (void)data;
    if (W.window) return G_SOURCE_REMOVE;

    fonts_load();
    font_options();
    if (schema && g_settings_schema_has_key(schema, "color-scheme")) {
        W.interface_settings = g_settings_new("org.gnome.desktop.interface");
        g_signal_connect(W.interface_settings, "changed::color-scheme", G_CALLBACK(on_scheme_changed), NULL);
    }
    if (schema) g_settings_schema_unref(schema);
    {
        int dark = prefers_dark();
        g_mutex_lock(&W.lock);
        lui_set_dark(W.lui, dark);
        g_mutex_unlock(&W.lock);
    }

    W.window = gtk_window_new(GTK_WINDOW_TOPLEVEL);
    gtk_window_set_title(GTK_WINDOW(W.window), "Stella");
    gtk_window_set_default_size(GTK_WINDOW(W.window), LUI_WIDTH, LUI_HEIGHT);
    gtk_window_set_resizable(GTK_WINDOW(W.window), FALSE);
    gtk_window_set_decorated(GTK_WINDOW(W.window), FALSE);
    gtk_window_set_position(GTK_WINDOW(W.window), GTK_WIN_POS_CENTER);
    g_signal_connect(W.window, "delete-event", G_CALLBACK(on_delete), NULL);

    W.area = gtk_drawing_area_new();
    gtk_widget_set_size_request(W.area, LUI_WIDTH, LUI_HEIGHT);
    gtk_widget_set_can_focus(W.area, TRUE);
    gtk_widget_add_events(W.area, GDK_POINTER_MOTION_MASK | GDK_BUTTON_PRESS_MASK | GDK_BUTTON_RELEASE_MASK |
                                      GDK_LEAVE_NOTIFY_MASK | GDK_SCROLL_MASK | GDK_SMOOTH_SCROLL_MASK |
                                      GDK_KEY_PRESS_MASK);
    g_signal_connect(W.area, "draw", G_CALLBACK(on_draw), NULL);
    g_signal_connect(W.area, "motion-notify-event", G_CALLBACK(on_motion), NULL);
    g_signal_connect(W.area, "leave-notify-event", G_CALLBACK(on_leave), NULL);
    g_signal_connect(W.area, "button-press-event", G_CALLBACK(on_button), NULL);
    g_signal_connect(W.area, "button-release-event", G_CALLBACK(on_button), NULL);
    g_signal_connect(W.area, "scroll-event", G_CALLBACK(on_scroll), NULL);
    g_signal_connect(W.area, "key-press-event", G_CALLBACK(on_key), NULL);
    gtk_container_add(GTK_CONTAINER(W.window), W.area);
    gtk_widget_show(W.area);
    gtk_widget_grab_focus(W.area);

    if (settings) {
        g_signal_connect(settings, "notify::gtk-theme-name", G_CALLBACK(on_theme_notify), NULL);
        g_signal_connect(settings, "notify::gtk-application-prefer-dark-theme", G_CALLBACK(on_theme_notify), NULL);
    }
    return G_SOURCE_REMOVE;
}

/* A quiet relaunch (1 behind, 2 minimized, 3 hidden; 0 none): an unattended update restart, so nothing comes
 * forward: a window that must open maps without the focus, minimized for 2, and not at all for 3. */
static volatile gint quiet_mode;
void sw_set_quiet(int mode) { g_atomic_int_set(&quiet_mode, mode); }

static gboolean show_cb(gpointer data) {
    int focus = GPOINTER_TO_INT(data), quiet = g_atomic_int_get(&quiet_mode);
    if (!W.window) return G_SOURCE_REMOVE;
    if (quiet == 3) return G_SOURCE_REMOVE;
    if (quiet) {
        if (!gtk_widget_get_visible(W.window)) {
            gtk_window_set_focus_on_map(GTK_WINDOW(W.window), FALSE);
            if (quiet == 2) gtk_window_iconify(GTK_WINDOW(W.window));
            gtk_widget_show(W.window);
            gtk_window_set_focus_on_map(GTK_WINDOW(W.window), TRUE);
        }
    } else if (focus) {
        gtk_window_set_focus_on_map(GTK_WINDOW(W.window), TRUE);
        gtk_window_present(GTK_WINDOW(W.window));
    } else if (!gtk_widget_get_visible(W.window)) {
        /* Progress shows without taking focus from what the user is doing. */
        gtk_window_set_focus_on_map(GTK_WINDOW(W.window), FALSE);
        gtk_widget_show(W.window);
        gtk_window_set_focus_on_map(GTK_WINDOW(W.window), TRUE);
    }
    redraw();
    return G_SOURCE_REMOVE;
}

static gboolean hide_cb(gpointer data) {
    (void)data;
    if (!W.window) return G_SOURCE_REMOVE;
    W.pressed = 0;
    gtk_widget_hide(W.window);
    return G_SOURCE_REMOVE;
}

static gboolean invalidate_cb(gpointer data) {
    (void)data;
    g_atomic_int_set(&W.invalidate_queued, 0);
    redraw();
    return G_SOURCE_REMOVE;
}

static gboolean drag_cb(gpointer data) {
    (void)data;
    /* The supervisor answers the drag action after the press was handled: move only while the button is
     * still down (on Wayland the compositor needs the live implicit grab). */
    if (!W.window || !W.pressed || !gtk_widget_get_visible(W.window)) return G_SOURCE_REMOVE;
    W.pressed = 0;
    gtk_window_begin_move_drag(GTK_WINDOW(W.window), (int)W.press_button, (int)W.press_x_root,
                               (int)W.press_y_root, W.press_time);
    return G_SOURCE_REMOVE;
}

static gboolean copy_cb(gpointer data) {
    char *text = data;
    gtk_clipboard_set_text(gtk_clipboard_get(GDK_SELECTION_CLIPBOARD), text, -1);
    gtk_clipboard_store(gtk_clipboard_get(GDK_SELECTION_CLIPBOARD));
    g_free(text);
    return G_SOURCE_REMOVE;
}

/* ---- the interface the supervisor calls (src/platform/linux.rs) ---- */

/* Main thread, before sw_run. 1 with a display (X11 or Wayland), 0 without. */
int sw_open_display(void) {
    int gl_unset;
    g_set_prgname("stella");
    /* The window draws with cairo alone: without this, GDK on X11 loads the GL driver (Mesa: gallium, LLVM) at
     * startup just to pick visuals. GDK reads it once, so Stella's own processes don't inherit it. */
    gl_unset = !getenv("GDK_GL");
    if (gl_unset) setenv("GDK_GL", "disable", 1);
    W.display = gtk_init_check(NULL, NULL) ? 1 : 0;
    if (gl_unset) unsetenv("GDK_GL");
    if (!W.display) return 0;
    g_set_application_name("Stella");
    gtk_window_set_default_icon_name("stella");
    return 1;
}

/* Any thread. Takes the window's Lui (made by lui_new) and builds the window on the GTK thread. */
int sw_init(Lui *ui) {
    if (!W.display || !ui) return 0;
    g_mutex_lock(&W.lock);
    if (W.lui) {
        g_mutex_unlock(&W.lock);
        return W.lui == ui;
    }
    W.lui = ui;
    g_mutex_unlock(&W.lock);
    g_idle_add_full(G_PRIORITY_DEFAULT, build_cb, NULL, NULL);
    return 1;
}

/* Main thread: runs GTK until the process exits. */
void sw_run(void) {
    if (W.display) gtk_main();
}

/* The rest are safe from any thread: they hand the work to the GTK thread, in the order they were called. */
void sw_show(int focus) {
    if (W.display) g_idle_add_full(G_PRIORITY_DEFAULT, show_cb, GINT_TO_POINTER(focus ? 1 : 0), NULL);
}

void sw_hide(void) {
    if (W.display) g_idle_add_full(G_PRIORITY_DEFAULT, hide_cb, NULL, NULL);
}

void sw_invalidate(void) {
    if (!W.display) return;
    if (g_atomic_int_compare_and_exchange(&W.invalidate_queued, 0, 1))
        g_idle_add_full(G_PRIORITY_DEFAULT, invalidate_cb, NULL, NULL);
}

void sw_lock(void) { g_mutex_lock(&W.lock); }

void sw_unlock(void) { g_mutex_unlock(&W.lock); }

void sw_begin_drag(void) {
    if (W.display) g_idle_add_full(G_PRIORITY_DEFAULT, drag_cb, NULL, NULL);
}

void sw_copy_text(const char *text) {
    if (W.display && text) g_idle_add_full(G_PRIORITY_DEFAULT, copy_cb, g_strdup(text), NULL);
}