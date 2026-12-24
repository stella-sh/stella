#ifndef STELLA_SOURCE_KEEPER_H
#define STELLA_SOURCE_KEEPER_H


#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

#define SK_APPLY_JOURNAL_FILE "stella-apply-journal.json"

typedef struct {
    char *from, *to, *phase;
    char **dirty;
    size_t dirty_count;
    int has_receipt;
} SkJournal;

int sk_journal_parse(const char *text, size_t len, SkJournal *out);
void sk_journal_free(SkJournal *j);
char *sk_journal_text(const char *from, const char *to, double at_ms);
int sk_journal_dirty(const SkJournal *j, const char *path);

typedef enum {
    SK_SETTLE_CHECK_SIGNATURES,
    SK_SETTLE_KEPT,
    SK_SETTLE_NOT_AN_END,
    SK_SETTLE_UNSIGNED,
    SK_SETTLE_ON_FROM,
    SK_SETTLE_ON_TO
} SkSettleStep;

SkSettleStep sk_settle_step(const SkJournal *j, const char *head, int from_signed, int to_signed);
int sk_settle_drops_journal(SkSettleStep settled, int has_receipt);

int sk_raw_diff_blobs(const char *record, char from_blob[65], char to_blob[65]);
int sk_index_entry(const char *line, char blob[65], const char **path);

typedef enum {
    SK_PATH_CHECK_PARTIAL,
    SK_PATH_OURS_THERE,
    SK_PATH_OURS_RESTORE,
    SK_PATH_OURS_REMOVE,
    SK_PATH_KEPT_RESTORE,
    SK_PATH_KEPT
} SkPathStep;

SkPathStep sk_settle_path(const char *now, const char *target, const char *other, const char *in_index, int partial);

#define SK_FALLBACK_FILE "engine-fallback"

typedef enum {
    SK_RECOVER_NOTHING,
    SK_RECOVER_RETURN_WITH_OWN,
    SK_RECOVER_RETURN_WITHOUT_OWN,
    SK_RECOVER_RESTART
} SkRecoverStep;

SkRecoverStep sk_recover_first(int has_known_good, const char *head_tree, const char *known_tree,
                               const char *fallback_list);
SkRecoverStep sk_recover_next(SkRecoverStep tried, int rc);
char *sk_fallback_line(const char *head_tree, const char *engine);

#define SK_EARLY_CRASHES_TO_RECOVER 2

typedef struct {
    char *key;
    int count;
} SkEarlyCrashes;

int sk_early_crash(SkEarlyCrashes *c, const char *head_tree, const char *engine, double since_ready,
                   double stable_seconds);
void sk_early_crashes_reset(SkEarlyCrashes *c);

#define SK_RETURN_SUBJECT "Return to the last working version"

int sk_find_return(const char *log, char **ret, char **parent);

/* ---- The sequences around those decisions ----
 * What a launcher runs (git, its signing key, files, its log) for the steps above, written once here
 * and run through the launcher's host: each launcher keeps only spawning processes, its key store,
 * its files and its window. Every string a hook returns is malloc'd and freed here; every string
 * passed to a hook is borrowed for the call. A sequence that fails says why through host->fail, and
 * each launcher keeps its own way of reporting it (Linux's last_error, an exception on Windows and
 * macOS). Where the launchers did a step differently, host->kind keeps each one's way. */
typedef enum { SK_HOST_LINUX, SK_HOST_WINDOWS, SK_HOST_MACOS } SkHostKind;
enum { SK_FILE_NONE, SK_FILE_REGULAR, SK_FILE_OTHER };

typedef struct {
    int code;
    char *out, *err;
    size_t out_len;
} SkRun;
void sk_run_free(SkRun *r);

typedef struct SkHost SkHost;
struct SkHost {
    void *ctx;
    SkHostKind kind;
    const char *app;
    char sep;
    long pid;
    int (*git)(const SkHost *h, const char *const *args, const char *const *env, SkRun *out);
    char *(*sign)(const SkHost *h, const char *tree);
    int (*verify)(const SkHost *h, const char *tree, const char *note);
    void (*log)(const SkHost *h, const char *line);
    void (*progress)(const SkHost *h, const char *status, double from, double to);
    void (*fail)(const SkHost *h, const char *message);
    const char *(*error)(const SkHost *h);
    char *(*read_file)(const SkHost *h, const char *path, size_t *len);
    int (*write_file)(const SkHost *h, const char *path, const char *data, size_t len);
    int (*remove_file)(const SkHost *h, const char *path);
    int (*remove_dir)(const SkHost *h, const char *path);
    int (*file_kind)(const SkHost *h, const char *path);
    int (*copy_file)(const SkHost *h, const char *from, const char *to);
    double (*now_ms)(const SkHost *h);
    char *(*common_dir)(const SkHost *h);
    const char *published_ref;
    char *(*fetch_published)(const SkHost *h);
    int (*ref_fast)(const SkHost *h, const char *ref, char **commit);
    void (*note_returned_from)(const SkHost *h, const char *head);
    void (*forget_deps)(const SkHost *h);
    char *(*iso_now)(const SkHost *h);
    const char *root;
    int (*has_known_good)(const SkHost *h);
    int (*go_back)(const SkHost *h, int automatic);
    void (*restoring)(const SkHost *h, const char *status, double from, double to);
    int (*append_file)(const SkHost *h, const char *path, const char *data, size_t len);
    /* The install's hybrid tree key (pq/stella_pq.h, p256+mldsa44): its P-256 half is the key behind
     * sign and verify. tree_key gives that key's uncompressed public point and the ML-DSA-44 seed and
     * returns 2, 1 with the point only (this install has no seed: classical notes only), 0 without a key. p256_sign signs over SHA-256 as raw r||s;
     * p256_verify checks raw r||s against the same key. */
    int (*tree_key)(const SkHost *h, unsigned char p256_public[65], unsigned char seed[32]);
    int (*p256_sign)(const SkHost *h, const unsigned char *message, size_t len, unsigned char signature[64]);
    int (*p256_verify)(const SkHost *h, const unsigned char *message, size_t len, const unsigned char signature[64]);
    int (*random)(const SkHost *h, unsigned char *out, size_t len);
    /* App release signatures (app_release.h), NULL where the host has none: take_published records the
     * published tip fetch_published checked before the checkout moves onto it (0, or -1 when it may not be
     * taken); known_good_allowed answers 1 when going back to commit is allowed under the release record. */
    int (*take_published)(const SkHost *h, const char *tip);
    int (*known_good_allowed)(const SkHost *h, const char *commit);
};

char *sk_sign_head(const SkHost *h, const char *expected);
/* Signing writes the classical note (refs/notes/stella-signed, read by every launcher and app) and,
 * with a tree key, the hybrid note (refs/notes/stella-signed-hybrid). A commit counts as signed by a
 * valid hybrid note, or by a valid classical note until the checkout is ratcheted: sk_tree_ratchet
 * gives every classically signed commit its hybrid note, then records the ratchet and the hybrid public
 * key in tree-signing-hybrid in the checkout's git directory, after which only hybrid notes under that
 * key count there. It answers 1 once ratcheted, 0 while it can't be yet (no tree key, or a step failed;
 * it is tried again). */
int sk_tree_ratchet(const SkHost *h);
int sk_tree_ratcheted(const SkHost *h);
/* base64 of the hybrid public key (P-256 point || ML-DSA-44 public), or NULL without a tree key. */
char *sk_tree_public_key(const SkHost *h);
char *sk_sign_commit(const SkHost *h, const char *commit);
/* Whether commit (tree) carries a valid note from the install key: 1, 0 (none, or not this key's), or
 * -1 when git couldn't run to look (Windows only, after fail; Linux and macOS read that as 0). */
int sk_commit_signed(const SkHost *h, const char *commit, const char *tree);
int sk_commit_is_signed(const SkHost *h, const char *commit);
/* Whether commit's hybrid note was made with this install's ML-DSA-44 seed, whichever P-256 key made its other half. */
int sk_commit_keeps_seed_signature(const SkHost *h, const char *commit);
int sk_changed_files(const SkHost *h, char ***lines);
void sk_lines_free(char **lines, int count);
void sk_settle_interrupted_move(const SkHost *h);
int sk_advance_head(const SkHost *h, const char *to);

#define SK_KNOWN_GOOD_REF "refs/stella/known-good"
#define SK_RETURNED_FROM_REF "refs/stella/returned-from"
#define SK_HEALED_RETURN_REF "refs/stella/healed-return"
int sk_pull_forward_after_failure(const SkHost *h);
/* What an old launcher's return commit took out comes back once a newer version is published, once
 * per such commit: 1 when there is nothing to heal (no return, or healed already), 0 when it moved
 * or left it, -1 when a step failed (Windows, macOS; Linux carries on). */
int sk_heal_returned_version(const SkHost *h);
int sk_return_to_known_good(const SkHost *h, int automatic);
char *sk_pinned_engine(const SkHost *h, const char *rev);
void sk_take_published_engine_version(const SkHost *h);
int sk_recover_start_failure(const SkHost *h, const char *ran_engine);
#ifdef __cplusplus
}
#endif

#endif