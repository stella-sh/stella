#ifndef STELLA_LAUNCHER_UI_H
#define STELLA_LAUNCHER_UI_H

#ifdef __cplusplus
extern "C" {
#endif

#define LUI_WIDTH 380
#define LUI_HEIGHT 460

typedef struct {
    float r, g, b, a;
} LuiColor;

typedef enum {
    LUI_FONT_DISPLAY,
    LUI_FONT_TEXT_400,
    LUI_FONT_TEXT_500,
    LUI_FONT_TEXT_600,
    LUI_FONT_TEXT_650,
    LUI_FONT_MONO,
    LUI_FONT_COUNT
} LuiFont;

typedef struct {
    LuiFont font;
    float size;
    float tracking;
    int tabular;
} LuiTextStyle;

typedef enum { LUI_PATH_MOVE, LUI_PATH_LINE, LUI_PATH_CUBIC, LUI_PATH_CLOSE } LuiPathVerb;

typedef struct {
    LuiPathVerb verb;
    float x, y, x1, y1, x2, y2;
} LuiPathOp;

typedef struct {
    float offset;
    LuiColor color;
} LuiStop;

typedef enum { LUI_PAINT_SOLID, LUI_PAINT_LINEAR, LUI_PAINT_RADIAL } LuiPaintKind;

typedef struct {
    LuiPaintKind kind;
    LuiColor color;
    float x1, y1, x2, y2, r;
    const LuiStop *stops;
    int stop_count;
} LuiPaint;

typedef struct {
    void *ctx;
    void (*fill_rect)(void *ctx, float x, float y, float w, float h, float radius, LuiColor color);
    void (*stroke_rect)(void *ctx, float x, float y, float w, float h, float radius, float width, LuiColor color);
    void (*fill_path)(void *ctx, const LuiPathOp *ops, int count, const LuiPaint *paint);
    void (*stroke_path)(void *ctx, const LuiPathOp *ops, int count, float width, LuiColor color);
    void (*metrics)(void *ctx, const LuiTextStyle *style, float *ascent, float *descent);
    float (*measure)(void *ctx, const LuiTextStyle *style, const char *text, int len);
    void (*draw_text)(void *ctx, const LuiTextStyle *style, float x, float y, LuiColor color, const char *text, int len);
    void (*push_clip)(void *ctx, float x, float y, float w, float h);
    void (*pop_clip)(void *ctx);
} LuiPainter;

typedef enum { LUI_LINUX, LUI_MACOS, LUI_WINDOWS } LuiPlatform;

typedef enum { LUI_IDLE, LUI_STARTING, LUI_RUNNING, LUI_STOPPING, LUI_FAILED, LUI_CHANGED } LuiPhase;

typedef struct {
    const char *path;
    const char *kind;
} LuiChange;

typedef struct {
    LuiPhase phase;
    const char *status;
    const char *reason;
    const char *title;
    const char *version;
    double progress, progress_to;
    int offer_recovery; // 0: Try again alone. 1: undo or repair. 2: Try again, undo below. 3: both side by side. 4: Close, or Stella's cloud.
    int can_repair;
    int has_known_good;
    const char *const *output;
    int output_count;
    const LuiChange *changes;
    int change_count;
    int more_changes;
} LuiState;

typedef enum {
    LUI_ACT_NONE,
    LUI_ACT_START,
    LUI_ACT_REPAIR,
    LUI_ACT_RETURN,
    LUI_ACT_REINSTALL,
    LUI_ACT_ACCEPT,
    LUI_ACT_SHUTDOWN,
    LUI_ACT_OPEN_LOGS,
    LUI_ACT_CLOSE,
    LUI_ACT_REVEAL,
    LUI_ACT_DRAG,
    LUI_ACT_COPY
} LuiActionKind;

typedef struct {
    LuiActionKind kind;
    int index;
} LuiAction;

typedef enum { LUI_KEY_ENTER, LUI_KEY_SPACE, LUI_KEY_ESCAPE, LUI_KEY_TAB, LUI_KEY_COPY } LuiKey;

typedef struct Lui Lui;

Lui *lui_new(LuiPlatform platform);
void lui_free(Lui *ui);
const char *lui_action_name(LuiActionKind kind);

void lui_set_dark(Lui *ui, int dark);
LuiColor lui_background(const Lui *ui);
void lui_set_state(Lui *ui, const LuiState *state, double now);
void lui_show_settings(Lui *ui, int open, double now);

int lui_paint(Lui *ui, const LuiPainter *painter, double now);
int lui_dirty(const Lui *ui);

void lui_pointer_move(Lui *ui, float x, float y, double now);
void lui_pointer_leave(Lui *ui, double now);
void lui_pointer_down(Lui *ui, float x, float y, double now);
void lui_pointer_up(Lui *ui, float x, float y, double now);
void lui_scroll(Lui *ui, float x, float y, float dy, double now);
void lui_key(Lui *ui, LuiKey key, int shift, double now);

int lui_next_action(Lui *ui, LuiAction *action);
const char *lui_log_text(const Lui *ui);

#ifdef __cplusplus
}
#endif

#endif
