#ifndef STELLA_SETUP_QUEUE_H
#define STELLA_SETUP_QUEUE_H

/* ---- The setup counts' queue ----
 *
 * What the Linux and Windows launchers do with <root>/setup-counts.jsonl, the
 * setup_outcome events (setup_report.h) waiting for the telemetry worker
 * (workers/telemetry/src/counts.ts). The macOS launcher keeps the same rules in
 * SetupReport.swift. Each launcher brings the file lock, the durable write, the
 * POST and the sender thread; the decisions are here.
 *
 * - One line per event ({"eventId","occurredAtMs","event"}), its eventId made
 *   once and kept through every resend and relaunch: the worker's ledger takes
 *   an id once, so a resend never counts twice.
 * - Saved (and synced to disk) before anything is sent. Appends, removals and a
 *   stage file's end all happen under the queue's lock; a send holds it only to
 *   pick a batch and again to remove what the worker answered for, so lines
 *   added meanwhile stay.
 * - Removed only when the worker says so: listed in `stored` or `rejected` of a
 *   2xx, or any 2xx from a worker that predates those lists (it answers
 *   {"accepted":n}). `deferred`, unlisted ids and every other answer keep it.
 * - The worker rejects an event it can't take inside its 2xx answer, so a 400 or
 *   413 (a body it can't read at all) keeps the batch and waits like any failure.
 * - Kept up to SETUP_QUEUE_MAX_BYTES (oldest dropped past that) and for 30 days
 *   from when it happened, as long as the worker takes it.
 * - Retried while the launcher runs, SETUP_QUEUE_RETRY_MIN_MS doubling to
 *   SETUP_QUEUE_RETRY_MAX_MS with a quarter's jitter, or the worker's
 *   Retry-After; every launch tries again.
 * - Each line belongs to the counts generation it was counted in (after a tab:
 *   SETUP_GEN_TAG and the generation, never sent). Stella writes a new
 *   generation to <data>/telemetry/anonymous-counts-consent ({"gen":"..."})
 *   each time the counts are turned off, so a line from an earlier one was
 *   counted before a turn-off and never goes, even when the counts were turned
 *   on again while no launcher ran. No file is the first generation (""), as is
 *   a line without the tag. While the file can't be read, nothing is sent or
 *   removed. */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "mini_json.h"

#define SETUP_QUEUE_MAX_EVENTS 20                      /* ANONYMOUS_COUNTS_MAX_EVENTS */
#define SETUP_QUEUE_MAX_BODY 8192                      /* ANONYMOUS_COUNTS_MAX_BODY_BYTES */
#define SETUP_QUEUE_ENVELOPE 320                       /* room kept for the batch around the events */
#define SETUP_QUEUE_MAX_AGE_MS (30LL * 24 * 60 * 60 * 1000) /* the worker takes events this old */
#define SETUP_QUEUE_MAX_BYTES (2L * 1024 * 1024)
#define SETUP_QUEUE_RETRY_MIN_MS 5000LL
#define SETUP_QUEUE_RETRY_MAX_MS (15LL * 60 * 1000)
#define SETUP_QUEUE_RETRY_AFTER_MAX_MS (60LL * 60 * 1000)
#define SETUP_GEN_MAX 64                               /* Stella's generations are UUIDs */
#define SETUP_GEN_TAG "\tgen="
#define SETUP_GEN_UNKNOWN "?"                          /* counted while the generation couldn't be read: never sent */

/* The generation in the text of Stella's anonymous-counts-consent file into out
 * (SETUP_GEN_MAX + 1 bytes): 1, or 0 when it doesn't name one the launcher can
 * keep (Stella's own rule: an object whose "gen" is a non-empty string, compared
 * exactly). A missing file is the first generation, "", which the caller knows. */
static int setup_gen_parse(const char *text, size_t len, char *out) {
    mj_value *json = text ? mj_parse(text, len) : NULL;
    const char *gen = json && json->type == MJ_OBJECT ? mj_get_string(json, "gen") : NULL;
    size_t n = gen ? strlen(gen) : 0, i;
    int ok = n > 0 && n <= SETUP_GEN_MAX;
    for (i = 0; ok && i < n; i++)
        ok = gen[i] > ' ' && gen[i] < 127 && gen[i] != '"' && gen[i] != '\\' && gen[i] != '?';
    if (ok) memcpy(out, gen, n + 1);
    else out[0] = 0;
    mj_free(json);
    return ok;
}

/* A queued line's event (what is sent) is line[0..return); its generation is
 * *gen[0..*gen_len) ("" for a line from before generations). */
static size_t setup_queue_line_body(const char *line, size_t len, const char **gen, size_t *gen_len) {
    size_t n = strlen(SETUP_GEN_TAG), i;
    for (i = 0; n <= len && i <= len - n; i++)
        if (!memcmp(line + i, SETUP_GEN_TAG, n)) {
            *gen = line + i + n;
            *gen_len = len - i - n;
            return i;
        }
    *gen = "";
    *gen_len = 0;
    return len;
}

static int setup_queue_line_in(const char *line, size_t len, const char *gen) {
    const char *have;
    size_t have_len;
    setup_queue_line_body(line, len, &have, &have_len);
    return have_len == strlen(gen) && !memcmp(have, gen, have_len);
}

/* The next line of a queue's text from *p (without its newline); 0 at the end. */
static int setup_queue_next(const char **p, const char **line, size_t *len) {
    while (**p == '\n' || **p == '\r') (*p)++;
    if (!**p) return 0;
    *line = *p;
    while (**p && **p != '\n') (*p)++;
    *len = (size_t)(*p - *line);
    while (*len && ((*line)[*len - 1] == '\r' || (*line)[*len - 1] == ' ')) (*len)--;
    return 1;
}

/* Where needle is in line[0..len), or NULL. */
static const char *setup_queue_find(const char *line, size_t len, const char *needle) {
    size_t n = strlen(needle), i;
    for (i = 0; n <= len && i <= len - n; i++)
        if (!memcmp(line + i, needle, n)) return line + i;
    return NULL;
}

/* A queued line's eventId into out[37]; 0 when it has none the worker would take. */
static int setup_queue_line_id(const char *line, size_t len, char out[37]) {
    const char *at = setup_queue_find(line, len, "\"eventId\":\"");
    if (!at) return 0;
    at += strlen("\"eventId\":\"");
    if ((size_t)(at - line) + 37 > len || at[36] != '"') return 0;
    memcpy(out, at, 36);
    out[36] = 0;
    return setup_is_install_id(out);
}

static long long setup_queue_line_time(const char *line, size_t len) {
    const char *at = setup_queue_find(line, len, "\"occurredAtMs\":");
    long long t = 0;
    if (!at) return 0;
    for (at += strlen("\"occurredAtMs\":"); at < line + len && *at >= '0' && *at <= '9'; at++) t = t * 10 + (*at - '0');
    return t;
}

static int setup_queue_has(const char *text, const char *id) {
    const char *p = text ? text : "", *line;
    size_t len;
    char have[37];
    while (setup_queue_next(&p, &line, &len))
        if (setup_queue_line_id(line, len, have) && !strcmp(have, id)) return 1;
    return 0;
}

/* The queue with `add` appended (unless its id is already there) as counted in
 * generation add_gen, lines the worker would never take (no valid id, older than
 * it keeps) left out, and the oldest dropped past SETUP_QUEUE_MAX_BYTES; with
 * gen (the current generation; NULL while it can't be read), every line from
 * another one left out too. *dropped counts what was left out, *stale (may be
 * NULL) how much of that was from another generation. Malloc'd. */
static char *setup_queue_compact(const char *text, const char *add, const char *add_gen, long long now,
                                 const char *gen, int *dropped, int *stale) {
    const char *p = text ? text : "", *line;
    size_t len, total = 0, cap = (text ? strlen(text) : 0) + (add ? strlen(add) : 0) + strlen(SETUP_GEN_TAG) +
                                 (add_gen ? strlen(add_gen) : 0) + 2,
                off = 0;
    char *out = (char *)malloc(cap + 1), id[37], add_id[37];
    int has_add = add && setup_queue_line_id(add, strlen(add), add_id);
    int other = 0;
    *dropped = 0;
    if (!out) abort();
    if (!add_gen) add_gen = "";
    if (has_add && gen && strcmp(add_gen, gen)) {
        has_add = 0; /* counted before the last turn-off */
        other++;
    }
    while (setup_queue_next(&p, &line, &len)) {
        long long at;
        if (!setup_queue_line_id(line, len, id) || ((at = setup_queue_line_time(line, len)) > 0 &&
                                                     at < now - SETUP_QUEUE_MAX_AGE_MS)) {
            (*dropped)++;
            continue;
        }
        if (gen && !setup_queue_line_in(line, len, gen)) {
            other++;
            continue;
        }
        if (has_add && !strcmp(id, add_id)) has_add = 0; /* already queued: the same event */
        memcpy(out + off, line, len);
        off += len;
        out[off++] = '\n';
    }
    if (has_add) {
        size_t n = strlen(add);
        while (n && (add[n - 1] == '\n' || add[n - 1] == '\r')) n--;
        memcpy(out + off, add, n);
        off += n;
        if (*add_gen) {
            memcpy(out + off, SETUP_GEN_TAG, strlen(SETUP_GEN_TAG));
            off += strlen(SETUP_GEN_TAG);
            memcpy(out + off, add_gen, strlen(add_gen));
            off += strlen(add_gen);
        }
        out[off++] = '\n';
    }
    *dropped += other;
    if (stale) *stale = other;
    out[off] = 0;
    total = off;
    if (total > (size_t)SETUP_QUEUE_MAX_BYTES) {
        char *start = out;
        while (total > (size_t)SETUP_QUEUE_MAX_BYTES) {
            char *nl = strchr(start, '\n');
            if (!nl) break;
            total -= (size_t)(nl + 1 - start);
            start = nl + 1;
            (*dropped)++;
        }
        memmove(out, start, total + 1);
    }
    return out;
}

/* The queue without the lines whose ids are listed. Malloc'd. */
static char *setup_queue_without(const char *text, char (*ids)[37], int count) {
    const char *p = text ? text : "", *line;
    size_t len, off = 0;
    char *out = (char *)malloc((text ? strlen(text) : 0) + 1), id[37];
    if (!out) abort();
    while (setup_queue_next(&p, &line, &len)) {
        int i, gone = 0;
        if (setup_queue_line_id(line, len, id))
            for (i = 0; i < count && !gone; i++) gone = !strcmp(ids[i], id);
        if (gone) continue;
        memcpy(out + off, line, len);
        off += len;
        out[off++] = '\n';
    }
    out[off] = 0;
    return out;
}

/* A sender's state between rounds (one per process, used under its send lock). */
typedef struct {
    int failures;       /* rounds in a row the worker didn't answer for anything */
    unsigned seed;
} SetupQueueSender;

typedef struct {
    char ids[SETUP_QUEUE_MAX_EVENTS][37];
    int count;
    int started;   /* a batch of install `started` events (an older worker refuses those) */
    char *events;  /* the lines joined with commas, malloc'd */
} SetupQueueBatch;

/* Up to SETUP_QUEUE_MAX_EVENTS of the oldest events of generation gen, all `started` or
 * none, within the worker's body size. 0 when none waits. */
static int setup_queue_pick(const char *text, const char *gen, SetupQueueBatch *b) {
    const char *p = text ? text : "", *line;
    size_t len, off = 0, room = SETUP_QUEUE_MAX_BODY - SETUP_QUEUE_ENVELOPE;
    int limit = SETUP_QUEUE_MAX_EVENTS;
    char id[37];
    memset(b, 0, sizeof(*b));
    b->started = -1;
    b->events = (char *)malloc(room + 1);
    if (!b->events) abort();
    b->events[0] = 0;
    while (b->count < limit && setup_queue_next(&p, &line, &len)) {
        int started;
        const char *line_gen;
        size_t gen_len;
        if (!setup_queue_line_id(line, len, id) || !setup_queue_line_in(line, len, gen)) continue;
        len = setup_queue_line_body(line, len, &line_gen, &gen_len); /* the tag stays here */
        started = setup_queue_find(line, len, SETUP_STARTED_MARK) != NULL;
        if (b->started >= 0 && started != b->started) continue;
        if (off + len + 1 > room) {
            if (b->count) break;
            continue; /* can't go in any batch; the worker would refuse it whole */
        }
        if (b->count) b->events[off++] = ',';
        memcpy(b->events + off, line, len);
        off += len;
        b->events[off] = 0;
        b->started = started;
        memcpy(b->ids[b->count++], id, 37);
    }
    return b->count;
}

static void setup_queue_batch_free(SetupQueueBatch *b) {
    free(b->events);
    b->events = NULL;
}

enum {
    SETUP_QUEUE_ANSWERED = 0, /* the worker answered for the batch: remove what it listed */
    SETUP_QUEUE_UNTAKEN = 2   /* not taken (unreachable, 4xx, 5xx, 429, ...): keep it all and wait */
};

static int setup_queue_listed(const mj_value *list, const char *id) {
    size_t i;
    if (!list || list->type != MJ_ARRAY) return 0;
    for (i = 0; i < list->count; i++) {
        const mj_value *item = &list->items[i];
        const char *v = item->type == MJ_STRING ? item->string : mj_get_string(item, "eventId");
        if (v && !strcmp(v, id)) return 1;
    }
    return 0;
}

/* What the worker's answer means for a batch; for SETUP_QUEUE_ANSWERED, the ids to remove
 * into remove[] (*removed of them) and *deferred how many it asked to have again later. */
static int setup_queue_answer(int status, const char *body, const SetupQueueBatch *b,
                              char (*remove)[37], int *removed, int *deferred) {
    *removed = 0;
    *deferred = 0;
    if (status >= 200 && status < 300) {
        mj_value *json = body && *body ? mj_parse(body, strlen(body)) : NULL;
        const mj_value *stored = mj_get(json, "stored");
        int i;
        if (!stored || stored->type != MJ_ARRAY) {
            /* A worker from before the lists: a 2xx took the whole batch. */
            for (i = 0; i < b->count; i++) memcpy(remove[(*removed)++], b->ids[i], 37);
        } else {
            const mj_value *rejected = mj_get(json, "rejected"), *later = mj_get(json, "deferred");
            for (i = 0; i < b->count; i++) {
                if (setup_queue_listed(stored, b->ids[i]) || setup_queue_listed(rejected, b->ids[i]))
                    memcpy(remove[(*removed)++], b->ids[i], 37);
                else if (setup_queue_listed(later, b->ids[i]))
                    (*deferred)++;
            }
        }
        mj_free(json);
        return SETUP_QUEUE_ANSWERED;
    }
    return SETUP_QUEUE_UNTAKEN;
}

static unsigned setup_queue_random(SetupQueueSender *s) {
    s->seed = s->seed * 1103515245u + 12345u;
    return (s->seed >> 8) & 0xffffff;
}

/* d with up to a quarter more or less. */
static long long setup_queue_jitter(SetupQueueSender *s, long long d) {
    long long spread = d / 4;
    return spread > 0 ? d - spread + (long long)(setup_queue_random(s) % (unsigned)(2 * spread + 1)) : d;
}

/* The wait after a round that sent nothing that was taken. */
static long long setup_queue_backoff(SetupQueueSender *s, long long retry_after_ms) {
    long long d = SETUP_QUEUE_RETRY_MIN_MS;
    int i;
    s->failures++;
    for (i = 1; i < s->failures && d < SETUP_QUEUE_RETRY_MAX_MS; i++) d *= 2;
    if (d > SETUP_QUEUE_RETRY_MAX_MS) d = SETUP_QUEUE_RETRY_MAX_MS;
    d = setup_queue_jitter(s, d);
    if (retry_after_ms > SETUP_QUEUE_RETRY_AFTER_MAX_MS) retry_after_ms = SETUP_QUEUE_RETRY_AFTER_MAX_MS;
    return retry_after_ms > d ? retry_after_ms : d;
}

/* After a round: how long until the next (0: at once, more may go now). */
static long long setup_queue_after(SetupQueueSender *s, int verdict, const SetupQueueBatch *b, int removed,
                                   long long retry_after_ms) {
    if (verdict == SETUP_QUEUE_ANSWERED && removed > 0) {
        s->failures = 0;
        /* What it deferred (ahead of its clock) or didn't list waits; the rest may go now. */
        return removed < b->count ? setup_queue_backoff(s, retry_after_ms) : 0;
    }
    return setup_queue_backoff(s, retry_after_ms);
}

#ifndef _WIN32
/* Retry-After in curl's dump of a response's headers (seconds only), in ms; 0 if none. */
static long long setup_queue_retry_after(const char *headers) {
    const char *p = headers;
    while (p && *p) {
        const char *nl = strchr(p, '\n');
        size_t len = nl ? (size_t)(nl - p) : strlen(p);
        if (len > 12) {
            char name[13];
            size_t i;
            for (i = 0; i < 12; i++) name[i] = (char)((p[i] >= 'A' && p[i] <= 'Z') ? p[i] + 32 : p[i]);
            name[12] = 0;
            if (!strcmp(name, "retry-after:")) {
                long long v = 0;
                const char *q = p + 12;
                while (*q == ' ') q++;
                while (*q >= '0' && *q <= '9') v = v * 10 + (*q++ - '0');
                return v * 1000;
            }
        }
        p = nl ? nl + 1 : NULL;
    }
    return 0;
}
#endif

/* ---- Stage files ----
 * setup-<stage>.json also carries the id its ending will be counted under
 * ("eventId", made at its start) and, until it is queued, an install's
 * `started` line ("pending"). Both are written and removed under the queue's
 * lock, so a launcher stopped anywhere in between leaves either the event in the
 * queue or the stage file to count it from, never both counted: a stage file
 * whose ending id is already queued was ended.
 * It also names the counts generation the stage started in ("gen"; none: the
 * first): its `started`, its ending and an `abandoned` for it belong to that
 * one, so a stage from before a turn-off is never counted after it. */

/* A JSON string's content (the line has no characters that need escaping beyond \" and \\). */
static char *setup_queue_json_string(const char *s) {
    size_t n = strlen(s), i, off = 0;
    char *out = (char *)malloc(n * 2 + 3);
    if (!out) abort();
    out[off++] = '"';
    for (i = 0; i < n; i++) {
        if (s[i] == '"' || s[i] == '\\') out[off++] = '\\';
        if (s[i] == '\n' || s[i] == '\r') continue;
        out[off++] = s[i];
    }
    out[off++] = '"';
    out[off] = 0;
    return out;
}

#endif
