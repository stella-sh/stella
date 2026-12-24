#if defined(__GNUC__) || defined(__clang__)
#pragma GCC diagnostic ignored "-Wunused-function"
#endif

#include "source_keeper.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "mini_json.h"
#include "pq/stella_pq.h"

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

#include <stdarg.h>

typedef struct {
    char **items;
    size_t count, cap;
} SkList;

static void sl_add(SkList *l, const char *s) {
    if (l->count == l->cap) {
        l->cap = l->cap ? l->cap * 2 : 16;
        l->items = (char **)realloc(l->items, l->cap * sizeof(char *));
        if (!l->items) abort();
    }
    l->items[l->count++] = sk_strdup(s);
}

static void sl_clear(SkList *l) {
    size_t i;
    for (i = 0; i < l->count; i++) free(l->items[i]);
    free(l->items);
    memset(l, 0, sizeof(*l));
}

static int sk_str_cmp(const void *a, const void *b) { return strcmp(*(char *const *)a, *(char *const *)b); }

static int sl_sorted_has(const SkList *sorted, const char *s) {
    return sorted->count && bsearch(&s, sorted->items, sorted->count, sizeof(char *), sk_str_cmp) != NULL;
}

static char *sk_vfmt(const char *fmt, va_list ap) {
    va_list again;
    int n;
    char *out;
    va_copy(again, ap);
    n = vsnprintf(NULL, 0, fmt, ap);
    if (n < 0) abort();
    out = (char *)malloc((size_t)n + 1);
    if (!out) abort();
    vsnprintf(out, (size_t)n + 1, fmt, again);
    va_end(again);
    return out;
}

static char *sk_fmt(const char *fmt, ...) {
    va_list ap;
    char *out;
    va_start(ap, fmt);
    out = sk_vfmt(fmt, ap);
    va_end(ap);
    return out;
}

static void sk_logf(const SkHost *h, const char *fmt, ...) {
    va_list ap;
    char *line;
    va_start(ap, fmt);
    line = sk_vfmt(fmt, ap);
    va_end(ap);
    h->log(h, line);
    free(line);
}

static void sk_failf(const SkHost *h, const char *fmt, ...) {
    va_list ap;
    char *message;
    va_start(ap, fmt);
    message = sk_vfmt(fmt, ap);
    va_end(ap);
    h->fail(h, message);
    free(message);
}

static char *sk_error_copy(const SkHost *h) {
    const char *e = h->error(h);
    return sk_strdup(e ? e : "");
}

static int sk_space(char c) { return c == ' ' || c == '\n' || c == '\r' || c == '\t'; }

static char *sk_trimmed(const char *s) {
    const char *end;
    size_t n;
    char *out;
    while (*s && sk_space(*s)) s++;
    end = s + strlen(s);
    while (end > s && sk_space(end[-1])) end--;
    n = (size_t)(end - s);
    out = (char *)malloc(n + 1);
    if (!out) abort();
    memcpy(out, s, n);
    out[n] = 0;
    return out;
}

void sk_run_free(SkRun *r) {
    free(r->out);
    free(r->err);
    memset(r, 0, sizeof(*r));
}

static int sk_git_raw(const SkHost *h, const char *const *args, const char *const *env, SkRun *r) {
    memset(r, 0, sizeof(*r));
    if (h->git(h, args, env, r) != 0) {
        sk_run_free(r);
        return -1;
    }
    if (!r->out) r->out = sk_strdup("");
    if (!r->err) r->err = sk_strdup("");
    return 0;
}

static void sk_git_failed(const SkHost *h, const char *command, const SkRun *r) {
    char *detail = sk_trimmed(r->err);
    if (*detail) sk_failf(h, "git %s failed: %s", command, detail);
    else if (h->kind == SK_HOST_WINDOWS) sk_failf(h, "git %s failed: exit %lu", command, (unsigned long)(unsigned)r->code);
    else sk_failf(h, "git %s failed: exit %d", command, r->code);
    free(detail);
}

static char *sk_git(const SkHost *h, const char *const *args, const char *const *env) {
    SkRun r;
    char *out;
    if (sk_git_raw(h, args, env, &r) != 0) return NULL;
    if (r.code != 0) {
        sk_git_failed(h, args[0], &r);
        sk_run_free(&r);
        return NULL;
    }
    out = sk_trimmed(r.out);
    sk_run_free(&r);
    return out;
}

#define SK_ARGS(...) ((const char *const[]){__VA_ARGS__, NULL})
#define SK_GIT(h, ...) sk_git(h, SK_ARGS(__VA_ARGS__), NULL)

/* What a git that couldn't run at all answers where git's own answer decides a step: Windows' git
 * threw there, so the step stops (-1, fail said why) before it changes anything; Linux and macOS
 * read it as git's no (0). */
static int sk_raw_failed(const SkHost *h) { return h->kind == SK_HOST_WINDOWS ? -1 : 0; }

static const char *const SK_IDENTITY_ENV[] = {"GIT_AUTHOR_NAME=Stella", "GIT_AUTHOR_EMAIL=stella@localhost",
                                              "GIT_COMMITTER_NAME=Stella", "GIT_COMMITTER_EMAIL=stella@localhost", NULL};
#define SK_NOTES_REF "stella-signed"

static char *sk_here(const SkHost *h, const char *printed) {
    char *p = sk_strdup(printed), *c, *out;
    int absolute;
    if (h->sep != '/')
        for (c = p; *c; c++)
            if (*c == '/') *c = h->sep;
    if (h->kind == SK_HOST_WINDOWS)
        absolute = (p[0] && p[1] == ':') || (p[0] == '\\' && p[1] == '\\');
    else
        absolute = p[0] == '/';
    if (absolute) return p;
    out = sk_fmt("%s%c%s", h->app, h->sep, p);
    free(p);
    return out;
}

static char *sk_short(const char *s) { return sk_fmt("%.12s", s ? s : ""); }

int sk_changed_files(const SkHost *h, char ***lines) {
    char *status, *line, *next;
    SkList l = {0};
    *lines = NULL;
    if (h->kind == SK_HOST_WINDOWS) {
        char *quick = SK_GIT(h, "status", "--porcelain=v1", "--untracked-files=normal");
        int clean;
        if (!quick) return -1;
        clean = !*quick;
        free(quick);
        if (clean) return 0;
    }
    status = SK_GIT(h, "status", "--porcelain=v1", "--untracked-files=all");
    if (!status) return -1;
    for (line = status; line && *line; line = next) {
        next = strchr(line, '\n');
        if (next) *next++ = 0;
        if (*line) sl_add(&l, line);
    }
    free(status);
    *lines = l.items;
    return (int)l.count;
}

void sk_lines_free(char **lines, int count) {
    int i;
    for (i = 0; i < count; i++) free(lines[i]);
    free(lines);
}

static int sk_add_note(const SkHost *h, const char *commit, const char *note) {
    char *added = sk_git(h, SK_ARGS("notes", "--ref", SK_NOTES_REF, "add", "-f", "-m", note, commit), SK_IDENTITY_ENV);
    free(added);
    return added ? 0 : -1;
}

enum { SK_TREE_OPEN, SK_TREE_RATCHETED, SK_TREE_UNKNOWN };

static char *sk_tree_marker_path(const SkHost *h) {
    char *dir = SK_GIT(h, "rev-parse", "--path-format=absolute", "--git-common-dir"), *path;
    if (!dir || !*dir) {
        free(dir);
        return NULL;
    }
    path = sk_fmt("%s%c%s", dir, h->sep, SPQ_TREE_RATCHET_FILE);
    free(dir);
    return path;
}

/* The checkout's record (SPQ_TREE_RATCHET_FILE in its git directory): "p256+mldsa44\n<base64 hybrid
 * public key>\n". Ratcheted, only hybrid notes under that key count; a record that can't be read
 * counts as ratcheted with no key, so nothing verifies until it can. */
static int sk_tree_state(const SkHost *h, unsigned char key[SPQ_TREE_PUBLIC_BYTES]) {
    char *path = sk_tree_marker_path(h), *text, *line, *end;
    size_t len = 0, key_len = 0;
    unsigned char *decoded;
    int state = SK_TREE_UNKNOWN;
    if (!path) return SK_TREE_UNKNOWN;
    if (h->file_kind(h, path) == SK_FILE_NONE) {
        free(path);
        return SK_TREE_OPEN;
    }
    text = h->read_file(h, path, &len);
    free(path);
    if (!text) return SK_TREE_UNKNOWN;
    line = strchr(text, '\n');
    if (line && (size_t)(line - text) == strlen(SPQ_TREE_ALG) && !strncmp(text, SPQ_TREE_ALG, strlen(SPQ_TREE_ALG))) {
        if ((end = strchr(line + 1, '\n'))) *end = 0;
        decoded = spq_unbase64(line + 1, &key_len);
        if (decoded && key_len == SPQ_TREE_PUBLIC_BYTES) {
            memcpy(key, decoded, key_len);
            state = SK_TREE_RATCHETED;
        }
        free(decoded);
    }
    free(text);
    return state;
}

int sk_tree_ratcheted(const SkHost *h) {
    unsigned char key[SPQ_TREE_PUBLIC_BYTES];
    return sk_tree_state(h, key) != SK_TREE_OPEN;
}

static int sk_tree_write_marker(const SkHost *h, const unsigned char key[SPQ_TREE_PUBLIC_BYTES]) {
    char *path = sk_tree_marker_path(h), *encoded = spq_base64(key, SPQ_TREE_PUBLIC_BYTES), *text;
    int rc = -1;
    if (path && encoded) {
        text = sk_fmt("%s\n%s\n", SPQ_TREE_ALG, encoded);
        rc = h->write_file(h, path, text, strlen(text));
        free(text);
    }
    free(encoded);
    free(path);
    return rc;
}

/* 2 with the P-256 public point and the ML-DSA-44 seed, 1 with the point only (the seed is unavailable
 * here), 0 without a tree key. */
static int sk_tree_key(const SkHost *h, unsigned char p256_public[SPQ_P256_PUBLIC_BYTES], unsigned char seed[SPQ_SEED_BYTES]) {
    if (!h->tree_key || !h->p256_sign || !h->p256_verify || !h->random) return 0;
    return h->tree_key(h, p256_public, seed);
}

static int sk_tree_signing_key(const SkHost *h, unsigned char key[SPQ_TREE_PUBLIC_BYTES], unsigned char seed[SPQ_SEED_BYTES]) {
    if (sk_tree_key(h, key, seed) == 2 && spq_tree_mldsa_public(seed, key + SPQ_P256_PUBLIC_BYTES)) return 1;
    spq_wipe(seed, SPQ_SEED_BYTES);
    return 0;
}

char *sk_tree_public_key(const SkHost *h) {
    unsigned char key[SPQ_TREE_PUBLIC_BYTES], seed[SPQ_SEED_BYTES];
    char *out = NULL;
    if (sk_tree_signing_key(h, key, seed)) out = spq_base64(key, sizeof key);
    spq_wipe(seed, sizeof seed);
    return out;
}

static char *sk_tree_hybrid_sign(const SkHost *h, const unsigned char seed[SPQ_SEED_BYTES], const char *tree) {
    unsigned char rnd[32], signature[SPQ_TREE_SIGNATURE_BYTES];
    size_t len;
    unsigned char *message = spq_tree_signed_bytes(tree, &len);
    char *out = NULL;
    if (h->p256_sign(h, message, len, signature) == 1 && h->random(h, rnd, sizeof rnd) == 1) {
        spq_p256_make_low_s(signature);
        if (spq_tree_mldsa_sign(seed, rnd, message, len, signature + SPQ_P256_SIGNATURE_BYTES))
            out = spq_base64(signature, sizeof signature);
    }
    spq_wipe(rnd, sizeof rnd);
    free(message);
    return out;
}

/* The P-256 half is checked with this install's key, so a key whose P-256 half isn't this install's
 * verifies nothing. */
static int sk_tree_hybrid_valid(const SkHost *h, const unsigned char key[SPQ_TREE_PUBLIC_BYTES], const char *tree,
                                const char *note) {
    unsigned char own[SPQ_P256_PUBLIC_BYTES], seed[SPQ_SEED_BYTES];
    size_t sig_len = 0, len;
    unsigned char *signature = spq_unbase64(note, &sig_len), *message = NULL;
    int have = sk_tree_key(h, own, seed), ok = 0;
    spq_wipe(seed, sizeof seed);
    if (signature && sig_len == SPQ_TREE_SIGNATURE_BYTES && spq_p256_low_s(signature) && have >= 1 &&
        !memcmp(own, key, SPQ_P256_PUBLIC_BYTES)) {
        message = spq_tree_signed_bytes(tree, &len);
        ok = h->p256_verify(h, message, len, signature) == 1 &&
             spq_tree_mldsa_verify(key + SPQ_P256_PUBLIC_BYTES, message, len, signature + SPQ_P256_SIGNATURE_BYTES);
    }
    free(message);
    free(signature);
    return ok;
}

static int sk_commit_hybrid_signed(const SkHost *h, const unsigned char key[SPQ_TREE_PUBLIC_BYTES], const char *commit,
                                   const char *tree) {
    SkRun note;
    int ok;
    if (sk_git_raw(h, SK_ARGS("notes", "--ref", SPQ_TREE_NOTES_REF, "show", commit), NULL, &note) != 0)
        return sk_raw_failed(h);
    ok = note.code == 0 && sk_tree_hybrid_valid(h, key, tree, note.out);
    sk_run_free(&note);
    return ok;
}

static int sk_write_hybrid_note(const SkHost *h, const unsigned char seed[SPQ_SEED_BYTES], const char *commit, const char *tree) {
    char *note = sk_tree_hybrid_sign(h, seed, tree), *added;
    if (!note) return -1;
    added = sk_git(h, SK_ARGS("notes", "--ref", SPQ_TREE_NOTES_REF, "add", "-f", "-m", note, commit), SK_IDENTITY_ENV);
    free(note);
    if (!added) return -1;
    free(added);
    return 0;
}

/* The hybrid note beside a classical one. Ratcheted, it is required, and signing with a key other than
 * the recorded one (a new install key) moves the record to it. Before that, its absence is only logged. */
static int sk_add_hybrid_note(const SkHost *h, const char *commit, const char *tree) {
    unsigned char recorded[SPQ_TREE_PUBLIC_BYTES], key[SPQ_TREE_PUBLIC_BYTES], seed[SPQ_SEED_BYTES];
    int state = sk_tree_state(h, recorded), rc;
    if (!sk_tree_signing_key(h, key, seed)) {
        if (state != SK_TREE_OPEN) {
            sk_failf(h, "Stella's post-quantum signing key isn't available on this computer, so it can't sign this version.");
            return -1;
        }
        if (h->tree_key) sk_logf(h, "signing: no hybrid key here; %.12s keeps its classical note only", commit);
        return 0;
    }
    rc = sk_write_hybrid_note(h, seed, commit, tree);
    spq_wipe(seed, sizeof seed);
    if (rc != 0) {
        if (state != SK_TREE_OPEN) return -1;
        sk_logf(h, "signing: the hybrid note for %.12s wasn't written: %s", commit, h->error ? h->error(h) : "?");
        return 0;
    }
    if (state == SK_TREE_UNKNOWN || (state == SK_TREE_RATCHETED && memcmp(recorded, key, sizeof key) != 0)) {
        if (sk_tree_write_marker(h, key) != 0) return -1;
        sk_logf(h, "signing: this checkout's post-quantum record now names this install's key");
    }
    return 0;
}

static void sk_split_lines(char *text, SkList *out) {
    char *line, *next;
    for (line = text; line && *line; line = next) {
        next = strchr(line, '\n');
        if (next) *next++ = 0;
        if (*line) sl_add(out, line);
    }
}

int sk_tree_ratchet(const SkHost *h) {
    unsigned char key[SPQ_TREE_PUBLIC_BYTES], seed[SPQ_SEED_BYTES], recorded[SPQ_TREE_PUBLIC_BYTES];
    char *listed = NULL, *hybrid_text = NULL;
    SkList notes = {0}, hybrid = {0}, todo = {0};
    size_t i, added = 0;
    int ok = 0;
    if (sk_tree_state(h, recorded) == SK_TREE_RATCHETED) return 1;
    if (!sk_tree_signing_key(h, key, seed)) return 0;
    if (!(listed = SK_GIT(h, "notes", "--ref", SK_NOTES_REF, "list")) ||
        !(hybrid_text = SK_GIT(h, "notes", "--ref", SPQ_TREE_NOTES_REF, "list")))
        goto out;
    {
        SkList pairs = {0};
        sk_split_lines(hybrid_text, &pairs);
        for (i = 0; i < pairs.count; i++) {
            const char *space = strchr(pairs.items[i], ' ');
            if (space) sl_add(&hybrid, space + 1);
        }
        sl_clear(&pairs);
        qsort(hybrid.items, hybrid.count, sizeof(char *), sk_str_cmp);
        memset(&pairs, 0, sizeof pairs);
        sk_split_lines(listed, &pairs);
        for (i = 0; i < pairs.count; i++) {
            const char *space = strchr(pairs.items[i], ' ');
            if (space && sk_object_name(space + 1)) sl_add(&notes, space + 1);
        }
        sl_clear(&pairs);
    }
    for (i = 0; i < notes.count; i += 100) {
        size_t n = notes.count - i < 100 ? notes.count - i : 100, k;
        const char **args = (const char **)calloc(n + 7, sizeof(char *));
        char *shown, *record, *next;
        if (!args) abort();
        args[0] = "log";
        args[1] = "--no-walk=unsorted";
        args[2] = "--ignore-missing";
        args[3] = "--no-notes";
        args[4] = "--notes=" SK_NOTES_REF;
        args[5] = "--format=%H%x01%T%x01%N%x02";
        for (k = 0; k < n; k++) args[6 + k] = notes.items[i + k];
        shown = sk_git(h, args, NULL);
        free(args);
        if (!shown) goto out;
        for (record = shown; record && *record; record = next) {
            char *tree, *note;
            next = strchr(record, '\x02');
            if (next) *next++ = 0;
            while (*record == '\n') record++;
            if (!(tree = strchr(record, '\x01')) || !(note = strchr(tree + 1, '\x01'))) continue;
            *tree++ = 0;
            *note++ = 0;
            if (!sk_object_name(record) || !h->verify(h, tree, note)) continue;
            if (sl_sorted_has(&hybrid, record) && sk_commit_hybrid_signed(h, key, record, tree) == 1) continue;
            sl_add(&todo, record);
            sl_add(&todo, tree);
        }
        free(shown);
    }
    for (i = 0; i + 1 < todo.count; i += 2) {
        if (sk_write_hybrid_note(h, seed, todo.items[i], todo.items[i + 1]) != 0 ||
            sk_commit_hybrid_signed(h, key, todo.items[i], todo.items[i + 1]) != 1) {
            sk_logf(h, "signing: %.12s has no hybrid note yet; classical notes still count here", todo.items[i]);
            goto out;
        }
        added++;
    }
    if (sk_tree_write_marker(h, key) != 0) goto out;
    sk_logf(h, "signing: every signed version here has a hybrid note (%lu added); classical-only notes no longer count",
            (unsigned long)added);
    ok = 1;
out:
    spq_wipe(seed, sizeof seed);
    sl_clear(&notes);
    sl_clear(&hybrid);
    sl_clear(&todo);
    free(listed);
    free(hybrid_text);
    return ok;
}char *sk_sign_head(const SkHost *h, const char *expected) {
    char *head = SK_GIT(h, "rev-parse", "HEAD"), *tree = NULL, *note = NULL, **dirty;
    int n;
    if (!head) return NULL;
    if (expected && *expected && strcmp(expected, head) != 0) {
        sk_failf(h, "HEAD is %.12s, not %.12s.", head, expected);
        goto failed;
    }
    if ((n = sk_changed_files(h, &dirty)) < 0) goto failed;
    if (n) {
        if (h->kind == SK_HOST_MACOS) {
            char *joined = sk_strdup(""), *next;
            int i;
            for (i = 0; i < n && i < 5; i++) {
                next = sk_fmt("%s%s%s", joined, i ? ", " : "", dirty[i]);
                free(joined);
                joined = next;
            }
            sk_failf(h, "The checkout has uncommitted changes: %s.", joined);
            free(joined);
        } else {
            sk_failf(h, "The checkout has uncommitted changes: %s%s", dirty[0], n > 1 ? ", ..." : ".");
        }
        sk_lines_free(dirty, n);
        goto failed;
    }
    sk_lines_free(dirty, n);
    if (!(tree = SK_GIT(h, "rev-parse", "HEAD^{tree}")) || !(note = h->sign(h, tree)) || sk_add_note(h, head, note) != 0 ||
        sk_add_hybrid_note(h, head, tree) != 0)
        goto failed;
    sk_logf(h, "signing: signed %.12s tree %.12s", head, tree);
    free(note);
    free(tree);
    return head;
failed:
    free(note);
    free(tree);
    free(head);
    return NULL;
}

int sk_commit_signed(const SkHost *h, const char *commit, const char *tree) {
    unsigned char key[SPQ_TREE_PUBLIC_BYTES], seed[SPQ_SEED_BYTES];
    SkRun note;
    int ok, state = sk_tree_state(h, key);
    if (state == SK_TREE_UNKNOWN) {
        sk_logf(h, "signing: this checkout's post-quantum record (%s) can't be read; nothing counts as signed until it can",
                SPQ_TREE_RATCHET_FILE);
        return 0;
    }
    if (state == SK_TREE_RATCHETED) return sk_commit_hybrid_signed(h, key, commit, tree);
    if (sk_tree_signing_key(h, key, seed)) {
        spq_wipe(seed, sizeof seed);
        if ((ok = sk_commit_hybrid_signed(h, key, commit, tree)) != 0) return ok;
    }
    if (sk_git_raw(h, SK_ARGS("notes", "--ref", SK_NOTES_REF, "show", commit), NULL, &note) != 0) return sk_raw_failed(h);
    ok = note.code == 0 && h->verify(h, tree, note.out);
    sk_run_free(&note);
    return ok;
}
int sk_commit_is_signed(const SkHost *h, const char *commit) {
    char *spec = sk_fmt("%s^{tree}", commit), *tree;
    SkRun r;
    int ok;
    if (sk_git_raw(h, SK_ARGS("rev-parse", "--verify", "--quiet", spec), NULL, &r) == 0) {
        tree = sk_trimmed(r.out);
        ok = r.code == 0 && *tree ? sk_commit_signed(h, commit, tree) : 0;
        free(tree);
        sk_run_free(&r);
    } else {
        ok = sk_raw_failed(h);
    }
    free(spec);
    return ok;
}

int sk_commit_keeps_seed_signature(const SkHost *h, const char *commit) {
    unsigned char key[SPQ_TREE_PUBLIC_BYTES], seed[SPQ_SEED_BYTES], *signature = NULL, *message = NULL;
    char *spec = NULL, *tree = NULL;
    size_t sig_len = 0, len;
    SkRun note;
    int ok = 0;
    if (!sk_tree_signing_key(h, key, seed)) return 0;
    spq_wipe(seed, sizeof seed);
    spec = sk_fmt("%s^{tree}", commit);
    if (!(tree = SK_GIT(h, "rev-parse", spec)) ||
        sk_git_raw(h, SK_ARGS("notes", "--ref", SPQ_TREE_NOTES_REF, "show", commit), NULL, &note) != 0)
        goto out;
    if (note.code == 0 && (signature = spq_unbase64(note.out, &sig_len)) && sig_len == SPQ_TREE_SIGNATURE_BYTES) {
        message = spq_tree_signed_bytes(tree, &len);
        ok = spq_tree_mldsa_verify(key + SPQ_P256_PUBLIC_BYTES, message, len, signature + SPQ_P256_SIGNATURE_BYTES);
    }
    sk_run_free(&note);
out:
    free(message);
    free(signature);
    free(tree);
    free(spec);
    return ok;
}

char *sk_sign_commit(const SkHost *h, const char *commit) {
    char *spec, *resolved = NULL, *tree = NULL, *note = NULL;
    SkRun r;
    if (!commit || !*commit || commit[0] == '-') {
        sk_failf(h, "No commit to sign.");
        return NULL;
    }
    spec = sk_fmt("%s^{commit}", commit);
    if (sk_git_raw(h, SK_ARGS("rev-parse", "--verify", "--quiet", spec), NULL, &r) != 0) {
        if (h->kind == SK_HOST_LINUX) sk_failf(h, "%.12s is not a commit here.", commit);
    } else {
        resolved = sk_trimmed(r.out);
        if (r.code != 0 || !*resolved) {
            free(resolved);
            resolved = NULL;
            sk_failf(h, "%.12s is not a commit here.", commit);
        }
        sk_run_free(&r);
    }
    free(spec);
    if (!resolved) return NULL;
    spec = sk_fmt("%s^{tree}", resolved);
    tree = SK_GIT(h, "rev-parse", spec);
    free(spec);
    if (!tree) goto failed;
    switch (sk_commit_signed(h, resolved, tree)) {
    case 1:
        if (!sk_tree_ratcheted(h) && sk_add_hybrid_note(h, resolved, tree) != 0) goto failed;
        free(tree);
        return resolved;
    case -1:
        goto failed;
    }
    if (!(note = h->sign(h, tree)) || sk_add_note(h, resolved, note) != 0 || sk_add_hybrid_note(h, resolved, tree) != 0)
        goto failed;
    sk_logf(h, "signing: signed %.12s tree %.12s ahead of the move onto it", resolved, tree);
    free(note);
    free(tree);
    return resolved;
failed:
    free(note);
    free(tree);
    free(resolved);
    return NULL;
}

static char *sk_journal_path(const SkHost *h) {
    char *dir = h->common_dir ? h->common_dir(h) : NULL, *here, *path;
    if (dir) {
        here = dir;
        dir = NULL;
    } else {
        if (!(dir = SK_GIT(h, "rev-parse", "--git-common-dir"))) return NULL;
        here = sk_here(h, dir);
    }
    path = sk_fmt("%s%c%s", here, h->sep, SK_APPLY_JOURNAL_FILE);
    free(here);
    free(dir);
    return path;
}

static int sk_read_journal(const SkHost *h, SkJournal *j) {
    char *path = sk_journal_path(h), *text;
    size_t len = 0;
    int ok;
    memset(j, 0, sizeof(*j));
    if (!path) return -1;
    text = h->read_file(h, path, &len);
    free(path);
    if (!text) return 0;
    ok = sk_journal_parse(text, len, j);
    free(text);
    if (!ok) sk_logf(h, "settle: the apply journal can't be read; leaving it to Stella");
    return ok;
}

static int sk_write_journal(const SkHost *h, const char *from, const char *to) {
    char *path = sk_journal_path(h), *text, *detail;
    int rc;
    if (!path) return -1;
    text = sk_journal_text(from, to, h->now_ms(h));
    rc = h->write_file(h, path, text, strlen(text));
    if (rc != 0) {
        detail = sk_error_copy(h);
        if (h->kind == SK_HOST_LINUX) sk_failf(h, "could not write %s: %s", path, detail);
        else if (h->kind == SK_HOST_WINDOWS) sk_failf(h, "could not write %s", path);
        free(detail);
    }
    free(text);
    free(path);
    return rc;
}

static void sk_file_failed(const SkHost *h, const char *what) {
    char *detail = sk_error_copy(h);
    if (h->kind == SK_HOST_LINUX) sk_failf(h, "%s: %s", what, detail);
    else if (h->kind == SK_HOST_WINDOWS) sk_failf(h, "%s (error %s)", what, detail);
    free(detail);
}

static void sk_remove_journal(const SkHost *h) {
    char *path = sk_journal_path(h);
    if (path && h->remove_file(h, path) < 0) {
        char *detail = sk_error_copy(h);
        if (h->kind == SK_HOST_WINDOWS) sk_logf(h, "settle: could not remove %s (error %s)", path, detail);
        else sk_logf(h, "settle: could not remove %s: %s", path, detail);
        free(detail);
    }
    free(path);
}

/* git with paths after "--" in batches (a command line has a length limit): 0 when each batch went. */
static int sk_git_paths(const SkHost *h, const char *const *head, const SkList *paths, const char *const *env) {
    size_t at = 0;
    while (at < paths->count) {
        SkList argv = {0};
        size_t i, n = 0, batch = 0;
        char *out;
        for (i = 0; head[i]; i++) sl_add(&argv, head[i]);
        sl_add(&argv, "--");
        for (; at < paths->count; at++, batch++) {
            if (h->kind == SK_HOST_LINUX ? n >= 64 * 1024 : h->kind == SK_HOST_WINDOWS ? n >= 16000 : batch >= 200) break;
            sl_add(&argv, paths->items[at]);
            n += strlen(paths->items[at]) + (h->kind == SK_HOST_WINDOWS ? 3 : 1);
        }
        sl_add(&argv, "");
        free(argv.items[--argv.count]);
        argv.items[argv.count] = NULL;
        out = sk_git(h, (const char *const *)argv.items, env);
        sl_clear(&argv);
        if (!out) return -1;
        free(out);
    }
    return 0;
}

static int sk_git_nul_list(const SkHost *h, const char *const *args, const char *const *env, SkList *out) {
    SkRun r;
    size_t at = 0;
    if (sk_git_raw(h, args, env, &r) != 0) return -1;
    if (r.code != 0) {
        char *detail = sk_trimmed(r.err);
        if (h->kind == SK_HOST_LINUX) sk_failf(h, "git %s failed: %s", args[0], *detail ? detail : "no output");
        else sk_failf(h, "git %s failed: %s", args[0], h->kind == SK_HOST_WINDOWS ? detail : r.err);
        free(detail);
        sk_run_free(&r);
        return -1;
    }
    while (at < r.out_len) {
        size_t n = strlen(r.out + at);
        sl_add(out, r.out + at);
        at += n + 1;
    }
    sk_run_free(&r);
    return 0;
}

/* A move cut short can leave git's lock files behind (git killed mid-write): nothing else runs git
 * here now (the launcher holds Stella's lock), and they would make every git step fail. -1 when the
 * git folder couldn't be asked. */
static int sk_remove_stale_git_locks(const SkHost *h) {
    char *printed = SK_GIT(h, "rev-parse", "--absolute-git-dir"), *branch, *dir;
    const char *names[3];
    size_t i;
    SkRun r;
    if (!printed) return -1;
    if (sk_git_raw(h, SK_ARGS("symbolic-ref", "-q", "HEAD"), NULL, &r) != 0) {
        if (sk_raw_failed(h) < 0) {
            free(printed);
            return -1;
        }
        branch = NULL;
    } else {
        branch = r.code == 0 ? sk_trimmed(r.out) : NULL;
        if (r.code != 0) sk_git_failed(h, "symbolic-ref", &r);
        sk_run_free(&r);
    }
    dir = sk_here(h, printed);
    names[0] = "index.lock";
    names[1] = "HEAD.lock";
    names[2] = branch && *branch ? branch : NULL;
    for (i = 0; i < 3; i++) {
        char *name, *lock;
        if (!names[i]) continue;
        name = i == 2 ? sk_fmt("%s.lock", names[i]) : sk_strdup(names[i]);
        lock = sk_fmt("%s%c%s", dir, h->sep, name);
        free(name);
        name = sk_here(h, lock);
        if (h->file_kind(h, name) != SK_FILE_NONE && h->remove_file(h, name) == 0)
            sk_logf(h, "settle: removed %s left by the interrupted move", name);
        free(name);
        free(lock);
    }
    free(dir);
    free(printed);
    free(branch);
    return 0;
}

typedef struct {
    char *path;
    char blob[65];
} SkIndexEntry;

typedef struct {
    SkIndexEntry *items;
    size_t count;
} SkIndex;

static int sk_index_cmp(const void *a, const void *b) {
    return strcmp(((const SkIndexEntry *)a)->path, ((const SkIndexEntry *)b)->path);
}

static void sk_index_free(SkIndex *l) {
    size_t i;
    for (i = 0; i < l->count; i++) free(l->items[i].path);
    free(l->items);
    memset(l, 0, sizeof(*l));
}

static int sk_index_read(const SkHost *h, const char *const *env, SkIndex *out) {
    SkList listed = {0};
    size_t i;
    memset(out, 0, sizeof(*out));
    if (sk_git_nul_list(h, SK_ARGS("ls-files", "-s", "-z"), env, &listed) != 0) return -1;
    out->items = (SkIndexEntry *)calloc(listed.count ? listed.count : 1, sizeof(SkIndexEntry));
    if (!out->items) abort();
    for (i = 0; i < listed.count; i++) {
        SkIndexEntry *e = &out->items[out->count];
        const char *path;
        if (!sk_index_entry(listed.items[i], e->blob, &path)) continue;
        e->path = sk_strdup(path);
        out->count++;
    }
    sl_clear(&listed);
    qsort(out->items, out->count, sizeof(SkIndexEntry), sk_index_cmp);
    return 0;
}

static const char *sk_index_blob(const SkIndex *l, const char *path) {
    SkIndexEntry key, *found;
    if (!l->count) return NULL;
    key.path = (char *)path;
    found = (SkIndexEntry *)bsearch(&key, l->items, l->count, sizeof(SkIndexEntry), sk_index_cmp);
    return found ? found->blob : NULL;
}

static int sk_working_blobs(const SkHost *h, const SkList *paths, SkList *blobs) {
    char *printed = SK_GIT(h, "rev-parse", "--git-path", "index"), *index, *scratch, *env;
    SkIndex listed = {0};
    int rc = -1;
    size_t i;
    if (!printed) return -1;
    index = sk_here(h, printed);
    free(printed);
    scratch = sk_fmt("%s.stella-settle-%ld", index, h->pid);
    h->remove_file(h, scratch);
    env = sk_fmt("GIT_INDEX_FILE=%s", scratch);
    if (h->file_kind(h, index) != SK_FILE_NONE && h->copy_file(h, index, scratch) != 0) {
        if (h->kind == SK_HOST_LINUX) sk_failf(h, "could not copy the git index");
        else sk_file_failed(h, "could not copy the git index");
        goto out;
    }
    {
        const char *const extra[] = {env, NULL};
        if (sk_git_paths(h, SK_ARGS("update-index", "--add", "--remove", "--replace"), paths, extra) != 0) goto out;
        if (sk_index_read(h, extra, &listed) != 0) goto out;
    }
    for (i = 0; i < paths->count; i++) {
        const char *blob = sk_index_blob(&listed, paths->items[i]);
        sl_add(blobs, blob ? blob : "");
    }
    rc = 0;
out:
    h->remove_file(h, scratch);
    free(scratch);
    free(env);
    free(index);
    sk_index_free(&listed);
    return rc;
}

static int sk_partial_write_of(const SkHost *h, const char *path, const char *blob) {
    char *file, *data, *path_arg;
    size_t len = 0;
    SkRun r;
    int partial = 0;
    if (!*blob) return 0;
    file = sk_here(h, path);
    if (h->file_kind(h, file) != SK_FILE_REGULAR || !(data = h->read_file(h, file, &len))) {
        free(file);
        return 0;
    }
    free(file);
    path_arg = sk_fmt("--path=%s", path);
    if (sk_git_raw(h, SK_ARGS("cat-file", "--filters", path_arg, blob), NULL, &r) == 0) {
        partial = r.code == 0 && len < r.out_len && memcmp(data, r.out, len) == 0;
        sk_run_free(&r);
    } else {
        partial = sk_raw_failed(h);
    }
    free(path_arg);
    free(data);
    return partial;
}

/* Settles a move of the checkout that was cut short, before the outside-changes check.
 * Only a move between two signed versions (both ends verified now) is settled: every path it
 * touches that holds exactly one end's content (or is missing) goes to the end the move settles
 * on (`from` for a torn or half-taken-back move, `to` once the branch got there); a path holding
 * anything else is someone's edit and is kept, so the check shows it; paths that had edits of
 * their own before the move ("dirty") are never touched. The journal goes once the move is
 * settled, unless Stella still owes its receipt (it writes that at launch, then drops it).
 * Linux carries on past a failed look at HEAD (not settled); Windows and macOS stop there. */
void sk_settle_interrupted_move(const SkHost *h) {
    SkJournal j;
    SkSettleStep step;
    char *head = NULL;
    const char *target;
    SkList raw = {0}, paths = {0}, from_blobs = {0}, to_blobs = {0}, now = {0};
    SkIndex indexed = {0};
    SkList ours = {0}, ours_restore = {0}, ours_remove = {0}, theirs_restore = {0}, kept = {0};
    size_t i;
    int target_is_from, linux_host = h->kind == SK_HOST_LINUX, read = sk_read_journal(h, &j);
    if (read == 0 || (read < 0 && linux_host)) return;
    if (read < 0) goto failed;
    if (!(head = SK_GIT(h, "rev-parse", "HEAD"))) {
        if (linux_host) goto out;
        goto failed;
    }
    step = sk_settle_step(&j, head, -1, -1);
    if (step == SK_SETTLE_CHECK_SIGNATURES) {
        int from_signed = sk_commit_is_signed(h, j.from), to_signed;
        if (from_signed < 0 || (to_signed = sk_commit_is_signed(h, j.to)) < 0) goto failed;
        step = sk_settle_step(&j, head, from_signed, to_signed);
    }
    if (step == SK_SETTLE_KEPT) {
        sk_logf(h, "settle: Stella's move %.12s -> %.12s went in; Stella finishes it", j.from, j.to);
        goto out;
    }
    if (step == SK_SETTLE_NOT_AN_END) {
        sk_logf(h, "settle: HEAD %.12s is neither end of the move %.12s -> %.12s; nothing of it to settle", head, j.from,
                j.to);
        goto out;
    }
    if (step == SK_SETTLE_UNSIGNED) {
        sk_logf(h, "settle: the move %.12s -> %.12s isn't between two signed versions; leaving it to the check", j.from,
                j.to);
        goto out;
    }
    target_is_from = step == SK_SETTLE_ON_FROM;
    target = target_is_from ? j.from : j.to;
    if (sk_remove_stale_git_locks(h) != 0 && !linux_host) goto failed;
    if (sk_git_nul_list(h, SK_ARGS("diff", "--raw", "-z", "--no-abbrev", "--no-renames", j.from, j.to), NULL, &raw) != 0)
        goto failed;
    for (i = 0; i + 1 < raw.count; i += 2) {
        char fb[65] = "", tb[65] = "";
        if (!sk_raw_diff_blobs(raw.items[i], fb, tb)) continue;
        if (sk_journal_dirty(&j, raw.items[i + 1])) continue;
        sl_add(&paths, raw.items[i + 1]);
        sl_add(&from_blobs, fb);
        sl_add(&to_blobs, tb);
    }
    if (paths.count && sk_working_blobs(h, &paths, &now) != 0) goto failed;
    if (sk_index_read(h, NULL, &indexed) != 0) goto failed;
    for (i = 0; i < paths.count; i++) {
        const char *t = target_is_from ? from_blobs.items[i] : to_blobs.items[i];
        const char *o = target_is_from ? to_blobs.items[i] : from_blobs.items[i];
        const char *n = now.items[i];
        const char *in_index = sk_index_blob(&indexed, paths.items[i]);
        SkPathStep what = sk_settle_path(n, t, o, in_index, -1);
        if (what == SK_PATH_CHECK_PARTIAL) {
            int partial = sk_partial_write_of(h, paths.items[i], o);
            if (partial == 0) partial = sk_partial_write_of(h, paths.items[i], t);
            if (partial < 0) goto failed;
            what = sk_settle_path(n, t, o, in_index, partial);
        }
        if (what == SK_PATH_KEPT || what == SK_PATH_KEPT_RESTORE) {
            sl_add(&kept, paths.items[i]);
            if (what == SK_PATH_KEPT_RESTORE) sl_add(&theirs_restore, paths.items[i]);
            continue;
        }
        sl_add(&ours, paths.items[i]);
        if (what == SK_PATH_OURS_RESTORE) sl_add(&ours_restore, paths.items[i]);
        else if (what == SK_PATH_OURS_REMOVE) sl_add(&ours_remove, paths.items[i]);
    }
    if (strcmp(head, target) != 0) {
        char *reset = SK_GIT(h, "reset", "--quiet", "--soft", target);
        if (!reset) goto failed;
        free(reset);
    }
    {
        const char *const literal[] = {"GIT_LITERAL_PATHSPECS=1", NULL};
        char *source = sk_fmt("--source=%s", target);
        int rc = sk_git_paths(h, SK_ARGS("restore", source, "--staged", "--worktree"), &ours_restore, literal);
        if (rc == 0) rc = sk_git_paths(h, SK_ARGS("restore", source, "--staged"), &theirs_restore, literal);
        free(source);
        if (rc != 0) goto failed;
    }
    for (i = 0; i < ours_remove.count; i++) {
        char *file = sk_here(h, ours_remove.items[i]), *slash;
        size_t app_len = strlen(h->app);
        /* macOS goes on past a file it couldn't remove (the check below then finds it). */
        if (h->remove_file(h, file) < 0 && h->kind != SK_HOST_MACOS) {
            char *what = sk_fmt("could not remove %s", ours_remove.items[i]);
            sk_file_failed(h, what);
            free(what);
            free(file);
            goto failed;
        }
        while ((slash = strrchr(file, h->sep)) && slash > file + app_len) {
            *slash = 0;
            if (h->remove_dir(h, file) != 0) break;
        }
        free(file);
    }
    {
        SkList off = {0}, staged = {0}, unstaged = {0};
        char *at = SK_GIT(h, "rev-parse", "HEAD");
        int settled = at && !strcmp(at, target), looked = at != NULL;
        free(at);
        if (!looked && !linux_host) goto failed;
        if (settled && paths.count) {
            if (sk_git_nul_list(h, SK_ARGS("diff", "--cached", "--name-only", "-z", "--no-renames", target), NULL, &staged) != 0 ||
                sk_git_nul_list(h, SK_ARGS("diff", "--name-only", "-z", "--no-renames"), NULL, &unstaged) != 0) {
                if (!linux_host) {
                    sl_clear(&staged);
                    sl_clear(&unstaged);
                    goto failed;
                }
                settled = 0;
            }
            qsort(paths.items, paths.count, sizeof(char *), sk_str_cmp);
            qsort(ours.items, ours.count, sizeof(char *), sk_str_cmp);
            for (i = 0; i < staged.count; i++)
                if (sl_sorted_has(&paths, staged.items[i])) sl_add(&off, staged.items[i]);
            for (i = 0; i < unstaged.count; i++)
                if (sl_sorted_has(&ours, unstaged.items[i])) sl_add(&off, unstaged.items[i]);
            for (i = 0; i < ours_remove.count; i++) {
                char *file = sk_here(h, ours_remove.items[i]);
                if (h->file_kind(h, file) != SK_FILE_NONE) sl_add(&off, ours_remove.items[i]);
                free(file);
            }
        }
        sl_clear(&staged);
        sl_clear(&unstaged);
        if (!settled || off.count) {
            sk_logf(h, "settle: the move %.12s -> %.12s is still not settled%s%s; leaving it to the check", j.from, j.to,
                    off.count ? ": " : "", off.count ? off.items[0] : "");
            sl_clear(&off);
            goto out;
        }
        sl_clear(&off);
    }
    sk_logf(h,
            "settle: Stella's move %.12s -> %.12s (%s) was cut short; settled on %s %.12s: %lu file(s) put back, %lu "
            "already there, %lu with other edits kept",
            j.from, j.to, j.phase, target_is_from ? "from" : "to", target,
            (unsigned long)(ours_restore.count + ours_remove.count),
            (unsigned long)(ours.count - ours_restore.count - ours_remove.count), (unsigned long)kept.count);
    if (kept.count) sk_logf(h, "settle: kept edits in %s%s", kept.items[0], kept.count > 1 ? " and more" : "");
    if (sk_settle_drops_journal(step, j.has_receipt)) sk_remove_journal(h);
    goto out;
failed:
    {
        char *why = sk_error_copy(h);
        if (j.from && j.to) sk_logf(h, "settle: could not settle the move %.12s -> %.12s: %s", j.from, j.to, why);
        else sk_logf(h, "settle: could not settle the move : %s", why);
        free(why);
    }
out:
    free(head);
    sk_journal_free(&j);
    sl_clear(&raw); sl_clear(&paths); sl_clear(&from_blobs); sl_clear(&to_blobs); sl_clear(&now); sk_index_free(&indexed);
    sl_clear(&ours); sl_clear(&ours_restore); sl_clear(&ours_remove); sl_clear(&theirs_restore); sl_clear(&kept);
}

static int sk_move_head(const SkHost *h, const char *to, int forward, int replace) {
    SkJournal earlier;
    char *from = NULL, *presigned, *signed_head;
    const char *verb = forward ? "merge" : "reset";
    int read;
    SkRun moved;
    if (h->kind == SK_HOST_LINUX && !(from = SK_GIT(h, "rev-parse", "HEAD"))) return -1;
    read = sk_read_journal(h, &earlier);
    if (read > 0) {
        if (!replace) {
            sk_journal_free(&earlier);
            free(from);
            sk_failf(h, "An earlier move of Stella's files is still being finished.");
            return -1;
        }
        sk_logf(h, "recovery: the move %.12s -> %.12s (%s) Stella left unfinished gives way to this one", earlier.from,
                earlier.to, earlier.phase);
        sk_journal_free(&earlier);
    }
    if (read < 0 && h->kind != SK_HOST_LINUX) return -1;
    if (!from && !(from = SK_GIT(h, "rev-parse", "HEAD"))) return -1;
    if (!(presigned = sk_sign_commit(h, to))) { free(from); return -1; }
    free(presigned);
    if (sk_write_journal(h, from, to) != 0) { free(from); return -1; }
    free(from);
    if ((forward ? sk_git_raw(h, SK_ARGS("merge", "--ff-only", "--quiet", to), NULL, &moved)
                 : sk_git_raw(h, SK_ARGS("reset", "--hard", "--quiet", to), NULL, &moved)) != 0) {
        if (h->kind == SK_HOST_LINUX) sk_settle_interrupted_move(h);
        return -1;
    }
    if (moved.code != 0) {
        /* git refused before or after writing files: put back what it wrote. */
        if (h->kind == SK_HOST_LINUX) {
            sk_git_failed(h, verb, &moved);
            sk_settle_interrupted_move(h);
        } else {
            char *detail = sk_trimmed(moved.err);
            sk_settle_interrupted_move(h);
            sk_failf(h, "git %s failed: %s", verb, detail);
            free(detail);
        }
        sk_run_free(&moved);
        return -1;
    }
    sk_run_free(&moved);
    if (!(signed_head = sk_sign_head(h, to))) return -1;
    free(signed_head);
    sk_remove_journal(h);
    return 0;
}

int sk_advance_head(const SkHost *h, const char *to) { return sk_move_head(h, to, 1, 0); }

static const char *sk_err(const SkHost *h) {
    const char *e = h->error(h);
    return e ? e : "";
}

/* 1 when ancestor is one of of's, 0 when not, -1 when git couldn't run (Windows only). */
static int sk_is_ancestor(const SkHost *h, const char *ancestor, const char *of) {
    SkRun r;
    int yes;
    if (sk_git_raw(h, SK_ARGS("merge-base", "--is-ancestor", ancestor, of), NULL, &r) != 0) return sk_raw_failed(h);
    yes = r.code == 0;
    sk_run_free(&r);
    return yes;
}

/* The commit a ref names into *commit (NULL when there is none): 0, or -1 (Windows only). */
static int sk_ref_commit(const SkHost *h, const char *ref, char **commit) {
    SkRun r;
    char *spec;
    *commit = NULL;
    if (h->ref_fast && h->ref_fast(h, ref, commit)) return 0;
    spec = sk_fmt("%s^{commit}", ref);
    if (sk_git_raw(h, SK_ARGS("rev-parse", "--verify", "--quiet", spec), NULL, &r) != 0) {
        free(spec);
        return sk_raw_failed(h);
    }
    free(spec);
    if (r.code == 0) *commit = sk_trimmed(r.out);
    sk_run_free(&r);
    if (*commit && !**commit) {
        free(*commit);
        *commit = NULL;
    }
    return 0;
}

/* A merge of two commits as a tree into *tree when it is clean (else NULL): 0, or -1 (Windows only).
 * With base, the changes from base to theirs go onto ours. */
static int sk_clean_merge_tree(const SkHost *h, const char *base, const char *ours, const char *theirs, char **tree) {
    SkRun r;
    char *nl;
    /* Git's own merge only: a merge driver from the user's global gitattributes (mergiraf, say) or
     * merge.default stays out, as in Stella's merges (BUILTIN_MERGE_CONFIG in
     * node-shared/app-source/git.ts). Git for Windows reads /dev/null as NUL. */
    int rc = base ? sk_git_raw(h, SK_ARGS("-c", "core.attributesFile=/dev/null", "-c", "merge.default=text", "merge-tree",
                                          "--write-tree", "--merge-base", base, ours, theirs),
                               NULL, &r)
                  : sk_git_raw(h, SK_ARGS("-c", "core.attributesFile=/dev/null", "-c", "merge.default=text", "merge-tree",
                                          "--write-tree", ours, theirs),
                               NULL, &r);
    *tree = NULL;
    if (rc != 0) return sk_raw_failed(h);
    if (r.code == 0) {
        *tree = sk_trimmed(r.out);
        if ((nl = strchr(*tree, '\n'))) {
            *nl = 0;
            /* The first line itself trimmed, as Windows and macOS read it. */
            nl = sk_trimmed(*tree);
            free(*tree);
            *tree = nl;
        }
        if (!**tree) {
            free(*tree);
            *tree = NULL;
        }
    }
    sk_run_free(&r);
    return 0;
}

static int sk_onto_published(const SkHost *h, const char *head, const char *onto, char **to) {
    char *tree, *subject;
    int a;
    *to = NULL;
    if ((a = sk_is_ancestor(h, head, onto)) < 0) return -1;
    if (a) {
        *to = sk_strdup(onto);
        return 0;
    }
    if (sk_clean_merge_tree(h, NULL, head, onto, &tree) < 0) return -1;
    if (!tree) return 0;
    subject = sk_fmt("Merge the published Stella update %.12s", onto);
    *to = sk_git(h, SK_ARGS("commit-tree", tree, "-p", head, "-p", onto, "-m", subject), SK_IDENTITY_ENV);
    free(subject);
    free(tree);
    return *to || h->kind == SK_HOST_LINUX ? 0 : -1;
}

char *sk_pinned_engine(const SkHost *h, const char *rev) {
    char *text = NULL, *spec, *version = NULL;
    size_t len = 0;
    mj_value *json;
    const char *v;
    if (h->kind == SK_HOST_WINDOWS && !strcmp(rev, "HEAD")) {
        char *path = sk_fmt("%s\\packages\\desktop\\launcher.json", h->app);
        text = h->read_file(h, path, &len);
        free(path);
    }
    if (!text) {
        spec = sk_fmt("%s:packages/desktop/launcher.json", rev);
        text = SK_GIT(h, "show", spec);
        free(spec);
        if (text) len = strlen(text);
    }
    if (!text) return NULL;
    json = mj_parse(text, len);
    /* An empty version pins none on Windows (it read the pin as a string, "" for none). */
    if ((v = mj_get_string(mj_get(json, "stellaEngine"), "version")) && (*v || h->kind != SK_HOST_WINDOWS))
        version = sk_strdup(v);
    mj_free(json);
    free(text);
    return version;
}

static int sk_move_to_published(const SkHost *h, int engine) {
    const char *step = engine ? "engine-version" : "start-failure";
    char *head = NULL, *tip = NULL, *fled = NULL, *to = NULL, *head_engine = NULL, *tip_engine = NULL, **dirty;
    int on_linux = h->kind == SK_HOST_LINUX, moved = 0, n, a;
    if (engine && (head_engine = sk_pinned_engine(h, "HEAD"))) goto out;
    /* Linux reads a status that can't be had as changes. */
    if ((n = sk_changed_files(h, &dirty)) < 0 && !on_linux) goto failed;
    sk_lines_free(dirty, n < 0 ? 0 : n);
    if (n != 0) {
        if (engine)
            sk_logf(h, "engine-version: this version pins no engine, but the checkout has uncommitted changes; not moving it");
        else
            sk_logf(h, "start-failure: the checkout has uncommitted changes; not moving it");
        goto out;
    }
    if (!(head = SK_GIT(h, "rev-parse", "HEAD"))) {
        if (on_linux) goto out;
        goto failed;
    }
    if (!(tip = h->fetch_published(h))) {
        if (!on_linux) goto failed;
        if (engine)
            sk_logf(h, "engine-version: couldn't check the published version: %s", sk_err(h));
        else
            sk_logf(h, "start-failure: couldn't check for a newer version: %s", sk_err(h));
        goto out;
    }
    if ((a = sk_is_ancestor(h, tip, head)) < 0) goto failed;
    if (a) {
        if (!engine) sk_logf(h, "start-failure: nothing newer is published (published %.12s, here %.12s)", tip, head);
        goto out;
    }
    if (engine && !(tip_engine = sk_pinned_engine(h, tip))) goto out;
    if (sk_ref_commit(h, SK_RETURNED_FROM_REF, &fled) < 0) goto failed;
    if (fled) {
        if ((a = sk_is_ancestor(h, tip, fled)) < 0) goto failed;
        if (a) {
            sk_logf(h, "%s: the published %.12s is the version Stella went back from; not taking it again", step, tip);
            goto out;
        }
    }
    if (sk_onto_published(h, head, tip, &to) < 0) goto failed;
    if (!to) {
        sk_logf(h, "%s: %.12s and the published %.12s don't merge cleanly; leaving it", step, head, tip);
        goto out;
    }
    if (h->take_published && h->take_published(h, tip) != 0) {
        sk_logf(h, "%s: not taking the published %.12s: %s", step, tip, sk_err(h));
        goto out;
    }
    h->progress(h, "Updating Stella…", 0.30, 0.40);
    if (sk_advance_head(h, to) != 0) {
        if (!on_linux) goto failed;
        sk_logf(h, "%s: moving to %.12s failed: %s", step, to, sk_err(h));
        goto out;
    }
    if (engine)
        sk_logf(h, "engine-version: this version pins no engine and the published %.12s pins %s; moved %.12s to %.12s", tip,
                tip_engine, head, to);
    else
        sk_logf(h, "start-failure: moved %.12s to %.12s (published %.12s); starting that", head, to, tip);
    moved = 1;
    goto out;
failed:
    if (engine)
        sk_logf(h, "engine-version: couldn't move to the published version: %s", sk_err(h));
    else
        sk_logf(h, "start-failure: couldn't move to a newer version: %s", sk_err(h));
out:
    free(head_engine);
    free(tip_engine);
    free(head);
    free(tip);
    free(fled);
    free(to);
    return moved;
}

int sk_pull_forward_after_failure(const SkHost *h) { return sk_move_to_published(h, 0); }

void sk_take_published_engine_version(const SkHost *h) { sk_move_to_published(h, 1); }
/* The next non-empty piece of *rest split at sep (cut in place), or NULL: strtok_r, which C99 and
 * mingw don't promise. */
static char *sk_token(char **rest, char sep) {
    char *start = *rest, *end;
    if (!start) return NULL;
    while (*start == sep) start++;
    if (!*start) {
        *rest = NULL;
        return NULL;
    }
    if ((end = strchr(start, sep))) {
        *end = 0;
        *rest = end + 1;
    } else {
        *rest = NULL;
    }
    return start;
}

static int sk_ids(char *line, char **ids, int max) {
    int n = 0;
    char *rest = line, *id;
    while (n < max && (id = sk_token(&rest, ' '))) ids[n++] = id;
    return n;
}

static int sk_replay_commit(const SkHost *h, char **cur, const char *tree, const char *other, const char *message) {
    char *next = NULL;
    if (tree)
        next = other ? sk_git(h, SK_ARGS("commit-tree", tree, "-p", *cur, "-p", other, "-m", message), SK_IDENTITY_ENV)
                     : sk_git(h, SK_ARGS("commit-tree", tree, "-p", *cur, "-m", message), SK_IDENTITY_ENV);
    free(*cur);
    *cur = next;
    return !tree || next || h->kind == SK_HOST_LINUX ? 0 : -1;
}

/* parent with each first-parent commit after ret (up to HEAD) applied again in order, then the
 * published tip merged, into *out: a commit, or NULL when any step doesn't apply cleanly. 0, or -1
 * when git failed (Windows, macOS; on Linux it doesn't apply). The commits it makes along the way
 * are only for their trees and merge bases. */
static int sk_replay_after_return(const SkHost *h, const char *ret, const char *parent, const char *tip, char **out) {
    int n, i, a;
    char *range = sk_fmt("%s..HEAD", ret), *list, *line, *save = NULL, *cur = sk_strdup(parent), *tree = NULL, *ids[64];
    *out = NULL;
    list = SK_GIT(h, "rev-list", "--first-parent", "--reverse", "--parents", range);
    free(range);
    if (!list) {
        free(cur);
        return h->kind == SK_HOST_LINUX ? 0 : -1;
    }
    for (save = list; cur && (line = sk_token(&save, '\n'));) {
        if ((n = sk_ids(line, ids, 64)) < 2) continue;
        if (n == 2) {
            if (sk_clean_merge_tree(h, ids[1], cur, ids[0], &tree) < 0 || sk_replay_commit(h, &cur, tree, NULL, "replay") < 0)
                goto failed;
            free(tree);
            tree = NULL;
            continue;
        }
        for (i = 2; i < n && cur; i++) {
            if (sk_clean_merge_tree(h, NULL, cur, ids[i], &tree) < 0 || sk_replay_commit(h, &cur, tree, ids[i], "replay") < 0)
                goto failed;
            free(tree);
            tree = NULL;
        }
    }
    free(list);
    list = NULL;
    if (cur) {
        if ((a = sk_is_ancestor(h, tip, cur)) < 0) goto failed;
        if (!a) {
            if (sk_clean_merge_tree(h, NULL, cur, tip, &tree) < 0 || sk_replay_commit(h, &cur, tree, tip, "replay") < 0)
                goto failed;
            free(tree);
        }
    }
    *out = cur;
    return 0;
failed:
    free(tree);
    free(list);
    free(cur);
    return -1;
}

int sk_heal_returned_version(const SkHost *h) {
    int on_linux = h->kind == SK_HOST_LINUX, rc = 0, n, a;
    char *history, *ret = NULL, *parent = NULL, *healed = NULL, *head = NULL, *tip = NULL, *back = NULL, *tree = NULL,
                   *to = NULL, *mark, *spec, **dirty;
    static const char *const bring_back = "Bring back the version the return to the last working version took out";
    if (!(history = SK_GIT(h, "log", "--first-parent", "-n", "300", "--format=%H %P%x09%ce%x09%s", "HEAD")))
        return on_linux ? 0 : -1;
    sk_find_return(history, &ret, &parent);
    free(history);
    if (!ret) {
        free(parent);
        return 1;
    }
    if (sk_ref_commit(h, SK_HEALED_RETURN_REF, &healed) < 0) goto failed;
    if (healed && !strcmp(healed, ret)) {
        rc = 1;
        goto out;
    }
    if ((n = sk_changed_files(h, &dirty)) < 0) goto stopped;
    sk_lines_free(dirty, n);
    if (n) goto out;
    if (!(head = SK_GIT(h, "rev-parse", "HEAD"))) goto stopped;
    if (!(tip = h->fetch_published(h))) {
        if (!on_linux) goto failed;
        sk_logf(h, "heal: couldn't check for a newer version: %s", sk_err(h));
        goto out;
    }
    if ((a = sk_is_ancestor(h, tip, parent)) < 0) goto failed;
    if (a) {
        sk_logf(h, "heal: %.12s went back from %.12s; nothing newer is published yet", ret, parent);
        goto out;
    }
    if (!(mark = SK_GIT(h, "update-ref", SK_HEALED_RETURN_REF, ret))) goto stopped;
    free(mark);
    if (sk_replay_after_return(h, ret, parent, tip, &back) < 0) goto failed;
    if (!back) {
        sk_logf(h, "heal: what came after %.12s doesn't apply cleanly onto %.12s and the published %.12s; leaving it", ret,
                parent, tip);
        goto out;
    }
    spec = sk_fmt("%s^{tree}", back);
    tree = SK_GIT(h, "rev-parse", spec);
    free(spec);
    if (!tree) goto stopped;
    if ((a = sk_is_ancestor(h, tip, head)) < 0) goto failed;
    to = a ? sk_git(h, SK_ARGS("commit-tree", tree, "-p", head, "-m", bring_back), SK_IDENTITY_ENV)
           : sk_git(h, SK_ARGS("commit-tree", tree, "-p", head, "-p", tip, "-m", bring_back), SK_IDENTITY_ENV);
    if (!to) goto stopped;
    if (h->take_published && h->take_published(h, tip) != 0) {
        sk_logf(h, "heal: not taking the published %.12s: %s", tip, sk_err(h));
        goto out;
    }
    h->progress(h, "Updating Stella…", 0.30, 0.40);
    if (sk_advance_head(h, to) != 0) {
        if (!on_linux) goto failed;
        sk_logf(h, "heal: moving to %.12s failed: %s", to, sk_err(h));
        goto out;
    }
    sk_logf(h, "heal: brought back what %.12s took out and took the published %.12s: %.12s -> %.12s", ret, tip, head, to);
    goto out;
stopped:
    /* Linux stops here without a word; the others threw. */
    if (on_linux) goto out;
failed:
    rc = -1;
out:
    free(ret);
    free(parent);
    free(healed);
    free(head);
    free(tip);
    free(back);
    free(tree);
    free(to);
    return rc;
}

/* known with HEAD's own changes since it applied again in order, each with its message, into *out:
 * the commits on HEAD's first-parent line after known that the published history doesn't have
 * (changes applied here, changes merged from the user's other computers). known itself when there
 * are none; NULL when the published history isn't here to tell them apart, or one of them doesn't
 * apply cleanly onto known (or brings published commits newer than known). 0, or -1 when git failed
 * on Windows (Linux and macOS read that as NULL). */
static int sk_replay_own_changes(const SkHost *h, const char *known, char **out) {
    int count = 0, n, a, rc = 0;
    char *published = NULL, *range, *not_published, *list = NULL, *line, *save = NULL, *cur = NULL, *tree = NULL,
         *message = NULL, *base, *ids[64];
    SkRun r;
    *out = NULL;
    if (sk_ref_commit(h, h->published_ref, &published) < 0) return -1;
    if (!published) return 0;
    range = sk_fmt("%s..HEAD", known);
    not_published = sk_fmt("^%s", published);
    list = SK_GIT(h, "rev-list", "--first-parent", "--reverse", "--parents", range, not_published);
    free(range);
    free(not_published);
    if (!list) goto failed;
    cur = sk_strdup(known);
    for (save = list; cur && (line = sk_token(&save, '\n'));) {
        if ((n = sk_ids(line, ids, 64)) < 2) continue;
        if (n > 2) {
            if ((a = sk_is_ancestor(h, ids[2], published)) < 0) goto failed;
            if (a) continue;
            if (sk_git_raw(h, SK_ARGS("merge-base", ids[2], published), NULL, &r) != 0) {
                if (sk_raw_failed(h) < 0) goto failed;
                base = NULL;
            } else {
                base = r.code == 0 ? sk_trimmed(r.out) : NULL;
                if (r.code != 0) sk_git_failed(h, "merge-base", &r);
                sk_run_free(&r);
            }
            if (base) {
                a = sk_is_ancestor(h, base, known);
                free(base);
                if (a < 0) goto failed;
                if (!a) goto none;
            } else if (h->kind != SK_HOST_LINUX) {
                goto none;
            }
            if (sk_clean_merge_tree(h, NULL, cur, ids[2], &tree) < 0) goto failed;
        } else if (sk_clean_merge_tree(h, ids[1], cur, ids[0], &tree) < 0) {
            goto failed;
        }
        if (!tree) goto none;
        if (!(message = SK_GIT(h, "log", "-1", "--format=%B", ids[0]))) goto failed;
        if (sk_replay_commit(h, &cur, tree, n > 2 ? ids[2] : NULL, message) < 0) goto failed;
        free(message);
        free(tree);
        message = tree = NULL;
        count++;
    }
    if (cur && count) sk_logf(h, "recovery: %d change(s) of this install's own go again onto %.12s", count, known);
    *out = cur;
    cur = NULL;
    goto none;
failed:
    if (h->kind == SK_HOST_WINDOWS) rc = -1;
none:
    free(cur);
    free(message);
    free(tree);
    free(list);
    free(published);
    return rc;
}

int sk_return_to_known_good(const SkHost *h, int automatic) {
    int on_linux = h->kind == SK_HOST_LINUX, rc = -1, n, a;
    char *known = NULL, *at = NULL, *replayed = NULL, *head = NULL, *known_tree = NULL, *head_tree = NULL, *made = NULL,
         *stamp, *message, **dirty;
    sk_settle_interrupted_move(h);
    known = SK_GIT(h, "rev-parse", SK_KNOWN_GOOD_REF "^{commit}");
    if (!known && !on_linux) goto out;
    if (known) {
        char *spec = sk_fmt("%s^{tree}", known), *tree = SK_GIT(h, "rev-parse", spec);
        int trusted = tree ? sk_commit_signed(h, known, tree) : -1;
        free(spec);
        free(tree);
        if (trusted != 1) {
            if (trusted == 0) {
                sk_logf(h, "recovery: the last working version %.12s isn't signed here; not going back to it", known);
                rc = 1;
            }
            goto out;
        }
        if (h->known_good_allowed && h->known_good_allowed(h, known) != 1) {
            sk_logf(h, "recovery: the last working version %.12s has no valid app release signature, which releases need "
                       "here now; not going back to it",
                    known);
            rc = 1;
            goto out;
        }
    }
    at = SK_GIT(h, "rev-parse", "HEAD");
    if (!at && !on_linux) goto out;
    if (known && at && strcmp(known, at) != 0) {
        if ((a = automatic ? sk_is_ancestor(h, known, at) : 0) < 0) goto out;
        if (a) {
            if (sk_replay_own_changes(h, known, &replayed) < 0) goto out;
            if (!replayed) {
                sk_logf(h, "recovery: this install's own changes since %.12s don't go again onto it; not going back by itself",
                        known);
                rc = 1;
                goto out;
            }
            if (strcmp(replayed, known) != 0) {
                char *spec = sk_fmt("%s^{tree}", replayed), *replayed_tree = SK_GIT(h, "rev-parse", spec),
                     *failed_tree = replayed_tree ? SK_GIT(h, "rev-parse", "HEAD^{tree}") : NULL;
                int same = failed_tree && !strcmp(replayed_tree, failed_tree);
                free(spec);
                free(replayed_tree);
                if (!failed_tree) goto out;
                free(failed_tree);
                if (same) {
                    sk_logf(h, "recovery: this install's own changes since %.12s are the version that failed to start; "
                               "not going back with them", known);
                    rc = 1;
                    goto out;
                }
            }
        }
    }
    free(known);
    free(at);
    known = at = NULL;
    if ((n = sk_changed_files(h, &dirty)) < 0) goto out;
    sk_lines_free(dirty, n);
    if (n) {
        stamp = h->iso_now(h);
        message = sk_fmt("Stella recovery %s", stamp ? stamp : "");
        made = sk_git(h, SK_ARGS("stash", "push", "--include-untracked", "-m", message), SK_IDENTITY_ENV);
        free(stamp);
        free(message);
        if (!made) goto out;
        free(made);
        made = NULL;
        sk_logf(h, "recovery: stashed uncommitted changes");
    }
    /* Linux asks all three before it looks; the others stop at the first that fails. */
    if (!(head = SK_GIT(h, "rev-parse", "HEAD")) && !on_linux) goto out;
    if (!(known_tree = SK_GIT(h, "rev-parse", SK_KNOWN_GOOD_REF "^{tree}")) && !on_linux) goto out;
    if (!(head_tree = SK_GIT(h, "rev-parse", "HEAD^{tree}")) && !on_linux) goto out;
    if (!head || !known_tree || !head_tree) goto out;
    h->forget_deps(h);
    if (strcmp(known_tree, head_tree) != 0) {
        if (!(known = SK_GIT(h, "rev-parse", SK_KNOWN_GOOD_REF "^{commit}")) && !on_linux) goto out;
        if ((a = known ? sk_is_ancestor(h, known, head) : 0) < 0) goto out;
        if (a) {
            int own_back = 0;
            {
                char *before = NULL, *kept_ref;
                if (sk_ref_commit(h, SK_RETURNED_FROM_REF, &before) == 0 && before && strcmp(before, head) != 0 &&
                    sk_is_ancestor(h, before, head) == 0) {
                    kept_ref = sk_fmt("%s-%s", SK_RETURNED_FROM_REF, before);
                    if ((made = SK_GIT(h, "update-ref", kept_ref, before))) sk_logf(h, "recovery: kept %.12s under %s", before, kept_ref);
                    free(made);
                    made = NULL;
                    free(kept_ref);
                }
                free(before);
            }
            if (!(made = SK_GIT(h, "update-ref", SK_RETURNED_FROM_REF, head))) goto out;
            free(made);
            made = NULL;
            h->note_returned_from(h, head);
            if (replayed && strcmp(replayed, known) != 0 && !(own_back = sk_move_head(h, replayed, 0, 1) == 0))
                sk_logf(h, "recovery: putting this install's own changes back failed: %s", sk_err(h));
            if (!own_back && sk_move_head(h, known, 0, 1) != 0) goto out;
            sk_logf(h, "recovery: went back from %.12s to the last working version %.12s", head, known);
            if (own_back) sk_logf(h, "recovery: this install's own changes are back on top: %.12s", replayed);
        } else {
            if (!(made = sk_git(h, SK_ARGS("commit-tree", known_tree, "-p", head, "-m", SK_RETURN_SUBJECT), SK_IDENTITY_ENV)))
                goto out;
            if (sk_move_head(h, made, 1, 1) != 0) goto out;
            sk_logf(h, "recovery: returned to known-good tree %.12s as %.12s", known_tree, made);
            free(made);
            made = NULL;
        }
        rc = 0;
        goto out;
    }
    if (!(made = sk_sign_head(h, NULL))) goto out;
    rc = 0;
out:
    free(known);
    free(at);
    free(replayed);
    free(head);
    free(known_tree);
    free(head_tree);
    free(made);
    return rc;
}

int sk_recover_start_failure(const SkHost *h, const char *ran_engine) {
    char *head_tree, *known_tree = NULL, *list_path, *list, *known_engine, *line;
    SkRecoverStep step;
    int kg, rc;
    size_t len = 0;
    if (!(head_tree = SK_GIT(h, "rev-parse", "HEAD^{tree}"))) return 0;
    list_path = sk_fmt("%s%c%s", h->root, h->sep, SK_FALLBACK_FILE);
    list = h->read_file(h, list_path, &len);
    kg = h->has_known_good(h);
    if (kg && !(known_tree = SK_GIT(h, "rev-parse", SK_KNOWN_GOOD_REF "^{tree}")) && h->kind == SK_HOST_WINDOWS) {
        sk_logf(h, "recovery: going back failed: %s", sk_err(h));
        step = SK_RECOVER_NOTHING;
        goto out;
    }
    step = sk_recover_first(kg, head_tree, known_tree, list);
    if (step == SK_RECOVER_RETURN_WITH_OWN) {
        known_engine = sk_pinned_engine(h, SK_KNOWN_GOOD_REF);
        sk_logf(h,
                "recovery: this version (tree %.12s, %s %s) could not start; going back to the last working version "
                "(tree %.12s, engine %s)",
                head_tree, ran_engine ? "stella-engine" : "on", ran_engine ? ran_engine : "Electron",
                known_tree ? known_tree : "", known_engine ? known_engine : "Electron");
        free(known_engine);
    }
    while (step == SK_RECOVER_RETURN_WITH_OWN || step == SK_RECOVER_RETURN_WITHOUT_OWN) {
        int automatic = step == SK_RECOVER_RETURN_WITH_OWN;
        if (!automatic)
            sk_logf(h,
                    "recovery: going back to the last working version without this install's own changes since it; "
                    "they stay under %s",
                    SK_RETURNED_FROM_REF);
        (h->restoring ? h->restoring : h->progress)(h, "Restoring the last working version…", 0, 0.30);
        if ((rc = h->go_back(h, automatic)) < 0) sk_logf(h, "recovery: going back failed: %s", sk_err(h));
        step = sk_recover_next(step, rc);
    }
    if (step == SK_RECOVER_RESTART) {
        /* Best effort: Linux adds the line, the others write the list again whole. */
        line = sk_fallback_line(head_tree, ran_engine);
        if (h->append_file) {
            h->append_file(h, list_path, line, strlen(line));
        } else {
            char *now = h->read_file(h, list_path, &len), *whole = sk_fmt("%s%s", now ? now : list ? list : "", line);
            h->write_file(h, list_path, whole, strlen(whole));
            free(now);
            free(whole);
        }
        free(line);
    }
out:
    free(list);
    free(list_path);
    free(known_tree);
    free(head_tree);
    return step == SK_RECOVER_RESTART;
}