#define _GNU_SOURCE
#include <ctype.h>
#include <dirent.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <spawn.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/eventfd.h>
#include <sys/file.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/time.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <sys/xattr.h>
#include <time.h>
#include <unistd.h>

#include <fontconfig/fontconfig.h>
#include <glib-unix.h>
#include <gtk/gtk.h>
#include <pango/pangocairo.h>
#include <pango/pangofc-fontmap.h>
#include <libsecret/secret.h>
#include <openssl/bio.h>
#include <openssl/evp.h>
#include <openssl/pem.h>
#include <openssl/x509.h>

#include "../common/launcher_ui.h"
#include "../common/setup_report.h"
#include "../common/mini_json.h"
#include "../common/setup_queue.h"
#include "../common/source_keeper.h"

extern char **environ;

#ifndef LAUNCHER_VERSION
#define LAUNCHER_VERSION 0
#endif
/* 1 only in a build made to publish (build-launchers.yml with publish): Stella counts
 * installs on any other build as tests (anonymous-counts.ts). */
#ifndef LAUNCHER_PUBLISHED
#define LAUNCHER_PUBLISHED 0
#endif
#define BUN_VERSION "1.4.4"
#ifndef DEFAULT_BACKEND_URL
#define DEFAULT_BACKEND_URL "https://stella-v2-cloud-builder-prod.fromyou.workers.dev"
#endif
#ifndef RELEASES_URL
#define RELEASES_URL "https://dl.stella.sh"
#endif
#ifndef UPDATE_PUBLIC_KEY
#define UPDATE_PUBLIC_KEY ""
#endif
/* The published source has two branches (packages/contracts/app-source-channel.ts): main stops at the
 * last release with Electron in it, every release since goes to rune. This launcher follows rune, and
 * main in a namespace that has no rune branch yet. Locally both land on the same names, so Stella and
 * recovery see one published version whichever branch it came from. */
#define LEGACY_UPSTREAM_BRANCH "main"
#define RUNE_UPSTREAM_BRANCH "rune"
#define UPSTREAM_BRANCH_ENV "STELLA_LAUNCHER_UPSTREAM_BRANCH"
#define LOCAL_BRANCH "main"
#define UPSTREAM_REMOTE_NAME "stella-upstream"
#define KNOWN_GOOD_REF "refs/stella/known-good"
/* What going back to the last working version left (the version that broke). */
#define RETURNED_FROM_REF "refs/stella/returned-from"
/* The newest "Return to the last working version" commit already brought back. */
#define HEALED_RETURN_REF "refs/stella/healed-return"
#define PUBLISHED_REF "refs/remotes/" UPSTREAM_REMOTE_NAME "/" LOCAL_BRANCH
#define NOTES_REF "stella-signed"
#define RELAUNCH_EXIT_CODE 75
#define OUTPUT_LINES 40

typedef struct {
    const char *key;
    const char *url;
    const char *sha256;
    const char *member;
} Asset;

static const Asset BUN_ASSETS[] = {
    {"linux-x64", "https://github.com/oven-sh/bun/releases/download/bun-v1.4.4/bun-linux-x64.zip",
     "bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c", "bun-linux-x64/bun"},
    {"linux-x64-baseline", "https://github.com/oven-sh/bun/releases/download/bun-v1.4.4/bun-linux-x64-baseline.zip",
     "e0446eb55995772eb9894bebae9a6be368d985a8b9271ee124486f9946eedd76", "bun-linux-x64-baseline/bun"},
    {"linux-arm64", "https://github.com/oven-sh/bun/releases/download/bun-v1.4.4/bun-linux-aarch64.zip",
     "baa6bb36f51d6e58561e02bbea825038a9df454f673d6d776e8bbf86f8c7850e", "bun-linux-aarch64/bun"},
};

static const char *platform_key(void) {
#if defined(__aarch64__)
    return "linux-arm64";
#else
    /* Bun's default x64 build needs AVX2. */
    __builtin_cpu_init();
    return __builtin_cpu_supports("avx2") ? "linux-x64" : "linux-x64-baseline";
#endif
}

static char *xstrdup(const char *s) {
    char *d = strdup(s ? s : "");
    if (!d) abort();
    return d;
}

static char *xasprintf(const char *fmt, ...) {
    va_list ap;
    char *out = NULL;
    va_start(ap, fmt);
    if (vasprintf(&out, fmt, ap) < 0) abort();
    va_end(ap);
    return out;
}

static char *trim(char *s) {
    char *end;
    if (!s) return s;
    while (*s == ' ' || *s == '\n' || *s == '\r' || *s == '\t') s++;
    end = s + strlen(s);
    while (end > s && (end[-1] == ' ' || end[-1] == '\n' || end[-1] == '\r' || end[-1] == '\t')) *--end = 0;
    return s;
}

static char *trimmed(const char *s) {
    char *copy = xstrdup(s);
    char *t = trim(copy);
    char *out = xstrdup(t);
    free(copy);
    return out;
}

static int file_exists(const char *path) {
    struct stat st;
    return stat(path, &st) == 0;
}

static int is_executable(const char *path) {
    struct stat st;
    return stat(path, &st) == 0 && S_ISREG(st.st_mode) && access(path, X_OK) == 0;
}

static int mkdirs(const char *path, mode_t mode) {
    char *copy = xstrdup(path);
    char *p;
    for (p = copy + 1; *p; p++) {
        if (*p == '/') {
            *p = 0;
            if (mkdir(copy, mode) != 0 && errno != EEXIST) { free(copy); return -1; }
            *p = '/';
        }
    }
    if (mkdir(copy, mode) != 0 && errno != EEXIST) { free(copy); return -1; }
    free(copy);
    return 0;
}

static char *read_file(const char *path, size_t *len_out) {
    FILE *f = fopen(path, "rb");
    char *buf = NULL;
    size_t len = 0, cap = 0, n;
    if (!f) return NULL;
    for (;;) {
        if (cap - len < 65536) {
            cap = cap ? cap * 2 : 65536;
            buf = realloc(buf, cap + 1);
            if (!buf) abort();
        }
        n = fread(buf + len, 1, cap - len, f);
        len += n;
        if (n == 0) break;
    }
    fclose(f);
    buf[len] = 0;
    if (len_out) *len_out = len;
    return buf;
}

static int write_file_atomic(const char *path, const char *data, size_t len, mode_t mode) {
    char *tmp = xasprintf("%s.tmp-%d", path, (int)getpid());
    int fd = open(tmp, O_CREAT | O_TRUNC | O_WRONLY | O_CLOEXEC, mode);
    size_t off = 0;
    if (fd < 0) { free(tmp); return -1; }
    while (off < len) {
        ssize_t w = write(fd, data + off, len - off);
        if (w <= 0) { close(fd); unlink(tmp); free(tmp); return -1; }
        off += (size_t)w;
    }
    fchmod(fd, mode);
    close(fd);
    if (rename(tmp, path) != 0) { unlink(tmp); free(tmp); return -1; }
    free(tmp);
    return 0;
}

static int copy_file(const char *from, const char *to, mode_t mode) {
    size_t len;
    char *data = read_file(from, &len);
    int rc;
    if (!data) return -1;
    rc = write_file_atomic(to, data, len, mode);
    free(data);
    return rc;
}

static int remove_tree(const char *path) {
    char *argv[] = {"rm", "-rf", (char *)path, NULL};
    pid_t pid;
    int status = 0;
    if (!file_exists(path)) return 0;
    if (posix_spawnp(&pid, "rm", NULL, NULL, argv, environ) != 0) return -1;
    while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
    return WIFEXITED(status) && WEXITSTATUS(status) == 0 ? 0 : -1;
}

static double now_seconds(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec + (double)ts.tv_nsec / 1e9;
}

static char *iso_now(void) {
    struct timeval tv;
    struct tm tm;
    char buf[64];
    gettimeofday(&tv, NULL);
    gmtime_r(&tv.tv_sec, &tm);
    strftime(buf, sizeof(buf), "%Y-%m-%dT%H:%M:%S", &tm);
    return xasprintf("%s.%03dZ", buf, (int)(tv.tv_usec / 1000));
}

typedef struct {
    char **items;
    size_t count, cap;
} StrList;

static void sl_push(StrList *l, const char *s) {
    if (l->count + 2 > l->cap) {
        l->cap = l->cap ? l->cap * 2 : 16;
        l->items = realloc(l->items, l->cap * sizeof(char *));
        if (!l->items) abort();
    }
    l->items[l->count++] = xstrdup(s);
    l->items[l->count] = NULL;
}

static void sl_free(StrList *l) {
    size_t i;
    for (i = 0; i < l->count; i++) free(l->items[i]);
    free(l->items);
    memset(l, 0, sizeof(*l));
}

static const char *env_get(const StrList *env, const char *key) {
    size_t klen = strlen(key), i;
    for (i = 0; i < env->count; i++)
        if (strncmp(env->items[i], key, klen) == 0 && env->items[i][klen] == '=') return env->items[i] + klen + 1;
    return NULL;
}

static void env_unset(StrList *env, const char *key) {
    size_t klen = strlen(key), i;
    for (i = 0; i < env->count;) {
        if (strncmp(env->items[i], key, klen) == 0 && env->items[i][klen] == '=') {
            free(env->items[i]);
            memmove(&env->items[i], &env->items[i + 1], (env->count - i) * sizeof(char *));
            env->count--;
        } else {
            i++;
        }
    }
}

static void env_set(StrList *env, const char *key, const char *value) {
    char *entry = xasprintf("%s=%s", key, value);
    env_unset(env, key);
    sl_push(env, entry);
    free(entry);
}

static pthread_mutex_t log_lock = PTHREAD_MUTEX_INITIALIZER;
static FILE *log_file;

static void logf_(const char *fmt, ...) {
    va_list ap;
    char *msg, *stamp;
    va_start(ap, fmt);
    if (vasprintf(&msg, fmt, ap) < 0) abort();
    va_end(ap);
    stamp = iso_now();
    pthread_mutex_lock(&log_lock);
    if (log_file) { fprintf(log_file, "%s %s\n", stamp, msg); fflush(log_file); }
    fprintf(stderr, "%s %s\n", stamp, msg);
    pthread_mutex_unlock(&log_lock);
    free(stamp);
    free(msg);
}
#define LOG(...) logf_(__VA_ARGS__)

/* The launcher's logs (launcher.log, electron.log, install.log) stay bounded: past
 * LOG_MAX_BYTES a log keeps only its newest LOG_KEEP_BYTES, from the first whole line,
 * under a "trimmed" marker. Trimmed in place, so a writer that holds it open with
 * O_APPEND (another launcher, a running engine's capture) carries on at its new end. */
#define LOG_MAX_BYTES (5L << 20)
#define LOG_KEEP_BYTES (1L << 20)
/* electron.log is checked again after this much more output in one session. */
#define LOG_CHECK_EVERY (256L << 10)

static void log_trim(const char *path) {
    struct stat st;
    char *tail, *from, *stamp, *marker;
    ssize_t got;
    int fd = open(path, O_RDWR | O_APPEND | O_CLOEXEC);
    if (fd < 0) return;
    if (fstat(fd, &st) != 0 || st.st_size <= LOG_MAX_BYTES) { close(fd); return; }
    tail = malloc(LOG_KEEP_BYTES);
    got = tail ? pread(fd, tail, LOG_KEEP_BYTES, st.st_size - LOG_KEEP_BYTES) : -1;
    if (got <= 0) { free(tail); close(fd); return; }
    from = memchr(tail, '\n', (size_t)got);
    from = from ? from + 1 : tail;
    stamp = iso_now();
    marker = xasprintf("===== %s: trimmed to its newest lines (was %lld bytes) =====\n", stamp, (long long)st.st_size);
    if (ftruncate(fd, 0) == 0) {
        if (write(fd, marker, strlen(marker)) < 0 || write(fd, from, (size_t)(tail + got - from)) < 0) {}
    }
    free(marker);
    free(stamp);
    free(tail);
    close(fd);
}

static __thread char *g_error;
/* What the last error is worth trying again for (net_wait): NET_RETRY_NETWORK, a network failure
 * a connection coming back fixes ("Waiting for your connection…"); NET_RETRY_CONTENT, a file
 * Stella announced that came back damaged (a checksum that doesn't match, a manifest that
 * doesn't parse), or NET_RETRY_MISSING, one that isn't there (404/410), each tried again a few
 * times; NET_RETRY_NONE for anything else. With the address that failed, for the reachability
 * probe. Any other error clears it. */
enum { NET_RETRY_NONE, NET_RETRY_NETWORK, NET_RETRY_CONTENT, NET_RETRY_MISSING };
static __thread int g_error_transient;
static __thread char *g_error_url;
static void set_error(const char *fmt, ...) {
    va_list ap;
    char *msg;
    va_start(ap, fmt);
    if (vasprintf(&msg, fmt, ap) < 0) abort();
    va_end(ap);
    free(g_error);
    g_error = msg;
    g_error_transient = 0;
}
static const char *last_error(void) { return g_error ? g_error : "unknown error"; }
static int last_error_transient(void) { return g_error_transient; }
static void clear_error_transient(void) { g_error_transient = NET_RETRY_NONE; }
static void mark_error_retry(int kind, const char *url) {
    g_error_transient = kind;
    free(g_error_url);
    g_error_url = url ? strdup(url) : NULL;
}
/* Marks the error just set as one to wait out. */
static void mark_error_transient(const char *url) { mark_error_retry(NET_RETRY_NETWORK, url); }
/* Marks the error just set as an announced file that came back missing or damaged. */
static void mark_error_bad_content(const char *url) { mark_error_retry(NET_RETRY_CONTENT, url); }
static void mark_error_missing(const char *url) { mark_error_retry(NET_RETRY_MISSING, url); }

/* ---- Network failures worth waiting out ----
 *
 * A positive list only: a connection that can't be made, drops, stalls or is refused for now
 * (DNS, connect, reset, timeout, HTTP 408/429/5xx). Everything else (sign-in or other 4xx, TLS
 * trust, a full disk, a checksum that doesn't match) stays a failure for recovery. */
static int http_status_transient(long status) { return status == 408 || status == 429 || (status >= 500 && status <= 599); }

static int curl_exit_transient(int code, long status) {
    switch (code) {
    case 5:  /* couldn't resolve proxy */
    case 6:  /* couldn't resolve host */
    case 7:  /* couldn't connect */
    case 16: /* HTTP/2 framing */
    case 18: /* partial file */
    case 28: /* timed out, or too slow (--speed-limit) */
    case 35: /* TLS handshake cut off (trust failures are 60) */
    case 52: /* empty reply */
    case 55: /* send failure */
    case 56: /* receive failure */
    case 92: /* HTTP/2 stream */
        return 1;
    case 22: return http_status_transient(status);
    default: return 0;
    }
}

/* git's and the package installs' output for the same kinds of failure. */
static int output_transient(const char *text) {
    static const char *const permanent[] = {
        "Authentication failed", "could not read Username", "returned error: 401", "returned error: 403",
        "returned error: 404", "HTTP 401", "HTTP 403", "HTTP 404", "certificate", "No space left", "ENOSPC",
        "Permission denied", "EACCES", NULL};
    static const char *const transient[] = {
        "Could not resolve host", "Couldn't resolve host", "Temporary failure in name resolution",
        "Failed to connect", "Could not connect", "Connection refused", "Connection reset", "Connection timed out",
        "Operation timed out", "Timeout was reached", "Operation too slow", "Network is unreachable",
        "No route to host", "early EOF", "unexpected disconnect", "The remote end hung up unexpectedly",
        "transfer closed", "Empty reply from server", "Recv failure", "Send failure", "SSL_ERROR_SYSCALL",
        "GnuTLS recv error", "RPC failed", "returned error: 408", "returned error: 429", "returned error: 5",
        "ConnectionRefused", "ConnectionClosed", "ConnectionReset", "FailedToOpenSocket", "NetworkUnreachable",
        "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH",
        "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "fetch failed", NULL};
    size_t i;
    if (!text) return 0;
    for (i = 0; permanent[i]; i++)
        if (strstr(text, permanent[i])) return 0;
    for (i = 0; transient[i]; i++)
        if (strstr(text, transient[i])) return 1;
    return 0;
}

typedef struct {
    char *root;
    int isolated;
    char *install_root, *app, *app_staging, *server_file;
    char *runtimes, *logs, *launcher_log, *electron_log, *install_log;
    char *signing_pub, *state_file, *lock_file, *isolated_user_data, *isolated_home, *bin_dir;
    char *hydration_file, *trial_file;
} Paths;

static Paths P;

/* Set in a launcher started on trial: the pipe its installed launcher waits on. */
static int g_trial_fd = -1;
/* In a launcher on trial that reported ready: it becomes the installed launcher once the
 * launcher that started it has exited (trial_await_parent). */
static volatile int g_trial_confirming;
/* Set in the installed launcher while a candidate is on trial: nothing is staged meanwhile. */
static volatile int g_trial_running;
/* The single-instance lock, handed to a candidate on trial. */
static int g_lock_fd = -1;
static void trial_confirm(void);

static void paths_resolve(void) {
    const char *raw = getenv("STELLA_LAUNCHER_ROOT");
    char *t = raw ? trimmed(raw) : xstrdup("");
    if (*t) {
        char resolved[PATH_MAX];
        if (t[0] == '~' && getenv("HOME")) {
            char *e = xasprintf("%s%s", getenv("HOME"), t + 1);
            free(t);
            t = e;
        }
        mkdirs(t, 0700);
        P.root = xstrdup(realpath(t, resolved) ? resolved : t);
        P.isolated = 1;
    } else {
        const char *xdg = getenv("XDG_DATA_HOME");
        if (xdg && *xdg) P.root = xasprintf("%s/stella", xdg);
        else P.root = xasprintf("%s/.local/share/stella", getenv("HOME") ? getenv("HOME") : "/tmp");
    }
    free(t);
    P.install_root = xstrdup(P.root);
    P.app = xasprintf("%s/app", P.root);
    P.app_staging = xasprintf("%s/app.partial", P.root);
    P.server_file = xasprintf("%s/server.json", P.root);
    P.runtimes = xasprintf("%s/runtimes", P.root);
    P.logs = xasprintf("%s/logs", P.root);
    P.launcher_log = xasprintf("%s/launcher.log", P.logs);
    P.electron_log = xasprintf("%s/electron.log", P.logs);
    P.install_log = xasprintf("%s/install.log", P.logs);
    P.signing_pub = xasprintf("%s/signing.pub", P.root);
    P.state_file = xasprintf("%s/launcher-state.json", P.root);
    P.lock_file = xasprintf("%s/launcher.lock", P.root);
    P.isolated_user_data = xasprintf("%s/user-data", P.root);
    P.isolated_home = xasprintf("%s/stella-home", P.root);
    P.bin_dir = xasprintf("%s/bin", P.root);
    P.hydration_file = xasprintf("%s/hydration.json", P.root);
    P.trial_file = xasprintf("%s/launcher-trial.json", P.root);
}

typedef struct {
    char *origin, *server_id, *name;
} Server;

static Server *g_server;

static void server_free(Server *s) {
    if (!s) return;
    free(s->origin);
    free(s->server_id);
    free(s->name);
    free(s);
}

static char *normalize_origin(const char *raw) {
    char *t = trimmed(raw), *p, *rest, *out;
    const char *scheme;
    size_t len;
    int https;
    for (p = t; *p; p++) *p = (char)tolower((unsigned char)*p);
    if (!strncmp(t, "https://", 8)) { https = 1; rest = t + 8; scheme = "https"; }
    else if (!strncmp(t, "http://", 7)) { https = 0; rest = t + 7; scheme = "http"; }
    else { free(t); return NULL; }
    len = strlen(rest);
    if (len && rest[len - 1] == '/') rest[--len] = 0;
    if (!len) { free(t); return NULL; }
    for (p = rest; *p; p++) {
        if (!isalnum((unsigned char)*p) && *p != '.' && *p != '-' && *p != ':') { free(t); return NULL; }
    }
    if (!https && strcmp(rest, "localhost") && strncmp(rest, "localhost:", 10) &&
        strcmp(rest, "127.0.0.1") && strncmp(rest, "127.0.0.1:", 10)) {
        free(t);
        return NULL;
    }
    out = xasprintf("%s://%s", scheme, rest);
    free(t);
    return out;
}

static int valid_server_id(const char *id) {
    size_t n = 0;
    if (!id) return 0;
    for (; id[n]; n++) {
        if (!isalnum((unsigned char)id[n]) && id[n] != '-' && id[n] != '_') return 0;
    }
    return n > 0 && n <= 64;
}

static Server *server_load(void) {
    char *data = read_file(P.server_file, NULL), *origin, *fallback;
    mj_value *json = data ? mj_parse(data, strlen(data)) : NULL;
    const char *id, *name;
    Server *s = NULL;
    free(data);
    if (!json) return NULL;
    origin = mj_get_string(json, "origin") ? normalize_origin(mj_get_string(json, "origin")) : NULL;
    id = mj_get_string(json, "serverId");
    name = mj_get_string(json, "name");
    fallback = normalize_origin(DEFAULT_BACKEND_URL);
    if (origin && valid_server_id(id) && !(fallback && !strcmp(origin, fallback))) {
        s = calloc(1, sizeof(*s));
        s->origin = origin;
        origin = NULL;
        s->server_id = xstrdup(id);
        s->name = name && *name ? trimmed(name) : xstrdup("Stella");
    } else if (!origin || !valid_server_id(id)) {
        LOG("server: ignoring %s: not a valid server file", P.server_file);
    }
    free(origin);
    free(fallback);
    mj_free(json);
    return s;
}

static void paths_apply_server(void) {
    free(P.install_root);
    free(P.app);
    free(P.app_staging);
    free(P.state_file);
    P.install_root = g_server ? xasprintf("%s/servers/%s", P.root, g_server->server_id) : xstrdup(P.root);
    P.app = xasprintf("%s/app", P.install_root);
    P.app_staging = xasprintf("%s/app.partial", P.install_root);
    P.state_file = xasprintf("%s/launcher-state.json", P.install_root);
}

typedef struct {
    char *bun_lock_hash;
    char *prepared_head;
    char *installed_at;
    char *key_store;
    /* Set while the app folder is a first install's app bundle (no git, no
     * packages): the commit it was built from, which hydration checks out. */
    char *bundle_commit;
    /* The manifest's `history` for that commit (a git pack on the CDN), if it has one. */
    char *bundle_history_url;
    char *bundle_history_sha256;
} State;

static State S;
/* The hydration thread saves the state while the supervisor may too. */
static pthread_mutex_t state_lock = PTHREAD_MUTEX_INITIALIZER;

/* Which stella.sh page this launcher was downloaded from, for Stella's first
 * run: Chrome and Firefox record the download's address on the file
 * (`user.xdg.origin.url`, `user.xdg.referrer.url`), and this passes the
 * stella.sh ones on in <root>/download-source, one per line, which
 * install-source.ts reads ahead of looking through Downloads (where the file
 * may be gone by then). Nothing else is passed on, and nothing happens when
 * the attributes aren't there. */
static int is_stella_address(const char *url, size_t len) {
    static const char suffix[] = ".stella.sh";
    const size_t suffix_len = sizeof(suffix) - 1;
    size_t start, end, host_len, i;
    char host[256];
    if (len == 0 || len > 2048) return 0;
    for (i = 0; i < len; i++)
        if ((unsigned char)url[i] <= 0x20 || url[i] == 0x7f) return 0;
    if (len > 8 && !strncasecmp(url, "https://", 8)) start = 8;
    else if (len > 7 && !strncasecmp(url, "http://", 7)) start = 7;
    else return 0;
    for (end = start; end < len && url[end] != '/' && url[end] != '?' && url[end] != '#'; end++)
        if (url[end] == '@') return 0;
    for (host_len = 0; start + host_len < end && url[start + host_len] != ':'; host_len++) {}
    if (host_len == 0 || host_len >= sizeof host) return 0;
    for (i = 0; i < host_len; i++) host[i] = (char)tolower((unsigned char)url[start + i]);
    host[host_len] = 0;
    if (!strcmp(host, "stella.sh")) return 1;
    return host_len > suffix_len && !strcmp(host + host_len - suffix_len, suffix);
}

static void hand_over_download_source(void) {
    static const char *const names[] = {"user.xdg.origin.url", "user.xdg.referrer.url"};
    char urls[2 * 2050], value[2049], *path, *existing;
    size_t used = 0, i;
    for (i = 0; i < sizeof names / sizeof names[0]; i++) {
        ssize_t n = getxattr("/proc/self/exe", names[i], value, sizeof value - 1);
        if (n <= 0) continue;
        while (n > 0 && (value[n - 1] == '\n' || value[n - 1] == '\r' || value[n - 1] == ' ' || value[n - 1] == 0)) n--;
        if (!is_stella_address(value, (size_t)n)) continue;
        memcpy(urls + used, value, (size_t)n);
        used += (size_t)n;
        urls[used++] = '\n';
    }
    if (used == 0) return;
    urls[used] = 0;
    path = xasprintf("%s/download-source", P.root);
    existing = read_file(path, NULL);
    if (!existing || strcmp(existing, urls) != 0) {
        mkdirs(P.root, 0755);
        if (write_file_atomic(path, urls, used, 0600) == 0)
            LOG("install: noted the stella.sh address this launcher was downloaded from");
    }
    free(existing);
    free(path);
}

static void state_load(void) {
    char *data = read_file(P.state_file, NULL);
    mj_value *json = data ? mj_parse(data, strlen(data)) : NULL;
    const char *v;
    memset(&S, 0, sizeof(S));
    if (json) {
        if ((v = mj_get_string(json, "bunLockHash"))) S.bun_lock_hash = xstrdup(v);
        if ((v = mj_get_string(json, "preparedHead"))) S.prepared_head = xstrdup(v);
        if ((v = mj_get_string(json, "installedAt"))) S.installed_at = xstrdup(v);
        if ((v = mj_get_string(json, "keyStore"))) S.key_store = xstrdup(v);
        if ((v = mj_get_string(json, "bundleCommit"))) S.bundle_commit = xstrdup(v);
        if ((v = mj_get_string(json, "bundleHistory"))) S.bundle_history_url = xstrdup(v);
        if ((v = mj_get_string(json, "bundleHistorySha256"))) S.bundle_history_sha256 = xstrdup(v);
    }
    mj_free(json);
    free(data);
}

static void state_save(void) {
    const char *names[] = {"bunLockHash", "bundleCommit", "bundleHistory", "bundleHistorySha256",
                           "installedAt", "keyStore", "preparedHead"};
    const char *values[] = {S.bun_lock_hash, S.bundle_commit, S.bundle_history_url, S.bundle_history_sha256,
                            S.installed_at, S.key_store, S.prepared_head};
    char *out;
    int first = 1;
    size_t i;
    pthread_mutex_lock(&state_lock);
    out = xstrdup("{");
    for (i = 0; i < sizeof(names) / sizeof(names[0]); i++) {
        char *q, *next;
        if (!values[i]) continue;
        q = mj_quote(values[i]);
        next = xasprintf("%s%s\n  \"%s\" : %s", out, first ? "" : ",", names[i], q);
        free(q);
        free(out);
        out = next;
        first = 0;
    }
    {
        char *next = xasprintf("%s\n}\n", out);
        free(out);
        out = next;
    }
    write_file_atomic(P.state_file, out, strlen(out), 0644);
    pthread_mutex_unlock(&state_lock);
    free(out);
}

static void state_reset_install(void) {
    char *key_store = S.key_store;
    free(S.bun_lock_hash);
    free(S.prepared_head);
    free(S.installed_at);
    free(S.bundle_commit);
    free(S.bundle_history_url);
    free(S.bundle_history_sha256);
    memset(&S, 0, sizeof(S));
    S.key_store = key_store;
    S.installed_at = iso_now();
    state_save();
}

typedef enum { CHOICE_NONE, CHOICE_RETURN, CHOICE_REINSTALL, CHOICE_RETRY, CHOICE_REPAIR, CHOICE_QUIT } Choice;

static const char *choice_name(Choice c) {
    switch (c) {
    case CHOICE_RETURN: return "return";
    case CHOICE_REINSTALL: return "reinstall";
    case CHOICE_RETRY: return "retry";
    case CHOICE_REPAIR: return "repair";
    case CHOICE_QUIT: return "quit";
    default: return "none";
    }
}

static double env_seconds(const char *name, double fallback) {
    const char *raw = getenv(name);
    double v;
    if (!raw || !*raw) return fallback;
    v = strtod(raw, NULL);
    return v > 0 ? v : fallback;
}

typedef struct {
    int self_test;
    int start;
    int show;
    int recovery;
    char *source;
    char *source_ref;
    char *backend;
    char *local_bun;
    char *engine;
    char *engine_bin;
    double hold;
    Choice recovery_choice;
    char *capture_dir;
    double ready_timeout;
    double stable_seconds;
} Options;

static Options O;

/* The stella:// links (browser sign-in, Ask Stella, pairing and connect links) waiting for Stella,
 * oldest first: this launch's own (its arguments, from the desktop entry's %u), ones later
 * launches handed over (the window's socket), or ones the launcher handing over to this one had.
 * The first goes with the next start, as Stella's argument; the rest, and any that arrive while
 * Stella runs, go one "focus" each once it is ready. Never logged: links carry one-time codes. */
#define OPEN_URL_LIMIT 16
#define OPEN_URL_MAX 8192
static GMutex g_open_url_lock;
static StrList g_open_urls;

/* A stella:// link as the system passes it: the scheme, then no control characters (each link is
 * one line on the socket and one argument to Stella). */
static int is_stella_link(const char *arg) {
    size_t n = arg ? strlen(arg) : 0, i;
    if (n < 10 || n > OPEN_URL_MAX || g_ascii_strncasecmp(arg, "stella://", 9) != 0) return 0;
    for (i = 0; i < n; i++)
        if ((unsigned char)arg[i] < 0x20 || arg[i] == 0x7f) return 0;
    return 1;
}

static void open_url_queue(const char *url) {
    if (!is_stella_link(url)) return;
    g_mutex_lock(&g_open_url_lock);
    if (g_open_urls.count >= OPEN_URL_LIMIT) {
        LOG("launcher: %zu stella:// links are waiting; dropping the oldest", g_open_urls.count);
        free(g_open_urls.items[0]);
        memmove(g_open_urls.items, g_open_urls.items + 1, g_open_urls.count * sizeof(char *));
        g_open_urls.count--;
    }
    sl_push(&g_open_urls, url);
    g_mutex_unlock(&g_open_url_lock);
}

/* The oldest waiting link (the caller frees it), or NULL. */
static char *open_url_take(void) {
    char *url = NULL;
    g_mutex_lock(&g_open_url_lock);
    if (g_open_urls.count) {
        url = g_open_urls.items[0];
        /* Moves the list's NULL terminator down with it. */
        memmove(g_open_urls.items, g_open_urls.items + 1, g_open_urls.count * sizeof(char *));
        g_open_urls.count--;
    }
    g_mutex_unlock(&g_open_url_lock);
    return url;
}

static int open_url_waiting(void) {
    int waiting;
    g_mutex_lock(&g_open_url_lock);
    waiting = g_open_urls.count > 0;
    g_mutex_unlock(&g_open_url_lock);
    return waiting;
}

/* Back at the front: a link whose delivery failed (Stella didn't start, or its channel closed). */
static void open_url_requeue(char *url) {
    g_mutex_lock(&g_open_url_lock);
    if (g_open_urls.count >= OPEN_URL_LIMIT) {
        g_mutex_unlock(&g_open_url_lock);
        free(url);
        return;
    }
    {
        char *slot;
        sl_push(&g_open_urls, "");
        slot = g_open_urls.items[g_open_urls.count - 1];
        memmove(g_open_urls.items + 1, g_open_urls.items, (g_open_urls.count - 1) * sizeof(char *));
        g_open_urls.items[0] = url;
        free(slot);
    }
    g_mutex_unlock(&g_open_url_lock);
}

/* A launcher handing over (the systemd relaunch, a trial, a newer launcher) passes the waiting
 * links in its environment, never its arguments: journald records a logging process's command line
 * (_CMDLINE), and links carry one-time codes. They stay queued here too, for a handover that fails. */
#define OPEN_URL_ENV "STELLA_LAUNCHER_OPEN_URL_"

static void open_urls_env(StrList *env) {
    size_t i;
    g_mutex_lock(&g_open_url_lock);
    for (i = 0; i < g_open_urls.count; i++) {
        char *pair = xasprintf(OPEN_URL_ENV "%zu=%s", i, g_open_urls.items[i]);
        sl_push(env, pair);
        free(pair);
    }
    g_mutex_unlock(&g_open_url_lock);
}

/* First thing, before anything is logged: the links a launcher handing over passed, then the ones
 * this launch was opened with, which leave its arguments (/proc/<pid>/cmdline) for the queue.
 * Returns how many links the arguments had. */
static int take_links(int argc, char **argv) {
    int i, from_args = 0;
    for (i = 0; i < OPEN_URL_LIMIT; i++) {
        char name[sizeof(OPEN_URL_ENV) + 8];
        const char *v;
        snprintf(name, sizeof(name), OPEN_URL_ENV "%d", i);
        if ((v = getenv(name))) {
            open_url_queue(v);
            unsetenv(name);
        }
    }
    for (i = 1; i < argc; i++) {
        if (!is_stella_link(argv[i])) continue;
        open_url_queue(argv[i]);
        memset(argv[i], 0, strlen(argv[i]));
        from_args++;
    }
    return from_args;
}

static const char *backend_url(void) {
    return O.backend ? O.backend : g_server ? g_server->origin : DEFAULT_BACKEND_URL;
}

static int hydration_running(void);
static void hydration_retire(void);
/* Hydration is waiting out a network failure; asked to stop waiting (net_wait's stop). */
static volatile int g_hydrate_waiting, g_hydrate_abandon;

static void follow_server_file(void) {
    Server *next;
    char *key_store;
    if (O.backend) return;
    next = server_load();
    if ((!next && !g_server) ||
        (next && g_server && !strcmp(next->origin, g_server->origin) &&
         !strcmp(next->server_id, g_server->server_id))) {
        server_free(next);
        return;
    }
    /* A first-install hydration works in this install's folder, state and signing: it finishes
     * here before anything names the other install, and its finished job goes with this install. */
    if (hydration_running()) {
        LOG("server: first-install setup of %s is still running; switching once it has finished", P.install_root);
        while (hydration_running()) {
            if (g_hydrate_waiting) g_hydrate_abandon = 1;
            usleep(250000);
        }
    }
    hydration_retire();
    LOG("server: %s -> %s", g_server ? g_server->origin : "default", next ? next->origin : "default");
    server_free(g_server);
    g_server = next;
    paths_apply_server();
    key_store = S.key_store ? xstrdup(S.key_store) : NULL;
    state_load();
    if (key_store) {
        free(S.key_store);
        S.key_store = key_store;
    }
}

static const char *USAGE =
    "usage: stella-launcher [--start [--show]] [--recovery] [--version] [--self-test] [--source <path|git url>]\n"
    "                       [--source-ref <ref>] [--backend <url>] [--bun <path>] [--hold <seconds>]\n"
    "                       [--recovery-choice return|repair|retry|quit] [--capture-dir <dir>]\n"
    "                       [--engine electron|rune] [--engine-bin <path>] [stella://<link>]\n"
    "\n"
    "Opening the launcher starts Stella; its window shows only for an install or update step, or\n"
    "when Stella can't start. --recovery shows the window with Start, rollback and reinstall instead.\n"
    "A stella:// link (the desktop entry registers the scheme) goes to Stella: with its start, or to\n"
    "the Stella already running, which comes forward.\n"
    "\n"
    "Environment: STELLA_LAUNCHER_ROOT (install root, for testing),\n"
    "STELLA_LAUNCHER_KEY_FILE (0600 PEM instead of the Secret Service),\n"
    "STELLA_LAUNCHER_BACKEND_URL (wins over <root>/server.json), STELLA_LAUNCHER_STABLE_SECONDS,\n"
    "STELLA_LAUNCHER_READY_TIMEOUT_SECONDS, STELLA_LAUNCHER_PREPARE_TIMEOUT_SECONDS,\n"
    "STELLA_LAUNCHER_PACKAGED=1 (a distribution package provides the menu entry and icon),\n"
    "STELLA_LAUNCHER_ENGINE=rune|electron (the engine; by default Rune wherever this computer can run it),\n"
    "STELLA_LAUNCHER_ENGINE_BIN (a local stella-engine binary; implies rune),\n"
    "STELLA_LAUNCHER_MIRROR_URL (where GitHub runtime downloads are tried first; \"off\" for none),\n"
    "STELLA_LAUNCHER_REPAIR_SECONDS (how long Repair may run; 600 by default),\n"
    "STELLA_LAUNCHER_UPDATE_URL (check this launcher/stable/ instead, even for a local build or a test root),\n"
    "STELLA_LAUNCHER_UPDATE_DELAY_SECONDS, STELLA_LAUNCHER_UPDATE_INTERVAL_SECONDS (6 hours by default).\n";

static void parse_options(int argc, char **argv) {
    int i;
    const char *backend = getenv("STELLA_LAUNCHER_BACKEND_URL");
    O.backend = backend && *backend ? xstrdup(backend) : NULL;
    O.ready_timeout = env_seconds("STELLA_LAUNCHER_READY_TIMEOUT_SECONDS", 90);
    O.stable_seconds = env_seconds("STELLA_LAUNCHER_STABLE_SECONDS", 60);
    {
        const char *engine = getenv("STELLA_LAUNCHER_ENGINE"), *engine_bin = getenv("STELLA_LAUNCHER_ENGINE_BIN");
        if (engine && *engine) O.engine = xstrdup(engine);
        if (engine_bin && *engine_bin) O.engine_bin = xstrdup(engine_bin);
    }
    for (i = 1; i < argc; i++) {
        const char *a = argv[i];
#define VALUE() (i + 1 < argc ? argv[++i] : (fprintf(stderr, "%s needs a value\n%s", a, USAGE), exit(64), (char *)NULL))
        if (!strcmp(a, "--self-test")) O.self_test = 1;
        else if (!strcmp(a, "--start")) O.start = 1;
        else if (!strcmp(a, "--show")) O.show = 1;
        else if (!strcmp(a, "--recovery")) O.recovery = 1;
        else if (!strcmp(a, "--source")) O.source = xstrdup(VALUE());
        else if (!strcmp(a, "--source-ref")) O.source_ref = xstrdup(VALUE());
        else if (!strcmp(a, "--backend")) { free(O.backend); O.backend = xstrdup(VALUE()); }
        else if (!strcmp(a, "--bun")) O.local_bun = xstrdup(VALUE());
        else if (!strcmp(a, "--engine")) { free(O.engine); O.engine = xstrdup(VALUE()); }
        else if (!strcmp(a, "--engine-bin")) { free(O.engine_bin); O.engine_bin = xstrdup(VALUE()); }
        else if (!strcmp(a, "--hold")) O.hold = strtod(VALUE(), NULL);
        else if (!strcmp(a, "--capture-dir")) O.capture_dir = xstrdup(VALUE());
        else if (!strcmp(a, "--recovery-choice")) {
            const char *v = VALUE();
            if (!strcmp(v, "return")) O.recovery_choice = CHOICE_RETURN;
            else if (!strcmp(v, "retry")) O.recovery_choice = CHOICE_RETRY;
            else if (!strcmp(v, "repair")) O.recovery_choice = CHOICE_REPAIR;
            else if (!strcmp(v, "quit")) O.recovery_choice = CHOICE_QUIT;
            else { fprintf(stderr, "unknown recovery choice\n"); exit(64); }
        } else if (!strcmp(a, "-h") || !strcmp(a, "--help")) { fputs(USAGE, stdout); exit(0); }
        else if (!*a) continue; /* a stella:// link, taken (take_links) */
        else if (!g_ascii_strncasecmp(a, "stella:", 7)) LOG("launcher: ignoring a stella: argument that isn't a link");
        else LOG("launcher: ignoring argument %s", a);
#undef VALUE
    }
}

typedef struct {
    int code;
    char *out;
    char *err;
    int timed_out;
    size_t out_len; /* out may hold NULs (git's -z output) */
} CmdResult;

static void cmd_free(CmdResult *r) {
    free(r->out);
    free(r->err);
    memset(r, 0, sizeof(*r));
}

static char *file_tail(const char *path, long bytes) {
    FILE *f = fopen(path, "rb");
    char *buf;
    long size, start;
    size_t n;
    if (!f) return xstrdup("");
    fseek(f, 0, SEEK_END);
    size = ftell(f);
    start = size > bytes ? size - bytes : 0;
    fseek(f, start, SEEK_SET);
    buf = malloc((size_t)(size - start) + 1);
    n = fread(buf, 1, (size_t)(size - start), f);
    buf[n] = 0;
    fclose(f);
    return buf;
}

static void append_buf(char **buf, size_t *len, const char *data, size_t n) {
    *buf = realloc(*buf, *len + n + 1);
    if (!*buf) abort();
    memcpy(*buf + *len, data, n);
    *len += n;
    (*buf)[*len] = 0;
}

static int run_cmd(char *const argv[], const char *cwd, char *const envp[], const char *output_file,
                   double timeout, CmdResult *r) {
    posix_spawn_file_actions_t fa;
    posix_spawnattr_t attr;
    sigset_t none, all;
    int outp[2] = {-1, -1}, errp[2] = {-1, -1}, logfd = -1, rc, status = 0;
    pid_t pid;
    size_t out_len = 0, err_len = 0;
    double deadline = timeout > 0 ? now_seconds() + timeout : 0;

    memset(r, 0, sizeof(*r));
    r->out = xstrdup("");
    r->err = xstrdup("");
    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_addopen(&fa, 0, "/dev/null", O_RDONLY, 0);
    if (output_file) {
        logfd = open(output_file, O_CREAT | O_APPEND | O_WRONLY | O_CLOEXEC, 0644);
        if (logfd >= 0) {
            size_t i;
            dprintf(logfd, "\n$");
            for (i = 0; argv[i]; i++) dprintf(logfd, " %s", argv[i]);
            dprintf(logfd, "\n");
            posix_spawn_file_actions_adddup2(&fa, logfd, 1);
            posix_spawn_file_actions_adddup2(&fa, logfd, 2);
        }
    } else {
        if (pipe2(outp, O_CLOEXEC) != 0 || pipe2(errp, O_CLOEXEC) != 0) {
            set_error("pipe: %s", strerror(errno));
            posix_spawn_file_actions_destroy(&fa);
            return -1;
        }
        posix_spawn_file_actions_adddup2(&fa, outp[1], 1);
        posix_spawn_file_actions_adddup2(&fa, errp[1], 2);
    }
    if (cwd) posix_spawn_file_actions_addchdir_np(&fa, cwd);
    posix_spawnattr_init(&attr);
    sigemptyset(&none);
    sigfillset(&all);
    posix_spawnattr_setsigmask(&attr, &none);
    posix_spawnattr_setsigdefault(&attr, &all);
    posix_spawnattr_setpgroup(&attr, 0);
    posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETPGROUP);

    if (strchr(argv[0], '/')) rc = posix_spawn(&pid, argv[0], &fa, &attr, argv, envp);
    else rc = posix_spawnp(&pid, argv[0], &fa, &attr, argv, envp);
    posix_spawn_file_actions_destroy(&fa);
    posix_spawnattr_destroy(&attr);
    if (logfd >= 0) close(logfd);
    if (outp[1] >= 0) close(outp[1]);
    if (errp[1] >= 0) close(errp[1]);
    if (rc != 0) {
        if (outp[0] >= 0) close(outp[0]);
        if (errp[0] >= 0) close(errp[0]);
        set_error("could not run %s: %s", argv[0], strerror(rc));
        return -1;
    }

    /* EOF on both pipes can precede waitpid(..., WNOHANG) by just a few microseconds.
     * Sleeping 100 ms in that gap adds up across the git commands before every launch.
     * Poll the child's exit alongside its output, also when output goes straight to a log.
     * Keep the old bounded polling on kernels or sandboxes without pidfd_open. */
    int exit_fd = -1;
#ifdef SYS_pidfd_open
    exit_fd = (int)syscall(SYS_pidfd_open, pid, 0);
#endif
    for (;;) {
        struct pollfd fds[3];
        int nfds = 0, wait_ms = 200;
        char buf[16384];
        pid_t w;
        if (outp[0] >= 0) { fds[nfds].fd = outp[0]; fds[nfds].events = POLLIN; nfds++; }
        if (errp[0] >= 0) { fds[nfds].fd = errp[0]; fds[nfds].events = POLLIN; nfds++; }
        if (exit_fd >= 0) {
            fds[nfds++] = (struct pollfd){.fd = exit_fd, .events = POLLIN};
            if (deadline > 0) {
                double left_ms = (deadline - now_seconds()) * 1000;
                wait_ms = left_ms <= 0 ? 0 : left_ms >= INT_MAX - 1 ? INT_MAX : (int)left_ms + 1;
            } else wait_ms = -1;
        }
        if (nfds > 0) {
            int i;
            if (poll(fds, (nfds_t)nfds, wait_ms) > 0) {
                for (i = 0; i < nfds; i++) {
                    ssize_t n;
                    if (fds[i].fd == exit_fd) continue; /* waitpid below reaps it */
                    if (!(fds[i].revents & (POLLIN | POLLHUP | POLLERR))) continue;
                    n = read(fds[i].fd, buf, sizeof(buf));
                    if (n > 0) {
                        if (fds[i].fd == outp[0]) append_buf(&r->out, &out_len, buf, (size_t)n);
                        else append_buf(&r->err, &err_len, buf, (size_t)n);
                    } else if (n == 0 || (n < 0 && errno != EINTR && errno != EAGAIN)) {
                        if (fds[i].fd == outp[0]) { close(outp[0]); outp[0] = -1; }
                        else { close(errp[0]); errp[0] = -1; }
                    }
                }
            }
        } else {
            usleep(100 * 1000);
        }
        w = waitpid(pid, &status, WNOHANG);
        if (w == pid && outp[0] < 0 && errp[0] < 0) break;
        if (w == pid) {
            int i;
            for (i = 0; i < 2; i++) {
                int *fd = i == 0 ? &outp[0] : &errp[0];
                if (*fd < 0) continue;
                fcntl(*fd, F_SETFL, O_NONBLOCK);
                for (;;) {
                    ssize_t n = read(*fd, buf, sizeof(buf));
                    if (n <= 0) break;
                    if (i == 0) append_buf(&r->out, &out_len, buf, (size_t)n);
                    else append_buf(&r->err, &err_len, buf, (size_t)n);
                }
                close(*fd);
                *fd = -1;
            }
            break;
        }
        if (deadline > 0 && now_seconds() > deadline) {
            LOG("shell: %s exceeded %ds; killing its process group", argv[0], (int)timeout);
            kill(-pid, SIGKILL);
            kill(pid, SIGKILL);
            r->timed_out = 1;
            deadline = 0;
        }
    }
    if (exit_fd >= 0) close(exit_fd);
    r->code = WIFEXITED(status) ? WEXITSTATUS(status) : -1;
    r->out_len = out_len;
    if (output_file) {
        free(r->err);
        r->err = file_tail(output_file, 4000);
    }
    return 0;
}

static char *last_lines(const char *text, int count) {
    const char *p = text + strlen(text);
    int seen = 0;
    while (p > text) {
        p--;
        if (*p == '\n' && p[1] && ++seen >= count) { p++; break; }
    }
    return xstrdup(p);
}

static char *which(const char *name) {
    const char *path = getenv("PATH");
    char *copy, *dir, *save = NULL, *found = NULL;
    if (!path || !*path) path = "/usr/local/bin:/usr/bin:/bin";
    copy = xstrdup(path);
    for (dir = strtok_r(copy, ":", &save); dir; dir = strtok_r(NULL, ":", &save)) {
        char *candidate = xasprintf("%s/%s", *dir ? dir : ".", name);
        if (is_executable(candidate)) { found = candidate; break; }
        free(candidate);
    }
    free(copy);
    return found;
}

static char *sha256_file(const char *path) {
    FILE *f = fopen(path, "rb");
    EVP_MD_CTX *ctx;
    unsigned char buf[1 << 16], md[32];
    unsigned int mdlen = 0;
    size_t n;
    char *hex;
    int i;
    if (!f) { set_error("cannot read %s: %s", path, strerror(errno)); return NULL; }
    ctx = EVP_MD_CTX_new();
    EVP_DigestInit_ex(ctx, EVP_sha256(), NULL);
    while ((n = fread(buf, 1, sizeof(buf), f)) > 0) EVP_DigestUpdate(ctx, buf, n);
    fclose(f);
    EVP_DigestFinal_ex(ctx, md, &mdlen);
    EVP_MD_CTX_free(ctx);
    hex = malloc(65);
    for (i = 0; i < 32; i++) sprintf(hex + i * 2, "%02x", md[i]);
    hex[64] = 0;
    return hex;
}

static char *base64_encode(const unsigned char *data, size_t len) {
    char *out = malloc(4 * ((len + 2) / 3) + 1);
    EVP_EncodeBlock((unsigned char *)out, data, (int)len);
    return out;
}

static unsigned char *base64_decode(const char *text, size_t *len_out) {
    char *clean = trimmed(text);
    size_t len = strlen(clean), pad = 0;
    unsigned char *out;
    int n;
    if (len == 0 || len % 4 != 0) { free(clean); return NULL; }
    out = malloc(len / 4 * 3 + 1);
    n = EVP_DecodeBlock(out, (const unsigned char *)clean, (int)len);
    if (n < 0) { free(out); free(clean); return NULL; }
    if (clean[len - 1] == '=') pad++;
    if (clean[len - 2] == '=') pad++;
    free(clean);
    *len_out = (size_t)n - pad;
    return out;
}

typedef __typeof__(&secret_password_store_sync) ls_store_fn;
typedef __typeof__(&secret_password_lookup_sync) ls_lookup_fn;
typedef __typeof__(&secret_password_free) ls_free_fn;

static const SecretSchema SIGNING_SCHEMA = {
    .name = "sh.stella.launcher.TreeSigning",
    .flags = SECRET_SCHEMA_NONE,
    .attributes = {{"service", SECRET_SCHEMA_ATTRIBUTE_STRING}, {"account", SECRET_SCHEMA_ATTRIBUTE_STRING}, {NULL, 0}}};
#define SECRET_SERVICE_ID "sh.stella.launcher.tree-signing"
#define SECRET_ACCOUNT "p256"

static void *libsecret(void) {
    static void *handle;
    static int tried;
    if (!tried) {
        tried = 1;
        handle = dlopen("libsecret-1.so.0", RTLD_NOW | RTLD_LOCAL);
    }
    return handle;
}

static int secret_lookup(char **pem) {
    void *h = libsecret();
    ls_lookup_fn lookup;
    ls_free_fn free_fn;
    GError *error = NULL;
    char *value;
    if (!h) { set_error("libsecret is not installed"); return -1; }
    lookup = (ls_lookup_fn)dlsym(h, "secret_password_lookup_sync");
    free_fn = (ls_free_fn)dlsym(h, "secret_password_free");
    if (!lookup || !free_fn) { set_error("libsecret is missing secret_password_lookup_sync"); return -1; }
    value = lookup(&SIGNING_SCHEMA, NULL, &error, "service", SECRET_SERVICE_ID, "account", SECRET_ACCOUNT, NULL);
    if (error) {
        set_error("the Secret Service is unavailable: %s", error->message);
        g_error_free(error);
        return -1;
    }
    if (!value) return 0;
    *pem = xstrdup(value);
    free_fn(value);
    return 1;
}

static int secret_store(const char *pem) {
    void *h = libsecret();
    ls_store_fn store;
    GError *error = NULL;
    if (!h) { set_error("libsecret is not installed"); return -1; }
    store = (ls_store_fn)dlsym(h, "secret_password_store_sync");
    if (!store) { set_error("libsecret is missing secret_password_store_sync"); return -1; }
    if (!store(&SIGNING_SCHEMA, "default", "Stella app signing key", pem, NULL, &error,
               "service", SECRET_SERVICE_ID, "account", SECRET_ACCOUNT, NULL) || error) {
        set_error("could not store the signing key: %s", error ? error->message : "unknown");
        if (error) g_error_free(error);
        return -1;
    }
    return 0;
}

typedef struct {
    EVP_PKEY *key;
    char *spki_base64;
} Signer;

static Signer *g_signer;

static EVP_PKEY *pem_to_key(const char *pem) {
    BIO *bio = BIO_new_mem_buf(pem, -1);
    EVP_PKEY *key = PEM_read_bio_PrivateKey(bio, NULL, NULL, NULL);
    BIO_free(bio);
    if (key && EVP_PKEY_get_base_id(key) != EVP_PKEY_EC) { EVP_PKEY_free(key); key = NULL; }
    return key;
}

static char *key_to_pem(EVP_PKEY *key) {
    BIO *bio = BIO_new(BIO_s_mem());
    char *data, *out;
    long len;
    PEM_write_bio_PrivateKey(bio, key, NULL, NULL, 0, NULL, NULL);
    len = BIO_get_mem_data(bio, &data);
    out = malloc((size_t)len + 1);
    memcpy(out, data, (size_t)len);
    out[len] = 0;
    BIO_free(bio);
    return out;
}

static char *public_pem(EVP_PKEY *key) {
    BIO *bio = BIO_new(BIO_s_mem());
    char *data, *out;
    long len;
    PEM_write_bio_PUBKEY(bio, key);
    len = BIO_get_mem_data(bio, &data);
    out = malloc((size_t)len + 1);
    memcpy(out, data, (size_t)len);
    out[len] = 0;
    BIO_free(bio);
    return out;
}

static EVP_PKEY *file_key(const char *path) {
    struct stat st;
    if (stat(path, &st) == 0) {
        char *pem;
        EVP_PKEY *key;
        if (st.st_mode & 077) {
            set_error("%s must not be readable by other users (chmod 600).", path);
            return NULL;
        }
        pem = read_file(path, NULL);
        key = pem ? pem_to_key(pem) : NULL;
        free(pem);
        if (!key) set_error("%s is not a P-256 private key.", path);
        return key;
    }
    {
        EVP_PKEY *key = EVP_PKEY_Q_keygen(NULL, NULL, "EC", "P-256");
        char *pem, *dir = xstrdup(path), *slash;
        if (!key) { set_error("could not generate a signing key"); free(dir); return NULL; }
        if ((slash = strrchr(dir, '/'))) { *slash = 0; mkdirs(dir, 0700); }
        free(dir);
        pem = key_to_pem(key);
        if (write_file_atomic(path, pem, strlen(pem), 0600) != 0) {
            set_error("could not write %s", path);
            free(pem);
            EVP_PKEY_free(key);
            return NULL;
        }
        free(pem);
        LOG("signing: generated a key file at %s", path);
        return key;
    }
}

static EVP_PKEY *load_or_create_key(void) {
    const char *override = getenv("STELLA_LAUNCHER_KEY_FILE");
    char *fallback = xasprintf("%s/signing.key", P.root);
    EVP_PKEY *key = NULL;
    if (override && *override) {
        char *path = trimmed(override);
        if (path[0] == '~' && getenv("HOME")) {
            char *e = xasprintf("%s%s", getenv("HOME"), path + 1);
            free(path);
            path = e;
        }
        key = file_key(path);
        free(path);
        free(fallback);
        return key;
    }
    if (S.key_store && !strcmp(S.key_store, "file")) {
        key = file_key(fallback);
    } else {
        char *pem = NULL;
        int found = secret_lookup(&pem);
        if (found == 1) {
            key = pem_to_key(pem);
            if (!key) set_error("the signing key in the Secret Service is unreadable");
            free(pem);
        } else if (found == 0 || (found < 0 && !S.key_store)) {
            if (found == 0) {
                key = EVP_PKEY_Q_keygen(NULL, NULL, "EC", "P-256");
                pem = key_to_pem(key);
                if (secret_store(pem) == 0) {
                    free(S.key_store);
                    S.key_store = xstrdup("secret");
                    state_save();
                    LOG("signing: generated a key in the Secret Service");
                } else {
                    LOG("signing: %s; using a key file", last_error());
                    EVP_PKEY_free(key);
                    key = NULL;
                }
                free(pem);
            } else {
                LOG("signing: %s; using a key file", last_error());
            }
            if (!key) {
                key = file_key(fallback);
                if (key) {
                    free(S.key_store);
                    S.key_store = xstrdup("file");
                    state_save();
                }
            }
        } else {
            set_error("Stella's signing key is in the keyring, which isn't available right now (%s).", last_error());
        }
    }
    free(fallback);
    return key;
}

static Signer *signer_create(void) {
    EVP_PKEY *key = load_or_create_key();
    Signer *s;
    unsigned char *der = NULL;
    int len;
    char *pem, *existing;
    if (!key) return NULL;
    s = calloc(1, sizeof(*s));
    s->key = key;
    len = i2d_PUBKEY(key, &der);
    s->spki_base64 = base64_encode(der, (size_t)len);
    OPENSSL_free(der);
    pem = public_pem(key);
    existing = read_file(P.signing_pub, NULL);
    if (!existing || strcmp(existing, pem) != 0) write_file_atomic(P.signing_pub, pem, strlen(pem), 0644);
    free(existing);
    free(pem);
    return s;
}

static char *tree_message(const char *tree) { return xasprintf("stella-tree-v1\n%s\n", tree); }

/* The install's signer, made on first use. Every path that signs or checks a tree goes through
 * here, so a cold start that never reached prepare_for_launch (Return from the recovery window,
 * accepting outside changes) signs with the install's key rather than a null one. */
static Signer *signer(void) {
    if (!g_signer && !(g_signer = signer_create())) set_error("Stella's signing key couldn't be read or made.");
    return g_signer;
}

static char *signer_sign(Signer *s, const char *tree) {
    char *msg = tree_message(tree);
    EVP_MD_CTX *ctx = EVP_MD_CTX_new();
    size_t siglen = 0;
    unsigned char *sig = NULL;
    char *out = NULL;
    if (!s) {
        set_error("Stella's signing key couldn't be read or made.");
        EVP_MD_CTX_free(ctx);
        free(msg);
        return NULL;
    }
    if (EVP_DigestSignInit(ctx, NULL, EVP_sha256(), NULL, s->key) == 1 &&
        EVP_DigestSign(ctx, NULL, &siglen, (unsigned char *)msg, strlen(msg)) == 1) {
        sig = malloc(siglen);
        if (EVP_DigestSign(ctx, sig, &siglen, (unsigned char *)msg, strlen(msg)) == 1)
            out = base64_encode(sig, siglen);
    }
    if (!out) set_error("signing failed");
    free(sig);
    EVP_MD_CTX_free(ctx);
    free(msg);
    return out;
}

static int signer_verify(Signer *s, const char *tree, const char *note) {
    size_t len = 0;
    unsigned char *der = base64_decode(note, &len);
    char *msg;
    EVP_MD_CTX *ctx;
    int ok = 0;
    if (!s || !der) { free(der); return 0; }
    msg = tree_message(tree);
    ctx = EVP_MD_CTX_new();
    if (EVP_DigestVerifyInit(ctx, NULL, EVP_sha256(), NULL, s->key) == 1)
        ok = EVP_DigestVerify(ctx, der, len, (unsigned char *)msg, strlen(msg)) == 1;
    EVP_MD_CTX_free(ctx);
    free(msg);
    free(der);
    return ok;
}

typedef struct {
    char *bin;
} Git;

static Git *g_git;
static StrList base_environment(void);

static const char *IDENTITY_ENV[] = {"GIT_AUTHOR_NAME=Stella", "GIT_AUTHOR_EMAIL=stella@localhost",
                                     "GIT_COMMITTER_NAME=Stella", "GIT_COMMITTER_EMAIL=stella@localhost", NULL};

static int git_raw(const char *const *args, const char *cwd, const char *const *extra_env, CmdResult *r) {
    StrList argv = {0}, env;
    size_t i;
    int rc;
    if (!g_git) {
        set_error("git is not set up yet.");
        return -1;
    }
    env = base_environment();
    sl_push(&argv, g_git->bin);
    for (i = 0; args[i]; i++) sl_push(&argv, args[i]);
    env_set(&env, "GIT_TERMINAL_PROMPT", "0");
    /* An app folder without .git (a first install's app bundle, before
     * hydration) must not find a repository above it. */
    env_set(&env, "GIT_CEILING_DIRECTORIES", P.root);
    for (i = 0; extra_env && extra_env[i]; i++) {
        char *key = xstrdup(extra_env[i]), *eq = strchr(key, '=');
        if (eq) { *eq = 0; env_set(&env, key, eq + 1); }
        free(key);
    }
    rc = run_cmd(argv.items, cwd, env.items, NULL, 0, r);
    sl_free(&argv);
    sl_free(&env);
    return rc;
}

static char *git_run(const char *const *args, const char *cwd, const char *const *extra_env) {
    CmdResult r;
    char *out;
    if (git_raw(args, cwd, extra_env, &r) != 0) return NULL;
    if (r.code != 0) {
        char *detail = trimmed(r.err);
        if (*detail) set_error("git %s failed: %s", args[0], detail);
        else set_error("git %s failed: exit %d", args[0], r.code);
        free(detail);
        cmd_free(&r);
        return NULL;
    }
    out = trimmed(r.out);
    cmd_free(&r);
    return out;
}

#define GIT(...) git_run((const char *const[]){__VA_ARGS__, NULL}, P.app, NULL)

/* git over the network: a transfer that stalls ends instead of hanging, and a failure the
 * network caused is marked to be waited out (url is what the reachability probe asks). */
static char *git_net(const char *const *args, const char *cwd, const char *const *extra_env, const char *url) {
    StrList env = {0};
    size_t i;
    char *out;
    for (i = 0; extra_env && extra_env[i]; i++) sl_push(&env, extra_env[i]);
    sl_push(&env, "GIT_HTTP_LOW_SPEED_LIMIT=1000");
    sl_push(&env, "GIT_HTTP_LOW_SPEED_TIME=60");
    out = git_run(args, cwd, (const char *const *)env.items);
    if (!out && output_transient(last_error())) mark_error_transient(url);
    sl_free(&env);
    return out;
}

static int ensure_git(void) {
    char *bin;
    if (g_git) return 0;
    bin = which("git");
    if (!bin) {
        set_error("Stella needs git. Install it (for example `sudo pacman -S git`) and try again.");
        return -1;
    }
    g_git = calloc(1, sizeof(*g_git));
    g_git->bin = bin;
    {
        char *version = git_run((const char *const[]){"--version", NULL}, NULL, NULL);
        LOG("install: using %s (%s)", bin, version ? version : "unknown version");
        free(version);
    }
    return 0;
}

static int changed_files(StrList *out) {
    char *status = GIT("status", "--porcelain=v1", "--untracked-files=all");
    char *line, *save = NULL;
    if (!status) return -1;
    for (line = strtok_r(status, "\n", &save); line; line = strtok_r(NULL, "\n", &save))
        if (*line) sl_push(out, line);
    free(status);
    return 0;
}

static char *sign_head(const char *expected) {
    char *head = GIT("rev-parse", "HEAD"), *tree, *note, *added;
    StrList dirty = {0};
    if (!head) return NULL;
    if (expected && *expected && strcmp(expected, head) != 0) {
        set_error("HEAD is %.12s, not %.12s.", head, expected);
        free(head);
        return NULL;
    }
    if (changed_files(&dirty) != 0) { free(head); return NULL; }
    if (dirty.count) {
        set_error("The checkout has uncommitted changes: %s%s", dirty.items[0], dirty.count > 1 ? ", ..." : ".");
        sl_free(&dirty);
        free(head);
        return NULL;
    }
    tree = GIT("rev-parse", "HEAD^{tree}");
    note = tree ? signer_sign(signer(), tree) : NULL;
    if (!note) { free(tree); free(head); return NULL; }
    added = git_run((const char *const[]){"notes", "--ref", NOTES_REF, "add", "-f", "-m", note, head, NULL},
                    P.app, IDENTITY_ENV);
    if (!added) { free(note); free(tree); free(head); return NULL; }
    LOG("signing: signed %.12s tree %.12s", head, tree);
    free(added);
    free(note);
    free(tree);
    return head;
}

typedef struct {
    char *head, *tree;
    StrList kinds, paths;
} OutsideChanges;

static void outside_free(OutsideChanges *c) {
    free(c->head);
    free(c->tree);
    sl_free(&c->kinds);
    sl_free(&c->paths);
    memset(c, 0, sizeof(*c));
}

static int commit_signed(const char *commit, const char *tree) {
    CmdResult note;
    int ok;
    if (git_raw((const char *const[]){"notes", "--ref", NOTES_REF, "show", commit, NULL}, P.app, NULL, &note) != 0)
        return 0;
    ok = note.code == 0 && signer_verify(signer(), tree, note.out);
    cmd_free(&note);
    return ok;
}

static char *newest_signed_ancestor(const char *head) {
    char *listed = GIT("notes", "--ref", NOTES_REF, "list"), *history, *line, *save = NULL, *found = NULL;
    if (!listed) return NULL;
    if (!*listed) { free(listed); return NULL; }
    history = GIT("rev-list", "--max-count=500", head);
    for (line = history ? strtok_r(history, "\n", &save) : NULL; line && !found; line = strtok_r(NULL, "\n", &save)) {
        char *tree, *spec;
        if (!*line || !strstr(listed, line)) continue;
        spec = xasprintf("%s^{tree}", line);
        tree = GIT("rev-parse", spec);
        free(spec);
        if (tree && commit_signed(line, tree)) found = xstrdup(line);
        free(tree);
    }
    free(history);
    free(listed);
    return found;
}

/* Puts git's names for a merge's copies of a file (".merge_file_" and six characters, at the checkout's root) in
 * the checkout's own .git/info/exclude, keeping what is there: copies a merge left never read as changes made
 * outside Stella, whatever version is checked out (excludeMergeTemps in node-shared/app-source/git.ts). */
static void exclude_merge_temps(void) {
    static const char line[] = "/.merge_file_??????";
    char *printed = GIT("rev-parse", "--git-path", "info/exclude"), *path, *dir, *slash, *text, *joined;
    const char *p;
    size_t len = 0;
    int found = 0;
    if (!printed) {
        LOG("verify: could not exclude git's merge copies: %s", last_error());
        return;
    }
    path = printed[0] == '/' ? xstrdup(printed) : xasprintf("%s/%s", P.app, printed);
    free(printed);
    text = read_file(path, &len);
    if (!text) text = xstrdup("");
    for (p = text; *p;) {
        const char *end = strchr(p, '\n');
        size_t n = end ? (size_t)(end - p) : strlen(p);
        while (n > 0 && (p[n - 1] == '\r' || p[n - 1] == ' ' || p[n - 1] == '\t')) n--;
        if (n == sizeof(line) - 1 && memcmp(p, line, n) == 0) { found = 1; break; }
        if (!end) break;
        p = end + 1;
    }
    if (!found) {
        dir = xstrdup(path);
        slash = strrchr(dir, '/');
        if (slash) *slash = 0;
        mkdirs(dir, 0755);
        free(dir);
        joined = xasprintf("%s%s%s\n", text, text[0] && text[strlen(text) - 1] != '\n' ? "\n" : "", line);
        if (write_file_atomic(path, joined, strlen(joined), 0644) != 0)
            LOG("verify: could not exclude git's merge copies: %s", strerror(errno));
        free(joined);
    }
    free(text);
    free(path);
}

static char *working_tree(void) {
    char *index = GIT("rev-parse", "--git-path", "index"), *absolute, *scratch, *slash, *env, *added, *tree = NULL;
    if (!index) return NULL;
    absolute = index[0] == '/' ? xstrdup(index) : xasprintf("%s/%s", P.app, index);
    free(index);
    scratch = xstrdup(absolute);
    slash = strrchr(scratch, '/');
    *slash = 0;
    {
        char *dir = scratch;
        scratch = xasprintf("%s/stella-outside-%d.index", dir, (int)getpid());
        free(dir);
    }
    unlink(scratch);
    if (!file_exists(absolute) || copy_file(absolute, scratch, 0644) == 0) {
        env = xasprintf("GIT_INDEX_FILE=%s", scratch);
        added = git_run((const char *const[]){"add", "-A", NULL}, P.app, (const char *const[]){env, NULL});
        if (added) tree = git_run((const char *const[]){"write-tree", NULL}, P.app, (const char *const[]){env, NULL});
        free(added);
        free(env);
    } else {
        set_error("could not copy the git index");
    }
    unlink(scratch);
    free(scratch);
    free(absolute);
    return tree;
}

static int outside_changes(OutsideChanges *out) {
    StrList dirty = {0};
    char *head = GIT("rev-parse", "HEAD"), *head_tree = GIT("rev-parse", "HEAD^{tree}"), *base = NULL, *diff = NULL;
    char *line, *save = NULL;
    int head_signed, clean;
    memset(out, 0, sizeof(*out));
    if (!head || !head_tree || changed_files(&dirty) != 0) { free(head); free(head_tree); sl_free(&dirty); return -1; }
    clean = dirty.count == 0;
    sl_free(&dirty);
    head_signed = commit_signed(head, head_tree);
    if (clean && head_signed) { free(head); free(head_tree); return 0; }
    out->head = head;
    out->tree = clean ? xstrdup(head_tree) : working_tree();
    free(head_tree);
    if (!out->tree) { outside_free(out); return -1; }
    base = head_signed ? xstrdup(head) : newest_signed_ancestor(head);
    if (base) {
        diff = GIT("-c", "core.quotepath=off", "diff-tree", "-r", "--no-renames", "--name-status", base, out->tree);
        if (!diff) { free(base); outside_free(out); return -1; }
    }
    for (line = diff ? strtok_r(diff, "\n", &save) : NULL; line; line = strtok_r(NULL, "\n", &save)) {
        char *tab = strchr(line, '\t'), *path;
        size_t n;
        if (!tab) continue;
        *tab = 0;
        path = tab + 1;
        n = strlen(path);
        if (n >= 2 && path[0] == '"' && path[n - 1] == '"') { path[n - 1] = 0; path++; }
        sl_push(&out->kinds, line[0] == 'A' ? "added" : line[0] == 'D' ? "removed" : "changed");
        sl_push(&out->paths, path);
    }
    free(diff);
    free(base);
    return 1;
}

static int accept_outside_changes(const OutsideChanges *seen) {
    OutsideChanges now;
    char *head, *head_tree, *signed_head;
    int found;
    if (!signer()) return -1; /* before anything moves: nothing left half-done and unsigned */
    found = outside_changes(&now);
    if (found <= 0) return found;
    if (strcmp(now.head, seen->head) != 0 || strcmp(now.tree, seen->tree) != 0) {
        LOG("outside: the checkout changed while the notice was up; asking again");
        outside_free(&now);
        return 0;
    }
    outside_free(&now);
    head = xstrdup(seen->head);
    head_tree = GIT("rev-parse", "HEAD^{tree}");
    if (!head_tree) { free(head); return -1; }
    if (strcmp(head_tree, seen->tree) != 0) {
        char *commit = git_run((const char *const[]){"commit-tree", seen->tree, "-p", head, "-m",
                                                     "Changes made outside Stella", NULL},
                               P.app, IDENTITY_ENV);
        char *moved = commit ? GIT("update-ref", "-m", "stella: accept changes made outside Stella", "HEAD", commit, head)
                             : NULL;
        char *reset = moved ? GIT("reset", "-q") : NULL;
        free(moved);
        if (!reset) { free(commit); free(head_tree); free(head); return -1; }
        free(reset);
        free(head);
        head = commit;
    }
    free(head_tree);
    signed_head = sign_head(head);
    if (!signed_head) { free(head); return -1; }
    LOG("outside: accepted %zu file(s) as %.12s", seen->paths.count, signed_head);
    free(signed_head);
    free(head);
    return 0;
}

/* Signs `commit`'s tree ahead of a move onto it (Stella's sign-commit, advance_head): once HEAD
 * gets there the version is already signed, so a move cut short after git moved the branch never
 * reads as changed outside Stella. Same trust as sign_head: what Stella is about to move to. */
static char *sign_commit(const char *commit) {
    char *spec, *resolved, *tree, *note, *added;
    if (!commit || !*commit || commit[0] == '-') {
        set_error("No commit to sign.");
        return NULL;
    }
    spec = xasprintf("%s^{commit}", commit);
    resolved = GIT("rev-parse", "--verify", "--quiet", spec);
    free(spec);
    if (!resolved || !*resolved) {
        free(resolved);
        set_error("%.12s is not a commit here.", commit);
        return NULL;
    }
    spec = xasprintf("%s^{tree}", resolved);
    tree = GIT("rev-parse", spec);
    free(spec);
    if (!tree) { free(resolved); return NULL; }
    if (commit_signed(resolved, tree)) {
        free(tree);
        return resolved;
    }
    note = signer_sign(signer(), tree);
    if (!note) { free(tree); free(resolved); return NULL; }
    added = git_run((const char *const[]){"notes", "--ref", NOTES_REF, "add", "-f", "-m", note, resolved, NULL},
                    P.app, IDENTITY_ENV);
    free(note);
    if (!added) { free(tree); free(resolved); return NULL; }
    free(added);
    LOG("signing: signed %.12s tree %.12s ahead of the move onto it", resolved, tree);
    free(tree);
    return resolved;
}

/* ---- Moves of the checkout cut short ----
 * <git common dir>/stella-apply-journal.json (app-source-service.ts ApplyJournal) is written before
 * a move of HEAD starts, {"from","to","phase","dirty","at"[,"receipt"]}, and removed once the move
 * was kept or put back. Stella (and advance_head) sign `to` before writing it, so a move they made
 * runs between two signed versions. One cut short (Stella killed or quit mid-move, the computer
 * shut down) leaves the journal and a checkout part `from`, part `to`: the launcher settles it
 * (settle_interrupted_move) before it looks for changes made outside Stella, so Stella's own
 * half-done move is never offered as one, nor kept as a mix of two versions. */
static char *apply_journal_path(void) {
    char *dir = GIT("rev-parse", "--git-common-dir"), *path;
    if (!dir) return NULL;
    path = dir[0] == '/' ? xasprintf("%s/%s", dir, SK_APPLY_JOURNAL_FILE) : xasprintf("%s/%s/%s", P.app, dir, SK_APPLY_JOURNAL_FILE);
    free(dir);
    return path;
}

/* 1 with the journal, 0 when there is none (or it can't be read: Stella logs and drops it too). */
static int read_apply_journal(SkJournal *j) {
    char *path = apply_journal_path(), *text;
    size_t len = 0;
    int ok;
    memset(j, 0, sizeof(*j));
    if (!path) return 0;
    text = read_file(path, &len);
    free(path);
    if (!text) return 0;
    ok = sk_journal_parse(text, len, j);
    free(text);
    if (!ok) LOG("settle: the apply journal can't be read; leaving it to Stella");
    return ok;
}

static int write_apply_journal(const char *from, const char *to) {
    char *path = apply_journal_path(), *text;
    int rc;
    if (!path) return -1;
    text = sk_journal_text(from, to, now_seconds() * 1000);
    rc = write_file_atomic(path, text, strlen(text), 0644);
    if (rc != 0) set_error("could not write %s: %s", path, strerror(errno));
    free(text);
    free(path);
    return rc;
}

static void remove_apply_journal(void) {
    char *path = apply_journal_path();
    if (path && unlink(path) != 0 && errno != ENOENT) LOG("settle: could not remove %s: %s", path, strerror(errno));
    free(path);
}

static int commit_is_signed(const char *commit) {
    char *spec = xasprintf("%s^{tree}", commit), *tree = GIT("rev-parse", "--verify", "--quiet", spec);
    int ok = tree && *tree && commit_signed(commit, tree);
    free(spec);
    free(tree);
    return ok;
}

/* git with paths after "--" in batches (no stdin here); 0 when every batch succeeded. */
static int git_paths(const char *const *head_args, const StrList *paths, const char *const *extra_env) {
    size_t at = 0;
    while (at < paths->count) {
        StrList argv = {0};
        size_t i, n = 0;
        char *out;
        for (i = 0; head_args[i]; i++) sl_push(&argv, head_args[i]);
        sl_push(&argv, "--");
        for (; at < paths->count && n < 64 * 1024; at++) {
            sl_push(&argv, paths->items[at]);
            n += strlen(paths->items[at]) + 1;
        }
        out = git_run((const char *const *)argv.items, P.app, extra_env);
        sl_free(&argv);
        if (!out) return -1;
        free(out);
    }
    return 0;
}

/* git's -z output split at its NULs. */
static int git_nul_list(const char *const *args, const char *const *extra_env, StrList *out) {
    CmdResult r;
    size_t at = 0;
    if (git_raw(args, P.app, extra_env, &r) != 0) return -1;
    if (r.code != 0) {
        char *detail = trimmed(r.err);
        set_error("git %s failed: %s", args[0], *detail ? detail : "no output");
        free(detail);
        cmd_free(&r);
        return -1;
    }
    while (at < r.out_len) {
        size_t n = strlen(r.out + at);
        sl_push(out, r.out + at);
        at += n + 1;
    }
    cmd_free(&r);
    return 0;
}

static int str_ptr_cmp(const void *a, const void *b) { return strcmp(*(char *const *)a, *(char *const *)b); }

static int sorted_has(const StrList *sorted, const char *s) {
    return sorted->count && bsearch(&s, sorted->items, sorted->count, sizeof(char *), str_ptr_cmp) != NULL;
}

/* A move cut short can leave git's lock files behind (git killed mid-write): nothing else runs
 * git here now (the launcher holds Stella's lock), and they would make every git step fail. */
static void remove_stale_git_locks(void) {
    char *git_dir = GIT("rev-parse", "--absolute-git-dir"), *branch = GIT("symbolic-ref", "-q", "HEAD");
    const char *names[3];
    size_t i;
    if (!git_dir) { free(branch); return; }
    names[0] = "index.lock";
    names[1] = "HEAD.lock";
    names[2] = branch && *branch ? branch : NULL;
    for (i = 0; i < 3; i++) {
        char *lock;
        if (!names[i]) continue;
        lock = i == 2 ? xasprintf("%s/%s.lock", git_dir, names[i]) : xasprintf("%s/%s", git_dir, names[i]);
        if (file_exists(lock) && unlink(lock) == 0) LOG("settle: removed %s left by the interrupted move", lock);
        free(lock);
    }
    free(git_dir);
    free(branch);
}

/* An index's entries (`ls-files -s`), sorted by path. */
typedef struct {
    char *path;
    char blob[65];
} IndexEntry;

typedef struct {
    IndexEntry *items;
    size_t count;
} IndexList;

static int index_entry_cmp(const void *a, const void *b) {
    return strcmp(((const IndexEntry *)a)->path, ((const IndexEntry *)b)->path);
}

static void index_list_free(IndexList *l) {
    size_t i;
    for (i = 0; i < l->count; i++) free(l->items[i].path);
    free(l->items);
    memset(l, 0, sizeof(*l));
}

static int index_entries(const char *const *extra_env, IndexList *out) {
    const char *const args[] = {"ls-files", "-s", "-z", NULL};
    StrList listed = {0};
    size_t i;
    memset(out, 0, sizeof(*out));
    if (git_nul_list(args, extra_env, &listed) != 0) return -1;
    out->items = calloc(listed.count ? listed.count : 1, sizeof(IndexEntry));
    if (!out->items) abort();
    for (i = 0; i < listed.count; i++) {
        IndexEntry *e = &out->items[out->count];
        const char *path;
        if (!sk_index_entry(listed.items[i], e->blob, &path)) continue;
        e->path = xstrdup(path);
        out->count++;
    }
    sl_free(&listed);
    qsort(out->items, out->count, sizeof(IndexEntry), index_entry_cmp);
    return 0;
}

static const char *index_blob(const IndexList *l, const char *path) {
    IndexEntry key = {(char *)path, ""}, *found;
    if (!l->count) return NULL;
    found = bsearch(&key, l->items, l->count, sizeof(IndexEntry), index_entry_cmp);
    return found ? found->blob : NULL;
}

/* What each of `paths` holds in the working tree now, as git would store it (filters applied,
 * a symlink as its target): a scratch copy of the index takes them in. Absent files get "". */
static int working_blobs(const StrList *paths, StrList *blobs) {
    char *index = GIT("rev-parse", "--git-path", "index"), *absolute, *scratch, *env;
    IndexList listed = {0};
    int rc = -1;
    size_t i;
    if (!index) return -1;
    absolute = index[0] == '/' ? xstrdup(index) : xasprintf("%s/%s", P.app, index);
    free(index);
    scratch = xasprintf("%s.stella-settle-%d", absolute, (int)getpid());
    unlink(scratch);
    env = xasprintf("GIT_INDEX_FILE=%s", scratch);
    if (file_exists(absolute) && copy_file(absolute, scratch, 0644) != 0) {
        set_error("could not copy the git index");
        goto out;
    }
    {
        const char *const extra[] = {env, NULL};
        const char *const update[] = {"update-index", "--add", "--remove", "--replace", NULL};
        if (git_paths(update, paths, extra) != 0) goto out;
        if (index_entries(extra, &listed) != 0) goto out;
    }
    for (i = 0; i < paths->count; i++) {
        const char *blob = index_blob(&listed, paths->items[i]);
        sl_push(blobs, blob ? blob : "");
    }
    rc = 0;
out:
    unlink(scratch);
    free(scratch);
    free(env);
    free(absolute);
    index_list_free(&listed);
    return rc;
}

/* Whether the file at `path` holds a strict prefix of `blob`'s content as git checks it out
 * (filters applied): a file git was still writing when it was stopped. Its content is in git. */
static int partial_write_of(const char *path, const char *blob) {
    char *file = xasprintf("%s/%s", P.app, path), *data, *path_arg;
    struct stat st;
    size_t len = 0;
    CmdResult r;
    int partial = 0;
    if (!*blob || lstat(file, &st) != 0 || !S_ISREG(st.st_mode)) { free(file); return 0; }
    data = read_file(file, &len);
    free(file);
    if (!data) return 0;
    path_arg = xasprintf("--path=%s", path);
    if (git_raw((const char *const[]){"cat-file", "--filters", path_arg, blob, NULL}, P.app, NULL, &r) == 0) {
        partial = r.code == 0 && len < r.out_len && memcmp(data, r.out, len) == 0;
        cmd_free(&r);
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
 * settled, unless Stella still owes its receipt (it writes that at launch, then drops it). */
static void settle_interrupted_move(void) {
    SkJournal j;
    SkSettleStep step;
    char *head = NULL;
    const char *target;
    StrList raw = {0}, paths = {0}, from_blobs = {0}, to_blobs = {0}, now = {0};
    IndexList indexed = {0};
    StrList ours = {0}, ours_restore = {0}, ours_remove = {0}, theirs_restore = {0}, kept = {0};
    size_t i;
    int target_is_from;
    if (!read_apply_journal(&j)) return;
    if (!(head = GIT("rev-parse", "HEAD"))) goto out;
    step = sk_settle_step(&j, head, -1, -1);
    if (step == SK_SETTLE_CHECK_SIGNATURES) step = sk_settle_step(&j, head, commit_is_signed(j.from), commit_is_signed(j.to));
    if (step == SK_SETTLE_KEPT) {
        LOG("settle: Stella's move %.12s -> %.12s went in; Stella finishes it", j.from, j.to);
        goto out;
    }
    if (step == SK_SETTLE_NOT_AN_END) {
        LOG("settle: HEAD %.12s is neither end of the move %.12s -> %.12s; nothing of it to settle", head, j.from, j.to);
        goto out;
    }
    if (step == SK_SETTLE_UNSIGNED) {
        LOG("settle: the move %.12s -> %.12s isn't between two signed versions; leaving it to the check", j.from, j.to);
        goto out;
    }
    target_is_from = step == SK_SETTLE_ON_FROM;
    target = target_is_from ? j.from : j.to;
    remove_stale_git_locks();
    {
        const char *const args[] = {"diff", "--raw", "-z", "--no-abbrev", "--no-renames", j.from, j.to, NULL};
        if (git_nul_list(args, NULL, &raw) != 0) goto failed;
    }
    /* ":<mode> <mode> <from blob> <to blob> <status>", then the path. */
    for (i = 0; i + 1 < raw.count; i += 2) {
        char fb[65] = "", tb[65] = "";
        if (!sk_raw_diff_blobs(raw.items[i], fb, tb)) continue;
        if (sk_journal_dirty(&j, raw.items[i + 1])) continue;
        sl_push(&paths, raw.items[i + 1]);
        sl_push(&from_blobs, fb);
        sl_push(&to_blobs, tb);
    }
    if (paths.count && working_blobs(&paths, &now) != 0) goto failed;
    if (index_entries(NULL, &indexed) != 0) goto failed;
    for (i = 0; i < paths.count; i++) {
        const char *t = target_is_from ? from_blobs.items[i] : to_blobs.items[i];
        const char *o = target_is_from ? to_blobs.items[i] : from_blobs.items[i];
        const char *n = now.items[i];
        const char *in_index = index_blob(&indexed, paths.items[i]);
        SkPathStep what = sk_settle_path(n, t, o, in_index, -1);
        if (what == SK_PATH_CHECK_PARTIAL)
            what = sk_settle_path(n, t, o, in_index,
                                  partial_write_of(paths.items[i], o) || partial_write_of(paths.items[i], t));
        if (what == SK_PATH_KEPT || what == SK_PATH_KEPT_RESTORE) {
            sl_push(&kept, paths.items[i]);
            if (what == SK_PATH_KEPT_RESTORE) sl_push(&theirs_restore, paths.items[i]);
            continue;
        }
        sl_push(&ours, paths.items[i]);
        if (what == SK_PATH_OURS_RESTORE) sl_push(&ours_restore, paths.items[i]);
        else if (what == SK_PATH_OURS_REMOVE) sl_push(&ours_remove, paths.items[i]);
    }
    if (strcmp(head, target) != 0) {
        char *reset = GIT("reset", "--quiet", "--soft", target);
        if (!reset) goto failed;
        free(reset);
    }
    {
        const char *const literal[] = {"GIT_LITERAL_PATHSPECS=1", NULL};
        char *source = xasprintf("--source=%s", target);
        const char *const both[] = {"restore", source, "--staged", "--worktree", NULL};
        const char *const staged[] = {"restore", source, "--staged", NULL};
        int rc = git_paths(both, &ours_restore, literal);
        if (rc == 0) rc = git_paths(staged, &theirs_restore, literal);
        free(source);
        if (rc != 0) goto failed;
    }
    for (i = 0; i < ours_remove.count; i++) {
        char *file = xasprintf("%s/%s", P.app, ours_remove.items[i]), *slash;
        if (unlink(file) != 0 && errno != ENOENT) {
            set_error("could not remove %s: %s", ours_remove.items[i], strerror(errno));
            free(file);
            goto failed;
        }
        /* Folders the move made for it, now empty. */
        while ((slash = strrchr(file, '/')) && slash > file + strlen(P.app)) {
            *slash = 0;
            if (rmdir(file) != 0) break;
        }
        free(file);
    }
    /* Settled once HEAD is the target, every touched path's index entry is the target's, and every
     * path of ours holds the target's content. */
    {
        StrList off = {0}, staged = {0}, unstaged = {0};
        char *at = GIT("rev-parse", "HEAD");
        int settled = at && !strcmp(at, target);
        free(at);
        if (settled && paths.count) {
            const char *const cached[] = {"diff", "--cached", "--name-only", "-z", "--no-renames", target, NULL};
            const char *const worktree[] = {"diff", "--name-only", "-z", "--no-renames", NULL};
            if (git_nul_list(cached, NULL, &staged) != 0 || git_nul_list(worktree, NULL, &unstaged) != 0) settled = 0;
            qsort(paths.items, paths.count, sizeof(char *), str_ptr_cmp);
            qsort(ours.items, ours.count, sizeof(char *), str_ptr_cmp);
            for (i = 0; i < staged.count; i++)
                if (sorted_has(&paths, staged.items[i])) sl_push(&off, staged.items[i]);
            for (i = 0; i < unstaged.count; i++)
                if (sorted_has(&ours, unstaged.items[i])) sl_push(&off, unstaged.items[i]);
            for (i = 0; i < ours_remove.count; i++) {
                char *file = xasprintf("%s/%s", P.app, ours_remove.items[i]);
                struct stat st;
                if (lstat(file, &st) == 0) sl_push(&off, ours_remove.items[i]);
                free(file);
            }
        }
        sl_free(&staged);
        sl_free(&unstaged);
        if (!settled || off.count) {
            LOG("settle: the move %.12s -> %.12s is still not settled%s%s; leaving it to the check", j.from, j.to,
                off.count ? ": " : "", off.count ? off.items[0] : "");
            sl_free(&off);
            goto out;
        }
        sl_free(&off);
    }
    LOG("settle: Stella's move %.12s -> %.12s (%s) was cut short; settled on %s %.12s: %zu file(s) put back, %zu "
        "already there, %zu with other edits kept",
        j.from, j.to, j.phase, target_is_from ? "from" : "to", target, ours_restore.count + ours_remove.count,
        ours.count - ours_restore.count - ours_remove.count, kept.count);
    if (kept.count) LOG("settle: kept edits in %s%s", kept.items[0], kept.count > 1 ? " and more" : "");
    if (sk_settle_drops_journal(step, j.has_receipt)) remove_apply_journal();
    goto out;
failed:
    LOG("settle: could not settle the move %.12s -> %.12s: %s", j.from, j.to, last_error());
out:
    free(head);
    sk_journal_free(&j);
    sl_free(&raw); sl_free(&paths); sl_free(&from_blobs); sl_free(&to_blobs); sl_free(&now); index_list_free(&indexed);
    sl_free(&ours); sl_free(&ours_restore); sl_free(&ours_remove); sl_free(&theirs_restore); sl_free(&kept);
}

typedef enum { PHASE_IDLE, PHASE_STARTING, PHASE_RUNNING, PHASE_STOPPING, PHASE_FAILED, PHASE_CHANGED } Phase;

typedef enum { CMD_NONE, CMD_START, CMD_RETURN, CMD_REINSTALL, CMD_ACCEPT, CMD_REPAIR, CMD_QUIT } Command;

#define SHOWN_CHANGES 200

static int g_ui;
static volatile sig_atomic_t g_shutdown;
/* The quit signal (SIGTERM, SIGINT, SIGHUP) that asked the supervised Stella to quit, or 0. */
static volatile sig_atomic_t g_quit_signal;
/* Opening Stella again while it runs: the supervisor asks Stella to come forward. */
static gint g_focus;
/* Process lifetime, opened before the GTK and supervisor threads start sharing requests.
 * If eventfd is unavailable, the existing supervisor poll still checks g_focus. */
static int g_focus_wake = -1;
/* The activation token that later launch brought (XDG_ACTIVATION_TOKEN, DESKTOP_STARTUP_ID), which
 * Stella's window is activated with so the compositor grants it focus; under g_focus_lock. */
static GMutex g_focus_lock;
static char g_focus_token[256];
/* Set while a launcher whose Stella quit finishes hydrating; Stella opened again meanwhile starts it again. */
static volatile sig_atomic_t g_finishing_setup, g_reopened;

typedef struct {
    GMutex lock;
    GCond cond;
    Phase phase;
    char *status, *reason, *version, *title;
    double progress, progress_to;
    StrList output;
    int has_known_good;
    int can_repair;
    int offer_recovery; /* 0: the failure is this computer's, not the install's (Try again, no Repair) */
    OutsideChanges changes;
    Command command;
    int loaded;
    int captures;
    GtkWidget *window, *area;
    Lui *lui;
    guint tick_id;
    GSettings *interface_settings;
    int want_visible;
    int captured_starting;
} Ui;
static Ui U;

/* The last start stopped because this computer can't run the source (rune_only_unmet), which
 * no repair, undo or reinstall changes: the window offers Try again instead. */
static int g_unmet;
/* The failure shown is the connection's (net_wait gave up): Try again, no Repair or Undo. */
static int g_net_failure;

static int has_known_good(void);

static int idle_or_failed(Phase p) { return p == PHASE_IDLE || p == PHASE_FAILED || p == PHASE_CHANGED; }

/* The launcher window: launcher/common/launcher_ui drawn with cairo and pango.
 * No web view, so no web or network processes beside the launcher. */
#define FONT_INCBIN(sym, file)                                                                                        \
    __asm__(".section .rodata\n"                                                                                       \
            ".global " #sym "\n"                                                                                       \
            ".balign 16\n" #sym ":\n"                                                                                  \
            ".incbin \"" LAUNCHER_FONTS "/" file "\"\n"                                                                \
            ".global " #sym "_end\n" #sym "_end:\n"                                                                    \
            ".previous\n");                                                                                            \
    extern const unsigned char sym[], sym##_end[];
FONT_INCBIN(font_display_600, "stella-display-600.ttf")
FONT_INCBIN(font_text_400, "stella-text-400.ttf")
FONT_INCBIN(font_text_500, "stella-text-500.ttf")
FONT_INCBIN(font_text_600, "stella-text-600.ttf")
FONT_INCBIN(font_text_650, "stella-text-650.ttf")

static PangoFontDescription *g_font_desc[LUI_FONT_COUNT];
static PangoContext *g_pango;

/* fontconfig takes fonts by path: each embedded face goes into a memfd that
 * stays open, named /proc/self/fd/N. */
static void ui_fonts_load(void) {
    static const struct {
        const unsigned char *start, *end;
    } faces[] = {{font_display_600, font_display_600_end}, {font_text_400, font_text_400_end},
                 {font_text_500, font_text_500_end},       {font_text_600, font_text_600_end},
                 {font_text_650, font_text_650_end}};
    static const char *const families[LUI_FONT_COUNT] = {"Stella Display", "Stella Text 400", "Stella Text 500",
                                                         "Stella Text 600", "Stella Text 650", "monospace"};
    size_t i;
    for (i = 0; i < sizeof(faces) / sizeof(faces[0]); i++) {
        size_t size = (size_t)(faces[i].end - faces[i].start);
        int fd = (int)syscall(SYS_memfd_create, "stella-launcher-font", 1u /* MFD_CLOEXEC */);
        char path[64];
        if (fd < 0 || write(fd, faces[i].start, size) != (ssize_t)size) {
            LOG("ui: could not stage a font (%s)", strerror(errno));
            if (fd >= 0) close(fd);
            continue;
        }
        snprintf(path, sizeof(path), "/proc/self/fd/%d", fd);
        if (!FcConfigAppFontAddFile(NULL, (const FcChar8 *)path)) LOG("ui: fontconfig refused %s", path);
    }
    pango_fc_font_map_config_changed(PANGO_FC_FONT_MAP(pango_cairo_font_map_get_default()));
    /* Set the family directly: parsing "Stella Text 400" would read 400 as a size. */
    for (i = 0; i < LUI_FONT_COUNT; i++) {
        g_font_desc[i] = pango_font_description_new();
        pango_font_description_set_family_static(g_font_desc[i], families[i]);
    }
    g_pango = pango_font_map_create_context(pango_cairo_font_map_get_default());
    pango_context_set_round_glyph_positions(g_pango, FALSE);
}

/* The page's font options: the desktop's antialiasing and hinting, but glyphs at
 * fractional positions like a browser lays them out. */
static void ui_font_options(void) {
    const cairo_font_options_t *screen = gdk_screen_get_font_options(gdk_screen_get_default());
    cairo_font_options_t *options = screen ? cairo_font_options_copy(screen) : cairo_font_options_create();
    cairo_font_options_set_hint_metrics(options, CAIRO_HINT_METRICS_OFF);
    pango_cairo_context_set_font_options(g_pango, options);
    cairo_font_options_destroy(options);
}

static PangoLayout *ui_layout(const LuiTextStyle *s, const char *text, int len) {
    PangoLayout *layout = pango_layout_new(g_pango);
    PangoFontDescription *desc = pango_font_description_copy_static(g_font_desc[s->font]);
    PangoAttrList *attrs = pango_attr_list_new();
    pango_font_description_set_absolute_size(desc, s->size * PANGO_SCALE);
    pango_layout_set_font_description(layout, desc);
    pango_font_description_free(desc);
    if (s->tracking != 0) pango_attr_list_insert(attrs, pango_attr_letter_spacing_new((int)(s->tracking * PANGO_SCALE + (s->tracking < 0 ? -0.5f : 0.5f))));
    if (s->tabular) pango_attr_list_insert(attrs, pango_attr_font_features_new("tnum"));
    pango_layout_set_attributes(layout, attrs);
    pango_attr_list_unref(attrs);
    pango_layout_set_text(layout, text, len);
    return layout;
}

static void cr_color(cairo_t *cr, LuiColor c) { cairo_set_source_rgba(cr, c.r, c.g, c.b, c.a); }

static void cr_round_rect(cairo_t *cr, float x, float y, float w, float h, float r) {
    if (r > w / 2) r = w / 2;
    if (r > h / 2) r = h / 2;
    if (r <= 0) {
        cairo_rectangle(cr, x, y, w, h);
        return;
    }
    cairo_new_sub_path(cr);
    cairo_arc(cr, x + w - r, y + r, r, -G_PI / 2, 0);
    cairo_arc(cr, x + w - r, y + h - r, r, 0, G_PI / 2);
    cairo_arc(cr, x + r, y + h - r, r, G_PI / 2, G_PI);
    cairo_arc(cr, x + r, y + r, r, G_PI, 3 * G_PI / 2);
    cairo_close_path(cr);
}

static void cr_path(cairo_t *cr, const LuiPathOp *ops, int count) {
    int i;
    cairo_new_path(cr);
    for (i = 0; i < count; i++) {
        const LuiPathOp *o = &ops[i];
        switch (o->verb) {
        case LUI_PATH_MOVE: cairo_move_to(cr, o->x, o->y); break;
        case LUI_PATH_LINE: cairo_line_to(cr, o->x, o->y); break;
        case LUI_PATH_CUBIC: cairo_curve_to(cr, o->x1, o->y1, o->x2, o->y2, o->x, o->y); break;
        case LUI_PATH_CLOSE: cairo_close_path(cr); break;
        }
    }
}

static void p_fill_rect(void *ctx, float x, float y, float w, float h, float radius, LuiColor c) {
    cairo_t *cr = ctx;
    if (c.a <= 0 || w <= 0 || h <= 0) return;
    cr_round_rect(cr, x, y, w, h, radius);
    cr_color(cr, c);
    cairo_fill(cr);
}

static void p_stroke_rect(void *ctx, float x, float y, float w, float h, float radius, float width, LuiColor c) {
    cairo_t *cr = ctx;
    if (c.a <= 0) return;
    cr_round_rect(cr, x, y, w, h, radius);
    cr_color(cr, c);
    cairo_set_line_width(cr, width);
    cairo_stroke(cr);
}

static void p_fill_path(void *ctx, const LuiPathOp *ops, int count, const LuiPaint *paint) {
    cairo_t *cr = ctx;
    cairo_pattern_t *pattern = NULL;
    int i;
    cr_path(cr, ops, count);
    cairo_set_fill_rule(cr, CAIRO_FILL_RULE_WINDING);
    if (paint->kind == LUI_PAINT_SOLID) {
        cr_color(cr, paint->color);
    } else {
        pattern = paint->kind == LUI_PAINT_LINEAR
                      ? cairo_pattern_create_linear(paint->x1, paint->y1, paint->x2, paint->y2)
                      : cairo_pattern_create_radial(paint->x1, paint->y1, 0, paint->x1, paint->y1, paint->r);
        for (i = 0; i < paint->stop_count; i++) {
            LuiColor c = paint->stops[i].color;
            cairo_pattern_add_color_stop_rgba(pattern, paint->stops[i].offset, c.r, c.g, c.b, c.a);
        }
        cairo_set_source(cr, pattern);
    }
    cairo_fill(cr);
    if (pattern) cairo_pattern_destroy(pattern);
}

static void p_stroke_path(void *ctx, const LuiPathOp *ops, int count, float width, LuiColor c) {
    cairo_t *cr = ctx;
    if (c.a <= 0) return;
    cr_path(cr, ops, count);
    cr_color(cr, c);
    cairo_set_line_width(cr, width);
    cairo_set_line_cap(cr, CAIRO_LINE_CAP_ROUND);
    cairo_set_line_join(cr, CAIRO_LINE_JOIN_ROUND);
    cairo_stroke(cr);
}

static void p_metrics(void *ctx, const LuiTextStyle *s, float *ascent, float *descent) {
    PangoFontDescription *desc = pango_font_description_copy_static(g_font_desc[s->font]);
    PangoFontMetrics *m;
    (void)ctx;
    pango_font_description_set_absolute_size(desc, s->size * PANGO_SCALE);
    m = pango_context_get_metrics(g_pango, desc, NULL);
    *ascent = (float)pango_font_metrics_get_ascent(m) / PANGO_SCALE;
    *descent = (float)pango_font_metrics_get_descent(m) / PANGO_SCALE;
    pango_font_metrics_unref(m);
    pango_font_description_free(desc);
}

static float p_measure(void *ctx, const LuiTextStyle *s, const char *text, int len) {
    PangoLayout *layout = ui_layout(s, text, len);
    PangoRectangle logical;
    (void)ctx;
    pango_layout_get_extents(layout, NULL, &logical);
    g_object_unref(layout);
    return (float)logical.width / PANGO_SCALE;
}

static void p_draw_text(void *ctx, const LuiTextStyle *s, float x, float y, LuiColor c, const char *text, int len) {
    cairo_t *cr = ctx;
    PangoLayout *layout = ui_layout(s, text, len);
    cr_color(cr, c);
    cairo_move_to(cr, x, y - (float)pango_layout_get_baseline(layout) / PANGO_SCALE);
    pango_cairo_show_layout(cr, layout);
    g_object_unref(layout);
}

static void p_push_clip(void *ctx, float x, float y, float w, float h) {
    cairo_t *cr = ctx;
    cairo_save(cr);
    cairo_rectangle(cr, x, y, w, h);
    cairo_clip(cr);
}

static void p_pop_clip(void *ctx) { cairo_restore((cairo_t *)ctx); }

static double ui_now(void) { return (double)g_get_monotonic_time() / 1e6; }

/* Draws a frame into cr (in window points). Returns 1 while it moves. */
static int ui_paint(cairo_t *cr) {
    LuiPainter painter = {cr,           p_fill_rect, p_stroke_rect, p_fill_path, p_stroke_path, p_metrics,
                          p_measure,    p_draw_text, p_push_clip,   p_pop_clip};
    pango_cairo_update_context(cr, g_pango);
    return lui_paint(U.lui, &painter, ui_now());
}

static int ui_tick_wanted;

static gboolean ui_tick(GtkWidget *widget, GdkFrameClock *clock, gpointer data) {
    (void)clock;
    (void)data;
    if (!ui_tick_wanted) {
        U.tick_id = 0;
        return G_SOURCE_REMOVE;
    }
    gtk_widget_queue_draw(widget);
    return G_SOURCE_CONTINUE;
}

static void ui_redraw(void) {
    if (U.area) gtk_widget_queue_draw(U.area);
}

static gboolean ui_draw(GtkWidget *widget, cairo_t *cr, gpointer data) {
    (void)data;
    ui_tick_wanted = ui_paint(cr);
    if (ui_tick_wanted && !U.tick_id) U.tick_id = gtk_widget_add_tick_callback(widget, ui_tick, NULL, NULL);
    return TRUE;
}

static void ui_render_main(void) {
    LuiState st;
    LuiChange *changes;
    size_t i, shown;
    memset(&st, 0, sizeof(st));
    g_mutex_lock(&U.lock);
    shown = U.changes.paths.count < SHOWN_CHANGES ? U.changes.paths.count : SHOWN_CHANGES;
    changes = g_new0(LuiChange, shown ? shown : 1);
    for (i = 0; i < shown; i++) {
        changes[i].path = U.changes.paths.items[i];
        changes[i].kind = U.changes.kinds.items[i];
    }
    st.phase = (LuiPhase)U.phase;
    st.status = U.status;
    st.reason = U.reason;
    st.title = U.title;
    st.version = U.version;
    st.progress = U.phase == PHASE_STARTING ? U.progress : 0;
    st.progress_to = U.phase == PHASE_STARTING ? U.progress_to : 0;
    st.offer_recovery = U.offer_recovery;
    st.can_repair = U.can_repair;
    st.has_known_good = U.has_known_good;
    st.output = (const char *const *)U.output.items;
    st.output_count = (int)U.output.count;
    st.changes = changes;
    st.change_count = (int)shown;
    st.more_changes = (int)(U.changes.paths.count - shown);
    lui_set_state(U.lui, &st, ui_now());
    g_mutex_unlock(&U.lock);
    g_free(changes);
    ui_redraw();
}

static void ui_show_settings_main(int open) {
    lui_show_settings(U.lui, open, ui_now());
    ui_redraw();
}

static void ui_present_main(void) {
    U.want_visible = 1;
    gtk_window_present(GTK_WINDOW(U.window));
}

static void ui_hide_main(void) {
    U.want_visible = 0;
    gtk_widget_hide(U.window);
}

/* The window as it is drawn now, at the display's scale, whether or not it is on screen. */
static void ui_snapshot(const char *path) {
    int scale = U.area ? gtk_widget_get_scale_factor(U.area) : 1;
    cairo_surface_t *surface = cairo_image_surface_create(CAIRO_FORMAT_RGB24, LUI_WIDTH * scale, LUI_HEIGHT * scale);
    cairo_t *cr = cairo_create(surface);
    char *dir = xstrdup(path), *slash;
    cairo_scale(cr, scale, scale);
    ui_paint(cr);
    cairo_destroy(cr);
    if ((slash = strrchr(dir, '/'))) {
        *slash = 0;
        mkdirs(dir, 0755);
    }
    if (cairo_surface_write_to_png(surface, path) == CAIRO_STATUS_SUCCESS) LOG("ui: captured %s", path);
    else LOG("ui: could not capture %s", path);
    cairo_surface_destroy(surface);
    free(dir);
}

static gboolean ui_capture_cb(gpointer data) {
    char *path = data;
    ui_snapshot(path);
    free(path);
    g_mutex_lock(&U.lock);
    U.captures--;
    g_cond_broadcast(&U.cond);
    g_mutex_unlock(&U.lock);
    return G_SOURCE_REMOVE;
}

static void ui_capture_later(const char *name, guint delay_ms) {
    g_mutex_lock(&U.lock);
    U.captures++;
    g_mutex_unlock(&U.lock);
    g_timeout_add(delay_ms, ui_capture_cb, xasprintf("%s/%s", O.capture_dir, name));
}

static gboolean tour_settings_closed(gpointer data) {
    (void)data;
    ui_show_settings_main(0);
    ui_hide_main();
    return G_SOURCE_REMOVE;
}
static gboolean tour_settings(gpointer data) {
    (void)data;
    ui_show_settings_main(1);
    ui_capture_later("settings.png", 700);
    g_timeout_add(1400, tour_settings_closed, NULL);
    return G_SOURCE_REMOVE;
}
static gboolean ui_tour_cb(gpointer data) {
    (void)data;
    ui_present_main();
    ui_capture_later("running.png", 900);
    g_timeout_add(1300, tour_settings, NULL);
    return G_SOURCE_REMOVE;
}

static void ui_command_main(Command c) {
    g_mutex_lock(&U.lock);
    if (idle_or_failed(U.phase) && U.command == CMD_NONE) {
        U.command = c;
        g_cond_broadcast(&U.cond);
    }
    g_mutex_unlock(&U.lock);
}

static void ui_close_main(void) {
    int quit;
    g_mutex_lock(&U.lock);
    quit = idle_or_failed(U.phase);
    g_mutex_unlock(&U.lock);
    if (quit) ui_command_main(CMD_QUIT);
    else ui_hide_main();
}

static void ui_reveal_main(double index) {
    char *path = NULL, *folder;
    int shown = 0;
    g_mutex_lock(&U.lock);
    if (U.phase == PHASE_CHANGED && index >= 0 && (size_t)index < U.changes.paths.count &&
        strstr(U.changes.paths.items[(size_t)index], "..") == NULL)
        path = xasprintf("%s/%s", P.app, U.changes.paths.items[(size_t)index]);
    g_mutex_unlock(&U.lock);
    if (!path) return;
    LOG("ui: show %s in the file manager", path);
    if (file_exists(path)) {
        GDBusConnection *bus = g_bus_get_sync(G_BUS_TYPE_SESSION, NULL, NULL);
        char *uri = g_filename_to_uri(path, NULL, NULL);
        if (bus && uri) {
            const char *uris[] = {uri, NULL};
            GVariant *reply = g_dbus_connection_call_sync(
                bus, "org.freedesktop.FileManager1", "/org/freedesktop/FileManager1", "org.freedesktop.FileManager1",
                "ShowItems", g_variant_new("(^ass)", uris, ""), NULL, G_DBUS_CALL_FLAGS_NONE, 3000, NULL, NULL);
            if (reply) {
                shown = 1;
                g_variant_unref(reply);
            }
        }
        g_free(uri);
        if (bus) g_object_unref(bus);
    }
    if (!shown) {
        folder = xstrdup(path);
        do {
            char *slash = strrchr(folder, '/');
            if (!slash || strlen(folder) <= strlen(P.app)) break;
            *slash = 0;
        } while (!file_exists(folder));
        {
            char *uri = g_filename_to_uri(folder, NULL, NULL);
            if (!uri || !g_app_info_launch_default_for_uri(uri, NULL, NULL)) LOG("ui: could not open %s", folder);
            g_free(uri);
        }
        free(folder);
    }
    free(path);
}

static GdkEventButton *g_press; /* the press being handled, for a window drag */

static void ui_action(const LuiAction *a) {
    switch (a->kind) {
    case LUI_ACT_START: ui_command_main(CMD_START); break;
    case LUI_ACT_REPAIR: {
        int can;
        g_mutex_lock(&U.lock);
        can = U.phase == PHASE_FAILED && U.can_repair;
        g_mutex_unlock(&U.lock);
        if (can) ui_command_main(CMD_REPAIR);
        break;
    }
    case LUI_ACT_RETURN: ui_command_main(CMD_RETURN); break;
    case LUI_ACT_ACCEPT: {
        int changed;
        g_mutex_lock(&U.lock);
        changed = U.phase == PHASE_CHANGED;
        g_mutex_unlock(&U.lock);
        if (changed) ui_command_main(CMD_ACCEPT);
        break;
    }
    case LUI_ACT_REVEAL: ui_reveal_main(a->index); break;
    case LUI_ACT_REINSTALL: ui_command_main(CMD_REINSTALL); break;
    case LUI_ACT_SHUTDOWN: {
        int running;
        g_mutex_lock(&U.lock);
        running = U.phase == PHASE_RUNNING;
        if (running) {
            U.phase = PHASE_STOPPING;
            free(U.status);
            U.status = xstrdup("Shutting down…");
        }
        g_mutex_unlock(&U.lock);
        if (running) {
            LOG("ui: shut down");
            g_shutdown = 1;
            ui_render_main();
        }
        break;
    }
    case LUI_ACT_OPEN_LOGS: {
        char *uri = g_filename_to_uri(P.logs, NULL, NULL);
        if (!uri || !g_app_info_launch_default_for_uri(uri, NULL, NULL)) LOG("ui: could not open %s", P.logs);
        g_free(uri);
        break;
    }
    case LUI_ACT_CLOSE: ui_close_main(); break;
    case LUI_ACT_DRAG:
        if (g_press)
            gtk_window_begin_move_drag(GTK_WINDOW(U.window), (int)g_press->button, (int)g_press->x_root,
                                       (int)g_press->y_root, g_press->time);
        break;
    case LUI_ACT_COPY:
        gtk_clipboard_set_text(gtk_clipboard_get(GDK_SELECTION_CLIPBOARD), lui_log_text(U.lui), -1);
        break;
    default: break;
    }
}

/* After any input: carry out what was asked, then draw what changed. */
static void ui_after_input(void) {
    LuiAction a;
    while (lui_next_action(U.lui, &a)) {
        if (a.kind != LUI_ACT_DRAG) LOG("ui: %s", lui_action_name(a.kind));
        ui_action(&a);
    }
    if (lui_dirty(U.lui)) ui_redraw();
}

static gboolean ui_motion(GtkWidget *w, GdkEventMotion *e, gpointer data) {
    (void)w, (void)data;
    lui_pointer_move(U.lui, (float)e->x, (float)e->y, ui_now());
    ui_after_input();
    return TRUE;
}

static gboolean ui_leave(GtkWidget *w, GdkEventCrossing *e, gpointer data) {
    (void)w, (void)e, (void)data;
    lui_pointer_leave(U.lui, ui_now());
    ui_after_input();
    return TRUE;
}

static gboolean ui_button(GtkWidget *w, GdkEventButton *e, gpointer data) {
    (void)data;
    if (e->button != 1 || e->type == GDK_2BUTTON_PRESS || e->type == GDK_3BUTTON_PRESS) return TRUE;
    gtk_widget_grab_focus(w);
    g_press = e;
    if (e->type == GDK_BUTTON_PRESS) lui_pointer_down(U.lui, (float)e->x, (float)e->y, ui_now());
    else lui_pointer_up(U.lui, (float)e->x, (float)e->y, ui_now());
    ui_after_input();
    g_press = NULL;
    return TRUE;
}

static gboolean ui_scroll(GtkWidget *w, GdkEventScroll *e, gpointer data) {
    double dy = 0;
    (void)w, (void)data;
    if (e->direction == GDK_SCROLL_SMOOTH) {
        double dx;
        gdk_event_get_scroll_deltas((GdkEvent *)e, &dx, &dy);
        dy *= 40;
    } else if (e->direction == GDK_SCROLL_UP) {
        dy = -40;
    } else if (e->direction == GDK_SCROLL_DOWN) {
        dy = 40;
    }
    if (dy != 0) lui_scroll(U.lui, (float)e->x, (float)e->y, (float)dy, ui_now());
    ui_after_input();
    return TRUE;
}

static gboolean ui_key(GtkWidget *w, GdkEventKey *e, gpointer data) {
    int shift = (e->state & GDK_SHIFT_MASK) != 0, ctrl = (e->state & GDK_CONTROL_MASK) != 0;
    (void)w, (void)data;
    switch (e->keyval) {
    case GDK_KEY_Return:
    case GDK_KEY_KP_Enter: lui_key(U.lui, LUI_KEY_ENTER, shift, ui_now()); break;
    case GDK_KEY_space: lui_key(U.lui, LUI_KEY_SPACE, shift, ui_now()); break;
    case GDK_KEY_Escape: lui_key(U.lui, LUI_KEY_ESCAPE, shift, ui_now()); break;
    case GDK_KEY_Tab: lui_key(U.lui, LUI_KEY_TAB, shift, ui_now()); break;
    case GDK_KEY_ISO_Left_Tab: lui_key(U.lui, LUI_KEY_TAB, 1, ui_now()); break;
    case GDK_KEY_c:
    case GDK_KEY_C:
        if (!ctrl) return FALSE;
        lui_key(U.lui, LUI_KEY_COPY, shift, ui_now());
        break;
    default: return FALSE;
    }
    ui_after_input();
    return TRUE;
}

static gboolean ui_deleted(GtkWidget *w, GdkEvent *e, gpointer data) {
    (void)w; (void)e; (void)data;
    ui_close_main();
    return TRUE;
}

static int ui_prefers_dark(void) {
    GtkSettings *settings = gtk_settings_get_default();
    GSettingsSchemaSource *source = g_settings_schema_source_get_default();
    GSettingsSchema *schema = source ? g_settings_schema_source_lookup(source, "org.gnome.desktop.interface", TRUE) : NULL;
    gboolean prefer_dark = FALSE;
    char *theme = NULL;
    int dark;
    g_object_get(settings, "gtk-application-prefer-dark-theme", &prefer_dark, "gtk-theme-name", &theme, NULL);
    const char *env_theme = getenv("GTK_THEME");
    dark = prefer_dark || (theme && g_str_has_suffix(theme, "-dark")) ||
           (env_theme && g_str_has_suffix(env_theme, ":dark"));
    if (schema && g_settings_schema_has_key(schema, "color-scheme")) {
        GSettings *gs = g_settings_new("org.gnome.desktop.interface");
        char *scheme = g_settings_get_string(gs, "color-scheme");
        if (!strcmp(scheme, "prefer-dark")) dark = 1;
        else if (!strcmp(scheme, "prefer-light")) dark = 0;
        g_free(scheme);
        g_object_unref(gs);
    }
    if (schema) g_settings_schema_unref(schema);
    g_free(theme);
    return dark;
}

/* An activation token as Wayland and X11 startup notification hand them out: printable ASCII
 * without quotes or backslashes, so it goes into JSON and a socket line as it is. */
static int valid_activation_token(const char *token) {
    size_t i, len = strlen(token);
    if (len == 0 || len >= sizeof(g_focus_token)) return 0;
    for (i = 0; i < len; i++)
        if (token[i] <= 0x20 || token[i] >= 0x7f || token[i] == '"' || token[i] == '\\') return 0;
    return 1;
}

static gboolean ui_socket_ready(gint fd, GIOCondition condition, gpointer data) {
    int client = accept4(fd, NULL, NULL, SOCK_CLOEXEC);
    (void)condition; (void)data;
    if (client >= 0) {
        struct timeval wait = {0, 300000};
        char ask = 0;
        int running, links = 0;
        char token[sizeof(g_focus_token)] = {0};
        setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &wait, sizeof(wait));
        if (read(client, &ask, 1) != 1) ask = 0;
        /* A launcher that knows tokens sends its own after 'f', ended by a newline; an older
         * one closes after the byte (end of file at once). */
        if (ask == 'f') {
            /* All of it within a second: this runs on the window's thread. */
            double deadline = now_seconds() + 1.0;
            size_t got = 0;
            char c;
            int ended = 0, too_long = 0;
            for (;;) {
                if (now_seconds() > deadline || read(client, &c, 1) != 1) { ended = 1; break; }
                if (c == '\n') break;
                if (got + 1 < sizeof(token)) token[got++] = c;
                else too_long = 1;
            }
            token[got] = 0;
            if (too_long || !valid_activation_token(token)) token[0] = 0;
            /* Then the stella:// links that launch was opened with, one a line, handed over before
             * the focus so the first goes with it (a launcher from before links sends none). */
            if (!ended) {
                char *line = malloc(OPEN_URL_MAX + 2);
                size_t len = 0;
                int taken = 0, overlong = 0;
                if (!line) abort();
                for (;;) {
                    int more = now_seconds() <= deadline && read(client, &c, 1) == 1;
                    if (more && c != '\n') {
                        if (len <= OPEN_URL_MAX) line[len++] = c;
                        else overlong = 1;
                        continue;
                    }
                    line[len] = 0;
                    if (len && !overlong && is_stella_link(line) && taken < OPEN_URL_LIMIT) {
                        open_url_queue(line);
                        links++;
                    }
                    taken++;
                    len = 0;
                    overlong = 0;
                    if (!more || taken >= OPEN_URL_LIMIT) break;
                }
                free(line);
            }
        }
        close(client);
        g_mutex_lock(&U.lock);
        running = U.phase == PHASE_RUNNING;
        g_mutex_unlock(&U.lock);
        if (links) LOG("ui: Stella was opened again with %d stella:// link%s", links, links == 1 ? "" : "s");
        if (g_finishing_setup) {
            LOG("ui: Stella was opened again while its setup finishes");
            g_reopened = 1;
        } else if (ask == 'f' && running) {
            LOG("ui: Stella was opened again; bringing it forward%s", token[0] ? " (with its activation token)" : "");
            g_mutex_lock(&g_focus_lock);
            memcpy(g_focus_token, token, sizeof(g_focus_token));
            g_atomic_int_set(&g_focus, 1);
            g_mutex_unlock(&g_focus_lock);
            if (g_focus_wake >= 0) {
                /* A full counter is already readable. The pending flag owns the request. */
                while (eventfd_write(g_focus_wake, 1) < 0 && errno == EINTR) {}
            }
        } else {
            LOG("ui: another launcher asked for the window");
            ui_present_main();
        }
    }
    return G_SOURCE_CONTINUE;
}

/* In the runtime dir, named for the install root: a root's own path can be
 * longer than a socket path may be. */
static char *socket_path(void) {
    const char *runtime = getenv("XDG_RUNTIME_DIR");
    char *hash, *path;
    if (!runtime || !*runtime) return xasprintf("%s/launcher.sock", P.root);
    hash = g_compute_checksum_for_string(G_CHECKSUM_SHA256, P.root, -1);
    path = xasprintf("%s/stella-launcher-%.16s.sock", runtime, hash);
    g_free(hash);
    return path;
}

static void ui_listen(void) {
    struct sockaddr_un addr;
    char *path = socket_path();
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    if (fd >= 0 && strlen(path) < sizeof(addr.sun_path)) {
        strcpy(addr.sun_path, path);
        unlink(path);
        if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) == 0 && listen(fd, 4) == 0) {
            g_unix_fd_add(fd, G_IO_IN, ui_socket_ready, NULL);
            fd = -1;
        }
    }
    if (fd >= 0) {
        LOG("ui: could not listen on %s", path);
        close(fd);
    }
    free(path);
}

/* focus: Stella itself comes forward (a plain reopen, with the stella:// links this launch was
 * opened with); else the launcher's window. */
static void ask_running_launcher_to_show(int focus) {
    struct sockaddr_un addr;
    char *path = socket_path();
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0), connected = 0;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    if (fd >= 0 && strlen(path) < sizeof(addr.sun_path)) {
        /* A launcher that has just taken the lock listens a moment later (and one relaunching
         * itself under systemd hands the lock on): links wait for it, up to 5 seconds. */
        double deadline = now_seconds() + (focus && open_url_waiting() ? 5.0 : 0);
        strcpy(addr.sun_path, path);
        for (;;) {
            if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) == 0) { connected = 1; break; }
            if (now_seconds() >= deadline) break;
            g_usleep(100000);
            close(fd);
            if ((fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0)) < 0) break;
        }
        if (connected) {
            char ask = focus ? 'f' : 'w';
            if (write(fd, &ask, 1) != 1) LOG("launcher: could not ask the running launcher (%s)", strerror(errno));
            /* This launch's activation token lets the running Stella take the focus the compositor
             * gave this launch (Wayland gives it only to the process the user started). */
            if (focus) {
                const char *token = getenv("XDG_ACTIVATION_TOKEN");
                char *url;
                int links = 0;
                if (!token || !*token) token = getenv("DESKTOP_STARTUP_ID");
                if (token && valid_activation_token(token)) {
                    char line[sizeof(g_focus_token) + 1];
                    int n = snprintf(line, sizeof(line), "%s\n", token);
                    if (n > 0 && write(fd, line, (size_t)n) != n) LOG("launcher: could not pass the activation token (%s)", strerror(errno));
                } else if (open_url_waiting() && write(fd, "\n", 1) != 1) {
                    LOG("launcher: could not ask the running launcher (%s)", strerror(errno));
                }
                /* The links follow the token's line, one a line; the running launcher reads to the end. */
                while ((url = open_url_take())) {
                    char *line = xasprintf("%s\n", url);
                    size_t n = strlen(line);
                    if (write(fd, line, n) == (ssize_t)n) links++;
                    else LOG("launcher: could not pass a stella:// link (%s)", strerror(errno));
                    free(line);
                    free(url);
                }
                if (links) LOG("launcher: handed %d stella:// link%s to the running launcher", links, links == 1 ? "" : "s");
            }
        } else if (open_url_waiting()) {
            LOG("launcher: no running launcher answered; the stella:// link is dropped");
            LOG("launcher: asked the running launcher to %s", focus ? "bring Stella forward" : "show");
        }
    }
    if (fd >= 0) close(fd);
    free(path);
}

static void ui_theme_changed(void) {
    lui_set_dark(U.lui, ui_prefers_dark());
    ui_redraw();
}

static void ui_theme_notify(GObject *object, GParamSpec *spec, gpointer data) {
    (void)object, (void)spec, (void)data;
    ui_theme_changed();
}

static void ui_scheme_changed(GSettings *settings, gchar *key, gpointer data) {
    (void)settings, (void)key, (void)data;
    ui_theme_changed();
}

static void ui_build(void) {
    GSettingsSchemaSource *source = g_settings_schema_source_get_default();
    GSettingsSchema *schema = source ? g_settings_schema_source_lookup(source, "org.gnome.desktop.interface", TRUE) : NULL;

    ui_fonts_load();
    ui_font_options();
    U.lui = lui_new(LUI_LINUX);
    lui_set_dark(U.lui, ui_prefers_dark());
    U.loaded = 1;

    U.window = gtk_window_new(GTK_WINDOW_TOPLEVEL);
    gtk_window_set_title(GTK_WINDOW(U.window), "Stella");
    gtk_window_set_default_size(GTK_WINDOW(U.window), LUI_WIDTH, LUI_HEIGHT);
    gtk_window_set_resizable(GTK_WINDOW(U.window), FALSE);
    gtk_window_set_decorated(GTK_WINDOW(U.window), FALSE);
    gtk_window_set_position(GTK_WINDOW(U.window), GTK_WIN_POS_CENTER);
    g_signal_connect(U.window, "delete-event", G_CALLBACK(ui_deleted), NULL);

    U.area = gtk_drawing_area_new();
    gtk_widget_set_size_request(U.area, LUI_WIDTH, LUI_HEIGHT);
    gtk_widget_set_can_focus(U.area, TRUE);
    gtk_widget_add_events(U.area, GDK_POINTER_MOTION_MASK | GDK_BUTTON_PRESS_MASK | GDK_BUTTON_RELEASE_MASK |
                                      GDK_LEAVE_NOTIFY_MASK | GDK_SCROLL_MASK | GDK_SMOOTH_SCROLL_MASK |
                                      GDK_KEY_PRESS_MASK);
    g_signal_connect(U.area, "draw", G_CALLBACK(ui_draw), NULL);
    g_signal_connect(U.area, "motion-notify-event", G_CALLBACK(ui_motion), NULL);
    g_signal_connect(U.area, "leave-notify-event", G_CALLBACK(ui_leave), NULL);
    g_signal_connect(U.area, "button-press-event", G_CALLBACK(ui_button), NULL);
    g_signal_connect(U.area, "button-release-event", G_CALLBACK(ui_button), NULL);
    g_signal_connect(U.area, "scroll-event", G_CALLBACK(ui_scroll), NULL);
    g_signal_connect(U.area, "key-press-event", G_CALLBACK(ui_key), NULL);
    gtk_container_add(GTK_CONTAINER(U.window), U.area);
    gtk_widget_show(U.area);
    gtk_widget_grab_focus(U.area);

    /* Follow the desktop's light / dark setting while the window lives. */
    g_signal_connect(gtk_settings_get_default(), "notify::gtk-theme-name", G_CALLBACK(ui_theme_notify), NULL);
    g_signal_connect(gtk_settings_get_default(), "notify::gtk-application-prefer-dark-theme",
                     G_CALLBACK(ui_theme_notify), NULL);
    if (schema && g_settings_schema_has_key(schema, "color-scheme")) {
        U.interface_settings = g_settings_new("org.gnome.desktop.interface");
        g_signal_connect(U.interface_settings, "changed::color-scheme", G_CALLBACK(ui_scheme_changed), NULL);
    }
    if (schema) g_settings_schema_unref(schema);
    ui_render_main();
    ui_listen();
}

static gboolean ui_render_cb(gpointer data) { (void)data; ui_render_main(); return G_SOURCE_REMOVE; }
static gboolean ui_present_cb(gpointer data) { (void)data; ui_present_main(); return G_SOURCE_REMOVE; }
static gboolean ui_hide_cb(gpointer data) { (void)data; ui_hide_main(); return G_SOURCE_REMOVE; }

static void ui_show(void) { if (g_ui) g_idle_add(ui_present_cb, NULL); }
static void ui_hide(void) { if (g_ui) g_idle_add(ui_hide_cb, NULL); }

static void ui_set(Phase phase, const char *status) {
    g_mutex_lock(&U.lock);
    U.phase = phase;
    free(U.status);
    U.status = xstrdup(status ? status : "");
    if (phase != PHASE_FAILED) {
        free(U.reason);
        U.reason = NULL;
    }
    if (!idle_or_failed(phase)) U.command = CMD_NONE;
    if (phase != PHASE_STARTING) U.progress = U.progress_to = 0;
    g_mutex_unlock(&U.lock);
    if (g_ui) g_idle_add(ui_render_cb, NULL);
}

static void ui_step(const char *status, double from, double to) {
    g_mutex_lock(&U.lock);
    U.progress = from;
    U.progress_to = to;
    g_mutex_unlock(&U.lock);
    ui_set(PHASE_STARTING, status);
}

static void progress_show(const char *status, double from, double to) {
    LOG("progress: %s", status);
    ui_step(status, from, to);
    if (!g_ui) return;
    g_idle_add(ui_present_cb, NULL);
    if (O.capture_dir && !U.captured_starting) {
        U.captured_starting = 1;
        g_mutex_lock(&U.lock);
        U.captures++;
        g_mutex_unlock(&U.lock);
        g_timeout_add(600, ui_capture_cb, xasprintf("%s/starting.png", O.capture_dir));
    }
}

static void ui_fail(const char *reason, const StrList *output, const char *title, int can_repair) {
    int known_good = has_known_good();
    size_t i;
    g_mutex_lock(&U.lock);
    U.phase = PHASE_FAILED;
    free(U.title);
    U.title = xstrdup(title ? title : "");
    U.can_repair = can_repair;
    U.offer_recovery = !g_unmet && !g_net_failure;
    free(U.status);
    U.status = xstrdup("");
    free(U.reason);
    U.reason = xstrdup(reason);
    sl_free(&U.output);
    for (i = 0; i < output->count; i++) sl_push(&U.output, output->items[i]);
    U.has_known_good = known_good;
    g_mutex_unlock(&U.lock);
    if (g_ui) {
        g_idle_add(ui_render_cb, NULL);
        g_idle_add(ui_present_cb, NULL);
    }
}

static void ui_changes(const OutsideChanges *changes) {
    int known_good = has_known_good();
    size_t i;
    g_mutex_lock(&U.lock);
    U.phase = PHASE_CHANGED;
    free(U.status);
    U.status = xstrdup("");
    free(U.reason);
    U.reason = NULL;
    outside_free(&U.changes);
    for (i = 0; i < changes->paths.count; i++) {
        sl_push(&U.changes.paths, changes->paths.items[i]);
        sl_push(&U.changes.kinds, changes->kinds.items[i]);
    }
    U.has_known_good = known_good;
    g_mutex_unlock(&U.lock);
    if (g_ui) {
        g_idle_add(ui_render_cb, NULL);
        g_idle_add(ui_present_cb, NULL);
    }
}

static void ui_refresh_version(void) {
    char *head = g_git && file_exists(P.app) ? GIT("rev-parse", "--short=7", "HEAD") : NULL;
    int known_good = has_known_good();
    g_mutex_lock(&U.lock);
    free(U.version);
    U.version = head ? head : xstrdup("");
    U.has_known_good = known_good;
    g_mutex_unlock(&U.lock);
    if (g_ui) g_idle_add(ui_render_cb, NULL);
}

static Command ui_wait_command(void) {
    Command c;
    g_mutex_lock(&U.lock);
    while (U.command == CMD_NONE) g_cond_wait(&U.cond, &U.lock);
    c = U.command;
    U.command = CMD_NONE;
    g_mutex_unlock(&U.lock);
    return c;
}

static void ui_wait_loaded(void) {
    gint64 deadline = g_get_monotonic_time() + 20 * G_TIME_SPAN_SECOND;
    g_mutex_lock(&U.lock);
    while (!U.loaded && g_cond_wait_until(&U.cond, &U.lock, deadline)) {}
    g_mutex_unlock(&U.lock);
}

static void ui_wait_captures(void) {
    gint64 deadline = g_get_monotonic_time() + 10 * G_TIME_SPAN_SECOND;
    g_mutex_lock(&U.lock);
    while (U.captures > 0 && g_cond_wait_until(&U.cond, &U.lock, deadline)) {}
    g_mutex_unlock(&U.lock);
}

static void ui_capture(const char *name, guint delay_ms) {
    if (!g_ui || !O.capture_dir) return;
    g_mutex_lock(&U.lock);
    U.captures++;
    g_mutex_unlock(&U.lock);
    g_timeout_add(delay_ms, ui_capture_cb, xasprintf("%s/%s", O.capture_dir, name));
    ui_wait_captures();
}

static char *g_bun_bin;
static char *g_bun_version;
static const char *g_rtkit_state;
static char *g_rttime_note;

static StrList base_environment(void) {
    StrList env = {0};
    const char *stripped[] = {"STELLA_LAUNCHER_KEY_FILE", "STELLA_LAUNCHER_ROOT", "ELECTRON_RUN_AS_NODE",
                              "STELLA_V2_DEV_DATA_DIR", "STELLA_APP_DIR", "STELLA_RUNTIME_STATE_DIR",
                              "STELLA_DEV_RESTART_REQUEST_FILE", "STELLA_DEV_USER_QUIT_REQUEST_FILE",
                              "STELLA_ELECTRON_DEV_RUNNER_PID", "STELLA_ELECTRON_READY_FILE", "NODE_OPTIONS",
                              "STELLA_LAUNCHER_RTTIME_RELAUNCHED",
                              "STELLA_LAUNCHER_ENGINE", "STELLA_LAUNCHER_ENGINE_BIN", "STELLA_RUNE_ROOT", "STELLA_RUNE_BUN",
                              "STELLA_RUNE_SERVICES",
                              NULL};
    const char *harness[] = {"STELLA_DEV_HARNESS", "STELLA_DEV_HARNESS_STORAGE_KEY", "STELLA_V2_DEV_USER_DATA_DIR",
                             "STELLA_REMOTE_DEBUG_PORT", "STELLA_DEV_HARNESS_SESSION_TOKEN", NULL};
    const char *key_file = getenv("STELLA_LAUNCHER_KEY_FILE");
    int uses_test_key = key_file && *key_file;
    const char *existing;
    char **e;
    size_t i;
    for (e = environ; *e; e++) sl_push(&env, *e);
    for (i = 0; stripped[i]; i++) env_unset(&env, stripped[i]);
    if (!(P.isolated && uses_test_key))
        for (i = 0; harness[i]; i++) env_unset(&env, harness[i]);
    if (P.isolated) env_unset(&env, "STELLA_DATA_DIR");
    if (!env_get(&env, "STELLA_RELEASES_URL")) env_set(&env, "STELLA_RELEASES_URL", RELEASES_URL);
    existing = env_get(&env, "PATH");
    {
        char *path;
        const char *rest = existing && *existing ? existing : "/usr/local/bin:/usr/bin:/bin";
        if (g_bun_bin) {
            char *dir = xstrdup(g_bun_bin), *slash = strrchr(dir, '/');
            if (slash) *slash = 0;
            path = xasprintf("%s:%s", dir, rest);
            free(dir);
        } else {
            path = xstrdup(rest);
        }
        env_set(&env, "PATH", path);
        free(path);
    }
    return env;
}

/* Stella runs from a first install's app bundle this session: git and the
 * packages come in behind it (hydrate_main). */
static int g_bundle_stage;

static const char *upstream_branch(void);
static const char *followable_upstream_branch(void);

static StrList electron_environment(void) {
    StrList env = base_environment();
    env_set(&env, "STELLA_LAUNCHER", "1");
    env_set(&env, "VITE_STELLA_BACKEND_URL", backend_url());
    env_set(&env, "STELLA_LAUNCHER_DATA_DIR", P.root);
    char version[24];
    snprintf(version, sizeof version, "%d", LAUNCHER_VERSION);
    env_set(&env, "STELLA_LAUNCHER_VERSION", version);
    env_set(&env, "STELLA_LAUNCHER_PUBLISHED", LAUNCHER_PUBLISHED ? "1" : "0");
    env_set(&env, "STELLA_LAUNCHER_STARTUP_INFO", "1");
    /* Moves onto a staged launcher itself before every start (update_before_restart):
     * main's Electron versions hand over for launchers without this. */
    env_set(&env, "STELLA_LAUNCHER_HANDOVER", "1");
    /* Answers {"op":"sign-commit"}: Stella signs where it moves before moving (moveHead), and
     * this launcher settles a move cut short before its outside-changes check. */
    env_set(&env, "STELLA_LAUNCHER_SIGN_COMMIT", "1");
    /* The branch Stella can follow here (app-source-channel.ts); Stella itself falls back to main
     * while the remote has no such branch yet. */
    if (!O.source) env_set(&env, UPSTREAM_BRANCH_ENV, followable_upstream_branch());
    env_unset(&env, "STELLA_LAUNCHER_SERVER_ID");
    env_unset(&env, "STELLA_LAUNCHER_SERVER_NAME");
    if (!O.backend && g_server) {
        env_set(&env, "STELLA_LAUNCHER_SERVER_ID", g_server->server_id);
        env_set(&env, "STELLA_LAUNCHER_SERVER_NAME", g_server->name);
    }
    if (g_bun_bin) env_set(&env, "STELLA_BUN_PATH", g_bun_bin);
    if (g_git) env_set(&env, "STELLA_GIT_BIN", g_git->bin);
    if (g_signer) env_set(&env, "STELLA_LAUNCHER_PUBKEY", g_signer->spki_base64);
    env_unset(&env, "STELLA_APP_HYDRATION");
    if (g_bundle_stage) {
        /* What needs git or the packages waits on this file (app-hydration.ts). */
        env_set(&env, "STELLA_APP_HYDRATION", P.hydration_file);
        env_set(&env, "GIT_CEILING_DIRECTORIES", P.root);
    }
    env_set(&env, "CHROME_DESKTOP", "stella.desktop");
    env_unset(&env, "STELLA_LAUNCHER_RTKIT");
    env_unset(&env, "STELLA_LAUNCHER_RTTIME");
    if (g_rtkit_state) env_set(&env, "STELLA_LAUNCHER_RTKIT", g_rtkit_state);
    if (g_rttime_note) env_set(&env, "STELLA_LAUNCHER_RTTIME", g_rttime_note);
    if (P.isolated) {
        env_set(&env, "STELLA_LAUNCHER_USER_DATA_DIR", P.isolated_user_data);
        env_set(&env, "STELLA_DATA_DIR", P.isolated_home);
        env_set(&env, "STELLA_V2_DEV_DATA_DIR", P.isolated_home);
    }
    return env;
}

static long long file_size(const char *path) {
    struct stat st;
    return stat(path, &st) == 0 && S_ISREG(st.st_mode) ? (long long)st.st_size : -1;
}

/* One curl of url into staging, after what staging already holds when resume_at > 0
 * (a Range request: a download cut short carries on where it stopped). 0, or -1 with
 * the error set and marked transient when it is worth waiting out. *range_refused is
 * set when the server can't continue from resume_at, so the caller starts over. */
static int curl_into(const char *url, const char *staging, long long resume_at, int *range_refused) {
    char offset[32];
    char *argv[24];
    int n = 0;
    StrList env = base_environment();
    CmdResult r;
    long status = 0;
    *range_refused = 0;
    argv[n++] = "curl"; argv[n++] = "-fsSL";
    argv[n++] = "--connect-timeout"; argv[n++] = "30";
    /* A transfer that stalls (Wi-Fi gone without a reset) ends here instead of hanging. */
    argv[n++] = "--speed-limit"; argv[n++] = "1024"; argv[n++] = "--speed-time"; argv[n++] = "60";
    argv[n++] = "-w"; argv[n++] = "%{http_code}";
    if (resume_at > 0) {
        snprintf(offset, sizeof offset, "%lld", resume_at);
        argv[n++] = "-C"; argv[n++] = offset;
    }
    argv[n++] = "-o"; argv[n++] = (char *)staging;
    argv[n++] = (char *)url;
    argv[n] = NULL;
    if (run_cmd(argv, NULL, env.items, NULL, 30 * 60, &r) != 0) {
        set_error("Stella needs curl to download its runtimes (%s).", last_error());
        sl_free(&env);
        return -1;
    }
    sl_free(&env);
    if (r.out) status = strtol(r.out, NULL, 10);
    if (r.timed_out || r.code != 0) {
        char *detail = trimmed(r.err);
        if (resume_at > 0 && (r.code == 33 || r.code == 36 || status == 416)) {
            *range_refused = 1;
            set_error("Download of %s could not resume (%s)", url, detail);
        } else {
            set_error("Download of %s failed: %s", url, *detail ? detail : r.timed_out ? "timed out" : "curl failed");
            if (r.timed_out || curl_exit_transient(r.code, status)) mark_error_transient(url);
            else if (r.code == 22 && (status == 404 || status == 410)) mark_error_missing(url);
        }
        free(detail);
        cmd_free(&r);
        return -1;
    }
    cmd_free(&r);
    return 0;
}

/* url into dest, checked against sha256. What a cut-short attempt already fetched stays in
 * dest.download and the next attempt resumes it; only a checksum that a whole fresh download
 * still fails, or a failure that isn't the network's, throws it away. */
static int download_once(const char *url, const char *dest, const char *sha256) {
    char *staging = xasprintf("%s.download", dest);
    char *actual = NULL;
    int rc = -1, fresh_tries;
    for (fresh_tries = 0; fresh_tries < 2; fresh_tries++) {
        long long have = file_size(staging);
        int range_refused = 0;
        if (have > 0) {
            free(actual);
            actual = sha256_file(staging);
            if (actual && !strcasecmp(actual, sha256)) {
                LOG("install: %s was already whole (%lld bytes)", staging, have);
                goto place;
            }
            LOG("install: resuming %s at %lld bytes", url, have);
        } else {
            unlink(staging);
            have = 0;
        }
        if (curl_into(url, staging, have, &range_refused) != 0) {
            if (range_refused) {
                LOG("install: %s; starting it over", last_error());
                unlink(staging);
                continue;
            }
            /* Kept for the next try when the network failed; anything else starts clean. */
            if (!last_error_transient()) unlink(staging);
            goto out;
        }
        free(actual);
        actual = sha256_file(staging);
        if (actual && !strcasecmp(actual, sha256)) goto place;
        unlink(staging);
        if (have > 0) {
            /* What was kept from before didn't belong with the rest: once more from the start. */
            LOG("install: %s did not check out after resuming at %lld bytes; downloading it again", url, have);
            continue;
        }
        set_error("Checksum mismatch for %s: expected %s, got %s.", url, sha256, actual ? actual : "?");
        /* Thrown away above: the next try fetches it clean. */
        mark_error_bad_content(url);
        goto out;
    }
    if (!g_error_transient) set_error("Download of %s could not complete.", url);
    goto out;
place:
    unlink(dest);
    if (rename(staging, dest) != 0) {
        set_error("Could not save %s: %s", dest, strerror(errno));
        goto out;
    }
    rc = 0;
out:
    free(actual);
    free(staging);
    return rc;
}

#define GITHUB_PREFIX "https://github.com/"

/* GitHub release downloads answer 502/504 or time out for minutes at a time,
 * so a GitHub asset is fetched from Stella's mirror of it first. One pass over the
 * sources: a network failure comes back transient for the caller to wait out
 * (net_wait), and the next pass resumes what this one fetched. */
static int download(const char *url, const char *dest, const char *sha256) {
    char *mirror = NULL, *transient_error = NULL, *transient_url = NULL;
    int transient_kind = NET_RETRY_NONE;
    const char *sources[2];
    int count = 0, i, rc = -1;
    const char *base = getenv("STELLA_LAUNCHER_MIRROR_URL");
    if (file_size(dest) > 0) {
        char *have = sha256_file(dest);
        int whole = have && !strcasecmp(have, sha256);
        free(have);
        if (whole) return 0;
    }
    if (!base || !*base) base = RELEASES_URL;
    if (strcmp(base, "off") != 0 && !strncmp(url, GITHUB_PREFIX, strlen(GITHUB_PREFIX))) {
        size_t n = strlen(base);
        mirror = xasprintf("%.*s/runtimes/github/%s", (int)(n && base[n - 1] == '/' ? n - 1 : n), base,
                           url + strlen(GITHUB_PREFIX));
    }
    if (mirror) sources[count++] = mirror;
    sources[count++] = url;
    for (i = 0; i < count; i++) {
        double started = now_seconds();
        if (download_once(sources[i], dest, sha256) == 0) {
            const char *host = strstr(sources[i], "://");
            long long size = file_size(dest);
            host = host ? host + 3 : sources[i];
            LOG("install: %s from %.*s (%lld MB, sha256 checked) in %.1fs", strrchr(dest, '/') ? strrchr(dest, '/') + 1 : dest,
                (int)strcspn(host, "/"), host, size > 0 ? size / 1000000 : 0LL, now_seconds() - started);
            rc = 0;
            goto out;
        }
        LOG("install: %s: %s%s", sources[i], last_error(),
            last_error_transient() == NET_RETRY_NETWORK ? " (network; worth waiting out)"
            : last_error_transient() >= NET_RETRY_CONTENT ? " (missing or damaged; worth trying again)" : "");
        /* The network's failure counts first: the mirror missing an asset (404) while GitHub
         * can't be reached is still the connection's to fix. */
        if (last_error_transient() == NET_RETRY_NETWORK ||
            (last_error_transient() >= NET_RETRY_CONTENT && transient_kind == NET_RETRY_NONE)) {
            free(transient_error);
            free(transient_url);
            transient_error = xstrdup(last_error());
            transient_url = xstrdup(sources[i]);
            transient_kind = last_error_transient();
        }
    }
    if (transient_kind != NET_RETRY_NONE && last_error_transient() != transient_kind) {
        set_error("%s", transient_error);
        mark_error_retry(transient_kind, transient_url);
    }
out:
    free(transient_error);
    free(transient_url);
    free(mirror);
    return rc;
}

/* ---- Waiting out the network ----
 *
 * A network failure (last_error_transient) during a first install, an update's restart or the
 * hydration behind an open Stella is waited out instead of failing: the window says "Waiting
 * for your connection…", the launcher tries again on NET_RETRY_DELAYS (the same steps as
 * Windows), and between tries a quick request to the address that failed tells it when the
 * network answers again. What a cut-short download fetched stays and resumes. It gives up,
 * back to recovery, only after a whole budget passes without any progress. */
static const unsigned NET_RETRY_DELAYS[] = {2, 5, 10, 20, 40, 60};

typedef struct {
    double budget;     /* seconds without progress before giving up */
    double since;      /* start of the current run of failures without progress (0: none yet) */
    long long bytes;   /* net_progress at the last failure */
    long entries;
    unsigned round;
    unsigned content_tries; /* NET_RETRY_CONTENT failures so far: bounded by count, not by time */
} NetWait;

/* An announced file missing or damaged this many times in a row is a real failure. */
#define NET_CONTENT_TRIES 6

static void dir_progress(const char *dir, long long *bytes, long *entries) {
    DIR *d = opendir(dir);
    struct dirent *e;
    if (!d) return;
    while ((e = readdir(d))) {
        char *path;
        long long size;
        if (e->d_name[0] == '.' && (!e->d_name[1] || (e->d_name[1] == '.' && !e->d_name[2]))) continue;
        (*entries)++;
        path = xasprintf("%s/%s", dir, e->d_name);
        size = file_size(path);
        if (size > 0) *bytes += size;
        free(path);
    }
    closedir(d);
}

/* What the install has to show for itself: downloads (whole or part), runtimes, the app folder
 * and hydration's checkout. Any change between two failures is progress. */
static void net_progress(long long *bytes, long *entries) {
    char *pack = xasprintf("%s/.git-hydrate/objects/pack", P.app), *git = xasprintf("%s/.git", P.app);
    char *modules = xasprintf("%s/node_modules", P.app);
    *bytes = 0;
    *entries = 0;
    dir_progress(P.runtimes, bytes, entries);
    dir_progress(pack, bytes, entries);
    *entries += file_exists(P.app) * 1000 + file_exists(git) * 2000 + file_exists(modules) * 4000;
    pthread_mutex_lock(&state_lock);
    *entries += S.bundle_commit ? 8000 : 0;
    pthread_mutex_unlock(&state_lock);
    free(pack);
    free(git);
    free(modules);
}

/* Whether url's server answers at all (any HTTP status will do): the network is back. */
static int net_reachable(const char *url) {
    const char *host;
    char *origin;
    int ok = 0;
    if (!url || (strncmp(url, "https://", 8) && strncmp(url, "http://", 7))) url = backend_url();
    if (strncmp(url, "https://", 8) && strncmp(url, "http://", 7)) return 1;
    host = strstr(url, "://") + 3;
    origin = xasprintf("%.*s/", (int)(host - url + strcspn(host, "/?#")), url);
    {
        char *argv[] = {"curl", "-sS", "-o", "/dev/null", "-I", "--connect-timeout", "5", "--max-time", "10",
                        origin, NULL};
        StrList env = base_environment();
        CmdResult r;
        if (run_cmd(argv, NULL, env.items, NULL, 15, &r) == 0) {
            ok = !r.timed_out && r.code == 0;
            cmd_free(&r);
        }
        sl_free(&env);
    }
    free(origin);
    return ok;
}

/* Waits out the failure just reported. 1: try now (the network answers again, or the pause
 * before fetching a damaged file again is over). 0: the budget passed without progress (the
 * network), the tries ran out (damaged content), or stop() asked to stop. The failure stays the
 * last error either way. waiting(kind) and waiting(0) bracket the wait. */
static int net_wait(NetWait *w, int (*stop)(void), void (*waiting)(int)) {
    char *error = xstrdup(last_error()), *url = g_error_url ? xstrdup(g_error_url) : NULL;
    int kind = last_error_transient();
    long long bytes;
    long entries;
    int rc = 0;
    double now = now_seconds();
    if (kind >= NET_RETRY_CONTENT) {
        size_t last = sizeof(NET_RETRY_DELAYS) / sizeof(NET_RETRY_DELAYS[0]) - 1;
        unsigned delay = NET_RETRY_DELAYS[w->content_tries < last ? w->content_tries : last];
        double until;
        if (++w->content_tries > NET_CONTENT_TRIES) {
            LOG("net: still missing or damaged after %u tries; giving up: %s", NET_CONTENT_TRIES, error);
            goto out;
        }
        if (waiting) waiting(kind);
        LOG("net: %s; fetching it again in %us (try %u of %u)", error, delay, w->content_tries, NET_CONTENT_TRIES);
        until = now_seconds() + delay;
        while (now_seconds() < until && !(stop && stop())) usleep(250000);
        rc = !(stop && stop());
        if (waiting) waiting(0);
        goto out;
    }
    net_progress(&bytes, &entries);
    if (!w->since || bytes != w->bytes || entries != w->entries) {
        if (w->since) LOG("net: progress since the last try; waiting starts over");
        w->since = now;
        w->round = 0;
        w->bytes = bytes;
        w->entries = entries;
    }
    if (now - w->since >= w->budget) {
        LOG("net: no progress for %.0fs; giving up: %s", now - w->since, error);
        goto out;
    }
    if (waiting) waiting(kind);
    for (;;) {
        size_t last = sizeof(NET_RETRY_DELAYS) / sizeof(NET_RETRY_DELAYS[0]) - 1;
        unsigned delay = NET_RETRY_DELAYS[w->round < last ? w->round : last];
        double until = now_seconds() + delay;
        w->round++;
        LOG("net: %s; waiting %us for the connection (try %u)", error, delay, w->round);
        while (now_seconds() < until && !(stop && stop())) usleep(250000);
        if (stop && stop()) {
            LOG("net: stopped waiting for the connection");
            break;
        }
        if (net_reachable(url)) {
            LOG("net: the network answers again; trying again");
            rc = 1;
            break;
        }
        if (now_seconds() - w->since >= w->budget) {
            LOG("net: no connection for %.0fs; giving up: %s", now_seconds() - w->since, error);
            break;
        }
    }
    if (waiting) waiting(0);
out:
    set_error("%s", error);
    mark_error_retry(kind, url);
    free(error);
    free(url);
    return rc;
}

/* The window while the install waits for the connection; what it said before comes back after. */
static char *g_status_before_wait;
static double g_progress_before_wait[2];

static void ui_waiting_for_connection(int kind) {
    if (kind) {
        double at;
        g_mutex_lock(&U.lock);
        free(g_status_before_wait);
        g_status_before_wait = xstrdup(U.phase == PHASE_STARTING && U.status ? U.status : "");
        g_progress_before_wait[0] = U.progress;
        g_progress_before_wait[1] = U.progress_to;
        at = U.progress;
        g_mutex_unlock(&U.lock);
        /* The bar stays where it is (it never moves back): nothing is coming in. Only a network
         * failure is the connection's; a file that came back damaged or missing is said as such. */
        progress_show(kind == NET_RETRY_NETWORK   ? "Waiting for your connection…"
                      : kind == NET_RETRY_MISSING ? "Download not available yet. Trying again…"
                                                  : "The download was damaged. Trying again…",
                      at, at);
    } else {
        ui_step(g_status_before_wait && *g_status_before_wait ? g_status_before_wait : "Starting Stella…",
                g_progress_before_wait[0], g_progress_before_wait[1]);
    }
}

static int extract_zip(const char *archive, const char *dir) {
    StrList env = base_environment();
    CmdResult r;
    int ok = 0;
    char *unzip_argv[] = {"unzip", "-q", "-o", (char *)archive, "-d", (char *)dir, NULL};
    char *bsdtar_argv[] = {"bsdtar", "-xf", (char *)archive, "-C", (char *)dir, NULL};
    char *py_argv[] = {"python3", "-c", "import sys,zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])",
                       (char *)archive, (char *)dir, NULL};
    char **tries[] = {unzip_argv, bsdtar_argv, py_argv};
    size_t i;
    mkdirs(dir, 0755);
    for (i = 0; i < 3 && !ok; i++) {
        char *found = which(tries[i][0]);
        if (!found) continue;
        free(found);
        if (run_cmd(tries[i], NULL, env.items, NULL, 600, &r) == 0) {
            ok = r.code == 0;
            if (!ok) LOG("install: %s failed: %s", tries[i][0], r.err);
            cmd_free(&r);
        }
    }
    sl_free(&env);
    if (!ok) set_error("Could not unpack %s (Stella needs unzip, bsdtar or python3).", archive);
    return ok ? 0 : -1;
}

/* Downloads Bun <version> into runtimes/bun-<version>/bun. Also run on a
 * thread while the app source clones (bun_prefetch), so nothing here may
 * touch the UI. */
static int install_bun(const char *version, const char *url, const char *sha, const char *member) {
    char *dir = xasprintf("%s/bun-%s", P.runtimes, version);
    char *bin = xasprintf("%s/bun", dir);
    char *archive = xasprintf("%s/bun-%s.zip", P.runtimes, version);
    char *staging = xasprintf("%s/.bun-%s.partial", P.runtimes, version);
    char *member_path = NULL;
    int rc = -1;
    LOG("install: downloading bun %s from %s", version, url);
    mkdirs(P.runtimes, 0755);
    if (download(url, archive, sha) != 0) goto out;
    remove_tree(staging);
    if (extract_zip(archive, staging) != 0) goto out;
    member_path = xasprintf("%s/%s", staging, member ? member : "bun");
    mkdirs(dir, 0755);
    unlink(bin);
    if (rename(member_path, bin) != 0) {
        set_error("Bun's archive has no %s.", member ? member : "bun");
        goto out;
    }
    chmod(bin, 0755);
    remove_tree(staging);
    LOG("install: bun %s ready", version);
    rc = 0;
out:
    unlink(archive);
    free(member_path); free(archive); free(staging); free(dir); free(bin);
    return rc;
}

/* The launcher's own Bun pin is almost always the one the app source asks
 * for, so a first install fetches it while git clones. */
static pthread_t g_bun_prefetch;
static int g_bun_prefetching;

static void *bun_prefetch_main(void *arg) {
    size_t i;
    const char *key = platform_key();
    (void)arg;
    for (i = 0; i < sizeof(BUN_ASSETS) / sizeof(BUN_ASSETS[0]); i++)
        if (!strcmp(BUN_ASSETS[i].key, key)) {
            if (install_bun(BUN_VERSION, BUN_ASSETS[i].url, BUN_ASSETS[i].sha256, BUN_ASSETS[i].member) != 0)
                LOG("install: early bun download failed (%s); trying again after the clone", last_error());
            break;
        }
    return NULL;
}

static void start_bun_prefetch(void) {
    char *bin;
    if (O.local_bun || g_bun_prefetching) return;
    bin = xasprintf("%s/bun-%s/bun", P.runtimes, BUN_VERSION);
    if (!is_executable(bin) && pthread_create(&g_bun_prefetch, NULL, bun_prefetch_main, NULL) == 0)
        g_bun_prefetching = 1;
    free(bin);
}

static void join_bun_prefetch(void) {
    if (!g_bun_prefetching) return;
    pthread_join(g_bun_prefetch, NULL);
    g_bun_prefetching = 0;
}

static int ensure_bun(void) {
    const char *key = platform_key();
    const char *version = BUN_VERSION, *url = NULL, *sha = NULL, *member = NULL;
    char *manifest_path = xasprintf("%s/packages/desktop/launcher.json", P.app);
    char *manifest = read_file(manifest_path, NULL);
    mj_value *json = manifest ? mj_parse(manifest, strlen(manifest)) : NULL;
    char *dir = NULL, *bin = NULL;
    size_t i;
    int rc = -1;
    free(manifest_path);
    for (i = 0; i < sizeof(BUN_ASSETS) / sizeof(BUN_ASSETS[0]); i++)
        if (!strcmp(BUN_ASSETS[i].key, key)) {
            url = BUN_ASSETS[i].url; sha = BUN_ASSETS[i].sha256; member = BUN_ASSETS[i].member;
        }
    if (json) {
        const mj_value *bun = mj_get(json, "bun");
        const mj_value *asset = mj_get(mj_get(bun, "assets"), key);
        const char *v = mj_get_string(bun, "version");
        if (v && mj_get_string(asset, "url") && mj_get_string(asset, "sha256")) {
            version = v;
            url = mj_get_string(asset, "url");
            sha = mj_get_string(asset, "sha256");
            member = mj_get_string(asset, "member");
        }
    }

    if (O.local_bun) {
        char *argv[] = {O.local_bun, "--version", NULL};
        StrList env = base_environment();
        CmdResult r;
        char *local_version;
        if (run_cmd(argv, NULL, env.items, NULL, 60, &r) != 0 || r.code != 0) {
            set_error("%s is not a working bun.", O.local_bun);
            sl_free(&env);
            goto out;
        }
        sl_free(&env);
        local_version = trimmed(r.out);
        cmd_free(&r);
        dir = xasprintf("%s/bun-%s", P.runtimes, local_version);
        bin = xasprintf("%s/bun", dir);
        if (!is_executable(bin)) {
            char resolved[PATH_MAX];
            mkdirs(dir, 0755);
            if (copy_file(realpath(O.local_bun, resolved) ? resolved : O.local_bun, bin, 0755) != 0) {
                set_error("could not copy %s", O.local_bun);
                free(local_version);
                goto out;
            }
            LOG("install: adopted local bun %s from %s", local_version, O.local_bun);
        }
        free(g_bun_bin); g_bun_bin = xstrdup(bin);
        free(g_bun_version); g_bun_version = local_version;
        rc = 0;
        goto out;
    }

    join_bun_prefetch();
    dir = xasprintf("%s/bun-%s", P.runtimes, version);
    bin = xasprintf("%s/bun", dir);
    if (!is_executable(bin)) {
        if (!url || !sha) { set_error("No Bun %s for %s.", version, key); goto out; }
        progress_show("Getting things ready…", 0.30, 0.40);
        if (install_bun(version, url, sha, member) != 0) goto out;
    }
    free(g_bun_bin); g_bun_bin = xstrdup(bin);
    free(g_bun_version); g_bun_version = xstrdup(version);
    rc = 0;
out:
    mj_free(json);
    free(dir);
    free(bin);
    return rc;
}

static char *g_engine_bin;
static char *g_engine_version;

static const char *engine_platform_key(void) {
    return strcmp(platform_key(), "linux-x64-baseline") ? platform_key() : "linux-x64";
}

/* Whether this source can run on the Rune engine here: it has the Rune app and
 * its launcher.json pins a stella-engine build for this platform. Sources from
 * before Rune, and platforms without a published engine, start Electron. */
static int engine_available(void) {
    char *host = xasprintf("%s/packages/desktop-rune/host/main.tsx", P.app);
    char *manifest_path = xasprintf("%s/packages/desktop/launcher.json", P.app);
    char *manifest = file_exists(host) ? read_file(manifest_path, NULL) : NULL;
    mj_value *json = manifest ? mj_parse(manifest, strlen(manifest)) : NULL;
    const mj_value *engine = mj_get(json, "stellaEngine");
    const mj_value *asset = mj_get(mj_get(engine, "assets"), engine_platform_key());
    int ok = mj_get_string(engine, "version") && mj_get_string(asset, "url") && mj_get_string(asset, "sha256");
    mj_free(json);
    free(manifest);
    free(manifest_path);
    free(host);
    return ok;
}

/* Whether the dynamic linker would find a library, without loading it into the
 * launcher: the linker's cache, LD_LIBRARY_PATH, then the usual folders. */
static int library_installed(const char *soname) {
    static const char *const dirs[] = {"/usr/lib", "/usr/lib64", "/lib", "/lib64", "/usr/local/lib",
#if defined(__x86_64__)
                                       "/usr/lib/x86_64-linux-gnu", "/lib/x86_64-linux-gnu",
#elif defined(__aarch64__)
                                       "/usr/lib/aarch64-linux-gnu", "/lib/aarch64-linux-gnu",
#endif
                                       NULL};
    size_t name_len = strlen(soname) + 1, i;
    char *paths, *dir, *save = NULL;
    int found = 0;
    FILE *f = fopen("/etc/ld.so.cache", "rb");
    if (f) {
        long size = fseek(f, 0, SEEK_END) == 0 ? ftell(f) : -1;
        char *cache = size > 0 ? malloc((size_t)size) : NULL;
        rewind(f);
        /* the cache's string table holds each soname with its NUL */
        if (cache && fread(cache, 1, (size_t)size, f) == (size_t)size)
            found = memmem(cache, (size_t)size, soname, name_len) != NULL;
        free(cache);
        fclose(f);
        if (found) return 1;
    }
    paths = xstrdup(getenv("LD_LIBRARY_PATH") ? getenv("LD_LIBRARY_PATH") : "");
    for (dir = strtok_r(paths, ":", &save); dir && !found; dir = strtok_r(NULL, ":", &save)) {
        char *path = xasprintf("%s/%s", dir, soname);
        found = file_exists(path);
        free(path);
    }
    free(paths);
    for (i = 0; dirs[i] && !found; i++) {
        char *path = xasprintf("%s/%s", dirs[i], soname);
        found = file_exists(path);
        free(path);
    }
    return found;
}

/* The Rune engine links WebKitGTK 4.1 for the web pages it shows, which the
 * launcher no longer needs itself: a system without it keeps Electron until it
 * is installed. Electron carries its own. */
static int g_libraries_known = -1;
static int engine_libraries_present(void) {
    int known = g_libraries_known;
    if (known >= 0) return known;
    if (!library_installed("libwebkit2gtk-4.1.so.0") || !library_installed("libjavascriptcoregtk-4.1.so.0")) {
        LOG("launcher: WebKitGTK 4.1 is not installed, and Stella's engine needs it "
            "(install webkit2gtk-4.1 or libwebkit2gtk-4.1-0)");
        return g_libraries_known = 0;
    }
    return g_libraries_known = 1;
}

/* The engine draws through Wayland only: an X11 session keeps Electron.
 * libwayland finds the compositor from WAYLAND_DISPLAY, a socket name in
 * XDG_RUNTIME_DIR or an absolute path. */
static int wayland_session(void) {
    static int known = -1;
    const char *name = getenv("WAYLAND_DISPLAY"), *runtime = getenv("XDG_RUNTIME_DIR");
    char *path;
    struct stat st;
    if (known >= 0) return known;
    if (!name || !*name) {
        LOG("launcher: this is not a Wayland session (WAYLAND_DISPLAY is unset), and Stella's engine needs one");
        return known = 0;
    }
    path = name[0] == '/' ? xstrdup(name) : xasprintf("%s/%s", runtime && *runtime ? runtime : "", name);
    known = stat(path, &st) == 0 && S_ISSOCK(st.st_mode);
    if (!known) LOG("launcher: the Wayland display %s is not there, and Stella's engine needs it", path);
    free(path);
    return known;
}

/* A source without the Electron app (its entry packages/desktop/electron/start.mjs
 * is gone) and with the Rune app starts only on the Rune engine: nothing else
 * can run it, whatever the session or the flags say. */
static int source_is_rune_only(void) {
    char *electron = xasprintf("%s/packages/desktop/electron/start.mjs", P.app);
    char *host = xasprintf("%s/packages/desktop-rune/host/main.tsx", P.app);
    int only = !file_exists(electron) && file_exists(host);
    free(electron);
    free(host);
    return only;
}

/* For a Rune-only source, why it can't start here (and set_error says so), or 0
 * when it can. Called before anything is started, so the person sees what to
 * install instead of a version that falls back to an Electron it doesn't have. */
static int rune_only_unmet(void) {
    g_unmet = 0;
    if (!source_is_rune_only()) return 0;
    /* Try again looks again: the libraries may have been installed meanwhile. */
    g_libraries_known = -1;
    /* The window shows two short lines; what to do in detail goes under Details (the lines after
     * the first). */
    if (O.engine && strcmp(O.engine, "rune")) {
        set_error("This version of Stella runs only on its own engine.\n--engine %s is not available.", O.engine);
        return g_unmet = 1;
    }
    if (O.engine_bin) return 0;
    if (!engine_available()) {
        set_error("This version of Stella has no engine for this computer.\nNo engine is published for %s.",
                  engine_platform_key());
        return g_unmet = 1;
    }
    if (!wayland_session()) {
        set_error("Stella needs a Wayland session. Sign out and pick one, like GNOME or KDE Plasma.\n"
                  "This session is X11 (WAYLAND_DISPLAY is not set), and Stella draws through Wayland.\n"
                  "Most desktops offer a Wayland session on the sign-in screen: GNOME, KDE Plasma, Hyprland, Sway.");
        return g_unmet = 1;
    }
    if (!engine_libraries_present()) {
        set_error("Stella needs WebKitGTK 4.1. Install it, then try again.\n"
                  "Arch, Fedora: webkit2gtk-4.1\n"
                  "Debian, Ubuntu: libwebkit2gtk-4.1-0");
        return g_unmet = 1;
    }
    return 0;
}

/* Decided once per computer: Rune wherever this computer can run it (an engine published for it, a
 * Wayland session and WebKitGTK 4.1), and always for a source without Electron. Elsewhere main's last
 * version runs on Electron, a frozen tier. --engine and the environment choose by hand. */
static int engine_requested(void) {
    static int electron_logged;
    if (source_is_rune_only()) return 1;
    if (O.engine) return !strcmp(O.engine, "rune");
    if (O.engine_bin) return 1;
    if (engine_available() && wayland_session() && engine_libraries_present()) return 1;
    if (!electron_logged) LOG("launcher: this computer can't run stella-engine; Stella runs on Electron here");
    electron_logged = 1;
    return 0;
}
static int install_engine_asset(const char *version, const char *url, const char *sha, const char *member, int show_progress);

/* launcher.json "stellaEngine": {"version", "assets": {<platform>: {"url", "sha256", "member"?}}};
 * an asset without "member" is the bare binary, one with it is a zip holding it.
 * Also run on a thread while dependencies install (engine_prefetch), with
 * show_progress 0, so nothing here may touch the UI then. */
static int install_engine(int show_progress) {
    const char *key = engine_platform_key();
    char *manifest_path = xasprintf("%s/packages/desktop/launcher.json", P.app);
    char *manifest = read_file(manifest_path, NULL);
    mj_value *json = manifest ? mj_parse(manifest, strlen(manifest)) : NULL;
    const mj_value *engine = mj_get(json, "stellaEngine");
    const mj_value *asset = mj_get(mj_get(engine, "assets"), key);
    const char *version = mj_get_string(engine, "version");
    const char *url = mj_get_string(asset, "url"), *sha = mj_get_string(asset, "sha256");
    const char *member = mj_get_string(asset, "member");
    char *host = xasprintf("%s/packages/desktop-rune/host/main.tsx", P.app);
    int rc = -1;
    free(manifest_path);
    free(manifest);
    if (!file_exists(host)) {
        set_error("This version of Stella has no Rune app (%s is missing).", host);
        goto out;
    }
    if (O.engine_bin) {
        if (!is_executable(O.engine_bin)) { set_error("%s is not an executable stella-engine.", O.engine_bin); goto out; }
        free(g_engine_bin); g_engine_bin = xstrdup(O.engine_bin);
        free(g_engine_version); g_engine_version = xstrdup("local");
        rc = 0;
        goto out;
    }
    if (!version || !url || !sha) {
        set_error("This version of Stella has no Rune engine for %s.", key);
        goto out;
    }
    rc = install_engine_asset(version, url, sha, member, show_progress);
out:
    mj_free(json);
    free(host);
    return rc;
}

/* Downloads (unless it is already there) and, with show_progress, selects one stella-engine build. */
static int install_engine_asset(const char *version, const char *url, const char *sha, const char *member, int show_progress) {
    char *dir = xasprintf("%s/stella-engine-%s", P.runtimes, version);
    char *bin = xasprintf("%s/stella-engine", dir);
    int rc = -1;
    if (!is_executable(bin)) {
        char *download_path = xasprintf("%s/.stella-engine-%s.download", P.runtimes, version);
        if (show_progress) progress_show("Getting things ready…", 0.30, 0.40);
        LOG("install: downloading stella-engine %s from %s", version, url);
        mkdirs(dir, 0755);
        if (download(url, download_path, sha) != 0) { free(download_path); goto out; }
        if (member) {
            char *staging = xasprintf("%s/.stella-engine-%s.partial", P.runtimes, version);
            char *member_path = xasprintf("%s/%s", staging, member);
            remove_tree(staging);
            int unpacked = extract_zip(download_path, staging) == 0;
            if (!unpacked || rename(member_path, bin) != 0) {
                if (unpacked) set_error("stella-engine's archive has no %s.", member);
                free(member_path); free(staging); unlink(download_path); free(download_path);
                goto out;
            }
            remove_tree(staging);
            unlink(download_path);
            free(member_path); free(staging);
        } else if (rename(download_path, bin) != 0) {
            set_error("Could not install stella-engine: %s", strerror(errno));
            free(download_path);
            goto out;
        }
        free(download_path);
        chmod(bin, 0755);
        LOG("install: stella-engine %s ready", version);
    }
    if (show_progress) {
        free(g_engine_bin); g_engine_bin = xstrdup(bin);
        free(g_engine_version); g_engine_version = xstrdup(version);
    }
    rc = 0;
out:
    free(dir);
    free(bin);
    return rc;
}

/* A first install fetches the engine while dependencies install. It starts
 * once the cloned source is verified, since the engine's URL and checksum
 * come from that source's launcher.json, and is joined before the launch. */
static pthread_t g_engine_prefetch;
static int g_engine_prefetching;

static void *engine_prefetch_main(void *arg) {
    (void)arg;
    if (install_engine(0) != 0) LOG("install: early stella-engine download failed (%s); trying again", last_error());
    return NULL;
}

static void start_engine_prefetch(void) {
    if (O.engine_bin || g_engine_prefetching || !engine_requested()) return;
    if (pthread_create(&g_engine_prefetch, NULL, engine_prefetch_main, NULL) == 0) g_engine_prefetching = 1;
}

static void join_engine_prefetch(void) {
    if (!g_engine_prefetching) return;
    pthread_join(g_engine_prefetch, NULL);
    g_engine_prefetching = 0;
}

static int ensure_engine(void) {
    join_engine_prefetch();
    return install_engine(1);
}

/* The app bundle the backend offers a first install: bootstrap's "channels.rune.bundle", else its
 * "bundle" (main's). */
static char *g_bundle_manifest;

static int electron_forced(void);

/* The remote turned out to have no rune branch (a namespace before its first Rune release): main is
 * fetched instead. Only for the backend it was found missing on, and only for RUNE_REPROBE_SECONDS,
 * after which the next fetch asks for rune again, so a release published meanwhile is found without
 * restarting the launcher. It never changes the branch Stella is told it can follow
 * (followable_upstream_branch): Stella falls back to main on its own while rune is missing. */
#define RUNE_REPROBE_SECONDS 600.0
static pthread_mutex_t g_no_rune_lock = PTHREAD_MUTEX_INITIALIZER;
static char *g_no_rune_branch_on;
static double g_no_rune_branch_at;

static int rune_branch_missing(void) {
    int missing = 0;
    pthread_mutex_lock(&g_no_rune_lock);
    if (g_no_rune_branch_on) {
        if (!strcmp(g_no_rune_branch_on, backend_url()) && now_seconds() - g_no_rune_branch_at < RUNE_REPROBE_SECONDS) {
            missing = 1;
        } else {
            free(g_no_rune_branch_on);
            g_no_rune_branch_on = NULL;
        }
    }
    pthread_mutex_unlock(&g_no_rune_lock);
    return missing;
}

static void note_rune_branch_missing(void) {
    pthread_mutex_lock(&g_no_rune_lock);
    free(g_no_rune_branch_on);
    g_no_rune_branch_on = xstrdup(backend_url());
    g_no_rune_branch_at = now_seconds();
    pthread_mutex_unlock(&g_no_rune_lock);
}

/* Whether this install follows rune, whose versions have no Electron: only where this launcher
 * would start a version without Electron on Rune. Elsewhere (an X11 session, no WebKitGTK 4.1,
 * no engine for this computer, or Electron chosen by hand) it follows main, whose last version
 * still runs on Electron, so no update leaves it on a version that can't start here. A source
 * already without Electron keeps following rune: main has nothing newer for it. A rune version
 * that can't start here goes back to the last working version and is kept out by RETURNED_FROM_REF
 * until a newer one is published. */
static int follows_rune(void) {
    char *git_dir;
    int has_source;
    if (source_is_rune_only()) return 1;
    if (electron_forced()) return 0;
    git_dir = xasprintf("%s/.git", P.app);
    has_source = file_exists(git_dir);
    free(git_dir);
    if (has_source && !engine_available()) return 0;
    return wayland_session() && engine_libraries_present();
}

/* The branch this computer can follow: rune where Stella runs without Electron here (follows_rune),
 * else main. What Stella is told (STELLA_LAUNCHER_UPSTREAM_BRANCH), whatever the last fetch found:
 * it is a capability, not the remote's state. */
static const char *followable_upstream_branch(void) {
    return follows_rune() ? RUNE_UPSTREAM_BRANCH : LEGACY_UPSTREAM_BRANCH;
}

/* The upstream branch fetched: the followable one, except main while the remote has no rune yet
 * (rune_branch_missing). */
static const char *upstream_branch(void) {
    static const char *logged;
    const char *branch = !rune_branch_missing() && follows_rune() ? RUNE_UPSTREAM_BRANCH : LEGACY_UPSTREAM_BRANCH;
    if (branch != logged) {
        LOG("upstream: following %s", branch);
        logged = branch;
    }
    return branch;
}

/* Whether the last git failure was the remote not having the branch asked for. */
static int missing_remote_branch(void) {
    const char *e = last_error();
    return strstr(e, "couldn't find remote ref") || strstr(e, "not found in upstream") ||
           strstr(e, "Could not find remote branch") || strstr(e, "no such ref was fetched");
}

/* Falls back to main after a fetch of rune found no rune branch; 0 when there is nothing to fall back to.
 * The failure is read before upstream_branch, whose checks run git. */
static int fall_back_to_legacy_branch(void) {
    if (!missing_remote_branch() || rune_branch_missing() || strcmp(upstream_branch(), LEGACY_UPSTREAM_BRANCH) == 0)
        return 0;
    LOG("upstream: no %s branch yet at %s; fetching %s (asks again in %.0f min)", RUNE_UPSTREAM_BRANCH, backend_url(),
        LEGACY_UPSTREAM_BRANCH, RUNE_REPROBE_SECONDS / 60);
    note_rune_branch_missing();
    return 1;
}

static int bootstrap_access(char **remote, char **token) {
    char *base = xstrdup(backend_url()), *url;
    char *argv[16];
    StrList env = base_environment();
    CmdResult r;
    mj_value *json;
    const mj_value *body;
    long status = 0;
    size_t len = strlen(base);
    if (len && base[len - 1] == '/') base[len - 1] = 0;
    url = xasprintf("%s/api/app-source/bootstrap", base);
    free(base);
    argv[0] = "curl"; argv[1] = "-sS"; argv[2] = "--retry"; argv[3] = "2"; argv[4] = "-X"; argv[5] = "POST";
    argv[6] = "-H"; argv[7] = "Content-Type: application/json"; argv[8] = "-d"; argv[9] = "{}";
    argv[10] = "--connect-timeout"; argv[11] = "30"; argv[12] = "-w"; argv[13] = "\n%{http_code}";
    argv[14] = url; argv[15] = NULL;
    LOG("install: POST %s", url);
    if (run_cmd(argv, NULL, env.items, NULL, 120, &r) != 0) { sl_free(&env); free(url); return -1; }
    sl_free(&env);
    if (r.timed_out || r.code != 0) {
        char *detail = trimmed(r.err);
        set_error("Could not reach Stella's servers: %s", *detail ? detail : r.timed_out ? "timed out" : "curl failed");
        if (r.timed_out || curl_exit_transient(r.code, 0)) mark_error_transient(url);
        free(detail);
        free(url);
        cmd_free(&r);
        return -1;
    }
    {
        /* -w put the status on a line of its own after the body. */
        char *nl = r.out ? strrchr(r.out, '\n') : NULL;
        if (nl) {
            status = strtol(nl + 1, NULL, 10);
            *nl = 0;
        }
    }
    if (status != 200) {
        set_error("The app source bootstrap returned HTTP %ld.", status);
        if (http_status_transient(status)) mark_error_transient(url);
        free(url);
        cmd_free(&r);
        return -1;
    }
    free(url);
    json = mj_parse(r.out, strlen(r.out));
    cmd_free(&r);
    if (!json) { set_error("The app source bootstrap returned an unexpected body."); return -1; }
    {
        const char *manifest =
            strcmp(upstream_branch(), RUNE_UPSTREAM_BRANCH) == 0
                ? mj_get_string(mj_get(mj_get(mj_get(json, "channels"), RUNE_UPSTREAM_BRANCH), "bundle"), "manifest")
                : NULL;
        if (!manifest || !*manifest) manifest = mj_get_string(mj_get(json, "bundle"), "manifest");
        free(g_bundle_manifest);
        g_bundle_manifest = manifest && *manifest ? xstrdup(manifest) : NULL;
    }
    body = mj_get(json, "upstream");
    if (!body) body = json;
    if (!mj_get_string(body, "remote") || !mj_get_string(body, "token")) {
        set_error("The app source bootstrap response has no remote and token.");
        mj_free(json);
        return -1;
    }
    *remote = xstrdup(mj_get_string(body, "remote"));
    *token = xstrdup(mj_get_string(body, "token"));
    mj_free(json);
    return 0;
}

static int clone_source(void) {
    char *staging = xstrdup(P.app_staging);
    StrList args = {0}, extra = {0};
    char *remote = NULL, *token = NULL, *out, *head;
    int rc = -1;
    progress_show("Downloading Stella…", 0.05, 0.30);
    remove_tree(staging);
    sl_push(&args, "clone");
    sl_push(&args, "--origin");
    sl_push(&args, UPSTREAM_REMOTE_NAME);
    if (O.source) {
        remote = xstrdup(O.source);
        if (O.source_ref) { sl_push(&args, "--branch"); sl_push(&args, O.source_ref); }
    } else {
        char *header;
        if (bootstrap_access(&remote, &token) != 0) goto out;
        sl_push(&args, "--branch");
        sl_push(&args, upstream_branch());
        header = xasprintf("GIT_CONFIG_VALUE_0=Authorization: Bearer %s", token);
        sl_push(&extra, "GIT_CONFIG_COUNT=2");
        sl_push(&extra, "GIT_CONFIG_KEY_0=http.extraHeader");
        sl_push(&extra, header);
        sl_push(&extra, "GIT_CONFIG_KEY_1=protocol.version");
        sl_push(&extra, "GIT_CONFIG_VALUE_1=1");
        free(header);
    }
    sl_push(&args, remote);
    sl_push(&args, staging);
    LOG("install: cloning %s", remote);
    mkdirs(P.install_root, 0755);
    out = git_net((const char *const *)args.items, P.install_root, extra.items ? (const char *const *)extra.items : NULL,
                  remote);
    if (!out && !O.source && fall_back_to_legacy_branch()) {
        /* --branch's value is the one before the remote and the staging folder. */
        free(args.items[args.count - 3]);
        args.items[args.count - 3] = xstrdup(upstream_branch());
        remove_tree(staging);
        out = git_net((const char *const *)args.items, P.install_root,
                      extra.items ? (const char *const *)extra.items : NULL, remote);
    }
    if (!out) goto out;
    free(out);
    if (!O.source) {
        /* The clone names the branch it took; Stella and recovery read it as the published version. */
        /* The branch the clone took: --branch's value. */
        const char *taken = args.items[args.count - 3];
        if (strcmp(taken, LOCAL_BRANCH) != 0) {
            char *git_dir = xasprintf("%s/.git", staging);
            char *src = xasprintf("refs/remotes/%s/%s", UPSTREAM_REMOTE_NAME, taken);
            char *moved;
            moved = git_run((const char *const[]){"--git-dir", git_dir, "update-ref", PUBLISHED_REF, src, NULL},
                            P.install_root, NULL);
            if (moved) { free(moved); moved = git_run((const char *const[]){"--git-dir", git_dir, "branch", "-q", "-M",
                                                                             taken, LOCAL_BRANCH, NULL},
                                                       P.install_root, NULL); }
            free(git_dir);
            free(src);
            if (!moved) goto out;
            free(moved);
        }
    }
    if (rename(staging, P.app) != 0) { set_error("could not move the checkout into place: %s", strerror(errno)); goto out; }
    head = GIT("rev-parse", "HEAD");
    LOG("install: source at %s", head ? head : "?");
    free(head);
    rc = 0;
out:
    sl_free(&args);
    sl_free(&extra);
    free(remote);
    free(token);
    free(staging);
    return rc;
}

static int probe_version(const char *binary);

#define LINK_MIME "x-scheme-handler/stella"
#define DESKTOP_ID "stella.desktop"

/* Where mimeapps.list names the first handler for stella:// links ([Default Applications]):
 * 1 with *handler set (the caller frees it) when it names one; else 0, with *line_at and *line_end
 * the key's line when its value is empty and *after_header just past the section's header. */
static int mimeapps_scan(const char *text, char **handler, const char **line_at, const char **line_end,
                         const char **after_header) {
    const char *p;
    size_t key_len = strlen(LINK_MIME);
    int in_defaults = 0;
    *handler = NULL;
    *line_at = *line_end = *after_header = NULL;
    for (p = text; p && *p;) {
        const char *end = strchr(p, '\n'), *next = end ? end + 1 : p + strlen(p), *q = p;
        if (!end) end = p + strlen(p);
        while (q < end && (*q == ' ' || *q == '\t')) q++;
        if (*q == '[') {
            in_defaults = !strncmp(q, "[Default Applications]", 22);
            if (in_defaults && !*after_header) *after_header = next;
        } else if (in_defaults && !strncmp(q, LINK_MIME, key_len)) {
            const char *v = q + key_len;
            while (v < end && (*v == ' ' || *v == '\t')) v++;
            if (v < end && *v == '=') {
                const char *first = v + 1, *stop;
                while (first < end && (*first == ' ' || *first == '\t')) first++;
                stop = first;
                while (stop < end && *stop != ';' && *stop != ' ' && *stop != '\t' && *stop != '\r') stop++;
                if (stop > first) {
                    *handler = g_strndup(first, (gsize)(stop - first));
                    return 1;
                }
                *line_at = p;
                *line_end = next;
            }
        }
        p = next;
    }
    return 0;
}

/* The mimeapps.list files after the user's own, in the spec's lookup order: the desktop's own
 * lists first in each folder, then the plain one. */
static void mimeapps_lookup_paths(StrList *paths, const char *user_dir) {
    const char *current = getenv("XDG_CURRENT_DESKTOP"), *home = getenv("HOME");
    const char *config_dirs = getenv("XDG_CONFIG_DIRS"), *data_home = getenv("XDG_DATA_HOME"),
               *data_dirs = getenv("XDG_DATA_DIRS");
    StrList dirs = {0}, names = {0};
    char **split, **s;
    size_t i, j;
    sl_push(&dirs, user_dir);
    split = g_strsplit(config_dirs && *config_dirs ? config_dirs : "/etc/xdg", ":", -1);
    for (s = split; *s; s++) if (**s) sl_push(&dirs, *s);
    g_strfreev(split);
    {
        char *apps = data_home && *data_home ? xasprintf("%s/applications", data_home)
                                             : xasprintf("%s/.local/share/applications", home && *home ? home : "/tmp");
        sl_push(&dirs, apps);
        free(apps);
    }
    split = g_strsplit(data_dirs && *data_dirs ? data_dirs : "/usr/local/share:/usr/share", ":", -1);
    for (s = split; *s; s++) {
        if (**s) {
            char *apps = xasprintf("%s/applications", *s);
            sl_push(&dirs, apps);
            free(apps);
        }
    }
    g_strfreev(split);
    split = g_strsplit(current ? current : "", ":", -1);
    for (s = split; *s; s++) {
        if (**s) {
            char *lower = g_ascii_strdown(*s, -1), *name = xasprintf("%s-mimeapps.list", lower);
            sl_push(&names, name);
            free(name);
            g_free(lower);
        }
    }
    g_strfreev(split);
    sl_push(&names, "mimeapps.list");
    for (i = 0; i < dirs.count; i++) {
        for (j = 0; j < names.count; j++) {
            char *path;
            /* The user's own mimeapps.list is the one this reads and changes. */
            if (i == 0 && j == names.count - 1) continue;
            path = xasprintf("%s/%s", dirs.items[i], names.items[j]);
            sl_push(paths, path);
            free(path);
        }
    }
    sl_free(&dirs);
    sl_free(&names);
}

/* Makes this install's desktop entry the handler for stella:// links in the user's
 * mimeapps.list (what xdg-open, GIO and browsers ask), unless a mimeapps.list already names
 * one: what another install of Stella (a package, a development build) or the user set stays. */
static void register_link_handler(void) {
    const char *config = getenv("XDG_CONFIG_HOME"), *home = getenv("HOME");
    char *dir = config && *config ? xstrdup(config) : xasprintf("%s/.config", home && *home ? home : "/tmp");
    char *path = xasprintf("%s/mimeapps.list", dir), *target = NULL, *text = NULL, *out = NULL, *handler = NULL;
    const char *line_at, *line_end, *after_header, *named_in = NULL;
    size_t len = 0, i;
    struct stat st;
    mode_t mode = 0644;
    StrList others = {0};
    /* A mimeapps.list kept elsewhere (dotfiles) and linked here: the file it names changes. */
    if (lstat(path, &st) == 0 && S_ISLNK(st.st_mode)) {
        target = realpath(path, NULL);
        if (!target) {
            LOG("install: %s links to a file that can't be opened (%s); not registering stella:// links", path,
                strerror(errno));
            goto out;
        }
    }
    text = read_file(target ? target : path, &len);
    if (!text && errno != ENOENT) {
        LOG("install: %s can't be read (%s); not registering stella:// links", path, strerror(errno));
        goto out;
    }
    if (text && strlen(text) != len) {
        LOG("install: %s isn't text; not registering stella:// links", path);
        goto out;
    }
    if (mimeapps_scan(text, &handler, &line_at, &line_end, &after_header)) {
        named_in = path;
    } else {
        mimeapps_lookup_paths(&others, dir);
        for (i = 0; i < others.count && !handler; i++) {
            char *other = read_file(others.items[i], NULL);
            const char *a, *b, *c;
            if (other && mimeapps_scan(other, &handler, &a, &b, &c)) named_in = others.items[i];
            free(other);
        }
    }
    if (handler) {
        if (strcmp(handler, DESKTOP_ID) != 0)
            LOG("install: stella:// links open %s (%s), which isn't this install; leaving it", handler, named_in);
        goto out;
    }
    if (line_at) {
        /* An empty default: this entry takes its place. */
        out = xasprintf("%.*s" LINK_MIME "=" DESKTOP_ID "\n%s", (int)(line_at - text), text, line_end);
    } else if (after_header) {
        /* A header on the file's last line, without its newline. */
        int newline = after_header == text + len && len && text[len - 1] != '\n';
        out = xasprintf("%.*s%s" LINK_MIME "=" DESKTOP_ID "\n%s", (int)(after_header - text), text,
                        newline ? "\n" : "", after_header);
    } else {
        int newline = len && text[len - 1] != '\n';
        out = xasprintf("%s%s%s[Default Applications]\n" LINK_MIME "=" DESKTOP_ID "\n", text ? text : "",
                        newline ? "\n" : "", len ? "\n" : "");
    }
    if (text && stat(target ? target : path, &st) == 0) mode = st.st_mode & 07777;
    if (!text) mkdirs(dir, 0755);
    if (write_file_atomic(target ? target : path, out, strlen(out), mode) == 0)
        LOG("install: stella:// links open %s (%s)", DESKTOP_ID, target ? target : path);
    else
        LOG("install: could not register stella:// links in %s: %s", target ? target : path, strerror(errno));
out:
    sl_free(&others);
    g_free(handler);
    free(out);
    free(target);
    free(text);
    free(path);
    free(dir);
}

/* The launcher's path as the program in an Exec key: bare unless it has a character the Desktop
 * Entry spec reserves. xdg-open's own lookup (every desktop without its own opener: Hyprland,
 * Sway, i3) takes the key's first word as written, quotes and all, so a quoted path there is a
 * program it can't find and stella:// links go to the browser instead. */
static char *desktop_exec_program(const char *path) {
    const char *p;
    char *out = malloc(strlen(path) * 4 + 3), *o = out;
    int quote = 0;
    if (!out) abort();
    for (p = path; *p; p++)
        if (strchr(" \t\n\"'\\><~|&;$*?#()`", *p)) quote = 1;
    if (quote) *o++ = '"';
    for (p = path; *p; p++) {
        if (*p == '%') *o++ = '%';
        /* Escaped for the quoting (a backslash), then that backslash again as a string value. */
        else if (quote && (*p == '"' || *p == '`' || *p == '$')) { *o++ = '\\'; *o++ = '\\'; }
        else if (quote && *p == '\\') { *o++ = '\\'; *o++ = '\\'; *o++ = '\\'; }
        *o++ = *p;
    }
    if (quote) *o++ = '"';
    *o = 0;
    return out;
}

static void install_desktop_entry(void) {
    char self[PATH_MAX], *installed, *apps, *entry_path, *entry, *old_entry, *older_entry, *icon_src, *icon, *existing;
    char *program;
    const char *xdg = getenv("XDG_DATA_HOME"), *packaged = getenv("STELLA_LAUNCHER_PACKAGED");
    ssize_t n = readlink("/proc/self/exe", self, sizeof(self) - 1);
    if (n <= 0) return;
    self[n] = 0;
    mkdirs(P.bin_dir, 0755);
    installed = xasprintf("%s/stella-launcher", P.bin_dir);
    if (g_trial_fd < 0 && !g_trial_confirming && strcmp(self, installed) != 0 &&
        (!file_exists(installed) || probe_version(installed) <= LAUNCHER_VERSION)) {
        if (copy_file(self, installed, 0755) == 0) LOG("install: copied the launcher to %s", installed);
        else LOG("install: could not copy the launcher to %s", installed);
    }
    icon_src = xasprintf("%s/packages/desktop/build/icon.png", P.app);
    icon = xasprintf("%s/stella.png", P.root);
    apps = xdg && *xdg ? xasprintf("%s/applications", xdg)
                       : xasprintf("%s/.local/share/applications", getenv("HOME") ? getenv("HOME") : "/tmp");
    mkdirs(apps, 0755);
    entry_path = xasprintf("%s/" DESKTOP_ID, apps);
    /* The entries before this one (without the recovery action, then without stella:// links):
     * a packaged install removes any of them. */
    older_entry = xasprintf(
        "[Desktop Entry]\n"
        "Type=Application\n"
        "Name=Stella\n"
        "Comment=Your personal AI assistant\n"
        "Exec=\"%s\"\n"
        "Icon=%s\n"
        "Terminal=false\n"
        "Categories=Utility;\n"
        "StartupWMClass=Stella\n"
        "StartupNotify=true\n",
        installed, icon);
    old_entry = xasprintf("%s"
                          "Actions=recovery;\n"
                          "\n"
                          "[Desktop Action recovery]\n"
                          "Name=Open the launcher (recovery)\n"
                          "Exec=\"%s\" --recovery\n",
                          older_entry, installed);
    /* %u: a stella:// link the entry is opened with (MimeType) comes as the launcher's argument. */
    program = desktop_exec_program(installed);
    entry = xasprintf(
        "[Desktop Entry]\n"
        "Type=Application\n"
        "Name=Stella\n"
        "Comment=Your personal AI assistant\n"
        "Exec=%s %%u\n"
        "Icon=%s\n"
        "Terminal=false\n"
        "Categories=Utility;\n"
        "MimeType=" LINK_MIME ";\n"
        "StartupWMClass=Stella\n"
        "StartupNotify=true\n"
        "Actions=recovery;\n"
        "\n"
        "[Desktop Action recovery]\n"
        "Name=Open the launcher (recovery)\n"
        "Exec=%s --recovery\n",
        program, icon, program);
    free(program);
    existing = read_file(entry_path, NULL);
    if (packaged && *packaged && strcmp(packaged, "0") != 0) {
        if (existing &&
            (strcmp(existing, entry) == 0 || strcmp(existing, old_entry) == 0 || strcmp(existing, older_entry) == 0) &&
            unlink(entry_path) == 0)
            LOG("install: packaged; removed %s", entry_path);
    } else {
        int entry_ok = existing && strcmp(existing, entry) == 0;
        if (file_exists(icon_src)) copy_file(icon_src, icon, 0644);
        if (!entry_ok) {
            if (write_file_atomic(entry_path, entry, strlen(entry), 0644) == 0) {
                entry_ok = 1;
                char *argv[] = {"update-desktop-database", "-q", apps, NULL};
                CmdResult r;
                LOG("install: wrote %s", entry_path);
                /* The MIME cache in that folder, where there is the tool for it (GIO reads the
                 * entries themselves; xdg-mime falls back to the cache). */
                if (run_cmd(argv, NULL, environ, NULL, 10, &r) == 0 && (r.timed_out || r.code != 0))
                    LOG("install: update-desktop-database exited %d", r.code);
                cmd_free(&r);
            }
        }
        /* Only for this entry as written: a default naming a missing or older entry opens nothing. */
        if (entry_ok) register_link_handler();
    }
    free(existing);
    free(entry);
    free(old_entry);
    free(older_entry);
    free(entry_path);
    free(apps);
    free(icon);
    free(icon_src);
    free(installed);
}

/* The cache says which bun.lock node_modules was installed for. It goes,
 * durably, before anything changes node_modules or when the lock moves. */
static void forget_deps(void) {
    pthread_mutex_lock(&state_lock);
    free(S.bun_lock_hash);
    S.bun_lock_hash = NULL;
    free(S.prepared_head);
    S.prepared_head = NULL;
    pthread_mutex_unlock(&state_lock);
    state_save();
}

static void forget_deps_if_lock_moved(void) {
    char *lock = xasprintf("%s/bun.lock", P.app);
    char *actual = sha256_file(lock);
    free(lock);
    if (S.bun_lock_hash && (!actual || strcmp(actual, S.bun_lock_hash) != 0)) {
        LOG("prepare: bun.lock moved, so the installed dependencies no longer count");
        forget_deps();
    }
    free(actual);
}

/* ---- Packages a put-back still owes ----
 * <checkout's own git dir>/stella-deps-repair.json (app-source-service.ts DEPS_REPAIR_FILE; the
 * Kernel's rollback writes it too) says node_modules may not hold what HEAD's manifests ask for: an
 * apply arms it before it installs anything, and it stays until the move is kept on those packages
 * or a full install at HEAD succeeds. bun.lock need not move for that (a put-back to the same
 * version, an install cut short), so the lock hash the state remembers says nothing about it:
 * while the record is there, the launcher installs before Stella starts, and Stella's own settle
 * never gets the chance when a package its start needs is the one missing. Per worktree
 * (--absolute-git-dir, never the common dir): node_modules belongs to one checkout. */
#define DEPS_REPAIR_FILE "stella-deps-repair.json"

typedef struct {
    int owed;
    char *path;   /* NULL: where it is couldn't be told, so it is owed and never cleared here */
    char *record; /* its bytes as read; NULL when it couldn't be read */
    size_t len;
    char *why;
} DepsDebt;

static void deps_debt_free(DepsDebt *d) {
    free(d->path);
    free(d->record);
    free(d->why);
    memset(d, 0, sizeof(*d));
}

/* 1 with its bytes, 0 when there is no such file, -1 when it is there but can't be read (errno):
 * a read error is never taken for the end of the file. */
static int read_record(const char *path, char **out, size_t *len_out) {
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    size_t len = 0, cap = 4096;
    char *buf;
    *out = NULL;
    *len_out = 0;
    if (fd < 0) return errno == ENOENT ? 0 : -1;
    buf = malloc(cap + 1);
    if (!buf) abort();
    for (;;) {
        ssize_t n;
        if (len == cap) {
            cap *= 2;
            buf = realloc(buf, cap + 1);
            if (!buf) abort();
        }
        n = read(fd, buf + len, cap - len);
        if (n < 0 && errno == EINTR) continue;
        if (n < 0) {
            int saved = errno;
            close(fd);
            free(buf);
            errno = saved;
            return -1;
        }
        if (n == 0) break;
        len += (size_t)n;
    }
    close(fd);
    buf[len] = 0;
    *out = buf;
    *len_out = len;
    return 1;
}

/* A record a launcher took aside to judge it (deps_debt_discharge) and stopped before it removed or
 * put it back: owed until judged again, so it goes back first (never over a record at the path). */
static int deps_debt_recover_claims(const char *dir) {
    DIR *dh = opendir(dir);
    struct dirent *e;
    size_t n = strlen(DEPS_REPAIR_FILE ".launcher-");
    int stuck = 0;
    if (!dh) return 0;
    while ((e = readdir(dh))) {
        char *claimed, *path;
        if (strncmp(e->d_name, DEPS_REPAIR_FILE ".launcher-", n) != 0) continue;
        claimed = xasprintf("%s/%s", dir, e->d_name);
        path = xasprintf("%s/%s", dir, DEPS_REPAIR_FILE);
        if (link(claimed, path) == 0 || errno == EEXIST) {
            unlink(claimed);
            LOG("prepare: put back the packages owed record an earlier start left aside");
        } else if (rename(claimed, path) == 0) {
            LOG("prepare: put back the packages owed record an earlier start left aside");
        } else {
            LOG("prepare: could not put %s back: %s", claimed, strerror(errno));
            stuck = 1;
        }
        free(claimed);
        free(path);
    }
    closedir(dh);
    return stuck;
}

/* Reads the record. Anything but a record known to be absent counts as owed. */
static void deps_debt_read(DepsDebt *d) {
    char *dotgit = xasprintf("%s/.git", P.app), *dir;
    int got;
    memset(d, 0, sizeof(*d));
    if (!file_exists(dotgit)) {
        /* Not a checkout yet (hydration places .git last): nothing an apply could owe. */
        free(dotgit);
        return;
    }
    free(dotgit);
    dir = GIT("rev-parse", "--absolute-git-dir");
    if (!dir || dir[0] != '/') {
        free(dir);
        d->owed = 1;
        d->why = xstrdup("its git dir can't be found");
        return;
    }
    if (deps_debt_recover_claims(dir)) {
        /* Still aside: owed, and nothing here may clear it. */
        free(dir);
        d->owed = 1;
        d->why = xstrdup("a record left aside can't be put back");
        return;
    }
    d->path = xasprintf("%s/%s", dir, DEPS_REPAIR_FILE);
    free(dir);
    got = read_record(d->path, &d->record, &d->len);
    if (got == 0) return;
    d->owed = 1;
    if (got < 0) {
        d->why = xasprintf("its record can't be read: %s", strerror(errno));
        return;
    }
    {
        mj_value *json = mj_parse(d->record, d->len);
        const char *why = json ? mj_get_string(json, "why") : NULL;
        /* Half a record is still a record: what it owes is the same install. */
        d->why = xstrdup(why && *why ? why : "unknown");
        mj_free(json);
    }
}

/* After an install at `head` that succeeded. 0: the record went, or stays for Stella's settle (it
 * couldn't be told what it holds now; the packages are in either way). -1: HEAD moved or the
 * record was written again during the install, so what was installed is not what this HEAD owes
 * now: nothing may start on it.
 * The record is taken aside (an atomic rename) before it is judged, so a record written meanwhile
 * either lands after that, at its own path, and stays, or is the one taken aside, read and put back.
 * The put-back never replaces a record at the path: one there is newer still. */
static int deps_debt_discharge(DepsDebt *d, const char *head) {
    char *now_head, *claimed, *now = NULL;
    size_t now_len = 0;
    int got, same, rc = 0;
    if (!d->owed) return 0;
    if (!d->path || !d->record || !head) {
        LOG("prepare: installed, but the packages owed stay recorded for Stella (%s)", d->why);
        return 0;
    }
    now_head = GIT("rev-parse", "HEAD");
    if (!now_head) {
        LOG("prepare: HEAD can't be read after the install; the packages owed stay recorded");
        return 0;
    }
    if (strcmp(now_head, head) != 0) {
        LOG("prepare: HEAD moved from %.12s to %.12s during the install", head, now_head);
        free(now_head);
        return -1;
    }
    free(now_head);
    claimed = xasprintf("%s.launcher-%d", d->path, (int)getpid());
    if (rename(d->path, claimed) != 0) {
        if (errno != ENOENT) LOG("prepare: could not take up %s: %s; Stella installs again", d->path, strerror(errno));
        free(claimed);
        return 0;
    }
    got = read_record(claimed, &now, &now_len);
    same = got > 0 && now_len == d->len && memcmp(now, d->record, now_len) == 0;
    if (same) {
        if (unlink(claimed) != 0) LOG("prepare: could not remove %s: %s", claimed, strerror(errno));
        LOG("prepare: the packages owed (%s) are in at %.12s", d->why, head);
    } else {
        /* Put back unless a newer one is already at the path. */
        if (link(claimed, d->path) == 0 || errno == EEXIST) unlink(claimed);
        else if (rename(claimed, d->path) != 0)
            LOG("prepare: could not put %s back: %s", d->path, strerror(errno));
        if (got > 0) {
            LOG("prepare: the packages owed were recorded again during the install");
            rc = -1;
        } else {
            LOG("prepare: the packages owed record can't be read again; it stays for Stella");
        }
    }
    free(now);
    free(claimed);
    return rc;
}

/* Returns Electron's binary. With rune set (the Rune engine starts instead)
 * Electron is neither fetched nor needed, and this returns "". */
/* `quiet` is hydration's run (a thread, Stella already open from its app
 * bundle under Rune): no progress, and nothing to return but "". */
/* The packages for bun.lock (install-deps.mjs), unless the state says they are in. */
static int prepare_packages(int rune, int quiet) {
    char *lock = xasprintf("%s/bun.lock", P.app);
    char *lock_hash = sha256_file(lock);
    char *electron_pkg = xasprintf("%s/node_modules/electron/package.json", P.app);
    char *git_dir = xasprintf("%s/.git", P.app);
    char *head = NULL;
    DepsDebt debt = {0};
    int rc = -1, wanted;
    free(lock);
    if (!lock_hash) goto out;
    /* Hydration (quiet) runs beside a Stella that is already up: what it owes is its own to settle. */
    if (!quiet) deps_debt_read(&debt);
    pthread_mutex_lock(&state_lock);
    /* Rune installs leave Electron out (install-deps.mjs), so only Electron's
     * own runs reinstall for a missing Electron package: switching back to it. */
    wanted = !S.bun_lock_hash || strcmp(S.bun_lock_hash, lock_hash) != 0 || (!rune && !file_exists(electron_pkg)) ||
             debt.owed;
    pthread_mutex_unlock(&state_lock);
    if (debt.owed) {
        LOG("prepare: packages are owed (%s); installing them before Stella starts", debt.why);
        head = GIT("rev-parse", "HEAD");
    }
    if (wanted) {
        StrList env = base_environment();
        /* install-deps.mjs (newer app sources) starts bun's cache from a
         * per-platform seed and fetches Electron and the prepare-install
         * helpers alongside; older sources get a plain bun install. */
        char *install_deps = xasprintf("%s/packages/desktop/scripts/install-deps.mjs", P.app);
        int seeded = file_exists(install_deps);
        char *plain_argv[] = {g_bun_bin, "install", "--frozen-lockfile", NULL};
        char *seeded_argv[] = {g_bun_bin, install_deps, NULL};
        char **argv = seeded ? seeded_argv : plain_argv;
        CmdResult r;
        long long log_before;
        double started = now_seconds();
        if (!quiet) progress_show("Setting things up…", 0.40, 0.82);
        LOG("prepare: %s (lock %.12s)", seeded ? "install-deps.mjs" : "bun install --frozen-lockfile", lock_hash);
        env_set(&env, "STELLA_SKIP_BROWSER_HYDRATE", "1");
        env_set(&env, "STELLA_SKIP_OFFICE_HYDRATE", "1");
        /* base_environment() strips the engine choice; install-deps.mjs
         * skips Electron and its bundle for Rune. */
        if (rune) env_set(&env, "STELLA_LAUNCHER_ENGINE", "rune");
        /* Stella is already up: what install-deps holds back for its start
         * (Claude Code and Antigravity) can go now. */
        if (quiet) env_set(&env, "STELLA_APP_HYDRATION", P.hydration_file);
        /* Hydration installs beside its git checkout: until .git is in place, the
         * scripts' git (prepare-install's HEAD) must not find a repository above it. */
        if (!file_exists(git_dir)) {
            char *parent = xstrdup(P.app), *slash = strrchr(parent, '/');
            if (slash && slash != parent) *slash = 0;
            env_set(&env, "GIT_CEILING_DIRECTORIES", parent);
            free(parent);
        }
        forget_deps();
        log_before = file_size(P.install_log);
        if (log_before < 0) log_before = 0;
        if (run_cmd(argv, P.app, env.items, P.install_log, 30 * 60, &r) != 0) {
            sl_free(&env);
            free(install_deps);
            goto out;
        }
        sl_free(&env);
        free(install_deps);
        if (r.timed_out || r.code != 0) {
            char *tail = last_lines(r.err, 20);
            /* This run's own output only: the log keeps earlier runs' too. */
            long long log_after = file_size(P.install_log);
            char *logged = file_tail(P.install_log, log_after > log_before
                                                        ? (long)(log_after - log_before < 65536 ? log_after - log_before : 65536)
                                                        : 0);
            if (r.timed_out) set_error("bun install timed out after 30 minutes:\n%s", tail);
            else set_error("bun install failed (exit %d):\n%s", r.code, tail);
            /* The packages come from the network too: one it cut off is waited out like a download. */
            if (!r.timed_out && output_transient(logged)) mark_error_transient(NULL);
            free(logged);
            free(tail);
            cmd_free(&r);
            goto out;
        }
        cmd_free(&r);
        LOG("prepare: bun install finished in %ds", (int)(now_seconds() - started));
        pthread_mutex_lock(&state_lock);
        free(S.bun_lock_hash);
        S.bun_lock_hash = xstrdup(lock_hash);
        pthread_mutex_unlock(&state_lock);
        state_save();
        /* A full install at HEAD: what was owed is in. A failed one (above) keeps the record
         * and HEAD for the next start, Stella's settle, or Return. One another writer overtook
         * starts nothing on packages from before it: the next start installs again. */
        if (deps_debt_discharge(&debt, head) != 0) {
            forget_deps();
            set_error("Stella's files changed while it was setting up. Start it again to finish.");
            goto out;
        }
    }
    rc = 0;
out:
    deps_debt_free(&debt);
    free(head);
    free(lock_hash);
    free(electron_pkg);
    free(git_dir);
    return rc;
}

static char *prepare_with(int rune, int quiet) {
    char *script = xasprintf("%s/packages/desktop/scripts/prepare-install.mjs", P.app);
    char *electron = xasprintf("%s/node_modules/electron/dist/electron", P.app);
    char *head = NULL, *result = NULL;
    if (prepare_packages(rune, quiet) != 0) goto out;

    head = GIT("rev-parse", "HEAD");
    if (!head) goto out;
    if ((!S.prepared_head || strcmp(S.prepared_head, head) != 0) && file_exists(script)) {
        StrList env = base_environment();
        char *argv[] = {g_bun_bin, script, NULL};
        double timeout = env_seconds("STELLA_LAUNCHER_PREPARE_TIMEOUT_SECONDS", 10 * 60);
        CmdResult r;
        if (!quiet) progress_show("Finishing up…", 0.82, 0.94);
        LOG("prepare: prepare-install.mjs for %.12s", head);
        if (run_cmd(argv, P.app, env.items, P.install_log, timeout, &r) == 0 && !r.timed_out && r.code == 0) {
            pthread_mutex_lock(&state_lock);
            free(S.prepared_head);
            S.prepared_head = xstrdup(head);
            pthread_mutex_unlock(&state_lock);
            state_save();
        } else {
            char *tail = last_lines(r.err ? r.err : "", 10);
            if (r.timed_out) LOG("prepare: prepare-install.mjs incomplete (timed out after %ds):\n%s", (int)timeout, tail);
            else LOG("prepare: prepare-install.mjs incomplete (exit %d):\n%s", r.code, tail);
            free(tail);
        }
        cmd_free(&r);
        sl_free(&env);
    }

    if (rune || quiet) {
        result = xstrdup("");
        goto out;
    }
    if (!is_executable(electron)) {
        /* Dependencies installed for Rune have no Electron binary; fetch it
         * now that Electron starts instead. */
        char *ensure = xasprintf("%s/packages/desktop/scripts/ensure-electron-binary.mjs", P.app);
        if (file_exists(ensure)) {
            StrList env = base_environment();
            char *argv[] = {g_bun_bin, ensure, NULL};
            CmdResult r;
            progress_show("Getting things ready…", 0.90, 0.96);
            LOG("prepare: Electron is missing; running ensure-electron-binary.mjs");
            if (run_cmd(argv, P.app, env.items, P.install_log, 10 * 60, &r) == 0) cmd_free(&r);
            sl_free(&env);
        }
        free(ensure);
    }
    if (!is_executable(electron)) {
        set_error("Electron is not installed (missing %s).", electron);
        goto out;
    }
    result = xstrdup(electron);
out:
    free(head);
    free(script);
    free(electron);
    return result;
}

typedef struct {
    pid_t pid;
    int chan;
    int out;
    FILE *log;
    char *lines[OUTPUT_LINES];
    int line_count, line_start;
    char *partial;
    size_t partial_len;
    char *chan_buf;
    size_t chan_len;
    int reaped;
    int status;
    double kill_at;
    int engine;
    long log_unchecked;
} Electron;

static Electron *volatile g_current;

static void output_push_line(Electron *e, const char *line, size_t len) {
    int idx;
    char *copy = malloc(len + 1);
    memcpy(copy, line, len);
    copy[len] = 0;
    if (e->line_count < OUTPUT_LINES) {
        idx = (e->line_start + e->line_count) % OUTPUT_LINES;
        e->line_count++;
    } else {
        idx = e->line_start;
        free(e->lines[idx]);
        e->line_start = (e->line_start + 1) % OUTPUT_LINES;
    }
    e->lines[idx] = copy;
}

static void output_append(Electron *e, const char *data, size_t n) {
    size_t i, start = 0;
    if (e->log) {
        fwrite(data, 1, n, e->log);
        fflush(e->log);
        e->log_unchecked += (long)n;
        if (e->log_unchecked >= LOG_CHECK_EVERY) {
            e->log_unchecked = 0;
            log_trim(P.electron_log);
        }
    }
    for (i = 0; i < n; i++) {
        if (data[i] != '\n') continue;
        append_buf(&e->partial, &e->partial_len, data + start, i - start);
        output_push_line(e, e->partial ? e->partial : "", e->partial_len);
        free(e->partial);
        e->partial = NULL;
        e->partial_len = 0;
        start = i + 1;
    }
    if (start < n) append_buf(&e->partial, &e->partial_len, data + start, n - start);
}

static StrList output_last_lines(Electron *e) {
    StrList out = {0};
    int i, total = e->line_count + (e->partial_len ? 1 : 0), skip = total > OUTPUT_LINES ? total - OUTPUT_LINES : 0;
    for (i = 0; i < e->line_count; i++) {
        if (skip > 0) { skip--; continue; }
        sl_push(&out, e->lines[(e->line_start + i) % OUTPUT_LINES]);
    }
    if (e->partial_len) sl_push(&out, e->partial);
    return out;
}

static int sandbox_usable(const char *electron) {
    /* Chromium's sandbox needs unprivileged user namespaces or a setuid
     * chrome-sandbox; without either (or as root) Electron must run with
     * --no-sandbox or it refuses to start. */
    char *helper;
    struct stat st;
    pid_t pid;
    int status = 0, setuid_ok;
    if (geteuid() == 0) return 0;
    helper = xasprintf("%s", electron);
    {
        char *slash = strrchr(helper, '/');
        if (slash) { *slash = 0; }
    }
    {
        char *path = xasprintf("%s/chrome-sandbox", helper);
        setuid_ok = stat(path, &st) == 0 && st.st_uid == 0 && (st.st_mode & S_ISUID);
        free(path);
    }
    free(helper);
    if (setuid_ok) return 1;
    pid = fork();
    if (pid == 0) {
        char map[64];
        int fd, len;
        uid_t uid = getuid();
        if (unshare(CLONE_NEWUSER) != 0) _exit(1);
        len = snprintf(map, sizeof(map), "0 %u 1\n", (unsigned)uid);
        fd = open("/proc/self/uid_map", O_WRONLY);
        if (fd < 0 || write(fd, map, (size_t)len) != len) _exit(1);
        _exit(0);
    }
    if (pid < 0) return 0;
    while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
    return WIFEXITED(status) && WEXITSTATUS(status) == 0;
}

static Electron *electron_spawn(const char *executable, char **err) {
    Electron *e = calloc(1, sizeof(*e));
    int pair[2], outp[2], child_chan, rc;
    posix_spawn_file_actions_t fa;
    posix_spawnattr_t attr;
    sigset_t none, all;
    StrList argv = {0}, env = electron_environment();
    char *stamp, *link = NULL;

    e->chan = e->out = -1;
    log_trim(P.electron_log);
    e->log = fopen(P.electron_log, "a");
    stamp = iso_now();
    {
        char *header = xasprintf("\n===== launch %s =====\n", stamp);
        output_append(e, header, strlen(header));
        free(header);
    }
    free(stamp);
    if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, pair) != 0 || pipe2(outp, O_CLOEXEC) != 0) {
        *err = xasprintf("socketpair failed: %s", strerror(errno));
        sl_free(&env);
        free(e);
        return NULL;
    }
    /* Keep the child's end above 3 so dup2 onto 3 is never a no-op (which would leave CLOEXEC set). */
    child_chan = fcntl(pair[1], F_DUPFD_CLOEXEC, 10);
    close(pair[1]);
    e->chan = pair[0];

    sl_push(&argv, executable);
    if (g_engine_bin && !strcmp(executable, g_engine_bin)) {
        char *rune_root = xasprintf("%s/packages/desktop-rune", P.app);
        e->engine = 1;
        env_set(&env, "STELLA_LAUNCHER_ENGINE", "rune");
        env_set(&env, "STELLA_RUNE_SERVICES", "1");
        env_set(&env, "STELLA_RUNE_ROOT", rune_root);
        env_unset(&env, "BUN_RUNTIME_TRANSPILER_CACHE_PATH");
        env_set(&env, "MIMALLOC_PURGE_DELAY", "0");
        if (g_bun_bin) env_set(&env, "STELLA_RUNE_BUN", g_bun_bin);
        free(rune_root);
    } else {
        sl_push(&argv, P.app);
        if (!sandbox_usable(executable)) {
            LOG("supervisor: no usable Chromium sandbox here; starting Electron with --no-sandbox");
            sl_push(&argv, "--no-sandbox");
        }
    }
    /* A stella:// link waiting for Stella goes with this start: the engine passes its arguments
     * to Stella (and hands launch links to on_open_url), Electron reads its own. */
    if ((link = open_url_take())) sl_push(&argv, link);

    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_addopen(&fa, 0, "/dev/null", O_RDONLY, 0);
    posix_spawn_file_actions_adddup2(&fa, outp[1], 1);
    posix_spawn_file_actions_adddup2(&fa, outp[1], 2);
    posix_spawn_file_actions_adddup2(&fa, child_chan, 3);
    posix_spawn_file_actions_addchdir_np(&fa, P.app);
    posix_spawnattr_init(&attr);
    sigemptyset(&none);
    sigfillset(&all);
    posix_spawnattr_setsigmask(&attr, &none);
    posix_spawnattr_setsigdefault(&attr, &all);
    posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF);
    rc = posix_spawn(&e->pid, executable, &fa, &attr, argv.items, env.items);
    posix_spawn_file_actions_destroy(&fa);
    posix_spawnattr_destroy(&attr);
    close(outp[1]);
    close(child_chan);
    sl_free(&argv);
    sl_free(&env);
    if (link) {
        if (rc == 0) {
            LOG("supervisor: a stella:// link goes with this start");
            free(link);
        } else {
            open_url_requeue(link);
        }
    }
    if (rc != 0) {
        *err = xasprintf("posix_spawn %s: %s", executable, strerror(rc));
        close(outp[0]);
        close(e->chan);
        if (e->log) fclose(e->log);
        free(e);
        return NULL;
    }
    e->out = outp[0];
    LOG("supervisor: spawned %s pid %d", g_engine_bin && !strcmp(executable, g_engine_bin) ? "stella-engine" : "Electron",
        (int)e->pid);
    return e;
}

/* 0 once the whole line is written. */
static int electron_send(Electron *e, const char *json_line) {
    size_t len = strlen(json_line), off = 0;
    if (e->chan < 0) return -1;
    while (off < len) {
        ssize_t w = send(e->chan, json_line + off, len - off, MSG_NOSIGNAL);
        if (w <= 0) {
            if (w < 0 && errno == EINTR) continue;
            break;
        }
        off += (size_t)w;
    }
    return off == len ? 0 : -1;
}

static void electron_terminate(Electron *e) {
    if (e->reaped) return;
    kill(e->pid, SIGTERM);
    if (e->kill_at == 0) e->kill_at = now_seconds() + 8;
}

/* Reads a process's state, parent and process group from /proc/<pid>/stat; 0 when it is gone. */
static int proc_stat(pid_t pid, char *state, pid_t *ppid, pid_t *pgrp) {
    char path[64], buf[512], *close_paren;
    long parent, group;
    FILE *f;
    size_t n;
    snprintf(path, sizeof(path), "/proc/%d/stat", (int)pid);
    f = fopen(path, "re");
    if (!f) return 0;
    n = fread(buf, 1, sizeof(buf) - 1, f);
    fclose(f);
    buf[n] = 0;
    close_paren = strrchr(buf, ')');
    if (!close_paren || sscanf(close_paren + 1, " %c %ld %ld", state, &parent, &group) != 3) return 0;
    if (ppid) *ppid = (pid_t)parent;
    if (pgrp) *pgrp = (pid_t)group;
    return 1;
}

/* Waits until pid is in one of states, or gone. */
static int wait_for_state(pid_t pid, const char *states, double seconds) {
    double until = now_seconds() + seconds;
    char state;
    do {
        if (!proc_stat(pid, &state, NULL, NULL) || strchr(states, state)) return 1;
        usleep(10 * 1000);
    } while (now_seconds() < until);
    return 0;
}

/*
 * The engine runs its TS host as the leader of a process group of its own, and only the engine
 * ends that group (TERM, a grace, then KILL). Killing the engine first would orphan a stalled host
 * with its runtime socket still open, so its group is ended here first. The engine is stopped
 * while that happens: a stopped engine can't reap the host, so the host's pid, which is also its
 * group's id, can't be reused under us. The runtime worker has a session of its own and is left to
 * notice the closed socket.
 */
static void engine_hard_stop(Electron *e) {
    char state;
    pid_t ppid, pgrp, host = 0;
    DIR *proc;
    struct dirent *entry;
    if (kill(e->pid, SIGSTOP) != 0 || !wait_for_state(e->pid, "TtZ", 1.0)) {
        LOG("supervisor: stella-engine could not be held still; its host group is left to it");
        kill(e->pid, SIGKILL);
        return;
    }
    proc = opendir("/proc");
    while (proc && (entry = readdir(proc))) {
        pid_t pid;
        if (!isdigit((unsigned char)entry->d_name[0])) continue;
        pid = (pid_t)atol(entry->d_name);
        if (proc_stat(pid, &state, &ppid, &pgrp) && ppid == e->pid && pgrp == pid) {
            host = pid;
            break;
        }
    }
    if (proc) closedir(proc);
    if (host > 0) {
        LOG("supervisor: ending stella-engine's host group %d", (int)host);
        kill(-host, SIGKILL);
        if (!wait_for_state(host, "Z", 2.0)) LOG("supervisor: host %d had not ended 2s after SIGKILL", (int)host);
    }
    kill(e->pid, SIGKILL);
}

static void electron_free(Electron *e) {
    int i;
    if (e->chan >= 0) close(e->chan);
    if (e->out >= 0) close(e->out);
    if (e->log) fclose(e->log);
    for (i = 0; i < OUTPUT_LINES; i++) free(e->lines[i]);
    free(e->partial);
    free(e->chan_buf);
    free(e);
}

typedef enum { OUT_QUIT, OUT_RELAUNCH, OUT_CRASHED, OUT_FAILED } OutcomeKind;

typedef struct {
    OutcomeKind kind;
    double since_ready;
    int teardown_forced;
    char *detail;
    char *reason;
    StrList output;
} Outcome;

enum { T_READY_TIMEOUT, T_STABLE, T_SELF_TEST_QUIT, T_QUIT_TIMEOUT, T_EXIT_GRACE, T_FOCUS, T_COUNT };

static void handle_prepared(const mj_value *msg) {
    const char *lock_hash = mj_get_string(msg, "lockHash");
    const char *head = mj_get_string(msg, "head");
    int noted = 0;
    if (lock_hash) {
        char *lock = xasprintf("%s/bun.lock", P.app);
        char *actual = sha256_file(lock);
        free(lock);
        if (actual && !strcmp(actual, lock_hash)) {
            free(S.bun_lock_hash);
            S.bun_lock_hash = xstrdup(actual);
            LOG("supervisor: Stella installed the dependencies for lock %.12s", actual);
            noted = 1;
        }
        free(actual);
    }
    if (head) {
        char *actual = GIT("rev-parse", "HEAD");
        if (actual && !strcmp(actual, head)) {
            free(S.prepared_head);
            S.prepared_head = xstrdup(actual);
            LOG("supervisor: Stella prepared %.12s", actual);
            noted = 1;
        }
        free(actual);
    }
    if (noted) state_save();
}

/* {"op":"sign"} signs HEAD (clean) after a move; {"op":"sign-commit"} signs `commit` ahead of
 * one (STELLA_LAUNCHER_SIGN_COMMIT), so HEAD is signed the moment the move lands. */
static void handle_sign(Electron *e, const mj_value *msg, int ahead) {
    const mj_value *id = mj_get(msg, "id");
    const char *commit = mj_get_string(msg, "commit");
    char id_text[64], *line, *head;
    if (id && id->type == MJ_NUMBER) {
        if (id->number == (double)(long long)id->number) snprintf(id_text, sizeof(id_text), "%lld", (long long)id->number);
        else snprintf(id_text, sizeof(id_text), "%.17g", id->number);
    } else if (id && id->type == MJ_STRING) {
        char *q = mj_quote(id->string);
        snprintf(id_text, sizeof(id_text), "%s", q);
        free(q);
    } else {
        strcpy(id_text, "null");
    }
    head = ahead ? sign_commit(commit) : sign_head(commit);
    if (head) {
        char *q = mj_quote(head);
        if (!ahead) forget_deps_if_lock_moved();
        line = xasprintf("{\"op\":\"sign-result\",\"id\":%s,\"ok\":true,\"commit\":%s}\n", id_text, q);
        free(q);
        free(head);
    } else {
        char *q = mj_quote(last_error());
        LOG("signing: refused: %s", last_error());
        line = xasprintf("{\"op\":\"sign-result\",\"id\":%s,\"ok\":false,\"error\":%s}\n", id_text, q);
        free(q);
    }
    electron_send(e, line);
    free(line);
}

static void hydrate_start(void);
static int hydration_running(void);
enum { SETUP_INSTALL, SETUP_HYDRATE, SETUP_STAGES };
static int g_install_failed;
static SetupStartup g_setup_startup;
/* Provenance only for a bundle this run took from the default published channel. */
static int g_setup_published_bundle;
static int setup_active(int stage);
static void setup_end(int stage, const char *outcome, const char *failure);
static void setup_counts_flush_later(void);
static int quit_during_setup_test(void);

static Outcome supervise(const char *electron_bin) {
    Outcome result;
    Electron *e;
    char *err = NULL, *spawned_head;
    double timers[T_COUNT] = {0};
    double ready_at = 0, now;
    char *pending_reason = NULL;
    int quit_requested = 0, announced = 0, announced_code = 0, exited = 0, links_due;
    /* Stella said its exit before ready is meant (a second launch it handed to the Stella already running). */
    int expected_exit = 0;
    /* Someone shut Stella down (the window's Shut down, or a quit signal to this launcher): that
     * ends the run however the exit goes, never a crash, a failed start or a rollback. */
    int shutdown_requested = 0;

    memset(&result, 0, sizeof(result));
    const char *child = g_engine_bin && !strcmp(electron_bin, g_engine_bin) ? "stella-engine" : "Electron";
    spawned_head = g_bundle_stage ? NULL : GIT("rev-parse", "HEAD");
    if (!spawned_head) spawned_head = xstrdup("");
    if (setup_active(SETUP_INSTALL)) {
        int published_channel = !O.source && !O.backend && !g_server;
        char *published = published_channel && !g_bundle_stage && *spawned_head
                              ? GIT("rev-parse", "--verify", PUBLISHED_REF "^{commit}") : NULL;
        const char *release = NULL;
        int rune = g_engine_bin && !strcmp(electron_bin, g_engine_bin);
        if (published_channel) {
            if (g_bundle_stage && g_setup_published_bundle) release = S.bundle_commit;
            else if (published && !strcmp(published, spawned_head)) release = spawned_head;
        }
        setup_startup_begin(&g_setup_startup, release, rune ? (release && g_engine_version ? g_engine_version : "other") : NULL);
        free(published);
    } else {
        /* Every start's ending is kept too: a version Stella goes back from carries it (return_to_known_good). */
        int rune = g_engine_bin && !strcmp(electron_bin, g_engine_bin);
        setup_startup_begin(&g_setup_startup, NULL, rune ? (g_engine_version ? g_engine_version : "other") : NULL);
    }
    setup_startup_head(&g_setup_startup, spawned_head);
    e = electron_spawn(electron_bin, &err);
    if (!e) {
        g_setup_startup.termination = "spawn-failed";
        result.kind = OUT_FAILED;
        result.reason = xasprintf("Stella could not be started: %s", err);
        free(err);
        free(spawned_head);
        return result;
    }
    if (g_setup_startup.phase) g_setup_startup.phase = "spawned";
    /* Cleared before g_current is set: a quit signal from here on is this run's. */
    g_shutdown = 0;
    g_atomic_int_set(&g_focus, 0);
    g_current = e;
    timers[T_READY_TIMEOUT] = now_seconds() + O.ready_timeout;

    while (!exited) {
        struct pollfd fds[3];
        int nfds = 0, i, wait_ms = 200;
        char buf[16384];
        pid_t w;
        if (e->chan >= 0) { fds[nfds].fd = e->chan; fds[nfds].events = POLLIN; nfds++; }
        if (e->out >= 0) { fds[nfds].fd = e->out; fds[nfds].events = POLLIN; nfds++; }
        if (g_focus_wake >= 0) { fds[nfds].fd = g_focus_wake; fds[nfds].events = POLLIN; nfds++; }
        if (poll(fds, (nfds_t)nfds, wait_ms) > 0) {
            for (i = 0; i < nfds; i++) {
                ssize_t n;
                if (!(fds[i].revents & (POLLIN | POLLHUP | POLLERR))) continue;
                if (fds[i].fd == g_focus_wake) {
                    eventfd_t count;
                    while (eventfd_read(g_focus_wake, &count) < 0 && errno == EINTR) {}
                    continue;
                }
                n = read(fds[i].fd, buf, sizeof(buf));
                if (n < 0 && (errno == EINTR || errno == EAGAIN)) continue;
                if (fds[i].fd == e->out) {
                    if (n <= 0) { close(e->out); e->out = -1; }
                    else output_append(e, buf, (size_t)n);
                    continue;
                }
                if (n <= 0) { close(e->chan); e->chan = -1; continue; }
                append_buf(&e->chan_buf, &e->chan_len, buf, (size_t)n);
                for (;;) {
                    char *nl = e->chan_buf ? memchr(e->chan_buf, '\n', e->chan_len) : NULL;
                    size_t line_len;
                    mj_value *msg;
                    const char *op;
                    if (!nl) break;
                    line_len = (size_t)(nl - e->chan_buf);
                    msg = mj_parse(e->chan_buf, line_len);
                    if (!msg) LOG("channel: ignored malformed line %.200s", e->chan_buf);
                    op = mj_get_string(msg, "op");
                    if (op && !strcmp(op, "startup")) {
                        if (!ready_at && !pending_reason && !announced)
                            setup_startup_progress(&g_setup_startup, mj_get_string(msg, "phase"));
                    } else if (op && !strcmp(op, "ready")) {
                        if (pending_reason || announced) {
                            /* Already given up on (the ready timeout, a reported failure) or on its
                             * way out: this run failed or is ending, however its ready arrives. */
                            if (ready_at == 0) LOG("supervisor: %s reported ready after this run was ended; ignored", child);
                        } else if (ready_at == 0) {
                            ready_at = now_seconds();
                            g_setup_startup.ready = 1;
                            LOG("supervisor: ready");
                            trial_confirm();
                            if (setup_active(SETUP_INSTALL)) {
                                setup_end(SETUP_INSTALL, "done", NULL);
                                setup_counts_flush_later();
                            }
                            if (g_bundle_stage) hydrate_start();
                            timers[T_STABLE] = ready_at + O.stable_seconds;
                            ui_set(PHASE_RUNNING, NULL);
                            if (O.self_test && g_ui && O.capture_dir) {
                                g_idle_add(ui_tour_cb, NULL);
                                timers[T_SELF_TEST_QUIT] = ready_at + (O.hold > 4 ? O.hold : 4);
                            } else {
                                ui_hide();
                                if (O.self_test) timers[T_SELF_TEST_QUIT] = ready_at + O.hold;
                            }
                        }
                    } else if (op && !strcmp(op, "focused")) {
                        const mj_value *focused = mj_get(msg, "focused");
                        timers[T_FOCUS] = 0;
                        /* Stella answers only once the compositor focused its window, or with
                         * focused:false when it declined (the window asked for attention) or is
                         * still drawing a window it rebuilt (pending: it takes focus once shown). */
                        if (mj_get(msg, "pending"))
                            LOG("supervisor: %s is still drawing its window; it comes forward once shown", child);
                        else if (focused && focused->type == MJ_BOOL && !focused->boolean)
                            LOG("supervisor: the window manager didn't focus %s's window; it asked for attention", child);
                    } else if (op && !strcmp(op, "sign")) {
                        handle_sign(e, msg, 0);
                    } else if (op && !strcmp(op, "sign-commit")) {
                        handle_sign(e, msg, 1);
                    } else if (op && !strcmp(op, "prepared")) {
                        handle_prepared(msg);
                    } else if (op && !strcmp(op, "exiting")) {
                        double code = 0;
                        mj_get_number(msg, "code", &code);
                        {
                            const mj_value *expected = mj_get(msg, "expected");
                            if (expected && expected->type == MJ_BOOL && expected->boolean) expected_exit = 1;
                        }
                        announced = 1;
                        announced_code = (int)code;
                        LOG("supervisor: %s is exiting with %d", child, announced_code);
                        timers[T_EXIT_GRACE] = now_seconds() + 10;
                    } else if (op && !strcmp(op, "failed")) {
                        const char *reason = mj_get_string(msg, "reason");
                        LOG("supervisor: %s reported failure: %s", child, reason ? reason : "unknown");
                        if (!pending_reason) {
                            setup_startup_progress(&g_setup_startup, "host-connected");
                            g_setup_startup.termination = "reported-failure";
                            pending_reason = xasprintf("Stella reported a problem: %s", reason ? reason : "unknown");
                            electron_terminate(e);
                        }
                    } else if (msg) {
                        LOG("supervisor: ignored message %.*s", (int)line_len, e->chan_buf);
                    }
                    mj_free(msg);
                    e->chan_len -= line_len + 1;
                    memmove(e->chan_buf, nl + 1, e->chan_len);
                }
            }
        }

        now = now_seconds();
        /* Links wait for ready (ones that arrived while Stella started, or a second one with this
         * start), then go one "focus" each. */
        links_due = ready_at && !pending_reason && !announced && !quit_requested && !g_shutdown;
        if (g_atomic_int_get(&g_focus) || (links_due && open_url_waiting())) {
            char token[sizeof(g_focus_token)], *url = links_due ? open_url_take() : NULL, *line;
            char *quoted_url = url ? mj_quote(url) : NULL;
            g_mutex_lock(&g_focus_lock);
            g_atomic_int_set(&g_focus, 0);
            memcpy(token, g_focus_token, sizeof(token));
            g_focus_token[0] = 0;
            g_mutex_unlock(&g_focus_lock);
            /* The token passed valid_activation_token: nothing in it needs quoting. */
            line = xasprintf("{\"op\":\"focus\"%s%s%s%s%s}\n", token[0] ? ",\"token\":\"" : "", token,
                             token[0] ? "\"" : "", quoted_url ? ",\"url\":" : "", quoted_url ? quoted_url : "");
            if (electron_send(e, line) == 0 || !url) {
                if (url) LOG("supervisor: a stella:// link goes to %s", child);
                free(url);
            } else {
                /* The channel closed under it: the link waits for the next start. */
                open_url_requeue(url);
            }
            free(line);
            free(quoted_url);
            /* A Stella from before "focus" doesn't answer: the window shows instead. */
            timers[T_FOCUS] = now + 1.5;
        }
        if (g_shutdown && !shutdown_requested) {
            shutdown_requested = 1;
            LOG("supervisor: %s asks Stella to quit", g_quit_signal ? "a quit signal" : "the window");
        }
        if (g_shutdown && !quit_requested) {
            quit_requested = 1;
            electron_send(e, "{\"op\":\"quit\"}\n");
            timers[T_QUIT_TIMEOUT] = now + 30;
        }
        for (i = 0; i < T_COUNT; i++) {
            if (timers[i] == 0 || now < timers[i]) continue;
            timers[i] = 0;
            switch (i) {
            case T_READY_TIMEOUT:
                if (ready_at == 0 && !pending_reason) {
                    LOG("supervisor: no ready within %ds", (int)O.ready_timeout);
                    g_setup_startup.termination = "timeout";
                    pending_reason = xasprintf("Stella didn't finish starting within %d seconds.", (int)O.ready_timeout);
                    electron_terminate(e);
                }
                break;
            case T_STABLE:
                if (!pending_reason && *spawned_head) {
                    char *out = GIT("update-ref", KNOWN_GOOD_REF, spawned_head);
                    if (out) LOG("supervisor: %ds stable; %s = %.12s", (int)O.stable_seconds, KNOWN_GOOD_REF, spawned_head);
                    else LOG("supervisor: could not mark known-good: %s", last_error());
                    free(out);
                }
                break;
            case T_SELF_TEST_QUIT:
                /* A self-test proves the whole install, hydration included. */
                if (hydration_running() && !quit_during_setup_test()) {
                    timers[T_SELF_TEST_QUIT] = now + 0.5;
                    break;
                }
                LOG("supervisor: self-test asks %s to quit", child);
                quit_requested = 1;
                electron_send(e, "{\"op\":\"quit\"}\n");
                timers[T_QUIT_TIMEOUT] = now + 30;
                break;
            case T_QUIT_TIMEOUT:
                if (!announced) {
                    LOG("supervisor: %s did not quit in time; terminating", child);
                    electron_terminate(e);
                }
                break;
            case T_EXIT_GRACE:
                LOG("supervisor: %s's teardown is still running 10s after it announced its exit; terminating", child);
                result.teardown_forced = 1;
                electron_terminate(e);
                break;
            case T_FOCUS:
                LOG("supervisor: %s didn't come forward; showing the launcher window", child);
                ui_show();
                break;
            }
        }
        if (e->kill_at && now > e->kill_at && !e->reaped) {
            if (e->engine) engine_hard_stop(e);
            else kill(e->pid, SIGKILL);
            e->kill_at = 0;
            result.teardown_forced = 1;
        }

        w = waitpid(e->pid, &e->status, WNOHANG);
        if (w == e->pid) {
            e->reaped = 1;
            exited = 1;
            if (e->out >= 0) {
                ssize_t n;
                fcntl(e->out, F_SETFL, O_NONBLOCK);
                while ((n = read(e->out, buf, sizeof(buf))) > 0 || (n < 0 && errno == EINTR))
                    if (n > 0) output_append(e, buf, (size_t)n);
                if (n < 0) LOG("supervisor: %s's output pipe is still held open by processes it started", child);
            }
        }
    }

    {
        int code = WIFEXITED(e->status) ? WEXITSTATUS(e->status) : -1;
        int sig = WIFSIGNALED(e->status) ? WTERMSIG(e->status) : 0;
        char *detail = sig ? xasprintf("signal %d", sig) : xasprintf("exit %d", code);
        StrList output = output_last_lines(e);
        LOG("supervisor: %s exited (%s)", child, detail);
        g_current = NULL;
        electron_free(e);
        result.output = output;
        result.detail = detail;
        if (pending_reason && !shutdown_requested) {
            result.kind = OUT_FAILED;
            result.reason = pending_reason;
            goto done;
        }
        if (announced && result.teardown_forced) {
            LOG("supervisor: %s's teardown did not finish; its announced exit %d stands but cleanup is incomplete", child,
                announced_code);
        }
        if (announced) {
            code = announced_code;
            sig = 0;
            setup_startup_progress(&g_setup_startup, "host-connected");
        }
        g_setup_startup.termination = sig ? setup_startup_signal(sig)
                                          : code >= 0 ? setup_startup_exit_code((unsigned long)code) : "other";
        if (shutdown_requested) {
            if (!(sig == 0 && code == 0))
                LOG("supervisor: %s didn't quit cleanly when shut down (%s); quitting anyway", child, detail);
            free(pending_reason);
            pending_reason = NULL;
            result.kind = OUT_QUIT;
            goto done;
        }
        if (sig == 0 && code == RELAUNCH_EXIT_CODE) { result.kind = OUT_RELAUNCH; goto done; }
        if (quit_requested && !(sig == 0 && code == 0)) {
            result.kind = OUT_FAILED;
            result.reason = xasprintf("Stella didn't quit cleanly when asked (%s).", detail);
            goto done;
        }
        if (sig == 0 && code == 0) {
            if (ready_at == 0 && O.self_test) {
                result.kind = OUT_FAILED;
                result.reason = xstrdup("Stella quit before it finished starting.");
            } else {
                result.kind = OUT_QUIT;
                /* Quitting before it was ready when nobody asked: a version that
                 * can't start looks like this (launcher_run heals it with
                 * recover_start_failure or a newer published version, then shows
                 * the failure). */
                if (ready_at == 0 && !quit_requested && !expected_exit)
                    result.reason = xstrdup("Stella quit before it finished starting.");
            }
            goto done;
        }
        if (ready_at == 0) {
            result.kind = OUT_FAILED;
            result.reason = xasprintf("Stella stopped before it finished starting (%s).", detail);
            goto done;
        }
        result.kind = OUT_CRASHED;
        result.since_ready = now_seconds() - ready_at;
    }
done:
    free(spawned_head);
    return result;
}

static int has_known_good(void) {
    CmdResult r;
    int ok;
    if (!g_git || !file_exists(P.app)) return 0;
    if (git_raw((const char *const[]){"rev-parse", "--verify", "--quiet", KNOWN_GOOD_REF "^{commit}", NULL}, P.app,
                NULL, &r) != 0)
        return 0;
    ok = r.code == 0;
    cmd_free(&r);
    return ok;
}

/* Reinstall: the old checkout goes aside and the next start is a first install, bundle-first
 * like any other (prepare_for_launch: a clone only where there is no bundle for this computer,
 * Electron chosen by hand or an explicit source). Not under a hydration still setting this
 * folder up: it finishes first, or stops when it is only waiting for the connection. */
static int reinstall(void) {
    while (hydration_running()) {
        if (g_hydrate_waiting) g_hydrate_abandon = 1;
        usleep(250000);
    }
    hydration_retire();
    if (file_exists(P.app)) {
        char *aside = xasprintf("%s/app.previous-%ld", P.install_root, (long)time(NULL));
        if (rename(P.app, aside) != 0) {
            set_error("could not move the old checkout aside: %s", strerror(errno));
            free(aside);
            return -1;
        }
        LOG("recovery: moved the old checkout to %s", aside);
        free(aside);
    }
    state_reset_install();
    LOG("recovery: installing again from scratch");
    return 0;
}

static int git_succeeds(const char *const *args) {
    CmdResult r;
    int ok;
    if (git_raw(args, P.app, NULL, &r) != 0) return 0;
    ok = r.code == 0;
    cmd_free(&r);
    return ok;
}

static int is_ancestor(const char *ancestor, const char *of) {
    return git_succeeds((const char *const[]){"merge-base", "--is-ancestor", ancestor, of, NULL});
}

/* The commit a ref names, or NULL when there is none. */
static char *ref_commit(const char *ref) {
    CmdResult r;
    char *spec = xasprintf("%s^{commit}", ref), *out = NULL;
    if (git_raw((const char *const[]){"rev-parse", "--verify", "--quiet", spec, NULL}, P.app, NULL, &r) == 0) {
        if (r.code == 0) out = trimmed(r.out);
        cmd_free(&r);
    }
    free(spec);
    if (out && !*out) { free(out); out = NULL; }
    return out;
}

/* A merge of two commits as a tree when it is clean, else NULL. With base, the
 * changes from base to theirs go onto ours. */
static char *clean_merge_tree(const char *base, const char *ours, const char *theirs) {
    CmdResult r;
    char *tree = NULL, *nl;
    /* Git's own merge only: a merge driver from the user's global gitattributes (mergiraf, say) or merge.default
     * stays out, as in Stella's merges (BUILTIN_MERGE_CONFIG in node-shared/app-source/git.ts). */
    int rc = base ? git_raw((const char *const[]){"-c", "core.attributesFile=/dev/null", "-c", "merge.default=text",
                                                  "merge-tree", "--write-tree", "--merge-base", base, ours, theirs, NULL},
                            P.app, NULL, &r)
                  : git_raw((const char *const[]){"-c", "core.attributesFile=/dev/null", "-c", "merge.default=text",
                                                  "merge-tree", "--write-tree", ours, theirs, NULL},
                            P.app, NULL, &r);
    if (rc != 0) return NULL;
    if (r.code == 0) {
        tree = trimmed(r.out);
        if ((nl = strchr(tree, '\n'))) *nl = 0;
        if (!*tree) { free(tree); tree = NULL; }
    }
    cmd_free(&r);
    return tree;
}

/* Fetches the version of Stella published now into PUBLISHED_REF and returns it. */
static char *fetch_published(void) {
    char *out;
    if (O.source) {
        char *spec = xasprintf("+%s:%s", O.source_ref ? O.source_ref : "HEAD", PUBLISHED_REF);
        out = GIT("fetch", "--quiet", "--no-tags", O.source, spec);
        free(spec);
    } else {
        char *remote = NULL, *token = NULL, *header;
        StrList auth = {0};
        if (bootstrap_access(&remote, &token) != 0) return NULL;
        header = xasprintf("GIT_CONFIG_VALUE_0=Authorization: Bearer %s", token);
        sl_push(&auth, "GIT_CONFIG_COUNT=2");
        sl_push(&auth, "GIT_CONFIG_KEY_0=http.extraHeader");
        sl_push(&auth, header);
        sl_push(&auth, "GIT_CONFIG_KEY_1=protocol.version");
        sl_push(&auth, "GIT_CONFIG_VALUE_1=1");
        free(header);
        for (;;) {
            char *spec = xasprintf("+refs/heads/%s:%s", upstream_branch(), PUBLISHED_REF);
            out = git_run((const char *const[]){"fetch", "--quiet", "--no-tags", remote, spec, NULL}, P.app,
                          (const char *const *)auth.items);
            free(spec);
            if (out || !fall_back_to_legacy_branch()) break;
        }
        sl_free(&auth);
        free(remote);
        free(token);
    }
    if (!out) return NULL;
    free(out);
    return GIT("rev-parse", "--verify", PUBLISHED_REF "^{commit}");
}

/* HEAD moved onto `onto`: a fast-forward when HEAD has nothing of its own, else
 * a clean merge commit. NULL when they don't merge cleanly. */
static char *onto_published(const char *head, const char *onto) {
    char *tree, *subject, *commit;
    if (is_ancestor(head, onto)) return xstrdup(onto);
    if (!(tree = clean_merge_tree(NULL, head, onto))) return NULL;
    subject = xasprintf("Merge the published Stella update %.12s", onto);
    commit = git_run((const char *const[]){"commit-tree", tree, "-p", head, "-p", onto, "-m", subject, NULL}, P.app,
                     IDENTITY_ENV);
    free(subject);
    free(tree);
    return commit;
}

static int checkout_clean(void) {
    StrList dirty = {0};
    int clean;
    if (changed_files(&dirty) != 0) return 0;
    clean = dirty.count == 0;
    sl_free(&dirty);
    return clean;
}

/* Fast-forwards HEAD to `to` (a descendant) and signs it. `to` is signed and the move journaled
 * before git touches a file, as Stella's own moves are: one cut short is settled at the next
 * start (settle_interrupted_move). Not while an earlier move is still unsettled (its journal
 * would be lost). */
static int advance_head(const char *to) {
    SkJournal earlier;
    char *from = GIT("rev-parse", "HEAD"), *presigned, *out, *signed_head;
    if (!from) return -1;
    if (read_apply_journal(&earlier)) {
        sk_journal_free(&earlier);
        free(from);
        set_error("An earlier move of Stella's files is still being finished.");
        return -1;
    }
    if (!(presigned = sign_commit(to))) { free(from); return -1; }
    free(presigned);
    if (write_apply_journal(from, to) != 0) { free(from); return -1; }
    out = GIT("merge", "--ff-only", "--quiet", to);
    if (!out) {
        /* git refused before or after writing files: put back what it wrote. */
        settle_interrupted_move();
        free(from);
        return -1;
    }
    free(out);
    free(from);
    signed_head = sign_head(to);
    if (!signed_head) return -1;
    free(signed_head);
    remove_apply_journal();
    return 0;
}

/* Stella didn't start. When a newer version of Stella has been published, move
 * to it and start that before asking anything: a version that can't start
 * can't update itself. Not the version Stella last went back from, and only
 * once per published version (after the move it is part of HEAD). */
static int pull_forward_after_failure(void) {
    char *head = NULL, *tip = NULL, *fled = NULL, *to = NULL, *git_dir;
    int moved = 0, has_git;
    if (!g_git || !g_signer) return 0;
    git_dir = xasprintf("%s/.git", P.app);
    has_git = file_exists(git_dir);
    free(git_dir);
    if (!has_git) return 0;
    if (!checkout_clean()) {
        LOG("start-failure: the checkout has uncommitted changes; not moving it");
        return 0;
    }
    if (!(head = GIT("rev-parse", "HEAD"))) goto out;
    if (!(tip = fetch_published())) {
        LOG("start-failure: couldn't check for a newer version: %s", last_error());
        goto out;
    }
    if (is_ancestor(tip, head)) {
        LOG("start-failure: nothing newer is published (published %.12s, here %.12s)", tip, head);
        goto out;
    }
    if ((fled = ref_commit(RETURNED_FROM_REF)) && is_ancestor(tip, fled)) {
        LOG("start-failure: the published %.12s is the version Stella went back from; not taking it again", tip);
        goto out;
    }
    if (!(to = onto_published(head, tip))) {
        LOG("start-failure: %.12s and the published %.12s don't merge cleanly; leaving it", head, tip);
        goto out;
    }
    progress_show("Updating Stella…", 0.30, 0.40);
    if (advance_head(to) != 0) {
        LOG("start-failure: moving to %.12s failed: %s", to, last_error());
        goto out;
    }
    LOG("start-failure: moved %.12s to %.12s (published %.12s); starting that", head, to, tip);
    moved = 1;
out:
    free(head);
    free(tip);
    free(fled);
    free(to);
    return moved;
}

/* parent with each first-parent commit after ret (up to HEAD) applied again in
 * order, then the published tip merged: a commit, or NULL when any step doesn't
 * apply cleanly. The commits it makes along the way are only for their trees
 * and merge bases. */
static char *replay_after_return(const char *ret, const char *parent, const char *tip) {
    char *range = xasprintf("%s..HEAD", ret), *list, *line, *save = NULL, *cur = xstrdup(parent);
    list = GIT("rev-list", "--first-parent", "--reverse", "--parents", range);
    free(range);
    if (!list) { free(cur); return NULL; }
    for (line = strtok_r(list, "\n", &save); line && cur; line = strtok_r(NULL, "\n", &save)) {
        char *fields = NULL, *commit = strtok_r(line, " ", &fields), *first = strtok_r(NULL, " ", &fields), *other;
        if (!commit || !first) continue;
        other = strtok_r(NULL, " ", &fields);
        if (!other) {
            /* A change of its own: what it changed goes onto cur. */
            char *tree = clean_merge_tree(first, cur, commit), *next = NULL;
            if (tree)
                next = git_run((const char *const[]){"commit-tree", tree, "-p", cur, "-m", "replay", NULL}, P.app,
                               IDENTITY_ENV);
            free(tree);
            free(cur);
            cur = next;
            continue;
        }
        /* A merge: what it merged is merged again. */
        for (; other && cur; other = strtok_r(NULL, " ", &fields)) {
            char *tree = clean_merge_tree(NULL, cur, other), *next = NULL;
            if (tree)
                next = git_run((const char *const[]){"commit-tree", tree, "-p", cur, "-p", other, "-m", "replay", NULL},
                               P.app, IDENTITY_ENV);
            free(tree);
            free(cur);
            cur = next;
        }
    }
    free(list);
    if (cur && !is_ancestor(tip, cur)) {
        char *tree = clean_merge_tree(NULL, cur, tip), *next = NULL;
        if (tree)
            next = git_run((const char *const[]){"commit-tree", tree, "-p", cur, "-p", tip, "-m", "replay", NULL}, P.app,
                           IDENTITY_ENV);
        free(tree);
        free(cur);
        cur = next;
    }
    return cur;
}

/* Undo in launchers before this one added a commit with the last working
 * version's tree ("Return to the last working version"), and every update
 * merged since kept that version's files. Once a newer version is published,
 * bring back what that commit took out and take the published version, so
 * the install runs the published version again. Once per such commit
 * (HEALED_RETURN_REF), whatever the outcome. */
static char *pinned_engine(const char *rev);
static void take_published_engine_version(void);

static void heal_returned_version(void) {
    char *log_out;
    char *ret = NULL, *parent = NULL, *healed = NULL, *head = NULL, *tip = NULL;
    char *tree = NULL, *back = NULL, *to = NULL;
    log_out = GIT("log", "--first-parent", "-n", "300", "--format=%H %P%x09%ce%x09%s", "HEAD");
    if (!log_out) return;
    sk_find_return(log_out, &ret, &parent);
    free(log_out);
    if (!ret) return;
    healed = ref_commit(HEALED_RETURN_REF);
    if (healed && !strcmp(healed, ret)) goto out;
    if (!checkout_clean()) goto out;
    if (!(head = GIT("rev-parse", "HEAD"))) goto out;
    if (!(tip = fetch_published())) {
        LOG("heal: couldn't check for a newer version: %s", last_error());
        goto out;
    }
    if (is_ancestor(tip, parent)) {
        LOG("heal: %.12s went back from %.12s; nothing newer is published yet", ret, parent);
        goto out;
    }
    {
        char *mark = GIT("update-ref", HEALED_RETURN_REF, ret);
        if (!mark) goto out;
        free(mark);
    }
    /* What came after the return (updates merged, changes made) goes again onto
     * the version it went back from, then the published version: the result is
     * what the install would run had it never gone back. Merges since then kept
     * the old files, so re-applying what the return took out onto HEAD would
     * also undo fixes those merges brought. */
    if (!(back = replay_after_return(ret, parent, tip))) {
        LOG("heal: what came after %.12s doesn't apply cleanly onto %.12s and the published %.12s; leaving it", ret,
            parent, tip);
        goto out;
    }
    {
        char *spec = xasprintf("%s^{tree}", back);
        tree = GIT("rev-parse", spec);
        free(spec);
    }
    if (!tree) goto out;
    to = is_ancestor(tip, head)
             ? git_run((const char *const[]){"commit-tree", tree, "-p", head, "-m",
                                             "Bring back the version the return to the last working version took out", NULL},
                       P.app, IDENTITY_ENV)
             : git_run((const char *const[]){"commit-tree", tree, "-p", head, "-p", tip, "-m",
                                             "Bring back the version the return to the last working version took out", NULL},
                       P.app, IDENTITY_ENV);
    if (!to) goto out;
    progress_show("Updating Stella…", 0.30, 0.40);
    if (advance_head(to) != 0) {
        LOG("heal: moving to %.12s failed: %s", to, last_error());
        goto out;
    }
    LOG("heal: brought back what %.12s took out and took the published %.12s: %.12s -> %.12s", ret, tip, head, to);
out:
    free(ret); free(parent); free(healed); free(head); free(tip);
    free(tree); free(back); free(to);
}

/* known with HEAD's own changes since it applied again in order, each with its
 * message: the commits on HEAD's first-parent line after known that the
 * published history doesn't have (changes applied here, changes merged from
 * the user's other computers). known itself when there are none; NULL when
 * the published history isn't here to tell them apart, or one of them doesn't
 * apply cleanly onto known (or brings published commits newer than known). */
static char *replay_own_changes(const char *known) {
    char *published = ref_commit(PUBLISHED_REF), *range, *not_published, *list, *line, *save = NULL, *cur;
    int count = 0;
    if (!published) return NULL;
    range = xasprintf("%s..HEAD", known);
    not_published = xasprintf("^%s", published);
    list = GIT("rev-list", "--first-parent", "--reverse", "--parents", range, not_published);
    free(range);
    free(not_published);
    if (!list) { free(published); return NULL; }
    cur = xstrdup(known);
    for (line = strtok_r(list, "\n", &save); line && cur; line = strtok_r(NULL, "\n", &save)) {
        char *fields = NULL, *commit = strtok_r(line, " ", &fields), *first = strtok_r(NULL, " ", &fields), *other;
        char *message, *tree = NULL, *next = NULL;
        if (!commit || !first) continue;
        other = strtok_r(NULL, " ", &fields);
        if (other && is_ancestor(other, published)) continue; /* an update */
        if (other) {
            /* A merge from elsewhere: merged again, unless it would bring published
             * commits known doesn't have (the version being left). */
            char *base = GIT("merge-base", other, published);
            int newer = base && !is_ancestor(base, known);
            free(base);
            if (newer) { free(cur); cur = NULL; break; }
            tree = clean_merge_tree(NULL, cur, other);
        } else {
            tree = clean_merge_tree(first, cur, commit);
        }
        message = tree ? GIT("log", "-1", "--format=%B", commit) : NULL;
        if (message)
            next = other ? git_run((const char *const[]){"commit-tree", tree, "-p", cur, "-p", other, "-m", message, NULL},
                                   P.app, IDENTITY_ENV)
                         : git_run((const char *const[]){"commit-tree", tree, "-p", cur, "-m", message, NULL}, P.app,
                                   IDENTITY_ENV);
        free(message);
        free(tree);
        free(cur);
        cur = next;
        count++;
    }
    free(list);
    free(published);
    if (cur && count) LOG("recovery: %d change(s) of this install's own go again onto %.12s", count, known);
    return cur;
}

/* Back to the last working version. Automatic (a start that failed) only when
 * this install's own changes since then come along: 1, changing nothing, when
 * they wouldn't. Chosen in the recovery window, it goes back regardless; they
 * stay under RETURNED_FROM_REF. */
/* How the start Stella goes back from ended (g_setup_startup of the last supervised run), beside
 * RETURNED_FROM_REF: the app adds it to its would_not_start update count. Best effort; a note for
 * another commit is never read. */
static void note_returned_from(const char *head) {
    char note[256];
    if (!setup_startup_note(note, sizeof note, &g_setup_startup, head)) return;
    char *dir = GIT("rev-parse", "--absolute-git-dir");
    if (!dir || dir[0] != '/') {
        free(dir);
        LOG("recovery: could not find the git dir for %s", RETURNED_FROM_NOTE);
        return;
    }
    char *path = xasprintf("%s/%s", dir, RETURNED_FROM_NOTE);
    if (write_file_atomic(path, note, strlen(note), 0644) != 0) LOG("recovery: could not write %s", path);
    free(path);
    free(dir);
}

static int return_to_known_good(int automatic) {
    StrList dirty = {0};
    char *head, *known_tree, *head_tree, *signed_head, *replayed = NULL;
    if (!has_known_good()) return reinstall();
    /* A Return from the recovery window can come before prepare_for_launch made the signer: make
     * it before any ref or file moves, so a key that can't be read changes nothing. */
    if (!signer()) return -1;
    {
        char *known = GIT("rev-parse", KNOWN_GOOD_REF "^{commit}"), *at = GIT("rev-parse", "HEAD");
        if (known && at && strcmp(known, at) != 0 && is_ancestor(known, at)) {
            replayed = replay_own_changes(known);
            if (!replayed && automatic) {
                LOG("recovery: this install's own changes since %.12s don't go again onto it; not going back by itself",
                    known);
                free(known);
                free(at);
                return 1;
            }
        }
        free(known);
        free(at);
    }
    if (changed_files(&dirty) != 0) { free(replayed); return -1; }
    if (dirty.count) {
        char *stamp = iso_now(), *msg = xasprintf("Stella recovery %s", stamp);
        char *out = git_run((const char *const[]){"stash", "push", "--include-untracked", "-m", msg, NULL}, P.app,
                            IDENTITY_ENV);
        free(stamp);
        free(msg);
        sl_free(&dirty);
        if (!out) { free(replayed); return -1; }
        free(out);
        LOG("recovery: stashed uncommitted changes");
    }
    head = GIT("rev-parse", "HEAD");
    known_tree = GIT("rev-parse", KNOWN_GOOD_REF "^{tree}");
    head_tree = GIT("rev-parse", "HEAD^{tree}");
    if (!head || !known_tree || !head_tree) {
        free(head); free(known_tree); free(head_tree); free(replayed);
        return -1;
    }
    if (strcmp(known_tree, head_tree) != 0) {
        char *known = GIT("rev-parse", KNOWN_GOOD_REF "^{commit}");
        if (known && is_ancestor(known, head)) {
            /* Back to that commit itself, not a new one with its tree: later
             * updates then arrive as they would have, with nothing of the
             * version that broke reverted inside them. RETURNED_FROM_REF keeps
             * what was left, so a failed start doesn't take it again. */
            char *saved = GIT("update-ref", RETURNED_FROM_REF, head);
            if (saved) note_returned_from(head);
            char *moved = saved ? GIT("reset", "--hard", "--quiet", known) : NULL;
            free(saved);
            if (!moved) { free(known); free(head); free(known_tree); free(head_tree); free(replayed); return -1; }
            LOG("recovery: went back from %.12s to the last working version %.12s", head, known);
            free(moved);
            if (replayed && strcmp(replayed, known) != 0) {
                char *on = GIT("merge", "--ff-only", "--quiet", replayed);
                if (on) LOG("recovery: this install's own changes are back on top: %.12s", replayed);
                else LOG("recovery: putting this install's own changes back failed: %s", last_error());
                free(on);
            }
        } else {
            char *commit = git_run((const char *const[]){"commit-tree", known_tree, "-p", head, "-m",
                                                         SK_RETURN_SUBJECT, NULL},
                                   P.app, IDENTITY_ENV);
            char *merged = commit ? GIT("merge", "--ff-only", commit) : NULL;
            if (!merged) {
                free(commit); free(known); free(head); free(known_tree); free(head_tree); free(replayed);
                return -1;
            }
            LOG("recovery: returned to known-good tree %.12s as %.12s", known_tree, commit);
            free(merged);
            free(commit);
        }
        free(known);
    }
    free(head); free(known_tree); free(head_tree); free(replayed);
    forget_deps();
    signed_head = sign_head(NULL);
    if (!signed_head) return -1;
    free(signed_head);
    return 0;
}

#define UPDATE_BASE_URL RELEASES_URL "/launcher/stable"

static volatile int g_staged_version;

typedef enum { CHECK_PENDING, CHECK_OFF, CHECK_CURRENT, CHECK_STAGED, CHECK_FAILED } CheckResult;

static GMutex g_update_lock;
static CheckResult g_first_check = CHECK_OFF;
static const char *g_update_status;
static double g_update_from, g_update_to;
static unsigned g_update_seq;
/* The update thread checks on its schedule or when asked (check_for_update_now). */
static GCond g_update_cond;
static int g_updates_on, g_check_requested;
static unsigned g_checks_done;
static CheckResult g_last_check = CHECK_OFF;

/* The running image, to tell a launcher staged at bin/stella-launcher from this one. */
static struct stat g_own_exe;
static int g_own_exe_known;

static void update_report(const char *status, double from, double to) {
    g_mutex_lock(&g_update_lock);
    g_update_status = status;
    g_update_from = from;
    g_update_to = to;
    g_update_seq++;
    g_mutex_unlock(&g_update_lock);
}

static const char *update_asset(void) {
#if defined(__aarch64__)
    return "stella-launcher-linux-arm64";
#else
    return "stella-launcher-linux-x64";
#endif
}

static char *installed_launcher(void) { return xasprintf("%s/stella-launcher", P.bin_dir); }

/*
 * A verified launcher update waits in its own slot beside the installed launcher
 * (bin/stella-launcher.candidate) and is only a candidate: bin/stella-launcher, which
 * the desktop entry starts, stays the launcher that last got Stella to ready. The
 * installed launcher starts the candidate on trial (trial_run), handing it the
 * single-instance lock; the candidate moves itself to bin/stella-launcher only once
 * Stella reported ready under it in time and the installed launcher has exited
 * (trial_confirm). A candidate that exits, crashes or hangs before that is refused: launcher-trial.json keeps its version so it is never
 * staged or tried again, and the installed launcher starts Stella itself. A distinct
 * newer version, or opening the launcher's window (--recovery), clears the refusal.
 */
static char *candidate_launcher(void) { return xasprintf("%s/stella-launcher.candidate", P.bin_dir); }

typedef struct {
    int candidate; /* the version on trial (or about to be); 0 none */
    int attempts;  /* trials of that version that never reported back (the trying launcher was stopped) */
    int refused;   /* a version that failed its trial; 0 none */
} TrialRecord;

static GMutex g_trial_lock;

static TrialRecord trial_read(void) {
    TrialRecord t = {0, 0, 0};
    char *text = read_file(P.trial_file, NULL);
    mj_value *json = text ? mj_parse(text, strlen(text)) : NULL;
    double v;
    if (json && mj_get_number(json, "candidate", &v) && v > 0 && v < 1e9) t.candidate = (int)v;
    if (json && mj_get_number(json, "attempts", &v) && v > 0 && v < 1e9) t.attempts = (int)v;
    if (json && mj_get_number(json, "refused", &v) && v > 0 && v < 1e9) t.refused = (int)v;
    mj_free(json);
    free(text);
    return t;
}

/* Written durably: the record must outlive a power cut that follows the trial. */
static void trial_write(TrialRecord t) {
    char *text = xasprintf("{\"candidate\":%d,\"attempts\":%d,\"refused\":%d}\n", t.candidate, t.attempts, t.refused);
    char *tmp = xasprintf("%s.tmp-%d", P.trial_file, (int)getpid());
    int fd = open(tmp, O_CREAT | O_TRUNC | O_WRONLY | O_CLOEXEC, 0644), ok = fd >= 0;
    size_t off = 0, len = strlen(text);
    while (ok && off < len) {
        ssize_t w = write(fd, text + off, len - off);
        if (w <= 0) ok = 0;
        else off += (size_t)w;
    }
    if (ok) ok = fsync(fd) == 0;
    if (fd >= 0) close(fd);
    if (ok && rename(tmp, P.trial_file) == 0) {
        int dir = open(P.root, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
        if (dir >= 0) {
            fsync(dir);
            close(dir);
        }
    } else {
        LOG("update: could not write %s: %s", P.trial_file, strerror(errno));
        unlink(tmp);
    }
    free(tmp);
    free(text);
}

static int trial_refused_version(void) {
    int refused;
    g_mutex_lock(&g_trial_lock);
    refused = trial_read().refused;
    g_mutex_unlock(&g_trial_lock);
    return refused;
}

static void fsync_dir(const char *dir_path) {
    int dir = open(dir_path, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (dir >= 0) {
        fsync(dir);
        close(dir);
    }
}


static int probe_version(const char *binary) {
    char *argv[] = {(char *)binary, "--version", NULL};
    StrList env = base_environment();
    CmdResult r;
    int version = -1;
    if (run_cmd(argv, NULL, env.items, NULL, 20, &r) == 0) {
        if (!r.timed_out && r.code == 0) {
            char *end;
            long v = strtol(r.out, &end, 10);
            if (end != r.out && v >= 0) version = (int)v;
        }
        cmd_free(&r);
    }
    sl_free(&env);
    return version;
}

static char *fetch(const char *url, int trim_text) {
    char *argv[] = {"curl", "-fsSL", "--retry", "2", "--connect-timeout", "30", "--max-time", "60", (char *)url, NULL};
    StrList env = base_environment();
    CmdResult r;
    char *text = NULL;
    if (run_cmd(argv, NULL, env.items, NULL, 90, &r) == 0) {
        if (!r.timed_out && r.code == 0) {
            text = trim_text ? trimmed(r.out) : xstrdup(r.out);
        } else {
            const char *said = r.err ? strstr(r.err, "returned error: ") : NULL;
            long status = said ? strtol(said + strlen("returned error: "), NULL, 10) : 0;
            char *detail = trimmed(r.err);
            LOG("update: %s failed: %.200s", url, r.err);
            set_error("Could not fetch %s: %s", url, *detail ? detail : r.timed_out ? "timed out" : "curl failed");
            if (r.timed_out || curl_exit_transient(r.code, status)) mark_error_transient(url);
            else if (r.code == 22 && (status == 404 || status == 410)) mark_error_missing(url);
            free(detail);
        }
        cmd_free(&r);
    }
    sl_free(&env);
    return text;
}

static char *fetch_text(const char *url) { return fetch(url, 1); }

/* The publisher signs "stella-launcher-update\n<VERSION>\n" followed by the exact
 * SHA256SUMS bytes, so a signature binds the version to the binaries' hashes. */
static int update_signature_valid(long version, const char *sums, const char *signature_b64) {
    size_t key_len = 0, sig_len = 0;
    unsigned char *key = *UPDATE_PUBLIC_KEY ? base64_decode(UPDATE_PUBLIC_KEY, &key_len) : NULL;
    unsigned char *sig = signature_b64 ? base64_decode(signature_b64, &sig_len) : NULL;
    char *message = xasprintf("stella-launcher-update\n%ld\n%s", version, sums);
    EVP_PKEY *pkey = NULL;
    EVP_MD_CTX *ctx = NULL;
    int ok = 0;
    if (!key || key_len != 32) {
        LOG("update: this launcher pins no update key; updates are refused");
        goto out;
    }
    if (!sig || sig_len != 64) {
        LOG("update: SHA256SUMS.sig is missing or malformed");
        goto out;
    }
    pkey = EVP_PKEY_new_raw_public_key(EVP_PKEY_ED25519, NULL, key, key_len);
    ctx = EVP_MD_CTX_new();
    ok = pkey && ctx && EVP_DigestVerifyInit(ctx, NULL, NULL, NULL, pkey) == 1 &&
         EVP_DigestVerify(ctx, sig, sig_len, (const unsigned char *)message, strlen(message)) == 1;
    if (!ok) LOG("update: SHA256SUMS.sig does not verify against the pinned key");
out:
    EVP_MD_CTX_free(ctx);
    EVP_PKEY_free(pkey);
    free(message);
    free(sig);
    free(key);
    return ok;
}

static char *sum_for(const char *sums, const char *name) {
    const char *line = sums;
    size_t name_len = strlen(name);
    while (line && *line) {
        const char *nl = strchr(line, '\n'), *end = nl ? nl : line + strlen(line), *file;
        const char *space = memchr(line, ' ', (size_t)(end - line));
        if (space && space - line == 64) {
            file = space;
            while (file < end && (*file == ' ' || *file == '*')) file++;
            if ((size_t)(end - file) == name_len && !strncmp(file, name, name_len)) {
                char *sum = calloc(65, 1);
                memcpy(sum, line, 64);
                return sum;
            }
        }
        line = nl ? nl + 1 : NULL;
    }
    return NULL;
}

static int staged_launcher_version(void);

static CheckResult update_check(const char *base) {
    char *url = xasprintf("%s/VERSION", base), *text = fetch_text(url), *end;
    long published = text ? strtol(text, &end, 10) : -1;
    char *sums = NULL, *signature = NULL, *sum = NULL, *staged = NULL, *installed = NULL;
    int probed;
    CheckResult result = CHECK_FAILED;
    free(url);
    if (!text || end == text || published <= 0) {
        LOG("update: no published version (%s)", text ? text : "unreachable");
        goto out;
    }
    if (published <= LAUNCHER_VERSION || published <= g_staged_version || published <= staged_launcher_version()) {
        LOG("update: %ld is current", published);
        result = CHECK_CURRENT;
        goto out;
    }
    if (published == trial_refused_version()) {
        LOG("update: %ld failed its trial here; waiting for a newer launcher", published);
        result = CHECK_CURRENT;
        goto out;
    }
    if (g_trial_running) {
        LOG("update: a launcher is on trial; checking again later");
        goto out;
    }
    LOG("update: %ld available (running %d)", published, LAUNCHER_VERSION);
    update_report("Downloading update…", 0.05, 0.7);
    url = xasprintf("%s/SHA256SUMS", base);
    sums = fetch(url, 0);
    free(url);
    url = xasprintf("%s/SHA256SUMS.sig", base);
    signature = fetch_text(url);
    free(url);
    if (!sums || !update_signature_valid(published, sums, signature)) goto out;
    if (!(sum = sum_for(sums, update_asset()))) {
        LOG("update: %s isn't in SHA256SUMS", update_asset());
        goto out;
    }
    mkdirs(P.bin_dir, 0755);
    staged = xasprintf("%s/.stella-launcher.update", P.bin_dir);
    url = xasprintf("%s/%s", base, update_asset());
    if (download(url, staged, sum) != 0) {
        LOG("update: %s", last_error());
        free(url);
        unlink(staged);
        goto out;
    }
    free(url);
    chmod(staged, 0755);
    update_report("Setting things up…", 0.7, 0.95);
    probed = probe_version(staged);
    if (probed != (int)published) {
        LOG("update: the download reports version %d, not %ld; discarded", probed, published);
        unlink(staged);
        goto out;
    }
    LOG("update: verified %ld", published);
    /* Into the candidate slot, never over the installed launcher: it only gets there
     * once its trial succeeded (trial_confirm). */
    installed = candidate_launcher();
    {
        int fd = open(staged, O_RDONLY | O_CLOEXEC);
        if (fd >= 0) {
            fsync(fd);
            close(fd);
        }
    }
    if (g_trial_running) {
        LOG("update: a launcher went on trial meanwhile; staging %ld later", published);
        unlink(staged);
        goto out;
    }
    if (rename(staged, installed) != 0) {
        LOG("update: could not stage %s: %s", installed, strerror(errno));
        unlink(staged);
        goto out;
    }
    fsync_dir(P.bin_dir);
    g_staged_version = (int)published;
    result = CHECK_STAGED;
    LOG("update: staged %ld at %s; it takes over once Stella is ready under it", published, installed);
out:
    free(text);
    free(sums);
    free(signature);
    free(sum);
    free(staged);
    free(installed);
    return result;
}

static double wall_seconds(void) { return (double)g_get_real_time() / G_USEC_PER_SEC; }

/* Checks at start, then every six hours (STELLA_LAUNCHER_UPDATE_INTERVAL_SECONDS)
 * for as long as Stella runs, and an hour after a check that failed. The schedule
 * is wall-clock time, so a computer that sleeps at night still checks when it is
 * awake; a launcher staged here takes over at Stella's next start
 * (update_before_restart). */
static gpointer updater(gpointer data) {
    const char *base = data;
    double interval = env_seconds("STELLA_LAUNCHER_UPDATE_INTERVAL_SECONDS", 6 * 60 * 60);
    double due = wall_seconds() + env_seconds("STELLA_LAUNCHER_UPDATE_DELAY_SECONDS", 0);
    if (interval < 5) interval = 5;
    for (;;) {
        CheckResult result;
        g_mutex_lock(&g_update_lock);
        while (!g_check_requested && wall_seconds() < due) {
            double left = due - wall_seconds();
            if (left > 300) left = 300;
            g_cond_wait_until(&g_update_cond, &g_update_lock,
                              g_get_monotonic_time() + (gint64)(left * G_TIME_SPAN_SECOND) + 1);
        }
        g_check_requested = 0;
        g_mutex_unlock(&g_update_lock);
        LOG("update: checking %s", base);
        result = update_check(base);
        g_mutex_lock(&g_update_lock);
        if (g_first_check == CHECK_PENDING) g_first_check = result;
        g_last_check = result;
        g_checks_done++;
        g_update_status = NULL;
        g_cond_broadcast(&g_update_cond);
        g_mutex_unlock(&g_update_lock);
        due = wall_seconds() + (result == CHECK_FAILED && interval > 60 * 60 ? 60 * 60 : interval);
    }
    return NULL;
}

static void updater_start(void) {
    const char *url = getenv("STELLA_LAUNCHER_UPDATE_URL");
    int custom = url && *url;
    if (LAUNCHER_VERSION <= 0 || O.self_test || (P.isolated && !custom)) return;
    /* On trial this launcher runs from the candidate slot, which a check must not replace;
     * it checks once it is the installed launcher (trial_promote). */
    if (g_trial_fd >= 0 || g_trial_confirming || g_updates_on) return;
    g_first_check = CHECK_PENDING;
    g_updates_on = 1;
    g_thread_new("update", updater, xstrdup(custom ? url : UPDATE_BASE_URL));
}

/* Asks the update thread to check now and waits for that check, showing what it
 * does. CHECK_PENDING when it takes longer than timeout. */
static CheckResult check_for_update_now(double timeout) {
    double deadline = now_seconds() + timeout;
    unsigned done, seen = 0;
    if (!g_updates_on) return CHECK_OFF;
    g_mutex_lock(&g_update_lock);
    done = g_checks_done;
    g_check_requested = 1;
    g_cond_broadcast(&g_update_cond);
    g_mutex_unlock(&g_update_lock);
    for (;;) {
        CheckResult result = CHECK_PENDING;
        const char *status;
        double from, to;
        unsigned seq;
        g_mutex_lock(&g_update_lock);
        if (g_checks_done != done) result = g_last_check;
        status = g_update_status;
        from = g_update_from;
        to = g_update_to;
        seq = g_update_seq;
        g_mutex_unlock(&g_update_lock);
        if (status && seq != seen) {
            seen = seq;
            progress_show(status, from, to);
        }
        if (result != CHECK_PENDING || now_seconds() >= deadline) return result;
        g_usleep(100000);
    }
}

static CheckResult wait_first_check(double timeout) {
    double deadline = now_seconds() + timeout;
    unsigned seen = 0;
    for (;;) {
        CheckResult result;
        const char *status;
        double from, to;
        unsigned seq;
        g_mutex_lock(&g_update_lock);
        result = g_first_check;
        status = g_update_status;
        from = g_update_from;
        to = g_update_to;
        seq = g_update_seq;
        g_mutex_unlock(&g_update_lock);
        if (status && seq != seen) {
            seen = seq;
            progress_show(status, from, to);
        }
        if (result != CHECK_PENDING || now_seconds() >= deadline) return result;
        g_usleep(100000);
    }
}

typedef struct {
    pid_t pids[64];
    size_t count;
} Inherited;

static void inherited_children(Inherited *out);
static void setup_counts_flush(void);

typedef struct {
    struct stat probed;
    int version;
} LauncherProbe;

/* The version of the launcher at path, when it is a file other than this launcher's own
 * image; -1 if it isn't there. A file probed before isn't run again. */
static int probe_launcher_at(const char *path, LauncherProbe *cache, struct stat *st_out) {
    struct stat st;
    if (stat(path, &st) != 0 || !S_ISREG(st.st_mode)) return -1;
    if (g_own_exe_known && st.st_dev == g_own_exe.st_dev && st.st_ino == g_own_exe.st_ino) return -1;
    if (st_out) *st_out = st;
    if (cache->version != 0 && st.st_dev == cache->probed.st_dev && st.st_ino == cache->probed.st_ino &&
        st.st_size == cache->probed.st_size && st.st_mtim.tv_sec == cache->probed.st_mtim.tv_sec &&
        st.st_mtim.tv_nsec == cache->probed.st_mtim.tv_nsec)
        return cache->version;
    cache->version = probe_version(path);
    if (cache->version == 0) cache->version = -1;
    cache->probed = st;
    return cache->version;
}

/* The newest launcher newer than this one: at bin/stella-launcher (an earlier launcher's
 * update, the user's own copy) or in the candidate slot (this launcher's update thread,
 * an earlier one's). *candidate says which; 0 if there is none. A candidate whose version
 * failed its trial here is removed. */
static int newest_launcher(int *candidate, struct stat *st_out) {
    static GMutex lock;
    static LauncherProbe installed_probe, candidate_probe;
    struct stat ist, cst;
    char *installed, *slot;
    int at_installed, at_candidate, refused;
    if (candidate) *candidate = 0;
    if (LAUNCHER_VERSION <= 0 || O.self_test) return 0;
    installed = installed_launcher();
    slot = candidate_launcher();
    refused = trial_refused_version();
    g_mutex_lock(&lock);
    at_installed = probe_launcher_at(installed, &installed_probe, &ist);
    at_candidate = probe_launcher_at(slot, &candidate_probe, &cst);
    if (at_candidate > 0 && (at_candidate == refused || at_candidate <= LAUNCHER_VERSION)) {
        if (at_candidate == refused) LOG("update: %d failed its trial here; removing it", at_candidate);
        else LOG("update: removing candidate %d, no newer than this launcher", at_candidate);
        unlink(slot);
        at_candidate = -1;
    } else if (at_candidate < 0 && file_exists(slot) && stat(slot, &cst) == 0 &&
               !(g_own_exe_known && cst.st_dev == g_own_exe.st_dev && cst.st_ino == g_own_exe.st_ino)) {
        LOG("update: removing %s, which doesn't start", slot);
        unlink(slot);
    }
    g_mutex_unlock(&lock);
    free(installed);
    free(slot);
    if (at_candidate > LAUNCHER_VERSION && at_candidate > at_installed) {
        if (candidate) *candidate = 1;
        if (st_out) *st_out = cst;
        return at_candidate;
    }
    if (at_installed > LAUNCHER_VERSION) {
        if (st_out) *st_out = ist;
        return at_installed;
    }
    return 0;
}

static int staged_launcher_version(void) { return newest_launcher(NULL, NULL); }

/* The processes a candidate on trial left behind (they were re-parented to this launcher,
 * its subreaper) are stopped: Stella must not run twice. */
static void trial_stop_leftovers(void) {
    Inherited left;
    size_t i;
    double until;
    inherited_children(&left);
    for (i = 0; i < left.count; i++) {
        LOG("update: stopping %d, left by the launcher on trial", (int)left.pids[i]);
        kill(left.pids[i], SIGTERM);
    }
    until = now_seconds() + 8;
    for (i = 0; i < left.count; i++) {
        int status;
        for (;;) {
            pid_t r = waitpid(left.pids[i], &status, WNOHANG);
            if (r == left.pids[i] || (r < 0 && errno != EINTR)) break;
            if (now_seconds() >= until) {
                kill(left.pids[i], SIGKILL);
                waitpid(left.pids[i], &status, 0);
                break;
            }
            g_usleep(50000);
        }
    }
}

/*
 * Starts the candidate on trial and waits: it holds the single-instance lock from here
 * (its fd is the same open lock), so no second launcher starts meanwhile, and this
 * launcher keeps it too in case the candidate dies. Returns 1 once Stella was ready under
 * the candidate in time (this one exits, and then it is the installed launcher), 0 when it failed (it
 * is refused) or couldn't be started: this launcher starts Stella itself.
 */
static int trial_run(const char *slot, int version, const struct stat *slot_st, int show) {
    TrialRecord t;
    StrList env = {0};
    char **e;
    int pipefd[2], lock_dup = -1, pipe_dup = -1, rc, promoted = 0;
    posix_spawn_file_actions_t fa;
    posix_spawnattr_t attr;
    sigset_t none, all;
    pid_t pid;
    double timeout = env_seconds("STELLA_LAUNCHER_TRIAL_TIMEOUT_SECONDS", 20 * 60), deadline;
    char buf[64];
    size_t got = 0;
    int status = 0, reaped = 0;
    if (g_lock_fd < 0) return 0;
    g_mutex_lock(&g_trial_lock);
    t = trial_read();
    t.attempts = t.candidate == version ? t.attempts + 1 : 1;
    t.candidate = version;
    if (t.attempts > 2) {
        /* Started twice before without ever reporting back: the launcher trying it was stopped
         * each time (the candidate took the session down, or the computer with it). */
        LOG("update: %d was tried twice without an answer; refusing it", version);
        t.candidate = t.attempts = 0;
        t.refused = version;
        trial_write(t);
        g_mutex_unlock(&g_trial_lock);
        unlink(slot);
        return 0;
    }
    trial_write(t);
    g_mutex_unlock(&g_trial_lock);

    if (pipe2(pipefd, O_CLOEXEC) != 0) return 0;
    /* Above 10 so dup2 onto 3 and 4 is never a no-op that leaves FD_CLOEXEC set. */
    lock_dup = fcntl(g_lock_fd, F_DUPFD_CLOEXEC, 10);
    pipe_dup = fcntl(pipefd[1], F_DUPFD_CLOEXEC, 10);
    close(pipefd[1]);
    if (lock_dup < 0 || pipe_dup < 0) {
        if (lock_dup >= 0) close(lock_dup);
        if (pipe_dup >= 0) close(pipe_dup);
        close(pipefd[0]);
        return 0;
    }
    for (e = environ; *e; e++)
        if (strncmp(*e, "STELLA_LAUNCHER_LOCK_FD=", 24) && strncmp(*e, "STELLA_LAUNCHER_TRIAL_FD=", 25)) sl_push(&env, *e);
    sl_push(&env, "STELLA_LAUNCHER_LOCK_FD=3");
    sl_push(&env, "STELLA_LAUNCHER_TRIAL_FD=4");
    open_urls_env(&env);
    {
        StrList args = {0};
        sl_push(&args, slot);
        sl_push(&args, "--start");
        if (show) sl_push(&args, "--show");
        posix_spawn_file_actions_init(&fa);
        posix_spawn_file_actions_adddup2(&fa, lock_dup, 3);
        posix_spawn_file_actions_adddup2(&fa, pipe_dup, 4);
        posix_spawnattr_init(&attr);
        sigemptyset(&none);
        sigfillset(&all);
        posix_spawnattr_setsigmask(&attr, &none);
        posix_spawnattr_setsigdefault(&attr, &all);
        posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF);
        /* What the candidate starts stays this launcher's to stop if the candidate dies. */
        prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0);
        g_trial_running = 1;
        rc = posix_spawn(&pid, slot, &fa, &attr, args.items, env.items);
        posix_spawn_file_actions_destroy(&fa);
        posix_spawnattr_destroy(&attr);
        sl_free(&args);
    }
    close(lock_dup);
    close(pipe_dup);
    sl_free(&env);
    if (rc != 0) {
        LOG("update: could not start %s: %s", slot, strerror(rc));
        close(pipefd[0]);
        prctl(PR_SET_CHILD_SUBREAPER, 0, 0, 0, 0);
        g_trial_running = 0;
        return 0;
    }
    LOG("update: %d is on trial (pid %d); it becomes the installed launcher once Stella is ready under it", version,
        (int)pid);
    ui_hide();
    deadline = now_seconds() + timeout;
    for (;;) {
        struct pollfd pfd = {pipefd[0], POLLIN, 0};
        int n = poll(&pfd, 1, 500);
        if (n > 0) {
            ssize_t r = read(pipefd[0], buf + got, sizeof(buf) - 1 - got);
            if (r > 0) {
                got += (size_t)r;
                buf[got] = 0;
                if (strstr(buf, "ready\n")) {
                    promoted = 1;
                    break;
                }
                if (got >= sizeof(buf) - 1) got = 0;
                continue;
            }
            if (r < 0 && errno == EINTR) continue;
            break; /* EOF: the candidate exited (or closed its end) without ready */
        }
        if (now_seconds() >= deadline) {
            /* The pipe stays open until the candidate is gone: it becomes the installed launcher
             * only once this launcher has exited (trial_await_parent), which a refusal never does. */
            double until = now_seconds() + 10;
            LOG("update: %d didn't get Stella ready in %ds; stopping it", version, (int)timeout);
            kill(pid, SIGTERM);
            while (!reaped) {
                pid_t w = waitpid(pid, &status, WNOHANG);
                if (w == pid) reaped = 1;
                else if (w < 0 && errno != EINTR) break;
                else if (now_seconds() >= until) break;
                else g_usleep(100000);
            }
            /* Unreaped, the pid is still this child's (at worst a zombie), so it can't name another process. */
            if (!reaped) kill(pid, SIGKILL);
            break;
        }
    }
    if (promoted) {
        close(pipefd[0]);
        LOG("update: Stella is ready under %d; this launcher (%d) exits so it becomes the installed launcher", version,
            LAUNCHER_VERSION);
        return 1;
    }
    {
        char *installed = installed_launcher();
        struct stat st;
        int moved;
        while (!reaped) {
            pid_t w = waitpid(pid, &status, 0);
            if (w == pid) reaped = 1;
            else if (w < 0 && errno != EINTR) break;
        }
        close(pipefd[0]);
        trial_stop_leftovers();
        prctl(PR_SET_CHILD_SUBREAPER, 0, 0, 0, 0);
        moved = stat(installed, &st) == 0 && st.st_dev == slot_st->st_dev && st.st_ino == slot_st->st_ino;
        free(installed);
        g_mutex_lock(&g_trial_lock);
        t = trial_read();
        t.candidate = t.attempts = 0;
        if (!moved) t.refused = version;
        trial_write(t);
        g_mutex_unlock(&g_trial_lock);
        if (moved) {
            /* A launcher from before trial_await_parent moved itself into place at ready, then
             * stopped: it is the installed launcher; this one starts Stella this time. */
            LOG("update: %d stopped (status %d) after it became the installed launcher", version, status);
        } else {
            struct stat now_st;
            if (stat(slot, &now_st) == 0 && now_st.st_dev == slot_st->st_dev && now_st.st_ino == slot_st->st_ino)
                unlink(slot);
            LOG("update: %d stopped before Stella was ready (%s %d); refused, staying on %d", version,
                WIFSIGNALED(status) ? "signal" : "exit", WIFSIGNALED(status) ? WTERMSIG(status) : WEXITSTATUS(status),
                LAUNCHER_VERSION);
        }
        g_trial_running = 0;
        /* The candidate took the socket a second launch asks to show the window on. */
        if (g_ui) ui_listen();
    }
    return 0;
}

/*
 * In a launcher started on trial: Stella is ready under it, so it tells the launcher that
 * started it. That launcher exits when it accepts the ready within its trial time, and only
 * then does this one move itself to bin/stella-launcher (one rename; the previous one keeps
 * running from its old inode until it exits). A launcher that refuses the trial stops this
 * one before it lets go of the pipe, so a ready it no longer waits for promotes nothing.
 */
static void updater_start(void);

static void trial_promote(void) {
    char *slot = candidate_launcher(), *installed = installed_launcher();
    struct stat st;
    TrialRecord t;
    int moved = 0;
    if (stat(slot, &st) == 0 && g_own_exe_known && st.st_dev == g_own_exe.st_dev && st.st_ino == g_own_exe.st_ino) {
        if (rename(slot, installed) == 0) {
            fsync_dir(P.bin_dir);
            moved = 1;
            LOG("update: the launcher that started this one has exited; %d is the installed launcher now",
                LAUNCHER_VERSION);
        } else {
            LOG("update: could not move %s into place: %s", slot, strerror(errno));
        }
    } else {
        LOG("update: %s isn't this launcher any more; not moving it into place", slot);
    }
    g_mutex_lock(&g_trial_lock);
    t = trial_read();
    t.candidate = t.attempts = 0;
    if (moved && t.refused == LAUNCHER_VERSION) t.refused = 0;
    trial_write(t);
    g_mutex_unlock(&g_trial_lock);
    free(slot);
    free(installed);
    g_trial_confirming = 0;
    updater_start();
}

/* Waits for the launcher that started this one to close its end of the pipe: a pipe's write
 * end polls POLLERR once no reader is left. */
static gpointer trial_await_parent(gpointer data) {
    int fd = GPOINTER_TO_INT(data);
    struct pollfd pfd = {fd, 0, 0};
    while (poll(&pfd, 1, -1) < 0 && errno == EINTR) {}
    close(fd);
    trial_promote();
    return NULL;
}

static void trial_confirm(void) {
    int fd = g_trial_fd;
    if (fd < 0) return;
    g_trial_fd = -1;
    g_trial_confirming = 1;
    if (write(fd, "ready\n", 6) != 6) {
        LOG("update: the launcher that started this one is gone");
        close(fd);
        trial_promote();
        return;
    }
    LOG("update: Stella is ready; %d becomes the installed launcher once the launcher that started it exits",
        LAUNCHER_VERSION);
    g_thread_unref(g_thread_new("trial", trial_await_parent, GINT_TO_POINTER(fd)));
}

/* In a launcher on trial, before Stella was ready: it doesn't recover or ask anything;
 * it stops, and the installed launcher starts Stella and recovers if it must. */
static void trial_give_up(const char *why) {
    if (g_trial_fd < 0) return;
    LOG("update: on trial, Stella didn't get ready (%s); leaving it to the installed launcher", why ? why : "?");
    setup_counts_flush();
    exit(3);
}

/* Hands over to a newer launcher on disk: a candidate on trial (trial_run), or one put at
 * bin/stella-launcher by someone else, which replaces this image (the lock is
 * close-on-exec, so it takes the lock over). Returns only when this launcher should go on
 * starting Stella itself. */
static void hand_over_if_updated(int show) {
    struct stat st;
    int candidate = 0, version = newest_launcher(&candidate, &st);
    if (!version) return;
    if (candidate) {
        char *slot = candidate_launcher();
        int promoted;
        LOG("update: trying %d", version);
        promoted = trial_run(slot, version, &st, show);
        free(slot);
        if (promoted) {
            setup_counts_flush();
            exit(0);
        }
        return;
    }
    {
        char *installed = installed_launcher();
        StrList args = {0}, links = {0};
        size_t k;
        sl_push(&args, installed);
        sl_push(&args, "--start");
        if (show) sl_push(&args, "--show");
        open_urls_env(&links);
        for (k = 0; k < links.count; k++) {
            char *eq = strchr(links.items[k], '=');
            *eq = 0;
            setenv(links.items[k], eq + 1, 1);
        }
        LOG("update: handing over to %d", version);
        execv(installed, args.items);
        LOG("update: could not start %s: %s", installed, strerror(errno));
        /* Each item is NAME, cut at its '=' above. */
        for (k = 0; k < links.count; k++) unsetenv(links.items[k]);
        sl_free(&links);
        sl_free(&args);
        free(installed);
    }
}

/* launcher.json "minimumLauncher": the oldest launcher this version of Stella
 * runs right with (0 when it doesn't say). */
static int launcher_minimum(void) {
    char *path = xasprintf("%s/packages/desktop/launcher.json", P.app);
    char *text = read_file(path, NULL);
    mj_value *json = text ? mj_parse(text, strlen(text)) : NULL;
    double minimum = 0;
    if (json && !mj_get_number(json, "minimumLauncher", &minimum)) minimum = 0;
    mj_free(json);
    free(text);
    free(path);
    return minimum > 0 && minimum < 1e9 ? (int)minimum : 0;
}

/* Before each start of Stella other than Start in the window (update_before_start):
 * an update's relaunch, a crash restart, or the start a launcher handing over to
 * this one asked for. A launcher staged since this one started takes over, so a
 * launcher that runs for weeks still moves on; a check still running right after
 * a handover gets 1.5 s to finish; a version of Stella that needs a newer launcher
 * than this one gets it first when one is published. */
static void update_before_restart(int handed_over) {
    int minimum = launcher_minimum(), staged;
    if (handed_over && g_updates_on) {
        double deadline = now_seconds() + 1.5;
        for (;;) {
            CheckResult result;
            g_mutex_lock(&g_update_lock);
            result = g_first_check;
            g_mutex_unlock(&g_update_lock);
            if (result != CHECK_PENDING || now_seconds() >= deadline) break;
            g_usleep(100000);
        }
    }
    staged = staged_launcher_version();
    if (minimum > LAUNCHER_VERSION && staged < minimum) {
        if (g_updates_on) {
            LOG("update: this version of Stella needs launcher %d or newer (this is %d); checking now", minimum,
                LAUNCHER_VERSION);
            check_for_update_now(120);
            staged = staged_launcher_version();
        }
        if (staged < minimum)
            LOG("update: no launcher %d or newer is available; starting Stella with %d", minimum, LAUNCHER_VERSION);
    }
    if (staged) {
        hand_over_if_updated(0);
        LOG("launcher: handing over failed; starting the current version");
    }
}

static void fall_back(const char *message) {
    LOG("launcher: %s", message);
    progress_show(message, 0, 0.05);
    g_usleep(2500000);
}

/* quiet: the start opening Stella makes by itself. A launcher update already
 * downloaded takes over; a check still running is left for the next start
 * rather than shown or waited on. */
static void update_before_start(int quiet) {
    CheckResult result;
    if (quiet) {
        double deadline = now_seconds() + 1.5;
        for (;;) {
            g_mutex_lock(&g_update_lock);
            result = g_first_check;
            g_mutex_unlock(&g_update_lock);
            if (result != CHECK_PENDING || now_seconds() >= deadline) break;
            g_usleep(100000);
        }
        if (staged_launcher_version()) {
            progress_show("Starting the updated Stella…", 0.95, 1);
            hand_over_if_updated(1);
            LOG("launcher: handing over failed; starting the current version");
        } else if (result == CHECK_PENDING) {
            LOG("launcher: the update check is still running; starting the current version");
        }
        return;
    }
    result = wait_first_check(0.5);
    if (result == CHECK_PENDING) {
        progress_show("Checking for updates…", 0, 0.05);
        result = wait_first_check(120);
    }
    if (staged_launcher_version()) {
        progress_show("Starting the updated Stella…", 0.95, 1);
        hand_over_if_updated(1);
        fall_back("Update failed. Starting the current version…");
    } else if (result == CHECK_FAILED) {
        fall_back("Couldn't update. Starting the current version…");
    } else if (result == CHECK_PENDING) {
        fall_back("Update is slow. Starting the current version…");
    }
}

static int g_recovery_count;

static int g_repair_used, g_repaired;

static Command recover(const char *reason, const StrList *output, const char *title) {
    size_t i;
    int can_repair = !g_unmet && !g_net_failure && !g_repair_used && g_git && file_exists(P.app);
    char *head = can_repair ? GIT("rev-parse", "--verify", "--quiet", "HEAD") : NULL;
    can_repair = head != NULL;
    free(head);
    g_recovery_count++;
    ui_fail(reason, output, title, can_repair);
    if (!g_ui) {
        LOG("recovery: (no display) %s", reason);
        for (i = 0; i < output->count; i++) LOG("recovery: | %s", output->items[i]);
    }
    if (O.self_test) {
        char *name = xasprintf("recovery-%d.png", g_recovery_count);
        if (g_ui) ui_wait_loaded();
        ui_capture(name, 1200);
        free(name);
        if (O.recovery_choice == CHOICE_NONE || g_recovery_count > 1) {
            LOG("launcher: self-test failed: %s", reason);
            return CMD_QUIT;
        }
        LOG("recovery: self-test chooses %s", choice_name(O.recovery_choice));
        switch (O.recovery_choice) {
        case CHOICE_RETURN: return has_known_good() ? CMD_RETURN : CMD_REINSTALL;
        case CHOICE_REINSTALL: return CMD_REINSTALL;
        case CHOICE_RETRY: return CMD_START;
        case CHOICE_REPAIR: return can_repair ? CMD_REPAIR : CMD_QUIT;
        default: return CMD_QUIT;
        }
    }
    return g_ui ? CMD_NONE : CMD_QUIT;
}

static OutsideChanges g_outside;

static char *prepare(int rune) { return prepare_with(rune, 0); }

/* ---- Setup outcomes ----
 *
 * How a new install's setup ended, counted by the launcher itself in Stella's
 * anonymous counts (`setup_outcome`): an install that fails or stops before
 * Stella's first window never runs the app that counts everything else.
 * `install` runs from a first install's start to Stella's ready, `hydrate` is
 * the background setup behind it. Each running stage keeps <root>/setup-
 * <stage>.json (its step and start); a launcher that finds one at start knows
 * the last one stopped mid-stage and counts it abandoned. Events wait in
 * <root>/setup-counts.jsonl until the telemetry worker takes them
 * (setup_queue.h has how, and how the stage files and the queue keep one
 * count per stage however the launcher is stopped). They go
 * under the install id Stella's own counts use (creating it on a first
 * install), honour its opt-out, count as development for test roots and
 * unpublished launchers as Stella does, and are never sent for a self-hosted
 * server. */

static const char *const kSetupStageNames[SETUP_STAGES] = {"install", "hydrate"};
static pthread_mutex_t setup_lock = PTHREAD_MUTEX_INITIALIZER;
/* One sender at a time; the queue's own lock is setup_queue_lock(). Order: setup_lock, then the queue. */
static pthread_mutex_t setup_send_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t setup_queue_mutex = PTHREAD_MUTEX_INITIALIZER;
static struct {
    int active;
    const char *step;
    long long started_ms;
    char event_id[37]; /* what its ending is counted under */
    char gen[SETUP_GEN_MAX + 1]; /* the counts generation it started in */
} g_setup[SETUP_STAGES];

static long long wall_ms(void) {
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return (long long)tv.tv_sec * 1000 + tv.tv_usec / 1000;
}

static char *setup_stage_file(int stage) { return xasprintf("%s/setup-%s.json", P.root, kSetupStageNames[stage]); }

static char *setup_queue_file(void) { return xasprintf("%s/setup-counts.jsonl", P.root); }

/* Stella's data folder, as the launcher hands it on (STELLA_DATA_DIR). */
static char *setup_data_dir(void) {
    const char *dd = getenv("STELLA_DATA_DIR"), *home = getenv("HOME");
    if (P.isolated) return xstrdup(P.isolated_home);
    return dd && *dd ? xstrdup(dd) : xasprintf("%s/.stella", home ? home : "");
}

static char *setup_read_small(const char *path, size_t *len, int *missing);

enum { SETUP_COUNTS_OFF = 0, SETUP_COUNTS_ON = 1, SETUP_COUNTS_UNSURE = -1 };

/* Off when the user turned Stella's anonymous counts off, for a self-hosted server, and
 * while Stella hasn't left telemetry/counts-allowed (ANONYMOUS_COUNTS_ALLOWED_FILE): it is
 * there only while this computer is signed in to a Stella account or uses Stella's model,
 * so a new install, or one signed out on its own AI, counts and sends nothing.
 * Unsure while preferences.json is there but can't be read or parsed (being written,
 * held by another program): nothing is sent or made then, and what waits is kept. */
static int setup_counts_state(void) {
    char *dir, *path, *text;
    size_t len = 0;
    int missing = 0, state = SETUP_COUNTS_ON;
    struct stat allowed;
    if (g_server && !O.backend) return SETUP_COUNTS_OFF;
    dir = setup_data_dir();
    path = xasprintf("%s/telemetry/counts-allowed", dir);
    if (stat(path, &allowed) != 0) {
        state = errno == ENOENT || errno == ENOTDIR ? SETUP_COUNTS_OFF : SETUP_COUNTS_UNSURE;
        free(path); free(dir);
        return state;
    }
    free(path);
    path = xasprintf("%s/preferences.json", dir);
    text = setup_read_small(path, &len, &missing);
    if (!text) {
        state = missing ? SETUP_COUNTS_ON : SETUP_COUNTS_UNSURE;
    } else {
        mj_value *prefs = mj_parse(text, len);
        const mj_value *v;
        if (!prefs || prefs->type != MJ_OBJECT) {
            state = SETUP_COUNTS_UNSURE;
        } else {
            v = mj_get(prefs, "anonymousCountsEnabled");
            if (!v || v->type != MJ_BOOL) v = mj_get(prefs, "telemetryEnabled");
            if (v && v->type == MJ_BOOL && !v->boolean) state = SETUP_COUNTS_OFF;
            /* Waiting for the user's yes where telemetry needs one first (the app asks). */
            v = mj_get(prefs, "telemetryOptIn");
            if (v && v->type == MJ_STRING && strcmp(v->string, "granted")) state = SETUP_COUNTS_OFF;
        }
        mj_free(prefs);
    }
    free(text); free(path); free(dir);
    return state;
}

/* What a read of an id file found (setup_report.h has the rules). */
enum { SETUP_ID_FOUND = 1, SETUP_ID_MISSING = 0, SETUP_ID_UNKNOWN = -1, SETUP_ID_DAMAGED = -2 };

/* A file's text, or NULL with *missing set when it is not there (other failures leave it 0). */
static char *setup_read_small(const char *path, size_t *len, int *missing) {
    char *out = NULL;
    size_t got = 0, cap = 0;
    ssize_t n = 0;
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    *missing = 0;
    if (fd < 0) {
        *missing = errno == ENOENT || errno == ENOTDIR;
        return NULL;
    }
    for (;;) {
        if (cap - got < 4096) {
            cap = cap ? cap * 2 : 8192;
            out = realloc(out, cap + 1);
            if (!out) abort();
        }
        n = read(fd, out + got, cap - got);
        if (n <= 0) break;
        got += (size_t)n;
    }
    close(fd);
    if (n < 0) { free(out); return NULL; }
    out[got] = 0;
    *len = got;
    return out;
}

/* The counts generation now (setup_queue.h) into out (SETUP_GEN_MAX + 1 bytes): 1, or 0
 * while it can't be read. Only read: Stella writes it, whole, by a rename. */
static int setup_counts_gen(char *out) {
    char *dir = setup_data_dir(), *path = xasprintf("%s/telemetry/anonymous-counts-consent", dir), *text;
    size_t len = 0;
    int missing = 0, known;
    text = setup_read_small(path, &len, &missing);
    if (!text) {
        out[0] = 0;
        known = missing && errno == ENOENT; /* only no file at all is the first generation */
    } else {
        known = setup_gen_parse(text, len, out);
    }
    free(text); free(path); free(dir);
    return known;
}

/* The generation a stage starts in, read again a few times before it counts as unknown
 * (what it counts then is never sent: it can't be shown to be from after a turn-off). */
static void setup_stage_gen(char *out) {
    int tries;
    /* Started while counts may not go (off, or not sure): never counted, whatever comes later. */
    if (setup_counts_state() != SETUP_COUNTS_ON) {
        snprintf(out, SETUP_GEN_MAX + 1, "%s", SETUP_GEN_UNKNOWN);
        return;
    }
    for (tries = 0; tries < 4; tries++) {
        if (setup_counts_gen(out)) return;
        usleep(50000);
    }
    snprintf(out, SETUP_GEN_MAX + 1, "%s", SETUP_GEN_UNKNOWN);
}

/* A file that holds no id: damaged once it has stayed that way a while, else maybe being written. */
static int setup_id_settled(const char *path) {
    struct stat st;
    if (stat(path, &st) != 0) return SETUP_ID_UNKNOWN;
    return wall_ms() - ((long long)st.st_mtim.tv_sec * 1000 + st.st_mtim.tv_nsec / 1000000) >= SETUP_ID_SETTLE_MS
               ? SETUP_ID_DAMAGED
               : SETUP_ID_UNKNOWN;
}

static int setup_read_install_id(const char *path, char out[37]) {
    size_t len = 0;
    int missing, found;
    char *text = setup_read_small(path, &len, &missing);
    if (!text) return missing ? SETUP_ID_MISSING : SETUP_ID_UNKNOWN;
    found = setup_install_id_text(text, len, out);
    free(text);
    return found ? SETUP_ID_FOUND : setup_id_settled(path);
}

/* anonymous-counts.json's id, from installs before install-id. */
static int setup_read_legacy_id(const char *path, char out[37]) {
    size_t len = 0;
    int missing, found = SETUP_ID_MISSING;
    char *text = setup_read_small(path, &len, &missing);
    mj_value *json;
    const char *id;
    if (!text) return missing ? SETUP_ID_MISSING : SETUP_ID_UNKNOWN;
    json = mj_parse(text, len);
    if (!json) {
        free(text);
        return setup_id_settled(path);
    }
    id = mj_get_string(json, "installId");
    if (id && setup_is_install_id(id)) {
        memcpy(out, id, 37);
        found = SETUP_ID_FOUND;
    }
    mj_free(json);
    free(text);
    return found;
}

/* Puts body at path only if nothing is there: 1 if this call did, 0 if something was, -1 on failure. */
static int setup_publish(const char *path, const char *body) {
    gchar *nonce = g_uuid_string_random();
    char *tmp = xasprintf("%s.%d.%s.tmp", path, (int)getpid(), nonce);
    size_t len = strlen(body), off = 0;
    int fd = open(tmp, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0600), rc = -1;
    g_free(nonce);
    if (fd >= 0) {
        while (off < len) {
            ssize_t w = write(fd, body + off, len - off);
            if (w <= 0) break;
            off += (size_t)w;
        }
        if (off == len && fsync(fd) == 0) rc = 0;
        close(fd);
    }
    if (rc == 0) {
        /* A hard link never replaces what is there. */
        if (link(tmp, path) == 0) rc = 1;
        else if (errno == EEXIST) rc = 0;
        else if (errno == EPERM || errno == ENOTSUP || errno == EXDEV || errno == ENOSYS || errno == EOPNOTSUPP) {
            /* No hard links on this volume: create it exclusively instead. */
            fd = open(path, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0600);
            if (fd < 0) rc = errno == EEXIST ? 0 : -1;
            else {
                rc = write(fd, body, len) == (ssize_t)len ? 1 : -1;
                fsync(fd);
                close(fd);
            }
        } else rc = -1;
    }
    unlink(tmp);
    free(tmp);
    return rc;
}

/* This install's id (<data>/telemetry/install-id), made on first use; NULL when it can't be
 * read or made right now (the counts then wait). */
static char *setup_install_id(void) {
    char *dir = setup_data_dir(), *folder = xasprintf("%s/telemetry", dir);
    char *path = xasprintf("%s/install-id", folder), *legacy_path = xasprintf("%s/anonymous-counts.json", folder);
    char id[37], legacy[37], *out = NULL;
    int found = setup_read_install_id(path, id), from_legacy, made = 0;
    if (found == SETUP_ID_FOUND) {
        out = xstrdup(id);
        goto done;
    }
    if (found == SETUP_ID_UNKNOWN) goto done;
    from_legacy = setup_read_legacy_id(legacy_path, legacy);
    /* A damaged anonymous-counts.json has no id to give; one that can't be read yet may. */
    if (from_legacy == SETUP_ID_UNKNOWN) goto done;
    if (found == SETUP_ID_DAMAGED) {
        /* Kept beside it for a look later; looked at once more first, in case another process just replaced it. */
        char *aside = xasprintf("%s.damaged-%lld", path, wall_ms());
        int again = setup_read_install_id(path, id), moved = again == SETUP_ID_DAMAGED && rename(path, aside) == 0;
        free(aside);
        if (again == SETUP_ID_FOUND) out = xstrdup(id);
        if (!moved) goto done;
        LOG("counts: install id file held no id; moved aside");
    }
    mkdirs(folder, 0700);
    {
        char *body;
        gchar *fresh = NULL;
        if (from_legacy == SETUP_ID_FOUND) memcpy(id, legacy, 37);
        else {
            fresh = g_uuid_string_random();
            snprintf(id, sizeof id, "%s", fresh);
            g_free(fresh);
        }
        body = xasprintf("%s\n", id);
        made = setup_publish(path, body);
        free(body);
    }
    if (made == 1) {
        out = xstrdup(id);
        LOG("counts: install id %s", from_legacy == SETUP_ID_FOUND ? "carried over" : found == SETUP_ID_DAMAGED ? "replaced" : "made");
    } else if (made == 0 && setup_read_install_id(path, id) == SETUP_ID_FOUND) {
        out = xstrdup(id); /* another process made it first */
    }
done:
    /* Apps and launchers from before install-id read it from anonymous-counts.json. */
    if (out) {
        int missing;
        size_t len;
        char *text = setup_read_small(legacy_path, &len, &missing);
        if (!text && missing) {
            char *body = xasprintf("{\"installId\":\"%s\",\"recorded\":{},\"lastActiveDay\":null,\"queue\":[]}", out);
            setup_publish(legacy_path, body);
            free(body);
        }
        free(text);
    }
    free(dir); free(folder); free(path); free(legacy_path);
    return out;
}

/* The next attempt number of this install's setup (one folder per id), or 0 when there is no id
 * or the folder can't be written. */
static int setup_claim_attempt(const char *id) {
    char *dir, *folder;
    int n, claimed = 0;
    if (!id || !setup_is_install_id(id)) return 0;
    dir = setup_data_dir();
    folder = xasprintf("%s/telemetry/setup-attempts/%s", dir, id);
    if (mkdirs(folder, 0700) == 0) {
        for (n = 1; n <= SETUP_ATTEMPTS_MAX && !claimed; n++) {
            char *path = xasprintf("%s/%d", folder, n);
            int fd = open(path, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0600);
            free(path);
            if (fd >= 0) {
                close(fd);
                claimed = n;
            } else if (errno != EEXIST) break;
        }
        if (!claimed && n > SETUP_ATTEMPTS_MAX) claimed = SETUP_ATTEMPTS_MAX;
    }
    free(dir); free(folder);
    return claimed;
}

/* ---- The queue (setup_queue.h has the rules) ---- */

/* Holds the queue against this launcher's other threads and any other launcher on this root. */
static int setup_queue_lock(void) {
    char *path = xasprintf("%s/setup-counts.lock", P.root);
    int fd;
    pthread_mutex_lock(&setup_queue_mutex);
    fd = open(path, O_CREAT | O_RDWR | O_CLOEXEC, 0600);
    free(path);
    if (fd >= 0)
        while (flock(fd, LOCK_EX) != 0 && errno == EINTR) {}
    return fd;
}

static void setup_queue_unlock(int fd) {
    if (fd >= 0) close(fd);
    pthread_mutex_unlock(&setup_queue_mutex);
}

static void setup_sync_parent(const char *path) {
    char *dir = xstrdup(path), *slash = strrchr(dir, '/');
    if (slash) {
        int fd;
        *slash = 0;
        fd = open(*dir ? dir : "/", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
        if (fd >= 0) {
            fsync(fd);
            close(fd);
        }
    }
    free(dir);
}

/* Replaces path with text, or removes it for "", on disk before it returns. 0, or -1. */
static int setup_write_durable(const char *path, const char *text, mode_t mode) {
    size_t len = strlen(text), off = 0;
    char *tmp;
    int fd, rc = -1;
    if (!len) {
        rc = unlink(path) == 0 || errno == ENOENT ? 0 : -1;
        setup_sync_parent(path);
        return rc;
    }
    tmp = xasprintf("%s.tmp-%d-%lx", path, (int)getpid(), (unsigned long)pthread_self());
    fd = open(tmp, O_CREAT | O_TRUNC | O_WRONLY | O_CLOEXEC, mode);
    if (fd >= 0) {
        while (off < len) {
            ssize_t w = write(fd, text + off, len - off);
            if (w <= 0) break;
            off += (size_t)w;
        }
        if (off == len && fsync(fd) == 0) rc = 0;
        close(fd);
        if (rc == 0 && rename(tmp, path) != 0) rc = -1;
        if (rc == 0) setup_sync_parent(path);
    }
    if (rc != 0) unlink(tmp);
    free(tmp);
    return rc;
}

static void setup_queue_log_dropped(int dropped, int stale) {
    if (stale)
        LOG("counts: left out %d setup event(s) counted before anonymous counts were last turned off", stale);
    if (dropped > stale)
        LOG("counts: left out %d queued setup event(s) the worker would not take (too old, unreadable, or past the queue's size)",
            dropped - stale);
}

/* Saves line, counted in generation gen, in the queue (once per event id), on disk before
 * it returns; left out if the counts were turned off since. With the queue locked. */
static int setup_queue_add_locked(const char *line, const char *gen) {
    char *queue = setup_queue_file(), *text = read_file(queue, NULL), *next, now_gen[SETUP_GEN_MAX + 1];
    int dropped = 0, stale = 0, rc = 0, known = setup_counts_gen(now_gen);
    next = setup_queue_compact(text, line, gen, wall_ms(), known ? now_gen : NULL, &dropped, &stale);
    if (strcmp(next, text ? text : "") && (rc = setup_write_durable(queue, next, 0600)) != 0)
        LOG("counts: could not save a setup event: %s", strerror(errno));
    setup_queue_log_dropped(dropped, stale);
    free(next); free(text); free(queue);
    return rc;
}

static SetupQueueSender g_setup_sender; /* under setup_send_lock */
static pthread_mutex_t setup_sender_mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t setup_sender_cond = PTHREAD_COND_INITIALIZER;
static int setup_sender_running, setup_sender_kicked;

/* One POST of payload: its status (0 when the worker couldn't be reached), and the answer's
 * body and Retry-After. */
static int setup_counts_post(const char *endpoint, const char *payload, char **answer, long long *retry_after_ms) {
    char *queue = setup_queue_file();
    char *file = xasprintf("%s.batch", queue), *data = xasprintf("@%s", file);
    char *body_file = xasprintf("%s.answer", queue), *head_file = xasprintf("%s.answer-headers", queue);
    char *argv[] = {"curl", "-sS", "-o", body_file, "-D", head_file, "-w", "%{http_code}", "--max-time", "10", "-X", "POST",
                    "-H", "Content-Type: application/json", "--data-binary", data, (char *)endpoint, NULL};
    StrList env = base_environment();
    CmdResult r;
    int status = 0;
    *answer = NULL;
    *retry_after_ms = 0;
    if (write_file_atomic(file, payload, strlen(payload), 0600) == 0 && run_cmd(argv, NULL, env.items, NULL, 20, &r) == 0) {
        char *headers = read_file(head_file, NULL);
        status = r.out ? atoi(r.out) : 0;
        *answer = read_file(body_file, NULL);
        *retry_after_ms = setup_queue_retry_after(headers);
        free(headers);
        cmd_free(&r);
    }
    sl_free(&env);
    unlink(file); unlink(body_file); unlink(head_file);
    free(file); free(data); free(body_file); free(head_file); free(queue);
    return status;
}

/* One round of sending: the oldest batch that can go, then what the worker answered
 * removed from the queue. How long until the next round: 0 at once, -1 when nothing waits. */
static long long setup_counts_round(void) {
    SetupQueueSender *s = &g_setup_sender;
    SetupQueueBatch b;
    char removed_ids[SETUP_QUEUE_MAX_EVENTS][37];
    char *queue, *text, *kept, *id = NULL, *payload = NULL, *answer = NULL, *endpoint = NULL;
    const char *env_endpoint = getenv("STELLA_ANONYMOUS_COUNTS_ENDPOINT");
    /* Our own computers (a `.stella-internal` file in the home folder) and copies started with STELLA_COUNTS_INTERNAL=1 count in the development dataset, as Stella does (anonymous-counts.ts). */
    const char *internal_env = getenv("STELLA_COUNTS_INTERNAL"), *home_dir = getenv("HOME");
    char *marker = home_dir && *home_dir ? xasprintf("%s/.stella-internal", home_dir) : NULL;
    int internal = (internal_env && !strcmp(internal_env, "1")) || (marker && file_exists(marker));
    free(marker);
    int production = LAUNCHER_PUBLISHED && LAUNCHER_VERSION != 0 && !P.isolated && !internal;
    char gen[SETUP_GEN_MAX + 1], gen_now[SETUP_GEN_MAX + 1];
    int fd, state, dropped = 0, stale = 0, removed = 0, deferred = 0, status, verdict, known;
    long long now = wall_ms(), retry_after = 0, next;
    memset(&b, 0, sizeof b);
    pthread_mutex_lock(&setup_send_lock);
    if (!s->seed) s->seed = (unsigned)now ^ (unsigned)getpid();
    queue = setup_queue_file();
    state = setup_counts_state();
    fd = setup_queue_lock();
    text = read_file(queue, NULL);
    if (state == SETUP_COUNTS_OFF) {
        /* Turned off: what waits goes too, and nothing is sent. */
        if (text) {
            setup_write_durable(queue, "", 0600);
            LOG("counts: anonymous counts are off; removed the waiting setup events");
        }
        free(text);
        setup_queue_unlock(fd);
        next = -1;
        goto out;
    }
    /* What was counted before the last turn-off goes, once the generation can be read. */
    known = setup_counts_gen(gen);
    kept = setup_queue_compact(text, NULL, NULL, now, known ? gen : NULL, &dropped, &stale);
    if (dropped) {
        setup_write_durable(queue, kept, 0600);
        setup_queue_log_dropped(dropped, stale);
    }
    free(text);
    text = kept;
    if (!*text || state != SETUP_COUNTS_ON || !known) {
        setup_queue_unlock(fd);
        if (*text) LOG("counts: can't read whether anonymous counts are on%s; setup events wait",
                       known ? "" : " (or since when)");
        next = *text ? setup_queue_backoff(s, 0) : -1;
        free(text);
        goto out;
    }
    setup_queue_pick(text, gen, &b);
    free(text);
    setup_queue_unlock(fd);
    if (!b.count) {
        next = -1;
        goto out;
    }
    /* Looked at again just before anything leaves, with the install id: still on, and not
     * turned off (and maybe on again) since the batch was picked. */
    if (!(id = setup_install_id()) || setup_counts_state() != SETUP_COUNTS_ON || !setup_counts_gen(gen_now) ||
        strcmp(gen, gen_now)) {
        next = setup_queue_backoff(s, 0);
        goto out;
    }
    payload = xasprintf("{\"schemaVersion\":1,\"environment\":\"%s\",\"installId\":\"%s\",\"release\":\"0.0.0+l%d\","
                        "\"platform\":\"linux\",\"events\":[%s]}",
                        production ? "production" : "development", id, LAUNCHER_VERSION, b.events);
    endpoint = xstrdup(env_endpoint && *env_endpoint
                           ? env_endpoint
                           : production ? "https://stella-v2-telemetry.fromyou.workers.dev/v1/counts"
                                        : "https://stella-v2-telemetry-dev.fromyou.workers.dev/v1/counts");
    status = setup_counts_post(endpoint, payload, &answer, &retry_after);
    verdict = setup_queue_answer(status, answer, &b, removed_ids, &removed, &deferred);
    if (removed) {
        fd = setup_queue_lock();
        text = read_file(queue, NULL);
        kept = setup_queue_without(text, removed_ids, removed);
        setup_write_durable(queue, kept, 0600);
        free(kept);
        setup_queue_unlock(fd);
        free(text);
    }
    next = setup_queue_after(s, verdict, &b, removed, retry_after);
    LOG("counts: %d setup event(s) to %s: HTTP %d; %d done%s, next try %s%llds", b.count, endpoint, status, removed,
        deferred ? ", some deferred" : "", next == 0 ? "now " : "in ", next > 0 ? (next + 500) / 1000 : 0);
out:
    setup_queue_batch_free(&b);
    free(endpoint); free(answer); free(payload); free(id); free(queue);
    pthread_mutex_unlock(&setup_send_lock);
    return next;
}

/* Sends what can go now (before an exit or relaunch); stops at the first round that can't. */
static void setup_counts_flush(void) {
    int rounds;
    for (rounds = 0; rounds < 8 && setup_counts_round() == 0; rounds++) {}
}

/* Sends what waits, retrying, for as long as the launcher runs; woken by every new event. */
static void *setup_sender_main(void *arg) {
    (void)arg;
    for (;;) {
        long long next = setup_counts_round();
        pthread_mutex_lock(&setup_sender_mutex);
        if (next != 0) {
            struct timespec until;
            clock_gettime(CLOCK_REALTIME, &until);
            if (next > 0) {
                until.tv_sec += (time_t)(next / 1000);
                until.tv_nsec += (long)(next % 1000) * 1000000L;
                if (until.tv_nsec >= 1000000000L) { until.tv_sec++; until.tv_nsec -= 1000000000L; }
            }
            while (!setup_sender_kicked) {
                int rc = next > 0 ? pthread_cond_timedwait(&setup_sender_cond, &setup_sender_mutex, &until)
                                  : pthread_cond_wait(&setup_sender_cond, &setup_sender_mutex);
                if (rc == ETIMEDOUT) break;
            }
        }
        setup_sender_kicked = 0;
        pthread_mutex_unlock(&setup_sender_mutex);
    }
    return NULL;
}

/* Sends behind whatever comes next, and keeps at it. */
static void setup_counts_flush_later(void) {
    pthread_mutex_lock(&setup_sender_mutex);
    if (!setup_sender_running) {
        pthread_t thread;
        if (pthread_create(&thread, NULL, setup_sender_main, NULL) == 0) {
            pthread_detach(thread);
            setup_sender_running = 1;
        }
    }
    setup_sender_kicked = 1;
    pthread_cond_signal(&setup_sender_cond);
    pthread_mutex_unlock(&setup_sender_mutex);
}

static void setup_new_event_id(char out[37]) {
    gchar *fresh = g_uuid_string_random();
    snprintf(out, 37, "%s", fresh);
    g_free(fresh);
}

/* A setup_outcome event's queue line under event_id. Malloc'd. */
static char *setup_count_line(const char *event_id, const char *stage, const char *outcome, const char *step,
                              const char *cause, long long ms, const SetupStartup *startup, int attempt) {
    char *line, *fields = NULL, numbered[32] = "", wire[32] = "";
    long long seconds = ms < 0 ? 0 : (ms + 500) / 1000;
    if (seconds > 7 * 24 * 3600) seconds = 7 * 24 * 3600;
    if (attempt > 0) {
        snprintf(wire, sizeof wire, SETUP_ATTEMPT_MARK "%d", attempt);
        snprintf(numbered, sizeof numbered, " (attempt %d)", attempt);
    }
    if (startup) fields = xasprintf(SETUP_STARTUP_FORMAT, startup->phase ? startup->app_release : "none",
                                    startup->phase ? startup->engine_version : "none",
                                    startup->phase ? startup->termination : "none",
                                    startup->phase ? startup->phase : "not-started");
    line = xasprintf("{\"eventId\":\"%s\",\"occurredAtMs\":%lld,\"event\":{\"type\":\"setup_outcome\",\"stage\":\"%s\","
                     "\"outcome\":\"%s\"%s%s%s%s%s%s,\"seconds\":%lld%s%s}}\n",
                     event_id, wall_ms(), stage, outcome, step ? ",\"step\":\"" : "", step ? step : "", step ? "\"" : "",
                     cause ? ",\"cause\":\"" : "", cause ? cause : "", cause ? "\"" : "", seconds, wire, fields ? fields : "");
    free(fields);
    LOG("counts: setup %s %s%s%s%s%s after %llds%s", stage, outcome, step ? " at " : "", step ? step : "",
        cause ? " " : "", cause ? cause : "", seconds, numbered);
    return line;
}

/* pending: an install's `started` line, kept in the stage file until it is in the queue. */
static void setup_stage_save_pending(int stage, const char *pending) {
    char *file = setup_stage_file(stage), *quoted = pending ? setup_queue_json_string(pending) : NULL;
    char *body = xasprintf("{\"step\":\"%s\",\"startedAtMs\":%lld,\"atMs\":%lld,\"pid\":%d,\"eventId\":\"%s\",\"gen\":\"%s\"%s%s}\n",
                           g_setup[stage].step, g_setup[stage].started_ms, wall_ms(), (int)getpid(),
                           g_setup[stage].event_id, g_setup[stage].gen, quoted ? ",\"pending\":" : "", quoted ? quoted : "");
    setup_write_durable(file, body, 0644);
    free(body);
    free(quoted);
    free(file);
}

static void setup_stage_save(int stage) { setup_stage_save_pending(stage, NULL); }

static void setup_begin(int stage, const char *step) {
    pthread_mutex_lock(&setup_lock);
    if (!g_setup[stage].active) {
        g_setup[stage].active = 1;
        g_setup[stage].started_ms = wall_ms();
        g_setup[stage].step = setup_step_name(step);
        setup_new_event_id(g_setup[stage].event_id);
        setup_stage_gen(g_setup[stage].gen);
        if (stage != SETUP_INSTALL) {
            setup_stage_save(stage);
        } else {
            /* The install id Stella will count under, from the start, and which start this is. */
            int state = setup_counts_state(), attempt = 0, fd;
            char *line = NULL;
            if (state == SETUP_COUNTS_ON) {
                char *id = setup_install_id();
                attempt = setup_claim_attempt(id);
                free(id);
            }
            /* Counted as it starts, so an install that never says how it ended still shows:
             * the stage file holds the line until it is queued, all under the queue's lock. */
            if (state == SETUP_COUNTS_ON) {
                char started_id[37];
                setup_new_event_id(started_id);
                line = setup_count_line(started_id, kSetupStageNames[SETUP_INSTALL], "started", NULL, NULL, 0, NULL, attempt);
            }
            fd = setup_queue_lock();
            if (line) {
                setup_stage_save_pending(stage, line);
                setup_queue_add_locked(line, g_setup[stage].gen);
            }
            setup_stage_save(stage);
            setup_queue_unlock(fd);
            free(line);
        }
    }
    pthread_mutex_unlock(&setup_lock);
    setup_counts_flush_later();
}

/* The step the running stage is on: hydration's own steps run in the install
 * stage for an Electron first install, which hydrates before the window. */
static void setup_step(const char *step) {
    int stage;
    pthread_mutex_lock(&setup_lock);
    stage = g_setup[SETUP_HYDRATE].active ? SETUP_HYDRATE : g_setup[SETUP_INSTALL].active ? SETUP_INSTALL : -1;
    if (stage >= 0 && strcmp(g_setup[stage].step, setup_step_name(step))) {
        g_setup[stage].step = setup_step_name(step);
        setup_stage_save(stage);
    }
    pthread_mutex_unlock(&setup_lock);
}

/* failure: the error's message for "failed", else NULL. The ending goes in the queue
 * under the id the stage file names, and the stage file goes, under the queue's lock. */
static void setup_end(int stage, const char *outcome, const char *failure) {
    char *file, *line = NULL;
    int fd, failed = !strcmp(outcome, "failed");
    pthread_mutex_lock(&setup_lock);
    if (!g_setup[stage].active) {
        pthread_mutex_unlock(&setup_lock);
        return;
    }
    g_setup[stage].active = 0;
    if (stage == SETUP_INSTALL && failed) g_install_failed = 1;
    if (setup_counts_state() == SETUP_COUNTS_ON)
        line = setup_count_line(g_setup[stage].event_id, kSetupStageNames[stage], outcome,
                                strcmp(outcome, "done") ? g_setup[stage].step : NULL,
                                failure ? setup_failure_cause(failure) : NULL, wall_ms() - g_setup[stage].started_ms,
                                stage == SETUP_INSTALL && failed ? &g_setup_startup : NULL, 0);
    file = setup_stage_file(stage);
    fd = setup_queue_lock();
    if (line) setup_queue_add_locked(line, g_setup[stage].gen);
    setup_write_durable(file, "", 0644);
    setup_queue_unlock(fd);
    pthread_mutex_unlock(&setup_lock);
    free(file);
    free(line);
    setup_counts_flush_later();
}

static int setup_active(int stage) {
    int active;
    pthread_mutex_lock(&setup_lock);
    active = g_setup[stage].active;
    pthread_mutex_unlock(&setup_lock);
    return active;
}

/* Self-tests: Stella quits as soon as it is ready, hydration or not
 * (STELLA_LAUNCHER_TEST_QUIT_DURING_SETUP=1), to prove the launcher finishes it. */
static int quit_during_setup_test(void) {
    const char *v = getenv("STELLA_LAUNCHER_TEST_QUIT_DURING_SETUP");
    return O.self_test && v && !strcmp(v, "1");
}

/* Stella quit while hydration still runs: finish it before exiting, so a short
 * first session doesn't leave the install half set up (and set up again from
 * the start next time). 1 when Stella was opened again meanwhile. */
static int finish_setup_before_exit(void) {
    int reopened = 0;
    if (!hydration_running()) return 0;
    LOG("launcher: Stella quit during its first-install setup; finishing that before exiting");
    g_reopened = 0;
    g_finishing_setup = 1;
    /* "Shut down" in the launcher window doesn't wait for it: the next launch resumes. */
    /* Nor for a connection that isn't there: the next start carries on from what it has. */
    while (hydration_running() && !g_reopened && !g_shutdown && !g_hydrate_waiting) usleep(200000);
    g_finishing_setup = 0;
    if (g_hydrate_waiting && !g_reopened) {
        int i;
        LOG("launcher: first-install setup is waiting for the connection; the next start finishes it");
        /* Stops its wait within a quarter second and leaves hydration.json "pending", not a
         * "running" whose launcher is gone. */
        g_hydrate_abandon = 1;
        for (i = 0; i < 20 && hydration_running(); i++) usleep(100000);
        return 0;
    }
    reopened = g_reopened;
    g_reopened = 0;
    if (reopened) LOG("launcher: Stella was opened again while setup finished; starting it");
    else LOG("launcher: first-install setup finished; exiting");
    return reopened;
}

/* At start: a stage file left by an earlier launcher is a stage it never finished,
 * unless its ending is already queued (stopped between the two). Counted under the
 * id it named, so this runs any number of times for one count. */
static void setup_note_abandoned(void) {
    int stage, fd, state = setup_counts_state();
    char *queue = setup_queue_file(), now_gen[SETUP_GEN_MAX + 1];
    fd = setup_queue_lock();
    for (stage = 0; stage < SETUP_STAGES; stage++) {
        char *file = setup_stage_file(stage), *text = read_file(file, NULL);
        mj_value *json = text ? mj_parse(text, strlen(text)) : NULL;
        if (json && state == SETUP_COUNTS_ON) {
            const char *pending = mj_get_string(json, "pending"), *ended = mj_get_string(json, "eventId");
            const mj_value *named = mj_get(json, "gen");
            char event_id[37], *queued, gen[SETUP_GEN_MAX + 1];
            double started = 0, at = 0;
            mj_get_number(json, "startedAtMs", &started);
            mj_get_number(json, "atMs", &at);
            /* The generation it started in (none: a stage file from before them, the first);
             * what it counts is left out if the counts were turned off since. */
            if (!named) gen[0] = 0;
            else if (named->type != MJ_STRING || strlen(named->string) > SETUP_GEN_MAX || strpbrk(named->string, "\t\r\n"))
                snprintf(gen, sizeof gen, "%s", SETUP_GEN_UNKNOWN);
            else snprintf(gen, sizeof gen, "%s", named->string);
            if (setup_counts_gen(now_gen) && strcmp(gen, now_gen)) {
                LOG("counts: setup %s started before anonymous counts were last turned off; not counted",
                    kSetupStageNames[stage]);
                goto done;
            }
            if (pending) setup_queue_add_locked(pending, gen);
            queued = read_file(queue, NULL);
            if (ended && setup_is_install_id(ended)) snprintf(event_id, sizeof event_id, "%s", ended);
            else setup_new_event_id(event_id);
            if (setup_queue_has(queued, event_id)) {
                LOG("counts: setup %s had ended before the launcher stopped; its count waits", kSetupStageNames[stage]);
            } else {
                char *line = setup_count_line(event_id, kSetupStageNames[stage], "abandoned",
                                              setup_step_name(mj_get_string(json, "step")), NULL,
                                              (long long)(at - started), NULL, 0);
                setup_queue_add_locked(line, gen);
                free(line);
            }
            free(queued);
        }
    done:
        if (text) setup_write_durable(file, "", 0644);
        mj_free(json);
        free(text);
        free(file);
    }
    setup_queue_unlock(fd);
    free(queue);
    setup_counts_flush_later();
}

/* ---- First install from an app bundle (Rune) ----
 *
 * Stage 1 (before the window): download the app bundle (scripts/
 * build-app-bundle.mjs: the published tree plus the Rune host and UI boot
 * bundles, the runtime bytecode and React, without node_modules or .git)
 * while Bun downloads, unpack it, fetch the engine and start Stella. Stage 2
 * (hydrate_main, once Stella is ready): check the same commit out in place,
 * sign it, install the packages and prepare the install, then mark
 * hydration.json done; what in Stella needs git or the packages waits on that
 * file meanwhile. Without a bundle (none offered, Electron forced, any step
 * failing) a first install clones and installs before the window, as before. */

static int is_url(const char *s) { return !strncmp(s, "https://", 8) || !strncmp(s, "http://", 7); }

/* A manifest entry's file is relative to the manifest unless it is a URL. */
static char *bundle_resolve(const char *manifest, const char *ref) {
    const char *slash;
    if (is_url(ref) || ref[0] == '/') return xstrdup(ref);
    slash = strrchr(manifest, '/');
    if (!slash) return xstrdup(ref);
    return xasprintf("%.*s/%s", (int)(slash - manifest), manifest, ref);
}

static int extract_tar_gz(const char *archive, const char *dir) {
    StrList env = base_environment();
    char *argv[] = {"tar", "-xzf", (char *)archive, "-C", (char *)dir, NULL};
    CmdResult r;
    int rc = -1;
    mkdirs(dir, 0755);
    if (run_cmd(argv, NULL, env.items, NULL, 600, &r) == 0) {
        if (r.code == 0) rc = 0;
        else set_error("could not unpack %s: %s", archive, r.err);
        cmd_free(&r);
    }
    sl_free(&env);
    return rc;
}

/* Stage 1's download: leaves P.app holding the bundle and S.bundle_commit set. 0 when it is in
 * place; 1 when the manifest, read whole, has no bundle for this computer (the one case a first
 * install clones instead); -1 with the error set otherwise, marked worth trying again when it is
 * the network's or the announced files came back missing or damaged. */
/* The engine named in the app bundle's manifest (the bundle's own launcher.json pin), fetched
 * beside the bundle rather than after it; ensure_engine joins it. */
typedef struct { char *version, *url, *sha, *member; } EngineAsset;

static void *bundle_engine_main(void *arg) {
    EngineAsset *a = arg;
    if (install_engine_asset(a->version, a->url, a->sha, a->member, 0) != 0)
        LOG("install: early stella-engine download failed (%s); trying again", last_error());
    free(a->version); free(a->url); free(a->sha); free(a->member); free(a);
    return NULL;
}

static void start_bundle_engine_prefetch(const mj_value *engine) {
    const char *version = mj_get_string(engine, "version"), *url = mj_get_string(engine, "url");
    const char *sha = mj_get_string(engine, "sha256"), *member = mj_get_string(engine, "member");
    EngineAsset *a;
    if (O.engine_bin || g_engine_prefetching || !version || !url || !sha) return;
    a = calloc(1, sizeof *a);
    if (!a) return;
    a->version = xstrdup(version); a->url = xstrdup(url); a->sha = xstrdup(sha);
    a->member = member ? xstrdup(member) : NULL;
    if (pthread_create(&g_engine_prefetch, NULL, bundle_engine_main, a) == 0) {
        g_engine_prefetching = 1;
    } else {
        free(a->version); free(a->url); free(a->sha); free(a->member); free(a);
    }
}

static int bundle_install(const char *manifest) {
    char *text = is_url(manifest) ? fetch(manifest, 0) : read_file(manifest, NULL);
    mj_value *json = text ? mj_parse(text, strlen(text)) : NULL;
    const mj_value *platform = mj_get(mj_get(json, "platforms"), platform_key());
    const mj_value *history = mj_get(json, "history");
    const char *commit = mj_get_string(json, "commit"), *file, *sha;
    const char *history_file = mj_get_string(history, "url"), *history_sha = mj_get_string(history, "sha256");
    char *url = NULL, *archive = xasprintf("%s/app-bundle.tar.gz", P.runtimes);
    double started = now_seconds();
    int rc = -1;
    file = mj_get_string(platform, "url");
    if (!file) file = mj_get_string(platform, "file");
    sha = mj_get_string(platform, "sha256");
    if (!text) {
        /* fetch set why (and whether to try again); a local manifest that isn't there is the install's. */
        if (!is_url(manifest)) set_error("could not read the app bundle manifest %s", manifest);
        goto out;
    }
    if (!json || !commit || !mj_get(json, "platforms")) {
        /* Announced, fetched and not a manifest (cut short, an error page): fetched again. */
        set_error("the app bundle manifest %s is not a readable manifest", manifest);
        if (is_url(manifest)) mark_error_bad_content(manifest);
        goto out;
    }
    if (!platform) {
        LOG("install: the app bundle manifest has no %s bundle; cloning instead", platform_key());
        rc = 1;
        goto out;
    }
    if (!file || !sha) {
        set_error("the app bundle manifest's %s bundle has no file or checksum", platform_key());
        if (is_url(manifest)) mark_error_bad_content(manifest);
        goto out;
    }
    url = bundle_resolve(manifest, file);
    start_bundle_engine_prefetch(mj_get(platform, "engine"));
    progress_show("Downloading Stella…", 0.05, 0.60);
    LOG("install: app bundle %.12s from %s", commit, url);
    if (download(url, archive, sha) != 0) goto out;
    remove_tree(P.app_staging);
    if (extract_tar_gz(archive, P.app_staging) != 0) goto out;
    if (rename(P.app_staging, P.app) != 0) { set_error("could not move the app into place: %s", strerror(errno)); goto out; }
    state_reset_install();
    if (!history_file) history_file = mj_get_string(history, "file");
    pthread_mutex_lock(&state_lock);
    S.bundle_commit = xstrdup(commit);
    if (history_file && history_sha) {
        S.bundle_history_url = bundle_resolve(manifest, history_file);
        S.bundle_history_sha256 = xstrdup(history_sha);
    }
    pthread_mutex_unlock(&state_lock);
    state_save();
    LOG("install: app bundle in place in %.1fs", now_seconds() - started);
    rc = 0;
out:
    if (rc != 0) remove_tree(P.app_staging);
    unlink(archive);
    free(archive);
    free(url);
    mj_free(json);
    free(text);
    return rc;
}

static pthread_t g_hydrate_thread;
static int g_hydrating;
/* This hydration signed its checkout: a try after that only installs the packages. */
static int g_hydrate_signed;
static volatile int g_hydrate_finished;
static const char *g_hydrate_step = "pending";

static void hydration_write(const char *status, const char *error) {
    char *q_status = mj_quote(status), *q_step = mj_quote(g_hydrate_step), *q_error = mj_quote(error ? error : "");
    /* waitingForConnection: still running, held up by the network (app-hydration.ts). */
    char *body = xasprintf("{\"status\":%s,\"pid\":%d,\"step\":%s%s%s%s}\n", q_status, (int)getpid(), q_step,
                           error ? ",\"error\":" : "", error ? q_error : "",
                           g_hydrate_waiting == NET_RETRY_NETWORK && !strcmp(status, "running")
                               ? ",\"waitingForConnection\":true" : "");
    write_file_atomic(P.hydration_file, body, strlen(body), 0644);
    free(body); free(q_status); free(q_step); free(q_error);
}

static int hydrate_stop_asked(void) { return g_hydrate_abandon; }

static void hydrate_waiting(int kind) {
    g_hydrate_waiting = kind;
    hydration_write("running", NULL);
}

static void hydration_step(const char *step) {
    setup_step(step);
    g_hydrate_step = step;
    hydration_write("running", NULL);
    LOG("hydrate: %s", step);
}

#define HGIT(...) git_run((const char *const[]){"--git-dir", git_dir, "--work-tree", P.app, __VA_ARGS__, NULL}, P.app, NULL)

/* Stage 2: the git checkout of the bundle's commit, its signature, the packages. */
/* The bundle's history from the CDN, one pack indexed into git_dir: what the
 * fetch below gets from the upstream, without waiting on it (Artifacts serves a
 * fresh fetch at ~1.5 MB/s, ~50 s for Stella's history; the pack is a third
 * of the size from the CDN). 0 once git_dir holds the commit. */
static int hydrate_history(const char *git_dir, const char *commit) {
    char *url = NULL, *sha = NULL, *pack_dir, *pack, *idx, *rev, *object;
    double started = now_seconds();
    int rc = -1;
    pthread_mutex_lock(&state_lock);
    if (S.bundle_history_url && S.bundle_history_sha256) {
        url = xstrdup(S.bundle_history_url);
        sha = xstrdup(S.bundle_history_sha256);
    }
    pthread_mutex_unlock(&state_lock);
    if (!url) return -1;
    pack_dir = xasprintf("%s/objects/pack", git_dir);
    pack = xasprintf("%s/pack-stella-history.pack", pack_dir);
    idx = xasprintf("%s/pack-stella-history.idx", pack_dir);
    rev = xasprintf("%s/pack-stella-history.rev", pack_dir);
    object = xasprintf("%s^{commit}", commit);
    mkdirs(pack_dir, 0755);
    if (download(url, pack, sha) == 0) {
        CmdResult r;
        char *out = git_run((const char *const[]){"--git-dir", git_dir, "index-pack", pack, NULL}, P.app, NULL);
        if (out && git_raw((const char *const[]){"--git-dir", git_dir, "cat-file", "-e", object, NULL}, P.app, NULL, &r) == 0) {
            if (r.code == 0) rc = 0;
            else set_error("the history pack has no %.12s", commit);
            cmd_free(&r);
        }
        free(out);
    }
    if (rc == 0) {
        LOG("hydrate: history from the app bundle in %.1fs", now_seconds() - started);
    } else {
        LOG("hydrate: no history from the app bundle (%s); fetching it", last_error());
        unlink(pack); unlink(idx); unlink(rev);
    }
    free(url); free(sha); free(pack_dir); free(pack); free(idx); free(rev); free(object);
    return rc;
}

/* The packages install while git checks the commit out: neither needs the
 * other (prepare-install, which reads HEAD, runs once both are done). */
typedef struct { int rune; pthread_t thread; int started; } PackagesBeside;

static void *packages_beside_main(void *arg) {
    PackagesBeside *p = arg;
    setpriority(PRIO_PROCESS, (id_t)syscall(SYS_gettid), 10);
    if (prepare_packages(p->rune, 1) != 0)
        LOG("hydrate: packages beside git failed (%s); trying again after it", last_error());
    return NULL;
}

static void packages_beside_join(PackagesBeside *p) {
    if (!p->started) return;
    pthread_join(p->thread, NULL);
    p->started = 0;
}

static int hydrate(int rune) {
    char *git_dir = xasprintf("%s/.git-hydrate", P.app), *final_dir = xasprintf("%s/.git", P.app);
    char *commit, *remote = NULL, *token = NULL, *out = NULL, *head = NULL;
    const char *branch = O.source_ref ? O.source_ref : upstream_branch();
    StrList auth = {0};
    PackagesBeside packages = {rune, 0, 0};
    int rc = -1, placed = 0, have_commit = 0;
    pthread_mutex_lock(&state_lock);
    commit = S.bundle_commit ? xstrdup(S.bundle_commit) : NULL;
    pthread_mutex_unlock(&state_lock);
    /* Trying again after the checkout was signed: only the packages are left. */
    if (!commit && g_hydrate_signed && file_exists(final_dir)) goto packages_step;
    if (!commit) { set_error("no app bundle to hydrate"); goto out; }

    hydration_step("git");
    if (g_bun_bin && pthread_create(&packages.thread, NULL, packages_beside_main, &packages) == 0) packages.started = 1;
    if (ensure_git() != 0) goto out;
    if (O.source) {
        remote = xstrdup(O.source);
    } else {
        char *header;
        if (bootstrap_access(&remote, &token) != 0) goto out;
        header = xasprintf("GIT_CONFIG_VALUE_0=Authorization: Bearer %s", token);
        sl_push(&auth, "GIT_CONFIG_COUNT=2");
        sl_push(&auth, "GIT_CONFIG_KEY_0=http.extraHeader");
        sl_push(&auth, header);
        sl_push(&auth, "GIT_CONFIG_KEY_1=protocol.version");
        sl_push(&auth, "GIT_CONFIG_VALUE_1=1");
        free(header);
    }
    /* What an earlier try fetched (the connection cut it off) is kept and used again. */
    if (file_exists(git_dir)) {
        char *valid = HGIT("rev-parse", "--git-dir");
        if (valid) LOG("hydrate: using what an earlier try fetched");
        else remove_tree(git_dir);
        free(valid);
    }
    if (!(out = HGIT("init", "-q"))) goto out;
    free(out);
    if (!(out = HGIT("symbolic-ref", "HEAD", "refs/heads/" LOCAL_BRANCH))) goto out;
    free(out);
    {
        char *had = HGIT("config", "--get", "remote." UPSTREAM_REMOTE_NAME ".url");
        out = had ? HGIT("remote", "set-url", UPSTREAM_REMOTE_NAME, remote)
                  : HGIT("remote", "add", UPSTREAM_REMOTE_NAME, remote);
        free(had);
    }
    if (!out) goto out;
    free(out);
    out = NULL;
    {
        char *object = xasprintf("%s^{commit}", commit);
        CmdResult r;
        if (git_raw((const char *const[]){"--git-dir", git_dir, "cat-file", "-e", object, NULL}, P.app, NULL, &r) == 0) {
            have_commit = r.code == 0;
            cmd_free(&r);
        }
        free(object);
    }
    if (!have_commit) {
        clear_error_transient();
        have_commit = hydrate_history(git_dir, commit) == 0;
        /* The history pack's download was cut off: the next try resumes it (its .download stays)
         * rather than fetching all of history from git over the same connection. */
        if (!have_commit && last_error_transient() == NET_RETRY_NETWORK) goto out;
    }
    if (have_commit) {
        /* The upstream's branch as of the bundle; Stella fetches what came after. */
        char *ref = O.source_ref ? xasprintf("refs/remotes/%s/%s", UPSTREAM_REMOTE_NAME, branch) : xstrdup(PUBLISHED_REF);
        out = HGIT("update-ref", ref, commit);
        free(ref);
        if (!out) goto out;
        free(out);
    } else {
        double started = now_seconds();
        for (;;) {
            char *refspec = O.source_ref
                                ? xasprintf("+refs/heads/%s:refs/remotes/%s/%s", branch, UPSTREAM_REMOTE_NAME, branch)
                                : xasprintf("+refs/heads/%s:%s", branch, PUBLISHED_REF);
            out = git_net((const char *const[]){"--git-dir", git_dir, "fetch", "-q", "--no-tags", UPSTREAM_REMOTE_NAME,
                                                refspec, NULL},
                          P.app, auth.items ? (const char *const *)auth.items : NULL, remote);
            free(refspec);
            if (out || O.source_ref || !fall_back_to_legacy_branch()) break;
            branch = upstream_branch();
        }
        if (!out) goto out;
        free(out);
        LOG("hydrate: fetched %s in %.1fs", branch, now_seconds() - started);
    }
    {
        char *object = xasprintf("%s^{commit}", commit);
        CmdResult r;
        int ran = git_raw((const char *const[]){"--git-dir", git_dir, "cat-file", "-e", object, NULL}, P.app, NULL,
                          &r) == 0;
        int have = ran && r.code == 0;
        if (ran) cmd_free(&r);
        free(object);
        if (!have) {
            /* The branch moved past the bundle's commit without keeping it: ask for it by name. */
            out = git_net((const char *const[]){"--git-dir", git_dir, "fetch", "-q", "--no-tags", UPSTREAM_REMOTE_NAME,
                                                commit, NULL},
                          P.app, auth.items ? (const char *const *)auth.items : NULL, remote);
            if (!out) goto out;
            free(out);
        }
    }
    if (!(out = HGIT("update-ref", "refs/heads/" LOCAL_BRANCH, commit))) goto out;
    free(out);
    if (!(out = HGIT("config", "branch." LOCAL_BRANCH ".remote", UPSTREAM_REMOTE_NAME))) goto out;
    free(out);
    if (!(out = HGIT("config", "branch." LOCAL_BRANCH ".merge", "refs/heads/" LOCAL_BRANCH))) goto out;
    free(out);
    /* The index from the commit, against the files already there. */
    if (!(out = HGIT("reset", "-q"))) goto out;
    free(out);
    if (!(out = HGIT("status", "--porcelain=v1", "--untracked-files=no"))) goto out;
    if (*out) {
        set_error("the app bundle differs from %.12s: %.300s", commit, out);
        goto out;
    }
    free(out);
    out = NULL;
    if (rename(git_dir, final_dir) != 0) { set_error("could not move .git into place: %s", strerror(errno)); goto out; }
    placed = 1;
    {
        /* init with --work-tree records it; a clone does not. */
        CmdResult r;
        if (git_raw((const char *const[]){"config", "--unset", "core.worktree", NULL}, P.app, NULL, &r) == 0) cmd_free(&r);
    }

    hydration_step("sign");
    if (!g_signer && !(g_signer = signer_create())) goto out;
    if (!(head = sign_head(commit))) goto out;
    /* A signed checkout: from here on the launcher treats it as installed,
     * and installs what is missing before the window if this run stops. */
    pthread_mutex_lock(&state_lock);
    free(S.bundle_commit);
    free(S.bundle_history_url);
    free(S.bundle_history_sha256);
    S.bundle_commit = S.bundle_history_url = S.bundle_history_sha256 = NULL;
    pthread_mutex_unlock(&state_lock);
    state_save();
    placed = 0;
    g_hydrate_signed = 1;

packages_step:
    hydration_step("packages");
    packages_beside_join(&packages);
    {
        char *prepared = prepare_with(rune, 1);
        if (!prepared) goto out;
        free(prepared);
    }
    rc = 0;
out:
    packages_beside_join(&packages);
    if (rc != 0) {
        /* Kept when the network cut it off: the next try fetches only what is missing. */
        if (!last_error_transient()) remove_tree(git_dir);
        /* An unsigned checkout would read as changed outside Stella. */
        if (placed) remove_tree(final_dir);
    }
    sl_free(&auth);
    free(out); free(head); free(remote); free(token); free(commit); free(git_dir); free(final_dir);
    return rc;
}

static void *hydrate_main(void *arg) {
    double started = now_seconds();
    (void)arg;
    /* Behind the open window: never ahead of it for the CPU. */
    setpriority(PRIO_PROCESS, (id_t)syscall(SYS_gettid), 10);
    NetWait wait = {0};
    int rc;
    /* Stella is open meanwhile and only waits on hydration.json for what needs git or the
     * packages, so the connection gets longer here than before the window. */
    wait.budget = env_seconds("STELLA_LAUNCHER_HYDRATE_WAIT_SECONDS", 1800);
    g_hydrate_signed = 0;
    setup_begin(SETUP_HYDRATE, "git");
    for (;;) {
        clear_error_transient();
        rc = hydrate(1);
        if (rc == 0 || !last_error_transient() || g_hydrate_abandon) break;
        if (!net_wait(&wait, hydrate_stop_asked, hydrate_waiting)) break;
        LOG("hydrate: trying again from %s", g_hydrate_step);
    }
    if (rc != 0 && g_hydrate_abandon) {
        /* The next start (or Stella's) carries on from what is here, in the same setup stage. */
        LOG("hydrate: stopped waiting for the connection at %s; the next start carries on", g_hydrate_step);
        hydration_write("pending", NULL);
    } else if (rc == 0) {
        g_hydrate_step = "done";
        hydration_write("done", NULL);
        LOG("hydrate: done in %.1fs", now_seconds() - started);
        setup_end(SETUP_HYDRATE, "done", NULL);
    } else {
        char *error = xstrdup(last_error());
        LOG("hydrate: failed at %s: %s", g_hydrate_step, error);
        hydration_write("failed", error);
        setup_end(SETUP_HYDRATE, "failed", error);
        free(error);
    }
    setup_counts_flush();
    g_hydrate_finished = 1;
    return NULL;
}

static int hydration_running(void) { return g_hydrating && !g_hydrate_finished; }

/* Forgets a finished hydration job, so the next app bundle (another install's, or this one's after
 * a reinstall) hydrates instead of reading as already done. */
static void hydration_retire(void) {
    if (!g_hydrating || !g_hydrate_finished) return;
    g_hydrating = 0;
    g_hydrate_finished = 0;
    g_hydrate_step = "pending";
}

static void hydrate_start(void) {
    if (hydration_running()) return;
    hydration_retire();
    g_hydrate_waiting = g_hydrate_abandon = 0;
    if (pthread_create(&g_hydrate_thread, NULL, hydrate_main, NULL) == 0) {
        pthread_detach(g_hydrate_thread);
        g_hydrating = 1;
    } else {
        hydration_write("failed", "could not start hydration");
    }
}

/* Electron chosen by hand (--engine or the environment): a first install then clones, since the app
 * bundle is for Rune. */
static int electron_forced(void) {
    if (source_is_rune_only()) return 0;
    return O.engine && strcmp(O.engine, "rune") != 0;
}

static char *prepare_for_launch_steps(void);

static char *prepare_for_launch(void) {
    char *result = prepare_for_launch_steps();
    join_engine_prefetch();
    return result;
}

static char *prepare_for_launch_steps(void) {
    char *git_dir;
    int found;
    mkdirs(P.root, 0755);
    mkdirs(P.logs, 0755);
    mkdirs(P.runtimes, 0755);
    start_bun_prefetch();
    /* Opening Stella again (or a restart) while hydration still installs the packages waits
     * for it, rather than installing them a second time beside it in the same folder. First:
     * until hydration places .git the app folder still reads as the bundle, and Stella started
     * from it then finds the half-installed packages and fails. Before the server file is read:
     * a switch to another install (a self-hosted server) must not start while this install's
     * hydration still signs, saves and installs in it. */
    if (hydration_running()) {
        LOG("launcher: first-install setup is still running; waiting for it before starting Stella");
        progress_show("Finishing setup…", 0.40, 0.90);
        /* Not for a connection that isn't there: hydration stops waiting for it, and this start
         * picks up where it left off. */
        while (hydration_running()) {
            if (g_hydrate_waiting && !g_hydrate_abandon) {
                LOG("launcher: setup is waiting for the connection; it carries on after this start");
                g_hydrate_abandon = 1;
            }
            usleep(250000);
        }
    }
    follow_server_file();

    git_dir = xasprintf("%s/.git", P.app);
    /* Hydration moves its checkout into place, then signs it and only then forgets the
     * bundle's commit: a launcher stopped in between (killed, the computer shut down)
     * leaves a checkout it never signed, which would read as changed outside Stella.
     * Hydration sets it up again instead. */
    if (S.bundle_commit && !g_hydrating && file_exists(git_dir) && file_exists(P.app)) {
        LOG("hydrate: an earlier hydration stopped before signing its checkout; hydrating again");
        remove_tree(git_dir);
    }
    /* A first install, or trying one again after it failed: counted until Stella is ready. */
    if (!file_exists(git_dir) && (!file_exists(P.app) || g_install_failed)) setup_begin(SETUP_INSTALL, "bootstrap");
    if (!file_exists(git_dir) && !file_exists(P.app) && !electron_forced()) {
        /* A first install: from the app bundle when there is one. */
        const char *manifest = getenv("STELLA_LAUNCHER_BUNDLE_MANIFEST");
        int published_manifest = !(manifest && *manifest) && !O.source && !O.backend && !g_server;
        if (!(manifest && *manifest) && !O.source) {
            char *remote = NULL, *token = NULL;
            int reached;
            setup_step("bootstrap");
            reached = bootstrap_access(&remote, &token) == 0;
            if (reached) manifest = g_bundle_manifest;
            else LOG("install: bootstrap failed (%s)", last_error());
            free(remote);
            free(token);
            /* The clone would ask the same servers: wait for the connection instead (net_wait). */
            if (!reached && last_error_transient()) { free(git_dir); return NULL; }
        }
        if (manifest && *manifest) setup_step("bundle");
        g_setup_published_bundle = 0;
        if (manifest && *manifest) {
            int bundled = bundle_install(manifest);
            if (bundled == 0) {
                g_setup_published_bundle = published_manifest;
            } else if (bundled < 0) {
                /* An announced bundle that didn't arrive is tried again (resumed, or fetched clean
                 * when it was damaged), never thrown over for a clone: that is minutes slower and
                 * asks the same servers. Only a manifest without this computer's bundle clones. */
                LOG("install: the app bundle failed (%s)%s", last_error(),
                    last_error_transient() ? "; trying it again" : "");
                free(git_dir);
                return NULL;
            }
        }
    }
    if (!file_exists(git_dir) && S.bundle_commit && file_exists(P.app)) {
        free(git_dir);
        if (!g_signer && !(g_signer = signer_create())) return NULL;
        if (!P.isolated && !O.self_test) install_desktop_entry();
        start_engine_prefetch();
        if (rune_only_unmet()) return NULL;
        if (engine_requested()) {
            /* Rune opens from the bundle; hydration follows once it is up. */
            setup_step("bun");
            if (ensure_bun() != 0) return NULL;
            setup_step("engine");
            if (ensure_engine() != 0) return NULL;
            setup_step("start");
            g_bundle_stage = 1;
            if (!g_hydrating) {
                g_hydrate_step = "pending";
                hydration_write("pending", NULL);
            }
            LOG("install: starting stella-engine %s from the app bundle %.12s; hydrating once Stella is up",
                g_engine_version, S.bundle_commit);
            return xstrdup(g_engine_bin);
        }
        /* Electron needs the packages: hydrate before the window. */
        LOG("install: Electron starts here; hydrating the app bundle first");
        progress_show("Setting things up…", 0.40, 0.90);
        setup_step("bun");
        if (ensure_bun() != 0) return NULL;
        if (hydrate(0) != 0) return NULL;
        git_dir = xasprintf("%s/.git", P.app);
    }
    g_bundle_stage = 0;
    setup_step("git");
    if (ensure_git() != 0) { free(git_dir); return NULL; }
    if (!g_signer && !(g_signer = signer_create())) { free(git_dir); return NULL; }
    if (!file_exists(git_dir)) {
        char *head;
        free(git_dir);
        setup_step("source");
        if (clone_source() != 0) return NULL;
        setup_step("sign");
        if (!(head = sign_head(NULL))) return NULL;
        free(head);
        state_reset_install();
    } else {
        free(git_dir);
    }
    if (!P.isolated && !O.self_test) install_desktop_entry();

    /* Stella's own move of the checkout, cut short, is settled first: never shown as a change made
     * outside Stella, never kept as a mix of two versions. */
    settle_interrupted_move();
    exclude_merge_temps();
    outside_free(&g_outside);
    found = outside_changes(&g_outside);
    if (found < 0) {
        char *msg = xasprintf("Stella's files could not be checked: %s", last_error());
        set_error("%s", msg);
        free(msg);
        return NULL;
    }
    if (found > 0) {
        LOG("verify: %zu file(s) changed outside Stella since the last signed version (HEAD %.12s, tree %.12s)",
            g_outside.paths.count, g_outside.head, g_outside.tree);
        set_error("Some of Stella's files were changed outside Stella.");
        return NULL;
    }
    LOG("verify: HEAD signed and clean");
    heal_returned_version();
    take_published_engine_version();
    if (rune_only_unmet()) return NULL;
    start_engine_prefetch();
    setup_step("bun");
    if (ensure_bun() != 0) return NULL;
    {
        int rune = engine_requested();
        char *electron;
        setup_step("packages");
        electron = prepare(rune);
        if (!electron || !rune) {
            if (electron) setup_step("start");
            return electron;
        }
        free(electron);
        setup_step("engine");
        if (ensure_engine() != 0) return NULL;
        setup_step("start");
        LOG("launcher: starting stella-engine %s (%s) instead of Electron", g_engine_version, g_engine_bin);
        return xstrdup(g_engine_bin);
    }
}

/* Repair: one bounded pass of the user's own model at the checkout
 * (packages/desktop/scripts/launcher-repair.mjs, taken from the last version
 * that started so a broken checkout can't break its own repair). It commits
 * its fix; the launcher signs it. Returns NULL, or why it didn't work. */
static char *repair(const char *failure, const StrList *output) {
    char *work = xasprintf("%s/repair", P.root);
    char *script = xasprintf("%s/launcher-repair.mjs", work);
    char *failure_file = xasprintf("%s/failure.txt", work), *result_file = xasprintf("%s/result.json", work);
    char *repair_log = xasprintf("%s/repair.log", P.logs);
    char *known_good = NULL, *text = NULL, *user_data = NULL, *data_dir = NULL, *why = NULL, *data = NULL;
    char timeout_text[16];
    const char *source = NULL;
    double timeout = env_seconds("STELLA_LAUNCHER_REPAIR_SECONDS", 600), started;
    StrList env = {0}, argv = {0};
    GString *details = g_string_new(failure ? failure : "");
    CmdResult r = {0};
    mj_value *json = NULL;
    size_t i;
    g_repair_used = 1;
    if (ensure_git() != 0 || (!g_bun_bin && ensure_bun() != 0) || !g_signer) {
        why = xasprintf("Repair couldn't set itself up: %s", last_error());
        goto out;
    }
    mkdirs(work, 0755);
    known_good = has_known_good() ? GIT("rev-parse", KNOWN_GOOD_REF) : NULL;
    if (known_good) {
        char *spec = xasprintf("%s:packages/desktop/scripts/launcher-repair.mjs", known_good);
        text = GIT("show", spec);
        free(spec);
        if (text) source = known_good;
    }
    if (!text && (text = GIT("show", "HEAD:packages/desktop/scripts/launcher-repair.mjs"))) source = "HEAD";
    if (!text) {
        why = xstrdup("This version of Stella can't repair itself.");
        goto out;
    }
    write_file_atomic(script, text, strlen(text), 0644);
    g_string_append(details, "\n\nOutput:\n");
    for (i = 0; output && i < output->count; i++) g_string_append_printf(details, "%s\n", output->items[i]);
    write_file_atomic(failure_file, details->str, details->len, 0600);
    unlink(result_file);
    if (P.isolated) {
        user_data = xstrdup(P.isolated_user_data);
        data_dir = xstrdup(P.isolated_home);
    } else {
        const char *config = getenv("XDG_CONFIG_HOME"), *home = getenv("HOME"), *dd = getenv("STELLA_DATA_DIR");
        user_data = config && *config ? xasprintf("%s/Stella", config) : xasprintf("%s/.config/Stella", home ? home : "");
        data_dir = dd && *dd ? xstrdup(dd) : xasprintf("%s/.stella", home ? home : "");
    }
    env = base_environment();
    env_set(&env, "STELLA_GIT_BIN", g_git->bin);
    if (!O.backend && g_server) env_set(&env, "STELLA_LAUNCHER_SERVER_ID", g_server->server_id);
    snprintf(timeout_text, sizeof timeout_text, "%d", (int)timeout);
    {
        const char *args[] = {g_bun_bin, script, "--app", P.app, "--data-dir", data_dir, "--user-data", user_data,
                              "--work", work, "--failure", failure_file, "--log", P.electron_log,
                              "--known-good", known_good ? known_good : "", "--backend", backend_url(),
                              "--timeout", timeout_text, "--result", result_file, NULL};
        for (i = 0; args[i]; i++) sl_push(&argv, args[i]);
    }
    LOG("repair: running the repair from %.12s (%ds)", source, (int)timeout);
    started = now_seconds();
    if (run_cmd(argv.items, P.app, env.items, repair_log, timeout + 60, &r) != 0 || r.timed_out) {
        why = xstrdup(r.timed_out ? "Repair ran out of time." : "Repair couldn't start.");
        goto out;
    }
    data = read_file(result_file, NULL);
    json = data ? mj_parse(data, strlen(data)) : NULL;
    if (!json) {
        why = xstrdup("Repair stopped without an answer.");
        goto out;
    }
    {
        const mj_value *ok = mj_get(json, "ok");
        const char *message = mj_get_string(json, "message"), *route = mj_get_string(json, "route");
        LOG("repair: %s finished in %ds: %s", route ? route : "?", (int)(now_seconds() - started), message ? message : "");
        if (!ok || ok->type != MJ_BOOL || !ok->boolean) {
            why = xstrdup(message && *message ? message : "Repair couldn't fix it.");
            goto out;
        }
    }
    {
        char *signed_head = sign_head(NULL);
        if (!signed_head) {
            why = xasprintf("Repair couldn't save its fix: %s", last_error());
            goto out;
        }
        free(signed_head);
    }
    g_repaired = 1;
out:
    if (why) LOG("repair: %s", why);
    cmd_free(&r);
    mj_free(json);
    sl_free(&env);
    sl_free(&argv);
    g_string_free(details, TRUE);
    free(work); free(script); free(failure_file); free(result_file); free(repair_log);
    free(known_good); free(text); free(user_data); free(data_dir); free(data);
    return why;
}

/* The stella-engine version a commit's launcher.json pins, or NULL. */
static char *pinned_engine(const char *rev) {
    char *spec = xasprintf("%s:packages/desktop/launcher.json", rev), *text = GIT("show", spec), *version = NULL;
    mj_value *json = text ? mj_parse(text, strlen(text)) : NULL;
    const char *v = mj_get_string(mj_get(json, "stellaEngine"), "version");
    if (v) version = xstrdup(v);
    mj_free(json);
    free(text);
    free(spec);
    return version;
}

/* A version from before Stella pinned a stella-engine (Electron only) moves on
 * through its own Electron-era update code, and on some computers that never
 * applies a version that pins one: those installs sat on the last Electron
 * version for days while their launcher kept updating. At start, when HEAD pins
 * no engine and the published version does, move to it the way a failed start
 * does (pull_forward_after_failure). If it can't start, the engine fallback
 * brings this version back, and the version Stella went back from isn't taken
 * again (RETURNED_FROM_REF). */
static void take_published_engine_version(void) {
    char *head_engine = NULL, *head = NULL, *tip = NULL, *tip_engine = NULL, *fled = NULL, *to = NULL, *git_dir;
    int has_git;
    if (!g_git || !g_signer || O.engine || O.engine_bin) return;
    git_dir = xasprintf("%s/.git", P.app);
    has_git = file_exists(git_dir);
    free(git_dir);
    if (!has_git || (head_engine = pinned_engine("HEAD"))) goto out;
    if (!checkout_clean()) {
        LOG("engine-version: this version pins no engine, but the checkout has uncommitted changes; not moving it");
        goto out;
    }
    if (!(head = GIT("rev-parse", "HEAD"))) goto out;
    if (!(tip = fetch_published())) {
        LOG("engine-version: couldn't check the published version: %s", last_error());
        goto out;
    }
    if (is_ancestor(tip, head) || !(tip_engine = pinned_engine(tip))) goto out;
    if ((fled = ref_commit(RETURNED_FROM_REF)) && is_ancestor(tip, fled)) {
        LOG("engine-version: the published %.12s is the version Stella went back from; not taking it again", tip);
        goto out;
    }
    if (!(to = onto_published(head, tip))) {
        LOG("engine-version: %.12s and the published %.12s don't merge cleanly; leaving it", head, tip);
        goto out;
    }
    progress_show("Updating Stella…", 0.30, 0.40);
    if (advance_head(to) != 0) {
        LOG("engine-version: moving to %.12s failed: %s", to, last_error());
        goto out;
    }
    LOG("engine-version: this version pins no engine and the published %.12s pins %s; moved %.12s to %.12s", tip,
        tip_engine, head, to);
out:
    free(head_engine);
    free(head);
    free(tip);
    free(tip_engine);
    free(fled);
    free(to);
}

/* A start that failed (Stella stopped before it was ready, reported a failure,
 * or crashed twice right after) heals without asking: the recovery window
 * would leave the person with no Stella until they find the button, and a
 * version that can't start can't update itself. In order:
 *  1. back to the last working version (refs/stella/known-good), with this
 *     install's own changes since then on top when they apply again onto it;
 *  2. back to the last working version without those own changes when they
 *     didn't apply again (they stay under RETURNED_FROM_REF).
 * Once per broken version: <root>/engine-fallback lists the trees already
 * left ("<tree> <engine|electron>"), so a version taken again and failing again goes on to the next
 * step, then to a newer published version, then to the window. 1 when
 * something changed and Stella should start again. */
static int recover_start_failure(const char *ran_engine) {
    char *head_tree = NULL, *known_tree = NULL, *list_path = NULL, *list = NULL, *git_dir;
    SkRecoverStep step;
    int rc, kg;
    if (!g_git) return 0;
    git_dir = xasprintf("%s/.git", P.app);
    rc = file_exists(git_dir);
    free(git_dir);
    if (!rc || !(head_tree = GIT("rev-parse", "HEAD^{tree}"))) return 0;
    list_path = xasprintf("%s/" SK_FALLBACK_FILE, P.root);
    list = read_file(list_path, NULL);
    kg = has_known_good();
    if (kg) known_tree = GIT("rev-parse", KNOWN_GOOD_REF "^{tree}");
    step = sk_recover_first(kg, head_tree, known_tree, list);
    if (step == SK_RECOVER_RETURN_WITH_OWN) {
        char *known_engine = pinned_engine(KNOWN_GOOD_REF);
        LOG("recovery: this version (tree %.12s, %s %s) could not start; going back to the last working version "
            "(tree %.12s, engine %s)",
            head_tree, ran_engine ? "stella-engine" : "on", ran_engine ? ran_engine : "Electron", known_tree,
            known_engine ? known_engine : "Electron");
        free(known_engine);
    }
    while (step == SK_RECOVER_RETURN_WITH_OWN || step == SK_RECOVER_RETURN_WITHOUT_OWN) {
        int automatic = step == SK_RECOVER_RETURN_WITH_OWN;
        if (!automatic)
            LOG("recovery: going back to the last working version without this install's own changes since it; they "
                "stay under %s",
                RETURNED_FROM_REF);
        progress_show("Restoring the last working version…", 0, 0.30);
        rc = return_to_known_good(automatic);
        if (rc < 0) LOG("recovery: going back failed: %s", last_error());
        step = sk_recover_next(step, rc);
    }
    if (step == SK_RECOVER_RESTART) {
        char *line = sk_fallback_line(head_tree, ran_engine);
        FILE *f = fopen(list_path, "a");
        if (f) {
            fputs(line, f);
            fclose(f);
        }
        free(line);
    }
    free(list);
    free(list_path);
    free(known_tree);
    free(head_tree);
    return step == SK_RECOVER_RESTART;
}

static int launcher_run(void) {
    /* Early crashes (before the run was stable) in a row of one version on one engine. Counted
     * however long each start took: a version that is slow to become ready and crashes before it
     * is stable must still reach recovery. A stable run, another version or engine, or a recovery
     * step starts the count again. */
    SkEarlyCrashes crashes = {0};
    char *ran_engine = NULL;
    /* Opening Stella starts it; the window shows only for real work (an install
     * or update step), a failure, or --recovery. */
    Command command = g_ui && O.recovery && !O.self_test ? CMD_NONE : CMD_START;
    int check_update = !O.start, quiet_check = !O.start && !O.recovery, handed_over = O.start;
    char *title = NULL;
    char *reason = NULL;
    StrList output = {0};
    LOG("launcher: start version=%d root=%s server=%s selfTest=%d pid=%d", LAUNCHER_VERSION, P.root,
        g_server ? g_server->origin : "default", O.self_test, (int)getpid());
    if (O.start && O.show) progress_show("Starting Stella…", 0, 0.05);
    if (ensure_git() == 0) ui_refresh_version();
    if (O.self_test && g_ui) {
        ui_set(PHASE_IDLE, NULL);
        ui_show();
        ui_wait_loaded();
        ui_capture("home.png", 1000);
        command = CMD_START;
    }
    for (;;) {
        char *electron;
        int tried_pull_forward = 0, net_gave_up = 0;
        if (command == CMD_NONE) {
            if (!reason && !g_outside.head) {
                ui_set(PHASE_IDLE, NULL);
                ui_show();
            }
            command = ui_wait_command();
            check_update = 1;
            quiet_check = 0;
            LOG("launcher: the window asks for %s",
                command == CMD_START ? "start" : command == CMD_RETURN ? "return" :
                command == CMD_REINSTALL ? "reinstall" : command == CMD_ACCEPT ? "accept" :
                command == CMD_REPAIR ? "repair" : "quit");
        }
        if (command == CMD_QUIT) {
            int code = reason ? 1 : 0;
            if (setup_active(SETUP_INSTALL)) setup_end(SETUP_INSTALL, "abandoned", NULL);
            setup_counts_flush();
            free(ran_engine);
            sk_early_crashes_reset(&crashes);
            free(title);
            free(reason);
            sl_free(&output);
            return code;
        }
        if (command == CMD_REPAIR) {
            char *why;
            ui_step("Repairing Stella…", 0.02, 0.9);
            why = repair(reason, &output);
            if (why) {
                free(reason);
                reason = why;
                command = recover(reason, &output, "Repair didn't work");
                continue;
            }
        }
        free(reason);
        reason = NULL;
        sl_free(&output);
        if (command == CMD_REPAIR) {
            ui_step("Starting Stella…", 0.9, 0.95);
        } else if (command == CMD_ACCEPT) {
            progress_show("Starting Stella…", 0, 0.05);
            if (g_outside.head && accept_outside_changes(&g_outside) != 0)
                LOG("outside: accepting failed: %s", last_error());
        } else if (command == CMD_RETURN) {
            progress_show("Restoring the last working version…", 0, 0.30);
            if (return_to_known_good(0) != 0) LOG("recovery: return failed: %s", last_error());
        } else if (command == CMD_REINSTALL) {
            progress_show("Reinstalling Stella…", 0, 0.15);
            if (reinstall() != 0) LOG("recovery: reinstall failed: %s", last_error());
        } else {
            ui_step("Starting Stella…", 0, 0.05);
            if (check_update) update_before_start(quiet_check);
            else update_before_restart(handed_over);
        }
        handed_over = 0;
        check_update = 0;
        quiet_check = 0;
        command = CMD_NONE;

        memset(&g_setup_startup, 0, sizeof(g_setup_startup));
        {
            /* A network failure is waited out ("Waiting for your connection…") and tried again;
             * recovery only once it stops making any progress for the whole budget. */
            NetWait wait = {0};
            wait.budget = env_seconds("STELLA_LAUNCHER_NET_WAIT_SECONDS", 600);
            net_gave_up = 0;
            for (;;) {
                clear_error_transient();
                electron = prepare_for_launch();
                if (electron || g_outside.head || !last_error_transient()) break;
                if (!net_wait(&wait, NULL, ui_waiting_for_connection)) {
                    net_gave_up = last_error_transient();
                    break;
                }
            }
        }
        if (!electron && g_outside.head) {
            trial_give_up("Stella's files were changed outside Stella");
            ui_changes(&g_outside);
            if (O.self_test || !g_ui) {
                LOG("launcher: %zu file(s) changed outside Stella and there is no one to ask; quitting",
                    g_outside.paths.count);
                reason = xstrdup("Some of Stella's files were changed outside Stella.");
                if (g_ui) {
                    ui_wait_loaded();
                    ui_capture("changes.png", 1200);
                }
                command = CMD_QUIT;
            }
            continue;
        }
        if (electron) {
            Outcome outcome;
            ui_refresh_version();
            ui_step("Starting Stella…", 0.94, 1);
            outcome = supervise(electron);
            if (outcome.kind != OUT_RELAUNCH)
                trial_give_up(outcome.reason ? outcome.reason
                              : outcome.kind == OUT_CRASHED ? "Stella crashed" : "Stella quit");
            free(ran_engine);
            ran_engine = g_engine_bin && !strcmp(electron, g_engine_bin) && g_engine_version ? xstrdup(g_engine_version)
                                                                                           : NULL;
            free(electron);
            switch (outcome.kind) {
            case OUT_QUIT:
                if (outcome.reason) {
                    LOG("launcher: %s", outcome.reason);
                    if (setup_active(SETUP_INSTALL)) setup_end(SETUP_INSTALL, "failed", outcome.reason);
                    if (recover_start_failure(ran_engine) || pull_forward_after_failure()) {
                        free(outcome.reason);
                        sl_free(&outcome.output);
                        free(outcome.detail);
                        crashes.count = 0;
                        command = CMD_START;
                        continue;
                    }
                    /* Nobody asked it to quit and nothing else can be tried: a Stella that
                     * can't start. Exiting here left nothing on screen at all, so it is a
                     * failure: the window says what happened, with Stella's last output. */
                    reason = outcome.reason;
                    output = outcome.output;
                    free(outcome.detail);
                    tried_pull_forward = 1;
                    break;
                }
                if (finish_setup_before_exit()) {
                    sl_free(&outcome.output);
                    free(outcome.detail);
                    command = CMD_START;
                    continue;
                }
                LOG(outcome.teardown_forced ? "launcher: Stella quit after a forced teardown; exiting"
                                            : "launcher: Stella quit; exiting");
                if (setup_active(SETUP_INSTALL)) setup_end(SETUP_INSTALL, "abandoned", NULL);
                setup_counts_flush();
                sl_free(&outcome.output);
                free(outcome.detail);
                free(ran_engine);
                sk_early_crashes_reset(&crashes);
                free(title);
                free(reason);
                return 0;
            case OUT_RELAUNCH:
                LOG(outcome.teardown_forced ? "launcher: relaunch requested after a forced teardown"
                                            : "launcher: relaunch requested");
                sl_free(&outcome.output);
                free(outcome.detail);
                command = CMD_START;
                continue;
            case OUT_CRASHED: {
                int in_a_row;
                char *tree = outcome.since_ready < O.stable_seconds && g_git ? GIT("rev-parse", "HEAD^{tree}") : NULL;
                in_a_row = sk_early_crash(&crashes, tree, ran_engine, outcome.since_ready, O.stable_seconds);
                free(tree);
                LOG("launcher: Stella crashed %ds after ready (%s); early crashes in a row %d", (int)outcome.since_ready,
                    outcome.detail, in_a_row);
                if (in_a_row >= SK_EARLY_CRASHES_TO_RECOVER) {
                    crashes.count = 0;
                    if (recover_start_failure(ran_engine)) {
                        sl_free(&outcome.output);
                        free(outcome.detail);
                        command = CMD_START;
                        continue;
                    }
                    reason = xasprintf("Stella crashed twice shortly after starting (%s).", outcome.detail);
                    output = outcome.output;
                    free(outcome.detail);
                } else {
                    sl_free(&outcome.output);
                    free(outcome.detail);
                    command = CMD_START;
                    continue;
                }
                break;
            }
            case OUT_FAILED:
                if (recover_start_failure(ran_engine)) {
                    LOG("launcher: %s", outcome.reason);
                    free(outcome.reason);
                    sl_free(&outcome.output);
                    free(outcome.detail);
                    command = CMD_START;
                    continue;
                }
                reason = outcome.reason;
                output = outcome.output;
                free(outcome.detail);
                break;
            }
        } else {
            char *copy, *nl;
            trial_give_up(last_error());
            copy = xstrdup(last_error());
            nl = strchr(copy, '\n');
            if (nl) {
                char *line, *save = NULL;
                *nl = 0;
                for (line = strtok_r(nl + 1, "\n", &save); line; line = strtok_r(NULL, "\n", &save)) sl_push(&output, line);
                while (output.count > OUTPUT_LINES) {
                    free(output.items[0]);
                    memmove(output.items, output.items + 1, output.count * sizeof(char *));
                    output.count--;
                }
            }
            reason = xstrdup(copy);
            free(copy);
        }

        LOG("launcher: failure: %s", reason);
        if (net_gave_up) {
            /* No version of Stella fixes a connection or a damaged download: say which it is, keep
             * what was downloaded, and offer Try again. */
            int content = net_gave_up >= NET_RETRY_CONTENT;
            if (setup_active(SETUP_INSTALL)) {
                setup_end(SETUP_INSTALL, "failed", reason);
                setup_counts_flush_later();
            }
            sl_free(&output);
            sl_push(&output, reason);
            free(reason);
            reason = xstrdup(net_gave_up == NET_RETRY_MISSING
                                 ? "Stella’s download isn’t available right now. Try again in a little while."
                             : content ? "Stella’s download didn’t arrive intact. Try again in a little while."
                                       : "Check your connection, then try again. Stella keeps what it already downloaded.");
            free(title);
            title = xstrdup("Couldn't finish downloading Stella");
            g_net_failure = 1;
            command = recover(reason, &output, title);
            g_net_failure = 0;
            continue;
        }
        if (!tried_pull_forward && pull_forward_after_failure()) {
            free(reason);
            reason = NULL;
            sl_free(&output);
            crashes.count = 0;
            command = CMD_START;
            continue;
        }
        if (setup_active(SETUP_INSTALL)) {
            setup_end(SETUP_INSTALL, "failed", reason);
            setup_counts_flush_later();
        }
        free(title);
        title = xstrdup(g_repaired ? "Stella still couldn't start" : "");
        command = recover(reason, &output, title);
    }
}

/* A quit signal while Stella runs goes through the supervisor's own shut down: Stella is asked
 * to quit, the launcher keeps the install's lock until its teardown is over (a launch meanwhile
 * can't start a second Stella on the same profile), and the run ends as a quit, never as a crash
 * or a failed start. A second signal, or one with nothing supervised, ends the launcher now. */
static void on_signal(int sig) {
    Electron *e = g_current;
    if (e && !e->reaped && !g_quit_signal) {
        g_quit_signal = sig;
        g_shutdown = 1;
        return;
    }
    if (e && !e->reaped) kill(e->pid, SIGTERM);
    _exit(128 + sig);
}

static void inherited_children(Inherited *out) {
    char path[300], buf[512];
    pid_t self = getpid();
    DIR *proc = opendir("/proc");
    struct dirent *entry;
    out->count = 0;
    if (!proc) return;
    while ((entry = readdir(proc)) && out->count < sizeof(out->pids) / sizeof(out->pids[0])) {
        char *close_paren;
        long ppid;
        FILE *f;
        size_t n;
        if (!isdigit((unsigned char)entry->d_name[0])) continue;
        snprintf(path, sizeof(path), "/proc/%s/stat", entry->d_name);
        f = fopen(path, "re");
        if (!f) continue;
        n = fread(buf, 1, sizeof(buf) - 1, f);
        fclose(f);
        buf[n] = 0;
        close_paren = strrchr(buf, ')');
        if (!close_paren || sscanf(close_paren + 1, " %*c %ld", &ppid) != 1) continue;
        if ((pid_t)ppid == self) out->pids[out->count++] = (pid_t)atol(entry->d_name);
    }
    closedir(proc);
}

static void inherited_child_exited(GPid pid, gint status, gpointer data) {
    (void)data;
    LOG("launcher: reaped inherited child %d (status %d)", (int)pid, status);
    g_spawn_close_pid(pid);
}

static gpointer inherited_reaper(gpointer data) {
    Inherited *inherited = data;
    size_t i;
    for (i = 0; i < inherited->count; i++) {
        int status;
        while (waitpid(inherited->pids[i], &status, 0) < 0 && errno == EINTR) {}
        LOG("launcher: reaped inherited child %d", (int)inherited->pids[i]);
    }
    free(inherited);
    return NULL;
}

static Inherited *g_inherited;

static void stop_inherited_children(void) {
    Inherited *inherited = calloc(1, sizeof(*inherited));
    size_t i;
    if (!inherited) return;
    inherited_children(inherited);
    if (inherited->count == 0) {
        free(inherited);
        return;
    }
    for (i = 0; i < inherited->count; i++) {
        LOG("launcher: stopping child %d left by the previous launcher image", (int)inherited->pids[i]);
        kill(inherited->pids[i], SIGTERM);
    }
    g_inherited = inherited;
}

static void reap_inherited_children(int with_main_loop) {
    Inherited *inherited = g_inherited;
    size_t i;
    g_inherited = NULL;
    if (!inherited) return;
    if (!with_main_loop) {
        g_thread_new("reaper", inherited_reaper, inherited);
        return;
    }
    for (i = 0; i < inherited->count; i++) g_child_watch_add(inherited->pids[i], inherited_child_exited, NULL);
    free(inherited);
}

/* On a Linux desktop without RealtimeKit, xdg-desktop-portal reports a
 * real-time budget of 0, and PipeWire's client library (module-rt) then sets
 * RLIMIT_RTTIME to 0 in every process that loads it, which everything they
 * start inherits. The kernel SIGKILLs a process whose hard limit is 0 as soon
 * as one of its threads arms a CPU-time timer (a soft limit of 0 sends
 * SIGXCPU, which also kills). Only root can raise a hard limit of 0, but the
 * user's systemd manager starts units with its own limits. DISABLE_RTKIT=1
 * stops PipeWire from asking the portal and setting the limit to 0 again. */
#define RTKIT_BUS_NAME "org.freedesktop.RealtimeKit1"
#define RTTIME_RELAUNCHED_ENV "STELLA_LAUNCHER_RTTIME_RELAUNCHED"

static char *rlim_text(rlim_t value) {
    return value == RLIM_INFINITY ? xstrdup("unlimited") : xasprintf("%llu", (unsigned long long)value);
}

static int rttime_get(struct rlimit *rl) { return getrlimit(RLIMIT_RTTIME, rl); }

static void rttime_raise_soft(void) {
    struct rlimit rl;
    char *was, *to;
    if (rttime_get(&rl) != 0 || rl.rlim_cur >= rl.rlim_max) return;
    was = rlim_text(rl.rlim_cur);
    to = rlim_text(rl.rlim_max);
    rl.rlim_cur = rl.rlim_max;
    if (setrlimit(RLIMIT_RTTIME, &rl) == 0) LOG("launcher: raised the real-time CPU limit (RLIMIT_RTTIME) from %s to %s", was, to);
    else LOG("launcher: could not raise the real-time CPU limit (RLIMIT_RTTIME) from %s: %s", was, strerror(errno));
    free(was);
    free(to);
}

static int rttime_hard_zero(void) {
    struct rlimit rl;
    return rttime_get(&rl) == 0 && rl.rlim_max == 0;
}

/* A private connection: the shared one exits the process when the bus goes
 * away. */
static int rtkit_available(void) {
    GError *error = NULL;
    char *address = g_dbus_address_get_for_bus_sync(G_BUS_TYPE_SYSTEM, NULL, &error);
    GDBusConnection *bus = NULL;
    GVariant *reply;
    int found = 0;
    if (address)
        bus = g_dbus_connection_new_for_address_sync(
            address, G_DBUS_CONNECTION_FLAGS_AUTHENTICATION_CLIENT | G_DBUS_CONNECTION_FLAGS_MESSAGE_BUS_CONNECTION,
            NULL, NULL, &error);
    g_free(address);
    if (!bus) {
        LOG("launcher: no system bus to look for RealtimeKit: %s", error ? error->message : "unknown error");
        g_clear_error(&error);
        return 0;
    }
    reply = g_dbus_connection_call_sync(bus, "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus",
                                        "NameHasOwner", g_variant_new("(s)", RTKIT_BUS_NAME), G_VARIANT_TYPE("(b)"),
                                        G_DBUS_CALL_FLAGS_NONE, 2000, NULL, NULL);
    if (reply) {
        gboolean owned = FALSE;
        g_variant_get(reply, "(b)", &owned);
        found = owned ? 1 : 0;
        g_variant_unref(reply);
    }
    if (!found) {
        reply = g_dbus_connection_call_sync(bus, "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus",
                                            "ListActivatableNames", NULL, G_VARIANT_TYPE("(as)"),
                                            G_DBUS_CALL_FLAGS_NONE, 2000, NULL, NULL);
        if (reply) {
            GVariantIter *names;
            const char *name;
            g_variant_get(reply, "(as)", &names);
            while (g_variant_iter_next(names, "&s", &name))
                if (!strcmp(name, RTKIT_BUS_NAME)) found = 1;
            g_variant_iter_free(names);
            g_variant_unref(reply);
        }
    }
    g_dbus_connection_close_sync(bus, NULL, NULL);
    g_object_unref(bus);
    return found;
}

/* KillMode=process leaves what Stella started running after the launcher
 * exits. */
static int rttime_relaunch(int argc, char **argv) {
    static const char *skipped[] = {"INVOCATION_ID", "JOURNAL_STREAM", "SYSTEMD_EXEC_PID", "MANAGERPID",
                                    "NOTIFY_SOCKET", "LISTEN_PID", "LISTEN_FDS", "LISTEN_FDNAMES",
                                    "WATCHDOG_PID", "WATCHDOG_USEC", NULL};
    char exe[PATH_MAX];
    ssize_t n = readlink("/proc/self/exe", exe, sizeof exe - 1);
    char *systemd_run = which("systemd-run"), *arg;
    StrList args = {0};
    CmdResult r;
    char **e;
    int i, ok;
    if (n <= 0 || !systemd_run) {
        g_rttime_note = xstrdup(systemd_run ? "relaunch-failed: no executable path" : "relaunch-unavailable: no systemd-run");
        free(systemd_run);
        return -1;
    }
    exe[n] = 0;
    sl_push(&args, systemd_run);
    sl_push(&args, "--user");
    sl_push(&args, "--quiet");
    sl_push(&args, "--collect");
    sl_push(&args, "--same-dir");
    sl_push(&args, "--slice=app.slice");
    arg = xasprintf("--unit=app-stella-launcher-%d.service", (int)getpid());
    sl_push(&args, arg);
    free(arg);
    sl_push(&args, "--description=Stella");
    sl_push(&args, "--property=KillMode=process");
    for (e = environ; *e; e++) {
        size_t k;
        int skip = 0;
        for (k = 0; skipped[k]; k++) {
            size_t len = strlen(skipped[k]);
            if (!strncmp(*e, skipped[k], len) && (*e)[len] == '=') skip = 1;
        }
        if (skip || !strchr(*e, '=')) continue;
        arg = xasprintf("--setenv=%s", *e);
        sl_push(&args, arg);
        free(arg);
    }
    sl_push(&args, "--setenv=" RTTIME_RELAUNCHED_ENV "=1");
    {
        StrList links = {0};
        size_t k;
        open_urls_env(&links);
        for (k = 0; k < links.count; k++) {
            arg = xasprintf("--setenv=%s", links.items[k]);
            sl_push(&args, arg);
            free(arg);
        }
        sl_free(&links);
    }
    sl_push(&args, "--");
    sl_push(&args, exe);
    /* Empty: a stella:// link, passed in the environment above. */
    for (i = 1; i < argc; i++) if (*argv[i]) sl_push(&args, argv[i]);
    ok = run_cmd(args.items, NULL, environ, NULL, 30, &r) == 0 && !r.timed_out && r.code == 0;
    if (ok) {
        LOG("launcher: started again as app-stella-launcher-%d.service with the user's systemd limits", (int)getpid());
    } else {
        char *why = trimmed(r.err && *r.err ? r.err : last_error());
        LOG("launcher: could not start again under the user's systemd (exit %d): %s", r.code, why);
        g_rttime_note = xasprintf("relaunch-failed: %s", why);
        free(why);
    }
    cmd_free(&r);
    sl_free(&args);
    free(systemd_run);
    return ok ? 0 : -1;
}

/*
 * A launcher started on trial (trial_run) gets the installed launcher's open lock on
 * STELLA_LAUNCHER_LOCK_FD (the same lock, held by both: the transfer needs no second
 * acquire that a third launcher could win) and the pipe to report ready on
 * STELLA_LAUNCHER_TRIAL_FD. Neither is passed on to anything this launcher starts.
 * Returns the lock fd, or -1 when this isn't a trial.
 */
static int trial_adopt(void) {
    const char *lock_env = getenv("STELLA_LAUNCHER_LOCK_FD"), *trial_env = getenv("STELLA_LAUNCHER_TRIAL_FD");
    int lock_fd = lock_env && *lock_env ? atoi(lock_env) : -1, trial_fd = trial_env && *trial_env ? atoi(trial_env) : -1;
    struct stat held, file;
    unsetenv("STELLA_LAUNCHER_LOCK_FD");
    unsetenv("STELLA_LAUNCHER_TRIAL_FD");
    if (trial_fd > 2 && fcntl(trial_fd, F_SETFD, FD_CLOEXEC) == 0) g_trial_fd = trial_fd;
    if (lock_fd <= 2) return -1;
    if (fstat(lock_fd, &held) != 0 || stat(P.lock_file, &file) != 0 || held.st_dev != file.st_dev ||
        held.st_ino != file.st_ino) {
        LOG("launcher: STELLA_LAUNCHER_LOCK_FD %d isn't %s; ignored", lock_fd, P.lock_file);
        if (fcntl(lock_fd, F_GETFD) >= 0 && lock_fd != g_trial_fd) fcntl(lock_fd, F_SETFD, FD_CLOEXEC);
        return -1;
    }
    fcntl(lock_fd, F_SETFD, FD_CLOEXEC);
    LOG("launcher: started on trial (version %d); holding the lock handed over", LAUNCHER_VERSION);
    return lock_fd;
}

static int rttime_prepare(int argc, char **argv, int *lock_fd) {
    struct rlimit rl;
    rttime_raise_soft();
    if (rttime_hard_zero()) {
        if (getenv(RTTIME_RELAUNCHED_ENV)) {
            LOG("launcher: the user's systemd also starts Stella with a real-time CPU limit of 0 (RLIMIT_RTTIME)");
            g_rttime_note = xstrdup("relaunch-failed: the user's systemd manager has a limit of 0 too");
        } else if (O.self_test || g_trial_fd >= 0) {
            LOG("launcher: real-time CPU limit (RLIMIT_RTTIME) is 0; %s keeps it", O.self_test ? "self-test" : "a trial");
        } else {
            LOG("launcher: started with a real-time CPU limit (RLIMIT_RTTIME) of 0, which gets Stella's processes "
                "killed; starting again under the user's systemd");
            flock(*lock_fd, LOCK_UN);
            if (rttime_relaunch(argc, argv) == 0) return 1;
            if (flock(*lock_fd, LOCK_EX | LOCK_NB) != 0) {
                LOG("launcher: another launcher took %s meanwhile; exiting", P.root);
                return 1;
            }
        }
    } else if (getenv(RTTIME_RELAUNCHED_ENV)) {
        g_rttime_note = xstrdup("relaunched");
    }
    unsetenv(RTTIME_RELAUNCHED_ENV);
    if (rttime_get(&rl) == 0) {
        char *soft = rlim_text(rl.rlim_cur), *hard = rlim_text(rl.rlim_max);
        LOG("launcher: real-time CPU limit (RLIMIT_RTTIME) soft %s hard %s", soft, hard);
        free(soft);
        free(hard);
    }
    if (rtkit_available()) {
        g_rtkit_state = "present";
    } else {
        g_rtkit_state = "absent";
        if (!getenv("DISABLE_RTKIT")) {
            setenv("DISABLE_RTKIT", "1", 1);
            LOG("launcher: no RealtimeKit on this system; DISABLE_RTKIT=1 keeps PipeWire in Stella from setting a "
                "real-time CPU limit of 0");
        }
    }
    return 0;
}

static gpointer worker(gpointer data) {
    int code;
    (void)data;
    code = launcher_run();
    LOG("launcher: exit %d", code);
    exit(code);
    return NULL;
}

int main(int argc, char **argv) {
    int lock_fd, gl_unset, links;
    struct sigaction sa;

    if (argc == 2 && !strcmp(argv[1], "--version")) {
        printf("%d\n", LAUNCHER_VERSION);
        return 0;
    }
    links = take_links(argc, argv);
    paths_resolve();
    g_own_exe_known = stat("/proc/self/exe", &g_own_exe) == 0;
    mkdirs(P.logs, 0755);
    log_trim(P.launcher_log);
    log_trim(P.electron_log);
    log_trim(P.install_log);
    log_file = fopen(P.launcher_log, "a");
    if (log_file) fcntl(fileno(log_file), F_SETFD, FD_CLOEXEC);
    parse_options(argc, argv);
    if (links) LOG("launcher: opened with %d stella:// link%s", links, links == 1 ? "" : "s");

    lock_fd = trial_adopt();
    if (lock_fd < 0) lock_fd = open(P.lock_file, O_CREAT | O_RDWR | O_CLOEXEC, 0600);
    if (lock_fd < 0 || flock(lock_fd, LOCK_EX | LOCK_NB) != 0) {
        LOG("launcher: another launcher owns %s; exiting", P.root);
        if (O.self_test) return 1;
        ask_running_launcher_to_show(!O.recovery);
        return 0;
    }
    g_lock_fd = lock_fd;
    stop_inherited_children();
    if (rttime_prepare(argc, argv, &lock_fd)) return 0;
    g_lock_fd = lock_fd;
    if (O.recovery && g_trial_fd < 0) {
        /* Opening the launcher's window is the way to try a refused launcher version again. */
        TrialRecord t = trial_read();
        if (t.refused) {
            LOG("update: --recovery: launcher %d may be tried again", t.refused);
            t.refused = 0;
            trial_write(t);
        }
    }
    state_load();
    follow_server_file();
    setup_note_abandoned();
    hand_over_download_source();
    updater_start();

    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_signal;
    /* The first signal returns to a running supervisor (on_signal): restart what it interrupted. */
    sa.sa_flags = SA_RESTART;
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGHUP, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);

    g_set_prgname("stella");
    /* The window draws with cairo alone: without this, GDK on X11 loads the GL
     * driver (Mesa: gallium, LLVM) at startup just to pick visuals. GDK reads it
     * once, so Stella's own processes don't inherit it. */
    gl_unset = !getenv("GDK_GL");
    if (gl_unset) setenv("GDK_GL", "disable", 1);
    g_ui = gtk_init_check(&argc, &argv);
    if (gl_unset) unsetenv("GDK_GL");
    reap_inherited_children(g_ui);
    if (!g_ui) {
        LOG("launcher: no display; running without windows");
        worker(NULL);
        return 0;
    }
    g_focus_wake = eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
    g_set_application_name("Stella");
    gtk_window_set_default_icon_name("stella");
    ui_build();
    g_thread_new("launcher", worker, NULL);
    gtk_main();
    return 0;
}
