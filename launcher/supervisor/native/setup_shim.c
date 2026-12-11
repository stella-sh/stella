/* The setup counts' decisions, shared with every launcher (launcher/common/setup_queue.h and setup_report.h, both
 * header-only), exposed to the Rust supervisor (src/setup.rs). The supervisor brings the files, the lock, the POST
 * and the sender thread, as each launcher always did; what a line looks like, what a batch holds, what the worker's
 * answer removes and when to try again stay in the headers. */
#include <stdlib.h>
#include <string.h>
#include "setup_report.h"
#include "setup_queue.h"

void ss_free(void *p) { free(p); }

int ss_gen_parse(const char *text, size_t len, char *out) { return setup_gen_parse(text, len, out); }

char *ss_compact(const char *text, const char *add, const char *add_gen, long long now, const char *gen, int *dropped,
                 int *stale) {
    return setup_queue_compact(text, add, add_gen, now, gen, dropped, stale);
}

char *ss_without(const char *text, const char *ids, int count) {
    char(*list)[37] = (char(*)[37])malloc((size_t)(count > 0 ? count : 1) * 37);
    char *out;
    int i;
    if (!list) abort();
    for (i = 0; i < count; i++) memcpy(list[i], ids + (size_t)i * 37, 37);
    out = setup_queue_without(text, list, count);
    free(list);
    return out;
}

int ss_has(const char *text, const char *id) { return setup_queue_has(text, id); }

/* ids_out: SETUP_QUEUE_MAX_EVENTS * 37 bytes (NUL-terminated ids); *events: the batch's events, comma-joined. */
int ss_pick(const char *text, const char *gen, char *ids_out, char **events) {
    SetupQueueBatch b;
    int i, n = setup_queue_pick(text, gen, &b);
    for (i = 0; i < n; i++) memcpy(ids_out + (size_t)i * 37, b.ids[i], 37);
    *events = b.events;
    return n;
}

int ss_answer(int status, const char *body, const char *ids, int count, char *remove_out, int *removed, int *deferred) {
    SetupQueueBatch b;
    int i, verdict;
    memset(&b, 0, sizeof b);
    for (i = 0; i < count && i < SETUP_QUEUE_MAX_EVENTS; i++) memcpy(b.ids[i], ids + (size_t)i * 37, 37);
    b.count = i;
    verdict = setup_queue_answer(status, body, &b, (char(*)[37])remove_out, removed, deferred);
    return verdict;
}

static SetupQueueSender sender;
void ss_seed(unsigned seed) { if (!sender.seed) sender.seed = seed; }
long long ss_backoff(long long retry_after_ms) { return setup_queue_backoff(&sender, retry_after_ms); }
long long ss_after(int verdict, int count, int removed, long long retry_after_ms) {
    SetupQueueBatch b;
    memset(&b, 0, sizeof b);
    b.count = count;
    return setup_queue_after(&sender, verdict, &b, removed, retry_after_ms);
}

const char *ss_failure_cause(const char *message) { return setup_failure_cause(message); }
const char *ss_step_name(const char *step) { return setup_step_name(step); }
const char *ss_exit_code(unsigned long code) { return setup_startup_exit_code(code); }
#ifndef _WIN32
const char *ss_signal(int signal_number) { return setup_startup_signal(signal_number); }
#endif
int ss_is_install_id(const char *id) { return setup_is_install_id(id); }
char *ss_json_string(const char *s) { return setup_queue_json_string(s); }
const char *ss_start_kind(const char *ready_text, const char *version) { return setup_start_kind(ready_text, version); }