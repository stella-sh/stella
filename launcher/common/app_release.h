#ifndef STELLA_APP_RELEASE_H
#define STELLA_APP_RELEASE_H

/* Publisher signatures on Stella app releases (the app-source upstream's commits and the app-bundle
 * manifests), the launcher side of the shared contract the desktop updater also implements.
 *
 * Envelope (JSON): {"alg":"ed25519+mldsa65","keyId":"<id>","statement":"<base64url, no padding>",
 *                   "signature":"<base64>"}
 * The hybrid signature (pq/stella_pq.h) covers the exact statement bytes under SAR_SOURCE_LABEL (a git
 * note on refs/notes/stella-release) or SAR_BUNDLE_LABEL (the manifest's top-level "release" field).
 * Every value checked comes from the parsed statement:
 *   {"v":1,"kind":"stella-app-source","namespace":..,"branch":..,"commit":..,"tree":..,"source":..,
 *    "release":..,"issuedAt":<ms>}
 *   {"v":1,"kind":"stella-app-bundle","namespace":..,"branch":..,"commit":..,"tree":..,
 *    "platforms":{"<platform>":{"sha256":..}},"history":{"sha256":..}|null,"issuedAt":<ms>}
 *
 * Files shared with the app, in the git common dir (and in the launcher root before a .git exists):
 *   SAR_RATCHET_FILE  "ed25519+mldsa65 <keyId>\n"; present, or unreadable for any reason but not
 *                     existing, means a release without a valid envelope is refused.
 *   SAR_LAST_FILE     lines "<kind> <branch> <issuedAt ms>\n"; a statement older than its own
 *                     kind+branch line is refused. Unknown lines are kept as they are. */

#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

#define SAR_ALG "ed25519+mldsa65"
#define SAR_SOURCE_LABEL "stella-app-source-release-v1"
#define SAR_BUNDLE_LABEL "stella-app-bundle-manifest-v1"
#define SAR_SOURCE_KIND "stella-app-source"
#define SAR_BUNDLE_KIND "stella-app-bundle"
#define SAR_NOTES_REF "refs/notes/stella-release"
#define SAR_NOTES_REFSPEC "+refs/notes/stella-release:refs/notes/stella-release"
#define SAR_RATCHET_FILE "app-release-hybrid"
#define SAR_LAST_FILE "app-release-last"
#define SAR_PUBLIC_KEY_ENV "STELLA_APP_RELEASE_PUBLIC_KEY"

enum { SAR_INVALID = -1, SAR_ABSENT = 0, SAR_VALID = 1 };

typedef struct {
    char key_id[96];
    char branch[64];
    char commit[65];
    char tree[65];
    long long issued_at;
    /* bundle statements: the installed platform's archive sha256, and the history pack's ("" for null) */
    char archive_sha256[65];
    char history_sha256[65];
} SarStatement;

/* 1 when pins (one or more "<keyId>:<base64 public key>" separated by whitespace or commas) are all
 * well formed; an empty or NULL list is valid and pins nothing. */
int sar_pins_valid(const char *pins);

/* The manifest's "release" envelope: SAR_ABSENT when it has none (or no key is pinned), SAR_VALID with
 * *out filled when it verifies and its statement matches the manifest (kind, commit, the platform's
 * sha256 and, when expected_branch is set, the branch), SAR_INVALID otherwise. why gets the reason. */
int sar_check_manifest(const char *manifest, size_t len, const char *pins, const char *platform,
                       const char *expected_branch, SarStatement *out, char *why, size_t why_len);

/* A commit's note on SAR_NOTES_REF (NULL when it has none): same results, checked against the commit
 * and tree being taken and, when set, the branch. */
int sar_check_note(const char *note, const char *pins, const char *commit, const char *tree,
                   const char *expected_branch, SarStatement *out, char *why, size_t why_len);

/* The ratchet file's content for keyId (malloc'd). */
char *sar_ratchet_line(const char *key_id);

/* 1 when issued_at is not older than last's line for kind+branch (last may be NULL). */
int sar_last_allows(const char *last, const char *kind, const char *branch, long long issued_at);
/* last with kind+branch raised to issued_at (never lowered), every other line kept (malloc'd). */
char *sar_last_raise(const char *last, const char *kind, const char *branch, long long issued_at);
/* into with every well-formed line of from raised into it (malloc'd). */
char *sar_last_merge(const char *into, const char *from);

#ifdef __cplusplus
}
#endif

#endif