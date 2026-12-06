#include "stella_pq.h"

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#if defined(__GNUC__) || defined(__clang__)
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wunused-function"
#endif

#define MLD_CONFIG_MULTILEVEL_WITH_SHARED
#define MLD_CONFIG_MONOBUILD_KEEP_SHARED_HEADERS
#define MLD_CONFIG_PARAMETER_SET 44
#include "mldsa-native/mldsa_native.c"
#undef MLD_CONFIG_PARAMETER_SET
#undef MLD_CONFIG_MULTILEVEL_WITH_SHARED

#define MLD_CONFIG_MULTILEVEL_NO_SHARED
#define MLD_CONFIG_PARAMETER_SET 65
#include "mldsa-native/mldsa_native.c"
#undef MLD_CONFIG_PARAMETER_SET
#undef MLD_CONFIG_MONOBUILD_KEEP_SHARED_HEADERS
#undef MLD_CONFIG_MULTILEVEL_NO_SHARED

#define MLD_CONFIG_PARAMETER_SET 44
#include "mldsa-native/mldsa_native.h"
#undef MLD_CONFIG_PARAMETER_SET
#undef MLD_H
#define MLD_CONFIG_PARAMETER_SET 65
#include "mldsa-native/mldsa_native.h"
#undef MLD_CONFIG_PARAMETER_SET

#if defined(__GNUC__) || defined(__clang__)
#pragma GCC diagnostic pop
#endif

#include "monocypher/monocypher-ed25519.h"

#define SPQ_PREFIX "stella-hybrid-sig-v1"
#define SPQ_ED25519_PUBLIC 32
#define SPQ_ED25519_SIGNATURE 64

static const uint8_t SPQ_PURE_EMPTY_CONTEXT[2] = {0, 0};

unsigned char *spq_signed_bytes(const char *alg, const char *label, const void *message, size_t len, size_t *out_len) {
    size_t p = strlen(SPQ_PREFIX), a = strlen(alg), l = strlen(label), at = 0;
    unsigned char *out;
    if (!l) return NULL;
    out = (unsigned char *)malloc(p + 1 + a + 1 + l + 1 + len + 1);
    if (!out) abort();
    memcpy(out + at, SPQ_PREFIX, p), at += p, out[at++] = 0;
    memcpy(out + at, alg, a), at += a, out[at++] = 0;
    memcpy(out + at, label, l), at += l, out[at++] = 0;
    if (len) memcpy(out + at, message, len), at += len;
    *out_len = at;
    return out;
}

void spq_wipe(void *data, size_t len) { crypto_wipe(data, len); }

/* RFC 8032 decoding, as the strict TypeScript verifier does it: y below 2^255 - 19, and no sign bit
 * on a point whose x is 0 (y = 1 or y = p - 1). */
static int spq_ed25519_canonical(const unsigned char a[SPQ_ED25519_PUBLIC]) {
    int i, high = 1, low = a[0] == 1 && (a[31] & 0x7f) == 0;
    for (i = 1; i < 31; i++) {
        if (a[i] != 0xff) high = 0;
        if (a[i] != 0) low = 0;
    }
    high = high && (a[31] & 0x7f) == 0x7f;
    if (high && a[0] >= 0xed) return 0;
    if ((a[31] & 0x80) && (low || (high && a[0] == 0xec))) return 0;
    return 1;
}

int spq_hybrid65_verify(const unsigned char *public_key, size_t public_len, const char *label, const void *message,
                        size_t len, const unsigned char *signature, size_t signature_len) {
    unsigned char *signed_bytes;
    size_t signed_len;
    int classical, pq;
    if (!public_key || !signature || !label || public_len != SPQ_RELEASE_PUBLIC_BYTES ||
        signature_len != SPQ_RELEASE_SIGNATURE_BYTES || !spq_ed25519_canonical(public_key))
        return 0;
    if (!(signed_bytes = spq_signed_bytes(SPQ_RELEASE_ALG, label, message, len, &signed_len))) return 0;
    classical = crypto_ed25519_check(signature, public_key, signed_bytes, signed_len) == 0;
    pq = stella_mldsa65_verify_internal(signature + SPQ_ED25519_SIGNATURE, signed_bytes, signed_len,
                                        SPQ_PURE_EMPTY_CONTEXT, sizeof SPQ_PURE_EMPTY_CONTEXT,
                                        public_key + SPQ_ED25519_PUBLIC, 0) == 0;
    free(signed_bytes);
    return classical && pq;
}

int spq_release_verify(const unsigned char *public_key, size_t public_len, unsigned long long version, const void *sums,
                       size_t sums_len, const unsigned char *signature, size_t signature_len) {
    char head[64];
    int head_len = snprintf(head, sizeof head, "stella-launcher-update\n%llu\n", version);
    unsigned char *message;
    int ok;
    if (head_len <= 0 || (size_t)head_len >= sizeof head) return 0;
    message = (unsigned char *)malloc((size_t)head_len + sums_len + 1);
    if (!message) abort();
    memcpy(message, head, (size_t)head_len);
    if (sums_len) memcpy(message + head_len, sums, sums_len);
    ok = spq_hybrid65_verify(public_key, public_len, SPQ_RELEASE_LABEL, message, (size_t)head_len + sums_len, signature,
                             signature_len);
    free(message);
    return ok;
}

unsigned char *spq_tree_signed_bytes(const char *tree, size_t *out_len) {
    size_t n = strlen(tree);
    char *message = (char *)malloc(n + 17);
    unsigned char *out;
    if (!message) abort();
    memcpy(message, "stella-tree-v1\n", 15);
    memcpy(message + 15, tree, n);
    message[15 + n] = '\n';
    out = spq_signed_bytes(SPQ_TREE_ALG, SPQ_TREE_LABEL, message, n + 16, out_len);
    free(message);
    return out;
}

int spq_tree_mldsa_public(const unsigned char seed[SPQ_SEED_BYTES], unsigned char public_key[SPQ_MLDSA44_PUBLIC_BYTES]) {
    uint8_t *secret = (uint8_t *)malloc(MLDSA44_SECRETKEYBYTES);
    int ok;
    if (!secret) abort();
    ok = stella_mldsa44_keypair_internal(public_key, secret, seed) == 0;
    crypto_wipe(secret, MLDSA44_SECRETKEYBYTES);
    free(secret);
    return ok;
}

int spq_tree_mldsa_sign(const unsigned char seed[SPQ_SEED_BYTES], const unsigned char rnd[32],
                        const unsigned char *signed_bytes, size_t len,
                        unsigned char signature[SPQ_MLDSA44_SIGNATURE_BYTES]) {
    uint8_t *secret = (uint8_t *)malloc(MLDSA44_SECRETKEYBYTES), public_key[MLDSA44_PUBLICKEYBYTES];
    int ok;
    if (!secret) abort();
    ok = stella_mldsa44_keypair_internal(public_key, secret, seed) == 0 &&
         stella_mldsa44_signature_internal(signature, signed_bytes, len, SPQ_PURE_EMPTY_CONTEXT,
                                           sizeof SPQ_PURE_EMPTY_CONTEXT, rnd, secret, 0) == 0;
    crypto_wipe(secret, MLDSA44_SECRETKEYBYTES);
    free(secret);
    return ok;
}

int spq_tree_mldsa_verify(const unsigned char public_key[SPQ_MLDSA44_PUBLIC_BYTES], const unsigned char *signed_bytes,
                          size_t len, const unsigned char signature[SPQ_MLDSA44_SIGNATURE_BYTES]) {
    return stella_mldsa44_verify_internal(signature, signed_bytes, len, SPQ_PURE_EMPTY_CONTEXT,
                                          sizeof SPQ_PURE_EMPTY_CONTEXT, public_key, 0) == 0;
}

static const uint8_t SPQ_P256_HALF_ORDER[32] = {0x7f, 0xff, 0xff, 0xff, 0x80, 0x00, 0x00, 0x00, 0x7f, 0xff, 0xff,
                                                0xff, 0xff, 0xff, 0xff, 0xff, 0xde, 0x73, 0x7d, 0x56, 0xd3, 0x8b,
                                                0xcf, 0x42, 0x79, 0xdc, 0xe5, 0x61, 0x7e, 0x31, 0x92, 0xa8};
static const uint8_t SPQ_P256_ORDER[32] = {0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff,
                                           0xff, 0xff, 0xff, 0xff, 0xff, 0xbc, 0xe6, 0xfa, 0xad, 0xa7, 0x17,
                                           0x9e, 0x84, 0xf3, 0xb9, 0xca, 0xc2, 0xfc, 0x63, 0x25, 0x51};

int spq_p256_low_s(const unsigned char signature[SPQ_P256_SIGNATURE_BYTES]) {
    return memcmp(signature + 32, SPQ_P256_HALF_ORDER, 32) <= 0;
}

void spq_p256_make_low_s(unsigned char signature[SPQ_P256_SIGNATURE_BYTES]) {
    int i, borrow = 0;
    unsigned char *s = signature + 32;
    if (spq_p256_low_s(signature)) return;
    for (i = 31; i >= 0; i--) {
        int d = (int)SPQ_P256_ORDER[i] - (int)s[i] - borrow;
        borrow = d < 0;
        s[i] = (unsigned char)(d + (borrow ? 256 : 0));
    }
}

static const char SPQ_B64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

char *spq_base64(const unsigned char *data, size_t len) {
    char *out = (char *)malloc((len + 2) / 3 * 4 + 1), *o = out;
    size_t i;
    if (!out) abort();
    for (i = 0; i + 2 < len; i += 3) {
        *o++ = SPQ_B64[data[i] >> 2];
        *o++ = SPQ_B64[((data[i] & 3) << 4) | (data[i + 1] >> 4)];
        *o++ = SPQ_B64[((data[i + 1] & 15) << 2) | (data[i + 2] >> 6)];
        *o++ = SPQ_B64[data[i + 2] & 63];
    }
    if (i < len) {
        *o++ = SPQ_B64[data[i] >> 2];
        if (i + 1 < len) {
            *o++ = SPQ_B64[((data[i] & 3) << 4) | (data[i + 1] >> 4)];
            *o++ = SPQ_B64[(data[i + 1] & 15) << 2];
        } else {
            *o++ = SPQ_B64[(data[i] & 3) << 4];
            *o++ = '=';
        }
        *o++ = '=';
    }
    *o = 0;
    return out;
}

static int spq_b64_value(char c) {
    const char *at = c ? strchr(SPQ_B64, c) : NULL;
    return at ? (int)(at - SPQ_B64) : -1;
}

static int spq_space(char c) { return c == ' ' || c == '\n' || c == '\r' || c == '\t'; }

unsigned char *spq_unbase64(const char *text, size_t *out_len) {
    const char *start = text, *end;
    size_t n, pad = 0, i, o = 0;
    unsigned char *out;
    if (!text) return NULL;
    while (*start && spq_space(*start)) start++;
    end = start + strlen(start);
    while (end > start && spq_space(end[-1])) end--;
    n = (size_t)(end - start);
    if (n == 0 || n % 4) return NULL;
    if (start[n - 1] == '=') pad++;
    if (start[n - 2] == '=') pad++;
    out = (unsigned char *)malloc(n / 4 * 3 + 1);
    if (!out) abort();
    for (i = 0; i < n; i += 4) {
        int v[4], k;
        for (k = 0; k < 4; k++) {
            int last_group = i + 4 == n;
            if (last_group && start[i + k] == '=' && k >= 4 - (int)pad) v[k] = 0;
            else if ((v[k] = spq_b64_value(start[i + k])) < 0) {
                free(out);
                return NULL;
            }
        }
        out[o++] = (unsigned char)((v[0] << 2) | (v[1] >> 4));
        out[o++] = (unsigned char)(((v[1] & 15) << 4) | (v[2] >> 2));
        out[o++] = (unsigned char)(((v[2] & 3) << 6) | v[3]);
    }
    *out_len = o - pad;
    return out;
}