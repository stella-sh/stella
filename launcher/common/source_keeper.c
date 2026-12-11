/* The decisions every launcher shares when Stella won't start or a move of its files was cut short
 * (source_keeper.h). No I/O. */
#if defined(__GNUC__) || defined(__clang__)
#pragma GCC diagnostic ignored "-Wunused-function"
#endif

#include "source_keeper.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "mini_json.h"

static char *sk_strdup(const char *s) {
    size_t n = strlen(s) + 1;
    char *out = (char *)malloc(n);
    if (!out) abort();
    memcpy(out, s, n);
    return out;
}

static int sk_object_name(const char *s) {
    size_t n = s ? strlen(s) : 0, i;
    if (n != 40 && n != 64) return 0;
    for (i = 0; i < n; i++)
        if (!((s[i] >= '0' && s[i] <= '9') || (s[i] >= 'a' && s[i] <= 'f'))) return 0;
    return 1;
}

int sk_journal_parse(const char *text, size_t len, SkJournal *out) {
    mj_value *json = text ? mj_parse(text, len) : NULL;
    const char *from = json ? mj_get_string(json, "from") : NULL, *to = json ? mj_get_string(json, "to") : NULL;
    const char *phase = json ? mj_get_string(json, "phase") : NULL;
    const mj_value *dirty, *receipt;
    memset(out, 0, sizeof(*out));
    if (!sk_object_name(from) || !sk_object_name(to) || !phase ||
        (strcmp(phase, "moving") && strcmp(phase, "moved") && strcmp(phase, "kept") && strcmp(phase, "taking-back"))) {
        mj_free(json);
        return 0;
    }
    out->from = sk_strdup(from);
    out->to = sk_strdup(to);
    out->phase = sk_strdup(phase);
    dirty = mj_get(json, "dirty");
    if (dirty && dirty->type == MJ_ARRAY && dirty->count) {
        size_t i;
        out->dirty = (char **)calloc(dirty->count, sizeof(char *));
        if (!out->dirty) abort();
        for (i = 0; i < dirty->count; i++)
            if (dirty->items[i].type == MJ_STRING) out->dirty[out->dirty_count++] = sk_strdup(dirty->items[i].string);
    }
    receipt = mj_get(json, "receipt");
    out->has_receipt = receipt && receipt->type == MJ_OBJECT;
    mj_free(json);
    return 1;
}

void sk_journal_free(SkJournal *j) {
    size_t i;
    free(j->from);
    free(j->to);
    free(j->phase);
    for (i = 0; i < j->dirty_count; i++) free(j->dirty[i]);
    free(j->dirty);
    memset(j, 0, sizeof(*j));
}

char *sk_journal_text(const char *from, const char *to, double at_ms) {
    char *qf = mj_quote(from), *qt = mj_quote(to), *text;
    size_t n = strlen(qf) + strlen(qt) + 96;
    text = (char *)malloc(n);
    if (!text) abort();
    snprintf(text, n, "{\"from\":%s,\"to\":%s,\"phase\":\"moving\",\"dirty\":[],\"at\":%.0f}", qf, qt, at_ms);
    free(qf);
    free(qt);
    return text;
}

int sk_journal_dirty(const SkJournal *j, const char *path) {
    size_t i;
    for (i = 0; i < j->dirty_count; i++)
        if (!strcmp(j->dirty[i], path)) return 1;
    return 0;
}

SkSettleStep sk_settle_step(const SkJournal *j, const char *head, int from_signed, int to_signed) {
    if (!strcmp(j->phase, "kept")) return SK_SETTLE_KEPT;
    if (strcmp(head, j->from) && strcmp(head, j->to)) return SK_SETTLE_NOT_AN_END;
    if (from_signed < 0 || to_signed < 0) return SK_SETTLE_CHECK_SIGNATURES;
    if (!from_signed || !to_signed) return SK_SETTLE_UNSIGNED;
    return !strcmp(j->phase, "taking-back") || !strcmp(head, j->from) ? SK_SETTLE_ON_FROM : SK_SETTLE_ON_TO;
}

int sk_settle_drops_journal(SkSettleStep settled, int has_receipt) {
    return settled == SK_SETTLE_ON_FROM || !has_receipt;
}

static int sk_null_object(const char *sha) {
    for (; *sha; sha++)
        if (*sha != '0') return 0;
    return 1;
}

int sk_raw_diff_blobs(const char *record, char from_blob[65], char to_blob[65]) {
    from_blob[0] = to_blob[0] = 0;
    if (sscanf(record, ":%*s %*s %64s %64s", from_blob, to_blob) != 2) return 0;
    if (sk_null_object(from_blob)) from_blob[0] = 0;
    if (sk_null_object(to_blob)) to_blob[0] = 0;
    return 1;
}

int sk_index_entry(const char *line, char blob[65], const char **path) {
    const char *tab = strchr(line, '\t');
    blob[0] = 0;
    if (!tab || sscanf(line, "%*s %64s", blob) != 1) return 0;
    *path = tab + 1;
    return 1;
}

SkPathStep sk_settle_path(const char *now, const char *target, const char *other, const char *in_index, int partial) {
    int restorable = *target || in_index;
    if (*now && strcmp(now, target) && strcmp(now, other)) {
        if (partial < 0) return SK_PATH_CHECK_PARTIAL;
        if (!partial) return restorable ? SK_PATH_KEPT_RESTORE : SK_PATH_KEPT;
    }
    /* One end's content (or part of it, as git was writing it), or nothing: git's own doing, or not
     * done yet. */
    if (!strcmp(now, target) && !strcmp(in_index ? in_index : "", target)) return SK_PATH_OURS_THERE;
    if (restorable) return SK_PATH_OURS_RESTORE;
    return *now ? SK_PATH_OURS_REMOVE : SK_PATH_OURS_THERE;
}

SkRecoverStep sk_recover_first(int has_known_good, const char *head_tree, const char *known_tree,
                               const char *fallback_list) {
    if (!has_known_good || !head_tree || !*head_tree || !known_tree || !*known_tree) return SK_RECOVER_NOTHING;
    if (!strcmp(head_tree, known_tree)) return SK_RECOVER_NOTHING;
    if (fallback_list && strstr(fallback_list, head_tree)) return SK_RECOVER_NOTHING;
    return SK_RECOVER_RETURN_WITH_OWN;
}

SkRecoverStep sk_recover_next(SkRecoverStep tried, int rc) {
    if (rc == 0) return SK_RECOVER_RESTART;
    if (tried == SK_RECOVER_RETURN_WITH_OWN && rc > 0) return SK_RECOVER_RETURN_WITHOUT_OWN;
    return SK_RECOVER_NOTHING;
}

char *sk_fallback_line(const char *head_tree, const char *engine) {
    const char *e = engine && *engine ? engine : "electron";
    size_t n = strlen(head_tree) + strlen(e) + 3;
    char *line = (char *)malloc(n);
    if (!line) abort();
    snprintf(line, n, "%s %s\n", head_tree, e);
    return line;
}

int sk_early_crash(SkEarlyCrashes *c, const char *head_tree, const char *engine, double since_ready,
                   double stable_seconds) {
    char *key;
    size_t n;
    if (since_ready >= stable_seconds) {
        c->count = 0;
        return 0;
    }
    n = strlen(head_tree ? head_tree : "") + strlen(engine ? engine : "") + 16;
    key = (char *)malloc(n);
    if (!key) abort();
    snprintf(key, n, "%s|%s%s", head_tree ? head_tree : "", engine && *engine ? "rune:" : "electron",
             engine && *engine ? engine : "");
    if (!c->key || strcmp(c->key, key)) {
        free(c->key);
        c->key = key;
        c->count = 0;
    } else {
        free(key);
    }
    return ++c->count;
}

void sk_early_crashes_reset(SkEarlyCrashes *c) {
    free(c->key);
    c->key = NULL;
    c->count = 0;
}

int sk_find_return(const char *log, char **ret, char **parent) {
    const char *line = log;
    *ret = *parent = NULL;
    while (line && *line) {
        const char *end = strchr(line, '\n'), *tab, *tab2, *space, *subject, *subject_end;
        size_t n = end ? (size_t)(end - line) : strlen(line);
        tab = (const char *)memchr(line, '\t', n);
        tab2 = tab ? (const char *)memchr(tab + 1, '\t', n - (size_t)(tab + 1 - line)) : NULL;
        if (tab2 && (size_t)(tab2 - tab - 1) == strlen("stella@localhost") &&
            !memcmp(tab + 1, "stella@localhost", (size_t)(tab2 - tab - 1))) {
            subject = tab2 + 1;
            subject_end = line + n;
            while (subject < subject_end && (*subject == ' ' || *subject == '\t')) subject++;
            while (subject_end > subject && (subject_end[-1] == ' ' || subject_end[-1] == '\t' || subject_end[-1] == '\r'))
                subject_end--;
            space = (const char *)memchr(line, ' ', (size_t)(tab - line));
            if ((size_t)(subject_end - subject) == strlen(SK_RETURN_SUBJECT) &&
                !memcmp(subject, SK_RETURN_SUBJECT, strlen(SK_RETURN_SUBJECT)) && space && space + 1 < tab &&
                !memchr(space + 1, ' ', (size_t)(tab - space - 1)) && space > line) {
                size_t a = (size_t)(space - line), b = (size_t)(tab - space - 1);
                *ret = (char *)malloc(a + 1);
                *parent = (char *)malloc(b + 1);
                if (!*ret || !*parent) abort();
                memcpy(*ret, line, a);
                (*ret)[a] = 0;
                memcpy(*parent, space + 1, b);
                (*parent)[b] = 0;
                return 1;
            }
        }
        line = end ? end + 1 : NULL;
    }
    return 0;
}