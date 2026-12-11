#ifndef STELLA_APP_RELEASE_H
#define STELLA_APP_RELEASE_H

/* Publisher signatures on Stella app releases (the app-source upstream's commits and the app-bundle
 * manifests), the launcher side of the shared contract the desktop updater also implements.
 *
 * Envelope (JSON): {"alg":"ed25519+mldsa65","keyId":"<id>","statement":"<base64url, no padding>",
 *                   "signature":"<base64>"}
 * The hybrid signature (pq/stella_pq.h) covers the exact statement bytes under SAR_SOURCE_LABEL (a git
 * note on refs/notes/stella-release: one envelope, or a JSON array of envelopes, one per branch) or
 * SAR_BUNDLE_LABEL (the manifest's top-level "release" field). Every value checked comes from the
 * parsed statement:
 *   {"v":1,"kind":"stella-app-source","namespace","branch","commit","tree","source","release","issuedAt"}
 *   {"v":1,"kind":"stella-app-bundle","namespace","branch","commit","tree","source":{"issuedAt"},
 *    "platforms":{"<p>":{"sha256"[,"engine":{"version","sha256","member"|null}]}},
 *    "history":{"sha256"}|null,"issuedAt"}
 * A release's generation is its source note's issuedAt (a bundle's source.issuedAt).
 *
 * Shared record, <launcher root>/SAR_STATE_FILE (read and written by the launcher and the app):
 *   "stella-app-release-state 1\n" then one "<namespace> <branch> <keyId> <floor generation>\n" per
 *   namespace+branch; and the high-water floors SAR_FLOORS_FILE, the same lines under SAR_FLOORS_HEADER,
 *   which only writers of this protocol touch. Readers take the higher floor per namespace+branch across
 *   both. Any line in either, or either unreadable or malformed, is engaged: a release without a valid
 *   envelope is refused, and so is everything when no key is pinned. A release older than its
 *   namespace+branch floor is refused. Writers (this file and the app's release-signature.ts) follow the
 *   protocol in packages/contracts/app-release.ts: an OS lock on SAR_STATE_KERNEL_LOCK (never broken),
 *   the SAR_STATE_LOCK directory older writers honour, the floors raised first, then the record through a
 *   durable temp file and a re-read just before and right after its rename. */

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
#define SAR_STATE_FILE "app-release-state"
#define SAR_STATE_LOCK "app-release-state.lock"
#define SAR_STATE_KERNEL_LOCK "app-release-state.flock"
#define SAR_STATE_HEADER "stella-app-release-state 1"
#define SAR_FLOORS_FILE "app-release-floors"
#define SAR_FLOORS_HEADER "stella-app-release-floors 1"
#define SAR_PUBLIC_KEY_ENV "STELLA_APP_RELEASE_PUBLIC_KEY"

enum { SAR_INVALID = -1, SAR_ABSENT = 0, SAR_VALID = 1 };

typedef struct {
    char key_id[96];
    char ns[96];
    char branch[64];
    char commit[65];
    char tree[65];
    long long issued_at;
    long long generation;
    /* bundle statements: the installed platform's archive and engine, and the history pack ("" for none) */
    char archive_sha256[65];
    char history_sha256[65];
    int engine;
    char engine_version[64];
    char engine_sha256[65];
    char engine_member[256];
} SarStatement;

/* 1 when pins (one or more "<keyId>:<base64 public key>" separated by whitespace or commas) are all
 * well formed; an empty or NULL list is valid and pins nothing. */
int sar_pins_valid(const char *pins);
/* 1 when pins names at least one key. */
int sar_pins_present(const char *pins);

/* The namespace an upstream URL serves: the path segment before its final "<repo>.git". 1 on success. */
int sar_namespace_from_url(const char *url, char *out, size_t out_len);

/* A stella-engine version usable as a directory name, and an archive member path that stays inside the
 * archive (relative, no "." or ".." segments, no backslashes or colons). */
int sar_engine_version_ok(const char *version);
int sar_member_ok(const char *member);

/* The manifest's "release" envelope: SAR_ABSENT when it has none or no key is pinned, SAR_VALID with
 * *out filled when it verifies and its statement matches the manifest (namespace, branch, commit, and
 * platform: its sha256 and engine, signed and offered alike), SAR_INVALID otherwise. why gets the reason. */
int sar_check_manifest(const char *manifest, size_t len, const char *pins, const char *platform, const char *ns,
                       const char *branch, SarStatement *out, char *why, size_t why_len);

/* A commit's note on SAR_NOTES_REF (NULL when it has none): the envelope for branch, checked against
 * the namespace, commit and tree being taken. A note with no envelope for branch is SAR_ABSENT. */
int sar_check_note(const char *note, const char *pins, const char *ns, const char *commit, const char *tree,
                   const char *branch, SarStatement *out, char *why, size_t why_len);

/* 1 when root's record has a line, or can't be read or is malformed. */
int sar_engaged(const char *root);

/* Whether a release with this verdict may be taken under root's record: 0 yes, -1 refused (why set).
 * With apply, the record is raised to the release under the lock before this returns 0, and a record
 * that can't be written refuses. */
int sar_admit(const char *root, const char *pins, const char *ns, const char *branch, int verdict,
              const SarStatement *st, int apply, char *why, size_t why_len);

#ifdef __cplusplus
}
#endif

#endif