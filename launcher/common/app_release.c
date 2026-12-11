#include "app_release.h"

#include <errno.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#ifdef _WIN32
#include <windows.h>
#else
#include <fcntl.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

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

static int sar_ns_char(char c) { return sar_key_id_char(c); }

static int sar_ns_valid(const char *s) {
    size_t i, n = s ? strlen(s) : 0;
    if (n == 0 || n >= sizeof(((SarStatement *)0)->ns)) return 0;
    for (i = 0; i < n; i++)
        if (!sar_ns_char(s[i])) return 0;
    return strcmp(s, ".") != 0 && strcmp(s, "..") != 0;
}

int sar_pins_present(const char *pins) {
    const char *p = pins ? pins : "";
    for (; *p; p++)
        if (!sar_separator(*p)) return 1;
    return 0;
}

int sar_namespace_from_url(const char *url, char *out, size_t out_len) {
    const char *end, *last, *prev;
    size_t n;
    if (out && out_len) out[0] = 0;
    if (!url || !out || !out_len) return 0;
    end = url + strcspn(url, "?#");
    while (end > url && end[-1] == '/') end--;
    last = end;
    while (last > url && last[-1] != '/' && last[-1] != '\\') last--;
    if (last == url || (size_t)(end - last) < 5 || memcmp(end - 4, ".git", 4) != 0) return 0;
    prev = last - 1;
    while (prev > url && (prev[-1] == '/' || prev[-1] == '\\') && prev - 1 > url) prev--;
    end = prev;
    last = end;
    while (last > url && last[-1] != '/' && last[-1] != '\\') last--;
    n = (size_t)(end - last);
    if (n == 0 || n >= out_len) return 0;
    memcpy(out, last, n);
    out[n] = 0;
    if (!sar_ns_valid(out)) {
        out[0] = 0;
        return 0;
    }
    return 1;
}

int sar_engine_version_ok(const char *v) {
    size_t i, n = v ? strlen(v) : 0;
    if (n == 0 || n >= sizeof(((SarStatement *)0)->engine_version) || v[0] == '.') return 0;
    for (i = 0; i < n; i++)
        if (!(sar_key_id_char(v[i]) || v[i] == '+')) return 0;
    return strstr(v, "..") == NULL;
}

int sar_member_ok(const char *m) {
    size_t i, n = m ? strlen(m) : 0;
    const char *seg;
    if (n == 0 || n >= sizeof(((SarStatement *)0)->engine_member) || m[0] == '/') return 0;
    for (i = 0; i < n; i++) {
        unsigned char c = (unsigned char)m[i];
        if (c < 0x20 || c == 0x7f || c == '\\' || c == ':') return 0;
    }
    for (seg = m; seg && *seg;) {
        const char *slash = strchr(seg, '/');
        size_t len = slash ? (size_t)(slash - seg) : strlen(seg);
        if (len == 0 || (len == 1 && seg[0] == '.') || (len == 2 && seg[0] == '.' && seg[1] == '.')) return 0;
        seg = slash ? slash + 1 : NULL;
        if (slash && !*seg) return 0;
    }
    return 1;
}

static int sar_integer_ms(const mj_value *obj, const char *key, long long *out) {
    double v = -1;
    if (!mj_get_number(obj, key, &v) || v < 0 || v > 9007199254740991.0 || v != (double)(long long)v) return 0;
    *out = (long long)v;
    return 1;
}

/* Decodes and parses an envelope's statement without verifying it (caller frees); NULL when it can't. */
static mj_value *sar_peek(const mj_value *envelope) {
    const char *text = mj_get_string(envelope, "statement");
    unsigned char *bytes;
    size_t len = 0;
    mj_value *json;
    if (!envelope || envelope->type != MJ_OBJECT || !text || !(bytes = sar_unbase64url(text, &len))) return NULL;
    json = mj_parse((const char *)bytes, len);
    free(bytes);
    if (json && (json->type != MJ_OBJECT || !sar_unique_keys(json))) {
        mj_free(json);
        json = NULL;
    }
    return json;
}

/* Verifies the envelope under the pin named by its keyId; returns the parsed statement (caller frees)
 * or NULL with why set. */
static mj_value *sar_open(const mj_value *envelope, const char *pins, const char *label, const char *kind,
                          const char *ns, SarStatement *out, char *why, size_t why_len) {
    const char *alg = mj_get_string(envelope, "alg"), *key_id = mj_get_string(envelope, "keyId");
    const char *statement_text = mj_get_string(envelope, "statement"), *signature_text = mj_get_string(envelope, "signature");
    SarPin *list = NULL, *pin = NULL;
    size_t n = 0, i, statement_len = 0, signature_len = 0;
    unsigned char *statement = NULL, *signature = NULL;
    mj_value *json = NULL;
    const char *v_kind, *branch, *commit, *tree, *statement_ns;
    double v = 0;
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
    statement_ns = mj_get_string(json, "namespace");
    branch = mj_get_string(json, "branch");
    commit = mj_get_string(json, "commit");
    tree = mj_get_string(json, "tree");
    if (!mj_get_number(json, "v", &v) || v != 1 || !v_kind || strcmp(v_kind, kind) != 0) {
        sar_why(why, why_len, "the signed release statement is not a version 1 %s statement", kind);
        goto bad;
    }
    if (!sar_ns_valid(statement_ns) || !sar_branch_name(branch) || !sar_object_id(commit) || !tree ||
        strlen(tree) != strlen(commit) || !sar_object_id(tree) || !sar_integer_ms(json, "issuedAt", &out->issued_at)) {
        sar_why(why, why_len, "the signed release statement's namespace, branch, commit, tree or issuedAt is malformed");
        goto bad;
    }
    if (!ns || !*ns) {
        sar_why(why, why_len, "this install's app source namespace is unknown, so a release signed for %s can't be matched",
                statement_ns);
        goto bad;
    }
    if (strcmp(statement_ns, ns) != 0) {
        sar_why(why, why_len, "the release is signed for %s, not this install's %s", statement_ns, ns);
        goto bad;
    }
    snprintf(out->key_id, sizeof out->key_id, "%s", pin->key_id);
    snprintf(out->ns, sizeof out->ns, "%s", statement_ns);
    snprintf(out->branch, sizeof out->branch, "%s", branch);
    snprintf(out->commit, sizeof out->commit, "%s", commit);
    snprintf(out->tree, sizeof out->tree, "%s", tree);
    out->generation = out->issued_at;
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

/* 1 when a and b are both absent, or are equal strings. */
static int sar_same_optional(const mj_value *a, const mj_value *b) {
    int a_none = !a || a->type == MJ_NULL, b_none = !b || b->type == MJ_NULL;
    if (a_none || b_none) return a_none && b_none;
    return a->type == MJ_STRING && b->type == MJ_STRING && !strcmp(a->string, b->string);
}

static int sar_check_engine(const mj_value *offered, const mj_value *signed_engine, const char *platform,
                            SarStatement *out, char *why, size_t why_len) {
    const char *version, *sha;
    const mj_value *member;
    int offered_none = !offered || offered->type == MJ_NULL, signed_none = !signed_engine || signed_engine->type == MJ_NULL;
    if (offered_none && signed_none) return 1;
    if (signed_none || signed_engine->type != MJ_OBJECT || !sar_unique_keys(signed_engine)) {
        sar_why(why, why_len, "the manifest's %s engine is not signed", platform);
        return 0;
    }
    if (offered_none || offered->type != MJ_OBJECT) {
        sar_why(why, why_len, "the signed %s engine is missing from the manifest", platform);
        return 0;
    }
    version = mj_get_string(signed_engine, "version");
    sha = mj_get_string(signed_engine, "sha256");
    member = mj_get(signed_engine, "member");
    if (!sar_engine_version_ok(version) || !sar_lower_hex(sha, 64) ||
        (member && member->type != MJ_NULL && (member->type != MJ_STRING || !sar_member_ok(member->string)))) {
        sar_why(why, why_len, "the signed %s engine's version, sha256 or member is malformed", platform);
        return 0;
    }
    if (!mj_get_string(offered, "version") || strcmp(mj_get_string(offered, "version"), version) != 0 ||
        !sar_same_hex(mj_get_string(offered, "sha256"), sha) || !sar_same_optional(mj_get(offered, "member"), member)) {
        sar_why(why, why_len, "the manifest's %s engine is not the signed one", platform);
        return 0;
    }
    out->engine = 1;
    snprintf(out->engine_version, sizeof out->engine_version, "%s", version);
    snprintf(out->engine_sha256, sizeof out->engine_sha256, "%s", sha);
    if (member && member->type == MJ_STRING) snprintf(out->engine_member, sizeof out->engine_member, "%s", member->string);
    return 1;
}

int sar_check_manifest(const char *manifest, size_t len, const char *pins, const char *platform, const char *ns,
                       const char *branch, SarStatement *out, char *why, size_t why_len) {
    mj_value *json = NULL, *statement = NULL;
    const mj_value *envelope, *entry, *signed_entry, *history, *signed_platforms, *signed_history, *platforms, *source;
    const char *commit, *sha, *history_sha, *signed_sha;
    int result = SAR_INVALID;
    memset(out, 0, sizeof *out);
    if (why && why_len) why[0] = 0;
    if (!sar_pins_present(pins)) return SAR_ABSENT;
    json = manifest ? mj_parse(manifest, len) : NULL;
    if (!json || json->type != MJ_OBJECT || !sar_unique_keys(json)) {
        sar_why(why, why_len, "the manifest is not a JSON object");
        goto out;
    }
    envelope = mj_get(json, "release");
    if (!envelope) {
        result = SAR_ABSENT;
        goto out;
    }
    if (!(statement = sar_open(envelope, pins, SAR_BUNDLE_LABEL, SAR_BUNDLE_KIND, ns, out, why, why_len))) goto out;
    source = mj_get(statement, "source");
    if (!source || source->type != MJ_OBJECT || !sar_unique_keys(source) ||
        !sar_integer_ms(source, "issuedAt", &out->generation)) {
        sar_why(why, why_len, "the signed release statement has no source issuedAt");
        goto out;
    }
    commit = mj_get_string(json, "commit");
    if (!commit || !sar_same_hex(commit, out->commit)) {
        sar_why(why, why_len, "the manifest's commit %.12s is not the signed %.12s", commit ? commit : "(none)",
                out->commit);
        goto out;
    }
    if (!branch || strcmp(out->branch, branch) != 0) {
        sar_why(why, why_len, "the manifest is signed for the %s branch, not %s", out->branch, branch ? branch : "?");
        goto out;
    }
    platforms = mj_get(json, "platforms");
    signed_platforms = mj_get(statement, "platforms");
    if (!signed_platforms || signed_platforms->type != MJ_OBJECT || !sar_unique_keys(signed_platforms) ||
        !platforms || platforms->type != MJ_OBJECT || !sar_unique_keys(platforms)) {
        sar_why(why, why_len, "the manifest or its signed release statement has no platforms");
        goto out;
    }
    entry = platform ? mj_get(platforms, platform) : NULL;
    signed_entry = platform ? mj_get(signed_platforms, platform) : NULL;
    if (entry && entry->type == MJ_NULL) entry = NULL;
    if (signed_entry && signed_entry->type == MJ_NULL) signed_entry = NULL;
    if (!entry != !signed_entry) {
        sar_why(why, why_len, entry ? "the signed release statement does not cover the %s bundle"
                                    : "the signed %s bundle is missing from the manifest",
                platform);
        goto out;
    }
    if (entry) {
        if (entry->type != MJ_OBJECT || signed_entry->type != MJ_OBJECT || !sar_unique_keys(signed_entry)) {
            sar_why(why, why_len, "the manifest's %s entry is malformed", platform);
            goto out;
        }
        sha = mj_get_string(entry, "sha256");
        signed_sha = mj_get_string(signed_entry, "sha256");
        if (!sar_lower_hex(signed_sha, 64) || !sha || !sar_same_hex(sha, signed_sha)) {
            sar_why(why, why_len, "the manifest's %s sha256 is not the signed one", platform);
            goto out;
        }
        snprintf(out->archive_sha256, sizeof out->archive_sha256, "%s", signed_sha);
        if (!sar_check_engine(mj_get(entry, "engine"), mj_get(signed_entry, "engine"), platform, out, why, why_len))
            goto out;
    }
    history = mj_get(json, "history");
    signed_history = mj_get(statement, "history");
    if (!signed_history || signed_history->type == MJ_NULL) {
        if (history && history->type != MJ_NULL) {
            sar_why(why, why_len, "the manifest offers a history pack the release statement doesn't sign");
            goto out;
        }
    } else {
        signed_sha = mj_get_string(signed_history, "sha256");
        history_sha = mj_get_string(history, "sha256");
        if (!sar_lower_hex(signed_sha, 64)) {
            sar_why(why, why_len, "the signed release statement's history is malformed");
            goto out;
        }
        if (history && history->type != MJ_NULL && (!history_sha || !sar_same_hex(history_sha, signed_sha))) {
            sar_why(why, why_len, "the manifest's history pack is not the signed one");
            goto out;
        }
        if (history_sha) snprintf(out->history_sha256, sizeof out->history_sha256, "%s", signed_sha);
    }
    result = SAR_VALID;
out:
    if (result != SAR_VALID) memset(out, 0, sizeof *out);
    mj_free(statement);
    mj_free(json);
    return result;
}

int sar_check_note(const char *note, const char *pins, const char *ns, const char *commit, const char *tree,
                   const char *branch, SarStatement *out, char *why, size_t why_len) {
    mj_value *parsed = NULL, *statement = NULL;
    const mj_value *chosen = NULL;
    const char *start = note, *end;
    size_t i, count, matches = 0;
    int result = SAR_INVALID;
    memset(out, 0, sizeof *out);
    if (why && why_len) why[0] = 0;
    if (!sar_pins_present(pins) || !note) return SAR_ABSENT;
    while (*start == ' ' || *start == '\n' || *start == '\r' || *start == '\t') start++;
    end = start + strlen(start);
    while (end > start && (end[-1] == ' ' || end[-1] == '\n' || end[-1] == '\r' || end[-1] == '\t')) end--;
    if (end == start) {
        sar_why(why, why_len, "the release note is empty");
        goto out;
    }
    parsed = mj_parse(start, (size_t)(end - start));
    if (!parsed || (parsed->type != MJ_OBJECT && parsed->type != MJ_ARRAY) ||
        (parsed->type == MJ_ARRAY && parsed->count == 0)) {
        sar_why(why, why_len, "the release note is not an envelope or a list of envelopes");
        goto out;
    }
    count = parsed->type == MJ_ARRAY ? parsed->count : 1;
    for (i = 0; i < count; i++) {
        const mj_value *element = parsed->type == MJ_ARRAY ? &parsed->items[i] : parsed;
        mj_value *peeked = sar_peek(element);
        const char *element_branch = peeked ? mj_get_string(peeked, "branch") : NULL;
        if (!element_branch) {
            mj_free(peeked);
            sar_why(why, why_len, "the release note holds an envelope that is not well formed");
            goto out;
        }
        if (branch && !strcmp(element_branch, branch)) {
            chosen = element;
            matches++;
        }
        mj_free(peeked);
    }
    if (matches == 0) {
        result = SAR_ABSENT;
        goto out;
    }
    if (matches > 1) {
        sar_why(why, why_len, "the release note holds more than one envelope for the %s branch", branch);
        goto out;
    }
    if (!(statement = sar_open(chosen, pins, SAR_SOURCE_LABEL, SAR_SOURCE_KIND, ns, out, why, why_len))) goto out;
    if (!commit || strcmp(commit, out->commit) != 0) {
        sar_why(why, why_len, "the release note is signed for %.12s, not %.12s", out->commit, commit ? commit : "?");
        goto out;
    }
    if (!tree || strcmp(tree, out->tree) != 0) {
        sar_why(why, why_len, "%.12s's tree %.12s is not the signed %.12s", commit, tree ? tree : "?", out->tree);
        goto out;
    }
    result = SAR_VALID;
out:
    if (result != SAR_VALID) memset(out, 0, sizeof *out);
    mj_free(statement);
    mj_free(parsed);
    return result;
}

/* The shared record. */

typedef struct {
    char ns[96];
    char branch[64];
    char key_id[96];
    long long floor;
} SarLine;

typedef struct {
    SarLine *lines;
    size_t count;
} SarState;

static char *sar_path(const char *root, const char *name) {
    size_t n = strlen(root) + strlen(name) + 2;
    char *out = (char *)malloc(n);
    if (!out) abort();
    snprintf(out, n, "%s/%s", root, name);
    return out;
}

#ifdef _WIN32
static wchar_t *sar_wide(const char *s) {
    int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
    wchar_t *w = (wchar_t *)malloc((size_t)(n > 0 ? n : 1) * sizeof(wchar_t));
    if (!w) abort();
    if (n <= 0 || !MultiByteToWideChar(CP_UTF8, 0, s, -1, w, n)) w[0] = 0;
    return w;
}
#endif

/* 0 with *text the file's content (NULL when there is none), -1 when it can't be read. */
static int sar_read(const char *path, char **text) {
    size_t len = 0, cap = 4096;
    char *buf;
    int rc = -1;
#ifdef _WIN32
    wchar_t *wpath = sar_wide(path);
    HANDLE f = CreateFileW(wpath, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL,
                           OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    free(wpath);
    *text = NULL;
    if (f == INVALID_HANDLE_VALUE) {
        DWORD e = GetLastError();
        return e == ERROR_FILE_NOT_FOUND || e == ERROR_PATH_NOT_FOUND ? 0 : -1;
    }
#else
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    *text = NULL;
    if (fd < 0) return errno == ENOENT ? 0 : -1;
#endif
    buf = (char *)malloc(cap + 1);
    if (!buf) abort();
    for (;;) {
#ifdef _WIN32
        DWORD got = 0;
        if (!ReadFile(f, buf + len, (DWORD)(cap - len), &got, NULL)) break;
        if (got == 0) {
            rc = 0;
            break;
        }
        len += got;
#else
        ssize_t got = read(fd, buf + len, cap - len);
        if (got < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (got == 0) {
            rc = 0;
            break;
        }
        len += (size_t)got;
#endif
        if (len == cap) {
            char *grown;
            if (cap >= (1u << 20)) break;
            grown = (char *)realloc(buf, (cap *= 2) + 1);
            if (!grown) abort();
            buf = grown;
        }
    }
#ifdef _WIN32
    CloseHandle(f);
#else
    close(fd);
#endif
    if (rc != 0 || memchr(buf, 0, len)) {
        free(buf);
        return -1;
    }
    buf[len] = 0;
    *text = buf;
    return 0;
}

/* Makes fd's data durable: F_FULLFSYNC where the OS has it (macOS, where fsync alone stops at the drive's
 * cache). Only a volume or descriptor that doesn't support it (ENOTSUP, EOPNOTSUPP, EINVAL, ENOTTY) falls
 * back to fsync; any other failure of either fails. 0 on success. */
#ifndef _WIN32
static int sar_sync_fd(int fd) {
#ifdef F_FULLFSYNC
    for (;;) {
        if (fcntl(fd, F_FULLFSYNC) == 0) return 0;
        if (errno == EINTR) continue;
        if (errno != ENOTSUP && errno != EOPNOTSUPP && errno != EINVAL && errno != ENOTTY) return -1;
        break;
    }
#endif
    while (fsync(fd) != 0) {
        if (errno != EINTR) return -1;
    }
    return 0;
}
#endif

/* Writes text to a new, exclusively created temp file beside name and makes it durable: its path
 * (malloc'd), or NULL with nothing left behind. */
static char *sar_write_temp(const char *root, const char *name, const char *text) {
    static unsigned counter;
    char tmp_name[192];
    char *tmp;
    size_t len = strlen(text);
    int ok = 0;
#ifdef _WIN32
    LARGE_INTEGER now;
    QueryPerformanceCounter(&now);
    snprintf(tmp_name, sizeof tmp_name, "%s.%lu.%u.%llx.tmp", name, (unsigned long)GetCurrentProcessId(), ++counter,
             (unsigned long long)now.QuadPart);
    tmp = sar_path(root, tmp_name);
    {
        wchar_t *wtmp = sar_wide(tmp);
        HANDLE f = CreateFileW(wtmp, GENERIC_WRITE, 0, NULL, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, NULL);
        if (f != INVALID_HANDLE_VALUE) {
            DWORD put = 0;
            ok = WriteFile(f, text, (DWORD)len, &put, NULL) && put == (DWORD)len && FlushFileBuffers(f);
            if (!CloseHandle(f)) ok = 0;
            if (!ok) DeleteFileW(wtmp);
        }
        free(wtmp);
    }
#else
    struct timespec now;
    clock_gettime(CLOCK_REALTIME, &now);
    snprintf(tmp_name, sizeof tmp_name, "%s.%ld.%u.%lx.tmp", name, (long)getpid(), ++counter,
             (unsigned long)now.tv_nsec ^ (unsigned long)now.tv_sec);
    tmp = sar_path(root, tmp_name);
    {
        int fd = open(tmp, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0644);
        if (fd >= 0) {
            size_t off = 0;
            while (off < len) {
                ssize_t w = write(fd, text + off, len - off);
                if (w < 0 && errno == EINTR) continue;
                if (w <= 0) break;
                off += (size_t)w;
            }
            ok = off == len && sar_sync_fd(fd) == 0;
            if (close(fd) != 0) ok = 0;
            if (!ok) unlink(tmp);
        }
    }
#endif
    if (!ok) {
        free(tmp);
        return NULL;
    }
    return tmp;
}

static void sar_drop_temp(char *tmp) {
#ifdef _WIN32
    wchar_t *wtmp = sar_wide(tmp);
    DeleteFileW(wtmp);
    free(wtmp);
#else
    unlink(tmp);
#endif
    free(tmp);
}

/* Moves the durable temp file over root/name and makes the rename durable (the directory's fsync; on
 * Windows MOVEFILE_WRITE_THROUGH). 0 on success; the temp file is gone and freed either way. */
static int sar_commit_temp(const char *root, const char *name, char *tmp) {
    char *path = sar_path(root, name);
    int rc = -1;
#ifdef _WIN32
    {
        wchar_t *wtmp = sar_wide(tmp), *wpath = sar_wide(path);
        if (MoveFileExW(wtmp, wpath, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) rc = 0;
        else DeleteFileW(wtmp);
        free(wtmp);
        free(wpath);
    }
#else
    if (rename(tmp, path) == 0) {
        int dfd = open(root, O_RDONLY | O_CLOEXEC | O_DIRECTORY);
        if (dfd >= 0) {
            if (sar_sync_fd(dfd) == 0) rc = 0;
            close(dfd);
        }
    } else {
        unlink(tmp);
    }
#endif
    free(tmp);
    free(path);
    return rc;
}

static void sar_sleep_ms(unsigned ms) {
#ifdef _WIN32
    Sleep(ms);
#else
    struct timespec ts;
    ts.tv_sec = ms / 1000;
    ts.tv_nsec = (long)(ms % 1000) * 1000000L;
    while (nanosleep(&ts, &ts) != 0 && errno == EINTR) {}
#endif
}

/* Milliseconds on a monotonic clock. */
static unsigned long long sar_now_ms(void) {
#ifdef _WIN32
    return (unsigned long long)GetTickCount64();
#else
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (unsigned long long)ts.tv_sec * 1000ull + (unsigned long long)ts.tv_nsec / 1000000ull;
#endif
}

/* Waits up to 50 ms toward deadline: 1 when time is left to try again, 0 once the deadline has passed. */
static int sar_wait_until(unsigned long long deadline) {
    unsigned long long now = sar_now_ms();
    if (now >= deadline) return 0;
    sar_sleep_ms((unsigned)(deadline - now < 50 ? deadline - now : 50));
    return sar_now_ms() < deadline;
}

/* The writers' lock on the record (the protocol app-release.ts documents): an OS lock on
 * SAR_STATE_KERNEL_LOCK, which the OS drops with its holder so nobody ever breaks it, and, held under it,
 * the SAR_STATE_LOCK directory that writers from before the OS lock still honour. */
typedef struct {
#ifdef _WIN32
    HANDLE file;
#else
    int fd;
#endif
    int dir;
} SarLock;

#define SAR_LOCK_WAIT_MS 10000
#define SAR_LOCK_STALE_S 60

/* 0 with *lk held, or -1 when it stays held by someone else until wait_ms have passed on a monotonic clock
 * (one deadline over both parts; wait_ms 0 = a single try) or can't be taken. legacy: the SAR_STATE_LOCK
 * directory too (every change to SAR_STATE_FILE takes it; SAR_FLOORS_FILE alone doesn't). */
static int sar_lock(const char *root, SarLock *lk, unsigned wait_ms, int legacy) {
    char *kpath = sar_path(root, SAR_STATE_KERNEL_LOCK), *dpath = sar_path(root, SAR_STATE_LOCK);
    unsigned long long deadline = sar_now_ms() + wait_ms;
    int rc = -1;
#ifdef _WIN32
    wchar_t *wk = sar_wide(kpath), *wd = sar_wide(dpath);
    lk->file = INVALID_HANDLE_VALUE;
#else
    lk->fd = -1;
#endif
    lk->dir = 0;
    /* The OS lock: one open per take, so two takers in one process exclude each other too. */
    for (;;) {
#ifdef _WIN32
        DWORD e;
        lk->file = CreateFileW(wk, GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
        if (lk->file != INVALID_HANDLE_VALUE) break;
        e = GetLastError();
        if (e != ERROR_SHARING_VIOLATION && e != ERROR_LOCK_VIOLATION) goto out;
#else
        if (lk->fd < 0) lk->fd = open(kpath, O_RDWR | O_CREAT | O_CLOEXEC, 0644);
        if (lk->fd < 0) goto out;
        if (flock(lk->fd, LOCK_EX | LOCK_NB) == 0) break;
        if (errno == EINTR) continue;
        if (errno != EWOULDBLOCK && errno != EAGAIN) goto out;
#endif
        if (!sar_wait_until(deadline)) goto out;
    }
    if (!legacy) {
        rc = 0;
        goto out;
    }
    /* The legacy directory. With the OS lock held, only an older writer or a crashed one can have it; one
     * older than 60 s is moved aside the way those writers do it themselves. */
    for (;;) {
#ifdef _WIN32
        if (CreateDirectoryW(wd, NULL)) break;
        if (GetLastError() != ERROR_ALREADY_EXISTS) goto out;
        {
            WIN32_FILE_ATTRIBUTE_DATA attr;
            FILETIME now_ft;
            ULARGE_INTEGER now, then;
            GetSystemTimeAsFileTime(&now_ft);
            if (GetFileAttributesExW(wd, GetFileExInfoStandard, &attr)) {
                now.LowPart = now_ft.dwLowDateTime;
                now.HighPart = now_ft.dwHighDateTime;
                then.LowPart = attr.ftLastWriteTime.dwLowDateTime;
                then.HighPart = attr.ftLastWriteTime.dwHighDateTime;
                if (now.QuadPart > then.QuadPart && now.QuadPart - then.QuadPart > SAR_LOCK_STALE_S * 10000000ull)
                    RemoveDirectoryW(wd);
            }
        }
#else
        struct stat st;
        if (mkdir(dpath, 0700) == 0) break;
        if (errno != EEXIST) goto out;
        if (stat(dpath, &st) == 0 && time(NULL) - st.st_mtime > SAR_LOCK_STALE_S) rmdir(dpath);
#endif
        if (!sar_wait_until(deadline)) goto out;
    }
    lk->dir = 1;
    rc = 0;
out:
    if (rc != 0) {
#ifdef _WIN32
        if (lk->file != INVALID_HANDLE_VALUE) CloseHandle(lk->file);
        lk->file = INVALID_HANDLE_VALUE;
#else
        if (lk->fd >= 0) close(lk->fd);
        lk->fd = -1;
#endif
    }
#ifdef _WIN32
    free(wk);
    free(wd);
#endif
    free(kpath);
    free(dpath);
    return rc;
}

static void sar_unlock(const char *root, SarLock *lk) {
    char *dpath = sar_path(root, SAR_STATE_LOCK);
#ifdef _WIN32
    wchar_t *wd = sar_wide(dpath);
    if (lk->dir) RemoveDirectoryW(wd);
    free(wd);
    if (lk->file != INVALID_HANDLE_VALUE) CloseHandle(lk->file);
    lk->file = INVALID_HANDLE_VALUE;
#else
    if (lk->dir) rmdir(dpath);
    if (lk->fd >= 0) close(lk->fd);
    lk->fd = -1;
#endif
    lk->dir = 0;
    free(dpath);
}
static void sar_state_free(SarState *s) {
    free(s->lines);
    s->lines = NULL;
    s->count = 0;
}

/* Copies one space-free field of a line into out; NULL when it is empty, too long or the line ends. */
static const char *sar_field(const char *p, const char *end, char *out, size_t out_len, int last) {
    const char *stop = p;
    while (stop < end && *stop != ' ') stop++;
    if (stop == p || (size_t)(stop - p) >= out_len || (last ? stop != end : stop == end)) return NULL;
    memcpy(out, p, (size_t)(stop - p));
    out[stop - p] = 0;
    return last ? stop : stop + 1;
}

/* 0 parsed (NULL text = no record), -1 malformed. */
static int sar_state_parse(const char *text, const char *header, SarState *s) {
    const char *line, *nl;
    s->lines = NULL;
    s->count = 0;
    if (!text) return 0;
    nl = strchr(text, '\n');
    if (!nl || (size_t)(nl - text) != strlen(header) || memcmp(text, header, (size_t)(nl - text)) != 0)
        return -1;
    for (line = nl + 1; *line; line = nl + 1) {
        SarLine l;
        char floor_text[20];
        const char *end, *p;
        size_t i;
        SarLine *grown;
        nl = strchr(line, '\n');
        if (!nl) goto bad;
        end = nl;
        memset(&l, 0, sizeof l);
        if (!(p = sar_field(line, end, l.ns, sizeof l.ns, 0)) || !(p = sar_field(p, end, l.branch, sizeof l.branch, 0)) ||
            !(p = sar_field(p, end, l.key_id, sizeof l.key_id, 0)) ||
            !(p = sar_field(p, end, floor_text, sizeof floor_text, 1)))
            goto bad;
        if (!sar_ns_valid(l.ns) || !sar_branch_name(l.branch) || !sar_key_id_valid(l.key_id, strlen(l.key_id)) ||
            strlen(floor_text) > 16)
            goto bad;
        for (i = 0; floor_text[i]; i++) {
            if (floor_text[i] < '0' || floor_text[i] > '9') goto bad;
            l.floor = l.floor * 10 + (floor_text[i] - '0');
        }
        for (i = 0; i < s->count; i++)
            if (!strcmp(s->lines[i].ns, l.ns) && !strcmp(s->lines[i].branch, l.branch)) break;
        if (i < s->count) {
            if (l.floor > s->lines[i].floor) s->lines[i] = l;
            continue;
        }
        grown = (SarLine *)realloc(s->lines, (s->count + 1) * sizeof *s->lines);
        if (!grown) abort();
        s->lines = grown;
        s->lines[s->count++] = l;
    }
    return 0;
bad:
    sar_state_free(s);
    return -1;
}

static char *sar_state_text(const SarState *s, const char *header) {
    size_t i, cap = strlen(header) + 2 + s->count * 300, n;
    char *out = (char *)malloc(cap);
    if (!out) abort();
    n = (size_t)snprintf(out, cap, "%s\n", header);
    for (i = 0; i < s->count; i++)
        n += (size_t)snprintf(out + n, cap - n, "%s %s %s %lld\n", s->lines[i].ns, s->lines[i].branch, s->lines[i].key_id,
                              s->lines[i].floor);
    return out;
}

/* -1 unreadable, -2 malformed, 0 read (s filled; empty when the file doesn't exist). */
static int sar_state_load_file(const char *root, const char *name, const char *header, SarState *s) {
    char *path = sar_path(root, name), *text = NULL;
    int rc = sar_read(path, &text);
    free(path);
    s->lines = NULL;
    s->count = 0;
    if (rc != 0) return -1;
    rc = sar_state_parse(text, header, s) == 0 ? 0 : -2;
    free(text);
    return rc;
}

/* The shared record alone (what writers from before SAR_FLOORS_FILE read and write). */
static int sar_state_load(const char *root, SarState *s) { return sar_state_load_file(root, SAR_STATE_FILE, SAR_STATE_HEADER, s); }

/* The high-water floors only this protocol's writers keep, never touched by an older writer. */
static int sar_floors_load(const char *root, SarState *s) { return sar_state_load_file(root, SAR_FLOORS_FILE, SAR_FLOORS_HEADER, s); }

static int sar_state_engages(const SarState *s) { return s->count > 0; }

/* The line for ns+branch in s, or NULL. */
static SarLine *sar_state_find(const SarState *s, const char *ns, const char *branch) {
    size_t i;
    for (i = 0; i < s->count; i++)
        if (!strcmp(s->lines[i].ns, ns) && !strcmp(s->lines[i].branch, branch)) return &s->lines[i];
    return NULL;
}

/* Merges l into s: a namespace+branch s lacks is added, and a higher floor replaces a lower one. 1 when
 * s changed. */
static int sar_state_put(SarState *s, const SarLine *l) {
    SarLine *have = sar_state_find(s, l->ns, l->branch), *grown;
    if (have) {
        if (l->floor <= have->floor) return 0;
        *have = *l;
        return 1;
    }
    grown = (SarLine *)realloc(s->lines, (s->count + 1) * sizeof *s->lines);
    if (!grown) abort();
    s->lines = grown;
    s->lines[s->count++] = *l;
    return 1;
}

/* Merges every line of from into s: 1 when s changed. */
static int sar_state_merge(SarState *s, const SarState *from) {
    size_t i;
    int changed = 0;
    for (i = 0; i < from->count; i++) changed |= sar_state_put(s, &from->lines[i]);
    return changed;
}

/* 1 when have holds every namespace+branch of want at its floor or higher. */
static int sar_state_covers(const SarState *have, const SarState *want) {
    size_t i;
    for (i = 0; i < want->count; i++) {
        const SarLine *l = sar_state_find(have, want->lines[i].ns, want->lines[i].branch);
        if (!l || l->floor < want->lines[i].floor) return 0;
    }
    return 1;
}

/* 1 when cur already holds a floor above generation for ns+branch: another writer took a newer release
 * meanwhile, so this one would go back. */
static int sar_state_passed(const SarState *cur, const char *ns, const char *branch, long long generation) {
    const SarLine *l = sar_state_find(cur, ns, branch);
    return l && l->floor > generation;
}

/* Writes s as root's SAR_FLOORS_FILE (caller holds the OS lock). 0 written. */
static int sar_floors_write(const char *root, const SarState *s) {
    char *text = sar_state_text(s, SAR_FLOORS_HEADER), *tmp = sar_write_temp(root, SAR_FLOORS_FILE, text);
    free(text);
    return tmp ? sar_commit_temp(root, SAR_FLOORS_FILE, tmp) : -1;
}

/* What this install has taken: the record and the high-water floors merged, the higher floor per
 * namespace+branch. -1 when either can't be read, -2 when either is malformed, 0 read. With absorb, record
 * lines the floors don't hold yet (ones an older writer put there), as first read and as read again under
 * the lock, are checkpointed into the floors when the OS lock is free right now. Best effort: only a
 * checkpointed or acknowledged floor is kept from a later overwrite by an older writer. */
static int sar_state_load_all(const char *root, SarState *s, int absorb) {
    SarState floors;
    int rc = sar_state_load(root, s);
    if (rc != 0) return rc;
    rc = sar_floors_load(root, &floors);
    if (rc != 0) {
        sar_state_free(s);
        return rc;
    }
    if (absorb && !sar_state_covers(&floors, s)) {
        SarLock lk;
        if (sar_lock(root, &lk, 0, 0) == 0) {
            SarState record, held;
            if (sar_state_load(root, &record) == 0) {
                if (sar_floors_load(root, &held) == 0) {
                    int grew = sar_state_merge(&held, s);
                    grew |= sar_state_merge(&held, &record);
                    if (grew) sar_floors_write(root, &held);
                    sar_state_free(&held);
                }
                sar_state_merge(s, &record);
                sar_state_free(&record);
            }
            sar_unlock(root, &lk);
        }
    }
    sar_state_merge(s, &floors);
    sar_state_free(&floors);
    return 0;
}

int sar_engaged(const char *root) {
    SarState s;
    int engaged;
    if (sar_state_load_all(root, &s, 1) != 0) return 1;
    engaged = sar_state_engages(&s);
    sar_state_free(&s);
    return engaged;
}
/* Raises the high-water floors to want (caller holds the lock), merged with what they hold now; a floor
 * above generation for ns+branch there refuses. 0 written; -1 refused (why set). */
static int sar_floors_raise(const char *root, const SarState *want, const char *ns, const char *branch,
                            long long generation, char *why, size_t why_len) {
    SarState held;
    int rc;
    if (sar_floors_load(root, &held) != 0) {
        sar_why(why, why_len, "the app release floors %s/" SAR_FLOORS_FILE " can't be read", root);
        return -1;
    }
    if (sar_state_passed(&held, ns, branch, generation)) {
        sar_state_free(&held);
        sar_why(why, why_len, "it was signed before the last release taken here; refusing to go back to it");
        return -1;
    }
    sar_state_merge(&held, want);
    rc = sar_floors_write(root, &held);
    sar_state_free(&held);
    if (rc != 0) sar_why(why, why_len, "could not record the signed app release in %s/" SAR_FLOORS_FILE, root);
    return rc;
}

#define SAR_WRITE_ROUNDS 4

/* Writes want (read under the lock and raised to the release) as root's record without dropping or
 * lowering a line another writer put there: the record is read again just before the rename and right
 * after it, a line that is new or higher there is merged in and written again, and a floor above this
 * release's generation for its namespace+branch refuses it. 0 written; -1 refused (why set). */
static int sar_state_record(const char *root, SarState *want, const char *ns, const char *branch, long long generation,
                            char *why, size_t why_len) {
    int round;
    for (round = 0; round < SAR_WRITE_ROUNDS; round++) {
        SarState cur;
        char *text = sar_state_text(want, SAR_STATE_HEADER), *tmp = sar_write_temp(root, SAR_STATE_FILE, text);
        free(text);
        if (!tmp) {
            sar_why(why, why_len, "could not record the signed app release in %s/" SAR_STATE_FILE, root);
            return -1;
        }
        if (sar_state_load(root, &cur) != 0) {
            sar_drop_temp(tmp);
            sar_why(why, why_len, "the app release record %s/" SAR_STATE_FILE " changed into one that can't be read", root);
            return -1;
        }
        if (sar_state_passed(&cur, ns, branch, generation)) {
            sar_state_free(&cur);
            sar_drop_temp(tmp);
            sar_why(why, why_len, "it was signed before the last release taken here; refusing to go back to it");
            return -1;
        }
        if (sar_state_merge(want, &cur)) {
            sar_state_free(&cur);
            sar_drop_temp(tmp);
            continue;
        }
        sar_state_free(&cur);
        if (sar_commit_temp(root, SAR_STATE_FILE, tmp) != 0) {
            sar_why(why, why_len, "could not record the signed app release in %s/" SAR_STATE_FILE, root);
            return -1;
        }
        if (sar_state_load(root, &cur) != 0) {
            sar_why(why, why_len, "the app release record %s/" SAR_STATE_FILE " can't be read back", root);
            return -1;
        }
        if (sar_state_passed(&cur, ns, branch, generation)) {
            sar_state_free(&cur);
            sar_why(why, why_len, "it was signed before the last release taken here; refusing to go back to it");
            return -1;
        }
        if (sar_state_covers(&cur, want)) {
            sar_state_free(&cur);
            return 0;
        }
        sar_state_merge(want, &cur);
        sar_state_free(&cur);
    }
    sar_why(why, why_len, "the app release record %s/" SAR_STATE_FILE " kept changing under another writer", root);
    return -1;
}

int sar_admit(const char *root, const char *pins, const char *ns, const char *branch, int verdict,
              const SarStatement *st, int apply, char *why, size_t why_len) {
    SarState s = {0};
    SarLock lk;
    SarLine *line;
    int locked = 0, rc = -1, loaded;
    if (verdict == SAR_INVALID) {
        if (why && why_len && !why[0]) sar_why(why, why_len, "its release signature is refused");
        return -1;
    }
    if (apply && verdict == SAR_VALID) {
        if (sar_lock(root, &lk, SAR_LOCK_WAIT_MS, 1) != 0) {
            sar_why(why, why_len, "the app release record in %s is locked by another process", root);
            return -1;
        }
        locked = 1;
    }
    loaded = sar_state_load_all(root, &s, !locked);
    if (loaded == -1) {
        sar_why(why, why_len, "the app release record in %s can't be read", root);
        goto out;
    }
    if (loaded == -2) {
        sar_why(why, why_len, "the app release record in %s is malformed; it needs a repair", root);
        goto out;
    }
    if (!sar_pins_present(pins)) {
        if (sar_state_engages(&s)) {
            sar_why(why, why_len, "this launcher pins no app release key, but every app release here must be signed");
            goto out;
        }
        rc = 0;
        goto out;
    }
    if (verdict == SAR_ABSENT) {
        if (sar_state_engages(&s)) {
            sar_why(why, why_len, "it has no valid post-quantum release signature, which every release needs here now");
            goto out;
        }
        rc = 0;
        goto out;
    }
    if (!st || !ns || strcmp(st->ns, ns) != 0 || !branch || strcmp(st->branch, branch) != 0) {
        sar_why(why, why_len, "its release statement is not for this install's namespace and branch");
        goto out;
    }
    if (sar_state_passed(&s, ns, branch, st->generation)) {
        sar_why(why, why_len, "it was signed before the last release taken here; refusing to go back to it");
        goto out;
    }
    if (apply) {
        SarLine raised;
        memset(&raised, 0, sizeof raised);
        snprintf(raised.ns, sizeof raised.ns, "%s", ns);
        snprintf(raised.branch, sizeof raised.branch, "%s", branch);
        snprintf(raised.key_id, sizeof raised.key_id, "%s", st->key_id);
        raised.floor = st->generation;
        if ((line = sar_state_find(&s, ns, branch)) != NULL) *line = raised;
        else sar_state_put(&s, &raised);
        if (sar_floors_raise(root, &s, ns, branch, st->generation, why, why_len) != 0 ||
            sar_state_record(root, &s, ns, branch, st->generation, why, why_len) != 0)
            goto out;
    }
    rc = 0;
out:
    if (locked) sar_unlock(root, &lk);
    sar_state_free(&s);
    return rc;
}