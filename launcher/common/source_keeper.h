#ifndef STELLA_SOURCE_KEEPER_H
#define STELLA_SOURCE_KEEPER_H

/* ---- What a launcher decides when Stella won't start, or a move of its files was cut short ----
 *
 * The decisions the Linux, Windows and macOS launchers share, with no I/O: each launcher reads git
 * and files, asks here what the next step is, and does it. A step that needs one more fact (a
 * signature, a file's content) says so and is asked again with it, so nothing is read that the
 * decision doesn't need.
 *
 * The apply journal's format is Stella's (app-source-service.ts ApplyJournal); older launchers and
 * apps read and write it too, so it never changes here. */

#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

/* ---- The apply journal: <git common dir>/stella-apply-journal.json ----
 * {"from","to","phase","dirty","at"[,"receipt"]}, written before a move of HEAD starts and removed
 * once the move was kept or put back. */
#define SK_APPLY_JOURNAL_FILE "stella-apply-journal.json"

typedef struct {
    char *from, *to, *phase; /* two object names; moving | moved | kept | taking-back */
    char **dirty;            /* paths with edits of their own before the move: never touched */
    size_t dirty_count;
    int has_receipt;         /* Stella still owes its receipt: it drops the journal itself */
} SkJournal;

/* 1 with the journal in out; 0 when the text isn't one this launcher can read (Stella logs and
 * drops such a journal too). */
int sk_journal_parse(const char *text, size_t len, SkJournal *out);
void sk_journal_free(SkJournal *j);
/* The journal a launcher writes before its own move from `from` to `to` (malloc'd). */
char *sk_journal_text(const char *from, const char *to, double at_ms);
int sk_journal_dirty(const SkJournal *j, const char *path);

/* ---- Settling a move cut short ----
 * Only a move between two signed versions (both ends verified now) is settled, on `from` for a
 * torn or half-taken-back move and on `to` once the branch got there. */
typedef enum {
    SK_SETTLE_CHECK_SIGNATURES, /* ask again with whether each end is signed */
    SK_SETTLE_KEPT,             /* the move went in; Stella finishes it */
    SK_SETTLE_NOT_AN_END,       /* HEAD is neither end: nothing of it to settle */
    SK_SETTLE_UNSIGNED,         /* not between two signed versions: left to the outside-changes check */
    SK_SETTLE_ON_FROM,
    SK_SETTLE_ON_TO
} SkSettleStep;

/* from_signed, to_signed: 1, 0, or -1 when not checked yet. */
SkSettleStep sk_settle_step(const SkJournal *j, const char *head, int from_signed, int to_signed);
/* The journal goes once the move settled, unless it settled on `to` and Stella still owes its receipt. */
int sk_settle_drops_journal(SkSettleStep settled, int has_receipt);

/* One record of `git diff --raw -z --no-abbrev`, ":<mode> <mode> <from blob> <to blob> <status>":
 * the two blobs, "" for a side without the path. 0 when it isn't one. */
int sk_raw_diff_blobs(const char *record, char from_blob[65], char to_blob[65]);
/* One entry of `git ls-files -s -z`, "<mode> <blob> <stage>\t<path>": its blob and path. 0 when it isn't one. */
int sk_index_entry(const char *line, char blob[65], const char **path);

typedef enum {
    SK_PATH_CHECK_PARTIAL, /* ask again with whether the file is part of either end, as git was writing it */
    SK_PATH_OURS_THERE,    /* the move's own doing, already the target's (or nothing to put back) */
    SK_PATH_OURS_RESTORE,  /* the move's own doing: index and file go to the target */
    SK_PATH_OURS_REMOVE,   /* the move's own doing, a file the target doesn't have */
    SK_PATH_KEPT_RESTORE,  /* someone's edit: kept, its index entry goes to the target */
    SK_PATH_KEPT           /* someone's edit, nothing in the index to put back */
} SkPathStep;

/* A path the move touched, not dirty before it. now: what the file holds (as git would store it,
 * "" when absent); target, other: the two ends' blobs ("" when that end hasn't it); in_index: the
 * index's blob, or NULL. partial: 1, 0, or -1 when not checked yet. */
SkPathStep sk_settle_path(const char *now, const char *target, const char *other, const char *in_index, int partial);

/* ---- A start that failed ----
 * One recovery step per broken version: <root>/engine-fallback lists the trees already left
 * ("<tree> <engine|electron>"). In order:
 *  1. back to the last working version (refs/stella/known-good) with this install's own changes
 *     since then on top, when they apply again onto it;
 *  2. back to it without them when they didn't (they stay under refs/stella/returned-from). */
#define SK_FALLBACK_FILE "engine-fallback"

typedef enum {
    SK_RECOVER_NOTHING,             /* nothing more to try here: pull forward, then the window */
    SK_RECOVER_RETURN_WITH_OWN,     /* return_to_known_good(automatic) */
    SK_RECOVER_RETURN_WITHOUT_OWN,  /* return_to_known_good(not automatic) */
    SK_RECOVER_RESTART              /* it went back: note the tree as left, start again */
} SkRecoverStep;

/* fallback_list: the engine-fallback file's text, or NULL. */
SkRecoverStep sk_recover_first(int has_known_good, const char *head_tree, const char *known_tree,
                               const char *fallback_list);
/* After trying `tried`: rc 0 went back, 1 declined (own changes don't apply again), -1 failed. */
SkRecoverStep sk_recover_next(SkRecoverStep tried, int rc);
/* The engine-fallback line for a tree left after it ran on `engine` (NULL: Electron), malloc'd. */
char *sk_fallback_line(const char *head_tree, const char *engine);

/* ---- Early crashes (TLA U4) ----
 * Consecutive crashes before the run was stable, of one version (HEAD tree) on one engine, however
 * long each start took. A stable run, another version or engine, or a recovery step starts again. */
#define SK_EARLY_CRASHES_TO_RECOVER 2

typedef struct {
    char *key;
    int count;
} SkEarlyCrashes;

/* A crash since_ready seconds after ready: the early crashes in a row now (0 after a stable run).
 * Recovery is due at SK_EARLY_CRASHES_TO_RECOVER. engine: the stella-engine version, NULL for Electron. */
int sk_early_crash(SkEarlyCrashes *c, const char *head_tree, const char *engine, double since_ready,
                   double stable_seconds);
void sk_early_crashes_reset(SkEarlyCrashes *c);

/* ---- A return made by launchers before refs/stella/known-good was gone back to ----
 * Their Undo added a commit with the last working version's tree. */
#define SK_RETURN_SUBJECT "Return to the last working version"

/* `git log --first-parent --format=%H %P%x09%ce%x09%s`: the newest such return commit (a single parent,
 * committed by Stella) and its parent, malloc'd; 0 when there is none. */
int sk_find_return(const char *log, char **ret, char **parent);

#ifdef __cplusplus
}
#endif

#endif