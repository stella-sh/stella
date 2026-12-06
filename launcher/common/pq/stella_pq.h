#ifndef STELLA_PQ_H
#define STELLA_PQ_H

/* Hybrid post-quantum signatures for the launchers, byte for byte the contract in
 * packages/contracts/pq-hybrid.ts: both halves sign
 *   "stella-hybrid-sig-v1" 0x00 <alg> 0x00 <label> 0x00 <message>
 * (ML-DSA pure, empty context), and a signature is valid only when both verify.
 *
 * Release signature (one for all three launchers): ed25519+mldsa65 under label
 * SPQ_RELEASE_LABEL over "stella-launcher-update\n<VERSION>\n" + the exact SHA256SUMS bytes,
 * published base64 as SPQ_RELEASE_SIGNATURE_FILE beside SHA256SUMS.sig.
 *
 * Tree signature (per install): p256+mldsa44 under label SPQ_TREE_LABEL over
 * "stella-tree-v1\n<tree>\n", kept base64 on refs/notes/SPQ_TREE_NOTES_REF beside the classical
 * note on refs/notes/stella-signed. The P-256 half is the install's existing key. */

#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

#define SPQ_SEED_BYTES 32
#define SPQ_P256_PUBLIC_BYTES 65
#define SPQ_P256_SIGNATURE_BYTES 64
#define SPQ_MLDSA44_PUBLIC_BYTES 1312
#define SPQ_MLDSA44_SIGNATURE_BYTES 2420

#define SPQ_RELEASE_ALG "ed25519+mldsa65"
#define SPQ_RELEASE_LABEL "stella-launcher-release"
#define SPQ_RELEASE_PUBLIC_BYTES (32 + 1952)
#define SPQ_RELEASE_SIGNATURE_BYTES (64 + 3309)
#define SPQ_RELEASE_SIGNATURE_FILE "SHA256SUMS.hybrid.sig"
#define SPQ_RELEASE_RATCHET_FILE "launcher-release-hybrid"

#define SPQ_TREE_ALG "p256+mldsa44"
#define SPQ_TREE_LABEL "stella-launcher-tree"
#define SPQ_TREE_PUBLIC_BYTES (SPQ_P256_PUBLIC_BYTES + SPQ_MLDSA44_PUBLIC_BYTES)
#define SPQ_TREE_SIGNATURE_BYTES (SPQ_P256_SIGNATURE_BYTES + SPQ_MLDSA44_SIGNATURE_BYTES)
#define SPQ_TREE_NOTES_REF "stella-signed-hybrid"
#define SPQ_TREE_RATCHET_FILE "tree-signing-hybrid"

unsigned char *spq_signed_bytes(const char *alg, const char *label, const void *message, size_t len, size_t *out_len);

/* 1 when signature is a valid ed25519+mldsa65 signature of message under label and public_key. */
int spq_hybrid65_verify(const unsigned char *public_key, size_t public_len, const char *label, const void *message,
                        size_t len, const unsigned char *signature, size_t signature_len);

/* 1 when signature is a valid release signature of (version, sums) under public_key. */
int spq_release_verify(const unsigned char *public_key, size_t public_len, unsigned long long version, const void *sums,
                       size_t sums_len, const unsigned char *signature, size_t signature_len);

void spq_wipe(void *data, size_t len);

/* What both halves of a tree signature sign. */
unsigned char *spq_tree_signed_bytes(const char *tree, size_t *out_len);
int spq_tree_mldsa_public(const unsigned char seed[SPQ_SEED_BYTES], unsigned char public_key[SPQ_MLDSA44_PUBLIC_BYTES]);
int spq_tree_mldsa_sign(const unsigned char seed[SPQ_SEED_BYTES], const unsigned char rnd[32],
                        const unsigned char *signed_bytes, size_t len,
                        unsigned char signature[SPQ_MLDSA44_SIGNATURE_BYTES]);
int spq_tree_mldsa_verify(const unsigned char public_key[SPQ_MLDSA44_PUBLIC_BYTES], const unsigned char *signed_bytes,
                          size_t len, const unsigned char signature[SPQ_MLDSA44_SIGNATURE_BYTES]);

/* P-256 halves are r||s with s at most n/2 (the contract rejects high-S). */
int spq_p256_low_s(const unsigned char signature[SPQ_P256_SIGNATURE_BYTES]);
void spq_p256_make_low_s(unsigned char signature[SPQ_P256_SIGNATURE_BYTES]);

char *spq_base64(const unsigned char *data, size_t len);
/* Strict base64 with surrounding whitespace ignored; NULL when malformed. */
unsigned char *spq_unbase64(const char *text, size_t *out_len);

#ifdef __cplusplus
}
#endif

#endif