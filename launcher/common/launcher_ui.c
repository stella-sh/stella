#include "launcher_ui.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "launcher_mark.h"

#define WF ((float)LUI_WIDTH)
#define HF ((float)LUI_HEIGHT)
#define MAX_TARGETS 256
#define FILE_ID 100
#define MAX_FILES 200
#define MAX_IDS (FILE_ID + MAX_FILES + 1)
#define MAX_ACTIONS 16
#define TRACKING (-0.005f * 13.0f)

enum {
    T_START = 1,
    T_RETRY,
    T_SHUTDOWN,
    T_RECOVER,
    T_DETAILS,
    T_OPEN_SETTINGS,
    T_CLOSE,
    T_BACK,
    T_OPEN_LOGS,
    T_RETURN,
    T_REINSTALL,
    T_COPY,
    T_ACCEPT,
    T_SAFE,
    T_LOG_AREA
};

enum { V_HOME, V_SETTINGS, V_CHANGES, V_COUNT };
enum { R_NONE = -1, R_ROWS, R_LOG, R_FILES, R_COUNT };

typedef struct {
    float x, y, w, h;
} Rect;

typedef struct {
    int id;
    Rect r;
    float radius;
    int enabled;
    int button;
    int region;
} Target;

typedef struct {
    float from, to;
    double start;
    float dur;
    const float *curve;
} Anim;

typedef struct {
    LuiColor bg, fg, muted, faint, hairline, ghost, ghost_hover, primary_bg, primary_fg, primary_hover, danger, danger_ghost;
} Palette;

typedef struct {
    int start, len;
} Line;

typedef struct {
    const char *src;
    unsigned version;
    float width;
    int count;
    Line lines[8];
    char *tail;
} Wrap;

typedef struct {
    LuiPathOp *ops;
    int count;
} Shape;

typedef struct {
    LuiFont font;
    float size, ascent, descent;
} MetricsEntry;

struct Lui {
    LuiPlatform platform;
    Palette pal;
    int dark;

    LuiPhase phase;
    char *status, *reason, *title, *version, *log, *reason_flat;
    double progress, progress_to;
    int offer_recovery, can_repair, has_known_good;
    int change_count, more_changes;
    char **paths, **kinds;
    char **dir_shown;
    unsigned state_version;

    int settings_open, confirming;
    LuiPhase last_phase;
    double step_from, step_to, step_at, shown, next_tick;
    int percent;
    Anim bar;
    Anim view[V_COUNT], view_shift[V_COUNT];
    Anim panel[5], panel_shift[5];
    Anim reason_fade;
    Anim hover[MAX_IDS], press[MAX_IDS];

    Target targets[MAX_TARGETS];
    int target_count;
    float px, py;
    int pointer_in, hovered, pressed, focused, focus_visible;

    float scroll[R_COUNT], scroll_max[R_COUNT];
    Rect scroll_view[R_COUNT];

    LuiAction actions[MAX_ACTIONS];
    int action_head, action_count;
    int dirty;

    Wrap reason_wrap, title_wrap, text_wrap, note_wrap;
    Line *log_lines;
    int log_line_count;
    unsigned log_version;
    MetricsEntry metrics[24];
    int metrics_count;

    Shape mark_body, mark_eye_left, mark_eye_right;
    LuiPathOp scratch[512];
};

static float clampf(float v, float lo, float hi) { return v < lo ? lo : v > hi ? hi : v; }
static float maxf(float a, float b) { return a > b ? a : b; }
static float minf(float a, float b) { return a < b ? a : b; }

static char *dup_str(const char *s) {
    size_t n = s ? strlen(s) : 0;
    char *out = (char *)malloc(n + 1);
    if (!out) return NULL;
    if (n) memcpy(out, s, n);
    out[n] = 0;
    return out;
}

static LuiColor rgba(int r, int g, int b, float a) {
    LuiColor c;
    c.r = (float)r / 255.0f;
    c.g = (float)g / 255.0f;
    c.b = (float)b / 255.0f;
    c.a = a;
    return c;
}

static LuiColor fade(LuiColor c, float alpha) {
    c.a *= alpha;
    return c;
}

static LuiColor mix(LuiColor a, LuiColor b, float t) {
    LuiColor c;
    float alpha = a.a + (b.a - a.a) * t;
    if (t <= 0) return a;
    if (t >= 1) return b;
    c.a = alpha;
    if (alpha <= 0) {
        c.r = c.g = c.b = 0;
        return c;
    }
    c.r = (a.r * a.a + (b.r * b.a - a.r * a.a) * t) / alpha;
    c.g = (a.g * a.a + (b.g * b.a - a.g * a.a) * t) / alpha;
    c.b = (a.b * a.a + (b.b * b.a - a.b * a.a) * t) / alpha;
    return c;
}

static int inside(Rect r, float x, float y) { return x >= r.x && y >= r.y && x < r.x + r.w && y < r.y + r.h; }

static Rect rect(float x, float y, float w, float h) {
    Rect r;
    r.x = x;
    r.y = y;
    r.w = w;
    r.h = h;
    return r;
}

static Rect intersect(Rect a, Rect b) {
    float x0 = maxf(a.x, b.x), y0 = maxf(a.y, b.y), x1 = minf(a.x + a.w, b.x + b.w), y1 = minf(a.y + a.h, b.y + b.h);
    return rect(x0, y0, maxf(0, x1 - x0), maxf(0, y1 - y0));
}

static const float EASE[4] = {0.25f, 0.1f, 0.25f, 1.0f};
static const float EASE_OUT[4] = {0.0f, 0.0f, 0.58f, 1.0f};
static const float SNAP[4] = {0.2f, 0.8f, 0.2f, 1.0f};

static float bezier_axis(float a, float b, float s) {
    float u = 1 - s;
    return 3 * u * u * s * a + 3 * u * s * s * b + s * s * s;
}

static float bezier(const float *c, float t) {
    float lo = 0, hi = 1, s = t;
    int i;
    if (t <= 0) return 0;
    if (t >= 1) return 1;
    for (i = 0; i < 24; i++) {
        float x = bezier_axis(c[0], c[2], s);
        if (fabsf(x - t) < 1e-5f) break;
        if (x < t) lo = s;
        else hi = s;
        s = (lo + hi) / 2;
    }
    return bezier_axis(c[1], c[3], s);
}

static float anim_value(const Anim *a, double now) {
    float p;
    if (a->dur <= 0 || now >= a->start + a->dur) return a->to;
    if (now <= a->start) return a->from;
    p = (float)((now - a->start) / a->dur);
    return a->from + (a->to - a->from) * bezier(a->curve, p);
}

static int anim_running(const Anim *a, double now) { return a->dur > 0 && a->from != a->to && now < a->start + a->dur; }

static void anim_to(Anim *a, float to, double now, float dur, const float *curve) {
    if (a->to == to) return;
    a->from = anim_value(a, now);
    a->to = to;
    a->start = now;
    a->dur = dur;
    a->curve = curve;
}

static void anim_jump(Anim *a, float v) {
    a->from = a->to = v;
    a->dur = 0;
}

static void shape_parse(Shape *shape, const char *d) {
    int cap = 256, n = 0;
    LuiPathOp *ops = (LuiPathOp *)malloc(sizeof(LuiPathOp) * (size_t)cap);
    const char *s = d;
    char cmd = 0;
    while (ops && *s) {
        float v[6];
        int need, i;
        char *end;
        while (*s == ' ' || *s == ',') s++;
        if (!*s) break;
        if ((*s >= 'A' && *s <= 'Z')) cmd = *s++;
        need = cmd == 'C' ? 6 : (cmd == 'M' || cmd == 'L') ? 2 : 0;
        for (i = 0; i < need; i++) {
            while (*s == ' ' || *s == ',') s++;
            v[i] = strtof(s, &end);
            if (end == s) break;
            s = end;
        }
        if (i < need) break;
        if (n == cap) {
            LuiPathOp *grown = (LuiPathOp *)realloc(ops, sizeof(LuiPathOp) * (size_t)(cap *= 2));
            if (!grown) break;
            ops = grown;
        }
        memset(&ops[n], 0, sizeof(ops[n]));
        if (cmd == 'M' || cmd == 'L') {
            ops[n].verb = cmd == 'M' ? LUI_PATH_MOVE : LUI_PATH_LINE;
            ops[n].x = v[0];
            ops[n].y = v[1];
            if (cmd == 'M') cmd = 'L';
        } else if (cmd == 'C') {
            ops[n].verb = LUI_PATH_CUBIC;
            ops[n].x1 = v[0];
            ops[n].y1 = v[1];
            ops[n].x2 = v[2];
            ops[n].y2 = v[3];
            ops[n].x = v[4];
            ops[n].y = v[5];
        } else if (cmd == 'Z') {
            ops[n].verb = LUI_PATH_CLOSE;
            cmd = 0;
        } else {
            break;
        }
        n++;
    }
    shape->ops = ops;
    shape->count = n;
}

static const LuiPathOp *place(Lui *ui, const LuiPathOp *ops, int count, float ox, float oy, float scale, float dx,
                              float dy) {
    int i;
    if (count > (int)(sizeof(ui->scratch) / sizeof(ui->scratch[0]))) count = (int)(sizeof(ui->scratch) / sizeof(ui->scratch[0]));
    for (i = 0; i < count; i++) {
        LuiPathOp o = ops[i];
        o.x = (o.x - ox) * scale + dx;
        o.y = (o.y - oy) * scale + dy;
        o.x1 = (o.x1 - ox) * scale + dx;
        o.y1 = (o.y1 - oy) * scale + dy;
        o.x2 = (o.x2 - ox) * scale + dx;
        o.y2 = (o.y2 - oy) * scale + dy;
        ui->scratch[i] = o;
    }
    return ui->scratch;
}

typedef struct {
    LuiPathOp ops[48];
    int count;
} Icon;

static void icon_op(Icon *ic, LuiPathVerb verb, float x, float y) {
    LuiPathOp *o = &ic->ops[ic->count++];
    memset(o, 0, sizeof(*o));
    o->verb = verb;
    o->x = x;
    o->y = y;
}
static void icon_move(Icon *ic, float x, float y) { icon_op(ic, LUI_PATH_MOVE, x, y); }
static void icon_line(Icon *ic, float x, float y) { icon_op(ic, LUI_PATH_LINE, x, y); }
static void icon_close(Icon *ic) { icon_op(ic, LUI_PATH_CLOSE, 0, 0); }
static void icon_cubic(Icon *ic, float x1, float y1, float x2, float y2, float x, float y) {
    LuiPathOp *o = &ic->ops[ic->count++];
    o->verb = LUI_PATH_CUBIC;
    o->x1 = x1;
    o->y1 = y1;
    o->x2 = x2;
    o->y2 = y2;
    o->x = x;
    o->y = y;
}
static void icon_circle(Icon *ic, float cx, float cy, float r) {
    float k = 0.5523f * r;
    icon_move(ic, cx + r, cy);
    icon_cubic(ic, cx + r, cy + k, cx + k, cy + r, cx, cy + r);
    icon_cubic(ic, cx - k, cy + r, cx - r, cy + k, cx - r, cy);
    icon_cubic(ic, cx - r, cy - k, cx - k, cy - r, cx, cy - r);
    icon_cubic(ic, cx + k, cy - r, cx + r, cy - k, cx + r, cy);
    icon_close(ic);
}

typedef enum { ICON_SETTINGS, ICON_CLOSE, ICON_BACK, ICON_FILE, ICON_FILE_CHECK } IconKind;

static void icon_build(Icon *ic, IconKind kind) {
    const float k = 2 * 0.5523f;
    ic->count = 0;
    switch (kind) {
    case ICON_SETTINGS:
        icon_move(ic, 4, 7), icon_line(ic, 14, 7);
        icon_move(ic, 18, 7), icon_line(ic, 20, 7);
        icon_move(ic, 4, 17), icon_line(ic, 8, 17);
        icon_move(ic, 12, 17), icon_line(ic, 20, 17);
        icon_circle(ic, 16, 7, 2);
        icon_circle(ic, 10, 17, 2);
        break;
    case ICON_CLOSE:
        icon_move(ic, 7, 7), icon_line(ic, 17, 17);
        icon_move(ic, 17, 7), icon_line(ic, 7, 17);
        break;
    case ICON_BACK:
        icon_move(ic, 15, 5), icon_line(ic, 8, 12), icon_line(ic, 15, 19);
        break;
    case ICON_FILE:
    case ICON_FILE_CHECK:
        icon_move(ic, 14, 3), icon_line(ic, 7, 3);
        icon_cubic(ic, 7 - k, 3, 5, 5 - k, 5, 5);
        icon_line(ic, 5, 19);
        icon_cubic(ic, 5, 19 + k, 7 - k, 21, 7, 21);
        icon_line(ic, 17, 21);
        icon_cubic(ic, 17 + k, 21, 19, 19 + k, 19, 19);
        icon_line(ic, 19, 8);
        icon_close(ic);
        icon_move(ic, 14, 3), icon_line(ic, 14, 8), icon_line(ic, 19, 8);
        if (kind == ICON_FILE_CHECK) icon_move(ic, 9, 13.5f), icon_line(ic, 11, 15.5f), icon_line(ic, 15, 11.5f);
        break;
    }
}

static void draw_icon(Lui *ui, const LuiPainter *p, IconKind kind, float x, float y, float size, float stroke,
                      LuiColor color) {
    Icon ic;
    float scale = size / 24.0f;
    icon_build(&ic, kind);
    p->stroke_path(p->ctx, place(ui, ic.ops, ic.count, 0, 0, scale, x, y), ic.count, stroke * scale, color);
}

static LuiTextStyle style(LuiFont font, float size) {
    LuiTextStyle s;
    s.font = font;
    s.size = size;
    s.tracking = TRACKING;
    s.tabular = 0;
    return s;
}

static void font_metrics(Lui *ui, const LuiPainter *p, const LuiTextStyle *s, float *ascent, float *descent) {
    int i;
    for (i = 0; i < ui->metrics_count; i++) {
        if (ui->metrics[i].font == s->font && ui->metrics[i].size == s->size) {
            *ascent = ui->metrics[i].ascent;
            *descent = ui->metrics[i].descent;
            return;
        }
    }
    p->metrics(p->ctx, s, ascent, descent);
    if (ui->metrics_count < (int)(sizeof(ui->metrics) / sizeof(ui->metrics[0]))) {
        MetricsEntry *m = &ui->metrics[ui->metrics_count++];
        m->font = s->font;
        m->size = s->size;
        m->ascent = *ascent;
        m->descent = *descent;
    }
}

static float normal_line(Lui *ui, const LuiPainter *p, const LuiTextStyle *s) {
    float a, d;
    font_metrics(ui, p, s, &a, &d);
    return a + d;
}

static float measure(const LuiPainter *p, const LuiTextStyle *s, const char *text, int len) {
    if (len <= 0) return 0;
    return p->measure(p->ctx, s, text, len);
}

static void text_in(Lui *ui, const LuiPainter *p, const LuiTextStyle *s, float x, float top, float height, LuiColor c,
                    const char *text, int len) {
    float a, d;
    if (len <= 0 || c.a <= 0.002f) return;
    font_metrics(ui, p, s, &a, &d);
    p->draw_text(p->ctx, s, x, top + (height - (a + d)) / 2 + a, c, text, len);
}

static int utf8_next(const char *s, int i, int len) {
    if (i >= len) return len;
    i++;
    while (i < len && ((unsigned char)s[i] & 0xC0) == 0x80) i++;
    return i;
}

static int utf8_prev(const char *s, int i) {
    if (i <= 0) return 0;
    i--;
    while (i > 0 && ((unsigned char)s[i] & 0xC0) == 0x80) i--;
    return i;
}

static const char ELLIPSIS[] = "\xE2\x80\xA6";

static int fit_prefix(const LuiPainter *p, const LuiTextStyle *s, const char *text, int len, float maxw, float extra) {
    int lo = 0, hi = len;
    while (lo < hi) {
        int mid = (lo + hi + 1) / 2, cut = mid;
        while (cut > 0 && cut < len && ((unsigned char)text[cut] & 0xC0) == 0x80) cut--;
        if (cut <= lo) {
            cut = utf8_next(text, lo, len);
            if (cut > hi || measure(p, s, text, cut) + extra > maxw) break;
            lo = cut;
            continue;
        }
        if (measure(p, s, text, cut) + extra <= maxw) lo = cut;
        else hi = utf8_prev(text, cut) < lo ? lo : utf8_prev(text, cut);
    }
    return lo;
}

static int fit_suffix(const LuiPainter *p, const LuiTextStyle *s, const char *text, int len, float maxw, float extra) {
    int start = len, next;
    while (start > 0) {
        next = utf8_prev(text, start);
        if (measure(p, s, text + next, len - next) + extra > maxw) break;
        start = next;
    }
    return start;
}

static float text_end_ellipsis(const LuiPainter *p, const LuiTextStyle *s, float x, float baseline, LuiColor c,
                               const char *text, int len, float maxw, int draw) {
    float w = measure(p, s, text, len), ew;
    int keep;
    char *buf;
    if (w <= maxw + 0.01f) {
        if (draw && c.a > 0.002f) p->draw_text(p->ctx, s, x, baseline, c, text, len);
        return w;
    }
    ew = measure(p, s, ELLIPSIS, 3);
    keep = fit_prefix(p, s, text, len, maxw, ew);
    while (keep > 0 && text[keep - 1] == ' ') keep--;
    buf = (char *)malloc((size_t)keep + 4);
    if (!buf) return 0;
    memcpy(buf, text, (size_t)keep);
    memcpy(buf + keep, ELLIPSIS, 4);
    w = measure(p, s, buf, keep + 3);
    if (draw && c.a > 0.002f) p->draw_text(p->ctx, s, x, baseline, c, buf, keep + 3);
    free(buf);
    return w;
}

static float baseline_of(Lui *ui, const LuiPainter *p, const LuiTextStyle *s, float top, float height) {
    float a, d;
    font_metrics(ui, p, s, &a, &d);
    return top + (height - (a + d)) / 2 + a;
}

static int wrap_lines(const LuiPainter *p, const LuiTextStyle *s, const char *text, int len, float maxw, int break_words,
                      Line *out, int max, int *consumed) {
    int n = 0, pos = 0;
    while (pos < len && n < max) {
        int line_start = pos, fit_end = -1, i = pos, hard = 0;
        while (i <= len) {
            int word_end = i;
            while (word_end < len && text[word_end] != ' ' && text[word_end] != '\n') word_end++;
            if (measure(p, s, text + line_start, word_end - line_start) <= maxw || word_end == line_start) {
                fit_end = word_end;
                if (word_end >= len || text[word_end] == '\n') {
                    hard = word_end < len;
                    break;
                }
                i = word_end + 1;
                continue;
            }
            break;
        }
        /* An empty line fits as it is: breaking it would eat the newline and the letter after it. */
        if (fit_end <= line_start && text[line_start] != '\n') {
            int word_end = line_start;
            while (word_end < len && text[word_end] != ' ' && text[word_end] != '\n') word_end++;
            if (break_words) {
                fit_end = fit_prefix(p, s, text + line_start, word_end - line_start, maxw, 0) + line_start;
                if (fit_end <= line_start) fit_end = utf8_next(text, line_start, len);
            } else {
                fit_end = word_end;
            }
        }
        out[n].start = line_start;
        out[n].len = fit_end - line_start;
        while (out[n].len > 0 && text[line_start + out[n].len - 1] == ' ') out[n].len--;
        n++;
        pos = fit_end;
        if (hard || (pos < len && text[pos] == '\n')) {
            pos++;
            if (pos == len && n < max) {
                out[n].start = pos;
                out[n].len = 0;
                n++;
            }
        } else {
            while (pos < len && text[pos] == ' ') pos++;
        }
    }
    if (consumed) *consumed = pos;
    return n;
}

static void wrap_clamped(Lui *ui, const LuiPainter *p, Wrap *w, const LuiTextStyle *s, const char *text, float maxw,
                         int max) {
    int len = (int)strlen(text), consumed = 0;
    if (w->src == text && w->version == ui->state_version && w->width == maxw) return;
    free(w->tail);
    w->tail = NULL;
    w->src = text;
    w->version = ui->state_version;
    w->width = maxw;
    if (max > 8) max = 8;
    w->count = wrap_lines(p, s, text, len, maxw, 0, w->lines, max, &consumed);
    if (w->count == max && consumed < len) {
        Line *last = &w->lines[w->count - 1];
        int rest = len - last->start, keep;
        float ew = measure(p, s, ELLIPSIS, 3);
        keep = fit_prefix(p, s, text + last->start, rest, maxw, ew);
        while (keep > 0 && text[last->start + keep - 1] == ' ') keep--;
        w->tail = (char *)malloc((size_t)keep + 4);
        if (w->tail) {
            memcpy(w->tail, text + last->start, (size_t)keep);
            memcpy(w->tail + keep, ELLIPSIS, 4);
        }
    }
}

typedef enum { ALIGN_LEFT, ALIGN_CENTER } Align;

static void draw_wrap(Lui *ui, const LuiPainter *p, const Wrap *w, const LuiTextStyle *s, float x, float top,
                      float line_height, Align align, LuiColor c) {
    int i;
    for (i = 0; i < w->count; i++) {
        const char *t = w->src + w->lines[i].start;
        int len = w->lines[i].len;
        float lx = x, bl;
        if (i == w->count - 1 && w->tail) {
            t = w->tail;
            len = (int)strlen(w->tail);
        }
        if (align == ALIGN_CENTER) lx = x + (w->width - measure(p, s, t, len)) / 2;
        bl = baseline_of(ui, p, s, top + (float)i * line_height, line_height);
        if (len > 0 && c.a > 0.002f) p->draw_text(p->ctx, s, lx, bl, c, t, len);
    }
}

static void set_palette(Lui *ui) {
    Palette *c = &ui->pal;
    if (ui->dark) {
        c->bg = rgba(0x0f, 0x0f, 0x0d, 1);
        c->fg = rgba(0xf4, 0xf3, 0xee, 1);
        c->muted = rgba(244, 243, 238, 0.52f);
        c->faint = rgba(244, 243, 238, 0.32f);
        c->hairline = rgba(244, 243, 238, 0.09f);
        c->ghost = rgba(244, 243, 238, 0.06f);
        c->ghost_hover = rgba(244, 243, 238, 0.11f);
        c->primary_bg = rgba(0xf4, 0xf3, 0xee, 1);
        c->primary_fg = rgba(0x0f, 0x0f, 0x0d, 1);
        c->primary_hover = rgba(0xff, 0xff, 0xff, 1);
        c->danger = rgba(0xef, 0x6b, 0x58, 1);
        c->danger_ghost = rgba(239, 107, 88, 0.12f);
    } else {
        c->bg = rgba(0xfd, 0xfd, 0xfb, 1);
        c->fg = rgba(0x14, 0x14, 0x13, 1);
        c->muted = rgba(20, 20, 19, 0.52f);
        c->faint = rgba(20, 20, 19, 0.34f);
        c->hairline = rgba(20, 20, 19, 0.09f);
        c->ghost = rgba(20, 20, 19, 0.05f);
        c->ghost_hover = rgba(20, 20, 19, 0.09f);
        c->primary_bg = rgba(0x14, 0x14, 0x13, 1);
        c->primary_fg = rgba(0xfd, 0xfd, 0xfb, 1);
        c->primary_hover = rgba(0x2b, 0x2b, 0x29, 1);
        c->danger = rgba(0xc8, 0x41, 0x2f, 1);
        c->danger_ghost = rgba(200, 65, 47, 0.08f);
    }
}

Lui *lui_new(LuiPlatform platform) {
    Lui *ui = (Lui *)calloc(1, sizeof(Lui));
    int i;
    if (!ui) return NULL;
    ui->platform = platform;
    ui->offer_recovery = 1;
    ui->hovered = ui->pressed = ui->focused = -1;
    ui->last_phase = LUI_IDLE;
    for (i = 0; i < 5; i++) {
        anim_jump(&ui->panel[i], i == 0 ? 1.0f : 0.0f);
        anim_jump(&ui->panel_shift[i], i == 0 ? 0.0f : 4.0f);
    }
    for (i = 0; i < V_COUNT; i++) {
        anim_jump(&ui->view[i], i == V_HOME ? 1.0f : 0.0f);
        anim_jump(&ui->view_shift[i], i == V_HOME ? 0.0f : 1.0f);
    }
    ui->status = dup_str("");
    ui->reason = dup_str("");
    ui->reason_flat = dup_str("");
    ui->title = dup_str("");
    ui->version = dup_str("");
    ui->log = dup_str("");
    set_palette(ui);
    shape_parse(&ui->mark_body, LUI_MARK_BODY);
    shape_parse(&ui->mark_eye_left, LUI_MARK_EYE_LEFT);
    shape_parse(&ui->mark_eye_right, LUI_MARK_EYE_RIGHT);
    ui->dirty = 1;
    return ui;
}

static void free_changes(Lui *ui) {
    int i;
    for (i = 0; i < ui->change_count; i++) {
        free(ui->paths[i]);
        free(ui->kinds[i]);
        if (ui->dir_shown) free(ui->dir_shown[i]);
    }
    free(ui->paths);
    free(ui->kinds);
    free(ui->dir_shown);
    ui->paths = ui->kinds = ui->dir_shown = NULL;
    ui->change_count = 0;
}

void lui_free(Lui *ui) {
    if (!ui) return;
    free_changes(ui);
    free(ui->status);
    free(ui->reason);
    free(ui->reason_flat);
    free(ui->title);
    free(ui->version);
    free(ui->log);
    free(ui->log_lines);
    free(ui->reason_wrap.tail);
    free(ui->title_wrap.tail);
    free(ui->text_wrap.tail);
    free(ui->note_wrap.tail);
    free(ui->mark_body.ops);
    free(ui->mark_eye_left.ops);
    free(ui->mark_eye_right.ops);
    free(ui);
}

const char *lui_action_name(LuiActionKind kind) {
    switch (kind) {
    case LUI_ACT_START: return "start";
    case LUI_ACT_REPAIR: return "repair";
    case LUI_ACT_RETURN: return "return";
    case LUI_ACT_REINSTALL: return "reinstall";
    case LUI_ACT_ACCEPT: return "accept";
    case LUI_ACT_SHUTDOWN: return "shutdown";
    case LUI_ACT_OPEN_LOGS: return "openLogs";
    case LUI_ACT_CLOSE: return "close";
    case LUI_ACT_REVEAL: return "reveal";
    case LUI_ACT_DRAG: return "drag";
    case LUI_ACT_COPY: return "copy";
    default: return "none";
    }
}

void lui_set_dark(Lui *ui, int dark) {
    if (ui->dark == !!dark) return;
    ui->dark = !!dark;
    set_palette(ui);
    ui->dirty = 1;
}

LuiColor lui_background(const Lui *ui) { return ui->pal.bg; }

int lui_dirty(const Lui *ui) { return ui->dirty; }

const char *lui_log_text(const Lui *ui) { return ui->log ? ui->log : ""; }

static void push_action(Lui *ui, LuiActionKind kind, int index) {
    int slot;
    if (ui->action_count == MAX_ACTIONS) return;
    slot = (ui->action_head + ui->action_count) % MAX_ACTIONS;
    ui->actions[slot].kind = kind;
    ui->actions[slot].index = index;
    ui->action_count++;
}

int lui_next_action(Lui *ui, LuiAction *action) {
    if (!ui->action_count) return 0;
    *action = ui->actions[ui->action_head];
    ui->action_head = (ui->action_head + 1) % MAX_ACTIONS;
    ui->action_count--;
    return 1;
}

static int busy(const Lui *ui) {
    return ui->phase == LUI_STARTING || ui->phase == LUI_RUNNING || ui->phase == LUI_STOPPING;
}

static int view_wanted(const Lui *ui, int v) {
    int changed = ui->phase == LUI_CHANGED;
    if (v == V_CHANGES) return changed;
    if (v == V_SETTINGS) return !changed && ui->settings_open;
    return !changed && !ui->settings_open;
}

static void retarget(Lui *ui, double now) {
    int i;
    for (i = 0; i < V_COUNT; i++) {
        float want = view_wanted(ui, i) ? 1.0f : 0.0f;
        anim_to(&ui->view[i], want, now, 0.2f, EASE);
        anim_to(&ui->view_shift[i], 1.0f - want, now, 0.24f, SNAP);
    }
    for (i = 0; i < 5; i++) {
        float want = (int)ui->phase == i ? 1.0f : 0.0f;
        anim_to(&ui->panel[i], want, now, 0.22f, EASE);
        anim_to(&ui->panel_shift[i], want ? 0.0f : 4.0f, now, 0.26f, SNAP);
    }
    anim_to(&ui->reason_fade, ui->phase == LUI_FAILED ? 1.0f : 0.0f, now, 0.22f, EASE);
    ui->dirty = 1;
}

static void bar_tick(Lui *ui, double now) {
    double elapsed, eased, s;
    if (ui->phase != LUI_STARTING) return;
    elapsed = now - ui->step_at;
    if (elapsed < 0) elapsed = 0;
    eased = ui->step_from + (ui->step_to - ui->step_from) * (elapsed / (elapsed + 30.0));
    s = ui->shown;
    if (ui->step_from > s) s = ui->step_from;
    if (eased > s) s = eased;
    if (s > 1) s = 1;
    ui->shown = s;
    anim_to(&ui->bar, (float)s, now, 0.4f, EASE_OUT);
    {
        int cap = ui->step_to >= 1 ? 100 : 99, pct = (int)floor(s * 100);
        ui->percent = pct < cap ? pct : cap;
    }
}

static void set_confirming(Lui *ui, int on) {
    if (ui->confirming != on) ui->dirty = 1;
    ui->confirming = on;
}

void lui_show_settings(Lui *ui, int open, double now) {
    ui->settings_open = open && ui->phase != LUI_CHANGED;
    if (!ui->settings_open) set_confirming(ui, 0);
    ui->focused = -1;
    retarget(ui, now);
}

static char *flatten(const char *s) {
    char *out = dup_str(s), *w = out;
    const char *r = s ? s : "";
    int space = 0;
    if (!out) return NULL;
    while (*r == ' ' || *r == '\n' || *r == '\t' || *r == '\r') r++;
    for (; *r; r++) {
        if (*r == ' ' || *r == '\n' || *r == '\t' || *r == '\r') {
            space = 1;
            continue;
        }
        if (space) *w++ = ' ';
        space = 0;
        *w++ = *r;
    }
    *w = 0;
    return out;
}

void lui_set_state(Lui *ui, const LuiState *st, double now) {
    double from, to;
    int entering, i;
    size_t log_len = 0;
    char *log;

    ui->phase = st->phase;
    free(ui->status);
    ui->status = dup_str(st->status);
    free(ui->reason);
    ui->reason = dup_str(st->reason);
    free(ui->reason_flat);
    ui->reason_flat = flatten(st->reason);
    free(ui->title);
    ui->title = dup_str(st->title);
    free(ui->version);
    ui->version = dup_str(st->version);
    ui->offer_recovery = st->offer_recovery;
    ui->can_repair = st->can_repair;
    ui->has_known_good = st->has_known_good;

    if (st->reason && *st->reason) log_len += strlen(st->reason) + 2;
    for (i = 0; i < st->output_count; i++) log_len += strlen(st->output[i] ? st->output[i] : "") + 1;
    log = (char *)malloc(log_len + 1);
    if (log) {
        char *w = log;
        int any_output = 0;
        for (i = 0; i < st->output_count; i++)
            if (st->output[i] && *st->output[i]) any_output = 1;
        *w = 0;
        if (st->reason && *st->reason) {
            size_t n = strlen(st->reason);
            memcpy(w, st->reason, n);
            w += n;
            if (st->output_count && any_output) {
                memcpy(w, "\n\n", 2);
                w += 2;
            }
        }
        if (any_output) {
            for (i = 0; i < st->output_count; i++) {
                size_t n = strlen(st->output[i] ? st->output[i] : "");
                if (i) *w++ = '\n';
                if (n) memcpy(w, st->output[i], n);
                w += n;
            }
        }
        *w = 0;
        for (w = log; *w; w++)
            if (*w == '\t' || *w == '\r') *w = ' ';
    }
    free(ui->log);
    ui->log = log ? log : dup_str("");

    {
        int same = st->change_count == ui->change_count && st->changes;
        int count = st->change_count > MAX_FILES ? MAX_FILES : st->change_count;
        for (i = 0; same && i < count; i++)
            if (strcmp(ui->paths[i], st->changes[i].path ? st->changes[i].path : "") ||
                strcmp(ui->kinds[i], st->changes[i].kind ? st->changes[i].kind : ""))
                same = 0;
        if (!same) {
            free_changes(ui);
            if (count > 0) {
                ui->paths = (char **)calloc((size_t)count, sizeof(char *));
                ui->kinds = (char **)calloc((size_t)count, sizeof(char *));
                ui->dir_shown = (char **)calloc((size_t)count, sizeof(char *));
                if (ui->paths && ui->kinds && ui->dir_shown) {
                    for (i = 0; i < count; i++) {
                        ui->paths[i] = dup_str(st->changes[i].path);
                        ui->kinds[i] = dup_str(st->changes[i].kind);
                    }
                    ui->change_count = count;
                }
            }
            ui->scroll[R_FILES] = 0;
        }
        ui->more_changes = st->more_changes + (st->change_count > MAX_FILES ? st->change_count - MAX_FILES : 0);
    }

    if (busy(ui)) set_confirming(ui, 0);
    if (ui->phase == LUI_CHANGED && ui->settings_open) ui->settings_open = 0;

    entering = ui->phase == LUI_STARTING && ui->last_phase != LUI_STARTING;
    ui->last_phase = ui->phase;
    // A first install that failed carries on after Try again, so its bar does too.
    if (ui->phase != LUI_STARTING && !(ui->phase == LUI_FAILED && !st->offer_recovery)) ui->shown = 0;
    from = st->progress != st->progress ? 0 : st->progress;
    if (from < 0) from = 0;
    if (from > 1) from = 1;
    to = st->progress_to != st->progress_to ? from : st->progress_to;
    if (to > 1) to = 1;
    if (to < from) to = from;
    if (entering || from != ui->step_from || to != ui->step_to) {
        ui->step_from = from;
        ui->step_to = to;
        ui->step_at = now;
    }
    bar_tick(ui, now);
    ui->next_tick = now + 0.25;

    ui->state_version++;
    retarget(ui, now);
}

static Target *add_target(Lui *ui, int id, Rect r, float radius, int enabled, int button, int region) {
    Target *t;
    if (ui->target_count == MAX_TARGETS) return NULL;
    if (region != R_NONE) r = intersect(r, ui->scroll_view[region]);
    if (r.w <= 0 || r.h <= 0) return NULL;
    t = &ui->targets[ui->target_count++];
    t->id = id;
    t->r = r;
    t->radius = radius;
    t->enabled = enabled;
    t->button = button;
    t->region = region;
    return t;
}

static const Target *target_at(const Lui *ui, float x, float y) {
    int i;
    for (i = ui->target_count - 1; i >= 0; i--)
        if (inside(ui->targets[i].r, x, y)) return &ui->targets[i];
    return NULL;
}

static const Target *target_by_id(const Lui *ui, int id) {
    int i;
    for (i = 0; i < ui->target_count; i++)
        if (ui->targets[i].id == id) return &ui->targets[i];
    return NULL;
}

static void update_hover(Lui *ui, double now) {
    const Target *t = ui->pointer_in ? target_at(ui, ui->px, ui->py) : NULL;
    int id = t && t->button && t->enabled ? t->id : -1;
    if (id == ui->hovered) return;
    if (ui->hovered >= 0) anim_to(&ui->hover[ui->hovered], 0, now, 0.14f, EASE);
    if (id >= 0) anim_to(&ui->hover[id], 1, now, 0.14f, EASE);
    ui->hovered = id;
    ui->dirty = 1;
}

typedef enum { PILL_PRIMARY, PILL_GHOST, PILL_DANGER } PillKind;

static void focus_ring(Lui *ui, const LuiPainter *p, int id, Rect r, float radius, float alpha) {
    if (ui->focused != id || !ui->focus_visible) return;
    p->stroke_rect(p->ctx, r.x - 3, r.y - 3, r.w + 6, r.h + 6, radius + 3, 2, fade(ui->pal.fg, 0.35f * alpha));
}

static void pill(Lui *ui, const LuiPainter *p, int id, Rect r, PillKind kind, const char *label, float size, int enabled,
                 float alpha, int interactive, int region, double now) {
    float hover = enabled ? anim_value(&ui->hover[id], now) : 0;
    float press = enabled ? anim_value(&ui->press[id], now) : 0;
    float scale = 1.0f - 0.03f * press, a = alpha * (enabled ? 1.0f : 0.4f);
    Rect d = rect(r.x + r.w * (1 - scale) / 2, r.y + r.h * (1 - scale) / 2, r.w * scale, r.h * scale);
    float radius = d.h / 2;
    LuiColor bg, fg;
    LuiTextStyle s = style(LUI_FONT_TEXT_600, size * scale);
    float tw;
    if (kind == PILL_PRIMARY) {
        bg = mix(ui->pal.primary_bg, ui->pal.primary_hover, hover);
        fg = ui->pal.primary_fg;
    } else if (kind == PILL_DANGER) {
        bg = mix(ui->pal.danger_ghost, ui->pal.ghost_hover, hover);
        fg = ui->pal.danger;
    } else {
        bg = mix(ui->pal.ghost, ui->pal.ghost_hover, hover);
        fg = ui->pal.fg;
    }
    p->fill_rect(p->ctx, d.x, d.y, d.w, d.h, radius, fade(bg, a));
    if (kind == PILL_GHOST)
        p->stroke_rect(p->ctx, d.x + 0.5f, d.y + 0.5f, d.w - 1, d.h - 1, radius - 0.5f, 1, fade(ui->pal.hairline, a));
    tw = measure(p, &s, label, (int)strlen(label));
    text_in(ui, p, &s, d.x + (d.w - tw) / 2, d.y, d.h, fade(fg, a), label, (int)strlen(label));
    focus_ring(ui, p, id, r, r.h / 2, alpha);
    if (interactive) add_target(ui, id, r, r.h / 2, enabled, 1, region);
}

static void link(Lui *ui, const LuiPainter *p, int id, float cx, float top, float height, const char *label,
                 float alpha, int interactive, double now, Rect *out) {
    LuiTextStyle s = style(LUI_FONT_TEXT_500, 12);
    float hover = anim_value(&ui->hover[id], now);
    float w = measure(p, &s, label, (int)strlen(label));
    Rect r = rect(cx - w / 2, top, w, height);
    text_in(ui, p, &s, r.x, r.y, r.h, fade(mix(ui->pal.muted, ui->pal.fg, hover), alpha), label, (int)strlen(label));
    focus_ring(ui, p, id, r, 2, alpha);
    if (interactive) add_target(ui, id, r, 2, 1, 1, R_NONE);
    if (out) *out = r;
}

static void icon_button(Lui *ui, const LuiPainter *p, int id, float x, float y, IconKind icon, float stroke, float alpha,
                        int interactive, double now) {
    float hover = anim_value(&ui->hover[id], now);
    Rect r = rect(x, y, 30, 30);
    if (hover > 0) p->fill_rect(p->ctx, r.x, r.y, r.w, r.h, 8, fade(ui->pal.ghost, alpha * hover));
    draw_icon(ui, p, icon, x + 6.5f, y + 6.5f, 17, stroke, fade(mix(ui->pal.faint, ui->pal.fg, hover), alpha));
    focus_ring(ui, p, id, r, 8, alpha);
    if (interactive) add_target(ui, id, r, 8, 1, 1, R_NONE);
}

static void scrollbar(Lui *ui, const LuiPainter *p, int region, float content, float alpha) {
    Rect v = ui->scroll_view[region];
    float thumb, top;
    if (content <= v.h + 0.5f) return;
    thumb = maxf(24, v.h * v.h / content);
    top = v.y + (v.h - thumb) * (ui->scroll[region] / maxf(1, content - v.h));
    p->fill_rect(p->ctx, v.x + v.w - 5, top + 2, 3, thumb - 4, 1.5f, fade(ui->pal.faint, 0.7f * alpha));
}

static void set_region(Lui *ui, int region, Rect view, float content) {
    ui->scroll_view[region] = view;
    ui->scroll_max[region] = maxf(0, content - view.h);
    ui->scroll[region] = clampf(ui->scroll[region], 0, ui->scroll_max[region]);
}

static void draw_mark(Lui *ui, const LuiPainter *p, float x, float y, float size, float alpha) {
    static const LuiColor ink[5] = {{0x00 / 255.0f, 0xaa / 255.0f, 0xd8 / 255.0f, 1},
                                    {0x34 / 255.0f, 0x93 / 255.0f, 0xd9 / 255.0f, 1},
                                    {0x48 / 255.0f, 0x78 / 255.0f, 0xdb / 255.0f, 1},
                                    {0x74 / 255.0f, 0x49 / 255.0f, 0xc5 / 255.0f, 1},
                                    {0xbe / 255.0f, 0x57 / 255.0f, 0xa4 / 255.0f, 1}};
    const float vx = -7.4f, vy = -7.48f, scale = size / 243.33f;
    LuiStop stops[5];
    LuiPaint paint;
    int i;
    memset(&paint, 0, sizeof(paint));
    for (i = 0; i < 5; i++) {
        stops[i].offset = (float)i * 0.25f;
        stops[i].color = fade(ink[i], alpha);
    }
    paint.kind = LUI_PAINT_LINEAR;
    paint.x1 = (114.2705f - vx) * scale + x;
    paint.y1 = (212.54313f - vy) * scale + y;
    paint.x2 = paint.x1;
    paint.y2 = (15.99787f - vy) * scale + y;
    paint.stops = stops;
    paint.stop_count = 5;
    p->fill_path(p->ctx, place(ui, ui->mark_body.ops, ui->mark_body.count, vx, vy, scale, x, y), ui->mark_body.count,
                 &paint);
    {
        LuiStop core[3];
        core[0].offset = 0, core[0].color = rgba(255, 255, 255, 0.26f * alpha);
        core[1].offset = 0.32f, core[1].color = rgba(255, 255, 255, 0.09f * alpha);
        core[2].offset = 1, core[2].color = rgba(255, 255, 255, 0);
        paint.kind = LUI_PAINT_RADIAL;
        paint.x1 = (114.2705f - vx) * scale + x;
        paint.y1 = (114.2705f - vy) * scale + y;
        paint.r = 105.12886f * scale;
        paint.stops = core;
        paint.stop_count = 3;
        p->fill_path(p->ctx, place(ui, ui->mark_body.ops, ui->mark_body.count, vx, vy, scale, x, y),
                     ui->mark_body.count, &paint);
    }
    paint.kind = LUI_PAINT_SOLID;
    paint.color = rgba(255, 255, 255, alpha);
    p->fill_path(p->ctx, place(ui, ui->mark_eye_left.ops, ui->mark_eye_left.count, vx, vy, scale, x, y),
                 ui->mark_eye_left.count, &paint);
    p->fill_path(p->ctx, place(ui, ui->mark_eye_right.ops, ui->mark_eye_right.count, vx, vy, scale, x, y),
                 ui->mark_eye_right.count, &paint);
}

static int primary_action(const Lui *ui) {
    if (ui->offer_recovery == 4) return LUI_ACT_CLOSE;
    if (ui->offer_recovery != 1) return LUI_ACT_START;
    if (ui->can_repair) return LUI_ACT_REPAIR;
    return ui->has_known_good ? LUI_ACT_RETURN : LUI_ACT_REINSTALL;
}

static const char *undo_label(const Lui *ui) {
    if (ui->offer_recovery == 4) return "Use Stella\xE2\x80\x99s cloud";
    return ui->has_known_good ? "Undo last change" : "Reinstall";
}

static void status_line(Lui *ui, const LuiPainter *p, float top, const char *text, const char *percent, LuiFont font,
                        LuiColor color, float alpha) {
    LuiTextStyle s = style(font, 13), ps = style(LUI_FONT_TEXT_500, 13);
    float pw = 0, gap = 0, tw, total, x, bl;
    int len = (int)strlen(text);
    ps.tabular = 1;
    if (percent) {
        pw = measure(p, &ps, percent, (int)strlen(percent));
        gap = 8;
    }
    tw = minf(measure(p, &s, text, len), 300 - pw - gap);
    total = tw + gap + pw;
    x = (WF - total) / 2;
    bl = baseline_of(ui, p, &s, top, 20);
    text_end_ellipsis(p, &s, x, bl, fade(color, alpha), text, len, tw, 1);
    if (percent) p->draw_text(p->ctx, &ps, x + tw + gap, bl, fade(ui->pal.fg, alpha), percent, (int)strlen(percent));
}

static void paint_home(Lui *ui, const LuiPainter *p, float alpha, float dx, int live, double now) {
    LuiTextStyle word = style(LUI_FONT_DISPLAY, 34);
    float ww, bottom = 308, reason_alpha;
    int i;
    word.tracking = -0.03f * 34;

    draw_mark(ui, p, (WF - 68) / 2 + dx, 79, 68, alpha);
    ww = measure(p, &word, "Stella", 6);
    text_in(ui, p, &word, (WF - ww) / 2 + dx, 159, 34, fade(ui->pal.fg, alpha), "Stella", 6);

    reason_alpha = alpha * anim_value(&ui->reason_fade, now);
    if (reason_alpha > 0.002f && *ui->reason_flat) {
        LuiTextStyle rs = style(LUI_FONT_TEXT_400, 12.5f);
        wrap_clamped(ui, p, &ui->reason_wrap, &rs, ui->reason_flat, 290, ui->offer_recovery == 4 ? 3 : 2);
        draw_wrap(ui, p, &ui->reason_wrap, &rs, 45 + dx, 209, 19, ALIGN_CENTER, fade(ui->pal.muted, reason_alpha));
    }

    for (i = 0; i < 5; i++) {
        float pa = alpha * anim_value(&ui->panel[i], now), y = bottom + anim_value(&ui->panel_shift[i], now);
        int on = live && (int)ui->phase == i;
        Rect control = rect(80 + dx, y + 34, 220, 40);
        if (pa <= 0.002f) continue;
        switch (i) {
        case LUI_IDLE:
            pill(ui, p, T_START, control, PILL_PRIMARY, "Start", 13.5f, 1, pa, on, R_NONE, now);
            break;
        case LUI_STARTING: {
            char pct[8];
            float bar = clampf(anim_value(&ui->bar, now), 0, 1);
            snprintf(pct, sizeof(pct), "%d%%", ui->percent);
            status_line(ui, p, y, *ui->status ? ui->status : "Starting Stella\xE2\x80\xA6", pct, LUI_FONT_TEXT_500,
                        ui->pal.muted, pa);
            p->fill_rect(p->ctx, 80 + dx, y + 52, 220, 4, 2, fade(ui->pal.ghost_hover, pa));
            if (bar > 0) p->fill_rect(p->ctx, 80 + dx, y + 52, 220 * bar, 4, minf(2, 110 * bar), fade(ui->pal.fg, pa));
            break;
        }
        case LUI_RUNNING:
            status_line(ui, p, y, "Stella is running", NULL, LUI_FONT_TEXT_500, ui->pal.muted, pa);
            pill(ui, p, T_SHUTDOWN, control, PILL_GHOST, "Shut down", 13.5f, 1, pa, on, R_NONE, now);
            break;
        case LUI_STOPPING:
            status_line(ui, p, y, "Shutting down\xE2\x80\xA6", NULL, LUI_FONT_TEXT_500, ui->pal.muted, pa);
            break;
        case LUI_FAILED: {
            int start_failure = ui->offer_recovery == 1;
            int show_recover = (start_failure && ui->can_repair) || ui->offer_recovery == 2;
            const char *label = ui->offer_recovery == 4 ? "Close" : !start_failure ? "Try again" : ui->can_repair ? "Repair" : undo_label(ui);
            LuiTextStyle ls = style(LUI_FONT_TEXT_500, 12);
            float gap = 16, w1 = 0, w2, x, links = y + 88;
            // Room under the buttons for what Stella's cloud means here.
            if (ui->offer_recovery == 4) y -= 28, control.y -= 28, links = y + 134;
            status_line(ui, p, y, *ui->title ? ui->title : "Stella couldn\xE2\x80\x99t start", NULL, LUI_FONT_TEXT_600,
                        ui->pal.fg, pa);
            if (ui->offer_recovery >= 3) {
                Rect half = rect(control.x + control.w / 2 - 156, control.y, 150, control.h);
                pill(ui, p, T_RETRY, half, PILL_GHOST, label, 13.5f, 1, pa, on, R_NONE, now);
                half.x += 162;
                pill(ui, p, T_RECOVER, half, PILL_GHOST, undo_label(ui), 13.5f, 1, pa, on, R_NONE, now);
                if (ui->offer_recovery == 4) {
                    LuiTextStyle ns = style(LUI_FONT_TEXT_400, 11.5f);
                    wrap_clamped(ui, p, &ui->note_wrap, &ns, "Your chats and memory on this computer are used there too.", half.w, 3);
                    draw_wrap(ui, p, &ui->note_wrap, &ns, half.x, half.y + half.h + 7, 15, ALIGN_CENTER, fade(ui->pal.muted, pa));
                }
            } else
                pill(ui, p, T_RETRY, control, PILL_PRIMARY, label, 13.5f, 1, pa, on, R_NONE, now);
            if (show_recover) w1 = measure(p, &ls, undo_label(ui), (int)strlen(undo_label(ui)));
            w2 = measure(p, &ls, "Details", 7);
            x = (WF - (w1 + (show_recover ? gap : 0) + w2)) / 2 + dx;
            if (show_recover) link(ui, p, T_RECOVER, x + w1 / 2, links, 18, undo_label(ui), pa, on, now, NULL);
            link(ui, p, T_DETAILS, x + (show_recover ? w1 + gap : 0) + w2 / 2, links, 18, "Details", pa, on, now, NULL);
            break;
        }
        }
    }
    icon_button(ui, p, T_OPEN_SETTINGS, 338 + dx, 418, ICON_SETTINGS, 1.7f, alpha, live, now);
}

static float settings_row(Lui *ui, const LuiPainter *p, float x, float y, const char *label, const char *hint,
                          float alpha, float *mid) {
    LuiTextStyle ls = style(LUI_FONT_TEXT_600, 13);
    float label_h = normal_line(ui, p, &ls), hint_h = 11.5f * 1.4f;
    float content = hint ? label_h + 3 + hint_h : label_h;
    float h = maxf(54, content + 21), top = y + 10 + (h - 21 - content) / 2;
    text_in(ui, p, &ls, x, top, label_h, fade(ui->pal.fg, alpha), label, (int)strlen(label));
    p->fill_rect(p->ctx, x, y + h - 1, 340, 1, 0, fade(ui->pal.hairline, alpha));
    *mid = y + 10 + (h - 21) / 2;
    return h;
}

static void row_hint(Lui *ui, const LuiPainter *p, float x, float y, float h, const char *hint, float maxw,
                     float alpha) {
    LuiTextStyle ls = style(LUI_FONT_TEXT_600, 13), hs = style(LUI_FONT_TEXT_400, 11.5f);
    float label_h = normal_line(ui, p, &ls), hint_h = 11.5f * 1.4f, content = label_h + 3 + hint_h;
    float top = y + 10 + (h - 21 - content) / 2 + label_h + 3;
    text_end_ellipsis(p, &hs, x, baseline_of(ui, p, &hs, top, hint_h), fade(ui->pal.muted, alpha), hint,
                      (int)strlen(hint), maxw, 1);
}

static float small_pill_width(const LuiPainter *p, const char *label) {
    LuiTextStyle s = style(LUI_FONT_TEXT_600, 12);
    return maxf(84, measure(p, &s, label, (int)strlen(label)) + 26);
}

static void paint_settings(Lui *ui, const LuiPainter *p, float alpha, float dx, int live, double now) {
    float top = ui->platform == LUI_MACOS ? 38 : 18, y, mid, h, content;
    float x = 20 + dx;
    LuiTextStyle title = style(LUI_FONT_TEXT_600, 14);
    Rect view = rect(16 + dx, top + 40, 348, HF - 20 - (top + 40));
    int is_busy = busy(ui);
    const char *open = "Open", *ret = "Return", *re = ui->confirming ? "Confirm" : "Reinstall";
    float y0;

    icon_button(ui, p, T_BACK, 14 + dx, top, ICON_BACK, 1.8f, alpha, live, now);
    text_in(ui, p, &title, 50 + dx, top, 30, fade(ui->pal.fg, alpha), "Settings", 8);

    ui->scroll_view[R_ROWS] = view;
    p->push_clip(p->ctx, view.x, view.y, view.w, view.h);
    y0 = view.y - ui->scroll[R_ROWS];
    y = y0;

    h = settings_row(ui, p, x, y, "Version", NULL, alpha, &mid);
    {
        LuiTextStyle ms = style(LUI_FONT_MONO, 12);
        const char *v = *ui->version ? ui->version : "\xE2\x80\x94";
        float vw = measure(p, &ms, v, (int)strlen(v)), vh = normal_line(ui, p, &ms);
        text_in(ui, p, &ms, x + 340 - vw, mid - vh / 2, vh, fade(ui->pal.muted, alpha), v, (int)strlen(v));
    }
    y += h;

    {
        float bw = small_pill_width(p, open);
        h = settings_row(ui, p, x, y, "Logs", "", alpha, &mid);
        row_hint(ui, p, x, y, h, "What Stella and the launcher wrote.", 340 - 16 - bw, alpha);
        pill(ui, p, T_OPEN_LOGS, rect(x + 340 - bw, mid - 14, bw, 28), PILL_GHOST, open, 12, 1, alpha, live, R_ROWS, now);
        y += h;
    }
    {
        float bw = small_pill_width(p, ret);
        const char *hint = is_busy ? "Shut Stella down first."
                           : ui->has_known_good ? "Go back to the last version that worked."
                                                : "No working version recorded yet.";
        h = settings_row(ui, p, x, y, "Last working version", "", alpha, &mid);
        row_hint(ui, p, x, y, h, hint, 340 - 16 - bw, alpha);
        pill(ui, p, T_RETURN, rect(x + 340 - bw, mid - 14, bw, 28), PILL_GHOST, ret, 12, !is_busy && ui->has_known_good,
             alpha, live, R_ROWS, now);
        y += h;
    }
    {
        float bw = small_pill_width(p, re);
        const char *hint = is_busy ? "Shut Stella down first." : "Download Stella again. Your data stays.";
        h = settings_row(ui, p, x, y, "Reinstall", "", alpha, &mid);
        row_hint(ui, p, x, y, h, hint, 340 - 16 - bw, alpha);
        pill(ui, p, T_REINSTALL, rect(x + 340 - bw, mid - 14, bw, 28), ui->confirming ? PILL_DANGER : PILL_GHOST, re, 12,
             !is_busy, alpha, live, R_ROWS, now);
        y += h;
    }

    if (*ui->log) {
        LuiTextStyle ls = style(LUI_FONT_TEXT_600, 13), ms = style(LUI_FONT_MONO, 11);
        float label_h = normal_line(ui, p, &ls), text_w = 340 - 24, box_h, inner;
        Rect box, copy_r;
        int i, len = (int)strlen(ui->log);
        y += 12;
        text_in(ui, p, &ls, x, y, label_h, fade(ui->pal.fg, alpha), "Last error", 10);
        {
            LuiTextStyle cs = style(LUI_FONT_TEXT_500, 12);
            float cw = measure(p, &cs, "Copy", 4);
            Rect r = rect(x + 340 - cw, y, cw, label_h);
            float hover = anim_value(&ui->hover[T_COPY], now);
            text_in(ui, p, &cs, r.x, r.y, r.h, fade(mix(ui->pal.muted, ui->pal.fg, hover), alpha), "Copy", 4);
            focus_ring(ui, p, T_COPY, r, 2, alpha);
            copy_r = r;
        }
        y += label_h + 8;
        if (ui->log_version != ui->state_version || !ui->log_lines) {
            int max = len + 2;
            free(ui->log_lines);
            ui->log_lines = (Line *)malloc(sizeof(Line) * (size_t)max);
            ui->log_line_count = ui->log_lines ? wrap_lines(p, &ms, ui->log, len, text_w, 1, ui->log_lines, max, NULL) : 0;
            ui->log_version = ui->state_version;
            ui->scroll[R_LOG] = 0;
        }
        inner = (float)ui->log_line_count * 16.5f;
        box_h = minf(150, inner + 20);
        box = rect(x, y, 340, box_h);
        p->fill_rect(p->ctx, box.x, box.y, box.w, box.h, 10, fade(ui->pal.ghost, alpha));
        p->stroke_rect(p->ctx, box.x + 0.5f, box.y + 0.5f, box.w - 1, box.h - 1, 9.5f, 1, fade(ui->pal.hairline, alpha));
        set_region(ui, R_LOG, box, inner + 20);
        {
            Rect clip = intersect(rect(box.x + 1, box.y + 1, box.w - 2, box.h - 2), view);
            float ty = box.y + 10 - ui->scroll[R_LOG];
            p->push_clip(p->ctx, clip.x, clip.y, clip.w, clip.h);
            for (i = 0; i < ui->log_line_count; i++, ty += 16.5f) {
                if (ty + 16.5f < clip.y || ty > clip.y + clip.h) continue;
                text_in(ui, p, &ms, box.x + 12, ty, 16.5f, fade(ui->pal.muted, alpha), ui->log + ui->log_lines[i].start,
                        ui->log_lines[i].len);
            }
            scrollbar(ui, p, R_LOG, inner + 20, alpha);
            p->pop_clip(p->ctx);
        }
        if (live) {
            add_target(ui, T_LOG_AREA, box, 10, 1, 0, R_ROWS);
            add_target(ui, T_COPY, copy_r, 2, 1, 1, R_ROWS);
        }
        y += box_h;
    } else {
        ui->scroll_max[R_LOG] = 0;
    }
    content = y - y0;
    p->pop_clip(p->ctx);
    set_region(ui, R_ROWS, view, content);
    scrollbar(ui, p, R_ROWS, content, alpha);
}

static const char *reveal_label(const Lui *ui) {
    return ui->platform == LUI_MACOS ? "Show in Finder" : ui->platform == LUI_WINDOWS ? "Show in Explorer" : "Show in folder";
}

static void paint_changes(Lui *ui, const LuiPainter *p, float alpha, float dy, int live, double now) {
    float top = (ui->platform == LUI_MACOS ? 40 : 30) + dy, y, x = 26;
    LuiTextStyle ts = style(LUI_FONT_TEXT_650, 15.5f), xs = style(LUI_FONT_TEXT_400, 12.5f);
    LuiTextStyle ns = style(LUI_FONT_TEXT_600, 12.5f), ds = style(LUI_FONT_TEXT_400, 11), gs = style(LUI_FONT_TEXT_500, 11);
    LuiTextStyle ls = style(LUI_FONT_TEXT_500, 12), ms = style(LUI_FONT_TEXT_400, 11.5f);
    float link_h = normal_line(ui, p, &ls), name_h = normal_line(ui, p, &ns), dir_h = normal_line(ui, p, &ds);
    float actions_top = HF - 22 + dy - (16 + 40 + 12 + link_h), content, fy;
    const char *title = "Some of Stella\xE2\x80\x99s files were changed outside Stella";
    const char *text = "This happens when you or another app edits Stella\xE2\x80\x99s files. If you expected it, start "
                       "Stella as usual.";
    const char *safe = ui->has_known_good ? "Restore last working version" : "Quit";
    Rect view;
    int i;
    ts.tracking = -0.012f * 15.5f;

    draw_icon(ui, p, ICON_FILE_CHECK, x, top, 30, 1.6f, fade(ui->pal.fg, alpha));
    y = top + 30 + 14;
    wrap_clamped(ui, p, &ui->title_wrap, &ts, title, 328, 8);
    draw_wrap(ui, p, &ui->title_wrap, &ts, x, y, 21, ALIGN_LEFT, fade(ui->pal.fg, alpha));
    y += 21 * (float)ui->title_wrap.count + 7;
    wrap_clamped(ui, p, &ui->text_wrap, &xs, text, 328, 8);
    draw_wrap(ui, p, &ui->text_wrap, &xs, x, y, 18.5f, ALIGN_LEFT, fade(ui->pal.muted, alpha));
    y += 18.5f * (float)ui->text_wrap.count + 16;

    view = rect(18, y, 344, maxf(0, actions_top - y));
    ui->scroll_view[R_FILES] = view;
    content = 0;
    for (i = 0; i < ui->change_count; i++) content += (strchr(ui->paths[i], '/') ? maxf(40, 10 + name_h + dir_h) : 40) + (i ? 1 : 0);
    if (ui->more_changes > 0) content += 6 + normal_line(ui, p, &ms) + 2;
    set_region(ui, R_FILES, view, content);
    p->push_clip(p->ctx, view.x, view.y, view.w, view.h);
    fy = view.y - ui->scroll[R_FILES];
    for (i = 0; i < ui->change_count; i++) {
        const char *path = ui->paths[i], *slash = strrchr(path, '/');
        int removed = !strcmp(ui->kinds[i], "removed"), id = FILE_ID + i;
        float rh = slash && slash != path ? maxf(40, 10 + name_h + dir_h) : 40;
        Rect r = rect(18, fy, 344, rh);
        if (i) r.y += 1, fy += 1;
        fy += rh;
        if (r.y + r.h < view.y || r.y > view.y + view.h) continue;
        {
            float hover = removed ? 0 : anim_value(&ui->hover[id], now);
            char tag[64];
            const char *name = slash ? slash + 1 : path;
            int name_len = (int)strlen(name), has_dir = slash && slash != path;
            float tw, text_x = r.x + 34, text_w, ty;
            int tag_visible = removed || hover > 0 || (ui->focused == id && ui->focus_visible);
            if (removed) snprintf(tag, sizeof(tag), "Removed");
            else if (!strcmp(ui->kinds[i], "added")) snprintf(tag, sizeof(tag), "New \xC2\xB7 %s", reveal_label(ui));
            else snprintf(tag, sizeof(tag), "%s", reveal_label(ui));
            tw = measure(p, &gs, tag, (int)strlen(tag));
            text_w = r.w - 8 - 34 - 10 - tw;
            if (hover > 0) p->fill_rect(p->ctx, r.x, r.y, r.w, r.h, 9, fade(ui->pal.ghost, alpha * hover));
            draw_icon(ui, p, ICON_FILE, r.x + 8, r.y + (r.h - 16) / 2, 16, 1.6f, fade(ui->pal.faint, alpha));
            ty = r.y + (r.h - (has_dir ? name_h + dir_h : name_h)) / 2;
            text_end_ellipsis(p, &ns, text_x, baseline_of(ui, p, &ns, ty, name_h), fade(ui->pal.fg, alpha), name, name_len,
                              text_w, 1);
            if (has_dir) {
                int dir_len = (int)(slash - path);
                if (!ui->dir_shown[i]) {
                    float w = measure(p, &ds, path, dir_len);
                    if (w <= text_w) {
                        ui->dir_shown[i] = (char *)malloc((size_t)dir_len + 1);
                        if (ui->dir_shown[i]) memcpy(ui->dir_shown[i], path, (size_t)dir_len), ui->dir_shown[i][dir_len] = 0;
                    } else {
                        float ew = measure(p, &ds, ELLIPSIS, 3);
                        int start = fit_suffix(p, &ds, path, dir_len, text_w, ew);
                        ui->dir_shown[i] = (char *)malloc((size_t)(dir_len - start) + 4);
                        if (ui->dir_shown[i]) {
                            memcpy(ui->dir_shown[i], ELLIPSIS, 3);
                            memcpy(ui->dir_shown[i] + 3, path + start, (size_t)(dir_len - start));
                            ui->dir_shown[i][3 + dir_len - start] = 0;
                        }
                    }
                }
                if (ui->dir_shown[i])
                    text_in(ui, p, &ds, text_x, ty + name_h, dir_h, fade(ui->pal.faint, alpha), ui->dir_shown[i],
                            (int)strlen(ui->dir_shown[i]));
            }
            if (tag_visible)
                text_in(ui, p, &gs, r.x + r.w - 8 - tw, r.y, r.h,
                        fade(ui->pal.faint, alpha * (removed ? 1.0f : maxf(hover, ui->focused == id ? 1.0f : 0.0f))),
                        tag, (int)strlen(tag));
            focus_ring(ui, p, id, r, 9, alpha);
            if (live) add_target(ui, id, r, 9, 1, !removed, R_FILES);
        }
    }
    if (ui->more_changes > 0) {
        char more[48];
        float mh = normal_line(ui, p, &ms);
        snprintf(more, sizeof(more), "and %d more", ui->more_changes);
        text_in(ui, p, &ms, 26, fy + 6, mh, fade(ui->pal.faint, alpha), more, (int)strlen(more));
    }
    scrollbar(ui, p, R_FILES, content, alpha);
    p->pop_clip(p->ctx);

    pill(ui, p, T_ACCEPT, rect(80, actions_top + 16, 220, 40), PILL_PRIMARY, "Start Stella anyway", 13.5f, 1, alpha, live,
         R_NONE, now);
    link(ui, p, T_SAFE, WF / 2, actions_top + 16 + 40 + 12, link_h, safe, alpha, live, now, NULL);
}

int lui_paint(Lui *ui, const LuiPainter *p, double now) {
    int i, moving = 0;
    float a[V_COUNT], shift[V_COUNT];

    if (ui->phase == LUI_STARTING && now >= ui->next_tick) {
        bar_tick(ui, now);
        ui->next_tick = now + 0.25;
    }
    ui->target_count = 0;
    p->fill_rect(p->ctx, 0, 0, WF, HF, 0, ui->pal.bg);
    for (i = 0; i < V_COUNT; i++) {
        a[i] = anim_value(&ui->view[i], now);
        shift[i] = anim_value(&ui->view_shift[i], now);
    }
    if (a[V_HOME] > 0.002f) paint_home(ui, p, a[V_HOME], -12 * shift[V_HOME], view_wanted(ui, V_HOME), now);
    if (a[V_CHANGES] > 0.002f) paint_changes(ui, p, a[V_CHANGES], 6 * shift[V_CHANGES], view_wanted(ui, V_CHANGES), now);
    if (a[V_SETTINGS] > 0.002f) paint_settings(ui, p, a[V_SETTINGS], 12 * shift[V_SETTINGS], view_wanted(ui, V_SETTINGS), now);
    if (ui->platform == LUI_LINUX) icon_button(ui, p, T_CLOSE, 340, 10, ICON_CLOSE, 1.8f, 1, 1, now);

    for (i = 0; i < V_COUNT; i++) moving |= anim_running(&ui->view[i], now) | anim_running(&ui->view_shift[i], now);
    for (i = 0; i < 5; i++) moving |= anim_running(&ui->panel[i], now) | anim_running(&ui->panel_shift[i], now);
    moving |= anim_running(&ui->reason_fade, now) | anim_running(&ui->bar, now);
    for (i = 0; i < MAX_IDS; i++) moving |= anim_running(&ui->hover[i], now) | anim_running(&ui->press[i], now);
    if (ui->phase == LUI_STARTING) moving = 1;

    ui->dirty = 0;
    update_hover(ui, now);
    if (ui->focused >= 0 && !target_by_id(ui, ui->focused)) ui->focused = -1;
    return moving || ui->dirty;
}

static void activate(Lui *ui, int id, double now) {
    switch (id) {
    case T_START: push_action(ui, LUI_ACT_START, 0); break;
    case T_RETRY: push_action(ui, (LuiActionKind)primary_action(ui), 0); break;
    case T_SHUTDOWN: push_action(ui, LUI_ACT_SHUTDOWN, 0); break;
    case T_RECOVER: push_action(ui, ui->offer_recovery == 4 ? LUI_ACT_ACCEPT : ui->has_known_good ? LUI_ACT_RETURN : LUI_ACT_REINSTALL, 0); break;
    case T_DETAILS:
    case T_OPEN_SETTINGS: lui_show_settings(ui, 1, now); break;
    case T_BACK: lui_show_settings(ui, 0, now); break;
    case T_OPEN_LOGS: push_action(ui, LUI_ACT_OPEN_LOGS, 0); break;
    case T_RETURN:
        lui_show_settings(ui, 0, now);
        push_action(ui, LUI_ACT_RETURN, 0);
        break;
    case T_REINSTALL:
        if (!ui->confirming) {
            set_confirming(ui, 1);
            break;
        }
        lui_show_settings(ui, 0, now);
        push_action(ui, LUI_ACT_REINSTALL, 0);
        break;
    case T_COPY: push_action(ui, LUI_ACT_COPY, 0); break;
    case T_CLOSE: push_action(ui, LUI_ACT_CLOSE, 0); break;
    case T_ACCEPT: push_action(ui, LUI_ACT_ACCEPT, 0); break;
    case T_SAFE: push_action(ui, ui->has_known_good ? LUI_ACT_RETURN : LUI_ACT_CLOSE, 0); break;
    default:
        if (id >= FILE_ID && id - FILE_ID < ui->change_count) push_action(ui, LUI_ACT_REVEAL, id - FILE_ID);
        break;
    }
    ui->dirty = 1;
}

void lui_pointer_move(Lui *ui, float x, float y, double now) {
    ui->px = x;
    ui->py = y;
    ui->pointer_in = 1;
    update_hover(ui, now);
}

void lui_pointer_leave(Lui *ui, double now) {
    ui->pointer_in = 0;
    update_hover(ui, now);
}

void lui_pointer_down(Lui *ui, float x, float y, double now) {
    const Target *t;
    lui_pointer_move(ui, x, y, now);
    t = target_at(ui, x, y);
    if (ui->focus_visible) ui->dirty = 1;
    ui->focus_visible = 0;
    if (t && t->button && t->enabled) {
        ui->pressed = t->id;
        ui->focused = t->id;
        anim_to(&ui->press[t->id], 1, now, 0.12f, EASE);
        ui->dirty = 1;
        return;
    }
    ui->focused = -1;
    if (!t && ui->platform != LUI_WINDOWS) push_action(ui, LUI_ACT_DRAG, 0);
}

void lui_pointer_up(Lui *ui, float x, float y, double now) {
    const Target *t = target_at(ui, x, y);
    int pressed = ui->pressed;
    ui->pressed = -1;
    if (pressed < 0) return;
    anim_to(&ui->press[pressed], 0, now, 0.12f, EASE);
    ui->dirty = 1;
    if (t && t->id == pressed && t->enabled) activate(ui, pressed, now);
}

static int scroll_region(Lui *ui, int region, float dy) {
    float before = ui->scroll[region];
    ui->scroll[region] = clampf(before + dy, 0, ui->scroll_max[region]);
    return ui->scroll[region] != before;
}

void lui_scroll(Lui *ui, float x, float y, float dy, double now) {
    int changed = 0;
    (void)now;
    if (view_wanted(ui, V_SETTINGS)) {
        if (ui->scroll_max[R_LOG] > 0 && inside(intersect(ui->scroll_view[R_LOG], ui->scroll_view[R_ROWS]), x, y))
            changed = scroll_region(ui, R_LOG, dy);
        if (!changed && inside(ui->scroll_view[R_ROWS], x, y)) changed = scroll_region(ui, R_ROWS, dy);
    } else if (view_wanted(ui, V_CHANGES) && inside(ui->scroll_view[R_FILES], x, y)) {
        changed = scroll_region(ui, R_FILES, dy);
    }
    if (changed) {
        ui->dirty = 1;
        update_hover(ui, now);
    }
}

static void focus_step(Lui *ui, int back) {
    int order[MAX_TARGETS], n = 0, i, at = -1, next;
    for (i = 0; i < ui->target_count; i++)
        if (ui->targets[i].button && ui->targets[i].enabled) order[n++] = i;
    if (!n) return;
    for (i = 0; i < n; i++)
        if (ui->targets[order[i]].id == ui->focused) at = i;
    if (at < 0) next = back ? n - 1 : 0;
    else next = (at + (back ? n - 1 : 1)) % n;
    {
        const Target *t = &ui->targets[order[next]];
        ui->focused = t->id;
        if (t->region != R_NONE) {
            Rect v = ui->scroll_view[t->region];
            if (t->r.y <= v.y + 0.5f) scroll_region(ui, t->region, -(v.y - t->r.y) - 44);
            else if (t->r.y + t->r.h >= v.y + v.h - 0.5f) scroll_region(ui, t->region, 44);
        }
    }
    ui->focus_visible = 1;
    ui->dirty = 1;
}

void lui_key(Lui *ui, LuiKey key, int shift, double now) {
    int settings = view_wanted(ui, V_SETTINGS);
    switch (key) {
    case LUI_KEY_TAB: focus_step(ui, shift); break;
    case LUI_KEY_ESCAPE:
        if (settings) lui_show_settings(ui, 0, now);
        break;
    case LUI_KEY_SPACE:
    case LUI_KEY_ENTER:
        if (ui->focused >= 0 && target_by_id(ui, ui->focused)) {
            activate(ui, ui->focused, now);
            break;
        }
        if (key == LUI_KEY_SPACE || settings) break;
        if (ui->phase == LUI_CHANGED) activate(ui, T_ACCEPT, now);
        else if (ui->phase == LUI_IDLE) activate(ui, T_START, now);
        else if (ui->phase == LUI_FAILED) activate(ui, T_RETRY, now);
        break;
    case LUI_KEY_COPY:
        if (settings && *ui->log) push_action(ui, LUI_ACT_COPY, 0);
        break;
    }
}
