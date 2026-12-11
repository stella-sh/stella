/* Placeholder: replaced by the GTK window. Reports no display, so the launcher runs without windows. */
#include "launcher_ui.h"
int sw_open_display(void) { return 0; }
int sw_init(Lui *ui) { (void)ui; return 0; }
void sw_run(void) {}
void sw_show(int focus) { (void)focus; }
void sw_hide(void) {}
void sw_invalidate(void) {}
void sw_lock(void) {}
void sw_unlock(void) {}
void sw_begin_drag(void) {}
void sw_copy_text(const char *t) { (void)t; }