#ifndef STELLA_SETUP_REPORT_H
#define STELLA_SETUP_REPORT_H

/* What the launchers count about a new install's setup (the anonymous counts'
 * `setup_outcome`, packages/contracts/telemetry/anonymous-counts.ts): which
 * stage, how it ended, its step, and for a failure a class of its error. Only
 * these fixed names leave the computer, never an error's text. The macOS
 * launcher has the same rules in SetupReport.swift. */

#include <ctype.h>
#include <stdio.h>
#include <string.h>
#ifndef _WIN32
#include <signal.h>
#endif

static int setup_report_has(const char *lower, const char *needle) { return strstr(lower, needle) != NULL; }

/* A class for a failure's message: SETUP_FAILURE_CAUSES. */
static const char *setup_failure_cause(const char *message) {
    char lower[1024];
    size_t i, n = message ? strlen(message) : 0;
    if (n >= sizeof lower) n = sizeof lower - 1;
    for (i = 0; i < n; i++) lower[i] = (char)tolower((unsigned char)message[i]);
    lower[n] = 0;
    if (setup_report_has(lower, "checksum")) return "checksum";
    if (setup_report_has(lower, "no space") || setup_report_has(lower, "not enough space") ||
        setup_report_has(lower, "disk full") || setup_report_has(lower, "disk is full") ||
        setup_report_has(lower, "enospc") || setup_report_has(lower, "error 112)") ||
        setup_report_has(lower, "quota"))
        return "disk";
    if (setup_report_has(lower, "permission denied") || setup_report_has(lower, "access is denied") ||
        setup_report_has(lower, "access denied") || setup_report_has(lower, "operation not permitted") ||
        setup_report_has(lower, "eacces") || setup_report_has(lower, "eperm") ||
        setup_report_has(lower, "error 5)") || setup_report_has(lower, "error 32)") ||
        setup_report_has(lower, "being used by another process") || setup_report_has(lower, "read-only file system"))
        return "access";
    if (setup_report_has(lower, "timed out") || setup_report_has(lower, "timeout") ||
        setup_report_has(lower, "within ") || setup_report_has(lower, "took too long"))
        return "timeout";
    if (setup_report_has(lower, "http") || setup_report_has(lower, "could not resolve") ||
        setup_report_has(lower, "couldn't resolve") || setup_report_has(lower, "could not connect") ||
        setup_report_has(lower, "couldn't connect") || setup_report_has(lower, "connection") ||
        setup_report_has(lower, "network") || setup_report_has(lower, "reach") || setup_report_has(lower, "ssl") ||
        setup_report_has(lower, "tls") || setup_report_has(lower, "certificate") || setup_report_has(lower, "download") ||
        setup_report_has(lower, "offline") || setup_report_has(lower, "internet") || setup_report_has(lower, "curl") ||
        setup_report_has(lower, "winhttp") || setup_report_has(lower, "error 120") || setup_report_has(lower, "error 121"))
        return "network";
    if (setup_report_has(lower, "crash") || setup_report_has(lower, "stopped before") ||
        setup_report_has(lower, "signal") || setup_report_has(lower, "quit before"))
        return "crash";
    if (setup_report_has(lower, "git") || setup_report_has(lower, "bun") || setup_report_has(lower, "tar") ||
        setup_report_has(lower, "exit") || setup_report_has(lower, "failed"))
        return "tool";
    return "other";
}

/* What marks an install's `started` in a queued line: it is sent in a batch of
 * its own, since an older telemetry worker refuses it and a refused batch is
 * not sent again. */
#define SETUP_STARTED_MARK "\"outcome\":\"started\""

/* A step name from SETUP_OUTCOME_STEPS, or "other". */
static const char *setup_step_name(const char *step) {
    static const char *const known[] = {"bootstrap", "bundle", "bun",      "engine", "git",
                                        "source",    "sign",   "packages", "start",  NULL};
    size_t i;
    for (i = 0; step && known[i]; i++)
        if (!strcmp(step, known[i])) return known[i];
    return "other";
}


/* Startup dimension values in packages/contracts/telemetry/anonymous-counts.ts.
 * Only the main supervisor thread mutates this; hydration never reads it. */
typedef struct {
    char app_release[13];
    char engine_version[13];
    const char *termination;
    const char *phase;
    int ready; /* Stella said ready (not sent with setup counts; an update's note says "ready" for it) */
    char head[65]; /* the commit this start ran (HEAD at spawn; empty for a bundle); only matched locally */
} SetupStartup;

static void setup_startup_revision(char out[13], const char *revision, int app) {
    size_t n = revision ? strlen(revision) : 0;
    if ((!app && n == 12) || (app && (n == 40 || n == 64))) {
        if (strspn(revision, "0123456789abcdef") == n) {
            memcpy(out, revision, 12);
            out[12] = 0;
            return;
        }
    }
    strcpy(out, "other");
}

static void setup_startup_begin(SetupStartup *startup, const char *app_release, const char *engine_version) {
    setup_startup_revision(startup->app_release, app_release, 1);
    if (engine_version) setup_startup_revision(startup->engine_version, engine_version, 0);
    else strcpy(startup->engine_version, "electron");
    startup->termination = "other";
    startup->phase = "launching";
    startup->ready = 0;
    startup->head[0] = 0;
}

static void setup_startup_head(SetupStartup *startup, const char *head) {
    size_t n = head ? strlen(head) : 0;
    if (n >= sizeof startup->head) n = 0;
    memcpy(startup->head, head ? head : "", n);
    startup->head[n] = 0;
}

/* The launcher's note of how the start it went back from ended, written beside refs/stella/returned-from as
 * <checkout's git dir>/stella-returned-from.json; the app adds it to its update_outcome would_not_start count
 * (packages/desktop-rune/main/observability/update-outcomes.ts, UpdateStart in the telemetry contract). Only the
 * values above and the commit left. Only a start of that very commit says how it ended: any other (the checkout
 * moved on after it, a recovery window chosen later) reads as not-started. */
#define RETURNED_FROM_NOTE "stella-returned-from.json"
static int setup_startup_note(char *out, size_t size, const SetupStartup *startup, const char *commit) {
    int started = startup && startup->phase && startup->head[0] && !strcmp(startup->head, commit);
    int n = snprintf(out, size, "{\"commit\":\"%s\",\"termination\":\"%s\",\"phase\":\"%s\",\"engine\":\"%s\"}\n",
                     commit, started ? startup->termination : "none",
                     !started ? "not-started" : startup->ready ? "ready" : startup->phase,
                     started ? startup->engine_version : "none");
    return n > 0 && (size_t)n < size;
}

static void setup_startup_progress(SetupStartup *startup, const char *phase) {
    if (!startup->phase || !phase) return;
    if (!strcmp(phase, "window-painted")) startup->phase = "window-painted";
    else if (!strcmp(phase, "host-connected") && !strcmp(startup->phase, "spawned")) startup->phase = "host-connected";
}

static const char *setup_startup_exit_code(unsigned long code) {
    switch (code) {
    case 0: return "exit-0";
    case 1: return "exit-1";
    case 126: return "exit-126";
    case 127: return "exit-127";
#ifdef _WIN32
    case 0xC0000005UL: return "windows-access-violation";
    case 0xC000001DUL: return "windows-illegal-instruction";
    case 0xC0000135UL: return "windows-dll-not-found";
    case 0xC0000142UL: return "windows-dll-init";
    case 0xC00000FDUL: return "windows-stack-overflow";
    case 0xC0000409UL: return "windows-fast-fail";
    case 0xC000013AUL: return "windows-control-c";
    default: return (code & 0xC0000000UL) == 0xC0000000UL ? "windows-other-exception" : "exit-other";
#else
    default: return "exit-other";
#endif
    }
}

#ifndef _WIN32
static const char *setup_startup_signal(int signal_number) {
    switch (signal_number) {
    case SIGABRT: return "signal-abort";
    case SIGSEGV: return "signal-segv";
    case SIGBUS: return "signal-bus";
    case SIGILL: return "signal-ill";
    case SIGKILL: return "signal-kill";
    case SIGTERM: return "signal-term";
    case SIGTRAP: return "signal-trap";
    default: return "signal-other";
    }
}
#endif

#define SETUP_STARTUP_MARK ",\"startup\":{"
#define SETUP_STARTUP_FORMAT SETUP_STARTUP_MARK "\"appRelease\":\"%s\",\"engineVersion\":\"%s\"," \
                             "\"termination\":\"%s\",\"phase\":\"%s\"}"

/* ---- The install id and setup attempts ----
 *
 * The anonymous counts' install id is a random v4 UUID, nothing derived from the
 * computer or the person, in <data>/telemetry/install-id ("<id>\n"). The app
 * (packages/desktop-rune/main/observability/install-identity.ts) and the three
 * launchers keep the same rules:
 * - Written once, never rewritten: published only by an exclusive create (a
 *   finished temporary file hard-linked, or moved without replacing, into place),
 *   so the first writer wins and every reader sees a whole id.
 * - Made only when the file is not there. Any other read failure (an antivirus
 *   or indexer holding it, a permission hiccup) is "can't tell right now": the
 *   queued counts wait, and no id is made. So a retry, a relaunch, an update or a
 *   reinstall in the same data folder keeps the id.
 * - With no install-id yet, the id an older install counted under
 *   (anonymous-counts.json's installId) is carried over; while that file can't be
 *   read either, nothing is decided.
 * - A file with no id in it, left that way for SETUP_ID_SETTLE_MS, is damaged:
 *   it is moved aside and replaced (by the older id when there is one).
 * - anonymous-counts.json mirrors the id for apps and launchers from before
 *   install-id; a launcher creates it only when it is not there.
 * Each install:started also claims the next attempt number, after the id is
 * resolved: the lowest n in 1..SETUP_ATTEMPTS_MAX whose
 * <data>/telemetry/setup-attempts/<id>/<n> this process creates exclusively,
 * SETUP_ATTEMPTS_MAX once all are taken. Numbered per id, so an id replaced after
 * damage starts again at 1. None (the started count goes without it) when there
 * is no id right now or the folder can't be written. Only while the counts are on. */

#define SETUP_ID_SETTLE_MS 30000LL
#define SETUP_ATTEMPTS_MAX 99
#define SETUP_ATTEMPT_MARK ",\"attempt\":"

/* A lowercase v4 UUID, as the telemetry worker takes (isAnonymousCountsInstallId). */
static int setup_is_install_id(const char *id) {
    static const char *const shape = "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx";
    size_t i;
    if (!id || strlen(id) != 36) return 0;
    for (i = 0; i < 36; i++) {
        char c = id[i], want = shape[i];
        int hex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
        if (want == '-' ? c != '-' : want == '4' ? c != '4' : want == 'y' ? !(c == '8' || c == '9' || c == 'a' || c == 'b') : !hex)
            return 0;
    }
    return 1;
}

/* The id in an install-id file's text (trailing whitespace allowed), into out[37]; 0 if none. */
static int setup_install_id_text(const char *text, size_t len, char out[37]) {
    while (len && (text[len - 1] == '\n' || text[len - 1] == '\r' || text[len - 1] == ' ' || text[len - 1] == '\t')) len--;
    if (len != 36) return 0;
    memcpy(out, text, 36);
    out[36] = 0;
    return setup_is_install_id(out);
}

#endif
