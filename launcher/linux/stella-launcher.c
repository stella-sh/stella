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
#include <openssl/core_names.h>
#include <openssl/ec.h>
#include <openssl/rand.h>

#include "../common/launcher_ui.h"
#include "../common/setup_report.h"
#include "../common/mini_json.h"
#include "../common/setup_queue.h"
#include "../common/source_keeper.h"
#include "../common/pq/stella_pq.h"
#include "../common/app_release.h"

extern char **environ;

#ifndef LAUNCHER_VERSION
#define LAUNCHER_VERSION 0
#endif
#ifndef LAUNCHER_PUBLISHED
#define LAUNCHER_PUBLISHED 0
#endif
#define BUN_VERSION "1.4.6"
#ifndef DEFAULT_BACKEND_URL
#define DEFAULT_BACKEND_URL "https://stella-v2-cloud-builder-prod.fromyou.workers.dev"
#endif
#ifndef RELEASES_URL
#define RELEASES_URL "https://dl.stella.sh"
#endif
#ifndef UPDATE_PUBLIC_KEY
#define UPDATE_PUBLIC_KEY ""
#endif
#ifndef RELEASE_PUBLIC_KEY
#define RELEASE_PUBLIC_KEY ""
#endif
#ifndef APP_RELEASE_PUBLIC_KEY
#define APP_RELEASE_PUBLIC_KEY ""
#endif
#define LEGACY_UPSTREAM_BRANCH "main"
#define RUNE_UPSTREAM_BRANCH "rune"
#define UPSTREAM_BRANCH_ENV "STELLA_LAUNCHER_UPSTREAM_BRANCH"
#define LOCAL_BRANCH "main"
#define UPSTREAM_REMOTE_NAME "stella-upstream"
#define KNOWN_GOOD_REF "refs/stella/known-good"
#define RETURNED_FROM_REF "refs/stella/returned-from"
#define PUBLISHED_REF "refs/remotes/" UPSTREAM_REMOTE_NAME "/" LOCAL_BRANCH
#define NOTES_REF "stella-signed"
#define RELAUNCH_EXIT_CODE 75
#define OUTPUT_LINES 40

typedef struct {
    const char *key;
    const char *url;
    const char *sha256;
    const char *member;
    const char *member_sha256;
} Asset;

static const Asset BUN_ASSETS[] = {
    {"linux-x64", "https://dl.stella.sh/runtimes/bun/1.4.6-canary.1/bun-linux-x64.zip",
     "b577331df6125f0c18fee339cafb5acf877b6e82c599f9a1b51fd5c46217d608", "bun-linux-x64/bun",
     "b813d051a32ddfc78b2828ea56383e00b5302beb068167ef8c6c56fb7980de77"},
    {"linux-x64-baseline", "https://dl.stella.sh/runtimes/bun/1.4.6-canary.1/bun-linux-x64-baseline.zip",
     "ab1e27f56a2e4a24a9320ec0bf316c020cabef072dcac8c6bcf8d389c6a4fd95", "bun-linux-x64-baseline/bun",
     "b813d051a32ddfc78b2828ea56383e00b5302beb068167ef8c6c56fb7980de77"},
    {"linux-arm64", "https://dl.stella.sh/runtimes/bun/1.4.6-canary.1/bun-linux-aarch64.zip",
     "68e2666982f28702d445157f031a7fcaebca568ddb35ce7418732461baf070e9", "bun-linux-aarch64/bun",
     "01907dd2348305064a23489b669847bb6cb4b2f5be708938bf70d1457217d1ca"},
};

/* The oldest git Stella runs on: its updater and this launcher's recovery merge with
 * `merge-tree --write-tree --merge-base` (git 2.40). Raise it with any newer git feature they use.
 * Ubuntu 22.04 ships 2.34 and Debian 12 2.39; Ubuntu 24.04 (2.43), Debian 13, Fedora and Arch keep
 * their own git. */
#define GIT_MINIMUM_MAJOR 2
#define GIT_MINIMUM_MINOR 40
#define GIT_VERSION "2.53.1"
static const Asset GIT_ASSETS[] = {
    {"linux-x64", RELEASES_URL "/git-runtime/objects/eec1f96a182dca404a8b7e927530c58299633208e8f631ff8d3b8e7229202c4e.tar.gz",
     "eec1f96a182dca404a8b7e927530c58299633208e8f631ff8d3b8e7229202c4e", NULL, NULL},
    {"linux-arm64", RELEASES_URL "/git-runtime/objects/1072372d4286d9603b5e70fd2b7da995c614aa48e887d85cd571fedcf7b3eb03.tar.gz",
     "1072372d4286d9603b5e70fd2b7da995c614aa48e887d85cd571fedcf7b3eb03", NULL, NULL},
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

#define LOG_MAX_BYTES (5L << 20)
#define LOG_KEEP_BYTES (1L << 20)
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
static void mark_error_transient(const char *url) { mark_error_retry(NET_RETRY_NETWORK, url); }
static void mark_error_bad_content(const char *url) { mark_error_retry(NET_RETRY_CONTENT, url); }
static void mark_error_missing(const char *url) { mark_error_retry(NET_RETRY_MISSING, url); }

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

static int g_trial_fd = -1;
static volatile int g_trial_confirming;
static volatile int g_trial_running;
/* Held while the staged launcher is checked, probed, replaced or claimed for a trial: update_check's staging,
 * newest_launcher's checks and trial_run's claim all take it, so a trial runs the file that passed. */
static GMutex g_stage_lock;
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
    char *bundle_commit;
    char *bundle_history_url;
    char *bundle_history_sha256;
    char *bundle_ready_at;
    char *bundle_tree;
    char *bundle_branch;
} State;

static State S;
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
        if ((v = mj_get_string(json, "bundleReadyAt"))) S.bundle_ready_at = xstrdup(v);
        if ((v = mj_get_string(json, "bundleHistory"))) S.bundle_history_url = xstrdup(v);
        if ((v = mj_get_string(json, "bundleHistorySha256"))) S.bundle_history_sha256 = xstrdup(v);
        if ((v = mj_get_string(json, "bundleTree"))) S.bundle_tree = xstrdup(v);
        if ((v = mj_get_string(json, "bundleBranch"))) S.bundle_branch = xstrdup(v);
    }
    mj_free(json);
    free(data);
}

static void state_save(void) {
    const char *names[] = {"bunLockHash", "bundleBranch", "bundleCommit", "bundleHistory", "bundleHistorySha256",
                           "bundleReadyAt", "bundleTree", "installedAt", "keyStore", "preparedHead"};
    const char *values[] = {S.bun_lock_hash, S.bundle_branch, S.bundle_commit, S.bundle_history_url,
                            S.bundle_history_sha256, S.bundle_ready_at, S.bundle_tree, S.installed_at, S.key_store,
                            S.prepared_head};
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
    free(S.bundle_ready_at);
    free(S.bundle_tree);
    free(S.bundle_branch);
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

#define OPEN_URL_LIMIT 16
#define OPEN_URL_MAX 8192
static GMutex g_open_url_lock;
static StrList g_open_urls;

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

static char *open_url_take(void) {
    char *url = NULL;
    g_mutex_lock(&g_open_url_lock);
    if (g_open_urls.count) {
        url = g_open_urls.items[0];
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
        else if (!*a) continue;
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
    size_t out_len;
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
                    if (fds[i].fd == exit_fd) continue;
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

static int secret_lookup_account(const char *account, char **pem) {
    void *h = libsecret();
    ls_lookup_fn lookup;
    ls_free_fn free_fn;
    GError *error = NULL;
    char *value;
    if (!h) { set_error("libsecret is not installed"); return -1; }
    lookup = (ls_lookup_fn)dlsym(h, "secret_password_lookup_sync");
    free_fn = (ls_free_fn)dlsym(h, "secret_password_free");
    if (!lookup || !free_fn) { set_error("libsecret is missing secret_password_lookup_sync"); return -1; }
    value = lookup(&SIGNING_SCHEMA, NULL, &error, "service", SECRET_SERVICE_ID, "account", account, NULL);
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

static int secret_store_account(const char *account, const char *label, const char *pem) {
    void *h = libsecret();
    ls_store_fn store;
    GError *error = NULL;
    if (!h) { set_error("libsecret is not installed"); return -1; }
    store = (ls_store_fn)dlsym(h, "secret_password_store_sync");
    if (!store) { set_error("libsecret is missing secret_password_store_sync"); return -1; }
    if (!store(&SIGNING_SCHEMA, "default", label, pem, NULL, &error,
               "service", SECRET_SERVICE_ID, "account", account, NULL) || error) {
        set_error("could not store the signing key: %s", error ? error->message : "unknown");
        if (error) g_error_free(error);
        return -1;
    }
    return 0;
}

static int secret_lookup(char **pem) { return secret_lookup_account(SECRET_ACCOUNT, pem); }
static int secret_store(const char *pem) { return secret_store_account(SECRET_ACCOUNT, "Stella app signing key", pem); }

typedef struct {
    EVP_PKEY *key;
    char *spki_base64;
    int has_point;
    int has_seed;
    unsigned char seed[SPQ_SEED_BYTES];
    unsigned char p256_public[SPQ_P256_PUBLIC_BYTES];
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

#define SECRET_ACCOUNT_SEED "mldsa44-seed"

static char *key_file_path(void) {
    const char *override = getenv("STELLA_LAUNCHER_KEY_FILE");
    char *path;
    if (!override || !*override) return xasprintf("%s/signing.key", P.root);
    path = trimmed(override);
    if (path[0] == '~' && getenv("HOME")) {
        char *e = xasprintf("%s%s", getenv("HOME"), path + 1);
        free(path);
        path = e;
    }
    return path;
}

static int seed_decode(const char *text, unsigned char seed[SPQ_SEED_BYTES]) {
    size_t len = 0;
    unsigned char *raw = spq_unbase64(text, &len);
    int ok = raw && len == SPQ_SEED_BYTES;
    if (ok) memcpy(seed, raw, SPQ_SEED_BYTES);
    if (raw) OPENSSL_cleanse(raw, len);
    free(raw);
    return ok;
}

/* The ML-DSA-44 half of the install's tree key, kept where its P-256 key is: beside the key file
 * as <file>.mldsa44, or in the Secret Service under account SECRET_ACCOUNT_SEED. */
static int load_or_create_seed(unsigned char seed[SPQ_SEED_BYTES]) {
    const char *override = getenv("STELLA_LAUNCHER_KEY_FILE");
    int in_file = (override && *override) || (S.key_store && !strcmp(S.key_store, "file"));
    char *text = NULL, *fresh;
    int ok = 0;
    if (in_file) {
        char *key_path = key_file_path(), *path = xasprintf("%s.mldsa44", key_path);
        struct stat st;
        free(key_path);
        if (stat(path, &st) == 0) {
            if (st.st_mode & 077) LOG("signing: %s must not be readable by other users (chmod 600)", path);
            else if ((text = read_file(path, NULL)) && !(ok = seed_decode(text, seed)))
                LOG("signing: %s is not an ML-DSA-44 seed", path);
        } else if (errno == ENOENT && RAND_bytes(seed, SPQ_SEED_BYTES) == 1) {
            fresh = spq_base64(seed, SPQ_SEED_BYTES);
            if (write_file_atomic(path, fresh, strlen(fresh), 0600) == 0) {
                ok = 1;
                LOG("signing: generated a post-quantum key file at %s", path);
            } else {
                LOG("signing: could not write %s", path);
            }
            OPENSSL_cleanse(fresh, strlen(fresh));
            free(fresh);
        }
        free(path);
    } else {
        int found = secret_lookup_account(SECRET_ACCOUNT_SEED, &text);
        if (found == 1) {
            if (!(ok = seed_decode(text, seed))) LOG("signing: the post-quantum key in the Secret Service is unreadable");
        } else if (found == 0 && RAND_bytes(seed, SPQ_SEED_BYTES) == 1) {
            fresh = spq_base64(seed, SPQ_SEED_BYTES);
            if (secret_store_account(SECRET_ACCOUNT_SEED, "Stella app signing key (post-quantum)", fresh) == 0) {
                ok = 1;
                LOG("signing: generated a post-quantum key in the Secret Service");
            } else {
                LOG("signing: %s; signing with the classical key only", last_error());
            }
            OPENSSL_cleanse(fresh, strlen(fresh));
            free(fresh);
        } else if (found < 0) {
            LOG("signing: %s; signing with the classical key only", last_error());
        }
    }
    if (text) OPENSSL_cleanse(text, strlen(text));
    free(text);
    if (!ok) OPENSSL_cleanse(seed, SPQ_SEED_BYTES);
    return ok;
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
    {
        size_t point_len = 0;
        s->has_point = EVP_PKEY_get_octet_string_param(key, OSSL_PKEY_PARAM_ENCODED_PUBLIC_KEY, s->p256_public,
                                                       sizeof s->p256_public, &point_len) == 1 &&
                       point_len == SPQ_P256_PUBLIC_BYTES;
        s->has_seed = s->has_point && load_or_create_seed(s->seed);
    }
    pem = public_pem(key);
    existing = read_file(P.signing_pub, NULL);
    if (!existing || strcmp(existing, pem) != 0) write_file_atomic(P.signing_pub, pem, strlen(pem), 0644);
    free(existing);
    free(pem);
    return s;
}

static char *tree_message(const char *tree) { return xasprintf("stella-tree-v1\n%s\n", tree); }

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

static int signer_p256_sign(Signer *s, const unsigned char *msg, size_t len, unsigned char out[64]) {
    EVP_MD_CTX *ctx = EVP_MD_CTX_new();
    unsigned char *der = NULL;
    const unsigned char *p;
    size_t der_len = 0;
    ECDSA_SIG *sig = NULL;
    const BIGNUM *r, *sv;
    int ok = 0;
    if (s && ctx && EVP_DigestSignInit(ctx, NULL, EVP_sha256(), NULL, s->key) == 1 &&
        EVP_DigestSign(ctx, NULL, &der_len, msg, len) == 1 && (der = malloc(der_len)) &&
        EVP_DigestSign(ctx, der, &der_len, msg, len) == 1) {
        p = der;
        if ((sig = d2i_ECDSA_SIG(NULL, &p, (long)der_len))) {
            ECDSA_SIG_get0(sig, &r, &sv);
            ok = BN_bn2binpad(r, out, 32) == 32 && BN_bn2binpad(sv, out + 32, 32) == 32;
        }
    }
    ECDSA_SIG_free(sig);
    free(der);
    EVP_MD_CTX_free(ctx);
    return ok;
}

static int signer_p256_verify(Signer *s, const unsigned char *msg, size_t len, const unsigned char raw[64]) {
    ECDSA_SIG *sig = ECDSA_SIG_new();
    BIGNUM *r = BN_bin2bn(raw, 32, NULL), *sv = BN_bin2bn(raw + 32, 32, NULL);
    unsigned char *der = NULL;
    int der_len, ok = 0;
    EVP_MD_CTX *ctx = EVP_MD_CTX_new();
    if (s && sig && r && sv && ECDSA_SIG_set0(sig, r, sv) == 1) {
        r = sv = NULL;
        if ((der_len = i2d_ECDSA_SIG(sig, &der)) > 0 && ctx &&
            EVP_DigestVerifyInit(ctx, NULL, EVP_sha256(), NULL, s->key) == 1)
            ok = EVP_DigestVerify(ctx, der, (size_t)der_len, msg, len) == 1;
    }
    BN_free(r);
    BN_free(sv);
    OPENSSL_free(der);
    ECDSA_SIG_free(sig);
    EVP_MD_CTX_free(ctx);
    return ok;
}

typedef struct {
    char *bin;
    int runtime;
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
    /* GIT_TERMINAL_PROMPT only stops the terminal prompt: a credential helper (a desktop keyring or
     * Git Credential Manager from the person's config) or GIT_ASKPASS/SSH_ASKPASS could still open a
     * window on a 401 and wait on it. No credential helper, no askpass, GCM never interactive: the token
     * goes in http.extraHeader, and a 401 fails with git's own error. Same as the app's git
     * (packages/node-shared/app-source/git-env.ts). */
    env_set(&env, "GIT_ASKPASS", "");
    env_set(&env, "SSH_ASKPASS", "");
    env_set(&env, "SSH_ASKPASS_REQUIRE", "never");
    env_set(&env, "GCM_INTERACTIVE", "never");
    {
        static const char ours[] = "'credential.helper=' 'credential.interactive=never' 'core.askPass='";
        const char *inherited = env_get(&env, "GIT_CONFIG_PARAMETERS");
        if (inherited && inherited[strspn(inherited, " \t")]) {
            char *both = xasprintf("%s %s", inherited, ours);
            env_set(&env, "GIT_CONFIG_PARAMETERS", both);
            free(both);
        } else {
            env_set(&env, "GIT_CONFIG_PARAMETERS", ours);
        }
    }    /* An app folder without .git (a first install's app bundle, before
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

static int extract_tar_gz(const char *archive, const char *dir);
static int download(const char *url, const char *dest, const char *sha256);

static int git_series(const char *bin, char **printed) {
    char *argv[] = {(char *)bin, "--version", NULL};
    CmdResult r;
    int major = 0, minor = 0, series = 0;
    StrList env = base_environment();
    *printed = NULL;
    if (run_cmd(argv, NULL, env.items, NULL, 30, &r) == 0) {
        if (r.code == 0) {
            *printed = trimmed(r.out);
            if (sscanf(*printed, "git version %d.%d", &major, &minor) == 2) series = major * 1000 + minor;
        }
        cmd_free(&r);
    }
    sl_free(&env);
    return series;
}

static int runtime_git_series(void) {
    int major = 0, minor = 0;
    sscanf(GIT_VERSION, "%d.%d", &major, &minor);
    return major * 1000 + minor;
}

static int install_git_runtime(char **bin) {
    const char *key =
#if defined(__aarch64__)
        "linux-arm64";
#else
        "linux-x64";
#endif
    const Asset *asset = NULL;
    char *dir = xasprintf("%s/git-%s", P.runtimes, GIT_VERSION);
    char *want = xasprintf("%s/bin/git", dir);
    char *archive = xasprintf("%s/git-%s.tar.gz", P.runtimes, GIT_VERSION);
    char *staging = xasprintf("%s/.git-%s.partial", P.runtimes, GIT_VERSION);
    char *staged = NULL, *printed = NULL;
    size_t i;
    int rc = -1;
    *bin = NULL;
    if (is_executable(want)) { rc = 0; goto out; }
    for (i = 0; i < sizeof(GIT_ASSETS) / sizeof(GIT_ASSETS[0]); i++)
        if (!strcmp(GIT_ASSETS[i].key, key)) asset = &GIT_ASSETS[i];
    if (!asset) {
        set_error("Stella has no git for %s.", key);
        goto out;
    }
    mkdirs(P.runtimes, 0755);
    LOG("install: downloading git %s from %s", GIT_VERSION, asset->url);
    if (download(asset->url, archive, asset->sha256) != 0) goto out;
    remove_tree(staging);
    if (extract_tar_gz(archive, staging) != 0) goto out;
    staged = xasprintf("%s/bin/git", staging);
    if (git_series(staged, &printed) != runtime_git_series()) {
        set_error("Stella's git %s didn't run here%s%s.", GIT_VERSION, printed ? ": " : "", printed ? printed : "");
        goto out;
    }
    remove_tree(dir);
    if (rename(staging, dir) != 0) {
        set_error("could not put git in %s: %s", dir, strerror(errno));
        goto out;
    }
    LOG("install: git ready: %s", printed);
    rc = 0;
out:
    if (rc == 0) { *bin = want; want = NULL; }
    if (rc != 0) remove_tree(staging);
    unlink(archive);
    free(dir); free(want); free(archive); free(staging); free(staged); free(printed);
    return rc;
}

static pthread_mutex_t g_git_lock = PTHREAD_MUTEX_INITIALIZER;

static int ensure_git(void) {
    char *system_bin = NULL, *printed = NULL, *runtime_bin = NULL;
    int series, rc = 0;
    pthread_mutex_lock(&g_git_lock);
    if (g_git) goto out;
    system_bin = which("git");
    series = system_bin ? git_series(system_bin, &printed) : 0;
    if (system_bin && !printed) {
        LOG("install: %s doesn't run; not using it", system_bin);
        free(system_bin);
        system_bin = NULL;
    }
    if (system_bin && series >= GIT_MINIMUM_MAJOR * 1000 + GIT_MINIMUM_MINOR) {
        LOG("install: using %s (%s)", system_bin, printed ? printed : "unknown version");
        g_git = calloc(1, sizeof(*g_git));
        g_git->bin = system_bin;
        system_bin = NULL;
        goto out;
    }
    if (system_bin)
        LOG("install: %s (%s) is older than git %d.%d; using Stella's git %s", system_bin,
            printed ? printed : "unknown version", GIT_MINIMUM_MAJOR, GIT_MINIMUM_MINOR, GIT_VERSION);
    else
        LOG("install: no git on PATH; using Stella's git %s", GIT_VERSION);
    if (install_git_runtime(&runtime_bin) == 0) {
        LOG("install: using %s", runtime_bin);
        g_git = calloc(1, sizeof(*g_git));
        g_git->bin = runtime_bin;
        g_git->runtime = 1;
        goto out;
    }
    if (system_bin) {
        LOG("install: Stella's git isn't available (%s); using %s for now", last_error(), system_bin);
        g_git = calloc(1, sizeof(*g_git));
        g_git->bin = system_bin;
        system_bin = NULL;
        goto out;
    }
    {
        int kind = last_error_transient();
        char *url = g_error_url ? xstrdup(g_error_url) : NULL;
        set_error("Stella couldn't get git (%s). Check the connection and try again, or install git %d.%d or "
                  "newer.", last_error(), GIT_MINIMUM_MAJOR, GIT_MINIMUM_MINOR);
        if (kind) mark_error_retry(kind, url);
        free(url);
    }
    rc = -1;
out:
    pthread_mutex_unlock(&g_git_lock);
    free(system_bin);
    free(printed);
    return rc;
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

static int host_git(const SkHost *h, const char *const *args, const char *const *env, SkRun *out) {
    CmdResult r;
    if (git_raw(args, P.app, env, &r) != 0) return -1;
    out->code = r.code;
    out->out = r.out;
    out->err = r.err;
    out->out_len = r.out_len;
    return 0;
}
static char *host_sign(const SkHost *h, const char *tree) { return signer_sign(signer(), tree); }
static int host_verify(const SkHost *h, const char *tree, const char *note) { return signer_verify(signer(), tree, note); }
static int host_tree_key(const SkHost *h, unsigned char p256_public[65], unsigned char seed[32]) {
    Signer *s = signer();
    if (!s || !s->has_point) return 0;
    memcpy(p256_public, s->p256_public, SPQ_P256_PUBLIC_BYTES);
    if (!s->has_seed) return 1;
    memcpy(seed, s->seed, SPQ_SEED_BYTES);
    return 2;
}
static int host_p256_sign(const SkHost *h, const unsigned char *msg, size_t len, unsigned char sig[64]) {
    return signer_p256_sign(signer(), msg, len, sig);
}
static int host_p256_verify(const SkHost *h, const unsigned char *msg, size_t len, const unsigned char sig[64]) {
    return signer_p256_verify(signer(), msg, len, sig);
}
static int host_random(const SkHost *h, unsigned char *out, size_t len) { return RAND_bytes(out, (int)len) == 1; }
static void host_log(const SkHost *h, const char *line) { LOG("%s", line); }
static void progress_show(const char *status, double from, double to);
static void host_progress(const SkHost *h, const char *status, double from, double to) { progress_show(status, from, to); }
static void host_fail(const SkHost *h, const char *message) { set_error("%s", message); }
static const char *host_error(const SkHost *h) { return last_error(); }
static char *host_read(const SkHost *h, const char *path, size_t *len) { return read_file(path, len); }
static int host_write(const SkHost *h, const char *path, const char *data, size_t len) {
    if (write_file_atomic(path, data, len, 0644) == 0) return 0;
    set_error("%s", strerror(errno));
    return -1;
}
static int host_remove(const SkHost *h, const char *path) {
    if (unlink(path) == 0) return 0;
    if (errno == ENOENT) return 1;
    set_error("%s", strerror(errno));
    return -1;
}
static int host_remove_dir(const SkHost *h, const char *path) { return rmdir(path) == 0 ? 0 : -1; }
static int host_file_kind(const SkHost *h, const char *path) {
    struct stat st;
    if (lstat(path, &st) != 0) return SK_FILE_NONE;
    return S_ISREG(st.st_mode) ? SK_FILE_REGULAR : SK_FILE_OTHER;
}
static int host_copy(const SkHost *h, const char *from, const char *to) { return copy_file(from, to, 0644); }
static double host_now_ms(const SkHost *h) { return now_seconds() * 1000; }

static char *fetch_published(void);
static void note_returned_from(const char *head);
static void forget_deps(void);
static char *host_fetch_published(const SkHost *h) { return fetch_published(); }
static void host_note_returned_from(const SkHost *h, const char *head) { note_returned_from(head); }
static void host_forget_deps(const SkHost *h) { forget_deps(); }
static char *host_iso_now(const SkHost *h) { return iso_now(); }
static int return_to_known_good(int automatic);
static int has_known_good(void);
static int host_has_known_good(const SkHost *h) { return has_known_good(); }
static int host_go_back(const SkHost *h, int automatic) { return return_to_known_good(automatic); }
static int host_append(const SkHost *h, const char *path, const char *data, size_t len) {
    FILE *f = fopen(path, "a");
    if (!f) return -1;
    fwrite(data, 1, len, f);
    fclose(f);
    return 0;
}

static int take_published(const char *tip);
static int known_good_release_allowed(const char *commit);
static int host_take_published(const SkHost *h, const char *tip) { return take_published(tip); }
static int host_known_good_allowed(const SkHost *h, const char *commit) { return known_good_release_allowed(commit); }

static const SkHost *host(void) {
    static SkHost h = {NULL, SK_HOST_LINUX, NULL, '/', 0, host_git, host_sign, host_verify, host_log, host_progress,
                       host_fail, host_error, host_read, host_write, host_remove, host_remove_dir, host_file_kind,
                       host_copy, host_now_ms, NULL, PUBLISHED_REF, host_fetch_published, NULL,
                       host_note_returned_from, host_forget_deps, host_iso_now, NULL, host_has_known_good,
                       host_go_back, NULL, host_append, host_tree_key, host_p256_sign, host_p256_verify,
                       host_random, host_take_published, host_known_good_allowed};
    h.app = P.app;
    h.root = P.root;
    h.pid = (long)getpid();
    return &h;
}

static char *sign_head(const char *expected) { return sk_sign_head(host(), expected); }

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

static int commit_signed(const char *commit, const char *tree) { return sk_commit_signed(host(), commit, tree) == 1; }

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
    if (!signer()) return -1;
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

static char *sign_commit(const char *commit) { return sk_sign_commit(host(), commit); }

static void settle_interrupted_move(void) { sk_settle_interrupted_move(host()); }

typedef enum { PHASE_IDLE, PHASE_STARTING, PHASE_RUNNING, PHASE_STOPPING, PHASE_FAILED, PHASE_CHANGED } Phase;

typedef enum { CMD_NONE, CMD_START, CMD_RETURN, CMD_REINSTALL, CMD_ACCEPT, CMD_REPAIR, CMD_QUIT } Command;

#define SHOWN_CHANGES 200

static int g_ui;
static volatile sig_atomic_t g_shutdown;
static volatile sig_atomic_t g_quit_signal;
static gint g_focus;
static int g_focus_wake = -1;
static GMutex g_focus_lock;
static char g_focus_token[256];
static volatile sig_atomic_t g_finishing_setup, g_reopened;

/* An unattended restart (an update, a change from another computer, going back) that Stella asked to keep in the
 * background (exiting {"quiet":…}). Every start until one is ready gets STELLA_LAUNCH_QUIET and no activation token,
 * a launcher it hands over to gets QUIET_ENV, and this launcher's window isn't shown meanwhile: Wayland maps a window
 * with the focus, so a failure waits until someone opens Stella. 0: not quiet. */
#define QUIET_ENV "STELLA_LAUNCHER_QUIET"
static const char *const QUIET_KINDS[] = {NULL, "behind", "minimized", "hidden"};
static gint g_quiet, g_quiet_unshown;

/* Anything else non-empty Stella sends is still a background restart. */
static int quiet_kind(const char *value) {
    int i;
    if (!value || !*value) return 0;
    for (i = 1; i < 4; i++)
        if (!strcmp(value, QUIET_KINDS[i])) return i;
    return 1;
}

static const char *quiet_now(void) {
    int kind = g_atomic_int_get(&g_quiet);
    return kind > 0 && kind < 4 ? QUIET_KINDS[kind] : NULL;
}

static void quiet_set(int kind, const char *why) {
    if (kind < 1 || kind > 3) return;
    g_atomic_int_set(&g_quiet_unshown, 0);
    g_atomic_int_set(&g_quiet, kind);
    LOG("launcher: %s; it stays in the background (%s) until Stella is ready", why, QUIET_KINDS[kind]);
}

static void quiet_end(const char *why) {
    const char *was = quiet_now();
    if (!was) return;
    g_atomic_int_set(&g_quiet, 0);
    LOG("launcher: quiet restart (%s) over: %s", was, why);
}

typedef struct {
    GMutex lock;
    GCond cond;
    Phase phase;
    char *status, *reason, *version, *title;
    double progress, progress_to;
    StrList output;
    int has_known_good;
    int can_repair;
    int offer_recovery;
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

static int g_unmet;
static int g_net_failure;

static int has_known_good(void);

static int idle_or_failed(Phase p) { return p == PHASE_IDLE || p == PHASE_FAILED || p == PHASE_CHANGED; }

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
        int fd = (int)syscall(SYS_memfd_create, "stella-launcher-font", 1u );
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

static GdkEventButton *g_press;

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
        quiet_end("Stella was opened");
        if (ask == 'f') {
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
static gboolean ui_present_cb(gpointer data) {
    const char *quiet = quiet_now();
    (void)data;
    if (quiet) {
        if (!g_atomic_int_get(&g_quiet_unshown)) {
            g_atomic_int_set(&g_quiet_unshown, 1);
            LOG("ui: quiet restart (%s): the window isn't shown (it would take the focus); it shows when Stella is opened",
                quiet);
        }
        return G_SOURCE_REMOVE;
    }
    ui_present_main();
    return G_SOURCE_REMOVE;
}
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
    U.offer_recovery = g_unmet || g_net_failure == 1 ? 0 : g_net_failure == 2 ? 2 : 1;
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
                              "STELLA_RUNE_SERVICES", "STELLA_LAUNCHER_STATUS_FILE", "STELLA_LAUNCHER_SOCKET",
                              "STELLA_LAUNCH_QUIET", QUIET_ENV, NULL};
    const char *harness[] = {"STELLA_DEV_HARNESS", "STELLA_DEV_HARNESS_STORAGE_KEY", "STELLA_V2_DEV_USER_DATA_DIR",
                             "STELLA_REMOTE_DEBUG_PORT", "STELLA_DEV_HARNESS_SESSION_TOKEN",
                             "STELLA_DRAFT_COPY", "STELLA_DRAFT_AI", "STELLA_STAND_IN_SCRIPT", "STELLA_LENT_AI_FILE", NULL};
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
        path = xstrdup(rest);
        if (g_git && g_git->runtime) {
            char *dir = xstrdup(g_git->bin), *slash = strrchr(dir, '/'), *joined;
            if (slash) *slash = 0;
            joined = xasprintf("%s:%s", dir, path);
            free(path);
            path = joined;
            free(dir);
        }
        if (g_bun_bin) {
            char *dir = xstrdup(g_bun_bin), *slash = strrchr(dir, '/'), *joined;
            if (slash) *slash = 0;
            joined = xasprintf("%s:%s", dir, path);
            free(path);
            path = joined;
            free(dir);
        }
        env_set(&env, "PATH", path);
        free(path);
    }
    return env;
}

static int g_bundle_stage;

static const char *upstream_branch(void);
static const char *followable_upstream_branch(void);
static long long wall_ms(void);

static StrList electron_environment(void) {
    StrList env = base_environment();
    env_set(&env, "STELLA_LAUNCHER", "1");
    env_set(&env, "VITE_STELLA_BACKEND_URL", backend_url());
    env_set(&env, "STELLA_LAUNCHER_DATA_DIR", P.root);
    char version[24];
    snprintf(version, sizeof version, "%d", LAUNCHER_VERSION);
    env_set(&env, "STELLA_LAUNCHER_VERSION", version);
    env_set(&env, "STELLA_LAUNCHER_PUBLISHED", LAUNCHER_PUBLISHED ? "1" : "0");
    static char instance[48];
    if (!instance[0]) snprintf(instance, sizeof instance, "%d-%lld", (int)getpid(), wall_ms());
    env_set(&env, "STELLA_LAUNCHER_INSTANCE", instance);
    env_set(&env, "STELLA_LAUNCHER_STARTUP_INFO", "1");
    env_set(&env, "STELLA_LAUNCHER_HANDOVER", "1");
    env_set(&env, "STELLA_LAUNCHER_SIGN_COMMIT", "1");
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
    env_unset(&env, "STELLA_LAUNCHER_TREE_KEY");
    if (g_signer) {
        char *tree_key = sk_tree_public_key(host());
        if (tree_key) env_set(&env, "STELLA_LAUNCHER_TREE_KEY", tree_key);
        free(tree_key);
    }
    env_unset(&env, "STELLA_APP_HYDRATION");
    if (g_bundle_stage) {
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
    if (quiet_now()) {
        /* The engine keeps its window in the background; an activation token would hand it the focus. */
        env_set(&env, "STELLA_LAUNCH_QUIET", quiet_now());
        env_unset(&env, "XDG_ACTIVATION_TOKEN");
        env_unset(&env, "DESKTOP_STARTUP_ID");
    }
    return env;
}

static long long file_size(const char *path) {
    struct stat st;
    return stat(path, &st) == 0 && S_ISREG(st.st_mode) ? (long long)st.st_size : -1;
}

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
            if (!last_error_transient()) unlink(staging);
            goto out;
        }
        free(actual);
        actual = sha256_file(staging);
        if (actual && !strcasecmp(actual, sha256)) goto place;
        unlink(staging);
        if (have > 0) {
            LOG("install: %s did not check out after resuming at %lld bytes; downloading it again", url, have);
            continue;
        }
        set_error("Checksum mismatch for %s: expected %s, got %s.", url, sha256, actual ? actual : "?");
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

static const unsigned NET_RETRY_DELAYS[] = {2, 5, 10, 20, 40, 60};

typedef struct {
    double budget;
    double since;
    long long bytes;
    long entries;
    unsigned round;
    unsigned content_tries;
} NetWait;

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

typedef struct {
    char *version, *url, *sha, *member, *member_sha;
} BunPin;

static void bun_pin_free(BunPin *pin) {
    free(pin->version); free(pin->url); free(pin->sha); free(pin->member); free(pin->member_sha);
    memset(pin, 0, sizeof(*pin));
}

static char *xstrdup_or_null(const char *s) { return s ? xstrdup(s) : NULL; }

static BunPin bun_pin(void) {
    const char *key = platform_key();
    BunPin pin = {0};
    char *manifest_path = xasprintf("%s/packages/desktop/launcher.json", P.app);
    char *manifest = read_file(manifest_path, NULL);
    mj_value *json = manifest ? mj_parse(manifest, strlen(manifest)) : NULL;
    const mj_value *bun = mj_get(json, "bun");
    const mj_value *asset = mj_get(mj_get(bun, "assets"), key);
    size_t i;
    if (json && sar_engine_version_ok(mj_get_string(bun, "version")) && mj_get_string(asset, "url") &&
        mj_get_string(asset, "sha256") && (!mj_get_string(asset, "member") || sar_member_ok(mj_get_string(asset, "member")))) {
        pin.version = xstrdup(mj_get_string(bun, "version"));
        pin.url = xstrdup(mj_get_string(asset, "url"));
        pin.sha = xstrdup(mj_get_string(asset, "sha256"));
        pin.member = xstrdup_or_null(mj_get_string(asset, "member"));
        pin.member_sha = xstrdup_or_null(mj_get_string(asset, "memberSha256"));
    } else {
        pin.version = xstrdup(BUN_VERSION);
        for (i = 0; i < sizeof(BUN_ASSETS) / sizeof(BUN_ASSETS[0]); i++)
            if (!strcmp(BUN_ASSETS[i].key, key)) {
                pin.url = xstrdup(BUN_ASSETS[i].url);
                pin.sha = xstrdup(BUN_ASSETS[i].sha256);
                pin.member = xstrdup_or_null(BUN_ASSETS[i].member);
                pin.member_sha = xstrdup_or_null(BUN_ASSETS[i].member_sha256);
            }
    }
    mj_free(json);
    free(manifest);
    free(manifest_path);
    return pin;
}

static pthread_mutex_t g_bun_hash_lock = PTHREAD_MUTEX_INITIALIZER;
static char *g_bun_hash_path;
static char *g_bun_hash;

static void note_bun_hash(const char *bin, const char *sha) {
    pthread_mutex_lock(&g_bun_hash_lock);
    free(g_bun_hash_path); free(g_bun_hash);
    g_bun_hash_path = sha && *sha ? xstrdup(bin) : NULL;
    g_bun_hash = sha && *sha ? xstrdup(sha) : NULL;
    pthread_mutex_unlock(&g_bun_hash_lock);
}

static int bun_matches_pin(const char *bin, const char *member_sha, char **actual_out) {
    char *actual = NULL;
    int match;
    if (actual_out) *actual_out = NULL;
    if (!member_sha || !*member_sha) return 1;
    pthread_mutex_lock(&g_bun_hash_lock);
    if (g_bun_hash_path && !strcmp(g_bun_hash_path, bin)) actual = xstrdup(g_bun_hash);
    pthread_mutex_unlock(&g_bun_hash_lock);
    if (!actual) {
        double started = now_seconds();
        actual = sha256_file(bin);
        if (!actual) actual = xstrdup("unreadable");
        LOG("install: %s sha256 %s (%.0f ms)", bin, actual, (now_seconds() - started) * 1000);
        note_bun_hash(bin, actual);
    }
    match = !strcasecmp(actual, member_sha);
    if (actual_out) *actual_out = actual;
    else free(actual);
    return match;
}

static int reuse_aot_bun(const BunPin *pin, const char *dir, const char *bin) {
    const char *url = pin->url;
    const char *at = url ? strstr(url, "/runtimes/bun/") : NULL;
    const char *end;
    char *release, *src, *ok, *tmp;
    int rc = -1;
    if (!at || strstr(url, "baseline")) return -1;
    at += strlen("/runtimes/bun/");
    end = strchr(at, '/');
    if (!end || end == at) return -1;
    release = xasprintf("%.*s", (int)(end - at), at);
    src = xasprintf("%s/bun-aot-%s/bun", P.runtimes, release);
    ok = xasprintf("%s/bun-aot-%s/.ok", P.runtimes, release);
    tmp = xasprintf("%s/.bun.reuse-%d", dir, (int)getpid());
    if (is_executable(src) && file_exists(ok)) {
        char *actual = pin->member_sha ? sha256_file(src) : NULL;
        mkdirs(dir, 0755);
        unlink(tmp);
        if (pin->member_sha && (!actual || strcasecmp(actual, pin->member_sha))) {
            LOG("install: runtimes/bun-aot-%s/bun is not the pinned build (sha256 %s, pinned %s); downloading", release,
                actual ? actual : "unreadable", pin->member_sha);
        } else if (link(src, tmp) == 0 || copy_file(src, tmp, 0755) == 0) {
            char *argv[] = {tmp, "--version", NULL};
            StrList env = base_environment();
            CmdResult r;
            char *got = NULL;
            chmod(tmp, 0755);
            if (run_cmd(argv, NULL, env.items, NULL, 60, &r) == 0) {
                got = r.code == 0 ? trimmed(r.out) : NULL;
                cmd_free(&r);
            }
            sl_free(&env);
            if (got && !strcmp(got, pin->version) && rename(tmp, bin) == 0) {
                LOG("install: bun %s taken from runtimes/bun-aot-%s (same archive)", pin->version, release);
                note_bun_hash(bin, actual);
                rc = 0;
            }
            free(got);
        }
        free(actual);
        unlink(tmp);
    }
    free(release); free(src); free(ok); free(tmp);
    return rc;
}

static int app_release_on(void);
static int app_release_engaged(void);

static int install_bun(const BunPin *pin) {
    const char *version = pin->version, *member = pin->member ? pin->member : "bun";
    char *dir = xasprintf("%s/bun-%s", P.runtimes, version);
    char *bin = xasprintf("%s/bun", dir);
    char *archive = xasprintf("%s/bun-%s.zip", P.runtimes, version);
    char *staging = xasprintf("%s/.bun-%s.partial", P.runtimes, version);
    char *member_path = NULL, *actual = NULL;
    int rc = -1;
    mkdirs(P.runtimes, 0755);
    if (reuse_aot_bun(pin, dir, bin) == 0) { rc = 0; goto out; }
    LOG("install: downloading bun %s from %s", version, pin->url);
    if (download(pin->url, archive, pin->sha) != 0) goto out;
    remove_tree(staging);
    if (extract_zip(archive, staging) != 0) goto out;
    member_path = xasprintf("%s/%s", staging, member);
    if (!file_exists(member_path)) {
        set_error("Bun's archive has no %s.", member);
        goto out;
    }
    if (pin->member_sha) {
        actual = sha256_file(member_path);
        if (!actual || strcasecmp(actual, pin->member_sha)) {
            set_error("Bun's archive %s holds a %s with sha256 %s, not the pinned %s.", pin->url, member,
                      actual ? actual : "unreadable", pin->member_sha);
            goto out;
        }
    }
    chmod(member_path, 0755);
    mkdirs(dir, 0755);
    if (rename(member_path, bin) != 0) {
        set_error("Could not place Bun at %s: %s", bin, strerror(errno));
        goto out;
    }
    note_bun_hash(bin, actual);
    LOG("install: bun %s ready%s%s%s", version, actual ? " (sha256 " : "", actual ? actual : "", actual ? ")" : "");
    rc = 0;
out:
    remove_tree(staging);
    unlink(archive);
    free(member_path); free(actual); free(archive); free(staging); free(dir); free(bin);
    return rc;
}

static pthread_t g_bun_prefetch;
static int g_bun_prefetching;

static void *bun_prefetch_main(void *arg) {
    BunPin *pin = arg;
    char *bin = xasprintf("%s/bun-%s/bun", P.runtimes, pin->version);
    char *actual = NULL;
    if (!is_executable(bin)) {
        if (install_bun(pin) != 0) LOG("install: early bun download failed (%s); trying again after the clone", last_error());
    } else if (!bun_matches_pin(bin, pin->member_sha, &actual)) {
        LOG("install: %s is not the pinned Bun %s build (sha256 %s, pinned %s); replacing it", bin, pin->version, actual,
            pin->member_sha);
        if (install_bun(pin) != 0) LOG("install: early bun replacement failed (%s); trying again after the clone", last_error());
    }
    free(actual);
    free(bin);
    bun_pin_free(pin);
    free(pin);
    return NULL;
}

static void start_bun_prefetch(void) {
    BunPin *pin;
    char *bin;
    if (O.local_bun || g_bun_prefetching) return;
    pin = calloc(1, sizeof(*pin));
    if (!pin) return;
    *pin = bun_pin();
    bin = xasprintf("%s/bun-%s/bun", P.runtimes, pin->version);
    if (pin->url && pin->sha && (!is_executable(bin) || pin->member_sha) &&
        pthread_create(&g_bun_prefetch, NULL, bun_prefetch_main, pin) == 0) {
        g_bun_prefetching = 1;
    } else {
        bun_pin_free(pin);
        free(pin);
    }
    free(bin);
}

static void join_bun_prefetch(void) {
    if (!g_bun_prefetching) return;
    pthread_join(g_bun_prefetch, NULL);
    g_bun_prefetching = 0;
}

static int ensure_bun(void) {
    const char *key = platform_key();
    BunPin pin = bun_pin();
    char *dir = NULL, *bin = NULL, *actual = NULL;
    int rc = -1;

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
    dir = xasprintf("%s/bun-%s", P.runtimes, pin.version);
    bin = xasprintf("%s/bun", dir);
    if (!is_executable(bin)) {
        if (!pin.url || !pin.sha) { set_error("No Bun %s for %s.", pin.version, key); goto out; }
        progress_show("Getting things ready…", 0.30, 0.40);
        if (install_bun(&pin) != 0) goto out;
    } else if (pin.url && pin.sha && !bun_matches_pin(bin, pin.member_sha, &actual)) {
        LOG("install: %s is not the pinned Bun %s build (sha256 %s, pinned %s); replacing it from %s", bin, pin.version,
            actual, pin.member_sha, pin.url);
        progress_show("Getting things ready…", 0.30, 0.40);
        if (install_bun(&pin) != 0) {
            if (app_release_engaged()) goto out;
            LOG("install: could not replace Bun %s (%s); starting with the installed one", pin.version, last_error());
        }
    }
    free(g_bun_bin); g_bun_bin = xstrdup(bin);
    free(g_bun_version); g_bun_version = xstrdup(pin.version);
    rc = 0;
out:
    bun_pin_free(&pin);
    free(actual);
    free(dir);
    free(bin);
    return rc;
}
static char *g_engine_bin;
static char *g_engine_version;

static const char *engine_platform_key(void) {
    return strcmp(platform_key(), "linux-x64-baseline") ? platform_key() : "linux-x64";
}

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

static int source_is_rune_only(void) {
    char *electron = xasprintf("%s/packages/desktop/electron/start.mjs", P.app);
    char *host = xasprintf("%s/packages/desktop-rune/host/main.tsx", P.app);
    int only = !file_exists(electron) && file_exists(host);
    free(electron);
    free(host);
    return only;
}

static int rune_only_unmet(void) {
    g_unmet = 0;
    if (!source_is_rune_only()) return 0;
    g_libraries_known = -1;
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
static int app_release_on(void);
static int install_engine_asset(const char *version, const char *url, const char *sha, const char *member, int show_progress);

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

static int install_engine_asset(const char *version, const char *url, const char *sha, const char *member, int show_progress) {
    char *dir, *bin, *mark;
    int rc = -1;
    if (!sar_engine_version_ok(version) || (member && !sar_member_ok(member))) {
        set_error("stella-engine's version %s or archive member %s is not a plain name", version, member ? member : "");
        return -1;
    }
    dir = xasprintf("%s/stella-engine-%s", P.runtimes, version);
    bin = xasprintf("%s/stella-engine", dir);
    mark = xasprintf("%s/.sha256", dir);
    if (is_executable(bin) && (app_release_on() || app_release_engaged())) {
        char *had = read_file(mark, NULL), *nl = had ? strchr(had, '\n') : NULL, *actual = NULL;
        int good = had && nl && (size_t)(nl - had) == strlen(sha) && !strncasecmp(had, sha, strlen(sha));
        if (good) {
            char *bin_sha = g_strstrip(nl + 1);
            actual = sha256_file(bin);
            good = actual && *bin_sha && !strcasecmp(actual, bin_sha);
        } else if (!had && !app_release_engaged() && (actual = sha256_file(bin))) {
            char *record = xasprintf("%s\n%s\n", sha, actual);
            good = write_file_atomic(mark, record, strlen(record), 0644) == 0;
            if (good) LOG("install: recorded stella-engine %s as installed (%.12s)", version, actual);
            free(record);
        }
        if (!good) {
            LOG("install: stella-engine %s here is not the one %.12s pins (%s); downloading it again", version, sha,
                !had ? "no record of where it came from" : actual ? "it changed or came from elsewhere" : "unreadable");
            remove_tree(dir);
        }
        free(actual);
        free(had);
    }
    if (!is_executable(bin)) {
        char *download_path = xasprintf("%s/.stella-engine-%s.download", P.runtimes, version);
        if (show_progress) progress_show("Getting things ready…", 0.30, 0.40);
        LOG("install: downloading stella-engine %s from %s", version, url);
        remove_tree(dir);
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
        {
            char *bin_sha = sha256_file(bin), *record = bin_sha ? xasprintf("%s\n%s\n", sha, bin_sha) : NULL;
            int recorded = record && write_file_atomic(mark, record, strlen(record), 0644) == 0;
            free(bin_sha);
            free(record);
            if (!recorded) {
                set_error("Could not record stella-engine's checksum: %s", strerror(errno));
                remove_tree(dir);
                goto out;
            }
        }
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
    free(mark);
    return rc;
}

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

static char *g_bundle_manifest;
static const char *g_bundle_branch;

static int electron_forced(void);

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

static const char *followable_upstream_branch(void) {
    return follows_rune() ? RUNE_UPSTREAM_BRANCH : LEGACY_UPSTREAM_BRANCH;
}

static const char *upstream_branch(void) {
    static const char *logged;
    const char *branch = !rune_branch_missing() && follows_rune() ? RUNE_UPSTREAM_BRANCH : LEGACY_UPSTREAM_BRANCH;
    if (branch != logged) {
        LOG("upstream: following %s", branch);
        logged = branch;
    }
    return branch;
}

static int missing_remote_branch(void) {
    const char *e = last_error();
    return strstr(e, "couldn't find remote ref") || strstr(e, "not found in upstream") ||
           strstr(e, "Could not find remote branch") || strstr(e, "no such ref was fetched");
}

static int fall_back_to_legacy_branch(void) {
    if (!missing_remote_branch() || rune_branch_missing() || strcmp(upstream_branch(), LEGACY_UPSTREAM_BRANCH) == 0)
        return 0;
    LOG("upstream: no %s branch yet at %s; fetching %s (asks again in %.0f min)", RUNE_UPSTREAM_BRANCH, backend_url(),
        LEGACY_UPSTREAM_BRANCH, RUNE_REPROBE_SECONDS / 60);
    note_rune_branch_missing();
    return 1;
}

static void app_release_note_remote(const char *url);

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
        g_bundle_branch = RUNE_UPSTREAM_BRANCH;
        if (!manifest || !*manifest) {
            manifest = mj_get_string(mj_get(json, "bundle"), "manifest");
            g_bundle_branch = LEGACY_UPSTREAM_BRANCH;
        }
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
    app_release_note_remote(*remote);
    *token = xstrdup(mj_get_string(body, "token"));
    mj_free(json);
    return 0;
}

static void fsync_dir(const char *dir_path);

static pthread_once_t g_app_release_once = PTHREAD_ONCE_INIT;
static char *g_app_release_pins;
static pthread_mutex_t g_app_release_lock = PTHREAD_MUTEX_INITIALIZER;
static char *g_app_namespace;
static char *g_clone_requires;
static char *g_published_tip;
static SarStatement g_published_release;
static int g_published_verdict;

static void app_release_pins_init(void) {
#if LAUNCHER_PUBLISHED
    g_app_release_pins = xstrdup(APP_RELEASE_PUBLIC_KEY);
#else
    const char *env = getenv(SAR_PUBLIC_KEY_ENV);
    g_app_release_pins = env && *env ? xasprintf("%s %s", APP_RELEASE_PUBLIC_KEY, env) : xstrdup(APP_RELEASE_PUBLIC_KEY);
#endif
    if (!sar_pins_valid(g_app_release_pins))
        LOG("release: the pinned app release key is malformed; every signed app release is refused");
}

static const char *app_release_pins(void) {
    pthread_once(&g_app_release_once, app_release_pins_init);
    return g_app_release_pins;
}

static int app_release_on(void) { return sar_pins_present(app_release_pins()); }

static void app_release_note_remote(const char *url) {
    char ns[96];
    if (!url || !sar_namespace_from_url(url, ns, sizeof ns)) return;
    pthread_mutex_lock(&g_app_release_lock);
    free(g_app_namespace);
    g_app_namespace = xstrdup(ns);
    pthread_mutex_unlock(&g_app_release_lock);
}

/* The app source namespace this install takes releases from (malloc'd), or NULL when it can't be told. */
static char *app_release_namespace(void) {
    char *ns = NULL, *git_dir = xasprintf("%s/.git", P.app), buf[96];
    if (file_exists(git_dir)) {
        char *url = GIT("config", "--get", "remote." UPSTREAM_REMOTE_NAME ".url");
        if (url && sar_namespace_from_url(url, buf, sizeof buf)) ns = xstrdup(buf);
        free(url);
    }
    free(git_dir);
    if (ns) return ns;
    pthread_mutex_lock(&g_app_release_lock);
    ns = g_app_namespace ? xstrdup(g_app_namespace) : NULL;
    pthread_mutex_unlock(&g_app_release_lock);
    if (!ns && O.source && sar_namespace_from_url(O.source, buf, sizeof buf)) ns = xstrdup(buf);
    return ns;
}

static int app_release_engaged(void) { return sar_engaged(P.root); }

/* Whether a release with this verdict may be taken: 0 yes, -1 refused. With apply, the shared record is
 * raised to it first. */
static int app_release_admit(const char *commit, const char *branch, int verdict, const SarStatement *st, int apply,
                             const char *kind) {
    char why[512] = "", *ns = app_release_namespace();
    int rc = sar_admit(P.root, app_release_pins(), ns, branch, verdict, st, apply, why, sizeof why);
    if (rc != 0)
        set_error("the app release %.12s is refused: %s", commit, why);
    else if (verdict == SAR_VALID && apply)
        LOG("release: %.12s carries a valid post-quantum release signature (%s, key %s, generation %lld)", commit, kind,
            st->key_id, st->generation);
    free(ns);
    return rc;
}

/* Fetches the upstream's release notes into git_dir when it has them: 0 fetched or none published, -1
 * when it couldn't be told. */
static int fetch_release_notes(const char *git_dir, const char *target, const char *url, const char *const *auth) {
    char *listed = git_net((const char *const[]){"--git-dir", git_dir, "ls-remote", target, SAR_NOTES_REF, NULL}, P.root,
                           auth, url);
    char *out;
    if (!listed) return -1;
    if (!strstr(listed, SAR_NOTES_REF)) {
        free(listed);
        return 0;
    }
    free(listed);
    out = git_net((const char *const[]){"--git-dir", git_dir, "fetch", "-q", "--no-tags", target, SAR_NOTES_REFSPEC, NULL},
                  P.root, auth, url);
    if (!out) return -1;
    free(out);
    return 0;
}

/* commit's release note in git_dir (malloc'd; NULL with *found 0 when it has none); -1 when it can't be read. */
static int read_release_note(const char *git_dir, const char *commit, char **note) {
    char *list = git_run((const char *const[]){"--git-dir", git_dir, "notes", "--ref=" SAR_NOTES_REF, "list", NULL}, P.root,
                         NULL);
    char *line, *save = NULL;
    *note = NULL;
    if (!list) return -1;
    for (line = strtok_r(list, "\n", &save); line; line = strtok_r(NULL, "\n", &save)) {
        char *space = strchr(line, ' ');
        if (space && !strcmp(space + 1, commit)) {
            *space = 0;
            *note = git_run((const char *const[]){"--git-dir", git_dir, "cat-file", "blob", line, NULL}, P.root, NULL);
            free(list);
            return *note ? 0 : -1;
        }
    }
    free(list);
    return 0;
}

/* SAR_VALID, SAR_ABSENT or SAR_INVALID for commit's note in git_dir (SAR_ABSENT when no key is pinned). */
static int check_release_note(const char *git_dir, const char *commit, const char *branch, SarStatement *st) {
    char *tree_spec, *tree, *note = NULL, *ns, why[512] = "";
    int result;
    memset(st, 0, sizeof *st);
    if (!app_release_on()) return SAR_ABSENT;
    tree_spec = xasprintf("%s^{tree}", commit);
    tree = git_run((const char *const[]){"--git-dir", git_dir, "rev-parse", "--verify", tree_spec, NULL}, P.root, NULL);
    free(tree_spec);
    if (!tree) return SAR_INVALID;
    if (read_release_note(git_dir, commit, &note) != 0) {
        set_error("could not read %.12s's release note: %s", commit, last_error());
        free(tree);
        return SAR_INVALID;
    }
    ns = app_release_namespace();
    result = sar_check_note(note, app_release_pins(), ns, commit, tree, branch, st, why, sizeof why);
    if (result == SAR_INVALID) set_error("the release note on %.12s is refused: %s", commit, why);
    free(ns);
    free(note);
    free(tree);
    return result;
}

/* Whether commit may be taken from the upstream with its note in git_dir: 0 yes, -1 refused. verified_already
 * is set when a verified bundle manifest already covers commit. */
static int app_source_release_allowed(const char *git_dir, const char *commit, const char *branch, int verified_already,
                                      int apply) {
    SarStatement st;
    int verdict = check_release_note(git_dir, commit, branch, &st);
    if (verdict == SAR_INVALID) return -1;
    if (verdict == SAR_ABSENT && verified_already) return 0;
    return app_release_admit(commit, branch, verdict, &st, apply, SAR_SOURCE_KIND);
}

/* After the ratchet, a commit Stella goes back to must carry a valid release note itself or sit on top of
 * one along its first parents (this install's own changes). */
static int known_good_release_allowed(const char *commit) {
    char *git_dir, *list, *line, *save = NULL;
    const char *branch = O.source_ref ? O.source_ref : upstream_branch();
    int allowed = 0;
    if (!app_release_engaged()) return 1;
    if (!app_release_on()) return 0;
    git_dir = xasprintf("%s/.git", P.app);
    list = git_run((const char *const[]){"--git-dir", git_dir, "rev-list", "--first-parent", "-n", "300", commit, NULL},
                   P.root, NULL);
    for (line = list ? strtok_r(list, "\n", &save) : NULL; line && !allowed; line = strtok_r(NULL, "\n", &save)) {
        SarStatement st;
        allowed = check_release_note(git_dir, line, branch, &st) == SAR_VALID;
    }
    free(list);
    free(git_dir);
    return allowed;
}static int clone_source(void) {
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
        free(args.items[args.count - 3]);
        args.items[args.count - 3] = xstrdup(upstream_branch());
        remove_tree(staging);
        out = git_net((const char *const *)args.items, P.install_root,
                      extra.items ? (const char *const *)extra.items : NULL, remote);
    }
    if (!out) goto out;
    free(out);
    if (!O.source) {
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
    app_release_note_remote(remote);
    {
        char *git_dir = xasprintf("%s/.git", staging);
        const char *taken = O.source ? (O.source_ref ? O.source_ref : upstream_branch()) : args.items[args.count - 3];
        char *cloned = git_run((const char *const[]){"--git-dir", git_dir, "rev-parse", "--verify", "HEAD^{commit}", NULL},
                               P.install_root, NULL);
        int allowed = cloned != NULL;
        if (allowed && app_release_on())
            allowed = fetch_release_notes(git_dir, UPSTREAM_REMOTE_NAME, remote,
                                          extra.items ? (const char *const *)extra.items : NULL) == 0;
        if (allowed && g_clone_requires) {
            SarStatement st;
            CmdResult r;
            int verdict = check_release_note(git_dir, cloned, taken, &st);
            allowed = verdict == SAR_VALID;
            if (verdict == SAR_ABSENT)
                set_error("the app release %.12s has no valid post-quantum release signature, which the verified bundle "
                          "manifest it falls back from needs",
                          cloned);
            if (allowed && strcmp(cloned, g_clone_requires) != 0) {
                int ran = git_raw((const char *const[]){"--git-dir", git_dir, "merge-base", "--is-ancestor",
                                                        g_clone_requires, cloned, NULL},
                                  P.install_root, NULL, &r) == 0;
                allowed = ran && r.code == 0;
                if (ran) cmd_free(&r);
                if (!allowed)
                    set_error("the app source %.12s does not contain the verified bundle manifest's %.12s", cloned,
                              g_clone_requires);
            }
            if (allowed) allowed = app_release_admit(cloned, taken, verdict, &st, 1, SAR_SOURCE_KIND) == 0;
        } else if (allowed) {
            allowed = app_source_release_allowed(git_dir, cloned, taken, 0, 1) == 0;
        }
        free(cloned);
        free(git_dir);
        if (!allowed) goto out;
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
            if (i == 0 && j == names.count - 1) continue;
            path = xasprintf("%s/%s", dirs.items[i], names.items[j]);
            sl_push(paths, path);
            free(path);
        }
    }
    sl_free(&dirs);
    sl_free(&names);
}

static void register_link_handler(void) {
    const char *config = getenv("XDG_CONFIG_HOME"), *home = getenv("HOME");
    char *dir = config && *config ? xstrdup(config) : xasprintf("%s/.config", home && *home ? home : "/tmp");
    char *path = xasprintf("%s/mimeapps.list", dir), *target = NULL, *text = NULL, *out = NULL, *handler = NULL;
    const char *line_at, *line_end, *after_header, *named_in = NULL;
    size_t len = 0, i;
    struct stat st;
    mode_t mode = 0644;
    StrList others = {0};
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
        out = xasprintf("%.*s" LINK_MIME "=" DESKTOP_ID "\n%s", (int)(line_at - text), text, line_end);
    } else if (after_header) {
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

#define DEPS_REPAIR_FILE "stella-deps-repair.json"

typedef struct {
    int owed;
    char *path;
    char *record;
    size_t len;
    char *why;
} DepsDebt;

static void deps_debt_free(DepsDebt *d) {
    free(d->path);
    free(d->record);
    free(d->why);
    memset(d, 0, sizeof(*d));
}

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

static void deps_debt_read(DepsDebt *d) {
    char *dotgit = xasprintf("%s/.git", P.app), *dir;
    int got;
    memset(d, 0, sizeof(*d));
    if (!file_exists(dotgit)) {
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
        d->why = xstrdup(why && *why ? why : "unknown");
        mj_free(json);
    }
}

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
    if (!quiet) deps_debt_read(&debt);
    pthread_mutex_lock(&state_lock);
    wanted = !S.bun_lock_hash || strcmp(S.bun_lock_hash, lock_hash) != 0 || (!rune && !file_exists(electron_pkg)) ||
             debt.owed;
    pthread_mutex_unlock(&state_lock);
    if (debt.owed) {
        LOG("prepare: packages are owed (%s); installing them before Stella starts", debt.why);
        head = GIT("rev-parse", "HEAD");
    }
    if (wanted) {
        StrList env = base_environment();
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
        if (rune) env_set(&env, "STELLA_LAUNCHER_ENGINE", "rune");
        if (quiet) env_set(&env, "STELLA_APP_HYDRATION", P.hydration_file);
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
            long long log_after = file_size(P.install_log);
            char *logged = file_tail(P.install_log, log_after > log_before
                                                        ? (long)(log_after - log_before < 65536 ? log_after - log_before : 65536)
                                                        : 0);
            if (r.timed_out) set_error("bun install timed out after 30 minutes:\n%s", tail);
            else set_error("bun install failed (exit %d):\n%s", r.code, tail);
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
    /* The host can connect again (launcher-client.ts) on this listening socket after its fd-3 channel is lost. */
    int listen_fd;
    char *socket_path;
    /* The host writes its furthest startup phase, its channel's state and whether a turn is running here. */
    char *status_file;
    int accepted, refused;
    char last_refused[96];
    /* The engine leads its own session (POSIX_SPAWN_SETSID): everything it and its hosts start that doesn't detach
     * (setsid) stays in it, so what outlives the engine is found by session id. Its start time tells it from a
     * process that later reuses its pid. */
    unsigned long long start;
    /* This launcher ended it (electron_terminate): what its session leaves behind is ended too. */
    int ended;
    /* When it was reaped: a crash's time after ready, not counting the cleanup after it. */
    double reaped_at;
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

static void electron_free(Electron *e);
static int proc_stat(pid_t pid, char *state, pid_t *ppid, pid_t *pgrp);

/* A launcher that couldn't remove its start files leaves them; ten days on they go. */
static void prune_start_files(const char *run) {
    DIR *dir = opendir(run);
    struct dirent *entry;
    time_t now = time(NULL);
    if (!dir) return;
    while ((entry = readdir(dir))) {
        struct stat st;
        char *path;
        if (strncmp(entry->d_name, "start-", 6) != 0) continue;
        path = xasprintf("%s/%s", run, entry->d_name);
        if (lstat(path, &st) == 0 && !S_ISDIR(st.st_mode) && now - st.st_mtime > 10 * 86400) unlink(path);
        free(path);
    }
    closedir(dir);
}

/* The fd-3 channel can't be opened again once the host loses it, so each start also listens on a socket in the
 * launcher's private run folder (or a private /tmp folder when that path is too long for a socket address): the host
 * connects there after losing its channel (launcher-client.ts), and only Stella's own processes are taken. */
static void channel_listen(Electron *e, const char *run, const char *name) {
    struct sockaddr_un addr;
    char *path = xasprintf("%s/%s.sock", run, name);
    int fd;
    if (strlen(path) >= sizeof(addr.sun_path)) {
        char *dir = xasprintf("/tmp/stella-launcher-%u", (unsigned)geteuid());
        struct stat st;
        free(path);
        path = NULL;
        mkdir(dir, 0700);
        if (lstat(dir, &st) == 0 && S_ISDIR(st.st_mode) && st.st_uid == geteuid() && !(st.st_mode & 077))
            path = xasprintf("%s/%s.sock", dir, name);
        free(dir);
        if (!path || strlen(path) >= sizeof(addr.sun_path)) {
            LOG("supervisor: no reconnect socket for Stella's channel: no private folder with a short enough path");
            free(path);
            return;
        }
    }
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    memcpy(addr.sun_path, path, strlen(path) + 1);
    unlink(path);
    fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0 || bind(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0 || listen(fd, 4) != 0) {
        LOG("supervisor: no reconnect socket for Stella's channel (%s): %s", path, strerror(errno));
        if (fd >= 0) close(fd);
        unlink(path);
        free(path);
        return;
    }
    e->listen_fd = fd;
    e->socket_path = path;
}

static int pid_descends_from(pid_t pid, pid_t ancestor) {
    int depth;
    for (depth = 0; depth < 32 && pid > 1; depth++) {
        char state;
        pid_t ppid;
        if (pid == ancestor) return 1;
        if (!proc_stat(pid, &state, &ppid, NULL)) return 0;
        pid = ppid;
    }
    return 0;
}

/* Takes Stella's host back on the reconnect socket; anything that isn't the engine or one of its descendants is let go. */
static void channel_accept(Electron *e) {
    for (;;) {
        struct ucred cred;
        socklen_t len = sizeof(cred);
        int fd = accept4(e->listen_fd, NULL, NULL, SOCK_CLOEXEC);
        if (fd < 0) {
            if (errno == EINTR) continue;
            return;
        }
        memset(&cred, 0, sizeof(cred));
        if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &len) != 0 || cred.uid != geteuid() ||
            !pid_descends_from(cred.pid, e->pid)) {
            e->refused++;
            snprintf(e->last_refused, sizeof(e->last_refused), "pid %d uid %u", (int)cred.pid, (unsigned)cred.uid);
            LOG("channel: refused a client %s didn't start (%s)", e->engine ? "stella-engine" : "Electron", e->last_refused);
            close(fd);
            continue;
        }
        if (e->chan >= 0) close(e->chan);
        e->chan = fd;
        e->chan_len = 0;
        e->accepted++;
        LOG("channel: Stella's host connected again (pid %d, connection %d)", (int)cred.pid, e->accepted + 1);
    }
}

/* What the host last wrote to its status file (main/launcher-client.ts): its furthest startup phase, its channel's
 * state, and whether a reply was running when it last looked (fresh only while it keeps rewriting the file). */
static void read_start_status(const Electron *e, char *phase, size_t phase_size, char *channel, size_t channel_size,
                              int *turn) {
    size_t len = 0;
    char *data = e->status_file ? read_file(e->status_file, &len) : NULL;
    struct stat st;
    mj_value *status;
    const char *p, *ch;
    const mj_value *running;
    if (!data) return;
    status = mj_parse(data, len);
    p = mj_get_string(status, "phase");
    ch = mj_get_string(status, "channel");
    running = mj_get(status, "turn");
    if (p) snprintf(phase, phase_size, "%s", p);
    if (ch) snprintf(channel, channel_size, "%s", ch);
    if (running && running->type == MJ_BOOL && running->boolean && stat(e->status_file, &st) == 0 &&
        time(NULL) - st.st_mtime <= 30)
        *turn = 1;
    mj_free(status);
    free(data);
}

static void proc_comm(pid_t pid, char *comm, size_t size) {
    char path[64];
    FILE *f;
    snprintf(comm, size, "?");
    snprintf(path, sizeof(path), "/proc/%d/comm", (int)pid);
    if ((f = fopen(path, "re"))) {
        if (fgets(comm, (int)size, f)) comm[strcspn(comm, "\n")] = 0;
        fclose(f);
    }
}

/* A process's state, session id and start time (clock ticks after boot) from /proc/<pid>/stat. */
static int proc_session(pid_t pid, char *state, pid_t *sid, unsigned long long *start) {
    char path[64], buf[1024], *close_paren;
    long session;
    FILE *f;
    size_t n;
    snprintf(path, sizeof(path), "/proc/%d/stat", (int)pid);
    f = fopen(path, "re");
    if (!f) return 0;
    n = fread(buf, 1, sizeof(buf) - 1, f);
    fclose(f);
    buf[n] = 0;
    close_paren = strrchr(buf, ')');
    if (!close_paren ||
        sscanf(close_paren + 1, " %c %*d %*d %ld %*d %*d %*u %*u %*u %*u %*u %*u %*u %*d %*d %*d %*d %*d %*d %llu",
               state, &session, start) != 3)
        return 0;
    *sid = (pid_t)session;
    return 1;
}

/* git and its helpers (git-remote-http, git-upload-pack, ...): killed mid-write they leave 0-byte lock files in .git
 * that wedge every later sync, so they are only ever asked to end (git removes its lock files on SIGTERM). */
static int is_git_comm(const char *comm) { return !strncmp(comm, "git", 3); }

/* The sessions of the engines this launcher started (and, on trial, of the launcher that started it,
 * STELLA_LAUNCHER_EARLIER_SESSIONS): a runtime one start leaves for the next to reuse (the runtime-aot worker after a
 * relaunch) stays in the earlier engine's session, so a sweep covers every one of them that still has members. */
static struct {
    pid_t sid;
    unsigned long long start;
} g_sessions[8];
static int g_session_count;
/* Filled by each session_signal: whether each session's leader runs, and how many members it still has. */
static int g_session_live[8], g_session_members[8];

static void session_remember(pid_t sid, unsigned long long start) {
    int i;
    if (sid <= 1 || !start) return;
    for (i = 0; i < g_session_count; i++)
        if (g_sessions[i].sid == sid && g_sessions[i].start == start) return;
    if (g_session_count == (int)(sizeof(g_sessions) / sizeof(g_sessions[0]))) {
        memmove(g_sessions, g_sessions + 1, sizeof(g_sessions[0]) * (size_t)(g_session_count - 1));
        g_session_count--;
    }
    g_sessions[g_session_count].sid = sid;
    g_sessions[g_session_count].start = start;
    g_session_count++;
}

/* "sid:start,..." for a launcher this one starts on trial. */
static char *sessions_env(void) {
    char *out = xstrdup("STELLA_LAUNCHER_EARLIER_SESSIONS="), *next;
    int i;
    for (i = 0; i < g_session_count; i++) {
        next = xasprintf("%s%s%d:%llu", out, i ? "," : "", (int)g_sessions[i].sid, g_sessions[i].start);
        free(out);
        out = next;
    }
    return out;
}

static void sessions_adopt(void) {
    const char *value = getenv("STELLA_LAUNCHER_EARLIER_SESSIONS");
    char *copy, *item, *save = NULL;
    if (!value || !*value) {
        unsetenv("STELLA_LAUNCHER_EARLIER_SESSIONS");
        return;
    }
    copy = xstrdup(value);
    for (item = strtok_r(copy, ",", &save); item; item = strtok_r(NULL, ",", &save)) {
        int sid = 0;
        unsigned long long start = 0;
        if (sscanf(item, "%d:%llu", &sid, &start) == 2) session_remember((pid_t)sid, start);
    }
    free(copy);
    unsetenv("STELLA_LAUNCHER_EARLIER_SESSIONS");
}

/* Whether pid runs one of Stella's own executables: one from its install (runtimes/, app/, bin/, servers/: the engine,
 * Bun, the runtime, CLIs Stella ships), or the engine or Bun this launcher was handed (--engine-bin, a local Bun). Only
 * those are Stella's to end: anything else in an engine's session (an app Stella opened for the person, which an older
 * engine started there, or a program a person's agent started) is theirs and is left running. */
static int path_within(const char *path, const char *dir) {
    size_t n = dir ? strlen(dir) : 0;
    return n > 1 && !strncmp(path, dir, n) && path[n] == '/';
}

static int same_exe(const char *exe, const char *path) {
    size_t n = path ? strlen(path) : 0;
    /* A binary replaced or deleted while it runs reads "<path> (deleted)". */
    return n && !strncmp(exe, path, n) && (!exe[n] || !strcmp(exe + n, " (deleted)"));
}

static int stella_own_exe(pid_t pid) {
    static char *roots[2], *exes[2];
    static int known;
    char link[64], exe[PATH_MAX], resolved[PATH_MAX];
    ssize_t n;
    int i;
    if (!known) {
        known = 1;
        roots[0] = xstrdup(realpath(P.root, resolved) ? resolved : P.root);
        if (P.install_root && strcmp(P.install_root, P.root))
            roots[1] = xstrdup(realpath(P.install_root, resolved) ? resolved : P.install_root);
    }
    /* The engine and Bun can be chosen again by a later start (an update), so they are read each time. */
    for (i = 0; i < 2; i++) {
        const char *bin = i ? g_bun_bin : g_engine_bin;
        free(exes[i]);
        exes[i] = bin ? xstrdup(realpath(bin, resolved) ? resolved : bin) : NULL;
    }
    snprintf(link, sizeof(link), "/proc/%d/exe", (int)pid);
    n = readlink(link, exe, sizeof(exe) - 1);
    if (n <= 0) return 0;
    exe[n] = 0;
    for (i = 0; i < 2; i++)
        if (path_within(exe, roots[i]) || same_exe(exe, exes[i])) return 1;
    return 0;
}
/* What is left of those sessions, signalled with sig (0: only counted): git members only when git is set, the others
 * only when others is set; only git and Stella's own programs (stella_own_exe) count, the rest is never touched. Returns how many non-git members there are and, in *git_left, how many git members. A
 * session whose leader runs (a live engine) is skipped, as is one whose leader's pid a later process took. */
static int session_signal(int sig, int git, int others, int *git_left) {
    DIR *proc;
    struct dirent *entry;
    char state;
    pid_t sid;
    unsigned long long start;
    int left = 0, i;
    if (git_left) *git_left = 0;
    for (i = 0; i < g_session_count; i++) {
        g_session_members[i] = 0;
        /* Its leader still leads it: a live engine (a new process can't take a session id while members remain). */
        g_session_live[i] = proc_session(g_sessions[i].sid, &state, &sid, &start) && state != 'Z' && sid == g_sessions[i].sid;
    }
    proc = opendir("/proc");
    while (proc && (entry = readdir(proc))) {
        pid_t pid;
        char comm[64];
        int is_git, ours = -1;
        if (!isdigit((unsigned char)entry->d_name[0])) continue;
        pid = (pid_t)atol(entry->d_name);
        if (!proc_session(pid, &state, &sid, &start) || state == 'Z') continue;
        for (i = 0; i < g_session_count && ours < 0; i++)
            if (!g_session_live[i] && sid == g_sessions[i].sid && pid != sid && start >= g_sessions[i].start) ours = i;
        if (ours < 0) continue;
        proc_comm(pid, comm, sizeof(comm));
        is_git = is_git_comm(comm);
        if (!is_git && !stella_own_exe(pid)) {
            if (sig) LOG("supervisor: pid %d (%s) in stella-engine's session isn't one of Stella's own programs; leaving it",
                         (int)pid, comm);
            continue;
        }
        g_session_members[ours]++;
        if (is_git && git_left) (*git_left)++;
        if (!is_git) left++;
        if (sig && (is_git ? git : others)) {
            LOG("supervisor: pid %d (%s) Stella started outlived stella-engine; %s", (int)pid, comm,
                sig == SIGKILL ? "killing it" : "asking it to end");
            kill(pid, sig);
        }
    }
    if (proc) closedir(proc);
    return left;
}

/* After an engine is reaped, before anything else (the next start, the launcher's exit). When this launcher ended
 * Stella (a start that never got ready, a quit or teardown that never finished) or the engine died from a signal (a
 * crash, the OOM killer), what its sessions still run (a hung host the engine couldn't end, a runtime an earlier
 * start left) would keep Stella's single-instance lock from the next start: it is asked to end and, 3 s later,
 * killed, except git, which is only asked to end and waited for up to 5 s more. When Stella quit by itself, only git
 * it left (a fetch its quit didn't stop) is asked to end and waited for, so it can't race the next start's git;
 * anything else is left (a runtime the next start reuses). Only git and Stella's own programs are ever signalled: an app
 * Stella opened for the person (in a session of its own since Rune opens links and files detached, and in the engine's
 * session with an older engine) and what a person's agent started are left running either way. */
static void session_end_left(int ending) {
    double until;
    int others, git, i, kept = 0;
    others = session_signal(0, 0, 0, &git);
    if (git || (ending && others)) {
        session_signal(SIGTERM, 1, ending, NULL);
        if (ending && others) {
            until = now_seconds() + 3;
            while ((others = session_signal(0, 0, 0, &git)) && now_seconds() < until) usleep(100 * 1000);
            if (others) session_signal(SIGKILL, 0, 1, NULL);
        }
        until = now_seconds() + 5;
        while (((others = session_signal(0, 0, 0, &git)), git) && now_seconds() < until) usleep(100 * 1000);
        if (git) LOG("supervisor: %d git process(es) Stella started still running after SIGTERM; leaving them", git);
    }
    /* Sessions with nothing left are forgotten. */
    session_signal(0, 0, 0, &git);
    for (i = 0; i < g_session_count; i++)
        if (g_session_live[i] || g_session_members[i]) g_sessions[kept++] = g_sessions[i];
    g_session_count = kept;
}
/* Whether the child has ended (a zombie not reaped yet, or gone). */
static int child_ended(const Electron *e) {
    char state;
    pid_t sid;
    unsigned long long start;
    return !proc_session(e->pid, &state, &sid, &start) || state == 'Z';
}

/* Temp packs a fetch ended mid-transfer leaves in the checkout (git removes its lock files on SIGTERM, not these),
 * once nothing can still be writing them: before a start, older than a minute. */
static void sweep_tmp_packs(void) {
    char *dir = xasprintf("%s/.git/objects/pack", P.app);
    DIR *d = opendir(dir);
    struct dirent *entry;
    time_t now = time(NULL);
    unsigned long long bytes = 0;
    int count = 0;
    while (d && (entry = readdir(d))) {
        struct stat st;
        char *path;
        if (strncmp(entry->d_name, "tmp_", 4) != 0) continue;
        path = xasprintf("%s/%s", dir, entry->d_name);
        if (lstat(path, &st) == 0 && S_ISREG(st.st_mode) && now - st.st_mtime > 60 && unlink(path) == 0) {
            bytes += (unsigned long long)st.st_size;
            count++;
        }
        free(path);
    }
    if (d) closedir(d);
    if (count) LOG("supervisor: removed %d temp pack file(s) (%llu MB) an ended fetch left", count, bytes >> 20);
    free(dir);
}
static Electron *electron_spawn(const char *executable, char **err) {
    Electron *e = calloc(1, sizeof(*e));
    int pair[2], outp[2], child_chan, rc;
    posix_spawn_file_actions_t fa;
    posix_spawnattr_t attr;
    sigset_t none, all;
    StrList argv = {0}, env = electron_environment();
    char *stamp, *link = NULL;

    e->chan = e->out = e->listen_fd = -1;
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
    {
        static int starts;
        int lost = P.isolated && getenv("STELLA_LAUNCHER_TEST_LOST_PIPE") && !strcmp(getenv("STELLA_LAUNCHER_TEST_LOST_PIPE"), "1");
        char *run = xasprintf("%s/run", P.root);
        char *name = xasprintf("start-%d-%d", (int)getpid(), starts++);
        mkdirs(run, 0700);
        prune_start_files(run);
        e->status_file = xasprintf("%s/%s.json", run, name);
        unlink(e->status_file);
        env_set(&env, "STELLA_LAUNCHER_STATUS_FILE", e->status_file);
        if (lost) {
            LOG("supervisor: test: Stella's channel is closed from this end and its reconnect socket is never served");
            e->socket_path = xasprintf("%s/%s-lost.sock", run, name);
            close(e->chan);
            e->chan = -1;
        } else {
            channel_listen(e, run, name);
        }
        if (e->socket_path) env_set(&env, "STELLA_LAUNCHER_SOCKET", e->socket_path);
        free(run);
        free(name);
    }

    sl_push(&argv, executable);
    if (g_engine_bin && !strcmp(executable, g_engine_bin)) {
        char *rune_root = xasprintf("%s/packages/desktop-rune", P.app);
        e->engine = 1;
        sweep_tmp_packs();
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
    if ((link = open_url_take())) sl_push(&argv, link);
    if (quiet_now()) LOG("launcher: quiet restart (%s)", quiet_now());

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
    posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF | (e->engine ? POSIX_SPAWN_SETSID : 0));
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
        if (e->chan >= 0) close(e->chan);
        e->chan = -1;
        e->out = -1;
        e->log_unchecked = 0;
        electron_free(e);
        return NULL;
    }
    e->out = outp[0];
    if (e->engine) {
        char state;
        pid_t sid;
        if (!proc_session(e->pid, &state, &sid, &e->start)) e->start = 0;
        session_remember(e->pid, e->start);
    }
    LOG("supervisor: spawned %s pid %d", g_engine_bin && !strcmp(executable, g_engine_bin) ? "stella-engine" : "Electron",
        (int)e->pid);
    return e;
}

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
    e->ended = 1;
    kill(e->pid, SIGTERM);
    if (e->kill_at == 0) e->kill_at = now_seconds() + 8;
}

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

static int wait_for_state(pid_t pid, const char *states, double seconds) {
    double until = now_seconds() + seconds;
    char state;
    do {
        if (!proc_stat(pid, &state, NULL, NULL) || strchr(states, state)) return 1;
        usleep(10 * 1000);
    } while (now_seconds() < until);
    return 0;
}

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
        LOG("supervisor: ending stella-engine's host group %d (git in it is only asked to end)", (int)host);
        proc = opendir("/proc");
        while (proc && (entry = readdir(proc))) {
            pid_t pid;
            char comm[64];
            if (!isdigit((unsigned char)entry->d_name[0])) continue;
            pid = (pid_t)atol(entry->d_name);
            if (!proc_stat(pid, &state, &ppid, &pgrp) || pgrp != host) continue;
            proc_comm(pid, comm, sizeof(comm));
            kill(pid, is_git_comm(comm) ? SIGTERM : SIGKILL);
        }
        if (proc) closedir(proc);
        if (!wait_for_state(host, "Z", 2.0)) LOG("supervisor: host %d had not ended 2s after SIGKILL", (int)host);
    }
    kill(e->pid, SIGKILL);
}

static void electron_free(Electron *e) {
    int i;
    if (e->chan >= 0) close(e->chan);
    if (e->out >= 0) close(e->out);
    if (e->listen_fd >= 0) {
        close(e->listen_fd);
        unlink(e->socket_path);
    }
    if (e->status_file) unlink(e->status_file);
    free(e->socket_path);
    free(e->status_file);
    if (e->log) fclose(e->log);
    for (i = 0; i < OUTPUT_LINES; i++) free(e->lines[i]);
    free(e->partial);
    free(e->chan_buf);
    free(e);
}

typedef enum { OUT_QUIT, OUT_RELAUNCH, OUT_CRASHED, OUT_FAILED } OutcomeKind;

typedef struct {
    OutcomeKind kind;
    int quiet; /* OUT_RELAUNCH: Stella asked for a background restart (a quiet kind) */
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
static void mark_bundle_known_good(const char *commit);
enum { SETUP_INSTALL, SETUP_HYDRATE, SETUP_START, SETUP_STAGES };
static int g_install_failed;
static SetupStartup g_setup_startup;
static int g_setup_published_bundle;
static int setup_active(int stage);
static void setup_end(int stage, const char *outcome, const char *failure);
static void setup_counts_flush_later(void);
static int quit_during_setup_test(void);
static void setup_start_begin(const char *version);
static void setup_start_ready(const char *version);
static void setup_start_unready(const Outcome *result, int shutdown_requested);
static void setup_stage_touch(int stage);

static int late_exit_notice(Electron *e, int *code, int *expected, int *quiet) {
    char buf[4096];
    ssize_t n;
    size_t off = 0;
    int found = 0;
    if (e->chan < 0) return 0;
    fcntl(e->chan, F_SETFL, O_NONBLOCK);
    while ((n = read(e->chan, buf, sizeof(buf))) > 0 || (n < 0 && errno == EINTR))
        if (n > 0) append_buf(&e->chan_buf, &e->chan_len, buf, (size_t)n);
    while (e->chan_buf && off < e->chan_len) {
        char *nl = memchr(e->chan_buf + off, '\n', e->chan_len - off);
        size_t len = nl ? (size_t)(nl - (e->chan_buf + off)) : e->chan_len - off;
        mj_value *msg = mj_parse(e->chan_buf + off, len);
        const char *op = mj_get_string(msg, "op");
        if (op && !strcmp(op, "exiting")) {
            double c = 0;
            const mj_value *meant = mj_get(msg, "expected");
            mj_get_number(msg, "code", &c);
            *code = (int)c;
            if (meant && meant->type == MJ_BOOL && meant->boolean) *expected = 1;
            *quiet = quiet_kind(mj_get_string(msg, "quiet"));
            found = 1;
        }
        mj_free(msg);
        off += len + 1;
    }
    e->chan_len = 0;
    return found;
}

static void supervise_take_ready(double *ready_at, double *timers, const char *start_version) {
    *ready_at = now_seconds();
    g_setup_startup.ready = 1;
    LOG("supervisor: ready");
    quiet_end("Stella is ready");
    trial_confirm();
    if (setup_active(SETUP_INSTALL)) {
        setup_end(SETUP_INSTALL, "done", NULL);
        setup_counts_flush_later();
    }
    setup_start_ready(start_version);
    if (g_bundle_stage) {
        int first = 0;
        pthread_mutex_lock(&state_lock);
        if (S.bundle_commit && !S.bundle_ready_at) {
            S.bundle_ready_at = iso_now();
            first = 1;
        }
        pthread_mutex_unlock(&state_lock);
        if (first) state_save();
        hydrate_start();
    }
    timers[T_STABLE] = *ready_at + O.stable_seconds;
    ui_set(PHASE_RUNNING, NULL);
    if (O.self_test && g_ui && O.capture_dir) {
        g_idle_add(ui_tour_cb, NULL);
        timers[T_SELF_TEST_QUIT] = *ready_at + (O.hold > 4 ? O.hold : 4);
    } else {
        ui_hide();
        if (O.self_test) timers[T_SELF_TEST_QUIT] = *ready_at + O.hold;
    }
}

static Outcome supervise(const char *electron_bin) {
    Outcome result;
    Electron *e;
    char *err = NULL, *spawned_head, *spawned_bundle;
    double timers[T_COUNT] = {0};
    double ready_at = 0, now;
    char *pending_reason = NULL;
    int quit_requested = 0, announced = 0, announced_code = 0, announced_quiet = 0, exited = 0, links_due;
    int expected_exit = 0;
    int shutdown_requested = 0;
    int counts_start;
    char start_version[SETUP_START_VERSION_MAX];
    double start_touched = 0;
    int waited_longer = 0, drop_channel = 0, channel_dropped = 0;
    const char *drop_on = P.isolated ? getenv("STELLA_LAUNCHER_TEST_DROP_CHANNEL") : NULL;

    memset(&result, 0, sizeof(result));
    const char *child = g_engine_bin && !strcmp(electron_bin, g_engine_bin) ? "stella-engine" : "Electron";
    spawned_head = g_bundle_stage ? NULL : GIT("rev-parse", "HEAD");
    if (!spawned_head) spawned_head = xstrdup("");
    spawned_bundle = g_bundle_stage && S.bundle_commit ? xstrdup(S.bundle_commit) : NULL;
    {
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
    }
    setup_startup_head(&g_setup_startup, spawned_head);
    counts_start = !setup_active(SETUP_INSTALL);
    setup_start_version(start_version, *spawned_head ? spawned_head : spawned_bundle ? spawned_bundle : "",
                        g_engine_bin && !strcmp(electron_bin, g_engine_bin)
                            ? (g_engine_version ? g_engine_version : "rune") : NULL);
    e = electron_spawn(electron_bin, &err);
    if (!e) {
        g_setup_startup.termination = "spawn-failed";
        result.kind = OUT_FAILED;
        result.reason = xasprintf("Stella could not be started: %s", err);
        if (counts_start) {
            setup_start_begin(start_version);
            setup_start_unready(&result, 0);
        }
        free(err);
        free(spawned_head);
        free(spawned_bundle);
        return result;
    }
    if (g_setup_startup.phase) g_setup_startup.phase = "spawned";
    if (counts_start) setup_start_begin(start_version);
    g_shutdown = 0;
    g_atomic_int_set(&g_focus, 0);
    g_current = e;
    timers[T_READY_TIMEOUT] = now_seconds() + O.ready_timeout;

    while (!exited) {
        struct pollfd fds[4];
        int nfds = 0, i, wait_ms = 200;
        char buf[16384];
        pid_t w;
        if (e->chan >= 0) { fds[nfds].fd = e->chan; fds[nfds].events = POLLIN; nfds++; }
        if (e->out >= 0) { fds[nfds].fd = e->out; fds[nfds].events = POLLIN; nfds++; }
        if (g_focus_wake >= 0) { fds[nfds].fd = g_focus_wake; fds[nfds].events = POLLIN; nfds++; }
        if (e->listen_fd >= 0) { fds[nfds].fd = e->listen_fd; fds[nfds].events = POLLIN; nfds++; }
        if (poll(fds, (nfds_t)nfds, wait_ms) > 0) {
            for (i = 0; i < nfds; i++) {
                ssize_t n;
                if (!(fds[i].revents & (POLLIN | POLLHUP | POLLERR))) continue;
                if (fds[i].fd == g_focus_wake) {
                    eventfd_t count;
                    while (eventfd_read(g_focus_wake, &count) < 0 && errno == EINTR) {}
                    continue;
                }
                if (fds[i].fd == e->listen_fd) {
                    channel_accept(e);
                    continue;
                }
                if (fds[i].fd != e->out && fds[i].fd != e->chan) continue;
                n = read(fds[i].fd, buf, sizeof(buf));
                if (n < 0 && (errno == EINTR || errno == EAGAIN)) continue;
                if (fds[i].fd == e->out) {
                    if (n <= 0) { close(e->out); e->out = -1; }
                    else output_append(e, buf, (size_t)n);
                    continue;
                }
                if (n <= 0) {
                    char state;
                    close(e->chan);
                    e->chan = -1;
                    e->chan_len = 0;
                    if (e->listen_fd >= 0 && !announced && proc_stat(e->pid, &state, NULL, NULL) && state != 'Z' &&
                        state != 'X')
                        LOG("channel: Stella's host closed its channel; listening for it again");
                    continue;
                }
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
                        const char *phase = mj_get_string(msg, "phase");
                        if (!ready_at && !pending_reason && !announced) {
                            const char *was = g_setup_startup.phase;
                            setup_startup_progress(&g_setup_startup, phase);
                            if (g_setup_startup.phase != was) {
                                setup_stage_touch(SETUP_START);
                                start_touched = now_seconds();
                            }
                        }
                        if (drop_on && phase && !strcmp(drop_on, phase) && !strcmp(phase, "host-connected")) drop_channel = 1;
                    } else if (op && !strcmp(op, "ready")) {
                        if (pending_reason || announced) {
                            if (ready_at == 0) LOG("supervisor: %s reported ready after this run was ended; ignored", child);
                        } else if (ready_at == 0) {
                            supervise_take_ready(&ready_at, timers, start_version);
                        } else {
                            LOG("supervisor: %s reported ready again on a new connection", child);
                        }
                        if (drop_on && !strcmp(drop_on, "ready")) drop_channel = 1;
                    } else if (op && !strcmp(op, "focused")) {
                        const mj_value *focused = mj_get(msg, "focused");
                        timers[T_FOCUS] = 0;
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
                        announced_quiet = quiet_kind(mj_get_string(msg, "quiet"));
                        LOG("supervisor: %s is exiting with %d%s%s%s", child, announced_code,
                            announced_quiet ? " (quiet: " : "", announced_quiet ? QUIET_KINDS[announced_quiet] : "",
                            announced_quiet ? ")" : "");
                        timers[T_EXIT_GRACE] = now_seconds() + 10;
                        if (expected_exit || announced_code == RELAUNCH_EXIT_CODE) setup_end(SETUP_START, NULL, NULL);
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

        if (drop_channel && !channel_dropped) {
            channel_dropped = 1;
            LOG("supervisor: test: dropping Stella's channel on %s", drop_on);
            if (e->chan >= 0) {
                shutdown(e->chan, SHUT_RDWR);
                close(e->chan);
                e->chan = -1;
                e->chan_len = 0;
            }
        }
        now = now_seconds();
        links_due = ready_at && !pending_reason && !announced && !quit_requested && !g_shutdown;
        if (g_atomic_int_get(&g_focus) || (links_due && open_url_waiting())) {
            char token[sizeof(g_focus_token)], *url = links_due ? open_url_take() : NULL, *line;
            char *quoted_url = url ? mj_quote(url) : NULL;
            g_mutex_lock(&g_focus_lock);
            g_atomic_int_set(&g_focus, 0);
            memcpy(token, g_focus_token, sizeof(token));
            g_focus_token[0] = 0;
            g_mutex_unlock(&g_focus_lock);
            line = xasprintf("{\"op\":\"focus\"%s%s%s%s%s}\n", token[0] ? ",\"token\":\"" : "", token,
                             token[0] ? "\"" : "", quoted_url ? ",\"url\":" : "", quoted_url ? quoted_url : "");
            if (electron_send(e, line) == 0 || !url) {
                if (url) LOG("supervisor: a stella:// link goes to %s", child);
                free(url);
            } else {
                open_url_requeue(url);
            }
            free(line);
            free(quoted_url);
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
                if (ready_at == 0 && !pending_reason && !announced) {
                    char phase[32] = "", channel[160] = "";
                    int turn = 0, waited = (int)O.ready_timeout * (waited_longer ? 2 : 1);
                    read_start_status(e, phase, sizeof(phase), channel, sizeof(channel), &turn);
                    LOG("supervisor: no ready within %ds; channel: %s, %d reconnection(s), %d refused%s%s; status file: %s "
                        "(channel %s%s)",
                        waited, e->chan >= 0 ? "connected" : "not connected", e->accepted, e->refused,
                        e->last_refused[0] ? ", last refused " : "", e->last_refused, phase[0] ? phase : "none",
                        channel[0] ? channel : "none", turn ? ", a reply running" : "");
                    if (!strcmp(phase, "ready") || !strcmp(phase, "window-painted") || turn) {
                        LOG("supervisor: Stella started but nothing arrived on its channel (%s); taking its status file",
                            channel[0] ? channel : "none");
                        setup_startup_progress(&g_setup_startup, "host-connected");
                        setup_startup_progress(&g_setup_startup, "window-painted");
                        supervise_take_ready(&ready_at, timers, start_version);
                    } else if (!strcmp(phase, "host-connected") && !waited_longer) {
                        LOG("supervisor: Stella's host is up but not ready yet (channel %s); giving it another %ds",
                            channel[0] ? channel : "none", (int)O.ready_timeout);
                        waited_longer = 1;
                        setup_startup_progress(&g_setup_startup, "host-connected");
                        timers[T_READY_TIMEOUT] = now + O.ready_timeout;
                    } else {
                        g_setup_startup.termination = "timeout";
                        pending_reason = xasprintf("Stella didn't finish starting within %d seconds.", waited);
                        electron_terminate(e);
                    }
                }
                break;
            case T_STABLE:
                /* Not for a start that has died (reaped on this loop's next turn) or that this launcher is ending:
                 * neither is proof it works. */
                if (e->ended || child_ended(e)) {
                    timers[T_STABLE] = now + 0.2;
                } else if (!pending_reason && *spawned_head) {
                    char *out = GIT("update-ref", KNOWN_GOOD_REF, spawned_head);
                    if (out) LOG("supervisor: %ds stable; %s = %.12s", (int)O.stable_seconds, KNOWN_GOOD_REF, spawned_head);
                    else LOG("supervisor: could not mark known-good: %s", last_error());
                    free(out);
                } else if (!pending_reason && spawned_bundle) {
                    mark_bundle_known_good(spawned_bundle);
                }
                break;
            case T_SELF_TEST_QUIT:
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
        if (!ready_at && counts_start && now - start_touched >= SETUP_START_TOUCH_SECONDS) {
            if (start_touched) setup_stage_touch(SETUP_START);
            start_touched = now;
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
            e->reaped_at = now_seconds();
            exited = 1;
            if (e->out >= 0) {
                ssize_t n;
                fcntl(e->out, F_SETFL, O_NONBLOCK);
                while ((n = read(e->out, buf, sizeof(buf))) > 0 || (n < 0 && errno == EINTR))
                    if (n > 0) output_append(e, buf, (size_t)n);
                if (n < 0) LOG("supervisor: %s's output pipe is still held open by processes it started", child);
            }
            if (e->engine) session_end_left(e->ended || WIFSIGNALED(e->status));
            if (!announced && late_exit_notice(e, &announced_code, &expected_exit, &announced_quiet)) {
                announced = 1;
                LOG("supervisor: %s announced its exit with %d as it exited", child, announced_code);
            }
        }
    }

    {
        int code = WIFEXITED(e->status) ? WEXITSTATUS(e->status) : -1;
        int sig = WIFSIGNALED(e->status) ? WTERMSIG(e->status) : 0;
        char *detail = sig ? xasprintf("signal %d", sig) : xasprintf("exit %d", code);
        StrList output = output_last_lines(e);
        double reaped_at = e->reaped_at;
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
        if (sig == 0 && code == RELAUNCH_EXIT_CODE) {
            result.kind = OUT_RELAUNCH;
            result.quiet = announced ? announced_quiet : 0;
            goto done;
        }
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
        result.since_ready = reaped_at - ready_at;
    }
done:
    if (setup_active(SETUP_START)) setup_start_unready(&result, shutdown_requested);
    free(spawned_head);
    free(spawned_bundle);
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

#define PUBLISHED_CANDIDATE_REF "refs/stella/published-candidate"

/* Fetches the published tip into a private ref, checks its release signature, and only then moves the
 * shared published ref to it. The record is raised when the checkout actually moves (take_published). */
static char *fetch_published(void) {
    char *out, *git_dir = xasprintf("%s/.git", P.app), *tip, *moved;
    const char *branch = O.source ? (O.source_ref ? O.source_ref : upstream_branch()) : NULL;
    int notes = 0;
    SarStatement st;
    if (O.source) {
        char *spec = xasprintf("+%s:%s", O.source_ref ? O.source_ref : "HEAD", PUBLISHED_CANDIDATE_REF);
        out = GIT("fetch", "--quiet", "--no-tags", O.source, spec);
        free(spec);
        if (out && app_release_on()) notes = fetch_release_notes(git_dir, O.source, O.source, NULL);
    } else {
        char *remote = NULL, *token = NULL, *header;
        StrList auth = {0};
        if (bootstrap_access(&remote, &token) != 0) {
            free(git_dir);
            return NULL;
        }
        header = xasprintf("GIT_CONFIG_VALUE_0=Authorization: Bearer %s", token);
        sl_push(&auth, "GIT_CONFIG_COUNT=2");
        sl_push(&auth, "GIT_CONFIG_KEY_0=http.extraHeader");
        sl_push(&auth, header);
        sl_push(&auth, "GIT_CONFIG_KEY_1=protocol.version");
        sl_push(&auth, "GIT_CONFIG_VALUE_1=1");
        free(header);
        for (;;) {
            char *spec = xasprintf("+refs/heads/%s:%s", upstream_branch(), PUBLISHED_CANDIDATE_REF);
            out = git_run((const char *const[]){"fetch", "--quiet", "--no-tags", remote, spec, NULL}, P.app,
                          (const char *const *)auth.items);
            free(spec);
            if (out || !fall_back_to_legacy_branch()) break;
        }
        branch = upstream_branch();
        if (out && app_release_on()) notes = fetch_release_notes(git_dir, remote, remote, (const char *const *)auth.items);
        sl_free(&auth);
        free(remote);
        free(token);
    }
    if (!out || notes != 0) {
        free(out);
        free(git_dir);
        return NULL;
    }
    free(out);
    tip = GIT("rev-parse", "--verify", PUBLISHED_CANDIDATE_REF "^{commit}");
    if (tip) {
        int verdict = check_release_note(git_dir, tip, branch, &st);
        if (verdict == SAR_INVALID || app_release_admit(tip, branch, verdict, &st, 0, SAR_SOURCE_KIND) != 0) {
            LOG("release: not taking the published %.12s: %s", tip, last_error());
            free(tip);
            tip = NULL;
        } else {
            pthread_mutex_lock(&g_app_release_lock);
            free(g_published_tip);
            g_published_tip = xstrdup(tip);
            g_published_release = st;
            g_published_verdict = verdict;
            pthread_mutex_unlock(&g_app_release_lock);
        }
    }
    if (tip && !(moved = GIT("update-ref", PUBLISHED_REF, tip))) {
        free(tip);
        tip = NULL;
    } else if (tip) {
        free(moved);
    }
    free(git_dir);
    return tip;
}

/* Raises the shared record to the published tip fetch_published checked, before the checkout moves onto
 * it: 0, or -1 when it may not be taken. */
static int take_published(const char *tip) {
    SarStatement st;
    int verdict, known;
    const char *branch = O.source ? (O.source_ref ? O.source_ref : upstream_branch()) : upstream_branch();
    pthread_mutex_lock(&g_app_release_lock);
    known = g_published_tip && !strcmp(g_published_tip, tip);
    st = g_published_release;
    verdict = g_published_verdict;
    pthread_mutex_unlock(&g_app_release_lock);
    if (!known) {
        set_error("the published %.12s was not checked", tip);
        return -1;
    }
    return app_release_admit(tip, branch, verdict, &st, 1, SAR_SOURCE_KIND);
}
static int pull_forward_after_failure(void) {
    char *git_dir;
    int has_git;
    if (!g_git || !g_signer) return 0;
    git_dir = xasprintf("%s/.git", P.app);
    has_git = file_exists(git_dir);
    free(git_dir);
    if (!has_git) return 0;
    return sk_pull_forward_after_failure(host());
}

static void take_published_engine_version(void);

static void heal_returned_version(void) { sk_heal_returned_version(host()); }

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
    if (!has_known_good()) return reinstall();
    if (!signer()) return -1;
    return sk_return_to_known_good(host(), automatic);
}

#define UPDATE_BASE_URL RELEASES_URL "/launcher/stable"

static volatile int g_staged_version;

typedef enum { CHECK_PENDING, CHECK_OFF, CHECK_CURRENT, CHECK_STAGED, CHECK_FAILED } CheckResult;

static GMutex g_update_lock;
static CheckResult g_first_check = CHECK_OFF;
static const char *g_update_status;
static double g_update_from, g_update_to;
static unsigned g_update_seq;
static GCond g_update_cond;
static int g_updates_on, g_check_requested;
static unsigned g_checks_done;
static CheckResult g_last_check = CHECK_OFF;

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

static char *candidate_launcher(void) { return xasprintf("%s/stella-launcher.candidate", P.bin_dir); }

typedef struct {
    int candidate;
    int attempts;
    int refused;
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

static char *fetch_sized(const char *url, int trim_text, size_t *len) {
    char *argv[] = {"curl", "-fsSL", "--retry", "2", "--connect-timeout", "30", "--max-time", "60", (char *)url, NULL};
    StrList env = base_environment();
    CmdResult r;
    char *text = NULL;
    if (run_cmd(argv, NULL, env.items, NULL, 90, &r) == 0) {
        if (!r.timed_out && r.code == 0) {
            text = trim_text ? trimmed(r.out) : xstrdup(r.out);
            if (len) *len = r.out_len;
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

static char *fetch(const char *url, int trim_text) { return fetch_sized(url, trim_text, NULL); }

static char *fetch_text(const char *url) { return fetch(url, 1); }

/* SHA256SUMS as signed: refused when it holds a NUL, which the C string would cut short. */
static char *fetch_sums(const char *base) {
    char *url = xasprintf("%s/SHA256SUMS", base), *sums;
    size_t len = 0;
    sums = fetch_sized(url, 0, &len);
    free(url);
    if (sums && strlen(sums) != len) {
        LOG("update: SHA256SUMS holds a NUL byte; refused");
        free(sums);
        return NULL;
    }
    return sums;
}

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

/* 0 while releases without a hybrid signature still count here, 1 once they don't, -1 when that can't
 * be read (counted as 1). */
static int release_state(void) {
    char *path = xasprintf("%s/%s", P.root, SPQ_RELEASE_RATCHET_FILE);
    struct stat st;
    int state = stat(path, &st) == 0 ? 1 : errno == ENOENT ? 0 : -1;
    free(path);
    return state;
}

static int release_ratcheted(void) { return release_state() != 0; }

static char *candidate_provenance(const char *slot) { return xasprintf("%s.hybrid", slot); }

/* Once ratcheted, a staged launcher runs (even for --version) only when it was staged from a release
 * whose hybrid signature verified: its <slot>.hybrid holds the sha256 that release listed for it. */
static int candidate_vouched(const char *slot) {
    char *mark, *recorded, *actual;
    int ok;
    if (release_state() == 0 || !file_exists(slot)) return 1;
    mark = candidate_provenance(slot);
    recorded = read_file(mark, NULL);
    actual = sha256_file(slot);
    ok = recorded && actual && !strcmp(g_strstrip(recorded), actual);
    free(mark);
    free(recorded);
    free(actual);
    return ok;
}

/* The check, removing the staged launcher (and forgetting it was staged) when it falls short. Callers hold
 * g_stage_lock and don't call it while a trial has claimed the slot. */
static int candidate_trusted(const char *slot) {
    char *mark;
    if (candidate_vouched(slot)) return 1;
    LOG("update: removing the staged launcher %s: it wasn't staged from a release with a valid post-quantum signature",
        slot);
    mark = candidate_provenance(slot);
    unlink(slot);
    unlink(mark);
    free(mark);
    g_staged_version = 0;
    return 0;
}

/* The release's hybrid signature (pq/stella_pq.h) against the pinned RELEASE_PUBLIC_KEY: 1 valid, 0
 * not published (or no key pinned), -1 refused or unreadable. Once one verifies, this install records it
 * and from then on a release without a valid hybrid signature is refused. */
static int release_hybrid_check(const char *base, long version, const char *sums) {
    size_t key_len = 0, sig_len = 0;
    unsigned char *key = NULL, *sig = NULL;
    char *url, *text;
    int result = -1;
    if (!*RELEASE_PUBLIC_KEY) {
        if (!release_ratcheted()) return 0;
        LOG("update: this launcher pins no post-quantum release key, which every release must be checked with here now");
        return -1;
    }
    url = xasprintf("%s/%s", base, SPQ_RELEASE_SIGNATURE_FILE);
    text = fetch_text(url);
    free(url);
    if (!text) {
        if (last_error_transient() == NET_RETRY_MISSING) return 0;
        LOG("update: %s couldn't be read", SPQ_RELEASE_SIGNATURE_FILE);
        return -1;
    }
    key = spq_unbase64(RELEASE_PUBLIC_KEY, &key_len);
    sig = spq_unbase64(text, &sig_len);
    if (spq_release_verify(key, key_len, (unsigned long long)version, sums, strlen(sums), sig, sig_len)) {
        result = 1;
        if (release_state() == 0) {
            char *path = xasprintf("%s/%s", P.root, SPQ_RELEASE_RATCHET_FILE), *slot = candidate_launcher();
            int failed;
            /* Published under g_stage_lock, which a trial holds from its final check through its spawn, so the
             * candidate starts under the policy from either before or after this, never a mix. A slot claimed
             * for a trial is cleaned up once the trial lets it go. */
            g_mutex_lock(&g_stage_lock);
            failed = write_file_atomic(path, SPQ_RELEASE_ALG "\n", strlen(SPQ_RELEASE_ALG "\n"), 0644) != 0 ? errno : 0;
            if (!failed) {
                fsync_dir(P.root);
                if (!g_atomic_int_get(&g_trial_running)) candidate_trusted(slot);
            }
            g_mutex_unlock(&g_stage_lock);
            if (!failed) {
                LOG("update: %ld carries a valid post-quantum signature; releases without one are refused from now on",
                    version);
            } else {
                LOG("update: could not record that releases need a post-quantum signature here (%s); not updating",
                    strerror(failed));
                result = -1;
            }
            free(slot);
            free(path);
        }
    } else {
        LOG("update: %s does not verify against the pinned key", SPQ_RELEASE_SIGNATURE_FILE);
    }
    free(key);
    free(sig);
    free(text);
    return result;
}

static int release_signature_valid(const char *base, long version, const char *sums, const char *classical, int *hybrid) {
    *hybrid = 0;
    switch (release_hybrid_check(base, version, sums)) {
    case 1:
        *hybrid = 1;
        return 1;
    case -1:
        return 0;
    }
    if (release_ratcheted()) {
        LOG("update: %ld has no post-quantum signature, which every release must have here now", version);
        return 0;
    }
    return update_signature_valid(version, sums, classical);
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
    char *sums = NULL, *signature = NULL, *sum = NULL, *staged = NULL, *installed = NULL, *provenance = NULL;
    int probed, hybrid = 0;
    CheckResult result = CHECK_FAILED;
    free(url);
    if (text && end != text) {
        const char *first = text;
        while (g_ascii_isspace(*first)) first++;
        while (g_ascii_isspace(*end)) end++;
        /* A build number as sign-launcher-release.ts signs it: decimal, 1..INT_MAX, only whitespace around it. */
        if (*end || published > INT_MAX || !g_ascii_isdigit(*first) || *first == '0') published = -1;
    }
    if (!text || end == text || published <= 0) {
        LOG("update: no published version (%s)", text ? text : "unreachable");
        goto out;
    }
    if (published <= LAUNCHER_VERSION || published <= g_staged_version || published <= staged_launcher_version()) {
        LOG("update: %ld is current", published);
        result = CHECK_CURRENT;
        if (*RELEASE_PUBLIC_KEY && !release_ratcheted() && (sums = fetch_sums(base)))
            release_hybrid_check(base, published, sums);
        goto out;
    }
    if (published == trial_refused_version()) {
        LOG("update: %ld failed its trial here; waiting for a newer launcher", published);
        result = CHECK_CURRENT;
        goto out;
    }
    if (g_atomic_int_get(&g_trial_running)) {
        LOG("update: a launcher is on trial; checking again later");
        goto out;
    }
    LOG("update: %ld available (running %d)", published, LAUNCHER_VERSION);
    update_report("Downloading update…", 0.05, 0.7);
    sums = fetch_sums(base);
    url = xasprintf("%s/SHA256SUMS.sig", base);
    signature = fetch_text(url);
    free(url);
    if (!sums || !release_signature_valid(base, published, sums, signature, &hybrid)) goto out;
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
    installed = candidate_launcher();
    {
        int fd = open(staged, O_RDONLY | O_CLOEXEC);
        if (fd >= 0) {
            fsync(fd);
            close(fd);
        }
    }
    g_mutex_lock(&g_stage_lock);
    if (g_atomic_int_get(&g_trial_running)) {
        g_mutex_unlock(&g_stage_lock);
        LOG("update: a launcher went on trial meanwhile; staging %ld later", published);
        unlink(staged);
        goto out;
    }
    provenance = candidate_provenance(installed);
    if (hybrid ? write_file_atomic(provenance, sum, strlen(sum), 0644) != 0 : unlink(provenance) != 0 && errno != ENOENT) {
        g_mutex_unlock(&g_stage_lock);
        LOG("update: could not record how %s was verified: %s", installed, strerror(errno));
        unlink(staged);
        goto out;
    }
    if (rename(staged, installed) != 0) {
        g_mutex_unlock(&g_stage_lock);
        LOG("update: could not stage %s: %s", installed, strerror(errno));
        unlink(staged);
        goto out;
    }
    fsync_dir(P.bin_dir);
    g_mutex_unlock(&g_stage_lock);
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
    free(provenance);
    return result;
}

static double wall_seconds(void) { return (double)g_get_real_time() / G_USEC_PER_SEC; }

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
    if (g_trial_fd >= 0 || g_trial_confirming || g_updates_on) return;
    g_first_check = CHECK_PENDING;
    g_updates_on = 1;
    g_thread_new("update", updater, xstrdup(custom ? url : UPDATE_BASE_URL));
}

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

static int newest_launcher(int *candidate, struct stat *st_out) {
    static LauncherProbe installed_probe, candidate_probe;
    struct stat ist, cst;
    char *installed, *slot;
    int at_installed, at_candidate = -1, refused, trusted;
    if (candidate) *candidate = 0;
    if (LAUNCHER_VERSION <= 0 || O.self_test) return 0;
    installed = installed_launcher();
    slot = candidate_launcher();
    refused = trial_refused_version();
    g_mutex_lock(&g_stage_lock);
    /* A candidate that fails the provenance check is neither probed nor offered, whether or not removing it
     * worked; one claimed for a trial isn't offered (or cleaned up) again until the trial lets it go. */
    trusted = !g_atomic_int_get(&g_trial_running) && candidate_trusted(slot);
    at_installed = probe_launcher_at(installed, &installed_probe, &ist);
    if (trusted) at_candidate = probe_launcher_at(slot, &candidate_probe, &cst);
    if (trusted && at_candidate > 0 && (at_candidate == refused || at_candidate <= LAUNCHER_VERSION)) {
        if (at_candidate == refused) LOG("update: %d failed its trial here; removing it", at_candidate);
        else LOG("update: removing candidate %d, no newer than this launcher", at_candidate);
        unlink(slot);
        at_candidate = -1;
    } else if (trusted && at_candidate < 0 && file_exists(slot) && stat(slot, &cst) == 0 &&
               !(g_own_exe_known && cst.st_dev == g_own_exe.st_dev && cst.st_ino == g_own_exe.st_ino)) {
        LOG("update: removing %s, which doesn't start", slot);
        unlink(slot);
    }
    g_mutex_unlock(&g_stage_lock);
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
    struct stat now;
    if (g_lock_fd < 0) return 0;
    /* Claim the staged launcher under the lock update_check stages with, and check it again: from here until
     * the trial ends (or doesn't start) no update replaces it, so what runs is the file that passed the
     * provenance check and answered --version for newest_launcher. */
    g_mutex_lock(&g_stage_lock);
    if (g_atomic_int_get(&g_trial_running)) {
        g_mutex_unlock(&g_stage_lock);
        LOG("update: a launcher is already on trial");
        return 0;
    }
    if (!candidate_trusted(slot) || stat(slot, &now) != 0 || now.st_dev != slot_st->st_dev ||
        now.st_ino != slot_st->st_ino || now.st_size != slot_st->st_size ||
        now.st_mtim.tv_sec != slot_st->st_mtim.tv_sec || now.st_mtim.tv_nsec != slot_st->st_mtim.tv_nsec) {
        g_mutex_unlock(&g_stage_lock);
        LOG("update: %s changed since %d was checked; not trying it this time", slot, version);
        return 0;
    }
    g_atomic_int_set(&g_trial_running, 1);
    g_mutex_unlock(&g_stage_lock);
    g_mutex_lock(&g_trial_lock);
    t = trial_read();
    t.attempts = t.candidate == version ? t.attempts + 1 : 1;
    t.candidate = version;
    if (t.attempts > 2) {
        LOG("update: %d was tried twice without an answer; refusing it", version);
        t.candidate = t.attempts = 0;
        t.refused = version;
        trial_write(t);
        g_mutex_unlock(&g_trial_lock);
        unlink(slot);
        g_atomic_int_set(&g_trial_running, 0);
        return 0;
    }
    trial_write(t);
    g_mutex_unlock(&g_trial_lock);

    if (pipe2(pipefd, O_CLOEXEC) != 0) {
        g_atomic_int_set(&g_trial_running, 0);
        return 0;
    }
    /* Above 10 so dup2 onto 3 and 4 is never a no-op that leaves FD_CLOEXEC set. */
    lock_dup = fcntl(g_lock_fd, F_DUPFD_CLOEXEC, 10);
    pipe_dup = fcntl(pipefd[1], F_DUPFD_CLOEXEC, 10);
    close(pipefd[1]);
    if (lock_dup < 0 || pipe_dup < 0) {
        if (lock_dup >= 0) close(lock_dup);
        if (pipe_dup >= 0) close(pipe_dup);
        close(pipefd[0]);
        g_atomic_int_set(&g_trial_running, 0);
        return 0;
    }
    for (e = environ; *e; e++)
        if (strncmp(*e, "STELLA_LAUNCHER_LOCK_FD=", 24) && strncmp(*e, "STELLA_LAUNCHER_TRIAL_FD=", 25) &&
            strncmp(*e, QUIET_ENV "=", sizeof(QUIET_ENV)))
            sl_push(&env, *e);
    sl_push(&env, "STELLA_LAUNCHER_LOCK_FD=3");
    sl_push(&env, "STELLA_LAUNCHER_TRIAL_FD=4");
    if (quiet_now()) {
        char *quiet = xasprintf(QUIET_ENV "=%s", quiet_now());
        sl_push(&env, quiet);
        free(quiet);
    }
    if (g_session_count) {
        char *sessions = sessions_env();
        sl_push(&env, sessions);
        free(sessions);
    }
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
        prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0);
        /* The release policy as it stands when the candidate starts: a ratchet that took effect after the
         * claim applies here (its cleanup waits until the trial lets the slot go). */
        g_mutex_lock(&g_stage_lock);
        if (!candidate_vouched(slot) || stat(slot, &now) != 0 || now.st_dev != slot_st->st_dev ||
            now.st_ino != slot_st->st_ino) {
            LOG("update: %d no longer passes the release checks here; not trying it", version);
            rc = EPERM;
        } else {
            rc = posix_spawn(&pid, slot, &fa, &attr, args.items, env.items);
        }
        g_mutex_unlock(&g_stage_lock);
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
        g_atomic_int_set(&g_trial_running, 0);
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
            break;
        }
        if (now_seconds() >= deadline) {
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
            LOG("update: %d stopped (status %d) after it became the installed launcher", version, status);
        } else {
            struct stat now_st;
            if (stat(slot, &now_st) == 0 && now_st.st_dev == slot_st->st_dev && now_st.st_ino == slot_st->st_ino)
                unlink(slot);
            LOG("update: %d stopped before Stella was ready (%s %d); refused, staying on %d", version,
                WIFSIGNALED(status) ? "signal" : "exit", WIFSIGNALED(status) ? WTERMSIG(status) : WEXITSTATUS(status),
                LAUNCHER_VERSION);
        }
        g_atomic_int_set(&g_trial_running, 0);
        if (g_ui) ui_listen();
    }
    return 0;
}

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

static void trial_give_up(const char *why) {
    if (g_trial_fd < 0) return;
    LOG("update: on trial, Stella didn't get ready (%s); leaving it to the installed launcher", why ? why : "?");
    setup_counts_flush();
    exit(3);
}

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
        if (quiet_now()) setenv(QUIET_ENV, quiet_now(), 1);
        LOG("update: handing over to %d", version);
        execv(installed, args.items);
        LOG("update: could not start %s: %s", installed, strerror(errno));
        unsetenv(QUIET_ENV);
        for (k = 0; k < links.count; k++) unsetenv(links.items[k]);
        sl_free(&links);
        sl_free(&args);
        free(installed);
    }
}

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

static const char *const kSetupStageNames[SETUP_STAGES] = {"install", "hydrate", "start"};
static pthread_mutex_t setup_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t setup_send_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t setup_queue_mutex = PTHREAD_MUTEX_INITIALIZER;
static struct {
    int active;
    const char *step;
    long long started_ms;
    char event_id[37];
    char gen[SETUP_GEN_MAX + 1];
} g_setup[SETUP_STAGES];

static long long wall_ms(void) {
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return (long long)tv.tv_sec * 1000 + tv.tv_usec / 1000;
}

static char *setup_stage_file(int stage) { return xasprintf("%s/setup-%s.json", P.root, kSetupStageNames[stage]); }

static char *setup_queue_file(void) { return xasprintf("%s/setup-counts.jsonl", P.root); }

static char *setup_data_dir(void) {
    const char *dd = getenv("STELLA_DATA_DIR"), *home = getenv("HOME");
    if (P.isolated) return xstrdup(P.isolated_home);
    return dd && *dd ? xstrdup(dd) : xasprintf("%s/.stella", home ? home : "");
}

static char *setup_read_small(const char *path, size_t *len, int *missing);

enum { SETUP_COUNTS_OFF = 0, SETUP_COUNTS_ON = 1, SETUP_COUNTS_UNSURE = -1, SETUP_COUNTS_HOLD = 2 };

static const char *const kOptInCountries[] = {
    "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LU", "MT",
    "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE", "IS", "LI", "NO", "GB", "GG", "JE", "IM", "GI", "KR", "CN", NULL};
static const char *const kOptInTimeZones[] = {
    "Europe/Amsterdam", "Europe/Athens", "Europe/Berlin", "Europe/Bratislava", "Europe/Brussels", "Europe/Bucharest",
    "Europe/Budapest", "Europe/Busingen", "Europe/Copenhagen", "Europe/Dublin", "Europe/Helsinki", "Europe/Lisbon",
    "Europe/Ljubljana", "Europe/Luxembourg", "Europe/Madrid", "Europe/Malta", "Europe/Mariehamn", "Europe/Nicosia",
    "Europe/Oslo", "Europe/Paris", "Europe/Prague", "Europe/Riga", "Europe/Rome", "Europe/Sofia", "Europe/Stockholm",
    "Europe/Tallinn", "Europe/Vaduz", "Europe/Vienna", "Europe/Vilnius", "Europe/Warsaw", "Europe/Zagreb",
    "Europe/London", "Europe/Belfast", "Europe/Guernsey", "Europe/Isle_of_Man", "Europe/Jersey", "Europe/Gibraltar",
    "Asia/Nicosia", "Asia/Famagusta", "Atlantic/Azores", "Atlantic/Canary", "Atlantic/Madeira", "Atlantic/Reykjavik",
    "Africa/Ceuta", "Arctic/Longyearbyen", "America/Cayenne", "America/Guadeloupe", "America/Martinique",
    "America/Marigot", "Indian/Reunion", "Indian/Mayotte",
    "Eire", "GB", "GB-Eire", "Iceland", "Poland", "Portugal", "CET", "EET", "MET", "WET",
    "Asia/Seoul", "ROK",
    "Asia/Shanghai", "Asia/Chongqing", "Asia/Chungking", "Asia/Harbin", "Asia/Urumqi", "Asia/Kashgar", "PRC",
    "America/Montreal", "America/Toronto", "America/Blanc-Sablon", "America/Nipigon", "America/Thunder_Bay",
    /* Old names of the same zones (the app reads them resolved). */
    "Canada/Eastern", "Atlantic/Jan_Mayen", NULL};

static int setup_in_list(const char *const *list, const char *value) {
    for (; *list; list++) if (!strcmp(*list, value)) return 1;
    return 0;
}

static int setup_opt_in_region(void) {
    char zone[256] = "", link[512], lang[3] = "", region[3] = "";
    const char *tz = getenv("TZ"), *loc = NULL, *names[] = {"LC_ALL", "LC_MESSAGES", "LANG"};
    size_t i;
    if (tz && *tz == ':') tz++;
    if (tz && *tz) {
        const char *at = strstr(tz, "zoneinfo/");
        snprintf(zone, sizeof zone, "%s", at ? at + 9 : tz);
    } else {
        ssize_t n = readlink("/etc/localtime", link, sizeof link - 1);
        if (n > 0) {
            const char *at;
            link[n] = 0;
            at = strstr(link, "zoneinfo/");
            if (at) snprintf(zone, sizeof zone, "%s", at + 9);
        }
        if (!*zone) {
            char *text = read_file("/etc/timezone", NULL);
            if (text) { snprintf(zone, sizeof zone, "%s", g_strstrip(text)); free(text); }
        }
    }
    if (strstr(zone, "posix/") == zone) memmove(zone, zone + 6, strlen(zone + 6) + 1);
    if (*zone && setup_in_list(kOptInTimeZones, zone)) return 1;
    for (i = 0; i < sizeof names / sizeof *names; i++) {
        const char *v = getenv(names[i]);
        if (v && *v && strcmp(v, "C") && strcmp(v, "POSIX") && strncmp(v, "C.", 2)) { loc = v; break; }
    }
    if (!loc) return 0;
    /* ll_RR[.codeset][@modifier] or ll-RR */
    if (isalpha((unsigned char)loc[0]) && isalpha((unsigned char)loc[1])) {
        lang[0] = (char)tolower((unsigned char)loc[0]); lang[1] = (char)tolower((unsigned char)loc[1]);
        if ((loc[2] == '_' || loc[2] == '-') && isalpha((unsigned char)loc[3]) && isalpha((unsigned char)loc[4])) {
            region[0] = (char)toupper((unsigned char)loc[3]); region[1] = (char)toupper((unsigned char)loc[4]);
        }
    }
    if (*region && setup_in_list(kOptInCountries, region)) return 1;
    return !strcmp(lang, "fr") && !strcmp(region, "CA");
}

static int setup_counts_noted(int state) { return state == SETUP_COUNTS_ON || state == SETUP_COUNTS_HOLD; }

static int setup_counts_state(void) {
    char *dir, *path, *text;
    size_t len = 0;
    int missing = 0, state = SETUP_COUNTS_ON, granted = 0;
    struct stat marker;
    if (g_server && !O.backend) return SETUP_COUNTS_OFF;
    dir = setup_data_dir();
    path = xasprintf("%s/telemetry/counts-off", dir);
    if (stat(path, &marker) == 0) {
        free(path); free(dir);
        return SETUP_COUNTS_OFF;
    }
    if (errno != ENOENT && errno != ENOTDIR) {
        free(path); free(dir);
        return SETUP_COUNTS_UNSURE;
    }
    free(path);
    path = xasprintf("%s/telemetry/counts-allowed", dir);
    if (stat(path, &marker) != 0) {
        if (errno != ENOENT && errno != ENOTDIR) {
            free(path); free(dir);
            return SETUP_COUNTS_UNSURE;
        }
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
            v = mj_get(prefs, "telemetryOptIn");
            if (v && v->type == MJ_STRING && strcmp(v->string, "granted")) state = SETUP_COUNTS_OFF;
            granted = v && v->type == MJ_STRING && !strcmp(v->string, "granted");
        }
        mj_free(prefs);
    }
    free(text); free(path); free(dir);
    return state == SETUP_COUNTS_ON && !granted && setup_opt_in_region() ? SETUP_COUNTS_HOLD : state;
}

enum { SETUP_ID_FOUND = 1, SETUP_ID_MISSING = 0, SETUP_ID_UNKNOWN = -1, SETUP_ID_DAMAGED = -2 };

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

static int setup_counts_gen(char *out) {
    char *dir = setup_data_dir(), *path = xasprintf("%s/telemetry/anonymous-counts-consent", dir), *text;
    size_t len = 0;
    int missing = 0, known;
    text = setup_read_small(path, &len, &missing);
    if (!text) {
        out[0] = 0;
        known = missing && errno == ENOENT;
    } else {
        known = setup_gen_parse(text, len, out);
    }
    free(text); free(path); free(dir);
    return known;
}

static void setup_stage_gen(char *out) {
    int tries;
    if (!setup_counts_noted(setup_counts_state())) {
        snprintf(out, SETUP_GEN_MAX + 1, "%s", SETUP_GEN_UNKNOWN);
        return;
    }
    for (tries = 0; tries < 4; tries++) {
        if (setup_counts_gen(out)) return;
        usleep(50000);
    }
    snprintf(out, SETUP_GEN_MAX + 1, "%s", SETUP_GEN_UNKNOWN);
}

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
    if (from_legacy == SETUP_ID_UNKNOWN) goto done;
    if (found == SETUP_ID_DAMAGED) {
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
        out = xstrdup(id);
    }
done:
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

static SetupQueueSender g_setup_sender;
static pthread_mutex_t setup_sender_mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t setup_sender_cond = PTHREAD_COND_INITIALIZER;
static int setup_sender_running, setup_sender_kicked;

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

static long long setup_counts_round(void) {
    SetupQueueSender *s = &g_setup_sender;
    SetupQueueBatch b;
    char removed_ids[SETUP_QUEUE_MAX_EVENTS][37];
    char *queue, *text, *kept, *id = NULL, *payload = NULL, *answer = NULL, *endpoint = NULL;
    const char *env_endpoint = getenv("STELLA_ANONYMOUS_COUNTS_ENDPOINT");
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
        if (text) {
            setup_write_durable(queue, "", 0600);
            LOG("counts: anonymous counts are off; removed the waiting setup events");
        }
        free(text);
        setup_queue_unlock(fd);
        next = -1;
        goto out;
    }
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
        if (*text && state == SETUP_COUNTS_HOLD && known)
            LOG("counts: held until the user's yes is on record (this place asks first); setup events wait");
        else if (*text) LOG("counts: can't read whether anonymous counts are on%s; setup events wait",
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

static void setup_counts_flush(void) {
    int rounds;
    for (rounds = 0; rounds < 8 && setup_counts_round() == 0; rounds++) {}
}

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

static char *setup_count_line(const char *event_id, const char *stage, const char *outcome, const char *step,
                              const char *cause, long long ms, const SetupStartup *startup, int attempt) {
    char *line, *fields = NULL, numbered[32] = "", wire[32] = "";
    long long seconds = ms < 0 ? 0 : (ms + 500) / 1000;
    if (seconds > 7 * 24 * 3600) seconds = 7 * 24 * 3600;
    if (step && !strcmp(stage, kSetupStageNames[SETUP_START]) && !strcmp(step, "other")) step = NULL;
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
            int state = setup_counts_state(), attempt = 0, fd;
            char *line = NULL;
            if (setup_counts_noted(state)) {
                char *id = setup_install_id();
                attempt = setup_claim_attempt(id);
                free(id);
            }
            if (setup_counts_noted(state)) {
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

static void setup_end(int stage, const char *outcome, const char *failure) {
    char *file, *line = NULL;
    int fd, failed = outcome && !strcmp(outcome, "failed");
    pthread_mutex_lock(&setup_lock);
    if (!g_setup[stage].active) {
        pthread_mutex_unlock(&setup_lock);
        return;
    }
    g_setup[stage].active = 0;
    if (stage == SETUP_INSTALL && failed) g_install_failed = 1;
    if (outcome && setup_counts_noted(setup_counts_state()))
        line = setup_count_line(g_setup[stage].event_id, kSetupStageNames[stage], outcome,
                                strcmp(outcome, "done") || stage == SETUP_START ? g_setup[stage].step : NULL,
                                failure ? setup_failure_cause(failure) : NULL, wall_ms() - g_setup[stage].started_ms,
                                (stage == SETUP_INSTALL && failed) || (stage == SETUP_START && strcmp(outcome, "done"))
                                    ? &g_setup_startup : NULL, 0);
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

static void setup_stage_touch(int stage) {
    pthread_mutex_lock(&setup_lock);
    if (g_setup[stage].active) setup_stage_save(stage);
    pthread_mutex_unlock(&setup_lock);
}

static char *setup_start_ready_file(void) { return xasprintf("%s/" SETUP_START_READY_FILE, P.install_root); }

static void setup_start_begin(const char *version) {
    char *file, *ready;
    if (!setup_counts_noted(setup_counts_state())) return;
    file = setup_start_ready_file();
    ready = read_file(file, NULL);
    setup_begin(SETUP_START, setup_start_kind(ready, version));
    free(ready);
    free(file);
}

static void setup_start_ready(const char *version) {
    char *file = setup_start_ready_file(), *ready = read_file(file, NULL), *line;
    int after_update;
    pthread_mutex_lock(&setup_lock);
    after_update = g_setup[SETUP_START].active && !strcmp(g_setup[SETUP_START].step, "after_update");
    pthread_mutex_unlock(&setup_lock);
    const char *kind = setup_start_kind(ready, version);
    if (!kind || strcmp(kind, "ordinary")) {
        line = xasprintf("%s\n", version);
        if (write_file_atomic(file, line, strlen(line), 0644) != 0) LOG("counts: could not save which version reached ready");
        free(line);
    }
    setup_end(SETUP_START, after_update ? "done" : NULL, NULL);
    free(ready);
    free(file);
}

static void setup_start_unready(const Outcome *result, int shutdown_requested) {
    if (result->kind == OUT_RELAUNCH || (result->kind == OUT_QUIT && !shutdown_requested && !result->reason))
        setup_end(SETUP_START, NULL, NULL);
    else if (shutdown_requested)
        setup_end(SETUP_START, "abandoned", NULL);
    else
        setup_end(SETUP_START, "failed", result->reason ? result->reason : "other");
}

static int quit_during_setup_test(void) {
    const char *v = getenv("STELLA_LAUNCHER_TEST_QUIT_DURING_SETUP");
    return O.self_test && v && !strcmp(v, "1");
}

static int finish_setup_before_exit(void) {
    int reopened = 0;
    if (!hydration_running()) return 0;
    LOG("launcher: Stella quit during its first-install setup; finishing that before exiting");
    g_reopened = 0;
    g_finishing_setup = 1;
    while (hydration_running() && !g_reopened && !g_shutdown && !g_hydrate_waiting) usleep(200000);
    g_finishing_setup = 0;
    if (g_hydrate_waiting && !g_reopened) {
        int i;
        LOG("launcher: first-install setup is waiting for the connection; the next start finishes it");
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

static void setup_note_abandoned(void) {
    int stage, fd, state = setup_counts_state();
    char *queue = setup_queue_file(), now_gen[SETUP_GEN_MAX + 1];
    fd = setup_queue_lock();
    for (stage = 0; stage < SETUP_STAGES; stage++) {
        char *file = setup_stage_file(stage), *text = read_file(file, NULL);
        mj_value *json = text ? mj_parse(text, strlen(text)) : NULL;
        if (json && setup_counts_noted(state)) {
            const char *pending = mj_get_string(json, "pending"), *ended = mj_get_string(json, "eventId");
            const mj_value *named = mj_get(json, "gen");
            char event_id[37], *queued, gen[SETUP_GEN_MAX + 1];
            double started = 0, at = 0;
            mj_get_number(json, "startedAtMs", &started);
            mj_get_number(json, "atMs", &at);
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

static int is_url(const char *s) { return !strncmp(s, "https://", 8) || !strncmp(s, "http://", 7); }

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

typedef struct { char *version, *url, *sha, *member; } EngineAsset;

static void *bundle_engine_main(void *arg) {
    EngineAsset *a = arg;
    if (install_engine_asset(a->version, a->url, a->sha, a->member, 0) != 0)
        LOG("install: early stella-engine download failed (%s); trying again", last_error());
    free(a->version); free(a->url); free(a->sha); free(a->member); free(a);
    return NULL;
}

static void start_bundle_engine_prefetch(const mj_value *engine, const SarStatement *release) {
    const char *version = mj_get_string(engine, "version"), *url = mj_get_string(engine, "url");
    const char *sha = mj_get_string(engine, "sha256"), *member = mj_get_string(engine, "member");
    EngineAsset *a;
    if (release) {
        if (!release->engine) return;
        version = release->engine_version;
        sha = release->engine_sha256;
        member = *release->engine_member ? release->engine_member : NULL;
    } else if (app_release_on()) {
        return;
    }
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

static int bundle_install(const char *manifest, const char *expected_branch) {
    char *text = is_url(manifest) ? fetch(manifest, 0) : read_file(manifest, NULL);
    mj_value *json = text ? mj_parse(text, strlen(text)) : NULL;
    const mj_value *platform = mj_get(mj_get(json, "platforms"), platform_key());
    const mj_value *history = mj_get(json, "history");
    const char *commit = mj_get_string(json, "commit"), *file, *sha;
    const char *history_file = mj_get_string(history, "url"), *history_sha = mj_get_string(history, "sha256");
    char *url = NULL, *archive = xasprintf("%s/app-bundle.tar.gz", P.runtimes);
    double started = now_seconds();
    SarStatement release;
    int rc = -1, signed_release = 0, verdict;
    file = mj_get_string(platform, "url");
    if (!file) file = mj_get_string(platform, "file");
    sha = mj_get_string(platform, "sha256");
    if (!text) {
        if (!is_url(manifest)) set_error("could not read the app bundle manifest %s", manifest);
        goto out;
    }
    if (!json || !commit || !mj_get(json, "platforms")) {
        set_error("the app bundle manifest %s is not a readable manifest", manifest);
        if (is_url(manifest)) mark_error_bad_content(manifest);
        goto out;
    }
    {
        char why[512] = "", *ns = app_release_namespace();
        verdict = sar_check_manifest(text, strlen(text), app_release_pins(), platform_key(), ns, expected_branch, &release,
                                     why, sizeof why);
        free(ns);
        if (verdict == SAR_INVALID) {
            set_error("the app bundle manifest's release signature is refused: %s", why);
            goto out;
        }
        if (app_release_admit(commit, expected_branch, verdict, &release, 0, SAR_BUNDLE_KIND) != 0) goto out;
        if (verdict == SAR_VALID) {
            LOG("release: the app bundle manifest for %.12s verifies (key %s, generation %lld)", release.commit,
                release.key_id, release.generation);
            commit = release.commit;
            signed_release = 1;
            if (platform) {
                sha = release.archive_sha256;
                history_sha = *release.history_sha256 ? release.history_sha256 : NULL;
            }
        }
    }
    if (!platform) {
        if (signed_release) {
            free(g_clone_requires);
            g_clone_requires = xstrdup(release.commit);
            LOG("install: the verified app bundle manifest has no %s bundle; cloning the app source, which must be signed "
                "and contain %.12s",
                platform_key(), release.commit);
        } else {
            LOG("install: the app bundle manifest has no %s bundle; cloning instead", platform_key());
        }
        rc = 1;
        goto out;
    }
    if (!file || !sha) {
        set_error("the app bundle manifest's %s bundle has no file or checksum", platform_key());
        if (is_url(manifest)) mark_error_bad_content(manifest);
        goto out;
    }
    url = bundle_resolve(manifest, file);
    start_bundle_engine_prefetch(mj_get(platform, "engine"), signed_release ? &release : NULL);
    progress_show("Downloading Stella…", 0.05, 0.60);
    LOG("install: app bundle %.12s from %s", commit, url);
    if (download(url, archive, sha) != 0) goto out;
    remove_tree(P.app_staging);
    if (extract_tar_gz(archive, P.app_staging) != 0) goto out;
    if (app_release_admit(commit, expected_branch, verdict, &release, 1, SAR_BUNDLE_KIND) != 0) goto out;
    if (rename(P.app_staging, P.app) != 0) { set_error("could not move the app into place: %s", strerror(errno)); goto out; }
    state_reset_install();
    if (!history_file) history_file = mj_get_string(history, "file");
    pthread_mutex_lock(&state_lock);
    S.bundle_commit = xstrdup(commit);
    S.bundle_branch = xstrdup(signed_release ? release.branch : expected_branch);
    if (signed_release) S.bundle_tree = xstrdup(release.tree);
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
static int g_hydrate_signed;
static volatile int g_hydrate_finished;
static const char *g_hydrate_step = "pending";

static void hydration_write(const char *status, const char *error) {
    char *q_status = mj_quote(status), *q_step = mj_quote(g_hydrate_step), *q_error = mj_quote(error ? error : "");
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
    char *commit, *remote = NULL, *token = NULL, *out = NULL, *head = NULL, *signed_tree = NULL, *bundle_branch = NULL;
    const char *branch = O.source_ref ? O.source_ref : upstream_branch();
    StrList auth = {0};
    PackagesBeside packages = {rune, 0, 0};
    int rc = -1, placed = 0, have_commit = 0;
    pthread_mutex_lock(&state_lock);
    commit = S.bundle_commit ? xstrdup(S.bundle_commit) : NULL;
    signed_tree = S.bundle_tree ? xstrdup(S.bundle_tree) : NULL;
    bundle_branch = S.bundle_branch ? xstrdup(S.bundle_branch) : NULL;
    pthread_mutex_unlock(&state_lock);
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
        if (!have_commit && last_error_transient() == NET_RETRY_NETWORK) goto out;
    }
    if (have_commit) {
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
    if (!(out = HGIT("reset", "-q"))) goto out;
    free(out);
    if (!(out = HGIT("status", "--porcelain=v1", "--untracked-files=no"))) goto out;
    if (*out) {
        set_error("the app bundle differs from %.12s: %.300s", commit, out);
        goto out;
    }
    free(out);
    out = NULL;
    if (signed_tree) {
        char *spec = xasprintf("%s^{tree}", commit);
        out = HGIT("rev-parse", "--verify", spec);
        free(spec);
        if (!out) goto out;
        if (strcmp(out, signed_tree) != 0) {
            set_error("the app bundle's %.12s has the tree %.12s, not the signed %.12s", commit, out, signed_tree);
            goto out;
        }
        free(out);
        out = NULL;
    }
    app_release_note_remote(remote);
    if (app_release_on() &&
        fetch_release_notes(git_dir, UPSTREAM_REMOTE_NAME, remote, auth.items ? (const char *const *)auth.items : NULL) != 0) {
        if (!signed_tree) goto out;
        LOG("hydrate: could not fetch the release notes (%s); the signed manifest covers %.12s", last_error(), commit);
        clear_error_transient();
    }
    if (app_source_release_allowed(git_dir, commit, bundle_branch ? bundle_branch : branch, signed_tree != NULL, 1) != 0)
        goto out;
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
    pthread_mutex_lock(&state_lock);
    free(S.bundle_commit);
    free(S.bundle_history_url);
    free(S.bundle_history_sha256);
    free(S.bundle_ready_at);
    free(S.bundle_tree);
    free(S.bundle_branch);
    S.bundle_commit = S.bundle_history_url = S.bundle_history_sha256 = S.bundle_ready_at = S.bundle_tree =
        S.bundle_branch = NULL;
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
        if (!last_error_transient()) remove_tree(git_dir);
        if (placed) remove_tree(final_dir);
    }
    sl_free(&auth);
    free(out); free(head); free(remote); free(token); free(commit); free(git_dir); free(final_dir);
    free(signed_tree); free(bundle_branch);
    return rc;
}

static pthread_mutex_t g_known_good_owed_lock = PTHREAD_MUTEX_INITIALIZER;
static char *g_known_good_owed;

static void mark_known_good(const char *commit) {
    char *git_dir = xasprintf("%s/.git", P.app);
    if (!file_exists(git_dir)) {
        LOG("supervisor: %.12s ran stable, but its checkout isn't there; not marking it known-good", commit);
    } else {
        char *out = GIT("update-ref", KNOWN_GOOD_REF, commit);
        if (out) LOG("supervisor: %ds stable; %s = %.12s (the app bundle's)", (int)O.stable_seconds, KNOWN_GOOD_REF, commit);
        else LOG("supervisor: could not mark known-good: %s", last_error());
        free(out);
    }
    free(git_dir);
}

static void mark_bundle_known_good(const char *commit) {
    pthread_mutex_lock(&g_known_good_owed_lock);
    if (hydration_running()) {
        free(g_known_good_owed);
        g_known_good_owed = xstrdup(commit);
        LOG("supervisor: %ds stable on the app bundle %.12s; marking it known-good once setup finishes", (int)O.stable_seconds, commit);
    } else {
        mark_known_good(commit);
    }
    pthread_mutex_unlock(&g_known_good_owed_lock);
}

static void *hydrate_main(void *arg) {
    double started = now_seconds();
    (void)arg;
    setpriority(PRIO_PROCESS, (id_t)syscall(SYS_gettid), 10);
    NetWait wait = {0};
    int rc;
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
    pthread_mutex_lock(&g_known_good_owed_lock);
    if (g_known_good_owed) mark_known_good(g_known_good_owed);
    free(g_known_good_owed);
    g_known_good_owed = NULL;
    g_hydrate_finished = 1;
    pthread_mutex_unlock(&g_known_good_owed_lock);
    return NULL;
}

static int hydration_running(void) { return g_hydrating && !g_hydrate_finished; }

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
    if (hydration_running()) {
        LOG("launcher: first-install setup is still running; waiting for it before starting Stella");
        progress_show("Finishing setup…", 0.40, 0.90);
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
    if (S.bundle_commit && !g_hydrating && file_exists(git_dir) && file_exists(P.app)) {
        LOG("hydrate: an earlier hydration stopped before signing its checkout; hydrating again");
        remove_tree(git_dir);
    }
    {
        int bundle_before_ready;
        pthread_mutex_lock(&state_lock);
        bundle_before_ready = S.bundle_commit && !S.bundle_ready_at;
        pthread_mutex_unlock(&state_lock);
        if (!file_exists(git_dir) && (!file_exists(P.app) || g_install_failed || bundle_before_ready))
            setup_begin(SETUP_INSTALL, "bootstrap");
    }
    if (!file_exists(git_dir) && !file_exists(P.app) && !electron_forced()) {
        const char *manifest = getenv("STELLA_LAUNCHER_BUNDLE_MANIFEST");
        int published_manifest = !(manifest && *manifest) && !O.source && !O.backend && !g_server;
        const char *offer_branch = upstream_branch();
        if (!(manifest && *manifest) && !O.source) {
            char *remote = NULL, *token = NULL;
            int reached;
            setup_step("bootstrap");
            reached = bootstrap_access(&remote, &token) == 0;
            if (reached) {
                manifest = g_bundle_manifest;
                offer_branch = g_bundle_branch;
            }
            else LOG("install: bootstrap failed (%s)", last_error());
            free(remote);
            free(token);
            if (!reached && last_error_transient()) { free(git_dir); return NULL; }
        }
        if (manifest && *manifest) setup_step("bundle");
        g_setup_published_bundle = 0;
        if (manifest && *manifest) {
            int bundled = bundle_install(manifest, offer_branch);
            if (bundled == 0) {
                g_setup_published_bundle = published_manifest;
            } else if (bundled < 0) {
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
        if (g_outside.paths.count)
            LOG("verify: %zu file(s) changed outside Stella since the last signed version (HEAD %.12s, tree %.12s)",
                g_outside.paths.count, g_outside.head, g_outside.tree);
        else
            LOG("verify: HEAD %.12s (tree %.12s) has no signature this install accepts", g_outside.head, g_outside.tree);
        set_error("Some of Stella's files were changed outside Stella.");
        return NULL;
    }
    LOG("verify: HEAD signed and clean");
    if (g_trial_fd < 0 && !sk_tree_ratchet(host())) LOG("signing: classical notes still count here");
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

static int known_good_starts_offline(void) {
    char *known, *head, *version = NULL;
    int ok = 0;
    if (!g_git || !has_known_good()) return 0;
    known = GIT("rev-parse", KNOWN_GOOD_REF "^{tree}");
    head = GIT("rev-parse", "HEAD^{tree}");
    if (known && head && strcmp(known, head) != 0 && (version = sk_pinned_engine(host(), KNOWN_GOOD_REF))) {
        char *bin = xasprintf("%s/stella-engine-%s/stella-engine", P.runtimes, version);
        ok = is_executable(bin);
        free(bin);
    }
    free(known);
    free(head);
    free(version);
    return ok;
}

static void take_published_engine_version(void) {
    char *git_dir;
    int has_git;
    if (!g_git || !g_signer || O.engine || O.engine_bin) return;
    git_dir = xasprintf("%s/.git", P.app);
    has_git = file_exists(git_dir);
    free(git_dir);
    if (has_git) sk_take_published_engine_version(host());
}

static int recover_start_failure(const char *ran_engine) {
    char *git_dir;
    int has_git;
    if (!g_git) return 0;
    git_dir = xasprintf("%s/.git", P.app);
    has_git = file_exists(git_dir);
    free(git_dir);
    return has_git && sk_recover_start_failure(host(), ran_engine);
}

static int launcher_run(void) {
    SkEarlyCrashes crashes = {0};
    int restarted_after_timeout = 0;
    char *ran_engine = NULL;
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
            quiet_end("a choice in the window");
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
            if (g_setup_startup.ready) restarted_after_timeout = 0;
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
                if (outcome.quiet) quiet_set(outcome.quiet, "Stella restarts by itself");
                else quiet_end("Stella restarts as asked");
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
                if (!restarted_after_timeout && g_setup_startup.termination &&
                    !strcmp(g_setup_startup.termination, "timeout")) {
                    LOG("launcher: %s Starting the same version once more before going back", outcome.reason);
                    restarted_after_timeout = 1;
                    free(outcome.reason);
                    sl_free(&outcome.output);
                    free(outcome.detail);
                    command = CMD_START;
                    continue;
                }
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
            g_net_failure = known_good_starts_offline() ? 2 : 1;
            if (g_net_failure == 2) LOG("recovery: the last working version is all here; offering Undo beside Try again");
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

static int trial_adopt(void) {
    const char *lock_env = getenv("STELLA_LAUNCHER_LOCK_FD"), *trial_env = getenv("STELLA_LAUNCHER_TRIAL_FD");
    int lock_fd = lock_env && *lock_env ? atoi(lock_env) : -1, trial_fd = trial_env && *trial_env ? atoi(trial_env) : -1;
    struct stat held, file;
    unsetenv("STELLA_LAUNCHER_LOCK_FD");
    unsetenv("STELLA_LAUNCHER_TRIAL_FD");
    sessions_adopt();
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
    if (O.source) app_release_note_remote(O.source);
    if (links) LOG("launcher: opened with %d stella:// link%s", links, links == 1 ? "" : "s");
    {
        /* A launcher handing over in a quiet restart's chain (a trial, a newer launcher). */
        const char *quiet = getenv(QUIET_ENV);
        if (quiet && *quiet) quiet_set(quiet_kind(quiet), "handed a restart Stella asked to keep in the background");
        unsetenv(QUIET_ENV);
    }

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
