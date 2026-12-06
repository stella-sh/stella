#include "app_release.h"

#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#if defined(__GNUC__) || defined(__clang__)
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wunused-function"
#endif
#include "mini_json.h"
#if defined(__GNUC__) || defined(__clang__)
#pragma GCC diagnostic pop
#endif
#include "pq/stella_pq.h"

typedef struct {
    char key_id[96];
    unsigned char key[SPQ_RELEASE_PUBLIC_BYTES];
} SarPin;

static void sar_why(char *why, size_t len, const char *fmt, ...) {
    va_list ap;
    if (!why || !len) return;
    va_start(ap, fmt);
    vsnprintf(why, len, fmt, ap);
    va_end(ap);
}

static int sar_separator(char c) { return c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == ','; }

static int sar_key_id_char(char c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-';
}

static int sar_key_id_valid(const char *s, size_t n) {
    size_t i;
    if (n == 0 || n >= sizeof(((SarPin *)0)->key_id)) return 0;
    for (i = 0; i < n; i++)
        if (!sar_key_id_char(s[i])) return 0;
    return 1;
}

/* Parses pins into *out (malloc'd); -1 when any entry is malformed. */
static int sar_pins_parse(const char *pins, SarPin **out, size_t *count) {
    const char *p = pins ? pins : "";
    SarPin *list = NULL;
    size_t n = 0;
    *out = NULL;
    *count = 0;
    for (;;) {
        const char *start, *colon, *end;
        char *b64;
        unsigned char *key;
        size_t key_len = 0;
        SarPin *grown;
        while (*p && sar_separator(*p)) p++;
        if (!*p) break;
        start = p;
        while (*p && !sar_separator(*p)) p++;
        end = p;
        colon = memchr(start, ':', (size_t)(end - start));
        if (!colon || !sar_key_id_valid(start, (size_t)(colon - start))) goto bad;
        b64 = (char *)malloc((size_t)(end - colon));
        if (!b64) abort();
        memcpy(b64, colon + 1, (size_t)(end - colon - 1));
        b64[end - colon - 1] = 0;
        key = spq_unbase64(b64, &key_len);
        free(b64);
        if (!key || key_len != SPQ_RELEASE_PUBLIC_BYTES) {
            free(key);
            goto bad;
        }
        grown = (SarPin *)realloc(list, (n + 1) * sizeof *list);
        if (!grown) abort();
        list = grown;
        memset(&list[n], 0, sizeof list[n]);
        memcpy(list[n].key_id, start, (size_t)(colon - start));
        memcpy(list[n].key, key, SPQ_RELEASE_PUBLIC_BYTES);
        free(key);
        n++;
    }
    *out = list;
    *count = n;
    return 0;
bad:
    free(list);
    return -1;
}

int sar_pins_valid(const char *pins) {
    SarPin *list;
    size_t n;
    if (sar_pins_parse(pins, &list, &n) != 0) return 0;
    free(list);
    return 1;
}

static int sar_b64url_value(char c) {
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '-') return 62;
    if (c == '_') return 63;
    return -1;
}

/* Unpadded base64url, canonical (no stray bits in the last character); NULL when malformed. */
static unsigned char *sar_unbase64url(const char *text, size_t *out_len) {
    size_t n = strlen(text), i, o = 0, rem = n % 4;
    unsigned char *out;
    unsigned acc = 0;
    int bits = 0;
    if (n == 0 || rem == 1) return NULL;
    out = (unsigned char *)malloc(n / 4 * 3 + 3);
    if (!out) abort();
    for (i = 0; i < n; i++) {
        int v = sar_b64url_value(text[i]);
        if (v < 0) {
            free(out);
            return NULL;
        }
        acc = (acc << 6) | (unsigned)v;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out[o++] = (unsigned char)(acc >> bits);
            acc &= (1u << bits) - 1;
        }
    }
    if (acc != 0) {
        free(out);
        return NULL;
    }
    out[o] = 0;
    *out_len = o;
    return out;
}

static int sar_lower_hex(const char *s, size_t n) {
    size_t i;
    if (!s || strlen(s) != n) return 0;
    for (i = 0; i < n; i++)
        if (!((s[i] >= '0' && s[i] <= '9') || (s[i] >= 'a' && s[i] <= 'f'))) return 0;
    return 1;
}

static int sar_object_id(const char *s) { return sar_lower_hex(s, 40) || sar_lower_hex(s, 64); }

static int sar_same_hex(const char *a, const char *b) {
    size_t i, n;
    if (!a || !b || (n = strlen(a)) != strlen(b)) return 0;
    for (i = 0; i < n; i++) {
        char x = a[i], y = b[i];
        if (x >= 'A' && x <= 'F') x = (char)(x - 'A' + 'a');
        if (y >= 'A' && y <= 'F') y = (char)(y - 'A' + 'a');
        if (x != y) return 0;
    }
    return 1;
}

static int sar_branch_name(const char *s) {
    size_t i, n = s ? strlen(s) : 0;
    if (n == 0 || n >= sizeof(((SarStatement *)0)->branch) || !(s[0] >= 'a' && s[0] <= 'z')) return 0;
    for (i = 1; i < n; i++)
        if (!((s[i] >= 'a' && s[i] <= 'z') || (s[i] >= '0' && s[i] <= '9') || s[i] == '-')) return 0;
    return 1;
}

/* JSON objects whose keys repeat are refused: parsers disagree on which one counts. */
static int sar_unique_keys(const mj_value *obj) {
    size_t i, j;
    if (!obj || obj->type != MJ_OBJECT) return 1;
    for (i = 0; i < obj->count; i++)
        for (j = i + 1; j < obj->count; j++)
            if (!strcmp(obj->keys[i], obj->keys[j])) return 0;
    return 1;
}

/* Verifies the envelope under the pin named by its keyId; returns the parsed statement (caller frees)
 * or NULL with why set. */
static mj_value *sar_open(const mj_value *envelope, const char *pins, const char *label, const char *kind,
                          SarStatement *out, char *why, size_t why_len) {
    const char *alg = mj_get_string(envelope, "alg"), *key_id = mj_get_string(envelope, "keyId");
    const char *statement_text = mj_get_string(envelope, "statement"), *signature_text = mj_get_string(envelope, "signature");
    SarPin *list = NULL, *pin = NULL;
    size_t n = 0, i, statement_len = 0, signature_len = 0;
    unsigned char *statement = NULL, *signature = NULL;
    mj_value *json = NULL;
    const char *v_kind, *branch, *commit, *tree;
    double v = 0, issued = -1;
    memset(out, 0, sizeof *out);
    if (!envelope || envelope->type != MJ_OBJECT || !sar_unique_keys(envelope)) {
        sar_why(why, why_len, "the release signature is not an object");
        goto bad;
    }
    if (!alg || strcmp(alg, SAR_ALG) != 0) {
        sar_why(why, why_len, "the release signature's algorithm is %s, not " SAR_ALG, alg ? alg : "missing");
        goto bad;
    }
    if (sar_pins_parse(pins, &list, &n) != 0) {
        sar_why(why, why_len, "the pinned app release key is malformed");
        goto bad;
    }
    for (i = 0; key_id && i < n; i++)
        if (!strcmp(list[i].key_id, key_id)) pin = &list[i];
    if (!pin) {
        sar_why(why, why_len, "the release is signed with %s, which is not a pinned app release key",
                key_id ? key_id : "no key");
        goto bad;
    }
    if (!statement_text || !(statement = sar_unbase64url(statement_text, &statement_len)) || !signature_text ||
        !(signature = spq_unbase64(signature_text, &signature_len))) {
        sar_why(why, why_len, "the release signature is not well formed");
        goto bad;
    }
    if (!spq_hybrid65_verify(pin->key, SPQ_RELEASE_PUBLIC_BYTES, label, statement, statement_len, signature,
                             signature_len)) {
        sar_why(why, why_len, "the release signature does not verify against the pinned key %s", pin->key_id);
        goto bad;
    }
    json = mj_parse((const char *)statement, statement_len);
    if (!json || json->type != MJ_OBJECT || !sar_unique_keys(json)) {
        sar_why(why, why_len, "the signed release statement is not a JSON object");
        goto bad;
    }
    v_kind = mj_get_string(json, "kind");
    branch = mj_get_string(json, "branch");
    commit = mj_get_string(json, "commit");
    tree = mj_get_string(json, "tree");
    if (!mj_get_number(json, "v", &v) || v != 1 || !v_kind || strcmp(v_kind, kind) != 0) {
        sar_why(why, why_len, "the signed release statement is not a version 1 %s statement", kind);
        goto bad;
    }
    if (!sar_branch_name(branch) || !sar_object_id(commit) || !tree || strlen(tree) != strlen(commit) ||
        !sar_object_id(tree) || !mj_get_number(json, "issuedAt", &issued) || issued < 0 ||
        issued > 9007199254740991.0 || issued != (double)(long long)issued) {
        sar_why(why, why_len, "the signed release statement's branch, commit, tree or issuedAt is malformed");
        goto bad;
    }
    snprintf(out->key_id, sizeof out->key_id, "%s", pin->key_id);
    snprintf(out->branch, sizeof out->branch, "%s", branch);
    snprintf(out->commit, sizeof out->commit, "%s", commit);
    snprintf(out->tree, sizeof out->tree, "%s", tree);
    out->issued_at = (long long)issued;
    free(list);
    free(statement);
    free(signature);
    return json;
bad:
    mj_free(json);
    free(list);
    free(statement);
    free(signature);
    memset(out, 0, sizeof *out);
    return NULL;
}

int sar_check_manifest(const char *manifest, size_t len, const char *pins, const char *platform,
                       const char *expected_branch, SarStatement *out, char *why, size_t why_len) {
    mj_value *json = NULL, *statement = NULL;
    const mj_value *envelope, *entry, *history, *signed_platforms, *signed_history;
    const char *commit, *sha, *history_sha, *signed_sha;
    int result = SAR_INVALID;
    memset(out, 0, sizeof *out);
    if (why && why_len) why[0] = 0;
    if (!pins || !*pins) return SAR_ABSENT;
    json = manifest ? mj_parse(manifest, len) : NULL;
    if (!json || json->type != MJ_OBJECT || !sar_unique_keys(json)) {
        sar_why(why, why_len, "the manifest is not a JSON object");
        goto out;
    }
    envelope = mj_get(json, "release");
    if (!envelope || envelope->type == MJ_NULL) {
        result = SAR_ABSENT;
        goto out;
    }
    if (!(statement = sar_open(envelope, pins, SAR_BUNDLE_LABEL, SAR_BUNDLE_KIND, out, why, why_len))) goto out;
    commit = mj_get_string(json, "commit");
    if (!commit || !sar_same_hex(commit, out->commit)) {
        sar_why(why, why_len, "the manifest's commit %.12s is not the signed %.12s", commit ? commit : "(none)",
                out->commit);
        goto out;
    }
    if (expected_branch && *expected_branch && strcmp(out->branch, expected_branch) != 0) {
        sar_why(why, why_len, "the manifest is signed for the %s branch, not %s", out->branch, expected_branch);
        goto out;
    }
    entry = platform ? mj_get(mj_get(json, "platforms"), platform) : NULL;
    signed_platforms = mj_get(statement, "platforms");
    if (!signed_platforms || signed_platforms->type != MJ_OBJECT || !sar_unique_keys(signed_platforms) ||
        !sar_unique_keys(mj_get(json, "platforms"))) {
        sar_why(why, why_len, "the signed release statement has no platforms");
        goto out;
    }
    if (entry) {
        sha = mj_get_string(entry, "sha256");
        signed_sha = mj_get_string(mj_get(signed_platforms, platform), "sha256");
        if (!sar_lower_hex(signed_sha, 64)) {
            sar_why(why, why_len, "the signed release statement does not cover the %s bundle", platform);
            goto out;
        }
        if (!sha || !sar_same_hex(sha, signed_sha)) {
            sar_why(why, why_len, "the manifest's %s sha256 is not the signed one", platform);
            goto out;
        }
        snprintf(out->archive_sha256, sizeof out->archive_sha256, "%s", signed_sha);
    }
    signed_history = mj_get(statement, "history");
    if (signed_history && signed_history->type != MJ_NULL) {
        signed_sha = mj_get_string(signed_history, "sha256");
        if (!sar_lower_hex(signed_sha, 64)) {
            sar_why(why, why_len, "the signed release statement's history is malformed");
            goto out;
        }
        history = mj_get(json, "history");
        history_sha = mj_get_string(history, "sha256");
        if (history_sha && sar_same_hex(history_sha, signed_sha))
            snprintf(out->history_sha256, sizeof out->history_sha256, "%s", signed_sha);
    }
    result = SAR_VALID;
out:
    if (result != SAR_VALID) memset(out, 0, sizeof *out);
    mj_free(statement);
    mj_free(json);
    return result;
}

int sar_check_note(const char *note, const char *pins, const char *commit, const char *tree,
                   const char *expected_branch, SarStatement *out, char *why, size_t why_len) {
    mj_value *envelope = NULL, *statement = NULL;
    const char *start = note, *end;
    int result = SAR_INVALID;
    memset(out, 0, sizeof *out);
    if (why && why_len) why[0] = 0;
    if (!pins || !*pins || !note) return SAR_ABSENT;
    while (*start == ' ' || *start == '\n' || *start == '\r' || *start == '\t') start++;
    end = start + strlen(start);
    while (end > start && (end[-1] == ' ' || end[-1] == '\n' || end[-1] == '\r' || end[-1] == '\t')) end--;
    if (end == start) return SAR_ABSENT;
    envelope = mj_parse(start, (size_t)(end - start));
    if (!envelope) {
        sar_why(why, why_len, "the release note is not JSON");
        goto out;
    }
    if (!(statement = sar_open(envelope, pins, SAR_SOURCE_LABEL, SAR_SOURCE_KIND, out, why, why_len))) goto out;
    if (!commit || strcmp(commit, out->commit) != 0) {
        sar_why(why, why_len, "the release note is signed for %.12s, not %.12s", out->commit, commit ? commit : "?");
        goto out;
    }
    if (!tree || strcmp(tree, out->tree) != 0) {
        sar_why(why, why_len, "%.12s's tree %.12s is not the signed %.12s", commit, tree ? tree : "?", out->tree);
        goto out;
    }
    if (expected_branch && *expected_branch && strcmp(out->branch, expected_branch) != 0) {
        sar_why(why, why_len, "the release note is signed for the %s branch, not %s", out->branch, expected_branch);
        goto out;
    }
    result = SAR_VALID;
out:
    if (result != SAR_VALID) memset(out, 0, sizeof *out);
    mj_free(statement);
    mj_free(envelope);
    return result;
}

char *sar_ratchet_line(const char *key_id) {
    size_t n = strlen(SAR_ALG) + 1 + strlen(key_id) + 2;
    char *out = (char *)malloc(n);
    if (!out) abort();
    snprintf(out, n, "%s %s\n", SAR_ALG, key_id);
    return out;
}

/* Splits one "<kind> <branch> <issuedAt>" line; 0 when it is not one. */
static int sar_last_line(const char *line, size_t len, char *kind, size_t kind_len, char *branch, size_t branch_len,
                         long long *issued_at) {
    const char *p = line, *end = line + len, *a, *b, *c;
    long long t = 0;
    while (end > p && (end[-1] == '\r' || end[-1] == ' ')) end--;
    a = memchr(p, ' ', (size_t)(end - p));
    if (!a || a == p) return 0;
    b = memchr(a + 1, ' ', (size_t)(end - a - 1));
    if (!b || b == a + 1) return 0;
    c = b + 1;
    if (c == end || end - c > 16) return 0;
    for (; c < end; c++) {
        if (*c < '0' || *c > '9') return 0;
        t = t * 10 + (*c - '0');
    }
    if ((size_t)(a - p) >= kind_len || (size_t)(b - a - 1) >= branch_len) return 0;
    memcpy(kind, p, (size_t)(a - p));
    kind[a - p] = 0;
    memcpy(branch, a + 1, (size_t)(b - a - 1));
    branch[b - a - 1] = 0;
    *issued_at = t;
    return 1;
}

int sar_last_allows(const char *last, const char *kind, const char *branch, long long issued_at) {
    const char *line = last;
    while (line && *line) {
        const char *nl = strchr(line, '\n');
        size_t len = nl ? (size_t)(nl - line) : strlen(line);
        char k[64], b[64];
        long long t;
        if (sar_last_line(line, len, k, sizeof k, b, sizeof b, &t) && !strcmp(k, kind) && !strcmp(b, branch) &&
            issued_at < t)
            return 0;
        line = nl ? nl + 1 : line + len;
    }
    return 1;
}

char *sar_last_raise(const char *last, const char *kind, const char *branch, long long issued_at) {
    const char *text = last ? last : "", *line;
    char mine[160], *out = NULL;
    size_t n = 0, mine_len = 0;
    long long best = issued_at;
    int placed = 0, pass;
    for (pass = 0; pass < 2; pass++) {
        if (pass == 1) {
            mine_len = (size_t)snprintf(mine, sizeof mine, "%s %s %lld\n", kind, branch, best);
            out = (char *)malloc(strlen(text) + mine_len + 2);
            if (!out) abort();
        }
        for (line = text; *line;) {
            const char *nl = strchr(line, '\n');
            size_t len = nl ? (size_t)(nl - line) : strlen(line);
            char k[64], b[64];
            long long t;
            int ours = sar_last_line(line, len, k, sizeof k, b, sizeof b, &t) && !strcmp(k, kind) && !strcmp(b, branch);
            if (pass == 0) {
                if (ours && t > best) best = t;
            } else if (ours) {
                if (!placed) memcpy(out + n, mine, mine_len), n += mine_len, placed = 1;
            } else if (len) {
                memcpy(out + n, line, len), n += len;
                out[n++] = '\n';
            }
            line = nl ? nl + 1 : line + len;
        }
    }
    if (!placed) memcpy(out + n, mine, mine_len), n += mine_len;
    out[n] = 0;
    return out;
}

char *sar_last_merge(const char *into, const char *from) {
    char *out = (char *)malloc(strlen(into ? into : "") + 1);
    const char *line = from ? from : "";
    if (!out) abort();
    strcpy(out, into ? into : "");
    while (*line) {
        const char *nl = strchr(line, '\n');
        size_t len = nl ? (size_t)(nl - line) : strlen(line);
        char k[64], b[64];
        long long t;
        if (sar_last_line(line, len, k, sizeof k, b, sizeof b, &t)) {
            char *raised = sar_last_raise(out, k, b, t);
            free(out);
            out = raised;
        }
        line = nl ? nl + 1 : line + len;
    }
    return out;
}