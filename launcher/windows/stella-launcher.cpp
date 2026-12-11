#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <cctype>
#include <bcrypt.h>
#include <commctrl.h>
#include <dwmapi.h>
#include <objbase.h>
#include <sddl.h>
#include <tlhelp32.h>
#include <shellapi.h>
#include <shlobj.h>
#include <shlwapi.h>
#include <shobjidl.h>
#include <propkey.h>
#include <propsys.h>
#include <wincrypt.h>
#include <winhttp.h>
#include <wintrust.h>
#include <softpub.h>

#include <d2d1.h>
#include <dwrite_3.h>
#include <wincodec.h>
#include <windowsx.h>

#include "../common/launcher_ui.h"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdarg>
#include <cstdint>
#include <cstdio>
#include <cwctype>
#include <deque>
#include <functional>
#include <map>
#include <exception>
#include <set>
#include <memory>
#include <future>
#include <mutex>
#include <sstream>
#include <new>
#include <string>
#include <thread>
#include <vector>

#include "../common/mini_json.h"
#include "../common/setup_report.h"
#include "../common/setup_queue.h"
#include "../common/source_keeper.h"
#include "../common/pq/stella_pq.h"
#include "../common/app_release.h"

#ifndef STELLA_LAUNCHER_VERSION
#define STELLA_LAUNCHER_VERSION 0
#endif
#ifndef STELLA_LAUNCHER_PUBLISHED_BUILD
#define STELLA_LAUNCHER_PUBLISHED_BUILD 0
#endif

#ifndef PF_AVX2_INSTRUCTIONS_AVAILABLE
#define PF_AVX2_INSTRUCTIONS_AVAILABLE 40
#endif

using std::string;
using std::vector;
using std::wstring;

static const char *kBunVersion = "1.4.6";
#ifndef STELLA_DEFAULT_BACKEND_URL
#define STELLA_DEFAULT_BACKEND_URL "https://stella-v2-cloud-builder-prod.fromyou.workers.dev"
#endif
#ifndef STELLA_RELEASES_URL
#define STELLA_RELEASES_URL "https://dl.stella.sh"
#endif
#ifndef STELLA_UPDATE_SIGNER
#define STELLA_UPDATE_SIGNER "FromYou, LLC"
#endif
#define STELLA_WIDEN_(text) L##text
#define STELLA_WIDEN(text) STELLA_WIDEN_(text)
static const wchar_t *kDefaultBackendURL = STELLA_WIDEN(STELLA_DEFAULT_BACKEND_URL);
static const char *kUpstreamBranch = "main";
static const char *kLegacyUpstreamBranch = "main";
static const char *kRuneUpstreamBranch = "rune";
static const wchar_t *kUpstreamBranchEnv = L"STELLA_LAUNCHER_UPSTREAM_BRANCH";
static const char *kUpstreamRemoteName = "stella-upstream";
static const char *kKnownGoodRef = "refs/stella/known-good";
static const char *kNotesRef = "stella-signed";
static const DWORD kRelaunchExitCode = 75;
static const size_t kOutputLines = 40;
static const wchar_t *kAppUserModelID = L"com.stella.app";
static const unsigned long long kLauncherVersion = STELLA_LAUNCHER_VERSION;
#ifndef STELLA_RELEASE_PUBLIC_KEY
#define STELLA_RELEASE_PUBLIC_KEY ""
#endif
static const char *kReleasePublicKey = STELLA_RELEASE_PUBLIC_KEY;
#ifndef STELLA_APP_RELEASE_PUBLIC_KEY
#define STELLA_APP_RELEASE_PUBLIC_KEY ""
#endif
static std::string treePublicKey();
static const wchar_t *kDefaultUpdateURL = STELLA_WIDEN(STELLA_RELEASES_URL "/launcher/stable");
static const wchar_t *kUpdateSigner = STELLA_WIDEN(STELLA_UPDATE_SIGNER);
static const DWORD kUpdateIntervalMs = 6 * 60 * 60 * 1000;

struct Asset {
    const char *key;
    const char *url;
    const char *sha256;
    const char *member;
    const char *memberSha256;
};

static const Asset kBunAssets[] = {
    {"win-x64", "https://dl.stella.sh/runtimes/bun/1.4.6-canary.1-signed/bun-windows-x64.zip",
     "5010f4bb4ff6aba78aafbe85e84b9b20ac0aa310f36d0824efbab2387a15abe9", "bun-windows-x64/bun.exe",
     "a47d85d0f70de7c1a184d2cc1408a647c14d693459c29f8f28b9c9d458e6453d"},
    {"win-x64-baseline", "https://dl.stella.sh/runtimes/bun/1.4.6-canary.1-signed/bun-windows-x64-baseline.zip",
     "a739df7b6a3277edad408ff07153240ac5f6d97d203a8c55669310afe7773d34", "bun-windows-x64-baseline/bun.exe",
     "55aa6b131e887f49c53e6a187715848533b171505f4e8fedf8671ee7c46ba917"},
    {"win-arm64", "https://dl.stella.sh/runtimes/bun/1.4.6-canary.1-signed/bun-windows-aarch64.zip",
     "ec5e462182030474e420c021cbe56df5ca63862edd1347f4738334f82d93c17d", "bun-windows-aarch64/bun.exe",
     "6a2b03cae5f9b6891fd5cec84d91cbb644af07a1ec4fa31afe6a58b83fb8355b"},
};

static const char *kGitVersion = "2.53.0";
static const Asset kGitAssets[] = {
    {"x64", "https://github.com/git-for-windows/git/releases/download/v2.53.0.windows.3/PortableGit-2.53.0.3-64-bit.7z.exe",
     "b365da794b1d2225eb24d5f5e09ef7792cfd5fa26c3a3586210280c80dff3a2a", nullptr, nullptr},
    {"arm64", "https://github.com/git-for-windows/git/releases/download/v2.53.0.windows.3/PortableGit-2.53.0.3-arm64.7z.exe",
     "0db54010054c01f35501cf69e1e32d3710138ecb934d188bd77093afed24300e", nullptr, nullptr},
};
static const Asset kGitArchives[] = {
    {"x64", "https://dl.stella.sh/runtimes/portable-git/2.53.0.3/PortableGit-2.53.0.3-x64-4f7d5782ec3bc44e.tar.zst",
     "4f7d5782ec3bc44e1da44e51917132c50d5e56504ddd886645481228df8fbced", nullptr, nullptr},
    {"arm64", "https://dl.stella.sh/runtimes/portable-git/2.53.0.3/PortableGit-2.53.0.3-arm64-ad01f93c1c7be213.tar.zst",
     "ad01f93c1c7be21376925563c5bd7aa51bae437863e0704a8af912887e963a7c", nullptr, nullptr},
};

static bool nativeArm64() {
    USHORT process = 0, native = 0;
    typedef BOOL(WINAPI * IsWow64Process2Fn)(HANDLE, USHORT *, USHORT *);
    auto fn = (IsWow64Process2Fn)(void *)GetProcAddress(GetModuleHandleW(L"kernel32.dll"), "IsWow64Process2");
    if (fn && fn(GetCurrentProcess(), &process, &native)) return native == IMAGE_FILE_MACHINE_ARM64;
    return false;
}

static string bunPlatformKey() {
    if (nativeArm64()) return "win-arm64";
    // Bun's default x64 build needs AVX2.
    return IsProcessorFeaturePresent(PF_AVX2_INSTRUCTIONS_AVAILABLE) ? "win-x64" : "win-x64-baseline";
}

static wstring wide(const string &s) {
    if (s.empty()) return wstring();
    int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), nullptr, 0);
    wstring out(n, 0);
    MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), &out[0], n);
    return out;
}

static string utf8(const wstring &s) {
    if (s.empty()) return string();
    int n = WideCharToMultiByte(CP_UTF8, 0, s.data(), (int)s.size(), nullptr, 0, nullptr, nullptr);
    string out(n, 0);
    WideCharToMultiByte(CP_UTF8, 0, s.data(), (int)s.size(), &out[0], n, nullptr, nullptr);
    return out;
}

static string trim(const string &s) {
    size_t a = s.find_first_not_of(" \t\r\n");
    if (a == string::npos) return string();
    size_t b = s.find_last_not_of(" \t\r\n");
    return s.substr(a, b - a + 1);
}

static string format(const char *fmt, ...) {
    va_list ap, copy;
    va_start(ap, fmt);
    va_copy(copy, ap);
    int n = vsnprintf(nullptr, 0, fmt, copy);
    va_end(copy);
    string out(n > 0 ? n : 0, 0);
    if (n > 0) vsnprintf(&out[0], n + 1, fmt, ap);
    va_end(ap);
    return out;
}

static vector<string> splitLines(const string &text) {
    vector<string> lines;
    size_t start = 0;
    while (start <= text.size()) {
        size_t nl = text.find('\n', start);
        string line = text.substr(start, nl == string::npos ? string::npos : nl - start);
        if (!line.empty() && line.back() == '\r') line.pop_back();
        lines.push_back(line);
        if (nl == string::npos) break;
        start = nl + 1;
    }
    return lines;
}

static string lastLines(const string &text, size_t count) {
    vector<string> lines = splitLines(text);
    while (!lines.empty() && lines.back().empty()) lines.pop_back();
    size_t from = lines.size() > count ? lines.size() - count : 0;
    string out;
    for (size_t i = from; i < lines.size(); i++) {
        if (i > from) out += "\n";
        out += lines[i];
    }
    return out;
}

static string short12(const string &s) { return s.substr(0, 12); }

static string isoNow() {
    SYSTEMTIME t;
    GetSystemTime(&t);
    return format("%04d-%02d-%02dT%02d:%02d:%02d.%03dZ", t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond,
                  t.wMilliseconds);
}

struct LauncherError {
    string message;
    bool retryDownload = false;
    bool retryBundle = false;
};
[[noreturn]] static void fail(const string &message) { throw LauncherError{message}; }
[[noreturn]] static void downloadFailed(const string &message) { throw LauncherError{message, true}; }
[[noreturn]] static void bundleDownloadFailed(const string &message) { throw LauncherError{message, false, true}; }

static bool hexDigest(const string &s, size_t n) {
    return s.size() == n && s.find_first_not_of("0123456789abcdefABCDEF") == string::npos;
}

static bool retryableHttpStatus(DWORD status) {
    return status == 408 || status == 429 || (status >= 500 && status <= 599);
}

[[noreturn]] static void winHttpFailed(const string &reason, DWORD error) {
    switch (error) {
    case ERROR_WINHTTP_TIMEOUT:
    case ERROR_WINHTTP_NAME_NOT_RESOLVED:
    case ERROR_WINHTTP_CANNOT_CONNECT:
    case ERROR_WINHTTP_CONNECTION_ERROR:
    case ERROR_WINHTTP_RESEND_REQUEST:
    case ERROR_NETNAME_DELETED:
    case ERROR_NETWORK_UNREACHABLE:
    case ERROR_HOST_UNREACHABLE:
        downloadFailed(reason);
    default:
        fail(reason);
    }
}

static bool transientToolNetwork(string text) {
    for (auto &c : text) c = (char)tolower((unsigned char)c);
    auto has = [&](const char *part) { return text.find(part) != string::npos; };
    for (const char *part : {"could not resolve host", "couldn't resolve host", "failed to connect", "couldn't connect",
                             "connection reset", "connection refused", "network is unreachable", "temporary failure in name resolution",
                             "operation timed out", "connection timed out", "timeout was reached", "operation too slow",
                             "early eof", "unexpected disconnect", "recv failure", "send failure", "empty reply from server",
                             "http/2 stream", "connectionrefused", "connectionreset", "unabletoconnect", "socketconnectiontimedout",
                             "temporarydnsfailure", "networkunreachable", "econnreset", "enotfound", "eai_again", "etimedout"})
        if (has(part)) return true;
    for (const char *prefix : {"http ", "returned error: ", "failed with status ", "error: get ", "error: head "}) {
        size_t pos = 0;
        while ((pos = text.find(prefix, pos)) != string::npos) {
            pos += strlen(prefix);
            const char *start = text.c_str() + pos;
            if (isdigit((unsigned char)*start) && retryableHttpStatus((DWORD)strtoul(start, nullptr, 10))) return true;
            // Bun: "GET https://registry/... - 503".
            if (!strncmp(start, "http", 4)) {
                size_t end = text.find_first_of("\r\n", pos);
                size_t dash = text.rfind(" - ", end == string::npos ? text.size() : end);
                if (dash != string::npos && dash >= pos && retryableHttpStatus((DWORD)strtoul(text.c_str() + dash + 3, nullptr, 10)))
                    return true;
            }
        }
    }
    return false;
}


static bool exists(const wstring &path) { return GetFileAttributesW(path.c_str()) != INVALID_FILE_ATTRIBUTES; }

static bool isDir(const wstring &path) {
    DWORD a = GetFileAttributesW(path.c_str());
    return a != INVALID_FILE_ATTRIBUTES && (a & FILE_ATTRIBUTE_DIRECTORY);
}

static void mkdirs(const wstring &path) {
    if (path.empty() || isDir(path)) return;
    size_t slash = path.find_last_of(L"\\/");
    if (slash != wstring::npos && slash > 2) mkdirs(path.substr(0, slash));
    CreateDirectoryW(path.c_str(), nullptr);
}

static wstring parentDir(const wstring &path) {
    size_t slash = path.find_last_of(L"\\/");
    return slash == wstring::npos ? wstring() : path.substr(0, slash);
}

static bool readFile(const wstring &path, string &out) {
    HANDLE h = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
                           OPEN_EXISTING, 0, nullptr);
    if (h == INVALID_HANDLE_VALUE) return false;
    out.clear();
    char buf[65536];
    DWORD n = 0;
    while (ReadFile(h, buf, sizeof(buf), &n, nullptr) && n > 0) out.append(buf, n);
    CloseHandle(h);
    return true;
}

static bool writeFileAtomic(const wstring &path, const string &data) {
    wstring tmp = path + L".tmp";
    HANDLE h = CreateFileW(tmp.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return false;
    DWORD written = 0;
    bool ok = WriteFile(h, data.data(), (DWORD)data.size(), &written, nullptr) && written == data.size();
    CloseHandle(h);
    if (!ok || !MoveFileExW(tmp.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        DeleteFileW(tmp.c_str());
        return false;
    }
    return true;
}

// Replaces path with data, or removes it for "", flushed to disk before it returns. Tried again for
// a moment while an antivirus or indexer holds the file.
static bool writeFileDurable(const wstring &path, const string &data, int attempts = 5) {
    DWORD error = ERROR_SUCCESS;
    for (int tries = 0; tries < attempts; tries++) {
        if (tries) Sleep(40 * tries);
        if (data.empty()) {
            if (DeleteFileW(path.c_str())) return true;
            error = GetLastError();
            if (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND) return true;
            continue;
        }
        wstring tmp = path + L".tmp-" + std::to_wstring(GetCurrentProcessId()) + L"-" + std::to_wstring(GetCurrentThreadId());
        HANDLE h = CreateFileW(tmp.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (h == INVALID_HANDLE_VALUE) { error = GetLastError(); continue; }
        DWORD written = 0;
        bool ok = WriteFile(h, data.data(), (DWORD)data.size(), &written, nullptr) && written == data.size() &&
                  FlushFileBuffers(h);
        if (!ok) error = GetLastError();
        CloseHandle(h);
        if (ok && MoveFileExW(tmp.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) return true;
        if (ok) error = GetLastError();
        DeleteFileW(tmp.c_str());
    }
    SetLastError(error);
    return false;
}

static void removeTree(const wstring &path) {
    if (!exists(path)) return;
    if (!isDir(path)) {
        SetFileAttributesW(path.c_str(), FILE_ATTRIBUTE_NORMAL);
        DeleteFileW(path.c_str());
        return;
    }
    WIN32_FIND_DATAW fd;
    HANDLE h = FindFirstFileW((path + L"\\*").c_str(), &fd);
    if (h != INVALID_HANDLE_VALUE) {
        do {
            wstring name = fd.cFileName;
            if (name == L"." || name == L"..") continue;
            wstring child = path + L"\\" + name;
            if ((fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) && !(fd.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT))
                removeTree(child);
            else {
                SetFileAttributesW(child.c_str(), FILE_ATTRIBUTE_NORMAL);
                if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) RemoveDirectoryW(child.c_str());
                else DeleteFileW(child.c_str());
            }
        } while (FindNextFileW(h, &fd));
        FindClose(h);
    }
    RemoveDirectoryW(path.c_str());
}

static wstring envVar(const wchar_t *name) {
    DWORD n = GetEnvironmentVariableW(name, nullptr, 0);
    if (n == 0) return wstring();
    wstring out(n, 0);
    n = GetEnvironmentVariableW(name, &out[0], n);
    out.resize(n);
    return out;
}

static wstring knownFolder(REFKNOWNFOLDERID id) {
    PWSTR p = nullptr;
    wstring out;
    if (SUCCEEDED(SHGetKnownFolderPath(id, KF_FLAG_CREATE, nullptr, &p))) out = p;
    CoTaskMemFree(p);
    return out;
}

// Where this launcher's image is now: the path it started from, unless finishSelfUpdate renamed it
// into the installed path since (Windows keeps reporting the path it was loaded from).
static wstring gSelfPath;

static wstring modulePath() {
    if (!gSelfPath.empty()) return gSelfPath;
    wchar_t buf[MAX_PATH * 4];
    DWORD n = GetModuleFileNameW(nullptr, buf, (DWORD)(sizeof(buf) / sizeof(buf[0])));
    return wstring(buf, n);
}

static std::mutex gLogLock;
static HANDLE gLogFile = INVALID_HANDLE_VALUE;
static HANDLE gConsole = nullptr;

static void logLine(const string &message) {
    string line = isoNow() + " " + message + "\r\n";
    std::lock_guard<std::mutex> lock(gLogLock);
    DWORD n;
    if (gLogFile != INVALID_HANDLE_VALUE) WriteFile(gLogFile, line.data(), (DWORD)line.size(), &n, nullptr);
    if (gConsole) WriteFile(gConsole, line.data(), (DWORD)line.size(), &n, nullptr);
}
#define LOG(...) logLine(format(__VA_ARGS__))

static const LONGLONG kLogMaxBytes = 5LL << 20;
static const DWORD kLogKeepBytes = 1u << 20;
static const size_t kLogCheckEvery = 256u << 10;

static void trimLog(const wstring &path) {
    HANDLE h = CreateFileW(path.c_str(), GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
                           OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return;
    LARGE_INTEGER size, at, zero = {};
    string tail(kLogKeepBytes, '\0');
    DWORD got = 0, written = 0;
    if (!GetFileSizeEx(h, &size) || size.QuadPart <= kLogMaxBytes) {
        CloseHandle(h);
        return;
    }
    at.QuadPart = size.QuadPart - kLogKeepBytes;
    if (!SetFilePointerEx(h, at, nullptr, FILE_BEGIN) || !ReadFile(h, &tail[0], kLogKeepBytes, &got, nullptr) || got == 0) {
        CloseHandle(h);
        return;
    }
    tail.resize(got);
    size_t newline = tail.find('\n');
    string out = format("===== %s: trimmed to its newest lines (was %lld bytes) =====\r\n", isoNow().c_str(),
                        (long long)size.QuadPart) +
                 tail.substr(newline == string::npos ? 0 : newline + 1);
    if (SetFilePointerEx(h, zero, nullptr, FILE_BEGIN) && SetEndOfFile(h))
        WriteFile(h, out.data(), (DWORD)out.size(), &written, nullptr);
    CloseHandle(h);
}

struct Paths {
    wstring root;
    bool isolated = false;
    wstring serverId;
    wstring installRoot() const { return serverId.empty() ? root : root + L"\\servers\\" + serverId; }
    wstring serverFile() const { return root + L"\\server.json"; }
    wstring app() const { return installRoot() + L"\\app"; }
    wstring appStaging() const { return installRoot() + L"\\app.partial"; }
    wstring appBundleJournal() const { return installRoot() + L"\\app-bundle-placing.json"; }
    wstring runtimes() const { return root + L"\\runtimes"; }
    wstring logs() const { return root + L"\\logs"; }
    wstring runDir() const { return root + L"\\run"; }
    wstring launcherLog() const { return logs() + L"\\launcher.log"; }
    wstring electronLog() const { return logs() + L"\\electron.log"; }
    wstring installLog() const { return logs() + L"\\install.log"; }
    wstring signingPub() const { return root + L"\\signing.pub"; }
    wstring signingKey() const { return root + L"\\signing.key"; }
    wstring stateFile() const { return installRoot() + L"\\launcher-state.json"; }
    wstring lockFile() const { return root + L"\\launcher.lock"; }
    wstring isolatedUserData() const { return root + L"\\user-data"; }
    wstring isolatedHome() const { return root + L"\\stella-home"; }
    wstring hydrationFile() const { return root + L"\\hydration.json"; }

    static Paths resolve() {
        Paths p;
        wstring raw = envVar(L"STELLA_LAUNCHER_ROOT");
        string t = trim(utf8(raw));
        if (!t.empty()) {
            wstring input = wide(t);
            DWORD needed = GetFullPathNameW(input.c_str(), 0, nullptr, nullptr);
            vector<wchar_t> full(needed);
            DWORD n = needed ? GetFullPathNameW(input.c_str(), needed, full.data(), nullptr) : 0;
            p.root = n && n < needed ? wstring(full.data(), n) : input;
            p.isolated = true;
        } else {
            p.root = knownFolder(FOLDERID_LocalAppData) + L"\\Stella";
        }
        while (p.root.size() > 3 && (p.root.back() == L'\\' || p.root.back() == L'/')) p.root.pop_back();
        return p;
    }
};

static Paths P;

static bool firstInstallPathTooLong() {
    DWORD enabled = 0, size = sizeof(enabled);
    RegGetValueW(HKEY_LOCAL_MACHINE, L"SYSTEM\\CurrentControlSet\\Control\\FileSystem", L"LongPathsEnabled",
                 RRF_RT_REG_DWORD, nullptr, &enabled, &size);
    if (enabled || exists(P.app() + L"\\.git")) return false;
    const wstring gitArchive = P.runtimes() + L"\\PortableGit-" + wide(kGitVersion) + L".tar.zst.download";
    const wstring appStaging = P.appStaging();
    return gitArchive.size() >= MAX_PATH || appStaging.size() > MAX_PATH - 12;
}

struct Server {
    string origin, serverId, name;
    bool operator==(const Server &o) const { return origin == o.origin && serverId == o.serverId; }
};

static bool gHasServer = false;
static Server gServer;

static string normalizeOrigin(const string &raw) {
    string t = trim(raw);
    for (auto &c : t) c = (char)tolower((unsigned char)c);
    string scheme, rest;
    if (t.rfind("https://", 0) == 0) { scheme = "https"; rest = t.substr(8); }
    else if (t.rfind("http://", 0) == 0) { scheme = "http"; rest = t.substr(7); }
    else return "";
    if (!rest.empty() && rest.back() == '/') rest.pop_back();
    if (rest.empty()) return "";
    for (char c : rest)
        if (!isalnum((unsigned char)c) && c != '.' && c != '-' && c != ':') return "";
    if (scheme == "http" && rest != "localhost" && rest.rfind("localhost:", 0) != 0 && rest != "127.0.0.1" &&
        rest.rfind("127.0.0.1:", 0) != 0)
        return "";
    return scheme + "://" + rest;
}

static bool validServerId(const char *id) {
    if (!id) return false;
    size_t n = 0;
    for (; id[n]; n++)
        if (!isalnum((unsigned char)id[n]) && id[n] != '-' && id[n] != '_') return false;
    return n > 0 && n <= 64;
}

static bool loadServer(Server &out) {
    string data;
    if (!readFile(P.serverFile(), data)) return false;
    mj_value *json = mj_parse(data.data(), data.size());
    if (!json) return false;
    const char *origin = mj_get_string(json, "origin"), *id = mj_get_string(json, "serverId"),
               *name = mj_get_string(json, "name");
    string normalized = origin ? normalizeOrigin(origin) : "";
    bool ok = !normalized.empty() && validServerId(id);
    if (!ok) LOG("server: ignoring %s: not a valid server file", utf8(P.serverFile()).c_str());
    if (ok && normalized != normalizeOrigin(utf8(kDefaultBackendURL))) {
        out.origin = normalized;
        out.serverId = id;
        out.name = name && *name ? trim(name) : "Stella";
    } else {
        ok = false;
    }
    mj_free(json);
    return ok;
}

static std::recursive_mutex gStateLock;

struct State {
    string bunLockHash, preparedHead, installedAt, caughtUpTo;
    string healedCheckedHead;
    string bundleCommit;
    string bundleHistory, bundleHistorySha256;
    string bundleReadyAt;
    string bundleTree, bundleBranch;

    static State load() {
        State s;
        string data;
        if (!readFile(P.stateFile(), data)) return s;
        mj_value *json = mj_parse(data.data(), data.size());
        if (const char *v = mj_get_string(json, "bunLockHash")) s.bunLockHash = v;
        if (const char *v = mj_get_string(json, "preparedHead")) s.preparedHead = v;
        if (const char *v = mj_get_string(json, "installedAt")) s.installedAt = v;
        if (const char *v = mj_get_string(json, "caughtUpTo")) s.caughtUpTo = v;
        if (const char *v = mj_get_string(json, "bundleCommit")) s.bundleCommit = v;
        if (const char *v = mj_get_string(json, "bundleHistory")) s.bundleHistory = v;
        if (const char *v = mj_get_string(json, "bundleHistorySha256")) s.bundleHistorySha256 = v;
        if (const char *v = mj_get_string(json, "bundleReadyAt")) s.bundleReadyAt = v;
        if (const char *v = mj_get_string(json, "bundleTree")) s.bundleTree = v;
        if (const char *v = mj_get_string(json, "bundleBranch")) s.bundleBranch = v;
        if (const char *v = mj_get_string(json, "healedCheckedHead")) s.healedCheckedHead = v;
        mj_free(json);
        return s;
    }

    bool save() const {
        std::lock_guard<std::recursive_mutex> lock(gStateLock);
        string out = "{";
        bool first = true;
        auto add = [&](const char *name, const string &value) {
            if (value.empty()) return;
            char *q = mj_quote(value.c_str());
            out += format("%s\n  \"%s\" : %s", first ? "" : ",", name, q);
            free(q);
            first = false;
        };
        add("bunLockHash", bunLockHash);
        add("bundleBranch", bundleBranch);
        add("bundleCommit", bundleCommit);
        add("bundleHistory", bundleHistory);
        add("bundleHistorySha256", bundleHistorySha256);
        add("bundleReadyAt", bundleReadyAt);
        add("bundleTree", bundleTree);
        add("caughtUpTo", caughtUpTo);
        add("installedAt", installedAt);
        add("healedCheckedHead", healedCheckedHead);
        add("preparedHead", preparedHead);
        out += "\n}\n";
        if (writeFileDurable(P.stateFile(), out, 10)) return true;
        LOG("state: could not write %s (error %lu)", utf8(P.stateFile()).c_str(), GetLastError());
        return false;
    }

    void forgetBundle() {
        bundleCommit.clear();
        bundleHistory.clear();
        bundleHistorySha256.clear();
        bundleReadyAt.clear();
        bundleTree.clear();
        bundleBranch.clear();
    }
};

static State S;

enum class Choice { None, Return, Reinstall, Retry, Accept, Repair, Quit };

static const char *choiceName(Choice c) {
    switch (c) {
    case Choice::Return: return "return";
    case Choice::Reinstall: return "reinstall";
    case Choice::Retry: return "retry";
    case Choice::Accept: return "accept";
    case Choice::Repair: return "repair";
    case Choice::Quit: return "quit";
    default: return "none";
    }
}

static double envSeconds(const wchar_t *name, double fallback) {
    string raw = utf8(envVar(name));
    double v = raw.empty() ? 0 : atof(raw.c_str());
    return v > 0 && std::isfinite(v) ? v : fallback;
}

enum class SetupConnection { Normal, Prefetch, Foreground, Hydrate };
static thread_local SetupConnection tSetupConnection = SetupConnection::Normal;
static std::atomic<bool> gCancelConnectionWait{false}, gHydrationConnectionWaiting{false};
enum class SetupWait { None, Connection, Bundle };
static const char *setupWaitText(SetupWait waiting) {
    return waiting == SetupWait::Connection ? "Waiting for your connection…" : "Retrying Stella’s download…";
}
struct SetupConnectionScope {
    SetupConnection before = tSetupConnection;
    explicit SetupConnectionScope(SetupConnection lane) { tSetupConnection = lane; }
    ~SetupConnectionScope() { tSetupConnection = before; }
};
struct SetupConnectionCancelled {};
static void setSetupWait(SetupWait waiting);

class SetupBackoff {
public:
    SetupBackoff() : lastProgress_(GetTickCount64()) {}
    ~SetupBackoff() { if (waiting_ != SetupWait::None) setSetupWait(SetupWait::None); }

    bool wait(const LauncherError &e, bool madeProgress = false) {
        if ((!e.retryDownload && !e.retryBundle) || tSetupConnection == SetupConnection::Prefetch ||
            tSetupConnection == SetupConnection::Normal)
            return false;
        const ULONGLONG now = GetTickCount64();
        if (madeProgress) { lastProgress_ = now; round_ = 0; }
        const bool hydrate = tSetupConnection == SetupConnection::Hydrate;
        const double seconds = envSeconds(hydrate ? L"STELLA_LAUNCHER_HYDRATE_WAIT_SECONDS" : L"STELLA_LAUNCHER_NET_WAIT_SECONDS",
                                          hydrate ? 30 * 60 : 10 * 60);
        const ULONGLONG budget = (ULONGLONG)(std::min(seconds, 3600.0) * 1000);
        const ULONGLONG elapsed = now - lastProgress_;
        if (elapsed >= budget) return false;
        static const DWORD delays[] = {2000, 5000, 10000, 20000, 40000, 60000};
        const size_t last = sizeof(delays) / sizeof(*delays) - 1;
        const DWORD waitMs = (DWORD)std::min<ULONGLONG>(delays[std::min(round_++, last)], budget - elapsed);
        const SetupWait next = e.retryDownload ? SetupWait::Connection : SetupWait::Bundle;
        if (waiting_ != next) { setSetupWait(next); waiting_ = next; }
        LOG("%s: %s; retry in %.1fs (%s)", hydrate ? "hydrate" : "install",
            next == SetupWait::Connection ? "waiting for connection" : "waiting for the published bundle",
            waitMs / 1000.0, e.message.c_str());
        const ULONGLONG until = now + waitMs;
        for (ULONGLONG at = GetTickCount64(); at < until; at = GetTickCount64()) {
            if (!hydrate && gCancelConnectionWait) throw SetupConnectionCancelled{};
            Sleep((DWORD)std::min<ULONGLONG>(until - at, 200));
        }
        if (!hydrate && gCancelConnectionWait) throw SetupConnectionCancelled{};
        return true;
    }

private:
    ULONGLONG lastProgress_;
    size_t round_ = 0;
    SetupWait waiting_ = SetupWait::None;
};

template <typename Work> static auto retrySetupNetwork(Work work) -> decltype(work()) {
    SetupBackoff backoff;
    for (;;) {
        try { return work(); }
        catch (const LauncherError &e) { if (!backoff.wait(e)) throw; }
    }
}

struct Options {
    bool selfTest = false;
    bool start = false;
    bool show = false;
    bool recovery = false;
    DWORD after = 0;
    bool trial = false;
    bool trialLinks = false;
    unsigned long long trialLock = 0, trialPipe = 0;
    DWORD trialParent = 0;
    bool backendArg = false;
    bool backendOverride = false;
    string source;
    string sourceRef;
    wstring backend;
    wstring localBun;
    wstring engine = envVar(L"STELLA_LAUNCHER_ENGINE");
    wstring engineBin = envVar(L"STELLA_LAUNCHER_ENGINE_BIN");
    double hold = 0;
    Choice recoveryChoice = Choice::None;
    wstring captureDir;
    vector<wstring> openUrls;
    double readyTimeout = envSeconds(L"STELLA_LAUNCHER_READY_TIMEOUT_SECONDS", 90);
    double stableSeconds = envSeconds(L"STELLA_LAUNCHER_STABLE_SECONDS", 60);
};

static Options O;

static std::mutex gTrialLock;
static std::atomic<bool> gTrialRunning{false};
static HANDLE gLockHandle = INVALID_HANDLE_VALUE;
static HANDLE gTrialPipe = nullptr;
static HANDLE gTrialParent = nullptr;

static wstring backendURL() {
    if (O.backendOverride) return O.backend;
    return gHasServer ? wide(gServer.origin) : kDefaultBackendURL;
}

static bool hydrationRunning();
static void hydrationRetire();

static void followServerFile() {
    if (O.backendOverride) return;
    Server next;
    bool has = loadServer(next);
    if (has == gHasServer && (!has || next == gServer)) return;
    if (hydrationRunning()) {
        LOG("server: first-install setup of %s is still running; switching once it has finished", utf8(P.app()).c_str());
        while (hydrationRunning()) Sleep(250);
    }
    hydrationRetire();
    LOG("server: %s -> %s", gHasServer ? gServer.origin.c_str() : "default", has ? next.origin.c_str() : "default");
    gHasServer = has;
    gServer = has ? next : Server{};
    P.serverId = has ? wide(next.serverId) : L"";
    S = State::load();
}

static const char *kUsage =
    "usage: Stella.exe [--self-test] [--source <path|git url>] [--source-ref <ref>]\n"
    "                  [--backend <url>] [--bun <path>] [--hold <seconds>]\n"
    "                  [--recovery-choice return|repair|retry|quit] [--capture-dir <dir>]\n"
    "                  [--start [--show]] [--recovery] [--after <pid>]\n"
    "                  [--engine electron|rune] [--engine-bin <path>]\n"
    "       Stella.exe --version\n"
    "\n"
    "Opening Stella starts it; the window shows only for an install or update step, or when\n"
    "Stella can't start. --recovery (or holding Shift while opening Stella) shows the window\n"
    "with Start, rollback and reinstall instead.\n"
    "\n"
    "Environment: STELLA_LAUNCHER_ROOT (install root, for testing),\n"
    "STELLA_LAUNCHER_KEY_FILE (PKCS#8 PEM instead of the DPAPI key),\n"
    "STELLA_LAUNCHER_BACKEND_URL (wins over <root>\\server.json), STELLA_LAUNCHER_STABLE_SECONDS,\n"
    "STELLA_LAUNCHER_READY_TIMEOUT_SECONDS, STELLA_LAUNCHER_PREPARE_TIMEOUT_SECONDS,\n"
    "STELLA_LAUNCHER_INSTALL_DIR (instead of %LOCALAPPDATA%\\Programs\\Stella),\n"
    "STELLA_LAUNCHER_UPDATE_URL, STELLA_LAUNCHER_UPDATE_DELAY_SECONDS and\n"
    "STELLA_LAUNCHER_UPDATE_SKIP_SIGNATURE=1 (with an update URL; for testing),\n"
    "STELLA_LAUNCHER_MIRROR_URL (where GitHub runtime downloads are tried first; \"off\" for none),\n"
    "STELLA_LAUNCHER_REPAIR_SECONDS (how long Repair may run; 600 by default),\n"
    "STELLA_LAUNCHER_ENGINE=rune|electron (the engine; by default Rune wherever this computer can run it),\n"
    "STELLA_LAUNCHER_ENGINE_BIN (a local stella-engine.exe; implies rune).\n";

static bool isStellaLink(const wstring &arg) {
    if (arg.size() < 10 || arg.size() > 8192 || _wcsnicmp(arg.c_str(), L"stella://", 9) != 0) return false;
    for (wchar_t c : arg)
        if (c < 0x21 || c == 0x7f || c == L'"') return false;
    return true;
}

static std::mutex gOpenUrlLock;
static std::deque<wstring> gOpenUrls;
static const size_t kOpenUrlLimit = 16;

static void reportTrialLink(const wstring &url);

static void queueOpenUrl(const wstring &url, bool report = true) {
    if (!isStellaLink(url)) return;
    {
        std::lock_guard<std::mutex> lock(gOpenUrlLock);
        if (gOpenUrls.size() >= kOpenUrlLimit) {
            LOG("launcher: %zu stella:// links are waiting; dropping the oldest", gOpenUrls.size());
            gOpenUrls.pop_front();
        }
        gOpenUrls.push_back(url);
    }
    if (report) reportTrialLink(url);
}

static void requeueOpenUrls(const vector<wstring> &urls) {
    std::lock_guard<std::mutex> lock(gOpenUrlLock);
    for (auto it = urls.rbegin(); it != urls.rend(); ++it)
        if (isStellaLink(*it)) gOpenUrls.push_front(*it);
    while (gOpenUrls.size() > kOpenUrlLimit) gOpenUrls.pop_front();
}

static wstring takeOpenUrl() {
    std::lock_guard<std::mutex> lock(gOpenUrlLock);
    if (gOpenUrls.empty()) return wstring();
    wstring url = std::move(gOpenUrls.front());
    gOpenUrls.pop_front();
    return url;
}

static vector<wstring> takeOpenUrls() {
    std::lock_guard<std::mutex> lock(gOpenUrlLock);
    vector<wstring> urls(gOpenUrls.begin(), gOpenUrls.end());
    gOpenUrls.clear();
    return urls;
}

static bool openUrlWaiting() {
    std::lock_guard<std::mutex> lock(gOpenUrlLock);
    return !gOpenUrls.empty();
}

static void parseOptions() {
    int argc = 0;
    LPWSTR *argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    wstring backend = envVar(L"STELLA_LAUNCHER_BACKEND_URL");
    O.backend = backend;
    O.backendOverride = !backend.empty();
    for (int i = 1; i < argc; i++) {
        wstring a = argv[i];
        auto value = [&]() -> wstring {
            if (i + 1 >= argc) {
                LOG("%s needs a value\n%s", utf8(a).c_str(), kUsage);
                ExitProcess(64);
            }
            return argv[++i];
        };
        if (a == L"--self-test") O.selfTest = true;
        else if (a == L"--source") O.source = utf8(value());
        else if (a == L"--source-ref") O.sourceRef = utf8(value());
        else if (a == L"--backend") { O.backend = value(); O.backendArg = true; O.backendOverride = true; }
        else if (a == L"--start") O.start = true;
        else if (a == L"--show") O.show = true;
        else if (a == L"--recovery") O.recovery = true;
        else if (a == L"--after") O.after = wcstoul(value().c_str(), nullptr, 10);
        else if (a == L"--trial") {
            wstring v = value();
            unsigned long long lock = 0, pipe = 0;
            unsigned long parent = 0, links = 0;
            int fields = swscanf(v.c_str(), L"%llu:%llu:%lu:%lu", &lock, &pipe, &parent, &links);
            if (fields >= 3 && lock && pipe && parent) {
                O.trial = true;
                O.trialLinks = fields == 4 && links == 1;
                O.trialLock = lock;
                O.trialPipe = pipe;
                O.trialParent = (DWORD)parent;
            } else {
                LOG("launcher: ignoring --trial %s", utf8(v).c_str());
            }
        }
        else if (a == L"--bun") O.localBun = value();
        else if (a == L"--engine") O.engine = value();
        else if (a == L"--engine-bin") O.engineBin = value();
        else if (a == L"--hold") O.hold = _wtof(value().c_str());
        else if (a == L"--capture-dir") O.captureDir = value();
        else if (a == L"--recovery-choice") {
            wstring v = value();
            if (v == L"return") O.recoveryChoice = Choice::Return;
            else if (v == L"retry") O.recoveryChoice = Choice::Retry;
            else if (v == L"repair") O.recoveryChoice = Choice::Repair;
            else if (v == L"quit") O.recoveryChoice = Choice::Quit;
            else { LOG("unknown recovery choice"); ExitProcess(64); }
        } else if (a == L"-h" || a == L"--help" || a == L"/?") {
            LOG("%s", kUsage);
            ExitProcess(0);
        } else if (isStellaLink(a)) {
            LOG("launcher: opened with a stella:// link");
            O.openUrls.push_back(a);
        } else {
            LOG("launcher: ignoring argument %s", utf8(a).c_str());
        }
    }
    LocalFree(argv);
}

struct CaseInsensitiveLess {
    bool operator()(const wstring &a, const wstring &b) const { return _wcsicmp(a.c_str(), b.c_str()) < 0; }
};
using Env = std::map<wstring, wstring, CaseInsensitiveLess>;

static Env currentEnvironment() {
    Env env;
    LPWCH block = GetEnvironmentStringsW();
    for (LPWCH p = block; *p; p += wcslen(p) + 1) {
        wstring entry = p;
        size_t eq = entry.find(L'=', 1);  // entries like "=C:=C:\" start with '='
        if (eq == wstring::npos || entry[0] == L'=') continue;
        env[entry.substr(0, eq)] = entry.substr(eq + 1);
    }
    FreeEnvironmentStringsW(block);
    return env;
}

static vector<wchar_t> environmentBlock(const Env &env) {
    vector<wchar_t> block;
    for (auto &kv : env) {  // std::map keeps it sorted, as CreateProcess wants
        wstring entry = kv.first + L"=" + kv.second;
        block.insert(block.end(), entry.begin(), entry.end());
        block.push_back(0);
    }
    block.push_back(0);
    if (block.size() == 1) block.push_back(0);
    return block;
}

// Quote one argument by the rules CommandLineToArgvW and the MSVC runtime use.
static wstring quoteArg(const wstring &arg) {
    if (!arg.empty() && arg.find_first_of(L" \t\n\v\"") == wstring::npos) return arg;
    wstring out = L"\"";
    for (size_t i = 0;; i++) {
        size_t backslashes = 0;
        while (i < arg.size() && arg[i] == L'\\') { i++; backslashes++; }
        if (i == arg.size()) { out.append(backslashes * 2, L'\\'); break; }
        if (arg[i] == L'"') { out.append(backslashes * 2 + 1, L'\\'); out.push_back(L'"'); }
        else { out.append(backslashes, L'\\'); out.push_back(arg[i]); }
    }
    out.push_back(L'"');
    return out;
}

static wstring commandLine(const vector<wstring> &argv) {
    wstring out;
    for (size_t i = 0; i < argv.size(); i++) {
        if (i) out += L" ";
        out += quoteArg(argv[i]);
    }
    return out;
}

struct CmdResult {
    DWORD code = 0;
    string out;
    string err;
    bool timedOut = false;
};

static string fileTail(const wstring &path, size_t bytes) {
    string data;
    if (!readFile(path, data)) return string();
    return data.size() > bytes ? data.substr(data.size() - bytes) : data;
}

static void drainPipe(HANDLE h, string *into) {
    char buf[16384];
    DWORD n = 0;
    while (ReadFile(h, buf, sizeof(buf), &n, nullptr) && n > 0) into->append(buf, n);
}

static bool createProcess(const wstring &exe, wstring cmdline, const wstring &cwd, const Env &env, HANDLE in, HANDLE out,
                          HANDLE err, DWORD flags, PROCESS_INFORMATION *pi, int showWindow = -1) {
    vector<HANDLE> handles;
    for (HANDLE h : {in, out, err})
        if (h && std::find(handles.begin(), handles.end(), h) == handles.end()) handles.push_back(h);
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(nullptr, 1, 0, &size);
    vector<char> attrBuf(size);
    auto attrs = (LPPROC_THREAD_ATTRIBUTE_LIST)attrBuf.data();
    InitializeProcThreadAttributeList(attrs, 1, 0, &size);
    UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles.data(), handles.size() * sizeof(HANDLE),
                              nullptr, nullptr);
    STARTUPINFOEXW si;
    ZeroMemory(&si, sizeof(si));
    si.StartupInfo.cb = sizeof(si);
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    if (showWindow >= 0) {
        // The child's first ShowWindow takes this instead of what it asks for (SW_SHOWNORMAL/SW_SHOWDEFAULT).
        si.StartupInfo.dwFlags |= STARTF_USESHOWWINDOW;
        si.StartupInfo.wShowWindow = (WORD)showWindow;
    }
    si.StartupInfo.hStdInput = in;
    si.StartupInfo.hStdOutput = out;
    si.StartupInfo.hStdError = err;
    si.lpAttributeList = attrs;
    vector<wchar_t> block = environmentBlock(env);
    BOOL ok = CreateProcessW(exe.c_str(), &cmdline[0], nullptr, nullptr, TRUE,
                             flags | EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT, block.data(),
                             cwd.empty() ? nullptr : cwd.c_str(), &si.StartupInfo, pi);
    DeleteProcThreadAttributeList(attrs);
    return ok != 0;
}

static HANDLE openNul() {
    SECURITY_ATTRIBUTES sa = {sizeof(sa), nullptr, TRUE};
    return CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, 0, nullptr);
}

static thread_local DWORD tChildPriority = 0;

static CmdResult runCmd(const vector<wstring> &argv, const wstring &cwd, const Env &env, const wstring &outputFile = L"",
                        double timeoutSeconds = 0, const wstring &rawCmdline = L"", bool keepBackground = false,
                        const wstring &inputFile = L"") {
    CmdResult r;
    SECURITY_ATTRIBUTES sa = {sizeof(sa), nullptr, TRUE};
    HANDLE input = nullptr;
    if (!inputFile.empty()) {
        input = CreateFileW(inputFile.c_str(), GENERIC_READ, FILE_SHARE_READ, &sa, OPEN_EXISTING,
                            FILE_FLAG_SEQUENTIAL_SCAN, nullptr);
        if (input == INVALID_HANDLE_VALUE) {
            DWORD error = GetLastError();
            fail(format("could not open %s for reading (error %lu)", utf8(inputFile).c_str(), error));
        }
    }
    HANDLE nul = openNul();
    HANDLE outRead = nullptr, outWrite = nullptr, errRead = nullptr, errWrite = nullptr, logH = INVALID_HANDLE_VALUE;
    if (!outputFile.empty()) {
        logH = CreateFileW(outputFile.c_str(), FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_ALWAYS,
                           FILE_ATTRIBUTE_NORMAL, nullptr);
        string header = "\r\n$ " + utf8(rawCmdline.empty() ? commandLine(argv) : rawCmdline) + "\r\n";
        DWORD n;
        if (logH != INVALID_HANDLE_VALUE) WriteFile(logH, header.data(), (DWORD)header.size(), &n, nullptr);
        outWrite = errWrite = logH != INVALID_HANDLE_VALUE ? logH : nul;
    } else {
        CreatePipe(&outRead, &outWrite, &sa, 0);
        CreatePipe(&errRead, &errWrite, &sa, 0);
        SetHandleInformation(outRead, HANDLE_FLAG_INHERIT, 0);
        SetHandleInformation(errRead, HANDLE_FLAG_INHERIT, 0);
    }
    HANDLE job = CreateJobObjectW(nullptr, nullptr);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits;
    ZeroMemory(&limits, sizeof(limits));
    if (!keepBackground) limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits));

    PROCESS_INFORMATION pi;
    ZeroMemory(&pi, sizeof(pi));
    wstring cmdline = rawCmdline.empty() ? commandLine(argv) : rawCmdline;
    bool started = createProcess(argv[0], cmdline, cwd, env, input ? input : nul, outWrite, errWrite,
                                 CREATE_NO_WINDOW | CREATE_SUSPENDED | tChildPriority, &pi);
    DWORD startError = GetLastError();
    if (input) CloseHandle(input);
    if (outputFile.empty()) {
        CloseHandle(outWrite);
        CloseHandle(errWrite);
    } else if (logH != INVALID_HANDLE_VALUE) {
        CloseHandle(logH);
    }
    CloseHandle(nul);
    if (!started) {
        if (outRead) CloseHandle(outRead);
        if (errRead) CloseHandle(errRead);
        CloseHandle(job);
        fail(format("could not run %s (error %lu)", utf8(argv[0]).c_str(), startError));
    }
    AssignProcessToJobObject(job, pi.hProcess);
    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);

    std::thread outThread, errThread;
    if (outRead) outThread = std::thread(drainPipe, outRead, &r.out);
    if (errRead) errThread = std::thread(drainPipe, errRead, &r.err);
    DWORD wait = WaitForSingleObject(pi.hProcess, timeoutSeconds > 0 ? (DWORD)(timeoutSeconds * 1000) : INFINITE);
    if (wait == WAIT_TIMEOUT) {
        LOG("shell: %s exceeded %ds; killing its process tree", utf8(argv[0]).c_str(), (int)timeoutSeconds);
        TerminateJobObject(job, 1);
        WaitForSingleObject(pi.hProcess, 10000);
        r.timedOut = true;
    }
    GetExitCodeProcess(pi.hProcess, &r.code);
    CloseHandle(pi.hProcess);
    CloseHandle(job);
    if (outThread.joinable()) outThread.join();
    if (errThread.joinable()) errThread.join();
    if (outRead) CloseHandle(outRead);
    if (errRead) CloseHandle(errRead);
    if (!outputFile.empty()) r.err = fileTail(outputFile, 4000);
    return r;
}

static string hexOf(const unsigned char *data, size_t len) {
    static const char *digits = "0123456789abcdef";
    string out;
    for (size_t i = 0; i < len; i++) {
        out.push_back(digits[data[i] >> 4]);
        out.push_back(digits[data[i] & 15]);
    }
    return out;
}

struct Sha256 {
    BCRYPT_ALG_HANDLE alg = nullptr;
    BCRYPT_HASH_HANDLE hash = nullptr;
    Sha256() {
        if (!BCRYPT_SUCCESS(BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA256_ALGORITHM, nullptr, 0)) ||
            !BCRYPT_SUCCESS(BCryptCreateHash(alg, &hash, nullptr, 0, nullptr, 0, 0)))
            fail("SHA-256 isn't available");
    }
    ~Sha256() {
        if (hash) BCryptDestroyHash(hash);
        if (alg) BCryptCloseAlgorithmProvider(alg, 0);
    }
    void update(const void *data, size_t len) {
        if (!BCRYPT_SUCCESS(BCryptHashData(hash, (PUCHAR)data, (ULONG)len, 0))) fail("SHA-256 failed");
    }
    vector<unsigned char> finish() {
        vector<unsigned char> out(32);
        if (!BCRYPT_SUCCESS(BCryptFinishHash(hash, out.data(), 32, 0))) fail("SHA-256 failed");
        return out;
    }
};

static string sha256File(const wstring &path) {
    HANDLE h = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_FLAG_SEQUENTIAL_SCAN,
                           nullptr);
    if (h == INVALID_HANDLE_VALUE) fail("cannot read " + utf8(path));
    Sha256 sha;
    vector<char> buf(1 << 20);
    DWORD n = 0;
    while (ReadFile(h, buf.data(), (DWORD)buf.size(), &n, nullptr) && n > 0) sha.update(buf.data(), n);
    CloseHandle(h);
    vector<unsigned char> digest = sha.finish();
    return hexOf(digest.data(), digest.size());
}

static string base64(const vector<unsigned char> &data) {
    DWORD n = 0;
    CryptBinaryToStringA(data.data(), (DWORD)data.size(), CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF, nullptr, &n);
    string out(n, 0);
    CryptBinaryToStringA(data.data(), (DWORD)data.size(), CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF, &out[0], &n);
    out.resize(n);
    while (!out.empty() && (out.back() == 0 || out.back() == '\r' || out.back() == '\n')) out.pop_back();
    return out;
}

static bool unbase64(const string &text, DWORD flags, vector<unsigned char> &out) {
    DWORD n = 0;
    if (!CryptStringToBinaryA(text.c_str(), (DWORD)text.size(), flags, nullptr, &n, nullptr, nullptr)) return false;
    out.resize(n);
    if (!CryptStringToBinaryA(text.c_str(), (DWORD)text.size(), flags, out.data(), &n, nullptr, nullptr)) return false;
    out.resize(n);
    return true;
}

// ECDSA signatures: BCrypt speaks raw r||s; the contract (and CryptoKit,
// OpenSSL and Node) speak DER.
static void derInteger(vector<unsigned char> &out, const unsigned char *v, size_t len) {
    while (len > 1 && v[0] == 0) { v++; len--; }
    bool pad = v[0] & 0x80;
    out.push_back(0x02);
    out.push_back((unsigned char)(len + (pad ? 1 : 0)));
    if (pad) out.push_back(0);
    out.insert(out.end(), v, v + len);
}

static vector<unsigned char> rawToDer(const vector<unsigned char> &raw) {
    vector<unsigned char> body;
    derInteger(body, raw.data(), 32);
    derInteger(body, raw.data() + 32, 32);
    vector<unsigned char> out = {0x30, (unsigned char)body.size()};
    out.insert(out.end(), body.begin(), body.end());
    return out;
}

static bool derToRaw(const vector<unsigned char> &der, vector<unsigned char> &raw) {
    size_t i = 0;
    auto readLen = [&](size_t &len) -> bool {
        if (i >= der.size()) return false;
        unsigned char b = der[i++];
        if (b < 0x80) { len = b; return true; }
        if (b == 0x81 && i < der.size()) { len = der[i++]; return true; }
        return false;
    };
    size_t len;
    if (der.size() < 8 || der[i++] != 0x30 || !readLen(len) || i + len != der.size()) return false;
    raw.assign(64, 0);
    for (int part = 0; part < 2; part++) {
        if (i >= der.size() || der[i++] != 0x02 || !readLen(len) || i + len > der.size()) return false;
        const unsigned char *v = der.data() + i;
        size_t n = len;
        while (n > 0 && v[0] == 0) { v++; n--; }
        if (n > 32) return false;
        memcpy(raw.data() + part * 32 + (32 - n), v, n);
        i += len;
    }
    return i == der.size();
}

static const unsigned char kP256SpkiPrefix[] = {0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
                                                0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00};
static const unsigned char kP256CurveOidDer[] = {0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07};

static const char kSigningKeyEntropy[] = "stella-launcher-tree-signing";

class TreeSigner {
public:
    TreeSigner() {
        if (BCryptOpenAlgorithmProvider(&alg_, BCRYPT_ECDSA_P256_ALGORITHM, nullptr, 0) != 0) fail("ECDSA is unavailable");
        string file = trim(utf8(envVar(L"STELLA_LAUNCHER_KEY_FILE")));
        if (!file.empty()) loadOrCreateFileKey(wide(file));
        else loadOrCreateProtectedKey();
        loadOrCreateSeed(file.empty() ? wstring() : wide(file));
        string pem = "-----BEGIN PUBLIC KEY-----\n";
        string b64 = base64(spki());
        for (size_t i = 0; i < b64.size(); i += 64) pem += b64.substr(i, 64) + "\n";
        pem += "-----END PUBLIC KEY-----\n";
        string existing;
        if (!readFile(P.signingPub(), existing) || existing != pem) writeFileAtomic(P.signingPub(), pem);
    }
    ~TreeSigner() {
        SecureZeroMemory(seed_, sizeof seed_);
        if (key_) BCryptDestroyKey(key_);
        if (alg_) BCryptCloseAlgorithmProvider(alg_, 0);
    }

    string publicKeySPKIBase64() const { return base64(spki()); }

    int treeKey(unsigned char p256Public[65], unsigned char seed[32]) const {
        if (x_.size() != 32 || y_.size() != 32) return 0;
        p256Public[0] = 0x04;
        memcpy(p256Public + 1, x_.data(), 32);
        memcpy(p256Public + 33, y_.data(), 32);
        if (!hasSeed_) return 1;
        memcpy(seed, seed_, 32);
        return 2;
    }

    bool p256Sign(const unsigned char *message, size_t len, unsigned char out[64]) const {
        Sha256 sha;
        sha.update(message, len);
        vector<unsigned char> digest = sha.finish();
        ULONG n = 0;
        return BCryptSignHash(key_, nullptr, digest.data(), 32, out, 64, &n, 0) == 0 && n == 64;
    }

    bool p256Verify(const unsigned char *message, size_t len, const unsigned char signature[64]) const {
        Sha256 sha;
        sha.update(message, len);
        vector<unsigned char> digest = sha.finish();
        return BCryptVerifySignature(key_, nullptr, digest.data(), 32, (PUCHAR)signature, 64, 0) == 0;
    }

    static string message(const string &tree) { return "stella-tree-v1\n" + tree + "\n"; }

    string signature(const string &tree) const {
        vector<unsigned char> digest = hash(message(tree));
        vector<unsigned char> raw(64);
        ULONG n = 0;
        if (BCryptSignHash(key_, nullptr, digest.data(), 32, raw.data(), 64, &n, 0) != 0 || n != 64) fail("signing failed");
        return base64(rawToDer(raw));
    }

    bool verify(const string &tree, const string &note) const {
        vector<unsigned char> der, raw;
        if (!unbase64(trim(note), CRYPT_STRING_BASE64, der) || !derToRaw(der, raw)) return false;
        vector<unsigned char> digest = hash(message(tree));
        return BCryptVerifySignature(key_, nullptr, digest.data(), 32, raw.data(), 64, 0) == 0;
    }

private:
    BCRYPT_ALG_HANDLE alg_ = nullptr;
    BCRYPT_KEY_HANDLE key_ = nullptr;
    vector<unsigned char> x_, y_, d_;
    bool hasSeed_ = false;
    unsigned char seed_[32] = {0};

    // The ML-DSA-44 half of the install's tree key, kept where its P-256 key is: beside the key file
    // as <file>.mldsa44, or DPAPI-protected beside the protected key.
    void loadOrCreateSeed(const wstring &file) {
        static const char entropyText[] = "stella-launcher-tree-signing-mldsa44";
        DATA_BLOB entropy = {(DWORD)strlen(entropyText), (BYTE *)entropyText};
        wstring path = file.empty() ? P.signingKey() + L".mldsa44" : file + L".mldsa44";
        string stored;
        try {
            if (readFile(path, stored)) {
                string text;
                if (file.empty()) {
                    DATA_BLOB in = {(DWORD)stored.size(), (BYTE *)stored.data()}, out = {0, nullptr};
                    if (!CryptUnprotectData(&in, nullptr, &entropy, nullptr, nullptr, CRYPTPROTECT_UI_FORBIDDEN, &out)) {
                        LOG("signing: could not unlock the post-quantum key (error %lu); signing with the classical key only",
                            GetLastError());
                        return;
                    }
                    text.assign((char *)out.pbData, out.cbData);
                    SecureZeroMemory(out.pbData, out.cbData);
                    LocalFree(out.pbData);
                } else {
                    text = stored;
                }
                size_t len = 0;
                unsigned char *raw = spq_unbase64(text.c_str(), &len);
                SecureZeroMemory(&text[0], text.size());
                if (raw && len == 32) {
                    memcpy(seed_, raw, 32);
                    hasSeed_ = true;
                } else {
                    LOG("signing: %s is not an ML-DSA-44 seed", utf8(path).c_str());
                }
                if (raw) SecureZeroMemory(raw, len);
                free(raw);
                return;
            }
            if (BCryptGenRandom(nullptr, seed_, 32, BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) return;
            char *encoded = spq_base64(seed_, 32);
            string text = encoded;
            SecureZeroMemory(encoded, strlen(encoded));
            free(encoded);
            bool written;
            if (file.empty()) {
                DATA_BLOB in = {(DWORD)text.size(), (BYTE *)text.data()}, out = {0, nullptr};
                BOOL ok = CryptProtectData(&in, L"Stella app signing key (post-quantum)", &entropy, nullptr, nullptr,
                                           CRYPTPROTECT_UI_FORBIDDEN, &out);
                written = ok && writeFileAtomic(path, string((char *)out.pbData, out.cbData));
                if (ok) LocalFree(out.pbData);
            } else {
                written = writeFileAtomic(path, text);
            }
            SecureZeroMemory(&text[0], text.size());
            if (written) {
                hasSeed_ = true;
                LOG("signing: generated a post-quantum key at %s", utf8(path).c_str());
            } else {
                SecureZeroMemory(seed_, 32);
                LOG("signing: could not write %s; signing with the classical key only", utf8(path).c_str());
            }
        } catch (const LauncherError &e) {
            SecureZeroMemory(seed_, 32);
            hasSeed_ = false;
            LOG("signing: the post-quantum key couldn't be read or made (%s)", e.message.c_str());
        }
    }

    static vector<unsigned char> hash(const string &text) {
        Sha256 sha;
        sha.update(text.data(), text.size());
        return sha.finish();
    }

    vector<unsigned char> spki() const {
        vector<unsigned char> out(kP256SpkiPrefix, kP256SpkiPrefix + sizeof(kP256SpkiPrefix));
        out.push_back(0x04);
        out.insert(out.end(), x_.begin(), x_.end());
        out.insert(out.end(), y_.begin(), y_.end());
        return out;
    }

    vector<unsigned char> privateBlob() const {
        BCRYPT_ECCKEY_BLOB header = {BCRYPT_ECDSA_PRIVATE_P256_MAGIC, 32};
        vector<unsigned char> blob((unsigned char *)&header, (unsigned char *)&header + sizeof(header));
        blob.insert(blob.end(), x_.begin(), x_.end());
        blob.insert(blob.end(), y_.begin(), y_.end());
        blob.insert(blob.end(), d_.begin(), d_.end());
        return blob;
    }

    void importBlob(const vector<unsigned char> &blob) {
        if (blob.size() != sizeof(BCRYPT_ECCKEY_BLOB) + 96) fail("the signing key is malformed");
        auto header = (const BCRYPT_ECCKEY_BLOB *)blob.data();
        if (header->dwMagic != BCRYPT_ECDSA_PRIVATE_P256_MAGIC || header->cbKey != 32) fail("the signing key is not P-256");
        const unsigned char *p = blob.data() + sizeof(BCRYPT_ECCKEY_BLOB);
        x_.assign(p, p + 32);
        y_.assign(p + 32, p + 64);
        d_.assign(p + 64, p + 96);
        if (BCryptImportKeyPair(alg_, nullptr, BCRYPT_ECCPRIVATE_BLOB, &key_, (PUCHAR)blob.data(), (ULONG)blob.size(), 0) != 0)
            fail("the signing key could not be imported");
    }

    void generate() {
        BCRYPT_KEY_HANDLE k = nullptr;
        if (BCryptGenerateKeyPair(alg_, &k, 256, 0) != 0 || BCryptFinalizeKeyPair(k, 0) != 0) fail("key generation failed");
        ULONG n = 0;
        BCryptExportKey(k, nullptr, BCRYPT_ECCPRIVATE_BLOB, nullptr, 0, &n, 0);
        vector<unsigned char> blob(n);
        BCryptExportKey(k, nullptr, BCRYPT_ECCPRIVATE_BLOB, blob.data(), n, &n, 0);
        BCryptDestroyKey(k);
        importBlob(blob);
        SecureZeroMemory(blob.data(), blob.size());
    }

    void loadOrCreateProtectedKey() {
        DATA_BLOB entropy = {(DWORD)strlen(kSigningKeyEntropy), (BYTE *)kSigningKeyEntropy};
        string stored;
        if (readFile(P.signingKey(), stored)) {
            DATA_BLOB in = {(DWORD)stored.size(), (BYTE *)stored.data()}, out = {0, nullptr};
            if (!CryptUnprotectData(&in, nullptr, &entropy, nullptr, nullptr, CRYPTPROTECT_UI_FORBIDDEN, &out))
                fail(format("Could not unlock the signing key (error %lu).", GetLastError()));
            vector<unsigned char> blob(out.pbData, out.pbData + out.cbData);
            SecureZeroMemory(out.pbData, out.cbData);
            LocalFree(out.pbData);
            importBlob(blob);
            SecureZeroMemory(blob.data(), blob.size());
            return;
        }
        generate();
        vector<unsigned char> blob = privateBlob();
        DATA_BLOB in = {(DWORD)blob.size(), blob.data()}, out = {0, nullptr};
        BOOL ok = CryptProtectData(&in, L"Stella app signing key", &entropy, nullptr, nullptr, CRYPTPROTECT_UI_FORBIDDEN, &out);
        SecureZeroMemory(blob.data(), blob.size());
        if (!ok) fail(format("Could not protect the signing key (error %lu).", GetLastError()));
        bool written = writeFileAtomic(P.signingKey(), string((char *)out.pbData, out.cbData));
        LocalFree(out.pbData);
        if (!written) fail("Could not write " + utf8(P.signingKey()));
        LOG("signing: generated a DPAPI-protected key");
    }

    void loadOrCreateFileKey(const wstring &path) {
        string pem;
        if (readFile(path, pem)) {
            vector<unsigned char> der;
            if (!unbase64(pem, CRYPT_STRING_BASE64HEADER, der)) fail(utf8(path) + " is not a PEM file.");
            // PKCS#8 wraps SEC1; a bare SEC1 "EC PRIVATE KEY" works too.
            vector<unsigned char> sec1 = der;
            CRYPT_PRIVATE_KEY_INFO *pkcs8 = nullptr;
            DWORD size = 0;
            if (CryptDecodeObjectEx(X509_ASN_ENCODING, PKCS_PRIVATE_KEY_INFO, der.data(), (DWORD)der.size(),
                                    CRYPT_DECODE_ALLOC_FLAG, nullptr, &pkcs8, &size)) {
                sec1.assign(pkcs8->PrivateKey.pbData, pkcs8->PrivateKey.pbData + pkcs8->PrivateKey.cbData);
                LocalFree(pkcs8);
            }
            CRYPT_ECC_PRIVATE_KEY_INFO *ec = nullptr;
            if (!CryptDecodeObjectEx(X509_ASN_ENCODING, X509_ECC_PRIVATE_KEY, sec1.data(), (DWORD)sec1.size(),
                                     CRYPT_DECODE_ALLOC_FLAG, nullptr, &ec, &size))
                fail(utf8(path) + " is not a P-256 private key.");
            bool ok = ec->PrivateKey.cbData <= 32 && ec->PublicKey.cbData == 65 && ec->PublicKey.pbData[0] == 0x04;
            if (ok) {
                vector<unsigned char> d(32, 0);
                memcpy(d.data() + 32 - ec->PrivateKey.cbData, ec->PrivateKey.pbData, ec->PrivateKey.cbData);
                BCRYPT_ECCKEY_BLOB header = {BCRYPT_ECDSA_PRIVATE_P256_MAGIC, 32};
                vector<unsigned char> blob((unsigned char *)&header, (unsigned char *)&header + sizeof(header));
                blob.insert(blob.end(), ec->PublicKey.pbData + 1, ec->PublicKey.pbData + 65);
                blob.insert(blob.end(), d.begin(), d.end());
                LocalFree(ec);
                importBlob(blob);
                return;
            }
            LocalFree(ec);
            fail(utf8(path) + " is not a P-256 private key (it needs its public key).");
        }
        generate();
        // SEC1 ECPrivateKey inside PKCS#8, as OpenSSL and CryptoKit write it.
        CRYPT_ECC_PRIVATE_KEY_INFO ec;
        ZeroMemory(&ec, sizeof(ec));
        vector<unsigned char> point = {0x04};
        point.insert(point.end(), x_.begin(), x_.end());
        point.insert(point.end(), y_.begin(), y_.end());
        ec.dwVersion = CRYPT_ECC_PRIVATE_KEY_INFO_v1;
        ec.PrivateKey = {(DWORD)d_.size(), d_.data()};
        ec.szCurveOid = (LPSTR)szOID_ECC_CURVE_P256;
        ec.PublicKey.cbData = (DWORD)point.size();
        ec.PublicKey.pbData = point.data();
        BYTE *sec1 = nullptr;
        DWORD sec1Len = 0;
        if (!CryptEncodeObjectEx(X509_ASN_ENCODING, X509_ECC_PRIVATE_KEY, &ec, CRYPT_ENCODE_ALLOC_FLAG, nullptr, &sec1, &sec1Len))
            fail("could not encode the signing key");
        CRYPT_PRIVATE_KEY_INFO info;
        ZeroMemory(&info, sizeof(info));
        info.Algorithm.pszObjId = (LPSTR)szOID_ECC_PUBLIC_KEY;
        info.Algorithm.Parameters = {(DWORD)sizeof(kP256CurveOidDer), (BYTE *)kP256CurveOidDer};
        info.PrivateKey = {sec1Len, sec1};
        BYTE *pkcs8 = nullptr;
        DWORD pkcs8Len = 0;
        BOOL ok = CryptEncodeObjectEx(X509_ASN_ENCODING, PKCS_PRIVATE_KEY_INFO, &info, CRYPT_ENCODE_ALLOC_FLAG, nullptr,
                                      &pkcs8, &pkcs8Len);
        LocalFree(sec1);
        if (!ok) fail("could not encode the signing key");
        string b64 = base64(vector<unsigned char>(pkcs8, pkcs8 + pkcs8Len));
        LocalFree(pkcs8);
        string out = "-----BEGIN PRIVATE KEY-----\n";
        for (size_t i = 0; i < b64.size(); i += 64) out += b64.substr(i, 64) + "\n";
        out += "-----END PRIVATE KEY-----\n";
        mkdirs(parentDir(path));
        if (!writeFileAtomic(path, out)) fail("Could not write " + utf8(path));
        LOG("signing: generated a key file at %s", utf8(path).c_str());
    }
};

struct HttpResponse {
    DWORD status = 0;
    string body;
    unsigned long long total = 0;
};

static bool parseDecimal(const wstring &text, unsigned long long &out) {
    if (text.empty() || text.size() > 19 || text.find_first_not_of(L"0123456789") != wstring::npos) return false;
    out = _wcstoui64(text.c_str(), nullptr, 10);
    return true;
}

// A 206's Content-Range, "bytes <first>-<last>/<total or *>" (RFC 9110 14.4): a server or a cache
// on the way may answer an open range with only part of it.
static bool parseContentRange(const wstring &value, unsigned long long &first, unsigned long long &last,
                              unsigned long long &total) {
    static const wstring kUnit = L"bytes ";
    if (value.compare(0, kUnit.size(), kUnit) != 0) return false;
    const size_t dash = value.find(L'-', kUnit.size()), slash = value.find(L'/', kUnit.size());
    if (dash == wstring::npos || slash == wstring::npos || slash < dash) return false;
    if (!parseDecimal(value.substr(kUnit.size(), dash - kUnit.size()), first) ||
        !parseDecimal(value.substr(dash + 1, slash - dash - 1), last) || last < first)
        return false;
    const wstring rest = value.substr(slash + 1);
    total = 0;
    if (rest == L"*") return true;
    return parseDecimal(rest, total) && last < total;
}

static HttpResponse http(const wstring &url, const wchar_t *method, const string &body, const wstring &toFile,
                         unsigned long long resumeAt = 0) {
    URL_COMPONENTS parts;
    ZeroMemory(&parts, sizeof(parts));
    parts.dwStructSize = sizeof(parts);
    wchar_t host[512], path[4096];
    parts.lpszHostName = host;
    parts.dwHostNameLength = 512;
    parts.lpszUrlPath = path;
    parts.dwUrlPathLength = 4096;
    wchar_t extra[4096];
    parts.lpszExtraInfo = extra;
    parts.dwExtraInfoLength = 4096;
    if (!WinHttpCrackUrl(url.c_str(), 0, 0, &parts)) fail("Invalid URL " + utf8(url));
    wstring target = wstring(path, parts.dwUrlPathLength) + wstring(extra, parts.dwExtraInfoLength);

    HINTERNET session = WinHttpOpen(L"StellaLauncher/1", WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_NO_PROXY_NAME,
                                    WINHTTP_NO_PROXY_BYPASS, 0);
    if (!session)
        session = WinHttpOpen(L"StellaLauncher/1", WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, WINHTTP_NO_PROXY_NAME,
                              WINHTTP_NO_PROXY_BYPASS, 0);
    if (!session) fail("WinHTTP is unavailable");
    WinHttpSetTimeouts(session, 30000, 30000, 60000, 60000);
    HINTERNET connect = WinHttpConnect(session, wstring(host, parts.dwHostNameLength).c_str(), parts.nPort, 0);
    HINTERNET request = connect ? WinHttpOpenRequest(connect, method, target.c_str(), nullptr, WINHTTP_NO_REFERER,
                                                     WINHTTP_DEFAULT_ACCEPT_TYPES,
                                                     parts.nScheme == INTERNET_SCHEME_HTTPS ? WINHTTP_FLAG_SECURE : 0)
                                : nullptr;
    auto cleanup = [&]() {
        if (request) WinHttpCloseHandle(request);
        if (connect) WinHttpCloseHandle(connect);
        WinHttpCloseHandle(session);
    };
    wstring headers = body.empty() ? L"" : L"Content-Type: application/json\r\n";
    if (resumeAt) headers += L"Range: bytes=" + std::to_wstring(resumeAt) + L"-\r\n";
    if (!request ||
        !WinHttpSendRequest(request, headers.empty() ? WINHTTP_NO_ADDITIONAL_HEADERS : headers.c_str(),
                            headers.empty() ? 0 : (DWORD)-1L, (LPVOID)(body.empty() ? nullptr : body.data()),
                            (DWORD)body.size(), (DWORD)body.size(), 0) ||
        !WinHttpReceiveResponse(request, nullptr)) {
        DWORD error = GetLastError();
        cleanup();
        winHttpFailed(format("Could not reach %s (error %lu).", utf8(url).c_str(), error), error);
    }
    HttpResponse response;
    DWORD size = sizeof(response.status);
    WinHttpQueryHeaders(request, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX,
                        &response.status, &size, WINHTTP_NO_HEADER_INDEX);
    HANDLE file = INVALID_HANDLE_VALUE;
    bool append = !toFile.empty() && response.status == 206;
    // WinHTTP can report EOF without an error when the peer closes a fixed-length response early.
    wchar_t length[32] = {};
    DWORD lengthBytes = sizeof(length);
    unsigned long long expectedBytes = 0, receivedBytes = 0;
    bool haveLength = WinHttpQueryHeaders(request, WINHTTP_QUERY_CONTENT_LENGTH, WINHTTP_HEADER_NAME_BY_INDEX, length,
                                          &lengthBytes, WINHTTP_NO_HEADER_INDEX) &&
                      parseDecimal(length, expectedBytes);
    if (append) {
        wchar_t range[128] = {};
        DWORD bytes = sizeof(range);
        unsigned long long first = 0, last = 0;
        if (!resumeAt ||
            !WinHttpQueryHeaders(request, WINHTTP_QUERY_CONTENT_RANGE, WINHTTP_HEADER_NAME_BY_INDEX, range, &bytes,
                                 WINHTTP_NO_HEADER_INDEX) ||
            !parseContentRange(range, first, last, response.total) || first != resumeAt ||
            (haveLength && expectedBytes != last - first + 1)) {
            LOG("download: %s answered a range from %llu with \"%s\"; starting over", utf8(url).c_str(), resumeAt,
                utf8(range).c_str());
            cleanup();
            response.status = 416;
            return response;
        }
        haveLength = true;
        expectedBytes = last - first + 1;
    } else if (response.status == 200 && haveLength) {
        response.total = expectedBytes;
    }
    if (!toFile.empty() && (response.status == 200 || append)) {
        file = CreateFileW(toFile.c_str(), GENERIC_WRITE, 0, nullptr, append ? OPEN_EXISTING : CREATE_ALWAYS,
                           FILE_ATTRIBUTE_NORMAL, nullptr);
        if (file == INVALID_HANDLE_VALUE) {
            DWORD error = GetLastError();
            cleanup();
            fail(format("Could not write %s (error %lu)", utf8(toFile).c_str(), error));
        }
        if (append) {
            LARGE_INTEGER end = {};
            if (!SetFilePointerEx(file, end, &end, FILE_END) || (unsigned long long)end.QuadPart != resumeAt) {
                CloseHandle(file);
                cleanup();
                fail("The partial download changed while it was being opened.");
            }
        }
    }
    if (file == INVALID_HANDLE_VALUE) haveLength = false;
    vector<char> buf(1 << 16);
    for (;;) {
        DWORD n = 0;
        if (!WinHttpReadData(request, buf.data(), (DWORD)buf.size(), &n)) {
            DWORD error = GetLastError();
            if (file != INVALID_HANDLE_VALUE) CloseHandle(file);
            cleanup();
            winHttpFailed(format("Download of %s was interrupted (error %lu).", utf8(url).c_str(), error), error);
        }
        if (n == 0) break;
        if (file != INVALID_HANDLE_VALUE) {
            if (haveLength && receivedBytes + n > expectedBytes) n = (DWORD)(expectedBytes - receivedBytes);
            if (n == 0) break;
            DWORD w;
            if (!WriteFile(file, buf.data(), n, &w, nullptr) || w != n) {
                DWORD error = GetLastError();
                CloseHandle(file);
                cleanup();
                fail(format("Could not write %s (error %lu)", utf8(toFile).c_str(), error));
            }
            receivedBytes += w;
        } else {
            response.body.append(buf.data(), n);
        }
    }
    if (file != INVALID_HANDLE_VALUE) CloseHandle(file);
    cleanup();
    if (haveLength && receivedBytes < expectedBytes)
        downloadFailed(format("Download of %s ended early (%llu of %llu bytes).", utf8(url).c_str(),
                              receivedBytes, expectedBytes));
    return response;
}

static unsigned long long downloadBytes(const wstring &path) {
    WIN32_FILE_ATTRIBUTE_DATA info = {};
    return GetFileAttributesExW(path.c_str(), GetFileExInfoStandard, &info)
               ? ((unsigned long long)info.nFileSizeHigh << 32) | info.nFileSizeLow : 0;
}

static void downloadOnce(const string &url, const wstring &dest, const string &sha256, bool bundle) {
    wstring staging = dest + L".download";
    unsigned long long offset = downloadBytes(staging), total = 0;
    if (!offset || _stricmp(sha256File(staging).c_str(), sha256.c_str()) != 0) {
        for (;;) {
            if (offset) LOG("download: continuing %s at byte %llu", url.c_str(), offset);
            HttpResponse r = http(wide(url), L"GET", string(), staging, offset);
            if (offset && r.status == 416) {
                if (!total && _stricmp(sha256File(staging).c_str(), sha256.c_str()) == 0) break;
                DeleteFileW(staging.c_str());
                offset = 0;
                total = 0;
                continue;
            }
            if (r.status != 200 && r.status != 206) {
                const string reason = format("Download of %s failed (HTTP %lu).", url.c_str(), r.status);
                if (retryableHttpStatus(r.status)) downloadFailed(reason);
                if (bundle && (r.status == 404 || r.status == 410)) bundleDownloadFailed(reason);
                fail(reason);
            }
            if (r.status == 200) break;
            if (r.total) total = r.total;
            const unsigned long long now = downloadBytes(staging);
            if (total && now > total) {
                DeleteFileW(staging.c_str());
                downloadFailed(format("Download of %s came to %llu bytes, past its %llu.", url.c_str(), now, total));
            }
            if (total && now == total) break;
            if (now <= offset) downloadFailed(format("Download of %s sent nothing past byte %llu.", url.c_str(), offset));
            offset = now;
        }
        string actual = sha256File(staging);
        if (_stricmp(actual.c_str(), sha256.c_str()) != 0) {
            DeleteFileW(staging.c_str());
            const string reason = "Checksum mismatch for " + url + ": expected " + sha256 + ", got " + actual + ".";
            if (bundle) bundleDownloadFailed(reason);
            fail(reason);
        }
    }
    if (!MoveFileExW(staging.c_str(), dest.c_str(), MOVEFILE_REPLACE_EXISTING)) {
        DWORD error = GetLastError();
        fail(format("Could not save %s (error %lu)", utf8(dest).c_str(), error));
    }
}

// GitHub release downloads answer 502/504 or time out (error 12002) for
// minutes at a time, so a GitHub asset is fetched from Stella's mirror of it
// first.
static void download(const string &url, const wstring &dest, const string &sha256, bool bundle = false) {
    if (exists(dest) && _stricmp(sha256File(dest).c_str(), sha256.c_str()) == 0) return;
    static const string kGitHub = "https://github.com/";
    vector<string> sources;
    string base = trim(utf8(envVar(L"STELLA_LAUNCHER_MIRROR_URL")));
    if (base.empty()) base = STELLA_RELEASES_URL;
    while (!base.empty() && base.back() == '/') base.pop_back();
    if (base != "off" && url.compare(0, kGitHub.size(), kGitHub) == 0)
        sources.push_back(base + "/runtimes/github/" + url.substr(kGitHub.size()));
    sources.push_back(url);
    const wstring partial = dest + L".download";
    vector<bool> skip(sources.size(), false);
    SetupBackoff backoff;
    unsigned long long furthest = downloadBytes(partial);
    for (;;) {
        LauncherError lastError;
        LauncherError transient;
        for (size_t i = 0; i < sources.size(); i++) {
            if (skip[i]) continue;
            const auto &source = sources[i];
            try {
                ULONGLONG started = GetTickCount64();
                downloadOnce(source, dest, sha256, bundle);
                unsigned long long size = downloadBytes(dest);
                size_t hostStart = source.find("://");
                hostStart = hostStart == string::npos ? 0 : hostStart + 3;
                string host = source.substr(hostStart, source.find('/', hostStart) - hostStart);
                size_t slash = dest.find_last_of(L"\\/");
                logLine(format("install: %s from %s (%llu MB, sha256 checked) in %.1fs",
                               utf8(slash == wstring::npos ? dest : dest.substr(slash + 1)).c_str(), host.c_str(),
                               size / 1000000, (GetTickCount64() - started) / 1000.0));
                return;
            } catch (const LauncherError &e) {
                logLine("install: " + e.message);
                if (e.retryDownload || e.retryBundle) transient = e;
                else skip[i] = true;
                lastError = e;
            }
        }
        if (!transient.retryDownload && !transient.retryBundle) throw lastError;
        const unsigned long long reached = downloadBytes(partial);
        const bool progressed = reached > furthest;
        if (progressed) furthest = reached;
        if (!backoff.wait(transient, progressed)) throw transient;
    }
}

static Env baseEnvironment();

static const vector<std::pair<wstring, wstring>> kIdentityEnv = {
    {L"GIT_AUTHOR_NAME", L"Stella"},
    {L"GIT_AUTHOR_EMAIL", L"stella@localhost"},
    {L"GIT_COMMITTER_NAME", L"Stella"},
    {L"GIT_COMMITTER_EMAIL", L"stella@localhost"},
};

struct GitTool {
    wstring root;
    wstring bin() const {
        wstring direct = root + L"\\mingw64\\bin\\git.exe";
        return exists(direct) ? direct : root + L"\\cmd\\git.exe";
    }

    vector<std::pair<wstring, wstring>> runtimeEnv() const {
        vector<std::pair<wstring, wstring>> env = {
            {L"STELLA_GIT_BIN", bin()},
            {L"LOCAL_GIT_DIRECTORY", root},
            {L"GIT_EXEC_PATH", root + L"\\mingw64\\libexec\\git-core"},
            {L"GIT_TEMPLATE_DIR", root + L"\\mingw64\\share\\git-core\\templates"},
            {L"STELLA_GIT_BASH", root + L"\\usr\\bin\\bash.exe"},
        };
        return env;
    }

    vector<wstring> pathEntries() const { return {root + L"\\cmd", root + L"\\mingw64\\bin", root + L"\\usr\\bin"}; }

    CmdResult raw(const vector<string> &args, const wstring &cwd,
                  const vector<std::pair<wstring, wstring>> &extra = {}, double timeout = 0) const {
        Env env = baseEnvironment();
        for (auto &kv : runtimeEnv())
            if (kv.first != L"STELLA_GIT_BIN" && kv.first != L"LOCAL_GIT_DIRECTORY" && kv.first != L"STELLA_GIT_BASH")
                env[kv.first] = kv.second;
        env[L"GIT_TERMINAL_PROMPT"] = L"0";
        // GIT_TERMINAL_PROMPT only stops the terminal prompt. PortableGit's own system config names
        // credential.helper=helper-selector, which opens a "CredentialHelperSelector" window for every
        // lookup, and Git Bash exports GIT_ASKPASS/SSH_ASKPASS (git-askpass.exe), so a token that gets a
        // 401 would open a window and wait on it. No credential helper, no askpass, GCM never interactive:
        // the token goes in http.extraHeader, and a 401 fails with git's own error. Same as the app's git
        // (packages/node-shared/app-source/git-env.ts).
        env[L"GIT_ASKPASS"] = L"";
        env[L"SSH_ASKPASS"] = L"";
        env[L"SSH_ASKPASS_REQUIRE"] = L"never";
        env[L"GCM_INTERACTIVE"] = L"never";
        {
            const wstring ours = L"'credential.helper=' 'credential.interactive=never' 'core.askPass='";
            auto inherited = env.find(L"GIT_CONFIG_PARAMETERS");
            env[L"GIT_CONFIG_PARAMETERS"] =
                inherited != env.end() && inherited->second.find_first_not_of(L" \t") != wstring::npos
                    ? inherited->second + L" " + ours
                    : ours;
        }        // An app folder without .git (a first install's app bundle, before
        // hydration) must not find a repository above it.
        env[L"GIT_CEILING_DIRECTORIES"] = P.root;
        for (auto &kv : extra) env[kv.first] = kv.second;
        vector<wstring> argv = {bin()};
        for (auto &a : args) argv.push_back(wide(a));
        return runCmd(argv, cwd, env, L"", timeout);
    }

    string run(const vector<string> &args, const wstring &cwd, const vector<std::pair<wstring, wstring>> &extra = {}) const {
        CmdResult r = raw(args, cwd, extra);
        if (r.code != 0) {
            string detail = trim(r.err);
            fail("git " + (args.empty() ? string() : args[0]) + " failed: " +
                 (detail.empty() ? format("exit %lu", r.code) : detail));
        }
        return trim(r.out);
    }

    void network(const vector<string> &args, const wstring &cwd,
                 const vector<std::pair<wstring, wstring>> &extra = {}, const std::function<void()> &before = {}) const {
        auto env = extra;
        env.emplace_back(L"LC_ALL", L"C");
        env.emplace_back(L"GIT_HTTP_LOW_SPEED_LIMIT", L"1024");
        env.emplace_back(L"GIT_HTTP_LOW_SPEED_TIME", L"30");
        retrySetupNetwork([&] {
            if (before) before();
            CmdResult result = raw(args, cwd, env, 10 * 60);
            if (!result.timedOut && result.code == 0) return;
            string detail = trim(result.err);
            if (detail.empty()) detail = result.timedOut ? "timed out" : format("exit %lu", result.code);
            string reason = "git " + (args.empty() ? string() : args[0]) + " failed: " + detail;
            if (transientToolNetwork(detail)) downloadFailed(reason);
            fail(reason);
        });
    }
};

static std::unique_ptr<GitTool> gGit;
static std::unique_ptr<TreeSigner> gSigner;
static string gVerifiedHead;

static bool isHexSha(const string &s) {
    if (s.size() != 40 && s.size() != 64) return false;
    for (char c : s) {
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'))) return false;
    }
    return true;
}

static wstring resolveGitDirFast(const wstring &app) {
    wstring dotGit = app + L"\\.git";
    DWORD attr = GetFileAttributesW(dotGit.c_str());
    if (attr == INVALID_FILE_ATTRIBUTES) return L"";
    if (attr & FILE_ATTRIBUTE_DIRECTORY) return dotGit;
    string text;
    if (!readFile(dotGit, text)) return L"";
    string line = trim(text);
    if (line.rfind("gitdir:", 0) != 0) return L"";
    string target = trim(line.substr(7));
    for (char &c : target) if (c == '/') c = '\\';
    wstring wt = wide(target);
    if (wt.size() >= 2 && (wt[1] == L':' || (wt[0] == L'\\' && wt[1] == L'\\'))) return wt;
    return app + L"\\" + wt;
}

static wstring resolveGitCommonDirFast(const wstring &app) {
    wstring gitDir = resolveGitDirFast(app);
    if (gitDir.empty()) return L"";
    string commondir;
    if (readFile(gitDir + L"\\commondir", commondir)) {
        string target = trim(commondir);
        if (!target.empty()) {
            for (char &c : target) if (c == '/') c = '\\';
            wstring wt = wide(target);
            if (wt.size() >= 2 && (wt[1] == L':' || (wt[0] == L'\\' && wt[1] == L'\\'))) return wt;
            return gitDir + L"\\" + wt;
        }
    }
    return gitDir;
}

static string readGitRefFast(const wstring &app, const string &refName, int depth = 0) {
    if (depth >= 8) return string();
    wstring gitDir = resolveGitDirFast(app);
    if (gitDir.empty()) return string();
    wstring commonDir = resolveGitCommonDirFast(app);
    string rel = refName;
    for (char &c : rel) if (c == '/') c = '\\';
    wstring wrel = wide(rel);
    string loose;
    bool gotLoose = readFile(gitDir + L"\\" + wrel, loose);
    if (!gotLoose && !commonDir.empty() && commonDir != gitDir) {
        gotLoose = readFile(commonDir + L"\\" + wrel, loose);
    }
    if (gotLoose) {
        string val = trim(loose);
        if (isHexSha(val)) return val;
        if (val.rfind("ref:", 0) == 0) return readGitRefFast(app, trim(val.substr(4)), depth + 1);
    }
    wstring packedPath = (!commonDir.empty() ? commonDir : gitDir) + L"\\packed-refs";
    string packed;
    if (readFile(packedPath, packed)) {
        for (const string &rawLine : splitLines(packed)) {
            if (rawLine.empty() || rawLine[0] == '#' || rawLine[0] == '^') continue;
            size_t sp = rawLine.find(' ');
            if (sp == string::npos) continue;
            string sha = rawLine.substr(0, sp);
            string name = trim(rawLine.substr(sp + 1));
            if (name == refName && isHexSha(sha)) return sha;
        }
    }
    return string();
}

static bool isStandardGitDir(const wstring &app) {
    wstring gitDir = resolveGitDirFast(app);
    if (gitDir.empty()) return false;
    return resolveGitCommonDirFast(app) == gitDir && !exists(gitDir + L"\\commondir");
}

static string readGitHeadFast(const wstring &app) {
    wstring gitDir = resolveGitDirFast(app);
    if (gitDir.empty()) return string();
    string headText;
    if (!readFile(gitDir + L"\\HEAD", headText)) return string();
    string line = trim(headText);
    if (isHexSha(line)) return line;
    if (line.rfind("ref:", 0) == 0) return readGitRefFast(app, trim(line.substr(4)));
    return string();
}

static string readGitHead(const wstring &app) {
    string fast = readGitHeadFast(app);
    if (!fast.empty()) return fast;
    return gGit->run({"rev-parse", "HEAD"}, app);
}
static wstring gBunBin;
static string gBunVersion;

// An unattended restart (an update, a change from another computer, going back) that Stella asked to keep in the
// background (exiting {"quiet":…}). Every start until one is ready gets STELLA_LAUNCH_QUIET and a STARTUPINFO show that
// doesn't activate, a launcher it hands over to gets kQuietEnv, and this launcher's window doesn't come forward
// meanwhile: no progress, and a failure shows minimized without taking the foreground. 0: not quiet.
static const wchar_t *kQuietEnv = L"STELLA_LAUNCHER_QUIET";
static const char *const kQuietKinds[] = {nullptr, "behind", "minimized", "hidden"};
static std::atomic<int> gQuiet{0};
static std::atomic<bool> gQuietUnshown{false};

// Anything else non-empty Stella sends is still a background restart.
static int quietKind(const char *value) {
    if (!value || !*value) return 0;
    for (int i = 1; i < 4; i++)
        if (!strcmp(value, kQuietKinds[i])) return i;
    return 1;
}

static const char *quietNow() {
    int kind = gQuiet.load();
    return kind > 0 && kind < 4 ? kQuietKinds[kind] : nullptr;
}

static void quietSet(int kind, const char *why) {
    if (kind < 1 || kind > 3) return;
    gQuietUnshown = false;
    gQuiet = kind;
    LOG("launcher: %s; it stays in the background (%s) until Stella is ready", why, kQuietKinds[kind]);
}

static void quietEnd(const char *why) {
    const char *was = quietNow();
    if (!was) return;
    gQuiet = 0;
    LOG("launcher: quiet restart (%s) over: %s", was, why);
}

// True (logged once a restart) when a quiet restart keeps the launcher's window from showing for `what`.
static bool quietKeepsWindow(const char *what) {
    const char *quiet = quietNow();
    if (!quiet) return false;
    if (!gQuietUnshown.exchange(true)) LOG("ui: quiet restart (%s): the window doesn't come forward for %s", quiet, what);
    return true;
}

// Sets (or, given nullptr, clears) kQuietEnv in this process's environment for a launcher it starts.
static void quietForChild(const char *quiet) {
    SetEnvironmentVariableW(kQuietEnv, quiet ? wide(quiet).c_str() : nullptr);
}

static Env baseEnvironment() {
    Env env = currentEnvironment();
    bool usesTestKey = !trim(utf8(envVar(L"STELLA_LAUNCHER_KEY_FILE"))).empty();
    for (const wchar_t *key :
         {L"STELLA_LAUNCHER_KEY_FILE", L"STELLA_LAUNCHER_ROOT", L"ELECTRON_RUN_AS_NODE", L"STELLA_V2_DEV_DATA_DIR",
          L"STELLA_APP_DIR", L"STELLA_RUNTIME_STATE_DIR", L"STELLA_DEV_RESTART_REQUEST_FILE",
          L"STELLA_DEV_USER_QUIT_REQUEST_FILE", L"STELLA_ELECTRON_DEV_RUNNER_PID", L"STELLA_ELECTRON_READY_FILE",
          L"NODE_OPTIONS", L"STELLA_LAUNCHER_PIPE", L"STELLA_LAUNCHER_STATUS_FILE", L"STELLA_LAUNCHER_ENGINE", L"STELLA_LAUNCHER_ENGINE_BIN",
          L"STELLA_RUNE_ROOT", L"STELLA_RUNE_BUN", L"STELLA_RUNE_SERVICES", L"STELLA_LAUNCHER_TRIAL_JOB",
          L"STELLA_LAUNCH_QUIET", kQuietEnv})
        env.erase(key);
    if (!(P.isolated && usesTestKey))
        for (const wchar_t *key : {L"STELLA_DEV_HARNESS", L"STELLA_DEV_HARNESS_STORAGE_KEY", L"STELLA_V2_DEV_USER_DATA_DIR",
                                   L"STELLA_REMOTE_DEBUG_PORT", L"STELLA_DEV_HARNESS_SESSION_TOKEN",
                                   L"STELLA_DRAFT_COPY", L"STELLA_DRAFT_AI", L"STELLA_STAND_IN_SCRIPT", L"STELLA_LENT_AI_FILE"})
            env.erase(key);
    if (P.isolated) env.erase(L"STELLA_DATA_DIR");
    if (env.find(L"STELLA_RELEASES_URL") == env.end()) env[L"STELLA_RELEASES_URL"] = STELLA_WIDEN(STELLA_RELEASES_URL);
    vector<wstring> front;
    if (!gBunBin.empty()) front.push_back(parentDir(gBunBin));
    if (gGit)
        for (auto &e : gGit->pathEntries()) front.push_back(e);
    wstring path;
    for (auto &e : front) path += e + L";";
    auto existing = env.find(L"PATH");
    path += existing != env.end() && !existing->second.empty() ? existing->second
                                                               : envVar(L"SystemRoot") + L"\\System32;" + envVar(L"SystemRoot");
    env.erase(L"PATH");
    env[L"Path"] = path;
    return env;
}

static std::atomic<bool> gBundleStage{false};

static string followedUpstreamBranch();
static bool appReleaseEngaged();
static string followableUpstreamBranch();

static Env electronEnvironment(const wstring &pipeName) {
    Env env = baseEnvironment();
    env[L"STELLA_LAUNCHER"] = L"1";
    env.erase(L"STELLA_APP_HYDRATION");
    if (gBundleStage) {
        env[L"STELLA_APP_HYDRATION"] = P.hydrationFile();
        env[L"GIT_CEILING_DIRECTORIES"] = P.root;
    }
    env[L"VITE_STELLA_BACKEND_URL"] = backendURL();
    env[L"STELLA_LAUNCHER_DATA_DIR"] = P.root;
    env[L"STELLA_LAUNCHER_VERSION"] = std::to_wstring(kLauncherVersion);
    env[L"STELLA_LAUNCHER_PUBLISHED"] = STELLA_LAUNCHER_PUBLISHED_BUILD ? L"1" : L"0";
    env[L"STELLA_LAUNCHER_STARTUP_INFO"] = L"1";
    env[L"STELLA_LAUNCHER_HANDOVER"] = L"1";
    env[L"STELLA_LAUNCHER_PROFILE_IN_USE"] = L"1";
    env[L"STELLA_LAUNCHER_SIGN_COMMIT"] = L"1";
    if (O.source.empty()) env[kUpstreamBranchEnv] = wide(followableUpstreamBranch());
    env.erase(L"STELLA_LAUNCHER_SERVER_ID");
    env.erase(L"STELLA_LAUNCHER_SERVER_NAME");
    if (!O.backendOverride && gHasServer) {
        env[L"STELLA_LAUNCHER_SERVER_ID"] = wide(gServer.serverId);
        env[L"STELLA_LAUNCHER_SERVER_NAME"] = wide(gServer.name);
    }
    env[L"STELLA_LAUNCHER_PIPE"] = pipeName;
    if (!gBunBin.empty()) env[L"STELLA_BUN_PATH"] = gBunBin;
    if (gGit)
        for (auto &kv : gGit->runtimeEnv()) env[kv.first] = kv.second;
    if (gSigner) env[L"STELLA_LAUNCHER_PUBKEY"] = wide(gSigner->publicKeySPKIBase64());
    env.erase(L"STELLA_LAUNCHER_TREE_KEY");
    if (gSigner) {
        string treeKey = treePublicKey();
        if (!treeKey.empty()) env[L"STELLA_LAUNCHER_TREE_KEY"] = wide(treeKey);
    }
    if (P.isolated) {
        env[L"STELLA_LAUNCHER_USER_DATA_DIR"] = P.isolatedUserData();
        env[L"STELLA_DATA_DIR"] = P.isolatedHome();
        env[L"STELLA_V2_DEV_DATA_DIR"] = P.isolatedHome();
    }
    if (const char *quiet = quietNow()) env[L"STELLA_LAUNCH_QUIET"] = wide(quiet);
    return env;
}

struct Recovery {
    string reason;
    vector<string> output;
    string title;
    bool hasKnownGood = false;
    bool canRepair = false;
    bool offerRecovery = true;
    bool undoBesideRetry = false;
    Choice automation = Choice::None;
    double automationDelay = 0;
    wstring capturePath;
};

struct OutsideChanges {
    struct File {
        string kind, path;
    };
    string head, tree;
    vector<File> files;
};

struct UpdateHold {
    wstring image, mark;
    string label;
    double width = 0, height = 0;
    bool dark = false;

    static bool read(const mj_value *message, UpdateHold &hold) {
        const char *image = mj_get_string(message, "image");
        const mj_value *frame = mj_get(message, "frame");
        if (!image || !*image || !mj_get_number(frame, "width", &hold.width) ||
            !mj_get_number(frame, "height", &hold.height) || !std::isfinite(hold.width) || !std::isfinite(hold.height) ||
            hold.width < 64 || hold.height < 64 || hold.width > 16384 || hold.height > 16384) return false;
        hold.image = wide(image);
        if (const char *mark = mj_get_string(message, "mark")) hold.mark = wide(mark);
        const char *label = mj_get_string(message, "label");
        hold.label = label && *label && strlen(label) <= 512 ? label : "Updating Stella";
        const auto *dark = mj_get(message, "dark");
        hold.dark = dark && dark->type == MJ_BOOL && dark->boolean;
        return true;
    }
};

class Ui {
public:
    virtual ~Ui() {}
    virtual Choice idle() = 0;
    virtual void starting(const string &status, double from, double to, bool show) = 0;
    virtual void running() = 0;
    virtual void setupWait(SetupWait waiting) = 0;
    virtual Choice failed(const Recovery &recovery) = 0;
    virtual Choice changed(const OutsideChanges &changes, bool hasKnownGood) = 0;
    virtual void installInfo(const string &version, bool hasKnownGood) {}
    virtual void showHold(UpdateHold hold, DWORD childPid) {}
    virtual void hideHold(bool painted) {}
    virtual void holdIncoming(DWORD childPid) {}
    virtual void reveal() {}
    virtual void standBy(bool on) {}
};

static Ui *gUi = nullptr;

static void progress(const string &status, double from, double to) {
    LOG("progress: %s", status.c_str());
    gUi->starting(status, from, to, true);
}

static void requestShutdown();
static bool requestFocus();
static std::atomic<bool> gFinishingSetup{false}, gReopened{false};

class ProgressWindow {
public:
    void show(const string &status) {
        std::unique_lock<std::mutex> lock(mutex_);
        status_ = wide(status);
        if (hwnd_) {
            HWND h = hwnd_;
            wstring text = status_;
            lock.unlock();
            SendMessageW(h, TDM_SET_ELEMENT_TEXT, TDE_CONTENT, (LPARAM)text.c_str());
            return;
        }
        if (running_) return;
        running_ = true;
        closing_ = false;
        if (thread_.joinable()) thread_.detach();
        thread_ = std::thread([this]() { run(); });
    }

    void hide() {
        std::unique_lock<std::mutex> lock(mutex_);
        closing_ = true;
        HWND h = hwnd_;
        lock.unlock();
        if (h) PostMessageW(h, TDM_CLICK_BUTTON, IDCANCEL, 0);
        if (thread_.joinable()) thread_.join();
    }

private:
    std::mutex mutex_;
    std::thread thread_;
    HWND hwnd_ = nullptr;
    bool running_ = false, closing_ = false;
    wstring status_;

    static HRESULT CALLBACK callback(HWND hwnd, UINT msg, WPARAM, LPARAM, LONG_PTR ref) {
        auto self = (ProgressWindow *)ref;
        switch (msg) {
        case TDN_CREATED: {
            SendMessageW(hwnd, TDM_SET_PROGRESS_BAR_MARQUEE, TRUE, 30);
            std::lock_guard<std::mutex> lock(self->mutex_);
            self->hwnd_ = hwnd;
            if (self->closing_) PostMessageW(hwnd, TDM_CLICK_BUTTON, IDCANCEL, 0);
            SendMessageW(hwnd, TDM_SET_ELEMENT_TEXT, TDE_CONTENT, (LPARAM)self->status_.c_str());
            break;
        }
        case TDN_BUTTON_CLICKED: {
            std::lock_guard<std::mutex> lock(self->mutex_);
            if (!self->closing_) {
                LOG("launcher: install cancelled");
                ExitProcess(1);
            }
            break;
        }
        case TDN_DESTROYED: {
            std::lock_guard<std::mutex> lock(self->mutex_);
            self->hwnd_ = nullptr;
            break;
        }
        }
        return S_OK;
    }

    void run() {
        TASKDIALOGCONFIG config;
        ZeroMemory(&config, sizeof(config));
        config.cbSize = sizeof(config);
        config.hInstance = GetModuleHandleW(nullptr);
        config.dwFlags = TDF_SHOW_MARQUEE_PROGRESS_BAR | TDF_POSITION_RELATIVE_TO_WINDOW | TDF_SIZE_TO_CONTENT;
        config.dwCommonButtons = TDCBF_CANCEL_BUTTON;
        config.pszWindowTitle = L"Stella";
        config.pszMainInstruction = L"Getting Stella ready";
        config.pszContent = L" ";
        config.cxWidth = 220;
        config.pfCallback = callback;
        config.lpCallbackData = (LONG_PTR)this;
        TaskDialogIndirect(&config, nullptr, nullptr, nullptr);
        std::lock_guard<std::mutex> lock(mutex_);
        running_ = false;
        hwnd_ = nullptr;
    }
};

static ProgressWindow gProgress;

struct RecoveryDialog {
    const Recovery &recovery;
    bool clicked = false;

    enum { kReturn = 101, kReinstall = 102, kRetry = 103, kQuit = 104, kRepair = 105 };

    static HRESULT CALLBACK callback(HWND hwnd, UINT msg, WPARAM wParam, LPARAM, LONG_PTR ref) {
        auto self = (RecoveryDialog *)ref;
        const Recovery &r = self->recovery;
        if (msg == TDN_CREATED) {
            if (quietKeepsWindow("a failure")) ShowWindow(hwnd, SW_SHOWMINNOACTIVE);
            else SetForegroundWindow(hwnd);
        } else if (msg == TDN_TIMER && !self->clicked && r.automation != Choice::None && wParam > r.automationDelay * 1000) {
            self->clicked = true;
            int id = r.undoBesideRetry && r.hasKnownGood && r.automation == Choice::Return ? kReturn
                     : !r.offerRecovery && r.automation != Choice::Quit ? kRetry
                     : r.automation == Choice::Return ? (r.hasKnownGood ? kReturn : kReinstall)
                     : r.automation == Choice::Retry ? kRetry
                     : r.automation == Choice::Repair && r.canRepair ? kRepair
                                                     : kQuit;
            LOG("recovery: self-test clicks %s", choiceName(r.automation));
            PostMessageW(hwnd, TDM_CLICK_BUTTON, id, 0);
        }
        return S_OK;
    }

    Choice present() {
        const Recovery &r = recovery;
        string joined;
        for (size_t i = 0; i < r.output.size(); i++) joined += (i ? "\n" : "") + r.output[i];
        wstring content = wide(r.reason);
        wstring details = wide(r.output.empty() ? string("(Stella wrote no output.)") : joined);
        vector<TASKDIALOG_BUTTON> buttons;
        if (r.offerRecovery) {
            if (r.canRepair) buttons.push_back({kRepair, L"Repair"});
            buttons.push_back({r.hasKnownGood ? kReturn : kReinstall, r.hasKnownGood ? L"Undo last change" : L"Reinstall"});
        }
        buttons.push_back({kRetry, L"Try again"});
        if (r.undoBesideRetry && r.hasKnownGood) buttons.push_back({kReturn, L"Undo last change"});
        buttons.push_back({kQuit, L"Quit"});
        wstring title = wide(r.title.empty() ? string("Stella couldn't start") : r.title);
        TASKDIALOGCONFIG config;
        ZeroMemory(&config, sizeof(config));
        config.cbSize = sizeof(config);
        config.hInstance = GetModuleHandleW(nullptr);
        config.dwFlags = TDF_EXPANDED_BY_DEFAULT | TDF_CALLBACK_TIMER | TDF_ALLOW_DIALOG_CANCELLATION;
        config.pszWindowTitle = L"Stella";
        config.pszMainIcon = TD_WARNING_ICON;
        config.pszMainInstruction = title.c_str();
        config.pszContent = content.c_str();
        config.pszExpandedInformation = details.c_str();
        config.pszExpandedControlText = L"Hide output";
        config.pszCollapsedControlText = L"Show output";
        config.pButtons = buttons.data();
        config.cButtons = (UINT)buttons.size();
        config.nDefaultButton = buttons[0].nButtonID;
        config.cxWidth = 320;
        config.pfCallback = callback;
        config.lpCallbackData = (LONG_PTR)this;
        LOG("recovery: shown reason: %s", r.reason.c_str());
        int pressed = kQuit;
        if (FAILED(TaskDialogIndirect(&config, &pressed, nullptr, nullptr))) {
            LOG("recovery: the dialog could not be shown");
            pressed = r.automation == Choice::Retry ? kRetry : r.automation == Choice::Return ? kReturn : kQuit;
        }
        Choice choice = pressed == kReturn ? Choice::Return
                        : pressed == kReinstall ? Choice::Reinstall
                        : pressed == kRetry ? Choice::Retry
                        : pressed == kRepair ? Choice::Repair
                                            : Choice::Quit;
        if (choice == Choice::Return && !r.hasKnownGood) choice = Choice::Reinstall;
        LOG("recovery: chose %s", choiceName(choice));
        return choice;
    }
};

class DialogUi : public Ui {
public:
    Choice idle() override { return Choice::Retry; }
    void starting(const string &status, double, double, bool show) override {
        status_ = status;
        if (show && !quietKeepsWindow("progress")) gProgress.show(status);
    }
    void running() override { gProgress.hide(); }
    void setupWait(SetupWait waiting) override {
        if (quietKeepsWindow("a setup wait")) return;
        gProgress.show(waiting == SetupWait::None ? status_ : setupWaitText(waiting));
    }
private:
    string status_;
public:
    void standBy(bool on) override {
        if (on) gProgress.hide();
    }
    Choice failed(const Recovery &recovery) override {
        gProgress.hide();
        RecoveryDialog dialog{recovery};
        return dialog.present();
    }
    Choice changed(const OutsideChanges &changes, bool hasKnownGood) override {
        gProgress.hide();
        enum { kAccept = 101, kSafe = 102 };
        string names;
        for (size_t i = 0; i < changes.files.size() && i < 8; i++) names += (i ? "\n" : "") + changes.files[i].path;
        if (changes.files.size() > 8) names += format("\n…and %zu more", changes.files.size() - 8);
        wstring content = wide("If you or an app you trust made these changes, start Stella as usual.");
        wstring details = wide(names.empty() ? string("(No file list.)") : names);
        TASKDIALOG_BUTTON buttons[] = {
            {kAccept, L"Start Stella anyway"},
            {kSafe, hasKnownGood ? L"Restore last working version" : L"Quit"},
        };
        TASKDIALOGCONFIG config;
        ZeroMemory(&config, sizeof(config));
        config.cbSize = sizeof(config);
        config.hInstance = GetModuleHandleW(nullptr);
        config.dwFlags = TDF_EXPANDED_BY_DEFAULT | TDF_ALLOW_DIALOG_CANCELLATION;
        config.pszWindowTitle = L"Stella";
        config.pszMainInstruction = L"Some of Stella\u2019s files were changed outside Stella";
        config.pszContent = content.c_str();
        config.pszExpandedInformation = details.c_str();
        config.pszExpandedControlText = L"Hide files";
        config.pszCollapsedControlText = L"Show files";
        config.pButtons = buttons;
        config.cButtons = 2;
        config.nDefaultButton = kAccept;
        config.cxWidth = 320;
        config.pfCallback = [](HWND hwnd, UINT msg, WPARAM, LPARAM, LONG_PTR) -> HRESULT {
            if (msg == TDN_CREATED && quietKeepsWindow("changed files")) ShowWindow(hwnd, SW_SHOWMINNOACTIVE);
            return S_OK;
        };
        int pressed = IDCANCEL;
        if (O.selfTest || FAILED(TaskDialogIndirect(&config, &pressed, nullptr, nullptr))) pressed = IDCANCEL;
        if (pressed == kAccept) return Choice::Accept;
        if (pressed == kSafe && hasKnownGood) return Choice::Return;
        return Choice::Quit;
    }
};

static bool systemUsesDarkTheme() {
    DWORD light = 1, size = sizeof(light);
    RegGetValueW(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize", L"AppsUseLightTheme",
                 RRF_RT_REG_DWORD, nullptr, &light, &size);
    return light == 0;
}

static const wchar_t *kWindowClass = L"StellaLauncherWindow";
static const wchar_t *kRootProperty = L"StellaLauncherRoot";
static const ULONG_PTR kOpenUrlCopyData = 0x53544c4b;


static ULONG_PTR rootTag() {
    uint32_t h = 2166136261u;
    for (wchar_t c : P.root) {
        h ^= (uint32_t)towlower(c);
        h *= 16777619u;
    }
    return h | 1;
}

enum : UINT {
    WM_UI_RENDER = WM_APP + 1,
    WM_UI_VISIBLE,
    WM_UI_SETTINGS,
    WM_UI_CAPTURE,
    WM_UI_DONE,
    WM_UI_ACTIVATE,
    WM_UI_HOLD_SHOW,
    WM_UI_HOLD_HIDE,
    WM_UI_HOLD_INCOMING,
};

template <typename T> static void releaseCom(T *&p) {
    if (p) p->Release();
    p = nullptr;
}

// The faces in launcher/common/fonts (RCDATA in stella-launcher.rc) and their
// DirectWrite text formats. Without IDWriteFactory5 (before Windows 10 1703)
// the text is Segoe UI at the same weights.
class LauncherFonts {
public:
    bool init(IDWriteFactory *factory) {
        factory_ = factory;
        static const wchar_t *const kResources[] = {L"FONT_DISPLAY_600", L"FONT_TEXT_400", L"FONT_TEXT_500", L"FONT_TEXT_600",
                                                    L"FONT_TEXT_650"};
        IDWriteFactory5 *factory5 = nullptr;
        IDWriteFontSetBuilder1 *builder = nullptr;
        IDWriteFontSet *set = nullptr;
        bool ok = SUCCEEDED(factory->QueryInterface(__uuidof(IDWriteFactory5), (void **)&factory5)) &&
                  SUCCEEDED(factory5->CreateInMemoryFontFileLoader(&loader_)) && SUCCEEDED(factory->RegisterFontFileLoader(loader_)) &&
                  SUCCEEDED(factory5->CreateFontSetBuilder(&builder));
        for (size_t i = 0; ok && i < sizeof(kResources) / sizeof(kResources[0]); i++) {
            HRSRC res = FindResourceW(nullptr, kResources[i], RT_RCDATA);
            HGLOBAL data = res ? LoadResource(nullptr, res) : nullptr;
            IDWriteFontFile *file = nullptr;
            ok = data && SUCCEEDED(loader_->CreateInMemoryFontFileReference(factory, LockResource(data), SizeofResource(nullptr, res),
                                                                             nullptr, &file)) &&
                 SUCCEEDED(builder->AddFontFile(file));
            releaseCom(file);
        }
        ok = ok && SUCCEEDED(builder->CreateFontSet(&set)) && SUCCEEDED(factory5->CreateFontCollectionFromFontSet(set, &collection_));
        releaseCom(set);
        releaseCom(builder);
        releaseCom(factory5);
        if (!ok) {
            LOG("ui: the embedded fonts did not load; using Segoe UI");
            releaseCom(collection_);
        }
        factory->CreateTypography(&tabular_);
        if (tabular_) tabular_->AddFontFeature({DWRITE_FONT_FEATURE_TAG_TABULAR_FIGURES, 1});
        return true;
    }

    IDWriteTextLayout *layout(const LuiTextStyle &style, const char *text, int len) {
        IDWriteTextFormat *format = textFormat(style);
        if (!format) return nullptr;
        wstring w = wide(string(text ? text : "", text && len > 0 ? (size_t)len : 0));
        IDWriteTextLayout *layout = nullptr;
        if (FAILED(factory_->CreateTextLayout(w.c_str(), (UINT32)w.size(), format, 100000.0f, 1000.0f, &layout))) return nullptr;
        DWRITE_TEXT_RANGE all = {0, (UINT32)w.size()};
        if (style.tracking != 0) {
            IDWriteTextLayout1 *layout1 = nullptr;
            if (SUCCEEDED(layout->QueryInterface(__uuidof(IDWriteTextLayout1), (void **)&layout1))) {
                layout1->SetCharacterSpacing(0, style.tracking, 0, all);
                layout1->Release();
            }
        }
        if (style.tabular && tabular_) layout->SetTypography(tabular_, all);
        return layout;
    }

    void metrics(LuiFont font, float &ascent, float &descent) {
        auto found = metrics_.find(font);
        if (found == metrics_.end()) {
            float a = 0.9f, d = 0.25f;
            IDWriteFontCollection *collection = nullptr;
            if (collection_ && font != LUI_FONT_MONO) {
                collection = collection_;
                collection->AddRef();
            } else {
                factory_->GetSystemFontCollection(&collection);
            }
            UINT32 index = 0;
            BOOL present = FALSE;
            IDWriteFontFamily *family = nullptr;
            IDWriteFont *face = nullptr;
            if (collection && SUCCEEDED(collection->FindFamilyName(familyName(font), &index, &present)) && present &&
                SUCCEEDED(collection->GetFontFamily(index, &family)) &&
                SUCCEEDED(family->GetFirstMatchingFont(weight(font), DWRITE_FONT_STRETCH_NORMAL, DWRITE_FONT_STYLE_NORMAL, &face))) {
                DWRITE_FONT_METRICS m;
                face->GetMetrics(&m);
                a = (float)m.ascent / m.designUnitsPerEm;
                d = (float)m.descent / m.designUnitsPerEm;
            }
            releaseCom(face);
            releaseCom(family);
            releaseCom(collection);
            found = metrics_.emplace(font, std::make_pair(a, d)).first;
        }
        ascent = found->second.first;
        descent = found->second.second;
    }

private:
    IDWriteFactory *factory_ = nullptr;
    IDWriteInMemoryFontFileLoader *loader_ = nullptr;
    IDWriteFontCollection1 *collection_ = nullptr;
    IDWriteTypography *tabular_ = nullptr;
    std::map<std::pair<int, int>, IDWriteTextFormat *> formats_;
    std::map<int, std::pair<float, float>> metrics_;

    const wchar_t *familyName(LuiFont font) const {
        static const wchar_t *const kEmbedded[] = {L"Stella Display", L"Stella Text 400", L"Stella Text 500", L"Stella Text 600",
                                                   L"Stella Text 650"};
        if (font == LUI_FONT_MONO) return L"Consolas";
        return collection_ ? kEmbedded[font] : L"Segoe UI";
    }

    DWRITE_FONT_WEIGHT weight(LuiFont font) const {
        if (collection_ && font != LUI_FONT_MONO) return DWRITE_FONT_WEIGHT_NORMAL;
        switch (font) {
        case LUI_FONT_DISPLAY: return DWRITE_FONT_WEIGHT_SEMI_BOLD;
        case LUI_FONT_TEXT_500: return DWRITE_FONT_WEIGHT_MEDIUM;
        case LUI_FONT_TEXT_600: return DWRITE_FONT_WEIGHT_SEMI_BOLD;
        case LUI_FONT_TEXT_650: return (DWRITE_FONT_WEIGHT)650;
        default: return DWRITE_FONT_WEIGHT_NORMAL;
        }
    }

    IDWriteTextFormat *textFormat(const LuiTextStyle &style) {
        auto key = std::make_pair((int)style.font, (int)(style.size * 100 + 0.5f));
        auto found = formats_.find(key);
        if (found != formats_.end()) return found->second;
        IDWriteTextFormat *format = nullptr;
        IDWriteFontCollection *collection = style.font == LUI_FONT_MONO ? nullptr : collection_;
        if (FAILED(factory_->CreateTextFormat(familyName(style.font), collection, weight(style.font), DWRITE_FONT_STYLE_NORMAL,
                                              DWRITE_FONT_STRETCH_NORMAL, style.size, L"en-us", &format)))
            return nullptr;
        format->SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP);
        formats_[key] = format;
        return format;
    }
};

// Use the outgoing process's HWND for physical pixels and z-order. Its reported
// bounds are in points, whose origin is not a physical desktop origin on mixed-DPI
// monitors. The reported size identifies the primary window if other views are open.
struct HoldTarget {
    HWND window = nullptr;
    HWND above = nullptr;
    RECT pixels = {};
    UINT dpi = 96;
    DWORD affinity = WDA_NONE;
    bool square = false;

    static HoldTarget find(DWORD process, const UpdateHold &hold) {
        struct Search { DWORD process; const UpdateHold &hold; HoldTarget best; double distance; };
        Search search{process, hold, {}, HUGE_VAL};
        EnumWindows([](HWND window, LPARAM param) -> BOOL {
            auto &s = *reinterpret_cast<Search *>(param);
            DWORD pid = 0, cloaked = 0;
            GetWindowThreadProcessId(window, &pid);
            if (pid != s.process || !IsWindowVisible(window) || IsIconic(window) || GetWindow(window, GW_OWNER) ||
                (GetWindowLongPtrW(window, GWL_EXSTYLE) & WS_EX_TOOLWINDOW)) return TRUE;
            if (SUCCEEDED(DwmGetWindowAttribute(window, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && cloaked) return TRUE;
            RECT rect;
            if (!GetClientRect(window, &rect)) return TRUE;
            const int w = rect.right - rect.left, h = rect.bottom - rect.top;
            const UINT dpi = GetDpiForWindow(window);
            if (!dpi || w < 64 || h < 64 || w > 16384 || h > 16384 || (int64_t)w * h > 32 * 1024 * 1024) return TRUE;
            const double distance = std::abs(w * 96.0 / dpi - s.hold.width) + std::abs(h * 96.0 / dpi - s.hold.height);
            if (distance >= s.distance) return TRUE;
            POINT origin = {0, 0};
            if (!ClientToScreen(window, &origin)) return TRUE;
            s.distance = distance;
            s.best = {window, GetWindow(window, GW_HWNDPREV), {origin.x, origin.y, origin.x + w, origin.y + h}, dpi};
            GetWindowDisplayAffinity(window, &s.best.affinity);
            MONITORINFO monitor = {};
            monitor.cbSize = sizeof(monitor);
            s.best.square = IsZoomed(window) ||
                (GetMonitorInfoW(MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST), &monitor) &&
                 (EqualRect(&s.best.pixels, &monitor.rcMonitor) || EqualRect(&s.best.pixels, &monitor.rcWork)));
            return TRUE;
        }, reinterpret_cast<LPARAM>(&search));
        return search.best;
    }
};

class HoldWindow {
public:
    bool show(const UpdateHold &hold, const HoldTarget &at, DWORD pid, ID2D1Factory *d2d, LauncherFonts &fonts) {
        close();
        HINSTANCE module = GetModuleHandleW(nullptr);
        const wchar_t *name = L"StellaLauncherUpdateHold";
        WNDCLASSW wc = {};
        wc.hInstance = module;
        wc.lpfnWndProc = DefWindowProcW;
        wc.lpszClassName = name;
        if (!RegisterClassW(&wc) && GetLastError() != ERROR_CLASS_ALREADY_EXISTS) return false;
        const int w = at.pixels.right - at.pixels.left, h = at.pixels.bottom - at.pixels.top;
        window_ = CreateWindowExW(WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
                                  name, L"Updating Stella", WS_POPUP, at.pixels.left, at.pixels.top, w, h,
                                  nullptr, nullptr, module, nullptr);
        if (!window_) return false;
        // As in the old window, don't make its captured page visible to capture when that window was protected.
        if (at.affinity != WDA_NONE && !SetWindowDisplayAffinity(window_, at.affinity)) { close(); return false; }
        if (!draw(hold, at, d2d, fonts, w, h)) { close(); return false; }
        // Closing the foreground HWND raises the next activatable window, even over a hold
        // inserted directly behind it. Cover that automatic handoff only for foreground Stella;
        // a background update stays behind the app in front, and neither hold takes focus.
        DWORD front = 0;
        GetWindowThreadProcessId(GetForegroundWindow(), &front);
        covering_ = front == pid;
        outgoing_ = pid;
        HWND above = covering_ ? HWND_TOPMOST
                     : IsWindow(at.window) ? at.window : IsWindow(at.above) ? at.above : GetForegroundWindow();
        if (!SetWindowPos(window_, above ? above : HWND_TOP, 0, 0, 0, 0,
                          SWP_SHOWWINDOW | SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)) { close(); return false; }
        LASTINPUTINFO input = {sizeof(input), 0};
        if (GetLastInputInfo(&input)) lastInput_ = input.dwTime;
        GetCursorPos(&cursor_);
        return true;
    }

    void incoming(DWORD pid) { if (window_) incoming_ = pid; }
    bool covering() const { return covering_; }

    // Windows' automatic focus handoff doesn't count as input. If the person starts using another
    // foreground window, drop the topmost cover. Hovering or moving the mouse alone isn't a switch.
    bool anotherAppInUse() {
        if (!covering_) return false;
        DWORD front = 0;
        GetWindowThreadProcessId(GetForegroundWindow(), &front);
        LASTINPUTINFO input = {sizeof(input), 0};
        POINT cursor = cursor_;
        GetCursorPos(&cursor);
        const bool moved = cursor.x != cursor_.x || cursor.y != cursor_.y;
        cursor_ = cursor;
        if (!GetLastInputInfo(&input) || input.dwTime == lastInput_) return false;
        lastInput_ = input.dwTime;
        return front && front != outgoing_ && front != incoming_ &&
            (!moved || ((GetAsyncKeyState(VK_LBUTTON) | GetAsyncKeyState(VK_RBUTTON) | GetAsyncKeyState(VK_MBUTTON)) & 0x8000));
    }

    bool close() {
        if (!window_) return false;
        DestroyWindow(window_);
        window_ = nullptr;
        covering_ = false;
        outgoing_ = incoming_ = 0;
        return true;
    }

private:
    HWND window_ = nullptr;
    bool covering_ = false;
    DWORD outgoing_ = 0, incoming_ = 0, lastInput_ = 0;
    POINT cursor_ = {};

    static ID2D1Bitmap *bitmap(IWICImagingFactory *wic, ID2D1RenderTarget *render, const wstring &file) {
        if (file.empty() || PathIsRelativeW(file.c_str()) || PathIsUNCW(file.c_str())) return nullptr;
        IWICBitmapDecoder *decoder = nullptr;
        IWICBitmapFrameDecode *frame = nullptr;
        IWICFormatConverter *pixels = nullptr;
        ID2D1Bitmap *image = nullptr;
        UINT w = 0, h = 0;
        if (SUCCEEDED(wic->CreateDecoderFromFilename(file.c_str(), nullptr, GENERIC_READ, WICDecodeMetadataCacheOnLoad, &decoder)) &&
            SUCCEEDED(decoder->GetFrame(0, &frame)) && SUCCEEDED(frame->GetSize(&w, &h)) && w && h &&
            w <= 16384 && h <= 16384 && (uint64_t)w * h <= 48 * 1024 * 1024 && SUCCEEDED(wic->CreateFormatConverter(&pixels)) &&
            SUCCEEDED(pixels->Initialize(frame, GUID_WICPixelFormat32bppPBGRA, WICBitmapDitherTypeNone, nullptr, 0,
                                         WICBitmapPaletteTypeMedianCut)))
            render->CreateBitmapFromWicBitmap(pixels, D2D1::BitmapProperties(D2D1::PixelFormat(), 96, 96), &image);
        releaseCom(pixels);
        releaseCom(frame);
        releaseCom(decoder);
        return image;
    }

    bool draw(const UpdateHold &hold, const HoldTarget &at, ID2D1Factory *d2d, LauncherFonts &fonts, int w, int h) {
        BITMAPINFO info = {};
        info.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
        info.bmiHeader.biWidth = w;
        info.bmiHeader.biHeight = -h;
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        info.bmiHeader.biCompression = BI_RGB;
        HDC dc = CreateCompatibleDC(nullptr);
        if (!dc) return false;
        void *bits = nullptr;
        HBITMAP surface = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &bits, nullptr, 0);
        if (!surface) { DeleteDC(dc); return false; }
        HGDIOBJ old = SelectObject(dc, surface);
        ID2D1DCRenderTarget *render = nullptr;
        IWICImagingFactory *wic = nullptr;
        ID2D1Bitmap *picture = nullptr;
        const RECT pixels = {0, 0, w, h};
        const auto area = D2D1::RectF(0, 0, (float)w, (float)h);
        const float scale = at.dpi / 96.0f;
        const auto props = D2D1::RenderTargetProperties(D2D1_RENDER_TARGET_TYPE_SOFTWARE,
            D2D1::PixelFormat(DXGI_FORMAT_B8G8R8A8_UNORM, D2D1_ALPHA_MODE_PREMULTIPLIED), 96, 96);
        bool ok = SUCCEEDED(d2d->CreateDCRenderTarget(&props, &render)) && SUCCEEDED(render->BindDC(dc, &pixels)) &&
                  SUCCEEDED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
                                             IID_IWICImagingFactory, (void **)&wic)) &&
                  (picture = bitmap(wic, render, hold.image));
        if (ok) {
            ID2D1RoundedRectangleGeometry *clip = nullptr;
            ID2D1Layer *layer = nullptr;
            const float radius = 10 * scale;
            const bool rounded = !at.square &&
                SUCCEEDED(d2d->CreateRoundedRectangleGeometry(D2D1::RoundedRect(area, radius, radius), &clip)) &&
                SUCCEEDED(render->CreateLayer(&layer));
            auto mark = bitmap(wic, render, hold.mark);
            render->BeginDraw();
            render->SetTextAntialiasMode(D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE);
            render->Clear(D2D1::ColorF(0, 0, 0, 0));
            if (rounded) render->PushLayer(D2D1::LayerParameters(area, clip), layer);
            render->DrawBitmap(picture, area);
            const float size = 34 * scale, gap = 12 * scale, line = 18 * scale;
            const float y = (h - (mark ? size + gap : 0) - line) / 2;
            if (mark) render->DrawBitmap(mark, D2D1::RectF((w - size) / 2, y, (w + size) / 2, y + size));
            auto layout = fonts.layout({LUI_FONT_TEXT_600, 13 * scale, 0, 0}, hold.label.c_str(), (int)hold.label.size());
            ID2D1SolidColorBrush *text = nullptr;
            if (layout && SUCCEEDED(render->CreateSolidColorBrush(D2D1::ColorF(hold.dark ? 0xf5f5f7 : 0x1d1d1f), &text))) {
                layout->SetMaxWidth((float)w);
                layout->SetTextAlignment(DWRITE_TEXT_ALIGNMENT_CENTER);
                layout->SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP);
                render->DrawTextLayout(D2D1::Point2F(0, y + (mark ? size + gap : 0)), layout, text,
                                       D2D1_DRAW_TEXT_OPTIONS_CLIP);
            }
            if (rounded) render->PopLayer();
            ok = SUCCEEDED(render->EndDraw());
            releaseCom(text);
            releaseCom(layout);
            releaseCom(mark);
            releaseCom(layer);
            releaseCom(clip);
        }
        if (ok) {
            POINT destination = {at.pixels.left, at.pixels.top}, source = {};
            SIZE size = {w, h};
            BLENDFUNCTION blend = {AC_SRC_OVER, 0, 255, AC_SRC_ALPHA};
            ok = UpdateLayeredWindow(window_, nullptr, &destination, &size, dc, &source, 0, &blend, ULW_ALPHA) != 0;
        }
        releaseCom(picture);
        releaseCom(wic);
        releaseCom(render);
        SelectObject(dc, old);
        DeleteObject(surface);
        DeleteDC(dc);
        return ok;
    }
};

class NativeUi : public Ui {
public:
    bool create() {
        if (FAILED(D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, __uuidof(ID2D1Factory), nullptr, (void **)&d2d_)) ||
            FAILED(DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED, __uuidof(IDWriteFactory), (IUnknown **)&dwrite_))) {
            LOG("ui: Direct2D is unavailable; using the TaskDialog fallback");
            return false;
        }
        fonts_.init(dwrite_);
        D2D1_STROKE_STYLE_PROPERTIES round = D2D1::StrokeStyleProperties(D2D1_CAP_STYLE_ROUND, D2D1_CAP_STYLE_ROUND,
                                                                         D2D1_CAP_STYLE_ROUND, D2D1_LINE_JOIN_ROUND);
        d2d_->CreateStrokeStyle(round, nullptr, 0, &roundStroke_);
        lui_ = lui_new(LUI_WINDOWS);

        HINSTANCE instance = GetModuleHandleW(nullptr);
        WNDCLASSEXW wc;
        ZeroMemory(&wc, sizeof(wc));
        wc.cbSize = sizeof(wc);
        wc.lpfnWndProc = windowProc;
        wc.hInstance = instance;
        wc.hIcon = LoadIconW(instance, MAKEINTRESOURCEW(1));
        wc.hIconSm = (HICON)LoadImageW(instance, MAKEINTRESOURCEW(1), IMAGE_ICON, GetSystemMetrics(SM_CXSMICON),
                                       GetSystemMetrics(SM_CYSMICON), 0);
        wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
        wc.lpszClassName = kWindowClass;
        RegisterClassExW(&wc);

        POINT cursor = {0, 0};
        GetCursorPos(&cursor);
        MONITORINFO monitor;
        monitor.cbSize = sizeof(monitor);
        GetMonitorInfoW(MonitorFromPoint(cursor, MONITOR_DEFAULTTOPRIMARY), &monitor);
        const RECT &work = monitor.rcWork;
        DWORD style = WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX;
        hwnd_ = CreateWindowExW(0, kWindowClass, L"Stella", style, work.left, work.top, LUI_WIDTH, LUI_HEIGHT, nullptr, nullptr,
                                instance, this);
        if (!hwnd_) {
            LOG("ui: could not create the window (error %lu); using the TaskDialog fallback", GetLastError());
            return false;
        }
        SetPropW(hwnd_, kRootProperty, (HANDLE)rootTag());
        UINT dpi = GetDpiForWindow(hwnd_);
        RECT rc = {0, 0, MulDiv(LUI_WIDTH, dpi, 96), MulDiv(LUI_HEIGHT, dpi, 96)};
        AdjustWindowRectExForDpi(&rc, style, FALSE, 0, dpi);
        int w = rc.right - rc.left, h = rc.bottom - rc.top;
        SetWindowPos(hwnd_, nullptr, (work.left + work.right - w) / 2, (work.top + work.bottom - h) / 2, w, h,
                     SWP_NOZORDER | SWP_NOACTIVATE);
        applyTheme();
        wstring webview = P.root + L"\\webview";
        if (exists(webview)) removeTree(webview);
        render();
        return true;
    }

    int run(int (*work)()) {
        int code = 1;
        std::thread worker([&]() {
            CoInitializeEx(nullptr, COINIT_MULTITHREADED);
            code = work();
            CoUninitialize();
            PostMessageW(hwnd_, WM_UI_DONE, 0, 0);
        });
        MSG msg;
        while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        worker.join();
        return code;
    }

    Choice idle() override {
        update([&]() {
            phase_ = "idle";
            status_.clear();
            command_ = Choice::None;
        });
        setVisible(true);
        if (!O.selfTest) return waitCommand();
        pause(1);
        capture(L"home.png");
        LOG("ui: self-test presses Start");
        update([&]() {
            phase_ = "starting";
            status_ = "Starting Stella…";
            progress_ = 0;
            progressTo_ = 0.05;
        });
        return Choice::Retry;
    }

    void starting(const string &status, double from, double to, bool show) override {
        update([&]() {
            phase_ = "starting";
            status_ = status;
            progress_ = from;
            progressTo_ = to;
        });
        if (show && !quietKeepsWindow("progress")) setVisible(true);
        bool captureNow;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            captureNow = !O.captureDir.empty() && wantVisible_ && !startingCaptured_;
            if (captureNow) startingCaptured_ = true;
        }
        if (captureNow) {
            pause(0.5);
            capture(L"starting.png");
        }
    }

    void showHold(UpdateHold hold, DWORD childPid) override {
        HoldTarget target = HoldTarget::find(childPid, hold);
        if (!target.window) return;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            pendingHold_.reset(new PendingHold{std::move(hold), target, childPid});
        }
        PostMessageW(hwnd_, WM_UI_HOLD_SHOW, 0, 0);
    }

    void hideHold(bool painted) override { PostMessageW(hwnd_, WM_UI_HOLD_HIDE, painted, 0); }
    void holdIncoming(DWORD pid) override { PostMessageW(hwnd_, WM_UI_HOLD_INCOMING, pid, 0); }

    void setupWait(SetupWait waiting) override {
        update([&] { setupWait_ = waiting; });
        if (waiting != SetupWait::None && !quietKeepsWindow("a setup wait")) setVisible(true);
    }

    void running() override {
        bool tour;
        update([&]() {
            phase_ = "running";
            status_.clear();
            tour = O.selfTest && !toured_;
            toured_ = true;
        });
        if (tour) {
            PostMessageW(hwnd_, WM_UI_ACTIVATE, 0, 0);
            pause(0.7);
            capture(L"running.png");
            PostMessageW(hwnd_, WM_UI_SETTINGS, 1, 0);
            pause(0.5);
            capture(L"settings.png");
            PostMessageW(hwnd_, WM_UI_SETTINGS, 0, 0);
        }
        setVisible(false);
    }

    Choice failed(const Recovery &r) override {
        update([&]() {
            phase_ = "failed";
            reason_ = r.reason;
            output_ = r.output;
            title_ = r.title;
            canRepair_ = r.canRepair;
            hasKnownGood_ = r.hasKnownGood;
            offerRecovery_ = r.offerRecovery;
            undoBesideRetry_ = r.undoBesideRetry && r.hasKnownGood;
            command_ = Choice::None;
        });
        setVisible(true);
        LOG("recovery: shown reason: %s", r.reason.c_str());
        ULONGLONG shown = GetTickCount64();
        Choice choice;
        if (!r.capturePath.empty()) {
            pause(0.7);
            capture(r.capturePath);
        }
        if (r.automation != Choice::None) {
            double waited = (GetTickCount64() - shown) / 1000.0;
            if (waited < r.automationDelay) pause(r.automationDelay - waited);
            LOG("recovery: self-test clicks %s", choiceName(r.automation));
            choice = r.automation;
        } else {
            choice = waitCommand();
        }
        if (choice == Choice::Return && !r.hasKnownGood) choice = Choice::Reinstall;
        LOG("recovery: chose %s", choiceName(choice));
        return choice;
    }

    Choice changed(const OutsideChanges &changes, bool hasKnownGood) override {
        update([&]() {
            phase_ = "changed";
            reason_.clear();
            title_.clear();
            canRepair_ = false;
            changes_ = changes.files;
            hasKnownGood_ = hasKnownGood;
            command_ = Choice::None;
        });
        setVisible(true);
        if (!O.selfTest) return waitCommand();
        pause(0.7);
        if (!O.captureDir.empty()) capture(O.captureDir + L"\\changes.png");
        LOG("launcher: self-test found files changed outside Stella");
        return Choice::Quit;
    }

    void installInfo(const string &version, bool hasKnownGood) override {
        update([&]() {
            version_ = version;
            hasKnownGood_ = hasKnownGood;
        });
    }

    // 2: the launcher's own reveal (Stella didn't come forward), which a quiet restart skips.
    void reveal() override { PostMessageW(hwnd_, WM_UI_ACTIVATE, 2, 0); }

    void standBy(bool on) override {
        if (on) {
            RemovePropW(hwnd_, kRootProperty);
            setVisible(false);
        } else {
            SetPropW(hwnd_, kRootProperty, (HANDLE)rootTag());
        }
    }

private:
    enum { kFrameTimer = 1 };

    HWND hwnd_ = nullptr;
    HBRUSH background_ = nullptr;
    COLORREF backgroundColor_ = 0;
    ID2D1Factory *d2d_ = nullptr;
    IDWriteFactory *dwrite_ = nullptr;
    ID2D1HwndRenderTarget *target_ = nullptr;
    ID2D1StrokeStyle *roundStroke_ = nullptr;
    LauncherFonts fonts_;
    struct PendingHold { UpdateHold data; HoldTarget target; DWORD pid; };
    std::unique_ptr<PendingHold> pendingHold_;
    HoldWindow hold_;
    static constexpr UINT_PTR kHoldDeadlineTimer = 2;
    ULONGLONG holdDeadline_ = 0;
    Lui *lui_ = nullptr;
    bool animating_ = false, tracking_ = false;

    std::mutex mutex_;
    std::condition_variable cond_;
    string phase_ = "idle", status_, reason_, version_, title_;
    bool canRepair_ = false;
    bool offerRecovery_ = true, undoBesideRetry_ = false;
    double progress_ = 0, progressTo_ = 0;
    vector<string> output_;
    vector<OutsideChanges::File> changes_;
    bool hasKnownGood_ = false, wantVisible_ = false;
    bool startingCaptured_ = false, toured_ = false;
    SetupWait setupWait_ = SetupWait::None;
    Choice command_ = Choice::None;
    int captureRequests_ = 0, capturesDone_ = 0;

    struct Canvas {
        NativeUi *ui;
        ID2D1RenderTarget *rt;
        ID2D1SolidColorBrush *brush;
    };

    void update(const std::function<void()> &change) {
        {
            std::lock_guard<std::mutex> lock(mutex_);
            change();
        }
        PostMessageW(hwnd_, WM_UI_RENDER, 0, 0);
    }

    void setVisible(bool visible) {
        {
            std::lock_guard<std::mutex> lock(mutex_);
            wantVisible_ = visible;
        }
        PostMessageW(hwnd_, WM_UI_VISIBLE, 0, 0);
    }

    static void pause(double seconds) { Sleep((DWORD)(seconds * 1000)); }

    void capture(const wstring &name) {
        if (O.captureDir.empty()) return;
        wstring path = name.find(L'\\') == wstring::npos ? O.captureDir + L"\\" + name : name;
        std::unique_lock<std::mutex> lock(mutex_);
        int id = ++captureRequests_;
        PostMessageW(hwnd_, WM_UI_CAPTURE, (WPARAM)id, (LPARAM) new wstring(path));
        if (!cond_.wait_for(lock, std::chrono::seconds(10), [&]() { return capturesDone_ >= id; }))
            LOG("ui: capture of %s timed out", utf8(path).c_str());
    }

    Choice waitCommand() {
        Choice choice;
        {
            std::unique_lock<std::mutex> lock(mutex_);
            cond_.wait(lock, [&]() { return command_ != Choice::None; });
            choice = command_;
            command_ = Choice::None;
            if (choice != Choice::Quit) {
                phase_ = "starting";
                status_ = choice == Choice::Return      ? "Restoring the last working version…"
                          : choice == Choice::Reinstall ? "Reinstalling Stella…"
                          : choice == Choice::Repair    ? "Repairing Stella…"
                                                        : "Starting Stella…";
                progress_ = choice == Choice::Repair ? 0.02 : 0;
                progressTo_ = choice == Choice::Repair ? 0.9 : 0.05;
            }
        }
        PostMessageW(hwnd_, WM_UI_RENDER, 0, 0);
        return choice;
    }

    static double now() {
        static LARGE_INTEGER frequency = []() {
            LARGE_INTEGER f;
            QueryPerformanceFrequency(&f);
            return f;
        }();
        LARGE_INTEGER count;
        QueryPerformanceCounter(&count);
        return (double)count.QuadPart / (double)frequency.QuadPart;
    }

    float points(int px) const { return px * 96.0f / (float)GetDpiForWindow(hwnd_); }

    static LRESULT CALLBACK windowProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
        if (msg == WM_NCCREATE)
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, (LONG_PTR)((CREATESTRUCTW *)lParam)->lpCreateParams);
        auto self = (NativeUi *)GetWindowLongPtrW(hwnd, GWLP_USERDATA);
        return self ? self->handle(hwnd, msg, wParam, lParam) : DefWindowProcW(hwnd, msg, wParam, lParam);
    }

    void closeHold(const char *why) {
        KillTimer(hwnd_, kHoldDeadlineTimer);
        holdDeadline_ = 0;
        if (hold_.close()) LOG("ui: update hold closed (%s)", why);
    }

    LRESULT handle(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
        switch (msg) {
        case WM_PAINT: {
            PAINTSTRUCT ps;
            BeginPaint(hwnd, &ps);
            paintWindow();
            EndPaint(hwnd, &ps);
            return 0;
        }
        case WM_SIZE:
            if (target_) target_->Resize(D2D1::SizeU(LOWORD(lParam), HIWORD(lParam)));
            return 0;
        case WM_DPICHANGED: {
            const RECT *r = (const RECT *)lParam;
            if (target_) target_->SetDpi((float)HIWORD(wParam), (float)HIWORD(wParam));
            SetWindowPos(hwnd, nullptr, r->left, r->top, r->right - r->left, r->bottom - r->top, SWP_NOZORDER | SWP_NOACTIVATE);
            InvalidateRect(hwnd, nullptr, FALSE);
            return 0;
        }
        case WM_ERASEBKGND: {
            if (target_) return 1;
            RECT rc;
            GetClientRect(hwnd, &rc);
            FillRect((HDC)wParam, &rc, background_);
            return 1;
        }
        case WM_SETTINGCHANGE:
            if (lParam && !wcscmp((const wchar_t *)lParam, L"ImmersiveColorSet")) applyTheme();
            break;
        case WM_CLOSE:
            closeRequested();
            return 0;
        case WM_TIMER:
            if (wParam == kFrameTimer) {
                if (IsWindowVisible(hwnd)) InvalidateRect(hwnd, nullptr, FALSE);
                else stopAnimating();
            } else if (wParam == kHoldDeadlineTimer && holdDeadline_) {
                if (GetTickCount64() >= holdDeadline_) closeHold("deadline");
                else if (hold_.anotherAppInUse()) closeHold("using another app");
            }
            return 0;
        case WM_MOUSEMOVE:
            if (!tracking_) {
                TRACKMOUSEEVENT track = {sizeof(track), TME_LEAVE, hwnd, 0};
                tracking_ = TrackMouseEvent(&track) != 0;
            }
            lui_pointer_move(lui_, points(GET_X_LPARAM(lParam)), points(GET_Y_LPARAM(lParam)), now());
            afterInput();
            return 0;
        case WM_MOUSELEAVE:
            tracking_ = false;
            lui_pointer_leave(lui_, now());
            afterInput();
            return 0;
        case WM_LBUTTONDOWN:
            SetFocus(hwnd);
            SetCapture(hwnd);
            lui_pointer_down(lui_, points(GET_X_LPARAM(lParam)), points(GET_Y_LPARAM(lParam)), now());
            afterInput();
            return 0;
        case WM_LBUTTONUP:
            ReleaseCapture();
            lui_pointer_up(lui_, points(GET_X_LPARAM(lParam)), points(GET_Y_LPARAM(lParam)), now());
            afterInput();
            return 0;
        case WM_MOUSEWHEEL: {
            POINT p = {GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)};
            ScreenToClient(hwnd, &p);
            UINT lines = 3;
            SystemParametersInfoW(SPI_GETWHEELSCROLLLINES, 0, &lines, 0);
            float dy = -(float)GET_WHEEL_DELTA_WPARAM(wParam) / WHEEL_DELTA * (float)(lines == WHEEL_PAGESCROLL ? 10 : lines) * 16;
            lui_scroll(lui_, points(p.x), points(p.y), dy, now());
            afterInput();
            return 0;
        }
        case WM_KEYDOWN: {
            bool shift = GetKeyState(VK_SHIFT) < 0, ctrl = GetKeyState(VK_CONTROL) < 0;
            switch (wParam) {
            case VK_RETURN: lui_key(lui_, LUI_KEY_ENTER, shift, now()); break;
            case VK_SPACE: lui_key(lui_, LUI_KEY_SPACE, shift, now()); break;
            case VK_ESCAPE: lui_key(lui_, LUI_KEY_ESCAPE, shift, now()); break;
            case VK_TAB: lui_key(lui_, LUI_KEY_TAB, shift, now()); break;
            case 'C':
                if (!ctrl) return DefWindowProcW(hwnd, msg, wParam, lParam);
                lui_key(lui_, LUI_KEY_COPY, shift, now());
                break;
            default: return DefWindowProcW(hwnd, msg, wParam, lParam);
            }
            afterInput();
            return 0;
        }
        case WM_UI_RENDER:
            render();
            return 0;
        case WM_UI_VISIBLE:
            applyVisibility();
            return 0;
        case WM_UI_SETTINGS:
            lui_show_settings(lui_, wParam ? 1 : 0, now());
            InvalidateRect(hwnd, nullptr, FALSE);
            return 0;
        case WM_UI_CAPTURE: {
            std::unique_ptr<wstring> path((wstring *)lParam);
            capturePng(*path);
            std::lock_guard<std::mutex> lock(mutex_);
            capturesDone_ = std::max(capturesDone_, (int)wParam);
            cond_.notify_all();
            return 0;
        }
        case WM_COPYDATA: {
            auto data = (const COPYDATASTRUCT *)lParam;
            if (!data || data->dwData != kOpenUrlCopyData || !data->lpData || data->cbData > 8192 * sizeof(wchar_t))
                return FALSE;
            wstring url((const wchar_t *)data->lpData, data->cbData / sizeof(wchar_t));
            if (!isStellaLink(url)) return FALSE;
            LOG("ui: Stella was opened again with a stella:// link");
            queueOpenUrl(url);
            return TRUE;
        }
        case WM_UI_ACTIVATE: {
            bool running;
            {
                std::lock_guard<std::mutex> lock(mutex_);
                running = phase_ == "running";
            }
            if (wParam == 2) {
                if (quietKeepsWindow("Stella not coming forward")) return 0;
            } else {
                quietEnd("Stella was opened");
            }
            if (gFinishingSetup) {
                LOG("ui: Stella was opened again while its setup finishes");
                gReopened = true;
                return 0;
            }
            if (wParam == 1 && running && requestFocus()) {
                LOG("ui: Stella was opened again; bringing it forward");
                return 0;
            }
            LOG("ui: asked to show the window");
            {
                std::lock_guard<std::mutex> lock(mutex_);
                wantVisible_ = true;
            }
            applyVisibility();
            return 0;
        }
        case WM_UI_HOLD_SHOW: {
            std::unique_ptr<PendingHold> hold;
            {
                std::lock_guard<std::mutex> lock(mutex_);
                hold = std::move(pendingHold_);
            }
            if (hold) {
                closeHold("replaced");
                if (hold_.show(hold->data, hold->target, hold->pid, d2d_, fonts_)) {
                    holdDeadline_ = GetTickCount64() + 30000;
                    if (SetTimer(hwnd_, kHoldDeadlineTimer, hold_.covering() ? 60 : 30000, nullptr))
                        LOG("ui: update hold shown (%s)", hold_.covering() ? "foreground" : "background");
                    else closeHold("could not set deadline");
                } else {
                    LOG("ui: update hold could not be shown");
                }
            }
            return 0;
        }
        case WM_UI_HOLD_INCOMING:
            hold_.incoming((DWORD)wParam);
            return 0;
        case WM_UI_HOLD_HIDE:
            // `ready` means the new window has painted; let DWM present what the app submitted before dropping our frame.
            if (wParam && holdDeadline_) DwmFlush();
            closeHold(wParam ? "app painted" : "start ended");
            return 0;
        case WM_DISPLAYCHANGE:
            closeHold("display changed");
            break;
        case WM_UI_DONE:
            closeHold("launcher exited");
            stopAnimating();
            releaseCom(target_);
            DestroyWindow(hwnd);
            PostQuitMessage(0);
            return 0;
        }
        return DefWindowProcW(hwnd, msg, wParam, lParam);
    }

    static Canvas &canvas(void *ctx) { return *(Canvas *)ctx; }
    static D2D1_COLOR_F color(LuiColor c) { return D2D1::ColorF(c.r, c.g, c.b, c.a); }

    static D2D1_ROUNDED_RECT roundedRect(float x, float y, float w, float h, float radius) {
        float r = std::max(0.0f, std::min(radius, std::min(w, h) / 2));
        return D2D1::RoundedRect(D2D1::RectF(x, y, x + w, y + h), r, r);
    }

    ID2D1PathGeometry *geometry(const LuiPathOp *ops, int count, bool filled) {
        ID2D1PathGeometry *geometry = nullptr;
        ID2D1GeometrySink *sink = nullptr;
        if (FAILED(d2d_->CreatePathGeometry(&geometry)) || FAILED(geometry->Open(&sink))) {
            releaseCom(geometry);
            return nullptr;
        }
        sink->SetFillMode(D2D1_FILL_MODE_WINDING);
        bool open = false;
        D2D1_FIGURE_BEGIN begin = filled ? D2D1_FIGURE_BEGIN_FILLED : D2D1_FIGURE_BEGIN_HOLLOW;
        for (int i = 0; i < count; i++) {
            const LuiPathOp &o = ops[i];
            switch (o.verb) {
            case LUI_PATH_MOVE:
                if (open) sink->EndFigure(D2D1_FIGURE_END_OPEN);
                sink->BeginFigure(D2D1::Point2F(o.x, o.y), begin);
                open = true;
                break;
            case LUI_PATH_LINE:
                if (open) sink->AddLine(D2D1::Point2F(o.x, o.y));
                break;
            case LUI_PATH_CUBIC:
                if (open) sink->AddBezier(D2D1::BezierSegment(D2D1::Point2F(o.x1, o.y1), D2D1::Point2F(o.x2, o.y2), D2D1::Point2F(o.x, o.y)));
                break;
            case LUI_PATH_CLOSE:
                if (open) sink->EndFigure(D2D1_FIGURE_END_CLOSED);
                open = false;
                break;
            }
        }
        if (open) sink->EndFigure(D2D1_FIGURE_END_OPEN);
        sink->Close();
        sink->Release();
        return geometry;
    }

    static void pFillRect(void *ctx, float x, float y, float w, float h, float radius, LuiColor c) {
        Canvas &cv = canvas(ctx);
        if (c.a <= 0 || w <= 0 || h <= 0) return;
        cv.brush->SetColor(color(c));
        if (radius <= 0) cv.rt->FillRectangle(D2D1::RectF(x, y, x + w, y + h), cv.brush);
        else cv.rt->FillRoundedRectangle(roundedRect(x, y, w, h, radius), cv.brush);
    }

    static void pStrokeRect(void *ctx, float x, float y, float w, float h, float radius, float width, LuiColor c) {
        Canvas &cv = canvas(ctx);
        if (c.a <= 0) return;
        cv.brush->SetColor(color(c));
        cv.rt->DrawRoundedRectangle(roundedRect(x, y, w, h, radius), cv.brush, width);
    }

    static void pFillPath(void *ctx, const LuiPathOp *ops, int count, const LuiPaint *paint) {
        Canvas &cv = canvas(ctx);
        ID2D1PathGeometry *geo = cv.ui->geometry(ops, count, true);
        if (!geo) return;
        if (paint->kind == LUI_PAINT_SOLID) {
            cv.brush->SetColor(color(paint->color));
            cv.rt->FillGeometry(geo, cv.brush);
        } else {
            vector<D2D1_GRADIENT_STOP> stops;
            for (int i = 0; i < paint->stop_count; i++) stops.push_back({paint->stops[i].offset, color(paint->stops[i].color)});
            ID2D1GradientStopCollection *collection = nullptr;
            ID2D1Brush *brush = nullptr;
            if (SUCCEEDED(cv.rt->CreateGradientStopCollection(stops.data(), (UINT32)stops.size(), &collection))) {
                if (paint->kind == LUI_PAINT_LINEAR) {
                    ID2D1LinearGradientBrush *linear = nullptr;
                    cv.rt->CreateLinearGradientBrush(
                        D2D1::LinearGradientBrushProperties(D2D1::Point2F(paint->x1, paint->y1), D2D1::Point2F(paint->x2, paint->y2)),
                        collection, &linear);
                    brush = linear;
                } else {
                    ID2D1RadialGradientBrush *radial = nullptr;
                    cv.rt->CreateRadialGradientBrush(D2D1::RadialGradientBrushProperties(D2D1::Point2F(paint->x1, paint->y1),
                                                                                         D2D1::Point2F(0, 0), paint->r, paint->r),
                                                     collection, &radial);
                    brush = radial;
                }
            }
            if (brush) cv.rt->FillGeometry(geo, brush);
            releaseCom(brush);
            releaseCom(collection);
        }
        geo->Release();
    }

    static void pStrokePath(void *ctx, const LuiPathOp *ops, int count, float width, LuiColor c) {
        Canvas &cv = canvas(ctx);
        if (c.a <= 0) return;
        ID2D1PathGeometry *geo = cv.ui->geometry(ops, count, false);
        if (!geo) return;
        cv.brush->SetColor(color(c));
        cv.rt->DrawGeometry(geo, cv.brush, width, cv.ui->roundStroke_);
        geo->Release();
    }

    static void pMetrics(void *ctx, const LuiTextStyle *s, float *ascent, float *descent) {
        float a, d;
        canvas(ctx).ui->fonts_.metrics(s->font, a, d);
        *ascent = a * s->size;
        *descent = d * s->size;
    }

    static float pMeasure(void *ctx, const LuiTextStyle *s, const char *text, int len) {
        IDWriteTextLayout *layout = canvas(ctx).ui->fonts_.layout(*s, text, len);
        if (!layout) return 0;
        DWRITE_TEXT_METRICS m;
        float width = SUCCEEDED(layout->GetMetrics(&m)) ? m.widthIncludingTrailingWhitespace : 0;
        layout->Release();
        return width;
    }

    static void pDrawText(void *ctx, const LuiTextStyle *s, float x, float y, LuiColor c, const char *text, int len) {
        Canvas &cv = canvas(ctx);
        IDWriteTextLayout *layout = cv.ui->fonts_.layout(*s, text, len);
        if (!layout) return;
        DWRITE_LINE_METRICS line;
        UINT32 lines = 0;
        float baseline = SUCCEEDED(layout->GetLineMetrics(&line, 1, &lines)) && lines ? line.baseline : 0;
        cv.brush->SetColor(color(c));
        cv.rt->DrawTextLayout(D2D1::Point2F(x, y - baseline), layout, cv.brush, D2D1_DRAW_TEXT_OPTIONS_NONE);
        layout->Release();
    }

    static void pPushClip(void *ctx, float x, float y, float w, float h) {
        canvas(ctx).rt->PushAxisAlignedClip(D2D1::RectF(x, y, x + w, y + h), D2D1_ANTIALIAS_MODE_ALIASED);
    }

    static void pPopClip(void *ctx) { canvas(ctx).rt->PopAxisAlignedClip(); }

    int paint(ID2D1RenderTarget *rt) {
        Canvas cv = {this, rt, nullptr};
        if (FAILED(rt->CreateSolidColorBrush(D2D1::ColorF(0, 0, 0, 1), &cv.brush))) return 0;
        LuiPainter painter = {&cv, pFillRect, pStrokeRect, pFillPath, pStrokePath, pMetrics, pMeasure, pDrawText, pPushClip, pPopClip};
        int moving = lui_paint(lui_, &painter, now());
        cv.brush->Release();
        return moving;
    }

    void paintWindow() {
        if (!target_) {
            RECT rc;
            GetClientRect(hwnd_, &rc);
            float dpi = (float)GetDpiForWindow(hwnd_);
            D2D1_RENDER_TARGET_PROPERTIES props = D2D1::RenderTargetProperties(
                D2D1_RENDER_TARGET_TYPE_SOFTWARE, D2D1::PixelFormat(DXGI_FORMAT_B8G8R8A8_UNORM, D2D1_ALPHA_MODE_IGNORE), dpi, dpi);
            if (FAILED(d2d_->CreateHwndRenderTarget(props,
                                                    D2D1::HwndRenderTargetProperties(hwnd_, D2D1::SizeU(rc.right - rc.left, rc.bottom - rc.top)),
                                                    &target_))) {
                LOG("ui: could not create a render target");
                return;
            }
        }
        target_->BeginDraw();
        target_->SetTransform(D2D1::Matrix3x2F::Identity());
        int moving = paint(target_);
        if (target_->EndDraw() == (HRESULT)D2DERR_RECREATE_TARGET) releaseCom(target_);
        if (moving && !animating_) {
            animating_ = true;
            SetTimer(hwnd_, kFrameTimer, 15, nullptr);
        } else if (!moving) {
            stopAnimating();
        }
    }

    void stopAnimating() {
        if (!animating_) return;
        animating_ = false;
        KillTimer(hwnd_, kFrameTimer);
    }

    void afterInput() {
        LuiAction action;
        while (lui_next_action(lui_, &action)) runAction(action);
        if (lui_dirty(lui_)) InvalidateRect(hwnd_, nullptr, FALSE);
    }

    void capturePng(const wstring &path) {
        UINT dpi = GetDpiForWindow(hwnd_);
        UINT w = (UINT)MulDiv(LUI_WIDTH, dpi, 96), h = (UINT)MulDiv(LUI_HEIGHT, dpi, 96);
        IWICImagingFactory *wic = nullptr;
        IWICBitmap *bitmap = nullptr;
        ID2D1RenderTarget *rt = nullptr;
        IWICStream *stream = nullptr;
        IWICBitmapEncoder *encoder = nullptr;
        IWICBitmapFrameEncode *frame = nullptr;
        WICPixelFormatGUID pixelFormat = GUID_WICPixelFormat32bppPBGRA;
        mkdirs(parentDir(path));
        bool ok = SUCCEEDED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_IWICImagingFactory, (void **)&wic)) &&
                  SUCCEEDED(wic->CreateBitmap(w, h, GUID_WICPixelFormat32bppPBGRA, WICBitmapCacheOnLoad, &bitmap)) &&
                  SUCCEEDED(d2d_->CreateWicBitmapRenderTarget(
                      bitmap,
                      D2D1::RenderTargetProperties(D2D1_RENDER_TARGET_TYPE_SOFTWARE,
                                                   D2D1::PixelFormat(DXGI_FORMAT_B8G8R8A8_UNORM, D2D1_ALPHA_MODE_PREMULTIPLIED),
                                                   (float)dpi, (float)dpi),
                      &rt));
        if (ok) {
            rt->BeginDraw();
            paint(rt);
            ok = SUCCEEDED(rt->EndDraw());
        }
        ok = ok && SUCCEEDED(wic->CreateStream(&stream)) && SUCCEEDED(stream->InitializeFromFilename(path.c_str(), GENERIC_WRITE)) &&
             SUCCEEDED(wic->CreateEncoder(GUID_ContainerFormatPng, nullptr, &encoder)) &&
             SUCCEEDED(encoder->Initialize(stream, WICBitmapEncoderNoCache)) &&
             SUCCEEDED(encoder->CreateNewFrame(&frame, nullptr)) && SUCCEEDED(frame->Initialize(nullptr)) &&
             SUCCEEDED(frame->SetSize(w, h)) && SUCCEEDED(frame->SetPixelFormat(&pixelFormat)) &&
             SUCCEEDED(frame->WriteSource(bitmap, nullptr)) && SUCCEEDED(frame->Commit()) && SUCCEEDED(encoder->Commit());
        releaseCom(frame);
        releaseCom(encoder);
        releaseCom(stream);
        releaseCom(rt);
        releaseCom(bitmap);
        releaseCom(wic);
        if (ok) LOG("ui: captured %s", utf8(path).c_str());
        else LOG("ui: capture of %s failed", utf8(path).c_str());
    }

    void applyTheme() {
        bool dark = systemUsesDarkTheme();
        backgroundColor_ = dark ? RGB(0x0f, 0x0f, 0x0d) : RGB(0xfd, 0xfd, 0xfb);
        BOOL immersiveDark = dark;
        DwmSetWindowAttribute(hwnd_, 20 , &immersiveDark, sizeof(immersiveDark));
        DwmSetWindowAttribute(hwnd_, 35 , &backgroundColor_, sizeof(backgroundColor_));
        DwmSetWindowAttribute(hwnd_, 34 , &backgroundColor_, sizeof(backgroundColor_));
        if (background_) DeleteObject(background_);
        background_ = CreateSolidBrush(backgroundColor_);
        lui_set_dark(lui_, dark ? 1 : 0);
        InvalidateRect(hwnd_, nullptr, FALSE);
    }

    void runAction(const LuiAction &action) {
        switch (action.kind) {
        case LUI_ACT_START: command(Choice::Retry, "start"); break;
        case LUI_ACT_REPAIR: {
            bool can;
            {
                std::lock_guard<std::mutex> lock(mutex_);
                can = phase_ == "failed" && canRepair_;
            }
            if (can) command(Choice::Repair, "repair");
            break;
        }
        case LUI_ACT_RETURN: command(Choice::Return, "return"); break;
        case LUI_ACT_REINSTALL: command(Choice::Reinstall, "reinstall"); break;
        case LUI_ACT_ACCEPT: {
            bool changed;
            {
                std::lock_guard<std::mutex> lock(mutex_);
                changed = phase_ == "changed";
            }
            if (changed) command(Choice::Accept, "accept");
            break;
        }
        case LUI_ACT_REVEAL: reveal(action.index); break;
        case LUI_ACT_SHUTDOWN: {
            bool running;
            {
                std::lock_guard<std::mutex> lock(mutex_);
                running = phase_ == "running";
                if (running) {
                    phase_ = "stopping";
                    status_ = "Shutting down…";
                }
            }
            if (!running) return;
            LOG("ui: shut down");
            render();
            requestShutdown();
            break;
        }
        case LUI_ACT_OPEN_LOGS: ShellExecuteW(hwnd_, L"open", P.logs().c_str(), nullptr, nullptr, SW_SHOWNORMAL); break;
        case LUI_ACT_CLOSE: PostMessageW(hwnd_, WM_CLOSE, 0, 0); break;
        case LUI_ACT_COPY: copyLog(); break;
        default: break;
        }
    }

    void copyLog() {
        wstring text = wide(lui_log_text(lui_));
        if (text.empty() || !OpenClipboard(hwnd_)) return;
        EmptyClipboard();
        HGLOBAL mem = GlobalAlloc(GMEM_MOVEABLE, (text.size() + 1) * sizeof(wchar_t));
        if (mem) {
            memcpy(GlobalLock(mem), text.c_str(), (text.size() + 1) * sizeof(wchar_t));
            GlobalUnlock(mem);
            if (!SetClipboardData(CF_UNICODETEXT, mem)) GlobalFree(mem);
        }
        CloseClipboard();
        LOG("ui: copied the last error");
    }

    void reveal(int index) {
        string path;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            if (phase_ != "changed" || index < 0 || (size_t)index >= changes_.size()) return;
            path = changes_[(size_t)index].path;
        }
        if (path.find("..") != string::npos) return;
        wstring full = P.app() + L"\\" + wide(path);
        for (auto &c : full)
            if (c == L'/') c = L'\\';
        LOG("ui: show %s in Explorer", path.c_str());
        if (exists(full)) {
            wstring args = L"/select,\"" + full + L"\"";
            ShellExecuteW(hwnd_, L"open", L"explorer.exe", args.c_str(), nullptr, SW_SHOWNORMAL);
            return;
        }
        wstring folder = full;
        while (!exists(folder) && folder.size() > P.app().size()) {
            size_t slash = folder.find_last_of(L'\\');
            if (slash == wstring::npos) break;
            folder.resize(slash);
        }
        ShellExecuteW(hwnd_, L"open", folder.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
    }

    void command(Choice choice, const string &action) {
        std::lock_guard<std::mutex> lock(mutex_);
        if ((phase_ != "idle" && phase_ != "failed" && phase_ != "changed") || command_ != Choice::None) return;
        LOG("ui: %s", action.c_str());
        command_ = choice;
        cond_.notify_all();
    }

    void closeRequested() {
        {
            std::lock_guard<std::mutex> lock(mutex_);
            if (phase_ == "idle" || phase_ == "failed" || phase_ == "changed") {
                LOG("ui: closed; quitting");
                command_ = Choice::Quit;
                cond_.notify_all();
                return;
            }
            if (setupWait_ != SetupWait::None) {
                LOG("ui: closed while waiting for a download; cancelling setup");
                gCancelConnectionWait = true;
            }
            wantVisible_ = false;
        }
        applyVisibility();
    }

    static LuiPhase luiPhase(const string &phase) {
        if (phase == "starting") return LUI_STARTING;
        if (phase == "running") return LUI_RUNNING;
        if (phase == "stopping") return LUI_STOPPING;
        if (phase == "failed") return LUI_FAILED;
        if (phase == "changed") return LUI_CHANGED;
        return LUI_IDLE;
    }

    void render() {
        {
            std::lock_guard<std::mutex> lock(mutex_);
            const size_t shown = std::min(changes_.size(), (size_t)200);
            vector<const char *> output;
            vector<LuiChange> changes;
            for (auto &line : output_) output.push_back(line.c_str());
            for (size_t i = 0; i < shown; i++) changes.push_back({changes_[i].path.c_str(), changes_[i].kind.c_str()});
            bool starting = phase_ == "starting", failed = phase_ == "failed";
            LuiState st;
            memset(&st, 0, sizeof(st));
            st.phase = luiPhase(phase_);
            st.status = starting && setupWait_ != SetupWait::None ? setupWaitText(setupWait_) : status_.c_str();
            st.reason = reason_.c_str();
            st.title = failed ? title_.c_str() : "";
            st.version = version_.c_str();
            st.progress = starting ? progress_ : 0;
            st.progress_to = starting ? progressTo_ : 0;
            st.offer_recovery = failed ? (offerRecovery_ ? 1 : undoBesideRetry_ ? 2 : 0) : 1;
            st.can_repair = canRepair_ && failed && offerRecovery_;
            st.has_known_good = hasKnownGood_;
            st.output = output.data();
            st.output_count = (int)output.size();
            st.changes = changes.data();
            st.change_count = (int)changes.size();
            st.more_changes = (int)(changes_.size() - shown);
            lui_set_state(lui_, &st, now());
        }
        InvalidateRect(hwnd_, nullptr, FALSE);
    }

    void applyVisibility() {
        bool want;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            want = wantVisible_;
        }
        if (want && quietKeepsWindow("a failure")) {
            // Minimized and not activated: on the taskbar without covering the app in front or taking its focus.
            if (!IsWindowVisible(hwnd_)) ShowWindow(hwnd_, SW_SHOWMINNOACTIVE);
            InvalidateRect(hwnd_, nullptr, FALSE);
        } else if (want) {
            ShowWindow(hwnd_, IsIconic(hwnd_) ? SW_RESTORE : SW_SHOW);
            SetForegroundWindow(hwnd_);
            SetFocus(hwnd_);
            InvalidateRect(hwnd_, nullptr, FALSE);
        } else if (IsWindowVisible(hwnd_)) {
            ShowWindow(hwnd_, SW_HIDE);
            stopAnimating();
        }
    }
};

static bool showRunningLauncher(bool focus, const vector<wstring> &urls) {
    struct Search {
        ULONG_PTR tag;
        HWND found;
    } search = {rootTag(), nullptr};
    EnumWindows(
        [](HWND hwnd, LPARAM param) -> BOOL {
            auto s = (Search *)param;
            wchar_t name[64];
            if (GetClassNameW(hwnd, name, 64) && !wcscmp(name, kWindowClass) && (ULONG_PTR)GetPropW(hwnd, kRootProperty) == s->tag) {
                s->found = hwnd;
                return FALSE;
            }
            return TRUE;
        },
        (LPARAM)&search);
    if (!search.found) return false;
    for (const wstring &url : urls) {
        COPYDATASTRUCT data = {kOpenUrlCopyData, (DWORD)(url.size() * sizeof(wchar_t)), (PVOID)url.c_str()};
        DWORD_PTR taken = 0;
        if (!SendMessageTimeoutW(search.found, WM_COPYDATA, 0, (LPARAM)&data, SMTO_ABORTIFHUNG, 5000, &taken) || !taken)
            LOG("launcher: the running launcher didn't take the stella:// link");
    }
    // This process was just opened by the user, so it may hand the foreground on:
    // to the launcher, or to the Stella it asks to come forward.
    AllowSetForegroundWindow(ASFW_ANY);
    return PostMessageW(search.found, WM_UI_ACTIVATE, focus ? 1 : 0, 0) != 0;
}

static wstring gitRoot() { return P.runtimes() + L"\\git-" + wide(kGitVersion); }

static void useGitAt(const wstring &root) {
    if (!gGit || gGit->root != root) gGit.reset(new GitTool{root});
}

static bool adoptGit() {
    wstring root = gitRoot();
    if (!exists(root + L"\\cmd\\git.exe")) return false;
    useGitAt(root);
    return true;
}

static void extractArchive(const wstring &archive, const wstring &dir) {
    // Windows bsdtar narrows path arguments to the ANSI code page. Open the
    // archive and set the working directory through the wide Windows APIs.
    wstring tar = envVar(L"SystemRoot") + L"\\System32\\tar.exe";
    mkdirs(dir);
    CmdResult r = runCmd({tar, L"-xf", L"-"}, dir, baseEnvironment(), L"", 600, L"", false, archive);
    if (r.code != 0) fail(format("Could not unpack %s: %s", utf8(archive).c_str(), trim(r.err).c_str()));
}

static bool unpackGitArchive(const wstring &staging) {
    const Asset &asset = kGitArchives[nativeArm64() ? 1 : 0];
    wstring archive = P.runtimes() + L"\\PortableGit-" + wide(kGitVersion) + L".tar.zst";
    ULONGLONG started = GetTickCount64();
    try {
        download(asset.url, archive, asset.sha256);
        extractArchive(archive, staging);
        DeleteFileW(archive.c_str());
        if (!exists(staging + L"\\cmd\\git.exe")) fail("the archive has no cmd\\git.exe");
        // What the self-extractor runs once it has unpacked (its RunProgram): /dev, /etc and
        // git's DLLs beside its helpers. By full path (cmd won't run a bare name from the
        // current folder under NoDefaultCurrentDirectoryInExePath), with this git first on
        // PATH (its scripts ask `git --exec-path`). It deletes itself as its last step, so cmd
        // then exits 1 ("The batch file cannot be found"): what it leaves behind says it ran.
        wstring postInstall = staging + L"\\post-install.bat";
        if (exists(postInstall)) {
            Env env = baseEnvironment();
            // Another git's (a launcher started from inside Stella inherits them) would answer
            // `git --exec-path` for this one.
            for (const wchar_t *key : {L"GIT_EXEC_PATH", L"GIT_TEMPLATE_DIR", L"MSYSTEM", L"EXEPATH"}) env.erase(key);
            env[L"Path"] = staging + L"\\mingw64\\bin;" + staging + L"\\cmd;" + staging + L"\\usr\\bin;" + env[L"Path"];
            CmdResult r = runCmd({staging + L"\\git-bash.exe", L"--needs-console", L"--hide", L"--no-cd",
                                  L"--command=" + postInstall},
                                 staging, env, P.installLog(), 5 * 60);
            if (exists(postInstall) || !exists(staging + L"\\etc\\hosts"))
                fail(format("post-install.bat did not finish (exit %lu)", r.code));
        }
        LOG("install: PortableGit from %s in %.1fs", asset.url, (GetTickCount64() - started) / 1000.0);
        return true;
    } catch (const LauncherError &e) {
        if (e.retryDownload && (tSetupConnection == SetupConnection::Foreground || tSetupConnection == SetupConnection::Hydrate)) throw;
        LOG("install: PortableGit's tar.exe archive failed (%s); using its self-extractor", e.message.c_str());
        DeleteFileW(archive.c_str());
        removeTree(staging);
        return false;
    }
}

static bool moveWithRetry(const wstring &from, const wstring &to);

static void placeGit(const wstring &staging, const wstring &root) {
    removeTree(root);
    if (!moveWithRetry(staging, root))
        fail(format("Could not move git into place (error %lu).", GetLastError()));
    if (!adoptGit()) fail("The installed PortableGit is missing cmd\\git.exe.");
    LOG("install: git ready: %s", gGit->run({"--version"}, L"").c_str());
}

static void ensureGit(bool showProgress = true) {
    if (adoptGit()) return;
    wstring root = gitRoot();
    if (showProgress) progress("Getting things ready…", 0.02, 0.10);
    mkdirs(P.runtimes());
    wstring staging = P.runtimes() + L"\\.git-" + wide(kGitVersion) + L".partial";
    removeTree(staging);
    if (unpackGitArchive(staging)) {
        placeGit(staging, root);
        return;
    }
    const Asset &asset = kGitAssets[nativeArm64() ? 1 : 0];
    LOG("install: downloading PortableGit %s from %s", kGitVersion, asset.url);
    wstring archive = P.runtimes() + L"\\PortableGit-" + wide(kGitVersion) + L".7z.exe";
    download(asset.url, archive, asset.sha256);
    // The 7-Zip self-extractor takes -o"<dir>" with the quote inside the switch.
    wstring raw = quoteArg(archive) + L" -y -o\"" + staging + L"\"";
    CmdResult r = runCmd({archive}, P.runtimes(), baseEnvironment(), P.installLog(), 15 * 60, raw);
    if (r.code != 0 || !exists(staging + L"\\cmd\\git.exe"))
        fail(format("Could not unpack git (exit %lu):\n%s", r.code, lastLines(r.err, 10).c_str()));
    DeleteFileW(archive.c_str());
    placeGit(staging, root);
}


struct BunPin {
    string version, url, sha, member, memberSha;
    bool pinsAot = true;
};

static BunPin bunPin() {
    string key = bunPlatformKey();
    BunPin pin;
    pin.version = kBunVersion;
    for (auto &a : kBunAssets)
        if (key == a.key) {
            pin.url = a.url;
            pin.sha = a.sha256;
            pin.member = a.member;
            pin.memberSha = a.memberSha256 ? a.memberSha256 : "";
        }
    string manifest;
    if (readFile(P.app() + L"\\packages\\desktop\\launcher.json", manifest)) {
        mj_value *json = mj_parse(manifest.data(), manifest.size());
        pin.pinsAot = !json || mj_get(json, "bunAot") != nullptr;
        const mj_value *bun = mj_get(json, "bun");
        const mj_value *asset = mj_get(mj_get(bun, "assets"), key.c_str());
        const char *v = mj_get_string(bun, "version");
        if (v && mj_get_string(asset, "url") && mj_get_string(asset, "sha256")) {
            pin.version = v;
            pin.url = mj_get_string(asset, "url");
            pin.sha = mj_get_string(asset, "sha256");
            pin.member = mj_get_string(asset, "member") ? mj_get_string(asset, "member") : "bun.exe";
            const char *memberSha = mj_get_string(asset, "memberSha256");
            pin.memberSha = memberSha ? memberSha : "";
        }
        mj_free(json);
    }
    return pin;
}

// The sha256 of a Bun that may be running (another Stella keeps its bun.exe mapped): "" when it
// can't be read.
static string bunFileSha256(const wstring &path) {
    HANDLE h = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
                           FILE_FLAG_SEQUENTIAL_SCAN, nullptr);
    if (h == INVALID_HANDLE_VALUE) return "";
    Sha256 sha;
    vector<char> buf(1 << 20);
    DWORD n = 0;
    bool ok = true;
    while ((ok = ReadFile(h, buf.data(), (DWORD)buf.size(), &n, nullptr) != FALSE) && n > 0) sha.update(buf.data(), n);
    CloseHandle(h);
    if (!ok) return "";
    vector<unsigned char> digest = sha.finish();
    return hexOf(digest.data(), digest.size());
}

static std::mutex gBunHashLock;
static std::map<wstring, string> gBunHashes;

static void noteBunHash(const wstring &bin, const string &sha) {
    std::lock_guard<std::mutex> lock(gBunHashLock);
    if (sha.empty()) gBunHashes.erase(bin);
    else gBunHashes[bin] = sha;
}

static bool bunMatchesPin(const wstring &bin, const string &memberSha, string *actualOut = nullptr) {
    if (memberSha.empty()) return true;
    string actual;
    {
        std::lock_guard<std::mutex> lock(gBunHashLock);
        auto it = gBunHashes.find(bin);
        if (it != gBunHashes.end()) actual = it->second;
    }
    if (actual.empty()) {
        ULONGLONG started = GetTickCount64();
        actual = bunFileSha256(bin);
        if (actual.empty()) actual = "unreadable";
        LOG("install: %s sha256 %s (%llu ms)", utf8(bin).c_str(), actual.c_str(), GetTickCount64() - started);
        noteBunHash(bin, actual);
    }
    if (actualOut) *actualOut = actual;
    return _stricmp(actual.c_str(), memberSha.c_str()) == 0;
}

static void removeSetAsideBuns(const wstring &dir) {
    WIN32_FIND_DATAW fd;
    HANDLE find = FindFirstFileW((dir + L"\\.bun.old-*").c_str(), &fd);
    if (find == INVALID_HANDLE_VALUE) return;
    do {
        wstring path = dir + L"\\" + fd.cFileName;
        if (DeleteFileW(path.c_str())) LOG("install: removed %s (set aside by an earlier Bun replacement)", utf8(path).c_str());
    } while (FindNextFileW(find, &fd));
    FindClose(find);
}

// Moves the new bun.exe at <from> to <bin> so that <bin> is never missing a working Bun: a
// replace-rename when nothing runs the old one. A Bun still running from <bin> (another Stella, a
// test copy) keeps it mapped, and Windows lets a running exe be renamed but not replaced or
// deleted: it is renamed aside in the same folder, the new one takes its name, and the old one
// goes at a later start (removeSetAsideBuns). Should the second rename fail, the old one is put
// back.
static void placeBun(const wstring &from, const wstring &bin) {
    if (MoveFileExW(from.c_str(), bin.c_str(), MOVEFILE_REPLACE_EXISTING)) return;
    DWORD replaceError = GetLastError();
    if (!exists(bin)) fail(format("Could not place Bun at %s (error %lu).", utf8(bin).c_str(), replaceError));
    wstring dir = bin.substr(0, bin.find_last_of(L'\\'));
    wstring aside = dir + L"\\.bun.old-" + std::to_wstring(GetCurrentProcessId()) + L"-" +
                    std::to_wstring(GetTickCount64()) + L".exe";
    if (!MoveFileExW(bin.c_str(), aside.c_str(), 0))
        fail(format("Could not replace %s (error %lu; setting it aside: error %lu).", utf8(bin).c_str(), replaceError,
                    GetLastError()));
    if (!MoveFileExW(from.c_str(), bin.c_str(), 0)) {
        DWORD error = GetLastError();
        MoveFileExW(aside.c_str(), bin.c_str(), 0);
        fail(format("Could not place Bun at %s (error %lu).", utf8(bin).c_str(), error));
    }
    if (DeleteFileW(aside.c_str())) LOG("install: replaced %s (the old one was not running after all)", utf8(bin).c_str());
    else LOG("install: %s was running (error %lu); the old one is set aside as %s until nothing runs it", utf8(bin).c_str(),
             replaceError, utf8(aside).c_str());
}

static void installBun(const BunPin &pin);
static void joinBunPrefetch();
static void pruneAotBun(const string &url, const wstring &bin);

static void ensureBun() {
    string key = bunPlatformKey();
    BunPin pin = bunPin();
    const string &version = pin.version;

    if (!O.localBun.empty()) {
        CmdResult probe = runCmd({O.localBun, L"--version"}, L"", baseEnvironment(), L"", 60);
        string localVersion = trim(probe.out);
        if (probe.code != 0 || localVersion.empty()) fail(utf8(O.localBun) + " is not a working bun.");
        wstring dir = P.runtimes() + L"\\bun-" + wide(localVersion);
        wstring bin = dir + L"\\bun.exe";
        if (!exists(bin)) {
            mkdirs(dir);
            if (!CopyFileW(O.localBun.c_str(), bin.c_str(), FALSE)) fail("could not copy " + utf8(O.localBun));
            LOG("install: adopted local bun %s from %s", localVersion.c_str(), utf8(O.localBun).c_str());
        }
        gBunBin = bin;
        gBunVersion = localVersion;
        return;
    }

    joinBunPrefetch();
    wstring dir = P.runtimes() + L"\\bun-" + wide(version);
    wstring bin = dir + L"\\bun.exe";
    removeSetAsideBuns(dir);
    if (!exists(bin)) {
        if (pin.url.empty()) fail("No Bun " + version + " for " + key + ".");
        progress("Getting things ready…", 0.30, 0.40);
        installBun(pin);
    } else {
        string actual;
        if (!pin.url.empty() && !bunMatchesPin(bin, pin.memberSha, &actual)) {
            LOG("install: %s is not the pinned Bun %s build (sha256 %s, pinned %s); replacing it from %s",
                utf8(bin).c_str(), version.c_str(), actual.c_str(), pin.memberSha.c_str(), pin.url.c_str());
            progress("Getting things ready…", 0.30, 0.40);
            try {
                installBun(pin);
            } catch (const LauncherError &e) {
                if (appReleaseEngaged()) throw;
                LOG("install: could not replace Bun %s (%s); starting with the installed one", version.c_str(),
                    e.message.c_str());
            }
        }
    }
    if (!pin.pinsAot) pruneAotBun(pin.url, bin);
    gBunBin = bin;
    gBunVersion = version;
}

static wstring aotBunDir(const string &url) {
    const string marker = "/runtimes/bun/";
    size_t at = url.find(marker);
    if (at == string::npos || url.find("baseline") != string::npos) return L"";
    at += marker.size();
    size_t end = url.find('/', at);
    if (end == string::npos || end == at) return L"";
    return P.runtimes() + L"\\bun-aot-" + wide(url.substr(at, end - at));
}

static void pruneAotBun(const string &url, const wstring &bin) {
    wstring source = aotBunDir(url);
    if (source.empty() || !exists(source) || !exists(bin)) return;
    if (DeleteFileW((source + L"\\bun.exe").c_str()) || !exists(source + L"\\bun.exe")) {
        removeTree(source);
        LOG("install: removed %s (Stella's Bun is the same build)", utf8(source).c_str());
    }
}

static bool reuseAotBun(const BunPin &pin, const wstring &dir, const wstring &bin) {
    wstring source = aotBunDir(pin.url);
    if (source.empty()) return false;
    string release = utf8(source.substr(source.rfind(L"bun-aot-") + 8));
    wstring from = source + L"\\bun.exe";
    if (!exists(from) || !exists(source + L"\\.ok")) return false;
    mkdirs(dir);
    wstring tmp = dir + L"\\.bun.reuse-" + std::to_wstring(GetCurrentProcessId()) + L".exe";
    DeleteFileW(tmp.c_str());
    bool ok = false;
    if (CopyFileW(from.c_str(), tmp.c_str(), FALSE)) {
        string actual = pin.memberSha.empty() ? "" : bunFileSha256(tmp);
        if (!pin.memberSha.empty() && _stricmp(actual.c_str(), pin.memberSha.c_str()) != 0) {
            LOG("install: runtimes\\bun-aot-%s\\bun.exe is not the pinned build (sha256 %s, pinned %s); downloading",
                release.c_str(), actual.c_str(), pin.memberSha.c_str());
        } else {
            CmdResult probe = runCmd({tmp, L"--version"}, L"", baseEnvironment(), L"", 60);
            if (probe.code == 0 && trim(probe.out) == pin.version) {
                try {
                    placeBun(tmp, bin);
                    noteBunHash(bin, actual);
                    ok = true;
                } catch (const LauncherError &e) {
                    LOG("install: %s", e.message.c_str());
                }
            }
        }
    }
    DeleteFileW(tmp.c_str());
    if (ok) LOG("install: bun %s taken from runtimes\\bun-aot-%s (same archive)", pin.version.c_str(), release.c_str());
    return ok;
}

static void installBun(const BunPin &pin) {
    const string &version = pin.version;
    wstring dir = P.runtimes() + L"\\bun-" + wide(version);
    wstring bin = dir + L"\\bun.exe";
    {
        mkdirs(P.runtimes());
        if (reuseAotBun(pin, dir, bin)) return;
        LOG("install: downloading bun %s from %s", version.c_str(), pin.url.c_str());
        wstring archive = P.runtimes() + L"\\bun-" + wide(version) + L".zip";
        download(pin.url, archive, pin.sha);
        wstring staging = P.runtimes() + L"\\.bun-" + wide(version) + L".partial";
        removeTree(staging);
        extractArchive(archive, staging);
        wstring memberPath = staging + L"\\" + wide(pin.member);
        std::replace(memberPath.begin(), memberPath.end(), L'/', L'\\');
        if (!exists(memberPath)) fail("Bun's archive has no " + pin.member + ".");
        string actual;
        if (!pin.memberSha.empty()) {
            actual = bunFileSha256(memberPath);
            if (_stricmp(actual.c_str(), pin.memberSha.c_str()) != 0) {
                removeTree(staging);
                DeleteFileW(archive.c_str());
                fail(format("Bun's archive %s holds a %s with sha256 %s, not the pinned %s.", pin.url.c_str(),
                            pin.member.c_str(), actual.c_str(), pin.memberSha.c_str()));
            }
        }
        mkdirs(dir);
        placeBun(memberPath, bin);
        noteBunHash(bin, actual);
        removeTree(staging);
        DeleteFileW(archive.c_str());
        LOG("install: bun %s ready%s", version.c_str(), actual.empty() ? "" : (" (sha256 " + actual + ")").c_str());
    }
}

static std::shared_future<void> gBunPrefetch;

static void startBunPrefetch() {
    if (!O.localBun.empty() || gBunPrefetch.valid()) return;
    BunPin pin = bunPin();
    if (pin.url.empty()) return;
    wstring bin = P.runtimes() + L"\\bun-" + wide(pin.version) + L"\\bun.exe";
    if (exists(bin) && pin.memberSha.empty()) return;
    auto done = std::make_shared<std::promise<void>>();
    gBunPrefetch = done->get_future().share();
    std::thread([pin, bin, done]() {
        SetupConnectionScope connection(SetupConnection::Prefetch);
        try {
            string actual;
            if (!exists(bin)) {
                installBun(pin);
            } else if (!bunMatchesPin(bin, pin.memberSha, &actual)) {
                LOG("install: %s is not the pinned Bun %s build (sha256 %s, pinned %s); replacing it", utf8(bin).c_str(),
                    pin.version.c_str(), actual.c_str(), pin.memberSha.c_str());
                installBun(pin);
            }
        } catch (const LauncherError &e) {
            LOG("install: early bun download failed (%s); trying again after the clone", e.message.c_str());
        } catch (...) {
            LOG("install: early bun download failed; trying again after the clone");
        }
        done->set_value();
    }).detach();
}

static void joinBunPrefetch() {
    if (gBunPrefetch.valid()) gBunPrefetch.wait();
}
static wstring gEngineBin;
static string gEngineVersion;

static string enginePlatformKey() {
    string key = bunPlatformKey();
    return key == "win-x64-baseline" ? "win-x64" : key;
}

static bool engineAvailable() {
    if (!exists(P.app() + L"\\packages\\desktop-rune\\host\\main.tsx")) return false;
    string manifest;
    if (!readFile(P.app() + L"\\packages\\desktop\\launcher.json", manifest)) return false;
    mj_value *json = mj_parse(manifest.data(), manifest.size());
    const mj_value *engine = mj_get(json, "stellaEngine");
    const mj_value *asset = mj_get(mj_get(engine, "assets"), enginePlatformKey().c_str());
    bool ok = mj_get_string(engine, "version") && mj_get_string(asset, "url") && mj_get_string(asset, "sha256");
    mj_free(json);
    return ok;
}

static bool sourceIsRuneOnly() {
    return !exists(P.app() + L"\\packages\\desktop\\electron\\start.mjs") &&
           exists(P.app() + L"\\packages\\desktop-rune\\host\\main.tsx");
}

static bool engineRequested() {
    if (sourceIsRuneOnly()) {
        if (!O.engine.empty() && O.engine != L"rune")
            fail("This version of Stella runs only on its own engine (--engine " + utf8(O.engine) + " is not available).");
        return true;
    }
    if (!O.engine.empty()) return O.engine == L"rune";
    if (!O.engineBin.empty()) return true;
    return engineAvailable();
}
static bool isEngine(const wstring &exe) { return !gEngineBin.empty() && exe == gEngineBin; }

static void installEngineAsset(const string &version, const string &url, const string &sha, const string &member,
                               bool showProgress);

static void installEngine(bool showProgress) {
    string key = enginePlatformKey();
    wstring host = P.app() + L"\\packages\\desktop-rune\\host\\main.tsx";
    if (!exists(host)) fail("This version of Stella has no Rune app (" + utf8(host) + " is missing).");
    if (!O.engineBin.empty()) {
        if (!showProgress) return;
        if (!exists(O.engineBin)) fail(utf8(O.engineBin) + " is not a stella-engine.");
        gEngineBin = O.engineBin;
        gEngineVersion = "local";
        return;
    }
    string version, url, sha, member;
    string manifest;
    if (readFile(P.app() + L"\\packages\\desktop\\launcher.json", manifest)) {
        mj_value *json = mj_parse(manifest.data(), manifest.size());
        const mj_value *engine = mj_get(json, "stellaEngine");
        const mj_value *asset = mj_get(mj_get(engine, "assets"), key.c_str());
        auto field = [](const mj_value *v, const char *name) { const char *s = mj_get_string(v, name); return string(s ? s : ""); };
        version = field(engine, "version");
        url = field(asset, "url");
        sha = field(asset, "sha256");
        member = field(asset, "member");
        mj_free(json);
    }
    if (version.empty() || url.empty() || sha.empty()) fail("This version of Stella has no Rune engine for " + key + ".");
    installEngineAsset(version, url, sha, member, showProgress);
}

static bool appReleaseOn();

static void installEngineAsset(const string &version, const string &url, const string &sha, const string &member,
                               bool showProgress) {
    if (!sar_engine_version_ok(version.c_str()) || (!member.empty() && !sar_member_ok(member.c_str())))
        fail("stella-engine's version " + version + " or archive member " + member + " is not a plain name");
    wstring dir = P.runtimes() + L"\\stella-engine-" + wide(version);
    wstring bin = dir + L"\\stella-engine.exe", mark = dir + L"\\.sha256";
    if (exists(bin) && (appReleaseOn() || appReleaseEngaged())) {
        string had, actual;
        bool found = readFile(mark, had), good = false;
        size_t nl = had.find('\n');
        if (found && nl == sha.size() && _strnicmp(had.c_str(), sha.c_str(), sha.size()) == 0) {
            string binSha = trim(had.substr(nl + 1));
            actual = sha256File(bin);
            good = !binSha.empty() && _stricmp(actual.c_str(), binSha.c_str()) == 0;
        } else if (!found && !appReleaseEngaged()) {
            actual = sha256File(bin);
            good = !actual.empty() && writeFileDurable(mark, sha + "\n" + actual + "\n", 10);
            if (good) LOG("install: recorded stella-engine %s as installed (%s)", version.c_str(), short12(actual).c_str());
        }
        if (!good) {
            LOG("install: stella-engine %s here is not the one %s pins (%s); downloading it again", version.c_str(),
                short12(sha).c_str(), !found ? "no record of where it came from" : "it changed or came from elsewhere");
            removeTree(dir);
        }
    }
    if (!exists(bin)) {
        if (showProgress) progress("Getting things ready…", 0.30, 0.40);
        LOG("install: downloading stella-engine %s from %s", version.c_str(), url.c_str());
        removeTree(dir);
        mkdirs(dir);
        wstring downloaded = P.runtimes() + L"\\.stella-engine-" + wide(version) + L".download";
        download(url, downloaded, sha);
        if (!member.empty()) {
            wstring staging = P.runtimes() + L"\\.stella-engine-" + wide(version) + L".partial";
            removeTree(staging);
            extractArchive(downloaded, staging);
            wstring memberPath = staging + L"\\" + wide(member);
            std::replace(memberPath.begin(), memberPath.end(), L'/', L'\\');
            if (!MoveFileExW(memberPath.c_str(), bin.c_str(), MOVEFILE_REPLACE_EXISTING))
                fail("stella-engine's archive has no " + member + ".");
            removeTree(staging);
            DeleteFileW(downloaded.c_str());
        } else if (!MoveFileExW(downloaded.c_str(), bin.c_str(), MOVEFILE_REPLACE_EXISTING)) {
            fail(format("could not install stella-engine (error %lu)", GetLastError()));
        }
        string binSha = sha256File(bin);
        if (binSha.empty() || !writeFileDurable(mark, sha + "\n" + binSha + "\n", 10)) {
            removeTree(dir);
            fail(format("could not record stella-engine's checksum (error %lu)", GetLastError()));
        }
        LOG("install: stella-engine %s ready", version.c_str());
    }
    if (!showProgress) return;
    gEngineBin = bin;
    gEngineVersion = version;
}

static std::shared_future<void> gEnginePrefetch;

static void startEnginePrefetch() {
    if (!O.engineBin.empty() || gEnginePrefetch.valid() || !engineRequested()) return;
    auto done = std::make_shared<std::promise<void>>();
    gEnginePrefetch = done->get_future().share();
    std::thread([done]() {
        SetupConnectionScope connection(SetupConnection::Prefetch);
        try {
            installEngine(false);
        } catch (const LauncherError &e) {
            LOG("install: early stella-engine download failed (%s); trying again", e.message.c_str());
        } catch (...) {
            LOG("install: early stella-engine download failed; trying again");
        }
        done->set_value();
    }).detach();
}

static void joinEnginePrefetch() {
    if (!gEnginePrefetch.valid()) return;
    gEnginePrefetch.wait();
    gEnginePrefetch = {};
}

static void ensureEngine() {
    joinEnginePrefetch();
    installEngine(true);
}

static DWORD parentProcessId(DWORD pid) {
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == INVALID_HANDLE_VALUE) return 0;
    PROCESSENTRY32W entry = {sizeof(entry)};
    DWORD parent = 0;
    for (BOOL more = Process32FirstW(snapshot, &entry); more; more = Process32NextW(snapshot, &entry))
        if (entry.th32ProcessID == pid) { parent = entry.th32ParentProcessID; break; }
    CloseHandle(snapshot);
    return parent;
}

static ULONGLONG processStartTime(HANDLE process) {
    FILETIME created, exited, kernel, user;
    if (!process || !GetProcessTimes(process, &created, &exited, &kernel, &user)) return 0;
    return ((ULONGLONG)created.dwHighDateTime << 32) | created.dwLowDateTime;
}

static wstring processImage(HANDLE process) {
    wchar_t path[32768];
    DWORD size = sizeof(path) / sizeof(path[0]);
    return QueryFullProcessImageNameW(process, 0, path, &size) ? wstring(path, size) : wstring();
}

// runtime-aot\worker-<16 hex>.exe: the engine's one-executable host (packages/desktop/dist/runtime-aot).
static bool isOneExecutableHost(const wstring &image) {
    size_t slash = image.find_last_of(L"\\/");
    if (slash == wstring::npos || slash == 0) return false;
    wstring name = image.substr(slash + 1);
    size_t dirSlash = image.find_last_of(L"\\/", slash - 1);
    wstring dir = image.substr(dirSlash == wstring::npos ? 0 : dirSlash + 1, slash - (dirSlash == wstring::npos ? 0 : dirSlash + 1));
    if (_wcsicmp(dir.c_str(), L"runtime-aot") || name.size() != 27 || _wcsnicmp(name.c_str(), L"worker-", 7) ||
        _wcsicmp(name.c_str() + 23, L".exe"))
        return false;
    for (size_t i = 7; i < 23; i++)
        if (!iswxdigit(name[i])) return false;
    return true;
}

static bool isBunImage(const wstring &image) {
    size_t slash = image.find_last_of(L"\\/");
    return !image.empty() && !_wcsicmp(image.c_str() + (slash == wstring::npos ? 0 : slash + 1), L"bun.exe");
}

// Whether client is Stella's host under the engine: a process the engine started, or, when the engine's
// one-executable host is out of date, the Bun that executable started in its place (stella-engine →
// runtime-aot\worker-<id>.exe → bun.exe; host/services/shared-exe.ts leaveSharedExe). Nothing else the engine's
// children start qualifies. Each process is held open while it is checked, so its id can't be reused meanwhile,
// and must have started after the one above it, so a parent id left behind by an ended process doesn't count.
static bool engineHost(DWORD client, HANDLE engine, DWORD enginePid, string *chain) {
    HANDLE leaf = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, client);
    if (!leaf) return false;
    bool ok = false;
    ULONGLONG engineAt = processStartTime(engine), leafAt = processStartTime(leaf);
    DWORD parent = parentProcessId(client);
    *chain += format(" < %lu", parent);
    if (engineAt && leafAt >= engineAt && parent) {
        if (parent == enginePid) {
            ok = true;
        } else if (HANDLE middle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, parent)) {
            ULONGLONG middleAt = processStartTime(middle);
            DWORD grandparent = parentProcessId(parent);
            wstring middleImage = processImage(middle), leafImage = processImage(leaf);
            *chain += format(" < %lu; %s under %s", grandparent, utf8(leafImage).c_str(), utf8(middleImage).c_str());
            ok = grandparent == enginePid && middleAt >= engineAt && leafAt >= middleAt &&
                 isOneExecutableHost(middleImage) && isBunImage(leafImage);
            CloseHandle(middle);
        }
    }
    CloseHandle(leaf);
    return ok;
}

static bool electronForced();

static bool followsRune() {
    if (sourceIsRuneOnly()) return true;
    if (electronForced()) return false;
    if (exists(P.app() + L"\\.git")) return engineAvailable();
    return true;
}

static const ULONGLONG kRuneReprobeMs = 10 * 60 * 1000;
static std::mutex gUpstreamBranchLock;
static wstring gNoRuneBranchOn;
static ULONGLONG gNoRuneBranchAt = 0;

static bool runeBranchMissing() {
    wstring backend = backendURL();
    std::lock_guard<std::mutex> lock(gUpstreamBranchLock);
    if (gNoRuneBranchOn.empty()) return false;
    if (gNoRuneBranchOn == backend && GetTickCount64() - gNoRuneBranchAt < kRuneReprobeMs) return true;
    gNoRuneBranchOn.clear();
    return false;
}

static string followableUpstreamBranch() { return followsRune() ? kRuneUpstreamBranch : kLegacyUpstreamBranch; }

static string followedUpstreamBranch() {
    bool here = followsRune();
    bool missing = runeBranchMissing();
    std::lock_guard<std::mutex> lock(gUpstreamBranchLock);
    static string logged;
    string branch = !missing && here ? kRuneUpstreamBranch : kLegacyUpstreamBranch;
    if (logged != branch) {
        LOG("upstream: following %s", branch.c_str());
        logged = branch;
    }
    return branch;
}

static bool missingRemoteBranch(const string &message) {
    for (const char *sign : {"couldn't find remote ref", "not found in upstream", "Could not find remote branch",
                             "no such ref was fetched"})
        if (message.find(sign) != string::npos) return true;
    return false;
}

template <typename Body> static void withUpstreamBranch(Body body) {
    string branch = followedUpstreamBranch();
    try {
        body(branch);
    } catch (const LauncherError &error) {
        if (branch == kLegacyUpstreamBranch || !missingRemoteBranch(error.message)) throw;
        LOG("upstream: no %s branch yet at %s; fetching %s (asks again in %llu min)", branch.c_str(),
            utf8(backendURL()).c_str(), kLegacyUpstreamBranch, kRuneReprobeMs / 60000);
        {
            wstring backend = backendURL();
            std::lock_guard<std::mutex> lock(gUpstreamBranchLock);
            gNoRuneBranchOn = backend;
            gNoRuneBranchAt = GetTickCount64();
        }
        body(string(kLegacyUpstreamBranch));
    }
}

static void appReleaseNoteRemote(const string &url);

static void bootstrapAccess(string &remote, string &token, bool setup = false,
                            string *manifestOut = nullptr, bool requireBundle = false, string *manifestBranchOut = nullptr) {
    wstring base = backendURL();
    while (!base.empty() && base.back() == L'/') base.pop_back();
    wstring url = base + L"/api/app-source/bootstrap";
    auto get = [&] {
        LOG("install: POST %s", utf8(url).c_str());
        HttpResponse response = http(url, L"POST", "{}", L"");
        if (response.status != 200) {
            const string reason = format("The app source bootstrap returned HTTP %lu.", response.status);
            if (retryableHttpStatus(response.status)) downloadFailed(reason);
            if (requireBundle && (response.status == 404 || response.status == 410)) bundleDownloadFailed(reason);
            fail(reason);
        }
        std::unique_ptr<mj_value, decltype(&mj_free)> json(mj_parse(response.body.data(), response.body.size()), mj_free);
        auto badReply = [&](const string &reason) {
            if (manifestOut) bundleDownloadFailed(reason);
            fail(reason);
        };
        if (!json || json->type != MJ_OBJECT) badReply("The app source bootstrap returned an unexpected body.");
        const mj_value *body = mj_get(json.get(), "upstream");
        if (!body) body = json.get();
        const char *rm = mj_get_string(body, "remote"), *tk = mj_get_string(body, "token");
        if (!rm || !*rm || !tk) badReply("The app source bootstrap response has no remote and token.");
        if (manifestOut) {
            auto readOffer = [&](const mj_value *envelope) -> const char * {
                const mj_value *offer = mj_get(envelope, "bundle");
                if (!offer || offer->type == MJ_NULL) return nullptr;
                const char *manifest = mj_get_string(offer, "manifest");
                if (!manifest || !*manifest) bundleDownloadFailed("The app source bootstrap returned an invalid bundle offer.");
                return manifest;
            };
            const char *manifest = followedUpstreamBranch() == kRuneUpstreamBranch
                ? readOffer(mj_get(mj_get(json.get(), "channels"), kRuneUpstreamBranch)) : nullptr;
            if (manifestBranchOut) *manifestBranchOut = manifest ? kRuneUpstreamBranch : kLegacyUpstreamBranch;
            if (!manifest) manifest = readOffer(json.get());
            if (!manifest && requireBundle) bundleDownloadFailed("Stella has no published bundle offer yet.");
            *manifestOut = manifest ? manifest : "";
        }
        remote = rm;
        token = tk;
        appReleaseNoteRemote(rm);
    };
    if (setup) retrySetupNetwork(get);
    else get();
}

static const string &appReleasePins() {
    static const string pins = [] {
        string p = STELLA_APP_RELEASE_PUBLIC_KEY;
#if !STELLA_LAUNCHER_PUBLISHED_BUILD
        string override = trim(utf8(envVar(L"STELLA_APP_RELEASE_PUBLIC_KEY")));
        if (!override.empty()) p += " " + override;
#endif
        if (!sar_pins_valid(p.c_str())) LOG("release: the pinned app release key is malformed; every signed app release is refused");
        return p;
    }();
    return pins;
}

static bool appReleaseOn() { return sar_pins_present(appReleasePins().c_str()) != 0; }

static wstring appGitDir() { return P.app() + L"\\.git"; }

static std::mutex gAppReleaseLock;
static string gAppNamespace, gCloneRequires, gPublishedTip;
static SarStatement gPublishedRelease;
static int gPublishedVerdict = SAR_ABSENT;

static void appReleaseNoteRemote(const string &url) {
    char ns[96];
    if (!sar_namespace_from_url(url.c_str(), ns, sizeof ns)) return;
    std::lock_guard<std::mutex> lock(gAppReleaseLock);
    gAppNamespace = ns;
}

// The app source namespace this install takes releases from: its configured upstream remote first, then the
// remote it was handed; "" when it can't be told.
static string appReleaseNamespace() {
    char ns[96];
    if (exists(P.app() + L"\\.git")) {
        CmdResult r = gGit ? gGit->raw({"config", "--get", string("remote.") + kUpstreamRemoteName + ".url"}, P.app())
                           : CmdResult{};
        if (gGit && r.code == 0 && sar_namespace_from_url(trim(r.out).c_str(), ns, sizeof ns)) return ns;
    }
    {
        std::lock_guard<std::mutex> lock(gAppReleaseLock);
        if (!gAppNamespace.empty()) return gAppNamespace;
    }
    if (!O.source.empty() && sar_namespace_from_url(O.source.c_str(), ns, sizeof ns)) return ns;
    return "";
}

static bool appReleaseEngaged() { return sar_engaged(utf8(P.root).c_str()) != 0; }

// Fails unless a release with this verdict may be taken; with apply, raises the shared record to it first.
static void appReleaseAdmit(const string &commit, const string &branch, int verdict, const SarStatement &st, bool apply,
                            const char *kind) {
    char why[512] = "";
    string ns = appReleaseNamespace();
    if (sar_admit(utf8(P.root).c_str(), appReleasePins().c_str(), ns.empty() ? nullptr : ns.c_str(), branch.c_str(), verdict,
                  &st, apply ? 1 : 0, why, sizeof why) != 0)
        fail("the app release " + short12(commit) + " is refused: " + why);
    if (verdict == SAR_VALID && apply)
        LOG("release: %s carries a valid post-quantum release signature (%s, key %s, generation %lld)", short12(commit).c_str(),
            kind, st.key_id, st.generation);
}

// Fetches the upstream's release notes into gd when it publishes them.
static void fetchReleaseNotes(const string &gd, const string &target, const vector<std::pair<wstring, wstring>> &auth,
                              const wstring &cwd) {
    auto env = auth;
    env.emplace_back(L"GIT_HTTP_LOW_SPEED_LIMIT", L"1024");
    env.emplace_back(L"GIT_HTTP_LOW_SPEED_TIME", L"30");
    auto failed = [](const CmdResult &result, const char *what) {
        string detail = trim(result.err);
        if (detail.empty()) detail = result.timedOut ? "timed out" : format("exit %lu", result.code);
        string reason = string("git ") + what + " of the release notes failed: " + detail;
        if (result.timedOut || transientToolNetwork(detail)) downloadFailed(reason);
        fail(reason);
    };
    CmdResult listed = gGit->raw({"--git-dir", gd, "ls-remote", target, SAR_NOTES_REF}, cwd, env, 10 * 60);
    if (listed.timedOut || listed.code != 0) failed(listed, "ls-remote");
    if (listed.out.find(SAR_NOTES_REF) == string::npos) return;
    CmdResult result = gGit->raw({"--git-dir", gd, "fetch", "-q", "--no-tags", target, SAR_NOTES_REFSPEC}, cwd, env, 10 * 60);
    if (result.timedOut || result.code != 0) failed(result, "fetch");
}

// SAR_VALID, SAR_ABSENT or SAR_INVALID (why set) for commit's note in gd; SAR_ABSENT when no key is pinned.
static int checkReleaseNote(const string &gd, const string &commit, const string &branch, const wstring &cwd, SarStatement &st,
                            string &why) {
    memset(&st, 0, sizeof st);
    if (!appReleaseOn()) return SAR_ABSENT;
    CmdResult tree = gGit->raw({"--git-dir", gd, "rev-parse", "--verify", commit + "^{tree}"}, cwd);
    CmdResult listed = gGit->raw({"--git-dir", gd, "notes", string("--ref=") + SAR_NOTES_REF, "list"}, cwd);
    if (tree.code != 0 || listed.code != 0) {
        why = "could not read " + short12(commit) + "'s release note: " + trim(tree.code != 0 ? tree.err : listed.err);
        return SAR_INVALID;
    }
    string note;
    bool hasNote = false;
    std::istringstream lines(listed.out);
    for (string line; std::getline(lines, line);) {
        line = trim(line);
        size_t space = line.find(' ');
        if (space == string::npos || line.substr(space + 1) != commit) continue;
        CmdResult blob = gGit->raw({"--git-dir", gd, "cat-file", "blob", line.substr(0, space)}, cwd);
        if (blob.code != 0) {
            why = "could not read " + short12(commit) + "'s release note: " + trim(blob.err);
            return SAR_INVALID;
        }
        note = blob.out;
        hasNote = true;
        break;
    }
    char reason[512] = "";
    string ns = appReleaseNamespace();
    int verdict = sar_check_note(hasNote ? note.c_str() : nullptr, appReleasePins().c_str(), ns.empty() ? nullptr : ns.c_str(),
                                 commit.c_str(), trim(tree.out).c_str(), branch.c_str(), &st, reason, sizeof reason);
    if (verdict == SAR_INVALID) why = "the release note on " + short12(commit) + " is refused: " + reason;
    return verdict;
}

// Fails unless commit may be taken from the upstream, given its note in gd. verifiedAlready: a verified bundle
// manifest covers commit.
static void requireSourceRelease(const string &gd, const string &commit, const string &branch, bool verifiedAlready,
                                 const wstring &cwd, bool apply) {
    SarStatement st;
    string why;
    int verdict = checkReleaseNote(gd, commit, branch, cwd, st, why);
    if (verdict == SAR_INVALID) fail(why);
    if (verdict == SAR_ABSENT && verifiedAlready) return;
    appReleaseAdmit(commit, branch, verdict, st, apply, SAR_SOURCE_KIND);
}

// After the ratchet, a commit Stella goes back to must carry a valid release note or sit on top of one along its
// first parents (this install's own changes).
static bool knownGoodReleaseAllowed(const string &commit) {
    if (!appReleaseEngaged()) return true;
    if (!appReleaseOn()) return false;
    string gd = utf8(P.app() + L"\\.git"), branch = O.sourceRef.empty() ? followedUpstreamBranch() : O.sourceRef;
    CmdResult list = gGit->raw({"--git-dir", gd, "rev-list", "--first-parent", "-n", "300", commit}, P.app());
    if (list.code != 0) return false;
    std::istringstream lines(list.out);
    for (string line; std::getline(lines, line);) {
        SarStatement st;
        string why;
        if (checkReleaseNote(gd, trim(line), branch, P.app(), st, why) == SAR_VALID) return true;
    }
    return false;
}static void cloneSource() {
    progress("Downloading Stella…", 0.10, 0.30);
    wstring staging = P.appStaging();
    removeTree(staging);
    mkdirs(P.installRoot());
    // LF working tree regardless of PortableGit's system autocrlf, so scripts
    // and the signed tree read the same bytes on every OS.
    vector<string> args = {"clone", "--origin", kUpstreamRemoteName, "--config", "core.autocrlf=false",
                           "--config", "core.longpaths=true"};
    vector<std::pair<wstring, wstring>> env;
    string remote;
    if (!O.source.empty()) {
        remote = O.source;
        if (!O.sourceRef.empty()) { args.push_back("--branch"); args.push_back(O.sourceRef); }
    } else {
        string token;
        bootstrapAccess(remote, token, true);
        env = {{L"GIT_CONFIG_COUNT", L"2"},
               {L"GIT_CONFIG_KEY_0", L"http.extraHeader"},
               {L"GIT_CONFIG_VALUE_0", wide("Authorization: Bearer " + token)},
               {L"GIT_CONFIG_KEY_1", L"protocol.version"},
               {L"GIT_CONFIG_VALUE_1", L"1"}};
    }
    LOG("install: cloning %s", remote.c_str());
    string taken;
    if (O.source.empty()) {
        withUpstreamBranch([&](const string &branch) {
            vector<string> full = args;
            full.insert(full.end(), {"--branch", branch, remote, utf8(staging)});
            gGit->network(full, P.installRoot(), env, [&] { removeTree(staging); });
            taken = branch;
        });
        if (taken != kUpstreamBranch) {
            string gd = utf8(staging + L"\\.git"), remoteRef = string("refs/remotes/") + kUpstreamRemoteName + "/";
            gGit->run({"--git-dir", gd, "update-ref", remoteRef + kUpstreamBranch, remoteRef + taken}, P.installRoot());
            gGit->run({"--git-dir", gd, "branch", "-q", "-M", taken, kUpstreamBranch}, P.installRoot());
        }
    } else {
        args.push_back(remote);
        args.push_back(utf8(staging));
        gGit->network(args, P.installRoot(), env, [&] { removeTree(staging); });
        taken = O.sourceRef;
    }
    appReleaseNoteRemote(remote);
    {
        string gd = utf8(staging + L"\\.git");
        string head = gGit->run({"--git-dir", gd, "rev-parse", "--verify", "HEAD^{commit}"}, P.installRoot());
        if (taken.empty()) taken = followedUpstreamBranch();
        if (appReleaseOn()) fetchReleaseNotes(gd, kUpstreamRemoteName, env, P.installRoot());
        if (!gCloneRequires.empty()) {
            SarStatement st;
            string why;
            int verdict = checkReleaseNote(gd, head, taken, P.installRoot(), st, why);
            if (verdict == SAR_INVALID) fail(why);
            if (verdict != SAR_VALID)
                fail("the app release " + short12(head) +
                     " has no valid post-quantum release signature, which the verified bundle manifest it falls back from needs");
            if (head != gCloneRequires &&
                gGit->raw({"--git-dir", gd, "merge-base", "--is-ancestor", gCloneRequires, head}, P.installRoot()).code != 0)
                fail("the app source " + short12(head) + " does not contain the verified bundle manifest's " +
                     short12(gCloneRequires));
            appReleaseAdmit(head, taken, verdict, st, true, SAR_SOURCE_KIND);
        } else {
            requireSourceRelease(gd, head, taken, false, P.installRoot(), true);
        }
    }
    if (!MoveFileExW(staging.c_str(), P.app().c_str(), 0)) fail(format("could not move the checkout into place (error %lu)", GetLastError()));
    LOG("install: source at %s", gGit->run({"rev-parse", "HEAD"}, P.app()).c_str());
}

static wstring installDir() {
    string t = trim(utf8(envVar(L"STELLA_LAUNCHER_INSTALL_DIR")));
    wstring dir = t.empty() ? knownFolder(FOLDERID_LocalAppData) + L"\\Programs\\Stella" : wide(t);
    while (dir.size() > 3 && (dir.back() == L'\\' || dir.back() == L'/')) dir.pop_back();
    return dir;
}

static wstring installedLauncher() { return installDir() + L"\\Stella.exe"; }

static bool parseVersion(const string &text, unsigned long long &out) {
    string t = trim(text);
    if (t.empty() || t.size() > 18 || t.find_first_not_of("0123456789") != string::npos) return false;
    out = strtoull(t.c_str(), nullptr, 10);
    return true;
}

static unsigned long long launcherVersionOf(const wstring &exe) {
    try {
        CmdResult r = runCmd({exe, L"--version"}, parentDir(exe), currentEnvironment(), L"", 10);
        unsigned long long version = 0;
        if (!r.timedOut && r.code == 0 && parseVersion(r.out, version)) return version;
    } catch (const LauncherError &) {
    }
    return 0;
}

static bool readRegistryString(const wstring &key, const wchar_t *name, wstring &out) {
    DWORD bytes = 0;
    if (RegGetValueW(HKEY_CURRENT_USER, key.c_str(), name, RRF_RT_REG_SZ, nullptr, nullptr, &bytes) != ERROR_SUCCESS ||
        bytes < sizeof(wchar_t))
        return false;
    vector<wchar_t> buffer(bytes / sizeof(wchar_t) + 1, 0);
    if (RegGetValueW(HKEY_CURRENT_USER, key.c_str(), name, RRF_RT_REG_SZ, nullptr, buffer.data(), &bytes) != ERROR_SUCCESS)
        return false;
    out = buffer.data();
    return true;
}

static bool writeRegistryString(const wstring &key, const wchar_t *name, const wstring &value) {
    return RegSetKeyValueW(HKEY_CURRENT_USER, key.c_str(), name, REG_SZ, value.c_str(),
                           (DWORD)((value.size() + 1) * sizeof(wchar_t))) == ERROR_SUCCESS;
}

static wstring commandProgram(const wstring &command) {
    wstring t = command;
    size_t start = t.find_first_not_of(L" \t");
    if (start == wstring::npos) return wstring();
    if (t[start] == L'"') {
        size_t end = t.find(L'"', start + 1);
        return end == wstring::npos ? t.substr(start + 1) : t.substr(start + 1, end - start - 1);
    }
    size_t end = t.find_first_of(L" \t", start);
    return t.substr(start, end == wstring::npos ? wstring::npos : end - start);
}

static bool startsWithPath(const wstring &path, const wstring &dir) {
    return path.size() > dir.size() && _wcsnicmp(path.c_str(), dir.c_str(), dir.size()) == 0 &&
           (path[dir.size()] == L'\\' || path[dir.size()] == L'/');
}

static void registerUrlScheme(const wstring &launcher) {
    const wstring key = L"Software\\Classes\\stella";
    const wstring commandKey = key + L"\\shell\\open\\command";
    const wstring command = L"\"" + launcher + L"\" \"%1\"";
    wstring current, marker;
    bool has = readRegistryString(commandKey, nullptr, current);
    bool ours = readRegistryString(key, L"StellaLauncher", marker);
    if (has && ours && _wcsicmp(current.c_str(), command.c_str()) == 0) return;
    if (has && !ours) {
        wstring program = commandProgram(current);
        const wchar_t *name = PathFindFileNameW(program.c_str());
        ours = (name && _wcsicmp(name, L"Stella.exe") == 0) || startsWithPath(program, P.root) ||
               startsWithPath(program, installDir());
        if (!ours) {
            LOG("install: stella:// links open %s, which isn't Stella; leaving it", utf8(program).c_str());
            return;
        }
    }
    bool ok = writeRegistryString(key, nullptr, L"URL:Stella") && writeRegistryString(key, L"URL Protocol", L"") &&
              writeRegistryString(key + L"\\DefaultIcon", nullptr, L"\"" + launcher + L"\",0") &&
              writeRegistryString(commandKey, nullptr, command) && writeRegistryString(key, L"StellaLauncher", launcher);
    if (ok) {
        LOG("install: stella:// links open %s", utf8(launcher).c_str());
        SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, nullptr, nullptr);
    } else {
        LOG("install: could not register stella:// links (error %lu)", GetLastError());
    }
}

static void replaceInstalledLauncher(const wstring &self, const wstring &target) {
    if (_wcsicmp(self.c_str(), target.c_str()) == 0) return;
    unsigned long long installed = 0;
    if (exists(target) && (installed = launcherVersionOf(target)) > kLauncherVersion) {
        LOG("install: %s is %llu, newer than this %llu; leaving it", utf8(target).c_str(), installed, kLauncherVersion);
        return;
    }
    wstring staging = target + L".new";
    if (CopyFileW(self.c_str(), staging.c_str(), FALSE) &&
        MoveFileExW(staging.c_str(), target.c_str(), MOVEFILE_REPLACE_EXISTING))
        LOG("install: copied the launcher to %s", utf8(target).c_str());
    else
        LOG("install: could not copy the launcher to %s (error %lu)", utf8(target).c_str(), GetLastError());
}

static void installSelf() {
    wstring dir = installDir();
    wstring target = installedLauncher();
    wstring self = modulePath();
    mkdirs(dir);
    if (!gTrialPipe) replaceInstalledLauncher(self, target);
    registerUrlScheme(exists(target) ? target : self);
    wstring programs = knownFolder(FOLDERID_Programs);
    if (programs.empty()) return;
    wstring link = programs + L"\\Stella.lnk";
    IShellLinkW *shell = nullptr;
    if (FAILED(CoCreateInstance(CLSID_ShellLink, nullptr, CLSCTX_INPROC_SERVER, IID_IShellLinkW, (void **)&shell))) return;
    shell->SetPath(target.c_str());
    shell->SetWorkingDirectory(dir.c_str());
    shell->SetIconLocation(target.c_str(), 0);
    shell->SetDescription(L"Stella");
    IPropertyStore *store = nullptr;
    if (SUCCEEDED(shell->QueryInterface(IID_IPropertyStore, (void **)&store))) {
        PROPVARIANT value;
        PropVariantInit(&value);
        size_t bytes = (wcslen(kAppUserModelID) + 1) * sizeof(wchar_t);
        value.vt = VT_LPWSTR;
        value.pwszVal = (LPWSTR)CoTaskMemAlloc(bytes);
        memcpy(value.pwszVal, kAppUserModelID, bytes);
        store->SetValue(PKEY_AppUserModel_ID, value);
        store->Commit();
        PropVariantClear(&value);
        store->Release();
    }
    IPersistFile *file = nullptr;
    if (SUCCEEDED(shell->QueryInterface(IID_IPersistFile, (void **)&file))) {
        if (SUCCEEDED(file->Save(link.c_str(), TRUE))) LOG("install: wrote %s", utf8(link).c_str());
        file->Release();
    }
    shell->Release();
}

// Which stella.sh page this launcher was downloaded from, for Stella's first run: the
// browser records the download's address on the file (Mark of the Web, the
// :Zone.Identifier stream's HostUrl and ReferrerUrl), and this passes the stella.sh ones on
// in <root>\download-source, one per line, which install-source.ts reads ahead of looking
// through Downloads (where the file may be gone by then). Nothing else is passed on, and
// nothing happens when the stream isn't there.
static bool isStellaAddress(const string &url) {
    if (url.size() > 2048) return false;
    for (unsigned char c : url)
        if (c <= 0x20 || c == 0x7f) return false;
    size_t start;
    if (_strnicmp(url.c_str(), "https://", 8) == 0) start = 8;
    else if (_strnicmp(url.c_str(), "http://", 7) == 0) start = 7;
    else return false;
    size_t end = url.find_first_of("/?#", start);
    string host = url.substr(start, end == string::npos ? string::npos : end - start);
    if (host.find('@') != string::npos) return false;
    size_t colon = host.find(':');
    if (colon != string::npos) host.resize(colon);
    for (auto &c : host) c = (char)tolower((unsigned char)c);
    const string suffix = ".stella.sh";
    return host == "stella.sh" ||
           (host.size() > suffix.size() && host.compare(host.size() - suffix.size(), suffix.size(), suffix) == 0);
}

static void handOverDownloadSource() {
    string zone;
    if (!readFile(modulePath() + L":Zone.Identifier", zone)) return;
    string urls;
    for (auto &raw : splitLines(zone)) {
        string line = trim(raw);
        size_t eq = line.find('=');
        if (eq == string::npos) continue;
        string key = trim(line.substr(0, eq));
        if (_stricmp(key.c_str(), "HostUrl") != 0 && _stricmp(key.c_str(), "ReferrerUrl") != 0) continue;
        string url = trim(line.substr(eq + 1));
        if (isStellaAddress(url)) urls += url + "\n";
    }
    if (urls.empty()) return;
    wstring file = P.root + L"\\download-source";
    string existing;
    if (readFile(file, existing) && existing == urls) return;
    mkdirs(P.root);
    if (writeFileAtomic(file, urls)) LOG("install: noted the stella.sh address this launcher was downloaded from");
}

static std::mutex gUpdateLock;
static unsigned long long gStagedVersion = 0;

enum class CheckResult { Off, Pending, Current, Staged, Failed };

static std::mutex gCheckLock;
static CheckResult gFirstCheck = CheckResult::Off;
static string gCheckStatus;
static double gCheckFrom = 0, gCheckTo = 0;
static unsigned gCheckSeq = 0;
static std::condition_variable gCheckWake;
static bool gUpdatesOn = false, gCheckRequested = false;
static unsigned gChecksDone = 0;
static CheckResult gLastCheck = CheckResult::Off;

static void reportUpdate(const string &status, double from, double to) {
    std::lock_guard<std::mutex> lock(gCheckLock);
    gCheckStatus = status;
    gCheckFrom = from;
    gCheckTo = to;
    gCheckSeq++;
}

static string checksumFor(const string &sums, const string &name) {
    for (auto &raw : splitLines(sums)) {
        string line = trim(raw);
        if (line.size() < 66 || line[64] != ' ') continue;
        string file = trim(line.substr(65));
        if (!file.empty() && file[0] == '*') file.erase(0, 1);
        string hash = line.substr(0, 64);
        if (file == name && hash.find_first_not_of("0123456789abcdefABCDEF") == string::npos) return hash;
    }
    return string();
}

// A publisher name as the signing certificate spells it, reduced to what identifies the company:
// no case, commas, periods or repeated spaces. "FromYou, LLC" (the DigiCert certificate) and
// "FROMYOU, LLC" or "FromYou LLC" (the same validated company as another CA writes it) all match,
// so a launcher installed today still takes updates signed through a different signing service.
static wstring publisherKey(const wstring &name) {
    wstring key;
    for (wchar_t c : name) {
        if (c == L',' || c == L'.') continue;
        if (iswspace(c)) {
            if (!key.empty() && key.back() != L' ') key.push_back(L' ');
            continue;
        }
        key.push_back((wchar_t)towlower(c));
    }
    while (!key.empty() && key.back() == L' ') key.pop_back();
    return key;
}

static wstring releaseRatchetPath() { return P.root + L"\\" + wide(SPQ_RELEASE_RATCHET_FILE); }

// A record that can't be looked at counts as there.
static bool releaseRatcheted() {
    if (GetFileAttributesW(releaseRatchetPath().c_str()) != INVALID_FILE_ATTRIBUTES) return true;
    DWORD error = GetLastError();
    return error != ERROR_FILE_NOT_FOUND && error != ERROR_PATH_NOT_FOUND;
}

static wstring stagedProvenancePath();
static bool stagedTrustedLocked();

// The release's hybrid signature (pq/stella_pq.h) against the pinned key, on top of the Authenticode
// check. Once one verifies here this install records it, and from then on (enforcing) a release
// without a valid hybrid signature is refused; before that, an unpublished one is let through.
static bool releaseSignatureCheck(const wstring &base, unsigned long long version, const string &sums, bool enforcing) {
    if (!*kReleasePublicKey) {
        if (enforcing && releaseRatcheted())
            fail("this launcher pins no post-quantum release key, which every release must be checked with here now");
        return false;
    }
    HttpResponse r = http(base + L"/" + wide(SPQ_RELEASE_SIGNATURE_FILE), L"GET", string(), L"");
    if (r.status == 404 || r.status == 410) {
        if (enforcing && releaseRatcheted())
            fail(format("%llu has no post-quantum signature, which every release must have here now", version));
        return false;
    }
    if (r.status != 200) {
        if (enforcing) fail(format("%s returned HTTP %lu", SPQ_RELEASE_SIGNATURE_FILE, r.status));
        return false;
    }
    size_t keyLen = 0, sigLen = 0;
    unsigned char *key = spq_unbase64(kReleasePublicKey, &keyLen), *sig = spq_unbase64(r.body.c_str(), &sigLen);
    bool ok = spq_release_verify(key, keyLen, version, sums.data(), sums.size(), sig, sigLen) == 1;
    free(key);
    free(sig);
    if (!ok) {
        if (enforcing) fail(string(SPQ_RELEASE_SIGNATURE_FILE) + " does not verify against the pinned key");
        LOG("update: %s does not verify against the pinned key", SPQ_RELEASE_SIGNATURE_FILE);
        return false;
    }
    if (!releaseRatcheted()) {
        // Published under gUpdateLock, which a trial holds from its final check through CreateProcess, so the
        // candidate starts under the policy from either before or after this, never a mix. A staged launcher
        // claimed for a trial is cleaned up once the trial lets it go.
        std::lock_guard<std::mutex> lock(gUpdateLock);
        if (!writeFileAtomic(releaseRatchetPath(), SPQ_RELEASE_ALG "\n")) {
            if (enforcing) fail("could not record that releases need a post-quantum signature here");
            LOG("update: could not record that releases need a post-quantum signature here");
            return false;
        }
        LOG("update: %llu carries a valid post-quantum signature; releases without one are refused from now on", version);
        if (!gTrialRunning) stagedTrustedLocked();
    }
    return true;
}

static void verifySigner(const wstring &path) {
    WINTRUST_FILE_INFO file;
    ZeroMemory(&file, sizeof(file));
    file.cbStruct = sizeof(file);
    file.pcwszFilePath = path.c_str();
    WINTRUST_DATA data;
    ZeroMemory(&data, sizeof(data));
    data.cbStruct = sizeof(data);
    data.dwUIChoice = WTD_UI_NONE;
    data.fdwRevocationChecks = WTD_REVOKE_WHOLECHAIN;
    data.dwUnionChoice = WTD_CHOICE_FILE;
    data.pFile = &file;
    data.dwStateAction = WTD_STATEACTION_VERIFY;
    data.dwProvFlags = WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT;
    GUID action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    LONG status = WinVerifyTrust((HWND)INVALID_HANDLE_VALUE, &action, &data);
    wstring signer;
    if (status == ERROR_SUCCESS) {
        CRYPT_PROVIDER_DATA *provider = WTHelperProvDataFromStateData(data.hWVTStateData);
        CRYPT_PROVIDER_SGNR *sgnr = provider ? WTHelperGetProvSignerFromChain(provider, 0, FALSE, 0) : nullptr;
        CRYPT_PROVIDER_CERT *cert = sgnr ? WTHelperGetProvCertFromChain(sgnr, 0) : nullptr;
        wchar_t name[256];
        if (cert && cert->pCert && CertGetNameStringW(cert->pCert, CERT_NAME_SIMPLE_DISPLAY_TYPE, 0, nullptr, name, 256) > 1)
            signer = name;
    }
    data.dwStateAction = WTD_STATEACTION_CLOSE;
    WinVerifyTrust((HWND)INVALID_HANDLE_VALUE, &action, &data);
    if (status != ERROR_SUCCESS) fail(format("its signature does not verify (0x%08lx)", (unsigned long)status));
    if (signer.empty() || publisherKey(signer) != publisherKey(kUpdateSigner)) fail("it is signed by \"" + utf8(signer) + "\", not " + utf8(kUpdateSigner));
}

static wstring stagedUpdatePath() { return installedLauncher() + L".update"; }

struct TrialRecord {
    unsigned long long candidate = 0;
    unsigned long long attempts = 0;
    unsigned long long refused = 0;
};


static wstring trialFile() { return P.root + L"\\launcher-trial.json"; }

static TrialRecord trialRead() {
    TrialRecord t;
    string text;
    if (!readFile(trialFile(), text)) return t;
    mj_value *json = mj_parse(text.data(), text.size());
    double v = 0;
    if (json && mj_get_number(json, "candidate", &v) && v > 0 && v < 1e15) t.candidate = (unsigned long long)v;
    if (json && mj_get_number(json, "attempts", &v) && v > 0 && v < 1e15) t.attempts = (unsigned long long)v;
    if (json && mj_get_number(json, "refused", &v) && v > 0 && v < 1e15) t.refused = (unsigned long long)v;
    mj_free(json);
    return t;
}

static void trialWrite(const TrialRecord &t) {
    string text = format("{\"candidate\":%llu,\"attempts\":%llu,\"refused\":%llu}\n", t.candidate, t.attempts, t.refused);
    wstring path = trialFile(), tmp = path + L".tmp-" + std::to_wstring(GetCurrentProcessId());
    HANDLE h = CreateFileW(tmp.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    bool ok = h != INVALID_HANDLE_VALUE;
    if (ok) {
        DWORD written = 0;
        ok = WriteFile(h, text.data(), (DWORD)text.size(), &written, nullptr) && written == text.size() && FlushFileBuffers(h);
        CloseHandle(h);
    }
    if (!ok || !MoveFileExW(tmp.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        LOG("update: could not write %s (error %lu)", utf8(path).c_str(), GetLastError());
        DeleteFileW(tmp.c_str());
    }
}

static unsigned long long trialRefusedVersion() {
    std::lock_guard<std::mutex> lock(gTrialLock);
    return trialRead().refused;
}

static wstring stagedProvenancePath() { return stagedUpdatePath() + L".hybrid"; }

// Once ratcheted, a staged launcher runs (even for --version) only when it was staged from a release
// whose hybrid signature verified: <staged>.hybrid holds the sha256 that release listed for it. The caller
// holds gUpdateLock, which stageUpdate holds while it writes the record and the file.
static bool stagedVouchedLocked() {
    wstring staged = stagedUpdatePath(), mark = stagedProvenancePath();
    if (!releaseRatcheted() || !exists(staged)) return true;
    string recorded, actual;
    try {
        if (readFile(mark, recorded)) actual = sha256File(staged);
    } catch (const LauncherError &) {
        actual.clear();
    }
    return !actual.empty() && _stricmp(trim(recorded).c_str(), actual.c_str()) == 0;
}

// The check, removing the staged launcher (and forgetting it was staged) when it falls short. Not called
// while a trial has claimed the staged launcher.
static bool stagedTrustedLocked() {
    if (stagedVouchedLocked()) return true;
    wstring staged = stagedUpdatePath(), mark = stagedProvenancePath();
    DeleteFileW(staged.c_str());
    DeleteFileW(mark.c_str());
    gStagedVersion = 0;
    LOG("update: removed the staged launcher %s: it wasn't staged from a release with a valid post-quantum signature",
        utf8(staged).c_str());
    return false;
}

static void stageUpdate(const wstring &download, unsigned long long version, const string &hybridSha256) {
    std::lock_guard<std::mutex> lock(gUpdateLock);
    // A trial claims the staged launcher under this lock; it isn't replaced while one is being started or runs.
    if (gTrialRunning) fail("a launcher went on trial meanwhile; staging later");
    wstring staged = stagedUpdatePath(), mark = stagedProvenancePath();
    if (hybridSha256.empty() ? !DeleteFileW(mark.c_str()) && GetLastError() != ERROR_FILE_NOT_FOUND
                             : !writeFileAtomic(mark, hybridSha256 + "\n"))
        fail("could not record how the update was verified");
    if (!MoveFileExW(download.c_str(), staged.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH))
        fail(format("could not stage the update at %s (error %lu)", utf8(staged).c_str(), GetLastError()));
    gStagedVersion = version;
    LOG("update: staged %llu at %s", version, utf8(staged).c_str());
}

static void finishSelfUpdate() {
    wstring self = modulePath(), installed = installedLauncher();
    if (_wcsicmp(self.c_str(), stagedUpdatePath().c_str()) != 0) return;
    if (MoveFileExW(self.c_str(), installed.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        gSelfPath = installed;
        LOG("update: %llu is now the installed launcher %s", kLauncherVersion, utf8(installed).c_str());
    } else {
        LOG("update: could not put %llu in place of %s (error %lu); running from %s until the next start",
            kLauncherVersion, utf8(installed).c_str(), GetLastError(), utf8(self).c_str());
    }
}

static unsigned long long stagedLauncherVersion();

static CheckResult checkForUpdate(const wstring &base, bool skipSignature) {
    LOG("update: checking %s/VERSION (this is %llu)", utf8(base).c_str(), kLauncherVersion);
    HttpResponse r = http(base + L"/VERSION", L"GET", string(), L"");
    if (r.status != 200) fail(format("VERSION returned HTTP %lu", r.status));
    unsigned long long available = 0, staged;
    // A build number as sign-launcher-release.ts signs it: decimal 1..2147483647, no leading zero.
    if (!parseVersion(r.body, available) || available == 0 || available > 2147483647ULL || trim(r.body)[0] == '0')
        fail("VERSION is not a build number: " + trim(r.body).substr(0, 40));
    {
        std::lock_guard<std::mutex> lock(gUpdateLock);
        staged = gStagedVersion;
    }
    unsigned long long onDisk = stagedLauncherVersion();
    if (onDisk > staged) staged = onDisk;
    if (available <= kLauncherVersion || available <= staged) {
        LOG("update: up to date (available %llu%s)", available, staged ? format(", staged %llu", staged).c_str() : "");
        if (*kReleasePublicKey && !releaseRatcheted()) {
            try {
                HttpResponse sums = http(base + L"/SHA256SUMS", L"GET", string(), L"");
                if (sums.status == 200) releaseSignatureCheck(base, available, sums.body, false);
            } catch (const LauncherError &e) {
                LOG("update: %s", e.message.c_str());
            }
        }
        return CheckResult::Current;
    }
    if (available == trialRefusedVersion()) {
        LOG("update: %llu failed its trial here; waiting for a newer launcher", available);
        return CheckResult::Current;
    }
    if (gTrialRunning) fail("a launcher is on trial; checking again later");
    LOG("update: %llu available", available);
    reportUpdate("Downloading update…", 0.05, 0.7);
    r = http(base + L"/SHA256SUMS", L"GET", string(), L"");
    if (r.status != 200) fail(format("SHA256SUMS returned HTTP %lu", r.status));
    if (r.body.find('\0') != string::npos) fail("SHA256SUMS holds a NUL byte");
    bool hybrid = releaseSignatureCheck(base, available, r.body, true);
    string expected = checksumFor(r.body, "Stella.exe");
    if (expected.empty()) fail("SHA256SUMS has no Stella.exe");

    wstring dir = installDir();
    mkdirs(dir);
    wstring update = installedLauncher() + L".download";
    DeleteFileW(update.c_str());
    try {
        r = http(base + L"/Stella.exe", L"GET", string(), update);
        if (r.status != 200) fail(format("Stella.exe returned HTTP %lu", r.status));
        string actual = sha256File(update);
        if (_stricmp(actual.c_str(), expected.c_str()) != 0)
            fail("Stella.exe's sha256 is " + actual + ", SHA256SUMS says " + expected);
        reportUpdate("Setting things up…", 0.7, 0.95);
        if (skipSignature) LOG("update: not checking the signature (STELLA_LAUNCHER_UPDATE_SKIP_SIGNATURE)");
        else verifySigner(update);
        CmdResult probe = runCmd({update, L"--version"}, dir, currentEnvironment(), L"", 30);
        string said = trim(probe.out);
        if (probe.timedOut || probe.code != 0 || said != format("%llu", available))
            fail(format("Stella.exe --version printed \"%s\" (exit %lu%s), not %llu", said.substr(0, 40).c_str(), probe.code,
                        probe.timedOut ? ", timed out" : "", available));
        LOG("update: verified %llu (sha256 %s%s, --version %s)", available, short12(actual).c_str(),
            skipSignature ? "" : ", signed by " STELLA_UPDATE_SIGNER, said.c_str());
        if (gTrialRunning) fail("a launcher went on trial meanwhile; staging later");
        stageUpdate(update, available, hybrid ? actual : string());
    } catch (...) {
        DeleteFileW(update.c_str());
        throw;
    }
    return CheckResult::Staged;
}

static void startUpdateChecks() {
    if (gTrialPipe || gUpdatesOn) return;
    wstring base = wide(trim(utf8(envVar(L"STELLA_LAUNCHER_UPDATE_URL"))));
    bool overridden = !base.empty();
    if (!overridden && (kLauncherVersion == 0 || O.selfTest || P.isolated)) {
        LOG("update: off (version %llu%s%s)", kLauncherVersion, O.selfTest ? ", self-test" : "", P.isolated ? ", test root" : "");
        return;
    }
    if (!overridden) base = kDefaultUpdateURL;
    while (!base.empty() && base.back() == L'/') base.pop_back();
    bool skipSignature = overridden && trim(utf8(envVar(L"STELLA_LAUNCHER_UPDATE_SKIP_SIGNATURE"))) == "1";
    double delay = envSeconds(L"STELLA_LAUNCHER_UPDATE_DELAY_SECONDS", 0);
    double interval = envSeconds(L"STELLA_LAUNCHER_UPDATE_INTERVAL_SECONDS", kUpdateIntervalMs / 1000.0);
    if (interval < 5) interval = 5;
    gFirstCheck = CheckResult::Pending;
    gUpdatesOn = true;
    std::thread([base, skipSignature, delay, interval]() {
        CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        auto wall = []() { return (double)time(nullptr); };
        double due = wall() + delay;
        for (;;) {
            {
                std::unique_lock<std::mutex> lock(gCheckLock);
                while (!gCheckRequested && wall() < due) {
                    double left = due - wall();
                    gCheckWake.wait_for(lock, std::chrono::milliseconds((long long)((left > 300 ? 300 : left) * 1000) + 1));
                }
                gCheckRequested = false;
            }
            CheckResult result = CheckResult::Failed;
            try {
                result = checkForUpdate(base, skipSignature);
            } catch (const LauncherError &e) {
                LOG("update: failed: %s", e.message.c_str());
            } catch (const std::exception &e) {
                LOG("update: failed: %s", e.what());
            }
            {
                std::lock_guard<std::mutex> lock(gCheckLock);
                if (gFirstCheck == CheckResult::Pending) gFirstCheck = result;
                gLastCheck = result;
                gChecksDone++;
                gCheckStatus.clear();
            }
            gCheckWake.notify_all();
            due = wall() + (result == CheckResult::Failed && interval > 3600 ? 3600 : interval);
        }
    }).detach();
}

static CheckResult checkForUpdateNow(double timeout) {
    if (!gUpdatesOn) return CheckResult::Off;
    unsigned done;
    {
        std::lock_guard<std::mutex> lock(gCheckLock);
        done = gChecksDone;
        gCheckRequested = true;
    }
    gCheckWake.notify_all();
    ULONGLONG deadline = GetTickCount64() + (ULONGLONG)(timeout * 1000);
    unsigned seen = 0;
    for (;;) {
        CheckResult result = CheckResult::Pending;
        string status;
        double from, to;
        unsigned seq;
        {
            std::lock_guard<std::mutex> lock(gCheckLock);
            if (gChecksDone != done) result = gLastCheck;
            status = gCheckStatus;
            from = gCheckFrom;
            to = gCheckTo;
            seq = gCheckSeq;
        }
        if (!status.empty() && seq != seen) {
            seen = seq;
            progress(status, from, to);
        }
        if (result != CheckResult::Pending || GetTickCount64() >= deadline) return result;
        Sleep(100);
    }
}

struct FileIdentity {
    bool known = false;
    DWORD volume = 0, indexHigh = 0, indexLow = 0, sizeHigh = 0, sizeLow = 0;
    FILETIME written = {0, 0};
    bool sameFile(const FileIdentity &o) const {
        return known && o.known && volume == o.volume && indexHigh == o.indexHigh && indexLow == o.indexLow;
    }
    bool sameContent(const FileIdentity &o) const {
        return sameFile(o) && sizeHigh == o.sizeHigh && sizeLow == o.sizeLow &&
               written.dwLowDateTime == o.written.dwLowDateTime && written.dwHighDateTime == o.written.dwHighDateTime;
    }
};

static FileIdentity fileIdentity(const wstring &path) {
    FileIdentity id;
    HANDLE h = CreateFileW(path.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                           nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return id;
    BY_HANDLE_FILE_INFORMATION info;
    if (GetFileInformationByHandle(h, &info)) {
        id.known = true;
        id.volume = info.dwVolumeSerialNumber;
        id.indexHigh = info.nFileIndexHigh;
        id.indexLow = info.nFileIndexLow;
        id.sizeHigh = info.nFileSizeHigh;
        id.sizeLow = info.nFileSizeLow;
        id.written = info.ftLastWriteTime;
    }
    CloseHandle(h);
    return id;
}

static FileIdentity gOwnImage;

static void rememberOwnImage() {
    wchar_t self[MAX_PATH * 2];
    DWORD n = GetModuleFileNameW(nullptr, self, (DWORD)(sizeof(self) / sizeof(self[0])));
    if (n > 0 && n < sizeof(self) / sizeof(self[0])) gOwnImage = fileIdentity(self);
}

struct LauncherProbe {
    std::mutex lock;
    FileIdentity probed;
    unsigned long long version = 0;
};

static unsigned long long newerLauncherAt(const wstring &path, LauncherProbe &cache) {
    FileIdentity id = fileIdentity(path);
    if (!id.known || id.sameFile(gOwnImage)) return 0;
    std::lock_guard<std::mutex> lock(cache.lock);
    if (!id.sameContent(cache.probed)) {
        unsigned long long version = 0;
        try {
            CmdResult probe = runCmd({path, L"--version"}, installDir(), currentEnvironment(), L"", 30);
            if (!probe.timedOut && probe.code == 0 && !parseVersion(probe.out, version)) version = 0;
        } catch (const LauncherError &e) {
            LOG("update: could not ask %s its version: %s", utf8(path).c_str(), e.message.c_str());
        }
        cache.probed = id;
        cache.version = version;
    }
    return cache.version > kLauncherVersion ? cache.version : 0;
}

static LauncherProbe gInstalledProbe, gStagedProbe;

static unsigned long long stagedLauncherVersion(wstring *where) {
    if (kLauncherVersion == 0 || O.selfTest) return 0;
    wstring installed = installedLauncher(), staged = stagedUpdatePath();
    unsigned long long refused = trialRefusedVersion(), atStaged = 0;
    unsigned long long atInstalled = newerLauncherAt(installed, gInstalledProbe);
    {
        // The staged file's check, probe and removal hold the lock stageUpdate replaces it under, so each
        // decision is about the file it looked at. A staged launcher that fails the provenance check is
        // neither probed nor offered, whether or not removing it worked.
        std::lock_guard<std::mutex> lock(gUpdateLock);
        if (!gTrialRunning && stagedTrustedLocked()) atStaged = newerLauncherAt(staged, gStagedProbe);
        if (atStaged && atStaged == refused) {
            if (DeleteFileW(staged.c_str())) LOG("update: removed %s: %llu failed its trial here", utf8(staged).c_str(), atStaged);
            if (gStagedVersion == atStaged) gStagedVersion = 0;
            atStaged = 0;
        }
    }
    if (!atInstalled && !atStaged) return 0;
    if (where) *where = atStaged > atInstalled ? staged : installed;
    return atStaged > atInstalled ? atStaged : atInstalled;
}

static unsigned long long stagedLauncherVersion() { return stagedLauncherVersion(nullptr); }

// Stella's job: every process Stella starts runs in it, for this launcher's whole life (across relaunches, so a
// runtime the next start reuses stays in it). While an engine runs it kills what is in it when it closes
// (KILL_ON_JOB_CLOSE): a launcher that is killed or crashes takes the whole tree along. Between runs and once Stella
// has ended, it doesn't, so what Stella let go (git finishing, an app it opened that didn't break away) lives on.
// Processes started to outlive Stella break away (BREAKAWAY_OK; the engine spawns detached children with
// CREATE_BREAKAWAY_FROM_JOB). A launcher on trial also holds the job of the launcher that started it
// (STELLA_LAUNCHER_TRIAL_JOB, inherited), where the previous run's runtimes are, and arms and lets it go with its own.
static HANDLE gStellaJob = nullptr, gEarlierJob = nullptr;
static std::mutex gStellaJobLock;

static void armJob(HANDLE job, bool kill) {
    if (!job) return;
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits;
    ZeroMemory(&limits, sizeof(limits));
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_BREAKAWAY_OK | (kill ? JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE : 0);
    SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits));
}

static HANDLE stellaJob() {
    std::lock_guard<std::mutex> lock(gStellaJobLock);
    if (gStellaJob) return gStellaJob;
    gStellaJob = CreateJobObjectW(nullptr, nullptr);
    if (!gStellaJob) {
        LOG("supervisor: could not make a job for Stella (error %lu); its processes are followed one by one", GetLastError());
        return nullptr;
    }
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits;
    ZeroMemory(&limits, sizeof(limits));
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_BREAKAWAY_OK;
    if (!SetInformationJobObject(gStellaJob, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) {
        LOG("supervisor: could not set up Stella's job (error %lu); its processes are followed one by one", GetLastError());
        CloseHandle(gStellaJob);
        gStellaJob = nullptr;
    }
    return gStellaJob;
}

// An engine started (kill = true) or ended (false): Stella's job, and the earlier launcher's, kill on close only while
// one runs.
static void armStellaJobs(bool kill) {
    std::lock_guard<std::mutex> lock(gStellaJobLock);
    armJob(gStellaJob, kill);
    armJob(gEarlierJob, kill);
}

// The job handed over by the launcher that started this one on trial: kept, so that what its last run left (a
// runtime this start reuses) ends with this launcher too.
static void adoptEarlierJob() {
    wstring value = envVar(L"STELLA_LAUNCHER_TRIAL_JOB");
    SetEnvironmentVariableW(L"STELLA_LAUNCHER_TRIAL_JOB", nullptr);
    if (value.empty()) return;
    HANDLE job = (HANDLE)(ULONG_PTR)_wcstoui64(value.c_str(), nullptr, 10);
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info;
    if (!job || !QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &info, sizeof(info), nullptr)) {
        LOG("launcher: the job handed over isn't one; not using it");
        return;
    }
    SetHandleInformation(job, HANDLE_FLAG_INHERIT, 0);
    gEarlierJob = job;
    LOG("launcher: holding the job of the launcher that started this one (%lu process(es) in it)", info.ActiveProcesses);
}
static bool trialRun(const wstring &exe, unsigned long long version, bool show) {
    if (gLockHandle == INVALID_HANDLE_VALUE) return false;
    // Claim the staged launcher under the lock stageUpdate takes and check it again: from here until the trial
    // ends (or doesn't start) no update replaces it, so what runs is the file that passed the provenance check
    // and answers --version with the version being tried.
    {
        std::lock_guard<std::mutex> lock(gUpdateLock);
        if (gTrialRunning) {
            LOG("update: a launcher is already on trial");
            return false;
        }
        if (!stagedTrustedLocked()) return false;
        gTrialRunning = true;
    }
    if (newerLauncherAt(exe, gStagedProbe) != version) {
        LOG("update: %s no longer answers --version with %llu; not trying it this time", utf8(exe).c_str(), version);
        gTrialRunning = false;
        return false;
    }
    FileIdentity staged = fileIdentity(exe);
    {
        std::lock_guard<std::mutex> lock(gTrialLock);
        TrialRecord t = trialRead();
        t.attempts = t.candidate == version ? t.attempts + 1 : 1;
        t.candidate = version;
        if (t.attempts > 2) {
            LOG("update: %llu was tried twice without an answer; refusing it", version);
            t.candidate = t.attempts = 0;
            t.refused = version;
            trialWrite(t);
            DeleteFileW(exe.c_str());
            std::lock_guard<std::mutex> update(gUpdateLock);
            if (gStagedVersion == version) gStagedVersion = 0;
            gTrialRunning = false;
            return false;
        }
        trialWrite(t);
    }
    SECURITY_ATTRIBUTES sa = {sizeof(sa), nullptr, TRUE};
    HANDLE readEnd = nullptr, writeEnd = nullptr, lockForChild = nullptr;
    if (!CreatePipe(&readEnd, &writeEnd, &sa, 0)) {
        gTrialRunning = false;
        return false;
    }
    SetHandleInformation(readEnd, HANDLE_FLAG_INHERIT, 0);
    if (!DuplicateHandle(GetCurrentProcess(), gLockHandle, GetCurrentProcess(), &lockForChild, 0, TRUE,
                         DUPLICATE_SAME_ACCESS)) {
        CloseHandle(readEnd);
        CloseHandle(writeEnd);
        gTrialRunning = false;
        return false;
    }
    vector<wstring> argv = {exe, L"--start", L"--trial",
                            std::to_wstring((unsigned long long)(ULONG_PTR)lockForChild) + L":" +
                                std::to_wstring((unsigned long long)(ULONG_PTR)writeEnd) + L":" +
                                std::to_wstring(GetCurrentProcessId()) + L":1"};
    if (show) argv.push_back(L"--show");
    if (O.backendArg) {
        argv.push_back(L"--backend");
        argv.push_back(O.backend);
    }
    vector<wstring> links = takeOpenUrls();
    argv.insert(argv.end(), links.begin(), links.end());
    quietForChild(quietNow());
    // Stella's job goes along (inherited), so the run this one ended can't leave a runtime outside any live job.
    HANDLE jobForChild = nullptr;
    if (HANDLE own = stellaJob()) {
        if (DuplicateHandle(GetCurrentProcess(), own, GetCurrentProcess(), &jobForChild, 0, TRUE, DUPLICATE_SAME_ACCESS))
            SetEnvironmentVariableW(L"STELLA_LAUNCHER_TRIAL_JOB", std::to_wstring((unsigned long long)(ULONG_PTR)jobForChild).c_str());
        else
            jobForChild = nullptr;
    }
    HANDLE handles[3] = {lockForChild, writeEnd, jobForChild};
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(nullptr, 1, 0, &size);
    vector<char> attrBuf(size);
    auto attrs = (LPPROC_THREAD_ATTRIBUTE_LIST)attrBuf.data();
    InitializeProcThreadAttributeList(attrs, 1, 0, &size);
    UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles, (jobForChild ? 3 : 2) * sizeof(HANDLE), nullptr,
                              nullptr);
    STARTUPINFOEXW si;
    ZeroMemory(&si, sizeof(si));
    si.StartupInfo.cb = sizeof(si);
    si.lpAttributeList = attrs;
    PROCESS_INFORMATION pi;
    ZeroMemory(&pi, sizeof(pi));
    wstring cmdline = commandLine(argv), cwd = installDir();
    HANDLE job = CreateJobObjectW(nullptr, nullptr);
    if (job) {
        // Stella's own detached helpers may still leave the job (libuv breaks away for them).
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits;
        ZeroMemory(&limits, sizeof(limits));
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_BREAKAWAY_OK;
        SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits));
    }
    // The release policy as it stands when the candidate starts: a ratchet that took effect after the claim
    // applies here (its cleanup waits until the trial lets the staged launcher go).
    BOOL started = FALSE;
    DWORD startError = ERROR_ACCESS_DENIED;
    {
        std::lock_guard<std::mutex> lock(gUpdateLock);
        if (stagedVouchedLocked() && fileIdentity(exe).sameFile(staged)) {
            started = CreateProcessW(exe.c_str(), &cmdline[0], nullptr, nullptr, TRUE,
                                     CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT, nullptr, cwd.c_str(), &si.StartupInfo, &pi);
            startError = GetLastError();
        } else {
            LOG("update: %llu no longer passes the release checks here", version);
        }
    }
    DeleteProcThreadAttributeList(attrs);
    quietForChild(nullptr);
    CloseHandle(lockForChild);
    CloseHandle(writeEnd);
    if (jobForChild) {
        SetEnvironmentVariableW(L"STELLA_LAUNCHER_TRIAL_JOB", nullptr);
        CloseHandle(jobForChild);
    }
    if (!started) {
        LOG("update: could not start %s (error %lu); starting Stella here", utf8(exe).c_str(), startError);
        CloseHandle(readEnd);
        if (job) CloseHandle(job);
        requeueOpenUrls(links);
        gTrialRunning = false;
        return false;
    }
    if (job && !AssignProcessToJobObject(job, pi.hProcess)) {
        CloseHandle(job);
        job = nullptr;
    }
    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);
    LOG("update: %llu is on trial (pid %lu); it becomes the installed launcher once Stella is ready under it", version,
        pi.dwProcessId);
    if (!quietNow()) AllowSetForegroundWindow(pi.dwProcessId);
    gUi->standBy(true);
    double timeout = envSeconds(L"STELLA_LAUNCHER_TRIAL_TIMEOUT_SECONDS", 20 * 60);
    ULONGLONG deadline = GetTickCount64() + (ULONGLONG)(timeout * 1000);
    string got;
    bool promoted = false, exited = false;
    for (;;) {
        DWORD available = 0;
        if (PeekNamedPipe(readEnd, nullptr, 0, nullptr, &available, nullptr)) {
            if (available > 0) {
                char buf[4096];
                DWORD n = 0;
                if (ReadFile(readEnd, buf, sizeof(buf), &n, nullptr) && n > 0) got.append(buf, n);
                size_t newline;
                while (!promoted && (newline = got.find('\n')) != string::npos) {
                    string line = got.substr(0, newline);
                    got.erase(0, newline + 1);
                    if (line == "ready") promoted = true;
                    else if (line.compare(0, 5, "link ") == 0) links.push_back(wide(line.substr(5)));
                }
                if (promoted) break;
                if (got.size() > 32768) got.clear();
                continue;
            }
        } else {
            break;
        }
        if (exited) break;
        if (WaitForSingleObject(pi.hProcess, 250) == WAIT_OBJECT_0) exited = true;
        if (GetTickCount64() >= deadline) {
            LOG("update: %llu didn't get Stella ready in %ds; stopping it", version, (int)timeout);
            break;
        }
    }
    if (promoted) {
        CloseHandle(readEnd);
        LOG("update: Stella is ready under %llu; this launcher (%llu) exits so it can take Stella.exe", version,
            kLauncherVersion);
        vector<wstring> late = takeOpenUrls();
        if (!late.empty() && !showRunningLauncher(true, late))
            LOG("update: %zu stella:// link(s) couldn't be passed to %llu", late.size(), version);
        CloseHandle(pi.hProcess);
        if (job) CloseHandle(job);
        return true;
    }
    if (job) TerminateJobObject(job, 1);
    else TerminateProcess(pi.hProcess, 1);
    WaitForSingleObject(pi.hProcess, 10000);
    CloseHandle(readEnd);
    if (!links.empty()) {
        LOG("update: %zu stella:// link(s) the candidate had wait for Stella here", links.size());
        requeueOpenUrls(links);
    }
    DWORD code = 0;
    GetExitCodeProcess(pi.hProcess, &code);
    CloseHandle(pi.hProcess);
    if (job) CloseHandle(job);
    {
        std::lock_guard<std::mutex> lock(gTrialLock);
        TrialRecord t = trialRead();
        t.candidate = t.attempts = 0;
        t.refused = version;
        trialWrite(t);
    }
    if (fileIdentity(exe).sameFile(staged) && DeleteFileW(exe.c_str())) LOG("update: removed %s", utf8(exe).c_str());
    {
        std::lock_guard<std::mutex> lock(gUpdateLock);
        if (gStagedVersion == version) gStagedVersion = 0;
    }
    LOG("update: %llu stopped before Stella was ready (exit %lu); refused, staying on %llu", version, code, kLauncherVersion);
    gTrialRunning = false;
    gUi->standBy(false);
    return false;
}

static bool handOverToUpdate(bool show = false) {
    wstring exe = installedLauncher();
    unsigned long long version = stagedLauncherVersion(&exe);
    {
        std::lock_guard<std::mutex> lock(gUpdateLock);
        if (gStagedVersion > version) {
            version = gStagedVersion;
            exe = stagedUpdatePath();
        }
    }
    if (version <= kLauncherVersion) return false;
    if (_wcsicmp(exe.c_str(), stagedUpdatePath().c_str()) == 0) {
        LOG("update: trying %llu", version);
        return trialRun(exe, version, show);
    }
    vector<wstring> argv = {exe, L"--start", L"--after", std::to_wstring(GetCurrentProcessId())};
    if (show) argv.push_back(L"--show");
    if (O.backendArg) {
        argv.push_back(L"--backend");
        argv.push_back(O.backend);
    }
    vector<wstring> links = takeOpenUrls();
    argv.insert(argv.end(), links.begin(), links.end());
    wstring cmdline = commandLine(argv);
    wstring cwd = installDir();
    STARTUPINFOW si;
    ZeroMemory(&si, sizeof(si));
    si.cb = sizeof(si);
    PROCESS_INFORMATION pi;
    ZeroMemory(&pi, sizeof(pi));
    quietForChild(quietNow());
    BOOL handed = CreateProcessW(exe.c_str(), &cmdline[0], nullptr, nullptr, FALSE, 0, nullptr, cwd.c_str(), &si, &pi);
    DWORD handError = GetLastError();
    quietForChild(nullptr);
    if (!handed) {
        LOG("update: could not start %s (error %lu); relaunching Stella here", utf8(exe).c_str(), handError);
        requeueOpenUrls(links);
        return false;
    }
    LOG("update: handing over to %llu (pid %lu)", version, pi.dwProcessId);
    if (!quietNow()) AllowSetForegroundWindow(pi.dwProcessId);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return true;
}

static std::mutex gTrialPipeLock;

static void reportTrialLink(const wstring &url) {
    std::lock_guard<std::mutex> lock(gTrialPipeLock);
    if (!gTrialPipe || !O.trialLinks) return;
    string line = "link " + utf8(url) + "\n";
    DWORD n = 0;
    WriteFile(gTrialPipe, line.data(), (DWORD)line.size(), &n, nullptr);
}

static void trialConfirm() {
    HANDLE pipe;
    {
        std::lock_guard<std::mutex> lock(gTrialPipeLock);
        pipe = gTrialPipe;
        gTrialPipe = nullptr;
    }
    if (!pipe) return;
    DWORD n = 0;
    if (!WriteFile(pipe, "ready\n", 6, &n, nullptr) || n != 6) LOG("update: the launcher that started this one is gone");
    CloseHandle(pipe);
    HANDLE parent = gTrialParent;
    gTrialParent = nullptr;
    std::thread([parent]() {
        if (parent) {
            if (WaitForSingleObject(parent, 60000) == WAIT_TIMEOUT) {
                LOG("update: the previous launcher is still running after 60s; taking Stella.exe once it exits");
                WaitForSingleObject(parent, INFINITE);
            }
            CloseHandle(parent);
        }
        finishSelfUpdate();
        {
            std::lock_guard<std::mutex> lock(gTrialLock);
            TrialRecord t = trialRead();
            t.candidate = t.attempts = 0;
            if (t.refused == kLauncherVersion) t.refused = 0;
            trialWrite(t);
        }
        startUpdateChecks();
    }).detach();
}

static void setupCountsFlush();

static void trialGiveUp(const string &why) {
    {
        std::lock_guard<std::mutex> lock(gTrialPipeLock);
        if (!gTrialPipe) return;
    }
    LOG("update: on trial, Stella didn't get ready (%s); leaving it to the installed launcher", why.c_str());
    setupCountsFlush();
    ExitProcess(3);
}

static bool hasStagedUpdate() {
    {
        std::lock_guard<std::mutex> lock(gUpdateLock);
        if (gStagedVersion > kLauncherVersion) return true;
    }
    return stagedLauncherVersion() > 0;
}

static bool firstCheckPending() {
    std::lock_guard<std::mutex> lock(gCheckLock);
    return gFirstCheck == CheckResult::Pending;
}

static CheckResult waitForFirstCheck(double timeout) {
    ULONGLONG deadline = GetTickCount64() + (ULONGLONG)(timeout * 1000);
    unsigned seen = 0;
    for (;;) {
        CheckResult result;
        string status;
        double from, to;
        unsigned seq;
        {
            std::lock_guard<std::mutex> lock(gCheckLock);
            result = gFirstCheck;
            status = gCheckStatus;
            from = gCheckFrom;
            to = gCheckTo;
            seq = gCheckSeq;
        }
        if (!status.empty() && seq != seen) {
            seen = seq;
            progress(status, from, to);
        }
        if (result != CheckResult::Pending || GetTickCount64() >= deadline) return result;
        Sleep(100);
    }
}

static void fallBack(const string &message) {
    LOG("launcher: %s", message.c_str());
    progress(message, 0, 0.05);
    Sleep(2500);
}

static bool updateBeforeStart(bool quiet = false) {
    if (quiet) {
        if (!exists(P.app())) {
            ULONGLONG deadline = GetTickCount64() + 1500;
            while (!hasStagedUpdate() && GetTickCount64() < deadline && firstCheckPending()) Sleep(100);
        }
        if (hasStagedUpdate()) {
            progress("Starting the updated Stella…", 0.95, 1);
            if (handOverToUpdate(true)) return true;
            LOG("launcher: handing over failed; starting the current version");
        } else if (firstCheckPending()) {
            LOG("launcher: the update check is still running; starting the current version");
        }
        return false;
    }
    CheckResult result = waitForFirstCheck(0.5);
    if (result == CheckResult::Pending) {
        progress("Checking for updates…", 0, 0.05);
        result = waitForFirstCheck(120);
    }
    if (hasStagedUpdate()) {
        progress("Starting the updated Stella…", 0.95, 1);
        if (handOverToUpdate(true)) return true;
        fallBack("Update failed. Starting the current version…");
    } else if (result == CheckResult::Failed) {
        fallBack("Couldn't update. Starting the current version…");
    } else if (result == CheckResult::Pending) {
        fallBack("Update is slow. Starting the current version…");
    }
    return false;
}

static unsigned long long launcherMinimum() {
    string text;
    if (!readFile(P.app() + L"\\packages\\desktop\\launcher.json", text)) return 0;
    mj_value *json = mj_parse(text.data(), text.size());
    double minimum = 0;
    if (!json || !mj_get_number(json, "minimumLauncher", &minimum)) minimum = 0;
    mj_free(json);
    return minimum > 0 && minimum < 1e15 ? (unsigned long long)minimum : 0;
}

static bool updateBeforeRestart(bool handedOver) {
    if (handedOver && gUpdatesOn) {
        ULONGLONG deadline = GetTickCount64() + 1500;
        while (GetTickCount64() < deadline && firstCheckPending()) Sleep(100);
    }
    unsigned long long minimum = launcherMinimum();
    auto staged = []() {
        unsigned long long version = stagedLauncherVersion();
        std::lock_guard<std::mutex> lock(gUpdateLock);
        return gStagedVersion > version ? gStagedVersion : version;
    };
    if (minimum > kLauncherVersion && staged() < minimum) {
        if (gUpdatesOn) {
            LOG("update: this version of Stella needs launcher %llu or newer (this is %llu); checking now", minimum,
                kLauncherVersion);
            checkForUpdateNow(120);
        }
        if (staged() < minimum)
            LOG("update: no launcher %llu or newer is available; starting Stella with %llu", minimum, kLauncherVersion);
    }
    if (!hasStagedUpdate()) return false;
    if (handOverToUpdate()) return true;
    LOG("launcher: handing over failed; starting the current version");
    return false;
}

static bool printVersion() {
    int argc = 0;
    LPWSTR *argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    bool asked = false;
    for (int i = 1; argv && i < argc; i++)
        if (!wcscmp(argv[i], L"--version")) asked = true;
    LocalFree(argv);
    if (!asked) return false;
    HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
    if ((!out || out == INVALID_HANDLE_VALUE) && AttachConsole(ATTACH_PARENT_PROCESS)) out = GetStdHandle(STD_OUTPUT_HANDLE);
    string text = format("%llu\n", kLauncherVersion);
    DWORD n;
    if (out && out != INVALID_HANDLE_VALUE) WriteFile(out, text.data(), (DWORD)text.size(), &n, nullptr);
    return true;
}

static void waitForPreviousLauncher(DWORD pid) {
    HANDLE process = OpenProcess(SYNCHRONIZE, FALSE, pid);
    if (!process) return;
    if (WaitForSingleObject(process, 60000) == WAIT_TIMEOUT) LOG("update: launcher %lu is still running after 60s", pid);
    else LOG("update: launcher %lu has exited", pid);
    CloseHandle(process);
}

static void removeOldLauncher() {
    if (P.isolated && trim(utf8(envVar(L"STELLA_LAUNCHER_INSTALL_DIR"))).empty()) return;
    wstring old = installedLauncher() + L".old";
    if (exists(old) && DeleteFileW(old.c_str())) LOG("update: removed %s", utf8(old).c_str());
    wstring staged = stagedUpdatePath(), newest;
    if (!exists(staged) || _wcsicmp(modulePath().c_str(), staged.c_str()) == 0) return;
    if (stagedLauncherVersion(&newest) && _wcsicmp(newest.c_str(), staged.c_str()) == 0) return;
    if (DeleteFileW(staged.c_str())) LOG("update: removed %s, older than the installed launcher", utf8(staged).c_str());
}

static vector<string> changedFiles() {
    vector<string> out;
    string quick = gGit->run({"status", "--porcelain=v1", "--untracked-files=normal"}, P.app());
    if (quick.empty()) return out;
    for (auto &line : splitLines(gGit->run({"status", "--porcelain=v1", "--untracked-files=all"}, P.app())))
        if (!line.empty()) out.push_back(line);
    return out;
}

struct SharedHost {
    SkHost h;
    string app, root, published, error;
    const char *fixedError = nullptr;
    SharedHost();
    SharedHost(const SharedHost &) = delete;
    SharedHost &operator=(const SharedHost &) = delete;
};

static SharedHost &sharedOf(const SkHost *h) { return *(SharedHost *)h->ctx; }

static void skError(const SkHost *h, const char *message) noexcept {
    SharedHost &s = sharedOf(h);
    try {
        s.error = message;
        s.fixedError = nullptr;
    } catch (...) {
        s.fixedError = "out of memory";
    }
}

static void skCaught(const SkHost *h) noexcept {
    try {
        throw;
    } catch (const LauncherError &e) {
        skError(h, e.message.c_str());
    } catch (const std::bad_alloc &) {
        sharedOf(h).fixedError = "out of memory";
    } catch (const std::exception &e) {
        skError(h, e.what());
    } catch (...) {
        sharedOf(h).fixedError = "the launcher stopped the step";
    }
}

template <typename R, typename Body> static R guarded(const SkHost *h, R failed, Body body) noexcept {
    try {
        return body();
    } catch (...) {
        skCaught(h);
        return failed;
    }
}

template <typename Body> static void guardedVoid(const SkHost *h, Body body) noexcept {
    try {
        body();
    } catch (...) {
        skCaught(h);
    }
}

static char *cCopy(const char *data, size_t size) {
    char *out = (char *)malloc(size + 1);
    if (!out) throw std::bad_alloc();
    memcpy(out, data, size);
    out[size] = 0;
    return out;
}

static char *cCopy(const string &s) { return cCopy(s.data(), s.size()); }

static void hostFail(const SkHost *h, const char *message) { skError(h, message); }
static const char *hostError(const SkHost *h) {
    const SharedHost &s = sharedOf(h);
    return s.fixedError ? s.fixedError : s.error.c_str();
}

static int hostGit(const SkHost *h, const char *const *args, const char *const *env, SkRun *out) {
    return guarded(h, -1, [&] {
        vector<string> argv;
        vector<std::pair<wstring, wstring>> extra;
        for (size_t i = 0; args[i]; i++) argv.push_back(args[i]);
        for (size_t i = 0; env && env[i]; i++) {
            const char *eq = strchr(env[i], '=');
            if (eq) extra.emplace_back(wide(string(env[i], eq - env[i])), wide(eq + 1));
        }
        if (!gGit) fail("git is not set up yet.");
        CmdResult r = gGit->raw(argv, P.app(), extra);
        out->code = (int)r.code;
        out->out = cCopy(r.out);
        out->out_len = r.out.size();
        string().swap(r.out);
        out->err = cCopy(r.err);
        return 0;
    });
}

static char *hostSign(const SkHost *h, const char *tree) {
    return guarded<char *>(h, nullptr, [&] {
        if (!gSigner) fail("Stella's signing key couldn't be read or made.");
        return cCopy(gSigner->signature(tree));
    });
}

static int hostVerify(const SkHost *h, const char *tree, const char *note) {
    return guarded(h, 0, [&] { return gSigner && gSigner->verify(tree, note) ? 1 : 0; });
}

static int hostTreeKey(const SkHost *h, unsigned char p256Public[65], unsigned char seed[32]) {
    return guarded(h, 0, [&] { return gSigner ? gSigner->treeKey(p256Public, seed) : 0; });
}

static int hostP256Sign(const SkHost *h, const unsigned char *message, size_t len, unsigned char signature[64]) {
    return guarded(h, 0, [&] { return gSigner && gSigner->p256Sign(message, len, signature) ? 1 : 0; });
}

static int hostP256Verify(const SkHost *h, const unsigned char *message, size_t len, const unsigned char signature[64]) {
    return guarded(h, 0, [&] { return gSigner && gSigner->p256Verify(message, len, signature) ? 1 : 0; });
}

static int hostRandom(const SkHost *h, unsigned char *out, size_t len) {
    return BCryptGenRandom(nullptr, out, (ULONG)len, BCRYPT_USE_SYSTEM_PREFERRED_RNG) == 0 ? 1 : 0;
}

static void hostLog(const SkHost *h, const char *line) {
    guardedVoid(h, [&] { LOG("%s", line); });
}

static void hostProgress(const SkHost *h, const char *status, double from, double to) {
    guardedVoid(h, [&] { progress(status, from, to); });
}

static char *hostRead(const SkHost *h, const char *path, size_t *len) {
    return guarded<char *>(h, nullptr, [&]() -> char * {
        string text;
        if (!readFile(wide(path), text)) return nullptr;
        *len = text.size();
        return cCopy(text);
    });
}

static int hostWrite(const SkHost *h, const char *path, const char *data, size_t len) {
    return guarded(h, -1, [&] {
        if (writeFileAtomic(wide(path), string(data, len))) return 0;
        skError(h, format("%lu", GetLastError()).c_str());
        return -1;
    });
}

// MoveFileEx and DeleteFile semantics stay this launcher's own: a read-only file goes too.
static int hostRemove(const SkHost *h, const char *path) {
    return guarded(h, -1, [&] {
        wstring file = wide(path);
        SetFileAttributesW(file.c_str(), FILE_ATTRIBUTE_NORMAL);
        if (DeleteFileW(file.c_str())) return 0;
        DWORD error = GetLastError();
        if (error == ERROR_FILE_NOT_FOUND) return 1;
        skError(h, format("%lu", error).c_str());
        return -1;
    });
}

static int hostRemoveDir(const SkHost *h, const char *path) {
    return guarded(h, -1, [&] { return RemoveDirectoryW(wide(path).c_str()) ? 0 : -1; });
}

static int hostFileKind(const SkHost *h, const char *path) {
    return guarded(h, (int)SK_FILE_NONE, [&] {
        DWORD attributes = GetFileAttributesW(wide(path).c_str());
        if (attributes == INVALID_FILE_ATTRIBUTES) return (int)SK_FILE_NONE;
        return (int)(attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) ? SK_FILE_OTHER : SK_FILE_REGULAR);
    });
}

static int hostCopy(const SkHost *h, const char *from, const char *to) {
    return guarded(h, -1, [&] {
        if (CopyFileW(wide(from).c_str(), wide(to).c_str(), FALSE)) return 0;
        skError(h, format("%lu", GetLastError()).c_str());
        return -1;
    });
}

static double hostNowMs(const SkHost *) { return (double)time(nullptr) * 1000; }

static string fetchPublished();
static void noteReturnedFrom(const string &head);
static void forgetDeps();

static char *hostFetchPublished(const SkHost *h) {
    return guarded<char *>(h, nullptr, [&] { return cCopy(fetchPublished()); });
}
static void takePublished(const string &tip);
static bool knownGoodReleaseAllowed(const string &commit);
static int hostTakePublished(const SkHost *h, const char *tip) {
    return guarded<int>(h, -1, [&] {
        takePublished(tip);
        return 0;
    });
}
static int hostKnownGoodAllowed(const SkHost *h, const char *commit) {
    return guarded<int>(h, 0, [&] { return knownGoodReleaseAllowed(commit) ? 1 : 0; });
}

static int hostRefFast(const SkHost *h, const char *ref, char **commit) {
    return guarded(h, 0, [&] {
        string fast = readGitRefFast(P.app(), ref);
        if (!fast.empty()) {
            *commit = cCopy(fast);
            return 1;
        }
        return isStandardGitDir(P.app()) ? 1 : 0;
    });
}

static void hostNoteReturnedFrom(const SkHost *h, const char *head) {
    guardedVoid(h, [&] { noteReturnedFrom(head); });
}

static void hostForgetDeps(const SkHost *h) {
    guardedVoid(h, [&] { forgetDeps(); });
}

static char *hostIsoNow(const SkHost *h) {
    return guarded<char *>(h, nullptr, [&] { return cCopy(isoNow()); });
}

static bool hasKnownGood();
static bool returnToKnownGood(bool automatic);

static int hostHasKnownGood(const SkHost *h) {
    return guarded(h, 0, [&] { return hasKnownGood() ? 1 : 0; });
}

static int hostGoBack(const SkHost *h, int automatic) {
    return guarded(h, -1, [&] { return returnToKnownGood(automatic) ? 0 : 1; });
}

static void hostRestoring(const SkHost *h, const char *status, double from, double to) {
    guardedVoid(h, [&] { gUi->starting(status, from, to, false); });
}

static char *hostCommonDir(const SkHost *h) {
    return guarded<char *>(h, nullptr, [&]() -> char * {
        wstring dir = resolveGitCommonDirFast(P.app());
        return dir.empty() ? nullptr : cCopy(utf8(dir));
    });
}

SharedHost::SharedHost()
    : h{this, SK_HOST_WINDOWS, nullptr, '\\', 0, hostGit, hostSign, hostVerify, hostLog, hostProgress, hostFail, hostError,
        hostRead, hostWrite, hostRemove, hostRemoveDir, hostFileKind, hostCopy, hostNowMs, hostCommonDir, nullptr,
        hostFetchPublished, hostRefFast, hostNoteReturnedFrom, hostForgetDeps, hostIsoNow, nullptr, hostHasKnownGood,
        hostGoBack, hostRestoring, nullptr, hostTreeKey, hostP256Sign, hostP256Verify, hostRandom, hostTakePublished,
        hostKnownGoodAllowed},
      app(utf8(P.app())), root(utf8(P.root)),
      published(string("refs/remotes/") + kUpstreamRemoteName + "/" + kUpstreamBranch) {
    h.app = app.c_str();
    h.root = root.c_str();
    h.published_ref = published.c_str();
    h.pid = (long)GetCurrentProcessId();
}

[[noreturn]] static void failShared(const SharedHost &host) { fail(hostError(&host.h)); }

static string treePublicKey() {
    SharedHost host;
    char *made = sk_tree_public_key(&host.h);
    string out = made ? made : "";
    free(made);
    return out;
}

static string takeShared(const SharedHost &host, char *made) {
    if (!made) failShared(host);
    string out = made;
    free(made);
    return out;
}

static bool commitSigned(const string &commit, const string &tree) {
    SharedHost host;
    int is = sk_commit_signed(&host.h, commit.c_str(), tree.c_str());
    if (is < 0) failShared(host);
    return is == 1;
}

static string newestSignedAncestor(const string &head) {
    string listed = gGit->run({"notes", "--ref", kNotesRef, "list"}, P.app());
    if (listed.empty()) return string();
    for (auto &commit : splitLines(gGit->run({"rev-list", "--max-count=500", head}, P.app()))) {
        if (commit.empty() || listed.find(commit) == string::npos) continue;
        if (commitSigned(commit, gGit->run({"rev-parse", commit + "^{tree}"}, P.app()))) return commit;
    }
    return string();
}

static string workingTree() {
    wstring index = wide(gGit->run({"rev-parse", "--git-path", "index"}, P.app()));
    for (auto &c : index)
        if (c == L'/') c = L'\\';
    if (index.size() < 2 || index[1] != L':') index = P.app() + L"\\" + index;
    wstring scratch = index.substr(0, index.find_last_of(L'\\')) + L"\\stella-outside-" +
                      std::to_wstring(GetCurrentProcessId()) + L".index";
    DeleteFileW(scratch.c_str());
    if (exists(index) && !CopyFileW(index.c_str(), scratch.c_str(), FALSE))
        fail(format("could not copy the git index (error %lu)", GetLastError()));
    vector<std::pair<wstring, wstring>> env = {{L"GIT_INDEX_FILE", scratch}};
    string tree;
    try {
        gGit->run({"add", "-A"}, P.app(), env);
        tree = gGit->run({"write-tree"}, P.app(), env);
    } catch (...) {
        DeleteFileW(scratch.c_str());
        throw;
    }
    DeleteFileW(scratch.c_str());
    return tree;
}

static bool outsideChanges(OutsideChanges &out) {
    out = OutsideChanges();
    gVerifiedHead.clear();
    string head = readGitHead(P.app());
    string headTree;
    bool headSigned = false;
    CmdResult show = gGit->raw({"show", "-s", "--format=%T%n%N", string("--notes=refs/notes/") + kNotesRef, "HEAD"}, P.app());
    if (show.code == 0) {
        size_t nl = show.out.find('\n');
        string first = trim(nl == string::npos ? show.out : show.out.substr(0, nl));
        if (isHexSha(first)) {
            headTree = first;
            headSigned = commitSigned(head, headTree);
        }
    }
    if (headTree.empty()) {
        headTree = gGit->run({"rev-parse", "HEAD^{tree}"}, P.app());
        headSigned = commitSigned(head, headTree);
    }
    bool clean = changedFiles().empty();
    if (clean && headSigned) {
        gVerifiedHead = head;
        return false;
    }
    out.head = head;
    out.tree = clean ? headTree : workingTree();
    string base = headSigned ? head : newestSignedAncestor(head);
    if (base.empty()) return true;
    for (auto &line : splitLines(gGit->run({"-c", "core.quotepath=off", "diff-tree", "-r", "--no-renames", "--name-status",
                                            base, out.tree},
                                           P.app()))) {
        size_t tab = line.find('\t');
        if (tab == string::npos) continue;
        string path = line.substr(tab + 1);
        if (path.size() >= 2 && path.front() == '"' && path.back() == '"') path = path.substr(1, path.size() - 2);
        char status = line[0];
        out.files.push_back({status == 'A' ? "added" : status == 'D' ? "removed" : "changed", path});
    }
    return true;
}

static string signHead(const string &expected);

static void acceptOutsideChanges(const OutsideChanges &seen) {
    OutsideChanges now;
    if (!outsideChanges(now)) return;
    if (now.head != seen.head || now.tree != seen.tree) {
        LOG("outside: the checkout changed while the notice was up; asking again");
        return;
    }
    string head = seen.head;
    if (gGit->run({"rev-parse", "HEAD^{tree}"}, P.app()) != seen.tree) {
        string commit =
            gGit->run({"commit-tree", seen.tree, "-p", head, "-m", "Changes made outside Stella"}, P.app(), kIdentityEnv);
        gGit->run({"update-ref", "-m", "stella: accept changes made outside Stella", "HEAD", commit, head}, P.app());
        gGit->run({"reset", "-q"}, P.app());
        head = commit;
    }
    signHead(head);
    LOG("outside: accepted %zu file(s) as %s", seen.files.size(), short12(head).c_str());
}

static string signHead(const string &expected) {
    SharedHost host;
    return takeShared(host, sk_sign_head(&host.h, expected.c_str()));
}

static string signCommit(const string &commit) {
    SharedHost host;
    return takeShared(host, sk_sign_commit(&host.h, commit.c_str()));
}

static wstring gitPathHere(const string &printed) {
    wstring path = wide(printed);
    for (auto &c : path)
        if (c == L'/') c = L'\\';
    bool absolute = (path.size() >= 2 && path[1] == L':') || (path.size() >= 2 && path[0] == L'\\' && path[1] == L'\\');
    return absolute ? path : P.app() + L"\\" + path;
}

// Puts git's names for a merge's copies of a file (".merge_file_" and six characters, at the checkout's root) in
// the checkout's own .git/info/exclude, keeping what is there: copies a merge left never read as changes made
// outside Stella, whatever version is checked out (excludeMergeTemps in node-shared/app-source/git.ts).
static void excludeMergeTemps() {
    static const string line = "/.merge_file_??????";
    try {
        wstring commonDir = resolveGitCommonDirFast(P.app());
        wstring path = !commonDir.empty() ? (commonDir + L"\\info\\exclude")
                                          : gitPathHere(gGit->run({"rev-parse", "--git-path", "info/exclude"}, P.app()));
        string text;
        if (!readFile(path, text)) text.clear();
        size_t at = 0;
        while (at <= text.size()) {
            size_t end = text.find('\n', at);
            string one = text.substr(at, end == string::npos ? string::npos : end - at);
            while (!one.empty() && (one.back() == '\r' || one.back() == ' ' || one.back() == '\t')) one.pop_back();
            if (one == line) return;
            if (end == string::npos) break;
            at = end + 1;
        }
        mkdirs(parentDir(path));
        string joined = text + (text.empty() || text.back() == '\n' ? "" : "\n") + line + "\n";
        if (!writeFileAtomic(path, joined)) LOG("verify: could not exclude git's merge copies (error %lu)", GetLastError());
    } catch (const LauncherError &e) {
        LOG("verify: could not exclude git's merge copies: %s", e.message.c_str());
    } catch (const std::exception &e) {
        LOG("verify: could not exclude git's merge copies: %s", e.what());
    }
}

static void settleInterruptedMove() {
    SharedHost host;
    sk_settle_interrupted_move(&host.h);
}

static void advanceHead(const string &to) {
    SharedHost host;
    if (sk_advance_head(&host.h, to.c_str()) != 0) failShared(host);
}

static void forgetDeps() {
    std::lock_guard<std::recursive_mutex> lock(gStateLock);
    S.bunLockHash.clear();
    S.preparedHead.clear();
    S.save();
}

static void forgetDepsIfLockMoved() {
    std::lock_guard<std::recursive_mutex> lock(gStateLock);
    if (S.bunLockHash.empty()) return;
    string actual;
    try {
        actual = sha256File(P.app() + L"\\bun.lock");
    } catch (const LauncherError &) {
    }
    if (actual == S.bunLockHash) return;
    LOG("prepare: bun.lock moved, so the installed dependencies no longer count");
    forgetDeps();
}

struct DepsDebt {
    bool owed = false;
    wstring path;
    bool read = false;
    string record;
    string why;
};

static bool missingFileError(DWORD error) { return error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND; }

static int readRecord(const wstring &path, string &out, DWORD &error) {
    out.clear();
    error = 0;
    HANDLE h = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
                           OPEN_EXISTING, 0, nullptr);
    if (h == INVALID_HANDLE_VALUE) {
        error = GetLastError();
        return missingFileError(error) ? 0 : -1;
    }
    char buf[65536];
    for (;;) {
        DWORD n = 0;
        if (!ReadFile(h, buf, sizeof(buf), &n, nullptr)) {
            error = GetLastError();
            CloseHandle(h);
            out.clear();
            return -1;
        }
        if (n == 0) break;
        out.append(buf, n);
    }
    CloseHandle(h);
    return 1;
}

static bool recoverDepsClaims(const wstring &dir) {
    bool stuck = false;
    WIN32_FIND_DATAW found;
    HANDLE find = FindFirstFileW((dir + L"\\stella-deps-repair.json.launcher-*").c_str(), &found);
    if (find == INVALID_HANDLE_VALUE) return false;
    do {
        wstring claimed = dir + L"\\" + found.cFileName, path = dir + L"\\stella-deps-repair.json";
        if (MoveFileExW(claimed.c_str(), path.c_str(), 0)) {
            LOG("prepare: put back the packages owed record an earlier start left aside");
        } else if (GetLastError() == ERROR_ALREADY_EXISTS || GetLastError() == ERROR_FILE_EXISTS) {
            DeleteFileW(claimed.c_str());
            LOG("prepare: put back the packages owed record an earlier start left aside");
        } else {
            LOG("prepare: could not put %s back (error %lu)", utf8(claimed).c_str(), GetLastError());
            stuck = true;
        }
    } while (FindNextFileW(find, &found));
    FindClose(find);
    return stuck;
}

static DepsDebt readDepsDebt() {
    DepsDebt d;
    wstring app = P.app();
    if (!exists(app + L"\\.git")) return d;
    wstring gitDir = resolveGitDirFast(app);
    if (gitDir.empty()) {
        CmdResult dir = gGit->raw({"rev-parse", "--absolute-git-dir"}, app);
        if (dir.code != 0 || trim(dir.out).empty()) {
            d.owed = true;
            d.why = "its git dir can't be found";
            return d;
        }
        gitDir = gitPathHere(trim(dir.out));
    }
    if (recoverDepsClaims(gitDir)) {
        d.owed = true;
        d.why = "a record left aside can't be put back";
        return d;
    }
    d.path = gitDir + L"\\stella-deps-repair.json";
    DWORD error = 0;
    int got = readRecord(d.path, d.record, error);
    if (got == 0) return d;
    d.owed = true;
    if (got < 0) {
        d.why = format("its record can't be read (error %lu)", error);
        return d;
    }
    d.read = true;
    mj_value *json = mj_parse(d.record.data(), d.record.size());
    const char *why = json ? mj_get_string(json, "why") : nullptr;
    d.why = why && *why ? why : "unknown";
    mj_free(json);
    return d;
}

static bool dischargeDepsDebt(const DepsDebt &d, const string &head) {
    if (!d.owed) return true;
    if (d.path.empty() || !d.read || head.empty()) {
        LOG("prepare: installed, but the packages owed stay recorded for Stella (%s)", d.why.c_str());
        return true;
    }
    CmdResult now = gGit->raw({"rev-parse", "HEAD"}, P.app());
    if (now.code != 0 || trim(now.out).empty()) {
        LOG("prepare: HEAD can't be read after the install; the packages owed stay recorded");
        return true;
    }
    if (trim(now.out) != head) {
        LOG("prepare: HEAD moved from %s to %s during the install", short12(head).c_str(), short12(trim(now.out)).c_str());
        return false;
    }
    wstring claimed = d.path + wide(format(".launcher-%lu", GetCurrentProcessId()));
    if (!MoveFileExW(d.path.c_str(), claimed.c_str(), 0)) {
        DWORD error = GetLastError();
        if (!missingFileError(error))
            LOG("prepare: could not take up %s (error %lu); Stella installs again", utf8(d.path).c_str(), error);
        return true;
    }
    string record;
    DWORD error = 0;
    int got = readRecord(claimed, record, error);
    if (got > 0 && record == d.record) {
        if (!DeleteFileW(claimed.c_str())) LOG("prepare: could not remove %s (error %lu)", utf8(claimed).c_str(), GetLastError());
        LOG("prepare: the packages owed (%s) are in at %s", d.why.c_str(), short12(head).c_str());
        return true;
    }
    if (!MoveFileExW(claimed.c_str(), d.path.c_str(), 0)) {
        DWORD moveError = GetLastError();
        if (moveError == ERROR_ALREADY_EXISTS || moveError == ERROR_FILE_EXISTS) DeleteFileW(claimed.c_str());
        else LOG("prepare: could not put %s back (error %lu)", utf8(d.path).c_str(), moveError);
    }
    if (got > 0) {
        LOG("prepare: the packages owed were recorded again during the install");
        return false;
    }
    LOG("prepare: the packages owed record can't be read again (error %lu); it stays for Stella", error);
    return true;
}

static void preparePackages(bool rune, bool quiet, const Env *baseEnv = nullptr) {
    wstring app = P.app();
    string lockHash = sha256File(app + L"\\bun.lock");
    string knownLock;
    {
        std::lock_guard<std::recursive_mutex> lock(gStateLock);
        knownLock = S.bunLockHash;
    }
    DepsDebt debt = quiet ? DepsDebt() : readDepsDebt();
    string head;
    if (debt.owed) {
        LOG("prepare: packages are owed (%s); installing them before Stella starts", debt.why.c_str());
        CmdResult r = gGit->raw({"rev-parse", "HEAD"}, app);
        if (r.code == 0) head = trim(r.out);
    }
    if (knownLock != lockHash || (!rune && !exists(app + L"\\node_modules\\electron\\package.json")) || debt.owed) {
        if (!quiet) progress("Setting things up…", 0.40, 0.82);
        wstring installDeps = app + L"\\packages\\desktop\\scripts\\install-deps.mjs";
        bool seeded = exists(installDeps);
        LOG("prepare: %s (lock %s)", seeded ? "install-deps.mjs" : "bun install --frozen-lockfile",
            short12(lockHash).c_str());
        ULONGLONG started = GetTickCount64();
        Env env = baseEnv ? *baseEnv : baseEnvironment();
        env[L"STELLA_SKIP_BROWSER_HYDRATE"] = L"1";
        env[L"STELLA_SKIP_OFFICE_HYDRATE"] = L"1";
        if (rune) env[L"STELLA_LAUNCHER_ENGINE"] = L"rune";
        if (quiet) env[L"STELLA_APP_HYDRATION"] = P.hydrationFile();
        if (!exists(app + L"\\.git")) {
            size_t slash = app.find_last_of(L"\\/");
            if (slash != wstring::npos && slash > 0) env[L"GIT_CEILING_DIRECTORIES"] = app.substr(0, slash);
        }
        vector<wstring> argv = seeded ? vector<wstring>{gBunBin, installDeps}
                                      : vector<wstring>{gBunBin, L"install", L"--frozen-lockfile"};
        forgetDeps();
        retrySetupNetwork([&] {
            CmdResult r = runCmd(argv, app, env, P.installLog(), 30 * 60, L"", seeded);
            if (r.timedOut) fail("bun install timed out after 30 minutes:\n" + lastLines(r.err, 20));
            if (r.code != 0) {
                string reason = format("bun install failed (exit %lu):\n", r.code) + lastLines(r.err, 20);
                if (transientToolNetwork(r.err)) downloadFailed(reason);
                fail(reason);
            }
        });
        LOG("prepare: bun install finished in %ds", (int)((GetTickCount64() - started) / 1000));
        {
            std::lock_guard<std::recursive_mutex> lock(gStateLock);
            S.bunLockHash = lockHash;
            S.save();
        }
        if (!dischargeDepsDebt(debt, head)) {
            forgetDeps();
            fail("Stella's files changed while it was setting up. Start it again to finish.");
        }
    }
}

// Electron keeps its own name: it decides app.isPackaged from the executable's
// name, and launcher runs are source runs.
// With rune (the Rune engine starts instead) Electron is neither fetched nor
// needed, and this returns "".
// quiet is hydration's run (a thread, Stella already open from its app bundle
// under Rune): no progress, and nothing to return but "".
static wstring prepare(bool rune, bool quiet = false) {
    wstring app = P.app();
    preparePackages(rune, quiet);
    string knownHead;
    {
        std::lock_guard<std::recursive_mutex> lock(gStateLock);
        knownHead = S.preparedHead;
    }

    string head = readGitHead(app);
    wstring script = app + L"\\packages\\desktop\\scripts\\prepare-install.mjs";
    if (knownHead != head && exists(script)) {
        if (!quiet) progress("Finishing up…", 0.82, 0.94);
        LOG("prepare: prepare-install.mjs for %s", short12(head).c_str());
        double timeout = envSeconds(L"STELLA_LAUNCHER_PREPARE_TIMEOUT_SECONDS", 10 * 60);
        try {
            CmdResult r = runCmd({gBunBin, script}, app, baseEnvironment(), P.installLog(), timeout);
            if (!r.timedOut && r.code == 0) {
                std::lock_guard<std::recursive_mutex> lock(gStateLock);
                S.preparedHead = head;
                S.save();
            } else if (r.timedOut) {
                LOG("prepare: prepare-install.mjs incomplete (timed out after %ds):\n%s", (int)timeout, lastLines(r.err, 10).c_str());
            } else {
                LOG("prepare: prepare-install.mjs incomplete (exit %lu):\n%s", r.code, lastLines(r.err, 10).c_str());
            }
        } catch (const LauncherError &e) {
            LOG("prepare: prepare-install.mjs could not run: %s", e.message.c_str());
        }
    }

    if (rune || quiet) return L"";
    wstring electron = app + L"\\node_modules\\electron\\dist\\electron.exe";
    wstring ensure = app + L"\\packages\\desktop\\scripts\\ensure-electron-binary.mjs";
    if (!exists(electron) && exists(ensure)) {
        progress("Getting things ready…", 0.90, 0.96);
        LOG("prepare: Electron is missing; running ensure-electron-binary.mjs");
        try {
            runCmd({gBunBin, ensure}, app, baseEnvironment(), P.installLog(), 10 * 60);
        } catch (const LauncherError &e) {
            LOG("prepare: ensure-electron-binary.mjs could not run: %s", e.message.c_str());
        }
    }
    if (!exists(electron)) fail("Electron is not installed (missing " + utf8(electron) + ").");
    return electron;
}

class OutputCapture {
public:
    explicit OutputCapture(const wstring &logFile) : path_(logFile) {
        trimLog(path_);
        file_ = CreateFileW(logFile.c_str(), FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_ALWAYS,
                            FILE_ATTRIBUTE_NORMAL, nullptr);
    }
    ~OutputCapture() {
        if (file_ != INVALID_HANDLE_VALUE) CloseHandle(file_);
    }
    void append(const char *data, size_t n) {
        DWORD w;
        if (file_ != INVALID_HANDLE_VALUE) WriteFile(file_, data, (DWORD)n, &w, nullptr);
        std::lock_guard<std::mutex> lock(mutex_);
        unchecked_ += n;
        if (unchecked_ >= kLogCheckEvery) {
            unchecked_ = 0;
            trimLog(path_);
        }
        partial_.append(data, n);
        size_t nl;
        while ((nl = partial_.find('\n')) != string::npos) {
            string line = partial_.substr(0, nl);
            if (!line.empty() && line.back() == '\r') line.pop_back();
            lines_.push_back(line);
            partial_.erase(0, nl + 1);
        }
        while (lines_.size() > kOutputLines) lines_.pop_front();
    }
    vector<string> lastLines() {
        std::lock_guard<std::mutex> lock(mutex_);
        vector<string> all(lines_.begin(), lines_.end());
        if (!partial_.empty()) all.push_back(partial_);
        if (all.size() > kOutputLines) all.erase(all.begin(), all.end() - kOutputLines);
        return all;
    }

private:
    wstring path_;
    HANDLE file_;
    size_t unchecked_ = 0;
    std::mutex mutex_;
    std::deque<string> lines_;
    string partial_;
};

struct Event {
    enum Kind { Message, Exited, Timer } kind;
    string text;
    DWORD code = 0;
};

class EventQueue {
public:
    void post(Event e) {
        std::lock_guard<std::mutex> lock(mutex_);
        items_.push_back(std::move(e));
        cond_.notify_one();
    }
    void after(double seconds, const string &name) {
        std::lock_guard<std::mutex> lock(mutex_);
        timers_.push_back({std::chrono::steady_clock::now() + std::chrono::milliseconds((long long)(seconds * 1000)), name});
        cond_.notify_one();
    }
    Event next() {
        std::unique_lock<std::mutex> lock(mutex_);
        for (;;) {
            auto now = std::chrono::steady_clock::now();
            for (auto it = timers_.begin(); it != timers_.end(); ++it) {
                if (it->first <= now) {
                    Event e{Event::Timer, it->second};
                    timers_.erase(it);
                    return e;
                }
            }
            if (!items_.empty()) {
                Event e = std::move(items_.front());
                items_.pop_front();
                return e;
            }
            if (timers_.empty()) cond_.wait(lock);
            else {
                auto soonest = std::min_element(timers_.begin(), timers_.end())->first;
                cond_.wait_until(lock, soonest);
            }
        }
    }

private:
    std::mutex mutex_;
    std::condition_variable cond_;
    std::deque<Event> items_;
    vector<std::pair<std::chrono::steady_clock::time_point, string>> timers_;
};

static wstring currentUserSid() {
    HANDLE token = nullptr;
    wstring out;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return out;
    DWORD size = 0;
    GetTokenInformation(token, TokenUser, nullptr, 0, &size);
    vector<char> buf(size);
    if (GetTokenInformation(token, TokenUser, buf.data(), size, &size)) {
        LPWSTR sid = nullptr;
        if (ConvertSidToStringSidW(((TOKEN_USER *)buf.data())->User.Sid, &sid)) {
            out = sid;
            LocalFree(sid);
        }
    }
    CloseHandle(token);
    return out;
}

class ElectronProcess {
public:
    EventQueue events;
    // Shared with the reader thread, which is detached: a grandchild that
    // inherited Electron's stdout may keep the pipe open after Electron exits.
    std::shared_ptr<OutputCapture> output;

    ElectronProcess(const wstring &exe, const wstring &app, const wstring &logFile)
        : output(std::make_shared<OutputCapture>(logFile)) {
        string header = "\r\n===== launch " + isoNow() + " =====\r\n";
        output->append(header.data(), header.size());
        static std::atomic<int> counter{0};
        pipeName_ = wformat(L"\\\\.\\pipe\\stella-launcher-%lu-%llu-%d", GetCurrentProcessId(),
                           (unsigned long long)GetTickCount64(), counter++);
        mkdirs(P.runDir());
        pruneStatusFiles();
        statusFile_ = P.runDir() + L"\\start-" + pipeName_.substr(pipeName_.find(L"stella-launcher-") + 16) + L".json";
        DeleteFileW(statusFile_.c_str());

        SECURITY_ATTRIBUTES psa = {sizeof(psa), nullptr, FALSE};
        PSECURITY_DESCRIPTOR sd = nullptr;
        wstring sid = currentUserSid();
        if (!sid.empty() &&
            ConvertStringSecurityDescriptorToSecurityDescriptorW((L"D:P(A;;GA;;;" + sid + L")").c_str(), SDDL_REVISION_1, &sd,
                                                                 nullptr))
            psa.lpSecurityDescriptor = sd;
        pipe_ = CreateNamedPipeW(pipeName_.c_str(), PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE,
                                 PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS, 1, 65536, 65536,
                                 0, &psa);
        if (sd) LocalFree(sd);
        if (pipe_ == INVALID_HANDLE_VALUE) fail(format("could not create the launcher pipe (error %lu)", GetLastError()));
        writeEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        stopEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        channelDone_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);

        SECURITY_ATTRIBUTES sa = {sizeof(sa), nullptr, TRUE};
        HANDLE outRead = nullptr, outWrite = nullptr;
        CreatePipe(&outRead, &outWrite, &sa, 0);
        SetHandleInformation(outRead, HANDLE_FLAG_INHERIT, 0);
        HANDLE nul = openNul();
        PROCESS_INFORMATION pi;
        ZeroMemory(&pi, sizeof(pi));
        engine_ = isEngine(exe);
        Env env = electronEnvironment(pipeName_);
        env[L"STELLA_LAUNCHER_STATUS_FILE"] = statusFile_;
        if (P.isolated && trim(utf8(envVar(L"STELLA_LAUNCHER_TEST_LOST_PIPE"))) == "1") {
            LOG("supervisor: test: handing Stella a pipe name nobody serves");
            env[L"STELLA_LAUNCHER_PIPE"] = pipeName_ + L"-lost";
        }
        if (engine_) {
            sweepTmpPacks(app);
            env[L"STELLA_LAUNCHER_ENGINE"] = L"rune";
            env[L"STELLA_RUNE_SERVICES"] = L"1";
            env[L"STELLA_RUNE_ROOT"] = app + L"\\packages\\desktop-rune";
            env.erase(L"BUN_RUNTIME_TRANSPILER_CACHE_PATH");
            env[L"MIMALLOC_PURGE_DELAY"] = L"0";
            if (!gBunBin.empty()) env[L"STELLA_RUNE_BUN"] = gBunBin;
            if (!gBundleStage && !gVerifiedHead.empty()) env[L"STELLA_LAUNCHER_VERIFIED_HEAD"] = wide(gVerifiedHead);
        }
        wstring url = takeOpenUrl();
        vector<wstring> args = engine_ ? vector<wstring>{exe} : vector<wstring>{exe, app};
        if (!url.empty()) args.push_back(url);
        // A quiet restart's window never activates: shown without activation (minimized for "minimized"), whatever
        // the engine's first ShowWindow asks for.
        int showWindow = -1;
        if (const char *quiet = quietNow()) {
            showWindow = !strcmp(quiet, "minimized") ? SW_SHOWMINNOACTIVE : SW_SHOWNOACTIVATE;
            LOG("launcher: quiet restart (%s)", quiet);
        }
        // Stella and everything it starts run in Stella's job (stellaJob), killed with this launcher while it runs.
        job_ = stellaJob();
        bool ok = createProcess(exe, commandLine(args), app, env, nul, outWrite, outWrite, job_ ? CREATE_SUSPENDED : 0, &pi,
                                showWindow);
        DWORD error = GetLastError();
        CloseHandle(outWrite);
        CloseHandle(nul);
        if (!ok) {
            CloseHandle(outRead);
            CloseHandle(pipe_);
            job_ = nullptr;
            fail(format("could not start %s (error %lu)", utf8(exe).c_str(), error));
        }
        if (job_ && !AssignProcessToJobObject(job_, pi.hProcess)) {
            LOG("supervisor: could not put Stella in its job (error %lu); its processes are followed one by one", GetLastError());
            job_ = nullptr;
        }
        if (job_) armStellaJobs(true);
        if (job_) ResumeThread(pi.hThread);
        CloseHandle(pi.hThread);
        process_ = pi.hProcess;
        pid_ = pi.dwProcessId;
        LOG("supervisor: spawned %s pid %lu%s", engine_ ? "stella-engine" : "Electron", pid_, job_ ? " in its job" : "");

        std::thread([capture = output, outRead]() {
            char buf[16384];
            DWORD n = 0;
            while (ReadFile(outRead, buf, sizeof(buf), &n, nullptr) && n > 0) capture->append(buf, n);
            CloseHandle(outRead);
        }).detach();
        threads_.emplace_back([this]() {
            readChannel();
            SetEvent(channelDone_);
        });
        threads_.emplace_back([this]() {
            WaitForSingleObject(process_, INFINITE);
            endedAt_ = GetTickCount64();
            if (job_) endJob();
            else endLeftHosts();
            WaitForSingleObject(channelDone_, 1000);
            DWORD code = 0;
            GetExitCodeProcess(process_, &code);
            {
                std::lock_guard<std::mutex> lock(exitLock_);
                exited_ = true;
            }
            events.post({Event::Exited, string(), code});
        });
    }

    ~ElectronProcess() {
        SetEvent(stopEvent_);
        CancelIoEx(pipe_, nullptr);
        for (auto &t : threads_)
            if (t.joinable()) t.join();
        CloseHandle(pipe_);
        CloseHandle(writeEvent_);
        CloseHandle(channelDone_);
        CloseHandle(stopEvent_);
        CloseHandle(process_);
        DeleteFileW(statusFile_.c_str());
    }

    void send(const string &json) {
        string line = json + "\n";
        std::lock_guard<std::mutex> lock(writeLock_);
        if (!connected_) return;
        OVERLAPPED ov;
        ZeroMemory(&ov, sizeof(ov));
        ResetEvent(writeEvent_);
        ov.hEvent = writeEvent_;
        DWORD n = 0;
        if (!WriteFile(pipe_, line.data(), (DWORD)line.size(), &n, &ov) && GetLastError() == ERROR_IO_PENDING)
            GetOverlappedResult(pipe_, &ov, &n, TRUE);
    }

    void terminate() {
        {
            std::lock_guard<std::mutex> lock(exitLock_);
            if (exited_) return;
        }
        EnumWindows(
            [](HWND hwnd, LPARAM param) -> BOOL {
                DWORD pid = 0;
                GetWindowThreadProcessId(hwnd, &pid);
                if (pid == (DWORD)param) PostMessageW(hwnd, WM_CLOSE, 0, 0);
                return TRUE;
            },
            (LPARAM)pid_);
        ended_ = true;
        if (!job_) holdHosts();
        HANDLE process = nullptr;
        DuplicateHandle(GetCurrentProcess(), process_, GetCurrentProcess(), &process, 0, FALSE, DUPLICATE_SAME_ACCESS);
        std::thread([process]() {
            if (WaitForSingleObject(process, 8000) == WAIT_TIMEOUT) TerminateProcess(process, 1);
            CloseHandle(process);
        }).detach();
    }

    void forceKill() {
        ended_ = true;
        if (!job_) holdHosts();
        TerminateProcess(process_, 1);
    }
    DWORD pid() const { return pid_; }
    ULONGLONG endedAt() const { return endedAt_; }
    // This launcher is ending it, or it has ended.
    bool ending() const { return ended_ || endedAt_; }

    // What Stella's host last wrote to its status file (main/launcher-client.ts): its furthest startup phase, the
    // state of its end of the pipe, and whether a reply was running when it last looked (fresh only while the host
    // keeps rewriting the file, every few seconds while it is true). Empty phase when it wrote nothing.
    void readStatus(string &phase, string &channel, bool &turn) const {
        string data;
        turn = false;
        if (!readFile(statusFile_, data)) return;
        mj_value *status = mj_parse(data.data(), data.size());
        const char *p = mj_get_string(status, "phase"), *ch = mj_get_string(status, "channel");
        const mj_value *running = mj_get(status, "turn");
        if (p) phase = p;
        if (ch) channel = ch;
        WIN32_FILE_ATTRIBUTE_DATA attrs;
        if (running && running->type == MJ_BOOL && running->boolean &&
            GetFileAttributesExW(statusFile_.c_str(), GetFileExInfoStandard, &attrs)) {
            FILETIME now;
            GetSystemTimeAsFileTime(&now);
            ULONGLONG at = ((ULONGLONG)attrs.ftLastWriteTime.dwHighDateTime << 32) | attrs.ftLastWriteTime.dwLowDateTime;
            ULONGLONG nowAt = ((ULONGLONG)now.dwHighDateTime << 32) | now.dwLowDateTime;
            turn = nowAt < at || nowAt - at <= 30ULL * 10000000ULL;
        }
        mj_free(status);
    }

    string channelSummary() {
        std::lock_guard<std::mutex> lock(writeLock_);
        string out = format("%s, %d connection(s) accepted, %d refused", connected_ ? "connected" : "not connected", accepted_,
                            refused_);
        if (!lastRefused_.empty()) out += "; last refused " + lastRefused_;
        return out;
    }

    void dropChannel() {
        std::lock_guard<std::mutex> lock(writeLock_);
        if (connected_) DisconnectNamedPipe(pipe_);
    }

private:
    wstring pipeName_, statusFile_;
    HANDLE pipe_ = INVALID_HANDLE_VALUE, process_ = nullptr, writeEvent_ = nullptr, stopEvent_ = nullptr,
           channelDone_ = nullptr;
    DWORD pid_ = 0;
    bool engine_ = false;
    std::mutex writeLock_, exitLock_;
    bool connected_ = false, exited_ = false;
    int accepted_ = 0, refused_ = 0;
    string lastRefused_;
    std::mutex hostsLock_;
    vector<HANDLE> hosts_;
    HANDLE job_ = nullptr;
    std::atomic<bool> ended_{false};
    // When the process ended (GetTickCount64), 0 while it runs: set before what it left is ended and its exit reported.
    std::atomic<ULONGLONG> endedAt_{0};

    DWORD jobActive() {
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info;
        ZeroMemory(&info, sizeof(info));
        return QueryInformationJobObject(job_, JobObjectBasicAccountingInformation, &info, sizeof(info), nullptr)
                   ? info.ActiveProcesses : 0;
    }

    vector<DWORD> jobPids() {
        vector<char> buf(sizeof(JOBOBJECT_BASIC_PROCESS_ID_LIST) + 1024 * sizeof(ULONG_PTR));
        auto list = (JOBOBJECT_BASIC_PROCESS_ID_LIST *)buf.data();
        vector<DWORD> pids;
        if (!QueryInformationJobObject(job_, JobObjectBasicProcessIdList, list, (DWORD)buf.size(), nullptr) &&
            GetLastError() != ERROR_MORE_DATA)
            return pids;
        for (DWORD i = 0; i < list->NumberOfProcessIdsInList; i++) pids.push_back((DWORD)list->ProcessIdList[i]);
        return pids;
    }

    // git and its helpers (git.exe, git-remote-https.exe, ...): killed mid-write they leave 0-byte lock files in .git
    // that wedge every later sync, so they are never ended here.
    static bool isGitImage(const wstring &image) {
        size_t slash = image.find_last_of(L"\\/");
        return !_wcsnicmp(image.c_str() + (slash == wstring::npos ? 0 : slash + 1), L"git", 3);
    }

    // Whether image is one of Stella's executables: one from its install (runtimes\, app\, bin\, servers\: the engine,
    // Bun, the runtime, CLIs Stella ships), or the engine or Bun this launcher was handed.
    static bool stellaImage(const wstring &image) {
        auto within = [&](const wstring &dir) {
            return !dir.empty() && image.size() > dir.size() && !_wcsnicmp(image.c_str(), dir.c_str(), dir.size()) &&
                   (image[dir.size()] == L'\\' || image[dir.size()] == L'/');
        };
        return !image.empty() && (within(P.root) || within(P.installRoot()) || !_wcsicmp(image.c_str(), gEngineBin.c_str()) ||
                                  !_wcsicmp(image.c_str(), gBunBin.c_str()));
    }

    // Whether a process in Stella's job is Stella's own: it runs one of Stella's executables, and so does each process
    // above it up to the engine (or up to one that is gone). Everything else in the job is left running: an app Stella
    // opened for the person that didn't leave the job, what a person's agent started, even Stella's own Bun (on the
    // agent's PATH) running a dev server under a shell.
    bool stellaOwn(DWORD pid, HANDLE h, const std::map<DWORD, DWORD> &parents) {
        wstring image = processImage(h);
        ULONGLONG at = processStartTime(h);
        for (int depth = 0; depth < 32; depth++) {
            if (!stellaImage(image)) return false;
            auto parent = parents.find(pid);
            if (parent == parents.end() || parent->second == pid_) return true;
            HANDLE p = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, parent->second);
            if (!p) return true;
            ULONGLONG parentAt = processStartTime(p);
            wstring parentImage = processImage(p);
            bool exited = WaitForSingleObject(p, 0) != WAIT_TIMEOUT;
            CloseHandle(p);
            // A parent that has exited (its image can't be read any more), or whose id a later process took, is gone.
            if (exited || parentImage.empty() || !parentAt || !at || parentAt > at) return true;
            pid = parent->second;
            image = parentImage;
            at = parentAt;
        }
        return true;
    }

    // After the engine ends. When this launcher ended Stella (a start that never got ready, a quit or teardown that
    // never finished), what of Stella's own its job still runs 3 s later (a hung host, a runtime-aot worker) would keep
    // Stella's single-instance lock from the next start, so it is ended, except git, which is left to finish; the
    // rest of the job (stellaOwn) is never ended. When Stella ended by itself (quit, relaunch, crash), nothing it left
    // is ended. Either way the job then stops ending its processes when it is closed, so what is let go (git, an app
    // Stella opened that didn't break away) lives on.
    void endJob() {
        if (ended_) {
            ULONGLONG until = GetTickCount64() + 3000;
            while (jobActive() > 0 && GetTickCount64() < until) Sleep(100);
            std::map<DWORD, DWORD> parents;
            HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if (snapshot != INVALID_HANDLE_VALUE) {
                PROCESSENTRY32W entry;
                ZeroMemory(&entry, sizeof(entry));
                entry.dwSize = sizeof(entry);
                for (BOOL more = Process32FirstW(snapshot, &entry); more; more = Process32NextW(snapshot, &entry))
                    parents[entry.th32ProcessID] = entry.th32ParentProcessID;
                CloseHandle(snapshot);
            }
            int git = 0, left = 0;
            // Every process is classified before any is ended: ending a parent first (the host Bun above a
            // runtime-aot worker) would make its child look like a stranger's.
            vector<std::pair<HANDLE, wstring>> ending;
            for (DWORD pid : jobPids()) {
                HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE, FALSE, pid);
                if (!h) continue;
                wstring image = processImage(h);
                if (WaitForSingleObject(h, 0) != WAIT_TIMEOUT) {
                } else if (isGitImage(image)) {
                    git++;
                } else if (!stellaOwn(pid, h, parents)) {
                    left++;
                    LOG("supervisor: pid %lu (%s) in Stella's job isn't one of Stella's own programs; leaving it", pid,
                        utf8(image).c_str());
                } else {
                    ending.push_back({h, image});
                    continue;
                }
                CloseHandle(h);
            }
            for (auto &[h, image] : ending) {
                LOG("supervisor: pid %lu (%s) Stella left running in its job outlived the engine; ending it",
                    GetProcessId(h), utf8(image).c_str());
                TerminateProcess(h, 1);
            }
            for (auto &[h, image] : ending) {
                WaitForSingleObject(h, 5000);
                CloseHandle(h);
            }            if (git) LOG("supervisor: leaving %d git process(es) Stella left running in its job to finish", git);
            if (left) LOG("supervisor: left %d process(es) that aren't Stella's own running", left);
        }
        armStellaJobs(false);
    }    // Stella's host under the engine (the shapes engineHost accepts) doesn't end with the engine. One Stella ends is
    // held here and ended after the engine, so it can't keep the single-instance lock from the next start.
    void holdHosts() {
        if (!engine_) return;
        std::lock_guard<std::mutex> lock(hostsLock_);
        if (!hosts_.empty()) return;
        HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snapshot == INVALID_HANDLE_VALUE) return;
        vector<std::pair<DWORD, DWORD>> all;
        PROCESSENTRY32W entry;
        ZeroMemory(&entry, sizeof(entry));
        entry.dwSize = sizeof(entry);
        for (BOOL more = Process32FirstW(snapshot, &entry); more; more = Process32NextW(snapshot, &entry))
            all.push_back({entry.th32ProcessID, entry.th32ParentProcessID});
        CloseHandle(snapshot);
        ULONGLONG engineAt = processStartTime(process_);
        for (auto &child : all) {
            if (child.second != pid_) continue;
            HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE, FALSE, child.first);
            if (!h) continue;
            ULONGLONG at = processStartTime(h);
            wstring image = processImage(h);
            bool worker = isOneExecutableHost(image);
            if (!engineAt || at < engineAt || (!worker && !isBunImage(image))) {
                CloseHandle(h);
                continue;
            }
            hosts_.push_back(h);
            if (!worker) continue;
            for (auto &grandchild : all) {
                if (grandchild.second != child.first) continue;
                HANDLE g = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE, FALSE, grandchild.first);
                if (!g) continue;
                if (processStartTime(g) >= at && isBunImage(processImage(g))) hosts_.push_back(g);
                else CloseHandle(g);
            }
        }
    }

    void endLeftHosts() {
        std::lock_guard<std::mutex> lock(hostsLock_);
        for (HANDLE h : hosts_) {
            if (WaitForSingleObject(h, 5000) == WAIT_TIMEOUT) {
                LOG("supervisor: Stella's host (pid %lu) outlived the engine; ending it", GetProcessId(h));
                TerminateProcess(h, 1);
                WaitForSingleObject(h, 5000);
            }
            CloseHandle(h);
        }
        hosts_.clear();
    }
    vector<std::thread> threads_;

    // Temp packs a fetch ended mid-transfer leaves in the checkout (a git ended with its job, or by Stella's quit),
    // once nothing can still be writing them: before a start, older than a minute. Git for Windows makes them read-only
    // (as every object file), and DeleteFileW refuses a read-only file, so the attribute comes off first.
    static void sweepTmpPacks(const wstring &app) {
        wstring dir = app + L"\\.git\\objects\\pack\\";
        WIN32_FIND_DATAW found;
        HANDLE find = FindFirstFileW((dir + L"tmp_*").c_str(), &found);
        if (find == INVALID_HANDLE_VALUE) return;
        FILETIME now;
        GetSystemTimeAsFileTime(&now);
        ULONGLONG nowAt = ((ULONGLONG)now.dwHighDateTime << 32) | now.dwLowDateTime, bytes = 0;
        int count = 0;
        do {
            ULONGLONG at = ((ULONGLONG)found.ftLastWriteTime.dwHighDateTime << 32) | found.ftLastWriteTime.dwLowDateTime;
            if (found.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY || nowAt <= at || nowAt - at <= 600000000ULL) continue;
            wstring path = dir + found.cFileName;
            if (found.dwFileAttributes & FILE_ATTRIBUTE_READONLY)
                SetFileAttributesW(path.c_str(), found.dwFileAttributes & ~(DWORD)FILE_ATTRIBUTE_READONLY);
            if (DeleteFileW(path.c_str())) {
                bytes += ((ULONGLONG)found.nFileSizeHigh << 32) | found.nFileSizeLow;
                count++;
            } else {
                DWORD error = GetLastError();
                LOG("supervisor: could not remove temp pack %s (error %lu)", utf8(path).c_str(), error);
            }
        } while (FindNextFileW(find, &found));
        FindClose(find);
        if (count) LOG("supervisor: removed %d temp pack file(s) (%llu MB) an ended fetch left", count, bytes >> 20);
    }

    static void pruneStatusFiles() {
        WIN32_FIND_DATAW found;
        HANDLE find = FindFirstFileW((P.runDir() + L"\\start-*").c_str(), &found);
        if (find == INVALID_HANDLE_VALUE) return;
        FILETIME now;
        GetSystemTimeAsFileTime(&now);
        ULONGLONG nowAt = ((ULONGLONG)now.dwHighDateTime << 32) | now.dwLowDateTime;
        do {
            ULONGLONG at = ((ULONGLONG)found.ftLastWriteTime.dwHighDateTime << 32) | found.ftLastWriteTime.dwLowDateTime;
            if (!(found.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) && nowAt > at && nowAt - at > 864000000000ULL)
                DeleteFileW((P.runDir() + L"\\" + found.cFileName).c_str());
        } while (FindNextFileW(find, &found));
        FindClose(find);
    }

    static wstring wformat(const wchar_t *fmt, ...) {
        wchar_t buf[512];
        va_list ap;
        va_start(ap, fmt);
        _vsnwprintf(buf, 511, fmt, ap);
        va_end(ap);
        buf[511] = 0;
        return buf;
    }

    bool waitIo(OVERLAPPED *ov, DWORD *n, bool orExit = false) {
        HANDLE handles[3] = {ov->hEvent, stopEvent_, process_};
        DWORD w = WaitForMultipleObjects(orExit ? 3 : 2, handles, FALSE, INFINITE);
        if (w != WAIT_OBJECT_0) {
            CancelIoEx(pipe_, ov);
            GetOverlappedResult(pipe_, ov, n, TRUE);
            return false;
        }
        return GetOverlappedResult(pipe_, ov, n, FALSE) != 0;
    }

    void readChannel() {
        HANDLE event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        OVERLAPPED ov;
        ZeroMemory(&ov, sizeof(ov));
        ov.hEvent = event;
        DWORD n = 0;
        // A refused client is let go and the pipe waits for the next one, so a stranger that got in first
        // can't keep Stella's own host out. When Stella's host lets go while Stella still runs, the pipe waits
        // for it to connect again (launcher-client.ts reconnects).
        for (;;) {
            ULONG client = 0;
            for (;;) {
                ZeroMemory(&ov, sizeof(ov));
                ResetEvent(event);
                ov.hEvent = event;
                bool connected = ConnectNamedPipe(pipe_, &ov) != 0;
                if (!connected) {
                    DWORD error = GetLastError();
                    if (error == ERROR_PIPE_CONNECTED) connected = true;
                    else if (error == ERROR_IO_PENDING) connected = waitIo(&ov, &n, true);
                }
                if (!connected) {
                    CloseHandle(event);
                    return;
                }
                client = 0;
                string chain;
                bool known = GetNamedPipeClientProcessId(pipe_, &client) && client;
                if (known && (client == pid_ || (engine_ && engineHost(client, process_, pid_, &chain)))) break;
                string refusal = known ? format("pid %lu%s", client, chain.c_str()) : format("unknown (error %lu)", GetLastError());
                if (known)
                    LOG("channel: refused a client %s didn't start (%s)", engine_ ? "stella-engine" : "Electron", refusal.c_str());
                else
                    LOG("channel: refused a client whose process can't be told (%s)", refusal.c_str());
                DisconnectNamedPipe(pipe_);
                int refused;
                {
                    std::lock_guard<std::mutex> lock(writeLock_);
                    refused = ++refused_;
                    lastRefused_ = refusal;
                }
                if (refused > 16 || WaitForSingleObject(stopEvent_, 0) == WAIT_OBJECT_0) {
                    CloseHandle(event);
                    return;
                }
            }
            int accepted;
            {
                std::lock_guard<std::mutex> lock(writeLock_);
                connected_ = true;
                accepted = ++accepted_;
            }
            if (accepted > 1) LOG("channel: Stella's host connected again (pid %lu, connection %d)", client, accepted);
            string pending;
            char buf[8192];
            for (;;) {
                ZeroMemory(&ov, sizeof(ov));
                ResetEvent(event);
                ov.hEvent = event;
                BOOL ok = ReadFile(pipe_, buf, sizeof(buf), &n, &ov);
                if (!ok) {
                    if (GetLastError() != ERROR_IO_PENDING || !waitIo(&ov, &n)) break;
                }
                if (n == 0) break;
                pending.append(buf, n);
                size_t nl;
                while ((nl = pending.find('\n')) != string::npos) {
                    events.post({Event::Message, pending.substr(0, nl)});
                    pending.erase(0, nl + 1);
                }
            }
            {
                std::lock_guard<std::mutex> lock(writeLock_);
                connected_ = false;
            }
            DisconnectNamedPipe(pipe_);
            if (WaitForSingleObject(stopEvent_, 0) == WAIT_OBJECT_0 || WaitForSingleObject(process_, 0) == WAIT_OBJECT_0) break;
            LOG("channel: Stella's host closed the pipe; listening for it again");
        }
        CloseHandle(event);
    }
};

enum class OutcomeKind { Quit, Relaunch, Crashed, Failed, ProfileInUse };

struct Outcome {
    OutcomeKind kind;
    double sinceReady = 0;
    string detail;
    string reason;
    vector<string> output;
    int quiet = 0; // Relaunch: Stella asked for a background restart (a quiet kind)
};

static void handlePrepared(const mj_value *message) {
    const char *lockHash = mj_get_string(message, "lockHash");
    const char *head = mj_get_string(message, "head");
    bool noted = false;
    std::lock_guard<std::recursive_mutex> lock(gStateLock);
    try {
        if (lockHash) {
            string actual = sha256File(P.app() + L"\\bun.lock");
            if (actual == lockHash) {
                S.bunLockHash = actual;
                LOG("supervisor: Stella installed the dependencies for lock %s", short12(actual).c_str());
                noted = true;
            }
        }
        if (head) {
            string actual = gGit->run({"rev-parse", "HEAD"}, P.app());
            if (actual == head) {
                S.preparedHead = actual;
                LOG("supervisor: Stella prepared %s", short12(actual).c_str());
                noted = true;
            }
        }
    } catch (const LauncherError &e) {
        LOG("supervisor: could not check what Stella prepared: %s", e.message.c_str());
    }
    if (noted) S.save();
}

static void handleSign(const mj_value *message, ElectronProcess &process, bool ahead) {
    const mj_value *id = mj_get(message, "id");
    string idText = "null";
    if (id && id->type == MJ_NUMBER) {
        idText = id->number == (double)(long long)id->number ? format("%lld", (long long)id->number) : format("%.17g", id->number);
    } else if (id && id->type == MJ_STRING) {
        char *q = mj_quote(id->string);
        idText = q;
        free(q);
    }
    const char *commit = mj_get_string(message, "commit");
    try {
        string head = ahead ? signCommit(commit ? commit : "") : signHead(commit ? commit : "");
        if (!ahead) forgetDepsIfLockMoved();
        char *q = mj_quote(head.c_str());
        process.send(format("{\"op\":\"sign-result\",\"id\":%s,\"ok\":true,\"commit\":%s}", idText.c_str(), q));
        free(q);
    } catch (const LauncherError &e) {
        LOG("signing: refused: %s", e.message.c_str());
        char *q = mj_quote(e.message.c_str());
        process.send(format("{\"op\":\"sign-result\",\"id\":%s,\"ok\":false,\"error\":%s}", idText.c_str(), q));
        free(q);
    }
}

static std::mutex gSupervisedLock;
static EventQueue *gSupervised = nullptr;

struct SupervisedRegistration {
    explicit SupervisedRegistration(EventQueue *events) {
        std::lock_guard<std::mutex> lock(gSupervisedLock);
        gSupervised = events;
    }
    ~SupervisedRegistration() {
        std::lock_guard<std::mutex> lock(gSupervisedLock);
        gSupervised = nullptr;
    }
};

static void requestShutdown() {
    std::lock_guard<std::mutex> lock(gSupervisedLock);
    if (gSupervised) gSupervised->post({Event::Timer, "shutdown"});
}

static bool requestFocus() {
    std::lock_guard<std::mutex> lock(gSupervisedLock);
    if (!gSupervised) return false;
    gSupervised->post({Event::Timer, "focus"});
    return true;
}

static void refreshInstallInfo();
static void hydrateStart();
static bool hydrationRunning();
static bool markBundleKnownGood(const string &commit);
static bool setupActive(int stage);
enum SetupStage { SetupInstall = 0, SetupHydrate = 1, SetupStart = 2, SetupStages = 3 };
static SetupStartup gSetupStartup;
static bool gSetupPublishedBundle;
static void setupEnd(int stage, const char *outcome, const string &failure);
static void setupCountsFlushLater();
static bool quitDuringSetupTest();
static void setupStartBegin(const string &version);
static void setupStartReady(const string &version);
static void setupStageTouch(int stage);
static Outcome superviseRun(const wstring &electron);

static Outcome supervise(const wstring &electron) {
    Outcome outcome = superviseRun(electron);
    if (setupActive(SetupStart)) {
        if (outcome.kind == OutcomeKind::Relaunch || outcome.kind == OutcomeKind::Crashed ||
            (outcome.kind == OutcomeKind::Quit && outcome.reason.empty()))
            setupEnd(SetupStart, nullptr, string());
        else
            setupEnd(SetupStart, "failed", outcome.reason.empty() ? string("other") : outcome.reason);
    }
    return outcome;
}

static Outcome superviseRun(const wstring &electron) {
    const char *child = isEngine(electron) ? "stella-engine" : "Electron";
    string spawnedHead, spawnedBundle;
    if (!gBundleStage)
        try { spawnedHead = readGitHead(P.app()); } catch (const LauncherError &) {}
    else {
        std::lock_guard<std::recursive_mutex> lock(gStateLock);
        spawnedBundle = S.bundleCommit;
    }
    {
        string release;
        if (O.source.empty() && !O.backendOverride && !O.backendArg && !gHasServer) {
            if (gBundleStage && gSetupPublishedBundle) {
                std::lock_guard<std::recursive_mutex> lock(gStateLock);
                release = S.bundleCommit;
            } else if (!spawnedHead.empty()) {
                try {
                    string published = string("refs/remotes/") + kUpstreamRemoteName + "/" + kUpstreamBranch;
                    if (gGit->run({"rev-parse", "--verify", published + "^{commit}"}, P.app()) == spawnedHead)
                        release = spawnedHead;
                } catch (const LauncherError &) {}
            }
        }
        setup_startup_begin(&gSetupStartup, release.c_str(),
                            isEngine(electron) ? (release.empty() ? "other" : gEngineVersion.c_str()) : nullptr);
    }
    setup_startup_head(&gSetupStartup, spawnedHead.c_str());
    const bool countsStart = !setupActive(SetupInstall);
    char startVersion[SETUP_START_VERSION_MAX];
    setup_start_version(startVersion, !spawnedHead.empty() ? spawnedHead.c_str() : spawnedBundle.c_str(),
                        isEngine(electron) ? (gEngineVersion.empty() ? "rune" : gEngineVersion.c_str()) : nullptr);
    std::unique_ptr<ElectronProcess> process;
    try {
        process.reset(new ElectronProcess(electron, P.app(), P.electronLog()));
    } catch (const LauncherError &e) {
        gSetupStartup.termination = "spawn-failed";
        if (countsStart) setupStartBegin(startVersion);
        return {OutcomeKind::Failed, 0, string(), "Stella could not be started: " + e.message, {}};
    }
    if (gSetupStartup.phase) gSetupStartup.phase = "spawned";
    if (countsStart) {
        setupStartBegin(startVersion);
        process->events.after(SETUP_START_TOUCH_SECONDS, "start-touch");
    }
    gUi->holdIncoming(process->pid());
    SupervisedRegistration registration(&process->events);
    process->events.after(O.readyTimeout, "ready-timeout");

    bool ready = false;
    ULONGLONG readyAt = 0;
    string pendingReason;
    bool pending = false, quitRequested = false, announced = false, teardownForced = false, focusPending = false;
    bool shutdownRequested = false;
    bool expectedExit = false;
    bool profileInUse = false;
    bool waitedLonger = false;
    DWORD announcedCode = 0;
    int announcedQuiet = 0;
    const string dropChannelOn = P.isolated ? trim(utf8(envVar(L"STELLA_LAUNCHER_TEST_DROP_CHANNEL"))) : string();
    bool channelDropped = false;
    auto takeReady = [&]() {
        ready = true;
        readyAt = GetTickCount64();
        gSetupStartup.ready = 1;
        LOG("supervisor: ready");
        quietEnd("Stella is ready");
        gUi->hideHold(true);
        trialConfirm();
        if (openUrlWaiting()) process->events.post({Event::Timer, "focus"});
        if (setupActive(0)) {
            setupEnd(0, "done", string());
            setupCountsFlushLater();
        }
        setupStartReady(startVersion);
        if (gBundleStage) {
            std::lock_guard<std::recursive_mutex> lock(gStateLock);
            if (!S.bundleCommit.empty() && S.bundleReadyAt.empty()) {
                S.bundleReadyAt = isoNow();
                S.save();
            }
        }
        if (gBundleStage) hydrateStart();
        process->events.after(O.stableSeconds, "stable");
        gUi->running();
        if (O.selfTest) process->events.after(O.hold, "self-test-quit");
    };
    auto dropChannelForTest = [&](const char *on) {
        if (channelDropped || dropChannelOn != on) return;
        channelDropped = true;
        LOG("supervisor: test: dropping the pipe on %s", on);
        process->dropChannel();
    };
    for (;;) {
        Event event = process->events.next();
        if (event.kind == Event::Message) {
            mj_value *message = mj_parse(event.text.data(), event.text.size());
            const char *op = mj_get_string(message, "op");
            if (!message) {
                LOG("channel: ignored malformed line %s", event.text.substr(0, 200).c_str());
            } else if (op && !strcmp(op, "startup")) {
                const char *phase = mj_get_string(message, "phase");
                if (!ready && !pending && !announced) {
                    const char *was = gSetupStartup.phase;
                    setup_startup_progress(&gSetupStartup, phase);
                    if (gSetupStartup.phase != was) setupStageTouch(SetupStart);
                }
                if (phase && !strcmp(phase, "host-connected")) dropChannelForTest("host-connected");
            } else if (op && !strcmp(op, "ready")) {
                if (pending || announced) {
                    if (!ready) LOG("supervisor: %s reported ready after this run was ended; ignored", child);
                } else if (!ready) {
                    takeReady();
                } else {
                    LOG("supervisor: %s reported ready again on a new connection", child);
                }
                dropChannelForTest("ready");
            } else if (op && !strcmp(op, "hold")) {
                UpdateHold hold;
                if (ready && !pending && !announced && !shutdownRequested && UpdateHold::read(message, hold))
                    gUi->showHold(std::move(hold), process->pid());
            } else if (op && !strcmp(op, "focused")) {
                focusPending = false;
                const mj_value *focused = mj_get(message, "focused");
                if (mj_get(message, "pending"))
                    LOG("supervisor: %s is still drawing its window; it comes forward once shown", child);
                else if (focused && focused->type == MJ_BOOL && !focused->boolean)
                    LOG("supervisor: %s's window didn't take the focus (Windows declined it)", child);
            } else if (op && !strcmp(op, "sign")) {
                handleSign(message, *process, false);
            } else if (op && !strcmp(op, "sign-commit")) {
                handleSign(message, *process, true);
            } else if (op && !strcmp(op, "prepared")) {
                handlePrepared(message);
            } else if (op && !strcmp(op, "exiting")) {
                double code = 0;
                mj_get_number(message, "code", &code);
                const mj_value *expected = mj_get(message, "expected");
                if (expected && expected->type == MJ_BOOL && expected->boolean) expectedExit = true;
                announced = true;
                announcedCode = (DWORD)code;
                announcedQuiet = quietKind(mj_get_string(message, "quiet"));
                LOG("supervisor: %s is exiting with %lu%s%s%s", child, announcedCode, announcedQuiet ? " (quiet: " : "",
                    announcedQuiet ? kQuietKinds[announcedQuiet] : "", announcedQuiet ? ")" : "");
                process->events.after(10, "exit-grace");
                if (expectedExit || announcedCode == kRelaunchExitCode) setupEnd(SetupStart, nullptr, string());
            } else if (op && !strcmp(op, "profile-in-use")) {
                const char *reason = mj_get_string(message, "reason");
                LOG("supervisor: %s found another Stella in this profile that doesn't answer", child);
                if (!pending) {
                    pending = true;
                    profileInUse = true;
                    setup_startup_progress(&gSetupStartup, "host-connected");
                    gSetupStartup.termination = "reported-failure";
                    pendingReason = reason ? reason : "Another copy of Stella is still running and isn't responding.";
                    process->terminate();
                }
            } else if (op && !strcmp(op, "failed")) {
                const char *reason = mj_get_string(message, "reason");
                LOG("supervisor: %s reported failure: %s", child, reason ? reason : "unknown");
                if (!pending) {
                    pending = true;
                    setup_startup_progress(&gSetupStartup, "host-connected");
                    gSetupStartup.termination = "reported-failure";
                    pendingReason = string("Stella reported a problem: ") + (reason ? reason : "unknown");
                    process->terminate();
                }
            } else {
                LOG("supervisor: ignored message %s", event.text.substr(0, 200).c_str());
            }
            mj_free(message);
        } else if (event.kind == Event::Timer) {
            const string &name = event.text;
            if (name == "start-touch" && !ready) {
                setupStageTouch(SetupStart);
                process->events.after(SETUP_START_TOUCH_SECONDS, "start-touch");
            } else if (name == "ready-timeout" && !ready && !pending && !announced) {
                string phase, channel;
                bool turn = false;
                process->readStatus(phase, channel, turn);
                LOG("supervisor: no ready within %ds; pipe: %s; status file: %s (channel %s%s)", (int)O.readyTimeout * (waitedLonger ? 2 : 1),
                    process->channelSummary().c_str(), phase.empty() ? "none" : phase.c_str(), channel.empty() ? "none" : channel.c_str(),
                    turn ? ", a reply running" : "");
                if (phase == "ready" || phase == "window-painted" || turn) {
                    LOG("supervisor: Stella started but nothing arrived on its pipe (%s); taking its status file", channel.c_str());
                    setup_startup_progress(&gSetupStartup, "host-connected");
                    setup_startup_progress(&gSetupStartup, "window-painted");
                    takeReady();
                } else if (phase == "host-connected" && !waitedLonger) {
                    LOG("supervisor: Stella's host is up but not ready yet (channel %s); giving it another %ds", channel.c_str(),
                        (int)O.readyTimeout);
                    waitedLonger = true;
                    setup_startup_progress(&gSetupStartup, "host-connected");
                    process->events.after(O.readyTimeout, "ready-timeout");
                } else {
                    gSetupStartup.termination = "timeout";
                    pending = true;
                    pendingReason = format("Stella didn't finish starting within %d seconds.", (int)O.readyTimeout * (waitedLonger ? 2 : 1));
                    process->terminate();
                }
            } else if (name == "stable" && process->ending()) {
                // Not for a start that has died (its exit is reported once what it left is ended) or that this
                // launcher is ending: neither is proof it works.
                process->events.after(0.2, "stable");
            } else if (name == "stable" && !pending && !spawnedHead.empty()) {
                try {
                    gGit->run({"update-ref", kKnownGoodRef, spawnedHead}, P.app());
                    LOG("supervisor: %ds stable; %s = %s", (int)O.stableSeconds, kKnownGoodRef, short12(spawnedHead).c_str());
                    refreshInstallInfo();
                } catch (const LauncherError &e) {
                    LOG("supervisor: could not mark known-good: %s", e.message.c_str());
                }
            } else if (name == "stable" && !pending && !spawnedBundle.empty()) {
                if (markBundleKnownGood(spawnedBundle)) refreshInstallInfo();
            } else if (name == "self-test-quit" && !quitRequested && hydrationRunning() && !quitDuringSetupTest()) {
                process->events.after(0.5, "self-test-quit");
            } else if ((name == "self-test-quit" || name == "shutdown") && !quitRequested) {
                LOG("supervisor: %s asks %s to quit", name == "shutdown" ? "Shut down" : "self-test", child);
                quitRequested = true;
                shutdownRequested = name == "shutdown";
                process->send("{\"op\":\"quit\"}");
                process->events.after(30, "quit-timeout");
            } else if (name == "focus" && ready && !pending) {
                focusPending = true;
                wstring url = takeOpenUrl();
                if (url.empty()) {
                    process->send("{\"op\":\"focus\"}");
                } else {
                    char *q = mj_quote(utf8(url).c_str());
                    process->send(format("{\"op\":\"focus\",\"url\":%s}", q));
                    free(q);
                    if (openUrlWaiting()) process->events.post({Event::Timer, "focus"});
                }
                process->events.after(1.5, "focus-timeout");
            } else if (name == "focus") {
                gUi->reveal();
            } else if (name == "focus-timeout" && focusPending) {
                focusPending = false;
                LOG("supervisor: %s didn't come forward; showing the launcher window", child);
                gUi->reveal();
            } else if (name == "quit-timeout" && !announced) {
                LOG("supervisor: %s did not quit in time; terminating", child);
                process->terminate();
            } else if (name == "exit-grace") {
                LOG("supervisor: %s's teardown is still running 10s after it announced its exit; terminating", child);
                teardownForced = true;
                process->forceKill();
            }
        } else {
            Sleep(300);
            vector<string> output = process->output->lastLines();
            string detail = format("exit %lu", event.code);
            LOG("supervisor: %s exited (%s)", child, detail.c_str());
            if (shutdownRequested) {
                DWORD code = announced ? announcedCode : event.code;
                if (code != 0) LOG("supervisor: %s didn't quit cleanly when shut down (%s); quitting anyway", child, detail.c_str());
                if (setupActive(SetupStart)) {
                    if (announced) setup_startup_progress(&gSetupStartup, "host-connected");
                    gSetupStartup.termination = setup_startup_exit_code(code);
                    setupEnd(SetupStart, "abandoned", string());
                }
                return {OutcomeKind::Quit, 0, detail, string(), output};
            }
            if (pending) return {profileInUse ? OutcomeKind::ProfileInUse : OutcomeKind::Failed, 0, detail, pendingReason, output};
            if (announced && teardownForced)
                LOG("supervisor: %s's teardown did not finish; its announced exit %lu stands but cleanup is incomplete",
                    child, announcedCode);
            DWORD code = announced ? announcedCode : event.code;
            if (announced) setup_startup_progress(&gSetupStartup, "host-connected");
            gSetupStartup.termination = setup_startup_exit_code(code);
            if (code == kRelaunchExitCode) {
                Outcome relaunch{OutcomeKind::Relaunch, 0, detail, string(), output};
                relaunch.quiet = announced ? announcedQuiet : 0;
                return relaunch;
            }
            if (quitRequested && code != 0)
                return {OutcomeKind::Failed, 0, detail, "Stella didn't quit cleanly when asked (" + detail + ").", output};
            if (code == 0) {
                if (!ready && O.selfTest)
                    return {OutcomeKind::Failed, 0, detail, "Stella quit before it finished starting.", output};
                if (!ready && !quitRequested && !expectedExit)
                    return {OutcomeKind::Quit, 0, detail, "Stella quit before it finished starting.", output};
                return {OutcomeKind::Quit, 0, detail, string(), output};
            }
            if (!ready)
                return {OutcomeKind::Failed, 0, detail, "Stella stopped before it finished starting (" + detail + ").", output};
            return {OutcomeKind::Crashed, ((process->endedAt() ? process->endedAt() : GetTickCount64()) - readyAt) / 1000.0, detail,
                    string(), output};
        }
    }
}

static bool hasKnownGood() {
    if (!exists(P.app())) return false;
    if (!readGitRefFast(P.app(), kKnownGoodRef).empty()) return true;
    if (isStandardGitDir(P.app())) return false;
    if (!gGit) return false;
    try {
        return gGit->raw({"rev-parse", "--verify", "--quiet", string(kKnownGoodRef) + "^{commit}"}, P.app()).code == 0;
    } catch (const LauncherError &) {
        return false;
    }
}

static void resetInstallState() {
    S = State();
    S.installedAt = isoNow();
    S.save();
}

// The DPAPI-protected signing key is there but this Windows account can't unlock it (launcher data
// restored into another account, or its DPAPI keys lost to a password reset): every start fails on it.
static bool signingKeyLocked() {
    if (!trim(utf8(envVar(L"STELLA_LAUNCHER_KEY_FILE"))).empty()) return false;
    string stored;
    if (!readFile(P.signingKey(), stored)) return false;
    DATA_BLOB entropy = {(DWORD)strlen(kSigningKeyEntropy), (BYTE *)kSigningKeyEntropy};
    DATA_BLOB in = {(DWORD)stored.size(), (BYTE *)stored.data()}, out = {0, nullptr};
    if (CryptUnprotectData(&in, nullptr, &entropy, nullptr, nullptr, CRYPTPROTECT_UI_FORBIDDEN, &out)) {
        SecureZeroMemory(out.pbData, out.cbData);
        LocalFree(out.pbData);
        return false;
    }
    LOG("signing: the signing key can't be unlocked here (error %lu)", GetLastError());
    return true;
}

static void reinstall() {
    if (hydrationRunning()) fail("Stella is still finishing setup. Try again once it has finished.");
    const wstring stamp = std::to_wstring((long long)time(nullptr));
    if (exists(P.app())) {
        wstring aside = P.installRoot() + L"\\app.previous-" + stamp;
        if (!MoveFileExW(P.app().c_str(), aside.c_str(), 0))
            fail(format("could not move the old checkout aside (error %lu)", GetLastError()));
        LOG("recovery: moved the old checkout to %s", utf8(aside).c_str());
    }
    // A signing key this account can't unlock would stop the clean install too. It goes aside with
    // the old checkout, and the new install gets a new key: the old checkout is never trusted with it.
    if (!gSigner && signingKeyLocked()) {
        wstring keyAside = P.signingKey() + L".previous-" + stamp;
        if (!MoveFileExW(P.signingKey().c_str(), keyAside.c_str(), 0))
            fail(format("could not move the signing key aside (error %lu)", GetLastError()));
        LOG("recovery: moved the signing key this account can't unlock to %s", utf8(keyAside).c_str());
        wstring seed = P.signingKey() + L".mldsa44";
        if (exists(seed) && !MoveFileExW(seed.c_str(), (seed + L".previous-" + stamp).c_str(), 0))
            fail(format("could not move the post-quantum signing key aside (error %lu)", GetLastError()));
    }
    resetInstallState();
    hydrationRetire();
}

static void noteReturnedFrom(const string &head) {
    char note[256];
    if (!setup_startup_note(note, sizeof note, &gSetupStartup, head.c_str())) return;
    try {
        wstring gitDir = gitPathHere(gGit->run({"rev-parse", "--absolute-git-dir"}, P.app()));
        if (!writeFileAtomic(gitDir + L"\\" + wide(RETURNED_FROM_NOTE), note))
            LOG("recovery: could not write %s", RETURNED_FROM_NOTE);
    } catch (const LauncherError &e) {
        LOG("recovery: could not write %s: %s", RETURNED_FROM_NOTE, e.message.c_str());
    }
}

static bool returnToKnownGood(bool automatic) {
    if (!hasKnownGood()) {
        reinstall();
        return true;
    }
    SharedHost host;
    int rc = sk_return_to_known_good(&host.h, automatic);
    if (rc < 0) failShared(host);
    return rc == 0;
}

static string fetchPublished() {
    wstring app = P.app();
    string upstream = string("refs/remotes/") + kUpstreamRemoteName + "/" + kUpstreamBranch, branch = O.sourceRef;
    const string candidate = "refs/stella/published-candidate";
    const string gd = utf8(appGitDir());
    if (!O.source.empty()) {
        gGit->run({"fetch", "--quiet", "--no-tags", O.source,
                   "+" + (O.sourceRef.empty() ? string("HEAD") : O.sourceRef) + ":" + candidate},
                  app);
        if (branch.empty()) branch = followedUpstreamBranch();
        if (appReleaseOn()) fetchReleaseNotes(gd, O.source, {}, app);
    } else {
        string remote, token;
        bootstrapAccess(remote, token);
        vector<std::pair<wstring, wstring>> env = {{L"GIT_CONFIG_COUNT", L"2"},
                                                  {L"GIT_CONFIG_KEY_0", L"http.extraHeader"},
                                                  {L"GIT_CONFIG_VALUE_0", wide("Authorization: Bearer " + token)},
                                                  {L"GIT_CONFIG_KEY_1", L"protocol.version"},
                                                  {L"GIT_CONFIG_VALUE_1", L"1"}};
        withUpstreamBranch([&](const string &taken) {
            gGit->run({"fetch", "--quiet", "--no-tags", remote, "+refs/heads/" + taken + ":" + candidate}, app, env);
            branch = taken;
        });
        if (appReleaseOn()) fetchReleaseNotes(gd, remote, env, app);
    }
    string tip = gGit->run({"rev-parse", "--verify", candidate + "^{commit}"}, app);
    SarStatement st;
    string why;
    int verdict = checkReleaseNote(gd, tip, branch, app, st, why);
    try {
        if (verdict == SAR_INVALID) fail(why);
        appReleaseAdmit(tip, branch, verdict, st, false, SAR_SOURCE_KIND);
    } catch (const LauncherError &e) {
        LOG("release: not taking the published %s: %s", short12(tip).c_str(), e.message.c_str());
        throw;
    }
    {
        std::lock_guard<std::mutex> lock(gAppReleaseLock);
        gPublishedTip = tip;
        gPublishedRelease = st;
        gPublishedVerdict = verdict;
    }
    gGit->run({"update-ref", upstream, tip}, app);
    return tip;
}

// Raises the shared record to the published tip fetchPublished checked, before the checkout moves onto it.
static void takePublished(const string &tip) {
    SarStatement st;
    int verdict;
    {
        std::lock_guard<std::mutex> lock(gAppReleaseLock);
        if (gPublishedTip != tip) fail("the published " + short12(tip) + " was not checked");
        st = gPublishedRelease;
        verdict = gPublishedVerdict;
    }
    appReleaseAdmit(tip, O.sourceRef.empty() ? followedUpstreamBranch() : O.sourceRef, verdict, st, true, SAR_SOURCE_KIND);
}
static bool pullForwardAfterFailure() {
    if (!gGit || !exists(P.app() + L"\\.git")) return false;
    SharedHost host;
    return sk_pull_forward_after_failure(&host.h) == 1;
}

static void healReturnedVersion() {
    string currentHead = readGitHead(P.app());
    {
        std::lock_guard<std::recursive_mutex> lock(gStateLock);
        if (!currentHead.empty() && S.healedCheckedHead == currentHead) return;
    }
    SharedHost host;
    int rc = sk_heal_returned_version(&host.h);
    if (rc < 0) failShared(host);
    if (rc == 1 && !currentHead.empty()) {
        std::lock_guard<std::recursive_mutex> lock(gStateLock);
        S.healedCheckedHead = currentHead;
        S.save();
    }
}

static bool knownGoodStartsOffline() {
    if (!gGit || !hasKnownGood()) return false;
    try {
        if (gGit->run({"rev-parse", string(kKnownGoodRef) + "^{tree}"}, P.app()) == gGit->run({"rev-parse", "HEAD^{tree}"}, P.app()))
            return false;
    } catch (const LauncherError &) {
        return false;
    }
    SharedHost host;
    char *pinned = sk_pinned_engine(&host.h, kKnownGoodRef);
    const string version = pinned ? pinned : "";
    free(pinned);
    if (version.empty() || !exists(P.runtimes() + L"\\stella-engine-" + wide(version) + L"\\stella-engine.exe")) return false;
    LOG("recovery: the last working version is all here; offering Undo beside Try again");
    return true;
}

static void takePublishedEngineVersion() {
    if (!gGit || !O.engine.empty() || !O.engineBin.empty() || !exists(P.app() + L"\\.git")) return;
    SharedHost host;
    sk_take_published_engine_version(&host.h);
}

static bool recoverStartFailure(const string &ran) {
    if (!gGit || !exists(P.app() + L"\\.git")) return false;
    SharedHost host;
    return sk_recover_start_failure(&host.h, ran.empty() ? nullptr : ran.c_str()) == 1;
}

static const char *kBrokenUpdateCheck = "packages/desktop/electron/services/app-source/update-gate.ts";
static const char *kFixedUpdateCheck = "packages/desktop/electron/services/app-source/dir-links.ts";

static bool hasPath(const string &commit, const char *path) {
    return gGit->raw({"cat-file", "-e", commit + ":" + path}, P.app()).code == 0;
}

static void catchUpStuckUpdate() {
    if (O.selfTest && trim(utf8(envVar(L"STELLA_LAUNCHER_TEST_CATCH_UP"))) != "1") return;
    wstring app = P.app();
    auto relWin = [](const char *p) {
        string s(p);
        for (char &c : s) if (c == '/') c = '\\';
        return wide(s);
    };
    if (!exists(app + L"\\" + relWin(kBrokenUpdateCheck)) || exists(app + L"\\" + relWin(kFixedUpdateCheck))) return;
    string head = gGit->run({"rev-parse", "HEAD"}, app);
    string upstream = string("refs/remotes/") + kUpstreamRemoteName + "/" + kUpstreamBranch;
    string testRef = trim(utf8(envVar(L"STELLA_LAUNCHER_CATCH_UP_REF")));
    if (!testRef.empty()) {
        upstream = testRef;
    } else if (!O.source.empty()) {
        gGit->run({"fetch", "--quiet", "--no-tags", O.source,
                   "+" + (O.sourceRef.empty() ? string("HEAD") : O.sourceRef) + ":" + upstream},
                  app);
    } else {
        string remote, token;
        bootstrapAccess(remote, token);
        vector<std::pair<wstring, wstring>> env = {{L"GIT_CONFIG_COUNT", L"2"},
                                                  {L"GIT_CONFIG_KEY_0", L"http.extraHeader"},
                                                  {L"GIT_CONFIG_VALUE_0", wide("Authorization: Bearer " + token)},
                                                  {L"GIT_CONFIG_KEY_1", L"protocol.version"},
                                                  {L"GIT_CONFIG_VALUE_1", L"1"}};
        withUpstreamBranch([&](const string &branch) {
            gGit->run({"fetch", "--quiet", "--no-tags", remote, "+refs/heads/" + branch + ":" + upstream}, app, env);
        });
    }
    string tip = gGit->run({"rev-parse", "--verify", upstream + "^{commit}"}, app);
    if (!hasPath(tip, kFixedUpdateCheck)) {
        LOG("catch-up: %s can't update itself on Windows; the published %s has no fix yet", short12(head).c_str(),
            short12(tip).c_str());
        return;
    }
    if (S.caughtUpTo == tip) {
        LOG("catch-up: already tried %s; staying on %s", short12(tip).c_str(), short12(head).c_str());
        return;
    }
    if (gGit->raw({"merge-base", "--is-ancestor", tip, head}, app).code == 0) return;
    string to;
    if (gGit->raw({"merge-base", "--is-ancestor", head, tip}, app).code == 0) {
        to = tip;
    } else {
        CmdResult merged = gGit->raw(
            {"-c", "core.attributesFile=/dev/null", "-c", "merge.default=text", "merge-tree", "--write-tree", head, tip},
            app);
        if (merged.code != 0) {
            LOG("catch-up: %s and the published %s don't merge cleanly; leaving it to Stella", short12(head).c_str(),
                short12(tip).c_str());
            S.caughtUpTo = tip;
            S.save();
            return;
        }
        string tree = trim(splitLines(merged.out).empty() ? string() : splitLines(merged.out)[0]);
        to = gGit->run({"commit-tree", tree, "-p", head, "-p", tip, "-m",
                        "Merge the published Stella update " + short12(tip)},
                       app, kIdentityEnv);
    }
    S.caughtUpTo = tip;
    S.save();
    progress("Updating Stella…", 0.30, 0.40);
    advanceHead(to);
    LOG("catch-up: moved %s to %s (published %s), which can update itself on Windows", short12(head).c_str(),
        short12(to).c_str(), short12(tip).c_str());
}

static int gRecoveryCount = 0;

static void refreshInstallInfo() {
    string version;
    if (exists(P.app() + L"\\.git")) {
        string fast = readGitHeadFast(P.app());
        if (fast.size() >= 7) {
            version = fast.substr(0, 7);
        } else if (gGit) {
            try {
                CmdResult r = gGit->raw({"rev-parse", "--short=7", "HEAD"}, P.app());
                if (r.code == 0) version = trim(r.out);
            } catch (const LauncherError &) {
            }
        }
    }
    gUi->installInfo(version, hasKnownGood());
}

static bool gRepairUsed = false, gRepaired = false;

static Choice recover(const string &reason, const vector<string> &output, const string &title = string(),
                      bool offerRecovery = true, bool undoBesideRetry = false) {
    gRecoveryCount++;
    Recovery recovery;
    recovery.reason = reason;
    recovery.output = output;
    recovery.title = title;
    recovery.offerRecovery = offerRecovery;
    recovery.undoBesideRetry = undoBesideRetry;
    if (offerRecovery && !gRepairUsed && gGit && exists(P.app() + L"\\.git")) {
        CmdResult head = gGit->raw({"rev-parse", "--verify", "--quiet", "HEAD"}, P.app());
        recovery.canRepair = head.code == 0;
    }
    bool forcedExit = false;
    if (O.selfTest) {
        if (O.recoveryChoice != Choice::None && gRecoveryCount == 1 && (O.recoveryChoice != Choice::Repair || recovery.canRepair)) {
            recovery.automation = O.recoveryChoice;
            recovery.automationDelay = 2;
        } else {
            recovery.automation = Choice::Quit;
            recovery.automationDelay = 1.5;
            forcedExit = true;
        }
    }
    if (!O.captureDir.empty()) recovery.capturePath = O.captureDir + L"\\recovery-" + std::to_wstring(gRecoveryCount) + L".png";
    refreshInstallInfo();
    recovery.hasKnownGood = (offerRecovery || undoBesideRetry) && hasKnownGood();
    Choice choice = gUi->failed(recovery);
    quietEnd("a choice in the window");
    if (forcedExit) LOG("launcher: self-test failed: %s", reason.c_str());
    if (!offerRecovery && choice != Choice::Quit && choice != Choice::None &&
        !(undoBesideRetry && recovery.hasKnownGood && choice == Choice::Return))
        choice = Choice::Retry;
    return choice;
}

static void ensureTools() {
    for (auto &dir : {P.root, P.logs(), P.runtimes()}) mkdirs(dir);
    ensureGit();
    if (!gSigner) gSigner.reset(new TreeSigner());
}

struct OutsideChangesFound {};
static OutsideChanges gOutside;

static const char *const kSetupStageNames[SetupStages] = {"install", "hydrate", "start"};
static std::mutex gSetupLock, gSetupSendLock, gSetupQueueMutex;
struct SetupRun {
    bool active = false;
    string step;
    long long startedMs = 0;
    string eventId;
    string gen;
};
static SetupRun gSetup[SetupStages];
static std::atomic<bool> gInstallFailed{false};

static long long wallMs() {
    FILETIME ft;
    GetSystemTimeAsFileTime(&ft);
    ULARGE_INTEGER t;
    t.LowPart = ft.dwLowDateTime;
    t.HighPart = ft.dwHighDateTime;
    return (long long)(t.QuadPart / 10000ULL) - 11644473600000LL;
}

static string uuidV4() {
    unsigned char b[16];
    if (BCryptGenRandom(nullptr, b, sizeof b, BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) return string();
    b[6] = (unsigned char)((b[6] & 0x0f) | 0x40);
    b[8] = (unsigned char)((b[8] & 0x3f) | 0x80);
    return format("%02x%02x%02x%02x-%02x%02x-%02x%02x-%02x%02x-%02x%02x%02x%02x%02x%02x", b[0], b[1], b[2], b[3], b[4],
                  b[5], b[6], b[7], b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]);
}

static wstring setupStageFile(int stage) { return P.root + L"\\setup-" + wide(kSetupStageNames[stage]) + L".json"; }
static wstring setupQueueFile() { return P.root + L"\\setup-counts.jsonl"; }

static wstring setupDataDir() {
    if (P.isolated) return P.isolatedHome();
    wstring dir = envVar(L"STELLA_DATA_DIR");
    return dir.empty() ? envVar(L"USERPROFILE") + L"\\.stella" : dir;
}

enum SetupIdRead { SetupIdFound = 1, SetupIdMissing = 0, SetupIdUnknown = -1, SetupIdDamaged = -2 };

static int setupReadText(const wstring &path, string &out) {
    HANDLE h = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
                           OPEN_EXISTING, 0, nullptr);
    if (h == INVALID_HANDLE_VALUE) {
        DWORD error = GetLastError();
        return error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND ? SetupIdMissing : SetupIdUnknown;
    }
    out.clear();
    char buf[65536];
    DWORD n = 0;
    BOOL ok;
    while ((ok = ReadFile(h, buf, sizeof(buf), &n, nullptr)) && n > 0) out.append(buf, n);
    CloseHandle(h);
    return ok ? SetupIdFound : SetupIdUnknown;
}

enum { SetupCountsOff = 0, SetupCountsOn = 1, SetupCountsUnsure = -1, SetupCountsHold = 2 };

static bool setupCountsNoted(int state) { return state == SetupCountsOn || state == SetupCountsHold; }

static bool setupOptInRegion() {
    static const wchar_t *const countries[] = {
        L"AT", L"BE", L"BG", L"HR", L"CY", L"CZ", L"DK", L"EE", L"FI", L"FR", L"DE", L"GR", L"HU", L"IE", L"IT",
        L"LV", L"LT", L"LU", L"MT", L"NL", L"PL", L"PT", L"RO", L"SK", L"SI", L"ES", L"SE", L"IS", L"LI", L"NO",
        L"GB", L"GG", L"JE", L"IM", L"GI", L"KR", L"CN", nullptr};
    static const wchar_t *const zones[] = {
        L"W. Europe Standard Time", L"Central Europe Standard Time", L"Central European Standard Time",
        L"Romance Standard Time", L"GMT Standard Time", L"GTB Standard Time", L"FLE Standard Time",
        L"Korea Standard Time", L"China Standard Time", nullptr};
    auto in = [](const wchar_t *const *list, const wchar_t *value) {
        for (; *list; list++) if (!_wcsicmp(*list, value)) return true;
        return false;
    };
    wchar_t geo[16] = L"", locale[LOCALE_NAME_MAX_LENGTH] = L"";
    // GetGeoInfoW, not GetUserDefaultGeoName: that needs Windows 10 1709, and the launcher starts on older ones.
    GEOID nation = GetUserGeoID(GEOCLASS_NATION);
    if (nation != GEOID_NOT_AVAILABLE && GetGeoInfoW(nation, GEO_ISO2, geo, 16, 0) > 0 && in(countries, geo)) return true;
    DYNAMIC_TIME_ZONE_INFORMATION tz{};
    if (GetDynamicTimeZoneInformation(&tz) != TIME_ZONE_ID_INVALID && in(zones, tz.TimeZoneKeyName)) return true;
    if (GetUserDefaultLocaleName(locale, LOCALE_NAME_MAX_LENGTH) > 0) {
        const wchar_t *dash = wcschr(locale, L'-');
        if (dash && wcslen(dash + 1) >= 2) {
            wchar_t region[3] = {(wchar_t)towupper(dash[1]), (wchar_t)towupper(dash[2]), 0};
            if (in(countries, region)) return true;
            if (!_wcsnicmp(locale, L"fr-", 3) && !wcscmp(region, L"CA")) return true;
        }
    }
    return !_wcsicmp(geo, L"CA") && (!_wcsicmp(tz.TimeZoneKeyName, L"Eastern Standard Time") ||
                                     !_wcsicmp(tz.TimeZoneKeyName, L"SA Western Standard Time"));
}

static int setupCountsPrefsState();
static int setupCountsState() {
    int state = setupCountsPrefsState();
    return state == SetupCountsHold ? (setupOptInRegion() ? SetupCountsHold : SetupCountsOn) : state;
}

static int setupCountsPrefsState() {
    if (gHasServer && !O.backendOverride) return SetupCountsOff;
    string text;
    int off = setupReadText(setupDataDir() + L"\\telemetry\\counts-off", text);
    if (off == SetupIdFound) return SetupCountsOff;
    if (off != SetupIdMissing) return SetupCountsUnsure;
    int allowed = setupReadText(setupDataDir() + L"\\telemetry\\counts-allowed", text);
    if (allowed != SetupIdFound && allowed != SetupIdMissing) return SetupCountsUnsure;
    bool granted = false;
    int read = setupReadText(setupDataDir() + L"\\preferences.json", text);
    if (read == SetupIdMissing) return SetupCountsHold;
    if (read != SetupIdFound) return SetupCountsUnsure;
    mj_value *prefs = mj_parse(text.data(), text.size());
    int state = SetupCountsOn;
    if (!prefs || prefs->type != MJ_OBJECT) {
        state = SetupCountsUnsure;
    } else {
        const mj_value *v = mj_get(prefs, "anonymousCountsEnabled");
        if (!v || v->type != MJ_BOOL) v = mj_get(prefs, "telemetryEnabled");
        if (v && v->type == MJ_BOOL && !v->boolean) state = SetupCountsOff;
        v = mj_get(prefs, "telemetryOptIn");
        if (v && v->type == MJ_STRING && strcmp(v->string, "granted")) state = SetupCountsOff;
        granted = v && v->type == MJ_STRING && !strcmp(v->string, "granted");
    }
    mj_free(prefs);
    return state == SetupCountsOn && !granted ? SetupCountsHold : state;
}

// The counts generation now (setup_queue.h): true with gen set, or false while it can't be
// read. Only read, and with every share flag, so Stella's rename over it never fails on us.
static bool setupCountsGen(string &gen) {
    string text;
    int read = setupReadText(setupDataDir() + L"\\telemetry\\anonymous-counts-consent", text);
    gen.clear();
    if (read == SetupIdMissing) return true;
    if (read != SetupIdFound) return false;
    char out[SETUP_GEN_MAX + 1];
    if (!setup_gen_parse(text.data(), text.size(), out)) return false;
    gen = out;
    return true;
}

static string setupStageGen() {
    if (!setupCountsNoted(setupCountsState())) return SETUP_GEN_UNKNOWN;
    string gen;
    for (int tries = 0; tries < 4; tries++) {
        if (setupCountsGen(gen)) return gen;
        Sleep(50);
    }
    return SETUP_GEN_UNKNOWN;
}

static int setupIdSettled(const wstring &path) {
    WIN32_FILE_ATTRIBUTE_DATA data;
    if (!GetFileAttributesExW(path.c_str(), GetFileExInfoStandard, &data)) return SetupIdUnknown;
    ULARGE_INTEGER t;
    t.LowPart = data.ftLastWriteTime.dwLowDateTime;
    t.HighPart = data.ftLastWriteTime.dwHighDateTime;
    long long writtenMs = (long long)(t.QuadPart / 10000ULL) - 11644473600000LL;
    return wallMs() - writtenMs >= SETUP_ID_SETTLE_MS ? SetupIdDamaged : SetupIdUnknown;
}

static int setupReadInstallId(const wstring &path, string &id) {
    string text;
    int read = setupReadText(path, text);
    if (read != SetupIdFound) return read;
    char out[37];
    if (!setup_install_id_text(text.data(), text.size(), out)) return setupIdSettled(path);
    id = out;
    return SetupIdFound;
}

static int setupReadLegacyId(const wstring &path, string &id) {
    string text;
    int read = setupReadText(path, text);
    if (read != SetupIdFound) return read;
    mj_value *json = mj_parse(text.data(), text.size());
    if (!json) return setupIdSettled(path);
    const char *found = mj_get_string(json, "installId");
    int result = found && setup_is_install_id(found) ? SetupIdFound : SetupIdMissing;
    if (result == SetupIdFound) id = found;
    mj_free(json);
    return result;
}

static int setupPublish(const wstring &path, const string &body) {
    wstring tmp = path + L"." + std::to_wstring(GetCurrentProcessId()) + L"." + wide(uuidV4()) + L".tmp";
    HANDLE h = CreateFileW(tmp.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return -1;
    DWORD written = 0;
    bool ok = WriteFile(h, body.data(), (DWORD)body.size(), &written, nullptr) && written == body.size() &&
              FlushFileBuffers(h);
    CloseHandle(h);
    int result = -1;
    // Without MOVEFILE_REPLACE_EXISTING the move never replaces what is there.
    if (ok && MoveFileExW(tmp.c_str(), path.c_str(), MOVEFILE_WRITE_THROUGH)) return 1;
    if (ok) {
        DWORD error = GetLastError();
        result = error == ERROR_ALREADY_EXISTS || error == ERROR_FILE_EXISTS ? 0 : -1;
    }
    DeleteFileW(tmp.c_str());
    return result;
}

static string setupInstallId() {
    wstring folder = setupDataDir() + L"\\telemetry", path = folder + L"\\install-id",
            legacyPath = folder + L"\\anonymous-counts.json";
    string id, legacy, out;
    int found = setupReadInstallId(path, id), fromLegacy = SetupIdMissing;
    if (found == SetupIdFound) out = id;
    else if (found != SetupIdUnknown) fromLegacy = setupReadLegacyId(legacyPath, legacy);
    if (out.empty() && found != SetupIdUnknown && fromLegacy != SetupIdUnknown) {
        bool clear = found == SetupIdMissing;
        if (found == SetupIdDamaged) {
            int again = setupReadInstallId(path, id);
            if (again == SetupIdFound) out = id;
            clear = again == SetupIdDamaged &&
                    MoveFileExW(path.c_str(), (path + L".damaged-" + std::to_wstring(wallMs())).c_str(), 0);
            if (clear) LOG("counts: install id file held no id; moved aside");
        }
        if (clear) {
            mkdirs(folder);
            id = fromLegacy == SetupIdFound ? legacy : uuidV4();
            int made = id.empty() ? -1 : setupPublish(path, id + "\n");
            if (made == 1) {
                out = id;
                LOG("counts: install id %s",
                    fromLegacy == SetupIdFound ? "carried over" : found == SetupIdDamaged ? "replaced" : "made");
            } else if (made == 0 && setupReadInstallId(path, id) == SetupIdFound) {
                out = id;
            }
        }
    }
    string text;
    if (!out.empty() && setupReadText(legacyPath, text) == SetupIdMissing)
        setupPublish(legacyPath, "{\"installId\":\"" + out + "\",\"recorded\":{},\"lastActiveDay\":null,\"queue\":[]}");
    return out;
}

static int setupClaimAttempt(const string &id) {
    if (!setup_is_install_id(id.c_str())) return 0;
    wstring folder = setupDataDir() + L"\\telemetry\\setup-attempts\\" + wide(id);
    mkdirs(folder);
    if (!isDir(folder)) return 0;
    for (int n = 1; n <= SETUP_ATTEMPTS_MAX; n++) {
        HANDLE h = CreateFileW((folder + L"\\" + std::to_wstring(n)).c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW,
                               FILE_ATTRIBUTE_NORMAL, nullptr);
        if (h != INVALID_HANDLE_VALUE) {
            CloseHandle(h);
            return n;
        }
        DWORD error = GetLastError();
        if (error != ERROR_FILE_EXISTS && error != ERROR_ALREADY_EXISTS) return 0;
    }
    return SETUP_ATTEMPTS_MAX;
}

static DWORD setupPost(const wstring &url, const string &body, string *answer = nullptr, long long *retryAfterMs = nullptr) {
    if (answer) answer->clear();
    if (retryAfterMs) *retryAfterMs = 0;
    URL_COMPONENTS parts;
    ZeroMemory(&parts, sizeof(parts));
    parts.dwStructSize = sizeof(parts);
    wchar_t host[512], path[2048];
    parts.lpszHostName = host;
    parts.dwHostNameLength = 512;
    parts.lpszUrlPath = path;
    parts.dwUrlPathLength = 2048;
    if (!WinHttpCrackUrl(url.c_str(), 0, 0, &parts)) return 0;
    HINTERNET session = WinHttpOpen(L"StellaLauncher/1", WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_NO_PROXY_NAME,
                                    WINHTTP_NO_PROXY_BYPASS, 0);
    if (!session)
        session = WinHttpOpen(L"StellaLauncher/1", WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, WINHTTP_NO_PROXY_NAME,
                              WINHTTP_NO_PROXY_BYPASS, 0);
    if (!session) return 0;
    WinHttpSetTimeouts(session, 5000, 5000, 10000, 10000);
    HINTERNET connect = WinHttpConnect(session, wstring(host, parts.dwHostNameLength).c_str(), parts.nPort, 0);
    HINTERNET request =
        connect ? WinHttpOpenRequest(connect, L"POST", wstring(path, parts.dwUrlPathLength).c_str(), nullptr,
                                     WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES,
                                     parts.nScheme == INTERNET_SCHEME_HTTPS ? WINHTTP_FLAG_SECURE : 0)
                : nullptr;
    DWORD status = 0, size = sizeof(status);
    if (request &&
        WinHttpSendRequest(request, L"Content-Type: application/json\r\n", (DWORD)-1L, (LPVOID)body.data(),
                           (DWORD)body.size(), (DWORD)body.size(), 0) &&
        WinHttpReceiveResponse(request, nullptr))
        WinHttpQueryHeaders(request, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX,
                            &status, &size, WINHTTP_NO_HEADER_INDEX);
    if (status && retryAfterMs) {
        DWORD seconds = 0, length = sizeof(seconds);
        if (WinHttpQueryHeaders(request, WINHTTP_QUERY_RETRY_AFTER | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX,
                                &seconds, &length, WINHTTP_NO_HEADER_INDEX))
            *retryAfterMs = (long long)seconds * 1000;
    }
    if (status && answer) {
        DWORD available = 0;
        while (answer->size() < 65536 && WinHttpQueryDataAvailable(request, &available) && available > 0) {
            char buf[4096];
            DWORD got = 0;
            if (!WinHttpReadData(request, buf, std::min<DWORD>(available, sizeof(buf)), &got) || got == 0) break;
            answer->append(buf, got);
        }
    }
    if (request) WinHttpCloseHandle(request);
    if (connect) WinHttpCloseHandle(connect);
    WinHttpCloseHandle(session);
    return status;
}

struct SetupQueueLock {
    HANDLE file = INVALID_HANDLE_VALUE;
    OVERLAPPED at{};
    SetupQueueLock() {
        gSetupQueueMutex.lock();
        file = CreateFileW((P.root + L"\\setup-counts.lock").c_str(), GENERIC_READ | GENERIC_WRITE,
                           FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_ALWAYS,
                           FILE_ATTRIBUTE_NORMAL, nullptr);
        if (file != INVALID_HANDLE_VALUE && !LockFileEx(file, LOCKFILE_EXCLUSIVE_LOCK, 0, 1, 0, &at)) {
            CloseHandle(file);
            file = INVALID_HANDLE_VALUE;
        }
    }
    ~SetupQueueLock() {
        if (file != INVALID_HANDLE_VALUE) {
            UnlockFileEx(file, 0, 1, 0, &at);
            CloseHandle(file);
        }
        gSetupQueueMutex.unlock();
    }
    SetupQueueLock(const SetupQueueLock &) = delete;
    SetupQueueLock &operator=(const SetupQueueLock &) = delete;
};

static bool setupWriteDurable(const wstring &path, const string &data) { return writeFileDurable(path, data); }

static void setupQueueLogDropped(int dropped, int stale) {
    if (stale) LOG("counts: left out %d setup event(s) counted before anonymous counts were last turned off", stale);
    if (dropped > stale)
        LOG("counts: left out %d queued setup event(s) the worker would not take (too old, unreadable, or past the queue's size)",
            dropped - stale);
}

static bool setupQueueAddLocked(const string &line, const string &gen) {
    string text, now;
    readFile(setupQueueFile(), text);
    bool known = setupCountsGen(now);
    int dropped = 0, stale = 0;
    char *next = setup_queue_compact(text.c_str(), line.c_str(), gen.c_str(), wallMs(), known ? now.c_str() : nullptr,
                                     &dropped, &stale);
    bool ok = true;
    if (text != next && !(ok = setupWriteDurable(setupQueueFile(), next)))
        LOG("counts: could not save a setup event (error %lu)", GetLastError());
    setupQueueLogDropped(dropped, stale);
    free(next);
    return ok;
}

static SetupQueueSender gSetupSender;
static std::mutex gSetupSenderLock;
static std::condition_variable gSetupSenderWake;
static bool gSetupSenderRunning, gSetupSenderKicked;

static long long setupCountsRound() {
    std::lock_guard<std::mutex> send(gSetupSendLock);
    SetupQueueSender *s = &gSetupSender;
    long long now = wallMs(), retryAfter = 0;
    if (!s->seed) s->seed = (unsigned)now ^ (unsigned)GetCurrentProcessId();
    int state = setupCountsState();
    string gen;
    bool known = false;
    SetupQueueBatch b;
    memset(&b, 0, sizeof b);
    struct BatchFree {
        SetupQueueBatch *b;
        ~BatchFree() { setup_queue_batch_free(b); }
    } batchFree{&b};
    {
        SetupQueueLock lock;
        string text;
        bool had = readFile(setupQueueFile(), text);
        if (state == SetupCountsOff) {
            if (had) {
                setupWriteDurable(setupQueueFile(), string());
                LOG("counts: anonymous counts are off; removed the waiting setup events");
            }
            return -1;
        }
        known = setupCountsGen(gen);
        int dropped = 0, stale = 0;
        char *kept = setup_queue_compact(text.c_str(), nullptr, nullptr, now, known ? gen.c_str() : nullptr, &dropped, &stale);
        string queued = kept;
        free(kept);
        if (dropped) {
            setupWriteDurable(setupQueueFile(), queued);
            setupQueueLogDropped(dropped, stale);
        }
        if (queued.empty()) return -1;
        if (state != SetupCountsOn || !known) {
            LOG("counts: can't read whether anonymous counts are on%s; setup events wait", known ? "" : " (or since when)");
            return setup_queue_backoff(s, 0);
        }
        setup_queue_pick(queued.c_str(), gen.c_str(), &b);
    }
    if (!b.count) return -1;
    string id = setupInstallId(), genNow;
    if (id.empty() || setupCountsState() != SetupCountsOn || !setupCountsGen(genNow) || genNow != gen)
        return setup_queue_backoff(s, 0);
    wstring profile = envVar(L"USERPROFILE");
    bool internal = envVar(L"STELLA_COUNTS_INTERNAL") == L"1" || (!profile.empty() && exists(profile + L"\\.stella-internal"));
    bool production = STELLA_LAUNCHER_PUBLISHED_BUILD && kLauncherVersion != 0 && !P.isolated && !internal;
    string payload = format("{\"schemaVersion\":1,\"environment\":\"%s\",\"installId\":\"%s\",\"release\":\"0.0.0+l%llu\","
                            "\"platform\":\"win32\",\"events\":[%s]}",
                            production ? "production" : "development", id.c_str(), kLauncherVersion, b.events);
    wstring endpoint = wide(trim(utf8(envVar(L"STELLA_ANONYMOUS_COUNTS_ENDPOINT"))));
    if (endpoint.empty())
        endpoint = production ? L"https://stella-v2-telemetry.fromyou.workers.dev/v1/counts"
                              : L"https://stella-v2-telemetry-dev.fromyou.workers.dev/v1/counts";
    string answer;
    DWORD status = setupPost(endpoint, payload, &answer, &retryAfter);
    char removedIds[SETUP_QUEUE_MAX_EVENTS][37];
    int removed = 0, deferred = 0;
    int verdict = setup_queue_answer((int)status, answer.c_str(), &b, removedIds, &removed, &deferred);
    if (removed) {
        SetupQueueLock lock;
        string text;
        readFile(setupQueueFile(), text);
        char *kept = setup_queue_without(text.c_str(), removedIds, removed);
        setupWriteDurable(setupQueueFile(), kept);
        free(kept);
    }
    long long next = setup_queue_after(s, verdict, &b, removed, retryAfter);
    LOG("counts: %d setup event(s) to %s: HTTP %lu; %d done%s, next try %s%llds", b.count, utf8(endpoint).c_str(), status,
        removed, deferred ? ", some deferred" : "", next == 0 ? "now " : "in ", next > 0 ? (next + 500) / 1000 : 0LL);
    return next;
}

static void setupCountsFlush() {
    for (int rounds = 0; rounds < 8 && setupCountsRound() == 0; rounds++) {}
}

static void setupCountsFlushLater() {
    std::lock_guard<std::mutex> lock(gSetupSenderLock);
    gSetupSenderKicked = true;
    gSetupSenderWake.notify_one();
    if (gSetupSenderRunning) return;
    gSetupSenderRunning = true;
    std::thread([] {
        for (;;) {
            long long next = setupCountsRound();
            std::unique_lock<std::mutex> lock(gSetupSenderLock);
            if (next < 0) gSetupSenderWake.wait(lock, [] { return gSetupSenderKicked; });
            else if (next > 0)
                gSetupSenderWake.wait_for(lock, std::chrono::milliseconds(next), [] { return gSetupSenderKicked; });
            gSetupSenderKicked = false;
        }
    }).detach();
}

static string setupCountLine(const string &eventId, const char *stage, const char *outcome, const string &stepIn,
                             const char *cause, long long ms, const SetupStartup *startup = nullptr, int attempt = 0) {
    long long seconds = ms < 0 ? 0 : (ms + 500) / 1000;
    if (seconds > 7LL * 24 * 3600) seconds = 7LL * 24 * 3600;
    const string step = !strcmp(stage, kSetupStageNames[SetupStart]) && stepIn == "other" ? string() : stepIn;
    string line = format("{\"eventId\":\"%s\",\"occurredAtMs\":%lld,\"event\":{\"type\":\"setup_outcome\",\"stage\":\"%s\","
                         "\"outcome\":\"%s\"",
                         eventId.c_str(), wallMs(), stage, outcome);
    if (!step.empty()) line += ",\"step\":\"" + step + "\"";
    if (cause) line += string(",\"cause\":\"") + cause + "\"";
    line += format(",\"seconds\":%lld", seconds);
    if (attempt > 0) line += format(SETUP_ATTEMPT_MARK "%d", attempt);
    if (startup) line += format(SETUP_STARTUP_FORMAT, startup->phase ? startup->app_release : "none",
                                startup->phase ? startup->engine_version : "none",
                                startup->phase ? startup->termination : "none",
                                startup->phase ? startup->phase : "not-started");
    line += "}}";
    LOG("counts: setup %s %s%s%s%s%s after %llds%s", stage, outcome, step.empty() ? "" : " at ", step.c_str(),
        cause ? " " : "", cause ? cause : "", seconds, attempt > 0 ? format(" (attempt %d)", attempt).c_str() : "");
    return line;
}

static void setupStageSave(int stage, const string &pending = string()) {
    string extra;
    if (!pending.empty()) {
        char *quoted = setup_queue_json_string(pending.c_str());
        extra = string(",\"pending\":") + quoted;
        free(quoted);
    }
    setupWriteDurable(setupStageFile(stage),
                      format("{\"step\":\"%s\",\"startedAtMs\":%lld,\"atMs\":%lld,\"pid\":%lu,\"eventId\":\"%s\",\"gen\":\"%s\"%s}\n",
                             gSetup[stage].step.c_str(), gSetup[stage].startedMs, wallMs(), GetCurrentProcessId(),
                             gSetup[stage].eventId.c_str(), gSetup[stage].gen.c_str(), extra.c_str()));
}

static void setupBegin(int stage, const char *step) {
    {
        std::lock_guard<std::mutex> lock(gSetupLock);
        if (gSetup[stage].active) return;
        gSetup[stage].active = true;
        gSetup[stage].startedMs = wallMs();
        gSetup[stage].step = setup_step_name(step);
        gSetup[stage].eventId = uuidV4();
        gSetup[stage].gen = setupStageGen();
        if (stage != SetupInstall) {
            setupStageSave(stage);
        } else {
            int state = setupCountsState(), attempt = 0;
            if (setupCountsNoted(state)) attempt = setupClaimAttempt(setupInstallId());
            string line;
            if (setupCountsNoted(state))
                line = setupCountLine(uuidV4(), kSetupStageNames[SetupInstall], "started", string(), nullptr, 0, nullptr, attempt);
            SetupQueueLock queue;
            if (!line.empty()) {
                setupStageSave(stage, line);
                setupQueueAddLocked(line, gSetup[stage].gen);
            }
            setupStageSave(stage);
        }
    }
    setupCountsFlushLater();
}

static void setupStep(const char *step) {
    std::lock_guard<std::mutex> lock(gSetupLock);
    int stage = gSetup[SetupHydrate].active ? SetupHydrate : gSetup[SetupInstall].active ? SetupInstall : -1;
    if (stage < 0 || gSetup[stage].step == setup_step_name(step)) return;
    gSetup[stage].step = setup_step_name(step);
    setupStageSave(stage);
}

static bool setupActive(int stage) {
    std::lock_guard<std::mutex> lock(gSetupLock);
    return gSetup[stage].active;
}

static void setupStageTouch(int stage) {
    std::lock_guard<std::mutex> lock(gSetupLock);
    if (gSetup[stage].active) setupStageSave(stage);
}

static void setupEnd(int stage, const char *outcome, const string &failure = string()) {
    {
        std::lock_guard<std::mutex> lock(gSetupLock);
        if (!gSetup[stage].active) return;
        gSetup[stage].active = false;
        bool failed = outcome && !strcmp(outcome, "failed");
        if (stage == SetupInstall && failed) gInstallFailed = true;
        string line;
        if (outcome && setupCountsNoted(setupCountsState()))
            line = setupCountLine(gSetup[stage].eventId, kSetupStageNames[stage], outcome,
                                  strcmp(outcome, "done") || stage == SetupStart ? gSetup[stage].step : string(),
                                  failed ? setup_failure_cause(failure.c_str()) : nullptr, wallMs() - gSetup[stage].startedMs,
                                  (stage == SetupInstall && failed) || (stage == SetupStart && strcmp(outcome, "done"))
                                      ? &gSetupStartup : nullptr);
        SetupQueueLock queue;
        if (!line.empty()) setupQueueAddLocked(line, gSetup[stage].gen);
        setupWriteDurable(setupStageFile(stage), string());
    }
    setupCountsFlushLater();
}

static wstring setupStartReadyFile() { return P.installRoot() + L"\\" + wide(SETUP_START_READY_FILE); }

static const char *setupStartKind(const string &version, string &ready) {
    if (!readFile(setupStartReadyFile(), ready)) return nullptr;
    return setup_start_kind(ready.c_str(), version.c_str());
}

static void setupStartBegin(const string &version) {
    if (!setupCountsNoted(setupCountsState())) return;
    string ready;
    setupBegin(SetupStart, setupStartKind(version, ready));
}

static void setupStartReady(const string &version) {
    bool afterUpdate;
    {
        std::lock_guard<std::mutex> lock(gSetupLock);
        afterUpdate = gSetup[SetupStart].active && gSetup[SetupStart].step == "after_update";
    }
    string ready;
    const char *kind = setupStartKind(version, ready);
    if ((!kind || strcmp(kind, "ordinary")) && !writeFileAtomic(setupStartReadyFile(), version + "\n"))
        LOG("counts: could not save which version reached ready");
    setupEnd(SetupStart, afterUpdate ? "done" : nullptr, string());
}

static void setupNoteAbandoned() {
    int state = setupCountsState();
    {
        SetupQueueLock queue;
        for (int stage = 0; stage < SetupStages; stage++) {
            string text;
            if (!readFile(setupStageFile(stage), text)) continue;
            mj_value *json = mj_parse(text.data(), text.size());
            if (json && setupCountsNoted(state)) {
                const char *pending = mj_get_string(json, "pending"), *ended = mj_get_string(json, "eventId");
                const mj_value *named = mj_get(json, "gen");
                double started = 0, at = 0;
                mj_get_number(json, "startedAtMs", &started);
                mj_get_number(json, "atMs", &at);
                string gen, now;
                if (named && (named->type != MJ_STRING || strlen(named->string) > SETUP_GEN_MAX ||
                              strpbrk(named->string, "\t\r\n")))
                    gen = SETUP_GEN_UNKNOWN;
                else if (named)
                    gen = named->string;
                if (setupCountsGen(now) && now != gen) {
                    LOG("counts: setup %s started before anonymous counts were last turned off; not counted",
                        kSetupStageNames[stage]);
                } else {
                    if (pending) setupQueueAddLocked(pending, gen);
                    string queued, eventId = ended && setup_is_install_id(ended) ? string(ended) : uuidV4();
                    readFile(setupQueueFile(), queued);
                    if (setup_queue_has(queued.c_str(), eventId.c_str()))
                        LOG("counts: setup %s had ended before the launcher stopped; its count waits", kSetupStageNames[stage]);
                    else
                        setupQueueAddLocked(setupCountLine(eventId, kSetupStageNames[stage], "abandoned",
                                                           setup_step_name(mj_get_string(json, "step")), nullptr,
                                                           (long long)(at - started)),
                                            gen);
                }
            }
            mj_free(json);
            setupWriteDurable(setupStageFile(stage), string());
        }
    }
    setupCountsFlushLater();
}

static bool quitDuringSetupTest() {
    return O.selfTest && trim(utf8(envVar(L"STELLA_LAUNCHER_TEST_QUIT_DURING_SETUP"))) == "1";
}

static bool finishSetupBeforeExit() {
    if (!hydrationRunning()) return false;
    LOG("launcher: Stella quit during its first-install setup; finishing that before exiting");
    gReopened = false;
    gFinishingSetup = true;
    while (hydrationRunning() && !gHydrationConnectionWaiting && !gReopened) Sleep(200);
    gFinishingSetup = false;
    bool reopened = gReopened.exchange(false);
    LOG(reopened ? "launcher: Stella was opened again while setup finished; starting it"
                 : gHydrationConnectionWaiting ? "launcher: setup is waiting for connection; it will continue next time"
                                               : "launcher: first-install setup finished; exiting");
    return reopened;
}

static bool isURL(const string &s) { return s.rfind("https://", 0) == 0 || s.rfind("http://", 0) == 0; }

static string bundleResolve(const string &manifest, const string &ref) {
    if (isURL(ref) || ref[0] == '/' || ref[0] == '\\' || (ref.size() > 1 && ref[1] == ':')) return ref;
    size_t slash = manifest.find_last_of(isURL(manifest) ? "/" : "/\\");
    if (slash == string::npos) return ref;
    return manifest.substr(0, slash) + (isURL(manifest) ? "/" : "\\") + ref;
}

// Defender and the indexer briefly hold files just written; a rename right
// after waits them out.
static bool moveWithRetry(const wstring &from, const wstring &to) {
    for (int attempt = 0; attempt < 40; attempt++) {
        if (MoveFileExW(from.c_str(), to.c_str(), 0)) return true;
        DWORD error = GetLastError();
        if (error != ERROR_ACCESS_DENIED && error != ERROR_SHARING_VIOLATION && error != ERROR_LOCK_VIOLATION) return false;
        if (attempt == 39) { SetLastError(error); return false; }
        Sleep(250);
    }
    return false;
}

static void startBundleEnginePrefetch(const mj_value *engine, const SarStatement *release) {
    const char *version = mj_get_string(engine, "version"), *url = mj_get_string(engine, "url");
    const char *sha = mj_get_string(engine, "sha256"), *member = mj_get_string(engine, "member");
    if (release) {
        if (!release->engine) return;
        version = release->engine_version;
        sha = release->engine_sha256;
        member = *release->engine_member ? release->engine_member : nullptr;
    } else if (appReleaseOn()) {
        return;
    }
    if (!O.engineBin.empty() || gEnginePrefetch.valid() || !version || !url || !sha) return;
    string v = version, u = url, s = sha, m = member ? member : "";
    auto done = std::make_shared<std::promise<void>>();
    gEnginePrefetch = done->get_future().share();
    std::thread([v, u, s, m, done]() {
        SetupConnectionScope connection(SetupConnection::Prefetch);
        try {
            installEngineAsset(v, u, s, m, false);
        } catch (const LauncherError &e) {
            LOG("install: early stella-engine download failed (%s); trying again", e.message.c_str());
        } catch (...) {
            LOG("install: early stella-engine download failed; trying again");
        }
        done->set_value();
    }).detach();
}

static string appBundleRecord(const string &commit, const string &history, const string &historySha, const string &tree,
                              const string &branch) {
    string out = "{";
    auto add = [&](const char *name, const string &value) {
        char *q = mj_quote(value.c_str());
        out += format("%s\"%s\":%s", out.size() > 1 ? "," : "", name, q);
        free(q);
    };
    add("commit", commit);
    if (!tree.empty()) add("tree", tree);
    if (!branch.empty()) add("branch", branch);
    if (!history.empty() && !historySha.empty()) {
        add("history", history);
        add("historySha256", historySha);
    }
    return out + "}\n";
}

static bool bundleInstall(const string &manifest, const string &expectedBranch) {
    using Json = std::unique_ptr<mj_value, decltype(&mj_free)>;
    const string key = enginePlatformKey();
    string manifestText;
    Json json = retrySetupNetwork([&]() -> Json {
        string &text = manifestText;
        text.clear();
        if (isURL(manifest)) {
            HttpResponse r = http(wide(manifest), L"GET", string(), L"");
            if (r.status != 200) {
                const string reason = format("Could not fetch the app bundle manifest %s (HTTP %lu).", manifest.c_str(), r.status);
                if (retryableHttpStatus(r.status)) downloadFailed(reason);
                if (r.status == 404 || r.status == 410) bundleDownloadFailed(reason);
                fail(reason);
            }
            text = std::move(r.body);
        } else if (!readFile(wide(manifest), text)) {
            bundleDownloadFailed("Could not read the app bundle manifest " + manifest);
        }
        Json result(mj_parse(text.data(), text.size()), mj_free);
        const mj_value *platforms = mj_get(result.get(), "platforms");
        const char *commit = mj_get_string(result.get(), "commit");
        if (!platforms || platforms->type != MJ_OBJECT || !commit || (!hexDigest(commit, 40) && !hexDigest(commit, 64)))
            bundleDownloadFailed("Invalid app bundle manifest " + manifest);
        if (const mj_value *platform = mj_get(platforms, key.c_str())) {
            const char *file = mj_get_string(platform, "url");
            if (!file || !*file) file = mj_get_string(platform, "file");
            const char *sha = mj_get_string(platform, "sha256");
            if (!file || !*file || !sha || !hexDigest(sha, 64))
                bundleDownloadFailed("Invalid " + key + " entry in the app bundle manifest " + manifest);
        }
        return result;
    });
    const mj_value *platform = mj_get(mj_get(json.get(), "platforms"), key.c_str());
    SarStatement release;
    int verdict;
    {
        char why[512] = "";
        string ns = appReleaseNamespace();
        verdict = sar_check_manifest(manifestText.data(), manifestText.size(), appReleasePins().c_str(), key.c_str(),
                                     ns.empty() ? nullptr : ns.c_str(), expectedBranch.c_str(), &release, why, sizeof why);
        if (verdict == SAR_INVALID) fail(string("the app bundle manifest's release signature is refused: ") + why);
        appReleaseAdmit(mj_get_string(json.get(), "commit"), expectedBranch, verdict, release, false, SAR_BUNDLE_KIND);
        if (verdict == SAR_VALID)
            LOG("release: the app bundle manifest for %s verifies (key %s, generation %lld)", short12(release.commit).c_str(),
                release.key_id, release.generation);
    }
    if (!platform) {
        if (verdict == SAR_VALID) {
            gCloneRequires = release.commit;
            LOG("install: the verified app bundle manifest has no %s bundle; cloning the app source, which must be signed "
                "and contain %s",
                key.c_str(), short12(release.commit).c_str());
        } else {
            LOG("install: the published manifest offers no %s bundle; using the app source", key.c_str());
        }
        return false;
    }
    const char *file = mj_get_string(platform, "url");
    if (!file || !*file) file = mj_get_string(platform, "file");
    string commit = mj_get_string(json.get(), "commit"), url = bundleResolve(manifest, file);
    string sha = mj_get_string(platform, "sha256"), historyUrl, historySha, tree, branch = expectedBranch;
    {
        const mj_value *history = mj_get(json.get(), "history");
        const char *historyFile = mj_get_string(history, "url");
        if (!historyFile) historyFile = mj_get_string(history, "file");
        const char *historyShaV = mj_get_string(history, "sha256");
        if (verdict == SAR_VALID) historyShaV = *release.history_sha256 ? release.history_sha256 : nullptr;
        if (historyFile && historyShaV) {
            historyUrl = bundleResolve(manifest, historyFile);
            historySha = historyShaV;
        }
    }
    if (verdict == SAR_VALID) {
        commit = release.commit;
        sha = release.archive_sha256;
        tree = release.tree;
        branch = release.branch;
    }
    startBundleEnginePrefetch(mj_get(platform, "engine"), verdict == SAR_VALID ? &release : nullptr);

    ULONGLONG started = GetTickCount64();
    progress("Downloading Stella…", 0.05, 0.60);
    LOG("install: app bundle %s from %s", short12(commit).c_str(), url.c_str());
    wstring archive = P.runtimes() + L"\\app-bundle.tar.gz";
    wstring staging = P.appStaging();
    try {
        if (isURL(url)) {
            download(url, archive, sha, true);
        } else {
            retrySetupNetwork([&] {
                if (!CopyFileW(wide(url).c_str(), archive.c_str(), FALSE)) {
                    const DWORD error = GetLastError();
                    if (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND)
                        bundleDownloadFailed("The app bundle is not available at " + url);
                    fail(format("Could not copy the app bundle %s (error %lu).", url.c_str(), error));
                }
                if (_stricmp(sha256File(archive).c_str(), sha.c_str()) != 0) {
                    DeleteFileW(archive.c_str());
                    bundleDownloadFailed("Checksum mismatch for " + url + ".");
                }
            });
        }
        ULONGLONG unpacking = GetTickCount64();
        removeTree(staging);
        mkdirs(P.installRoot());
        extractArchive(archive, staging);
        LOG("install: unpacked the app bundle in %.1fs", (GetTickCount64() - unpacking) / 1000.0);
        appReleaseAdmit(commit, branch, verdict, release, true, SAR_BUNDLE_KIND);
        if (!writeFileDurable(P.appBundleJournal(), appBundleRecord(commit, historyUrl, historySha, tree, branch), 10))
            fail(format("could not record the app bundle before moving it into place (error %lu)", GetLastError()));
        if (!moveWithRetry(staging, P.app())) {
            const DWORD error = GetLastError();
            writeFileDurable(P.appBundleJournal(), string());
            fail(format("could not move the app into place (error %lu)", error));
        }
    } catch (...) {
        removeTree(staging);
        throw;
    }
    DeleteFileW(archive.c_str());
    {
        std::lock_guard<std::recursive_mutex> lock(gStateLock);
        S = State();
        S.installedAt = isoNow();
        S.bundleCommit = commit;
        S.bundleHistory = historyUrl;
        S.bundleHistorySha256 = historySha;
        S.bundleTree = tree;
        S.bundleBranch = branch;
        if (S.save()) writeFileDurable(P.appBundleJournal(), string());
        else LOG("install: the state didn't save; %s still names the app bundle", utf8(P.appBundleJournal()).c_str());
    }
    LOG("install: app bundle in place in %.1fs", (GetTickCount64() - started) / 1000.0);
    return true;
}

static void settleOrphanedApp() {
    const wstring app = P.app(), journal = P.appBundleJournal();
    string text, commit, history, historySha, tree, branch;
    if (readFile(journal, text)) {
        mj_value *json = mj_parse(text.data(), text.size());
        if (const char *v = mj_get_string(json, "commit")) commit = v;
        if (const char *v = mj_get_string(json, "tree")) tree = v;
        if (const char *v = mj_get_string(json, "branch")) branch = v;
        if (const char *v = mj_get_string(json, "history")) history = v;
        if (const char *v = mj_get_string(json, "historySha256")) historySha = v;
        mj_free(json);
        if (!hexDigest(commit, 40) && !hexDigest(commit, 64)) commit.clear();
    }
    const bool hasApp = exists(app), hasGit = exists(app + L"\\.git");
    bool recorded;
    {
        std::lock_guard<std::recursive_mutex> lock(gStateLock);
        const State disk = State::load();
        if (!hasGit && S.bundleCommit.empty() && !disk.bundleCommit.empty()) S = disk;
        if (hasApp && !hasGit && !commit.empty()) {
            if (disk.bundleCommit != commit) {
                S = State();
                S.installedAt = isoNow();
                S.bundleCommit = commit;
                S.bundleHistory = history;
                S.bundleHistorySha256 = historySha;
                S.bundleTree = tree;
                S.bundleBranch = branch;
                LOG("install: the app bundle %s was moved into place but never recorded; taking it up again",
                    short12(commit).c_str());
                if (!S.save()) return;
            }
            writeFileDurable(journal, string());
        }
        recorded = !S.bundleCommit.empty();
    }
    if (exists(journal) && (commit.empty() || !hasApp || hasGit)) writeFileDurable(journal, string());
    if (!hasApp || hasGit || recorded) return;
    const bool bundle = exists(app + L"\\packages\\desktop-rune\\.cache\\hydrate-git-index");
    const wstring aside = P.installRoot() + (bundle ? L"\\app.orphaned-" : L"\\app.unrecognized-") +
                          std::to_wstring((long long)time(nullptr));
    if (!moveWithRetry(app, aside))
        fail(format("could not move aside the unfinished app folder %s (error %lu)", utf8(app).c_str(), GetLastError()));
    LOG("install: %s was %s; kept it as %s and installing again", utf8(app).c_str(),
        bundle ? "an app bundle an earlier launcher left unrecorded" : "neither a checkout nor an app bundle",
        utf8(aside).c_str());
}

static void settleHydratedCheckout() {
    const wstring app = P.app(), git = app + L"\\.git";
    string commit;
    {
        std::lock_guard<std::recursive_mutex> lock(gStateLock);
        commit = S.bundleCommit;
    }
    if (commit.empty() || !exists(git)) return;
    if (!adoptGit()) ensureGit(false);
    if (!gSigner) gSigner.reset(new TreeSigner());
    CmdResult head = gGit->raw({"rev-parse", "--verify", "--quiet", "HEAD^{commit}"}, app);
    CmdResult tree = gGit->raw({"rev-parse", "--verify", "--quiet", "HEAD^{tree}"}, app);
    const string h = trim(head.out), t = trim(tree.out);
    if (head.code != 0 || tree.code != 0 || h.empty() || t.empty()) {
        const wstring aside = P.installRoot() + L"\\app-git.unreadable-" + std::to_wstring((long long)time(nullptr));
        if (!moveWithRetry(git, aside))
            fail(format("could not move aside the unfinished checkout's .git (error %lu)", GetLastError()));
        LOG("hydrate: an earlier hydration left a .git git can't read; kept it as %s and hydrating again", utf8(aside).c_str());
        return;
    }
    if (h == commit && !commitSigned(h, t)) {
        if (gGit->raw({"rev-parse", "--verify", "--quiet", string("refs/notes/") + kNotesRef}, app).code != 0) {
            LOG("hydrate: an earlier hydration stopped before signing its checkout; hydrating again");
            removeTree(git);
        } else {
            const wstring aside = P.installRoot() + L"\\app-git.unverified-" + std::to_wstring((long long)time(nullptr));
            if (!moveWithRetry(git, aside))
                fail(format("could not move aside the unverified checkout's .git (error %lu)", GetLastError()));
            LOG("hydrate: the checkout's signature doesn't verify; kept its .git as %s and hydrating again", utf8(aside).c_str());
        }
        return;
    }
    LOG("hydrate: the checkout at %s was set up (%s) but its app bundle was still recorded; keeping the checkout",
        short12(h).c_str(), h == commit ? "signed" : "moved on since");
    std::lock_guard<std::recursive_mutex> lock(gStateLock);
    S.forgetBundle();
    S.save();
}

static std::atomic<bool> gHydrating{false}, gHydrateFinished{false};
static std::mutex gHydrationLock;
static string gHydrateStep = "pending";

static void hydrationWrite(const string &status, const string *error = nullptr) {
    std::lock_guard<std::mutex> lock(gHydrationLock);
    char *qStatus = mj_quote(status.c_str()), *qStep = mj_quote(gHydrateStep.c_str());
    string body = format("{\"status\":%s,\"pid\":%lu,\"step\":%s", qStatus, GetCurrentProcessId(), qStep);
    if (status == "running" && gHydrationConnectionWaiting) body += ",\"waitingForConnection\":true";
    if (error) {
        char *qError = mj_quote(error->c_str());
        body += string(",\"error\":") + qError;
        free(qError);
    }
    body += "}\n";
    free(qStatus);
    free(qStep);
    writeFileAtomic(P.hydrationFile(), body);
}

static void setSetupWait(SetupWait waiting) {
    if (tSetupConnection == SetupConnection::Hydrate) {
        gHydrationConnectionWaiting = waiting == SetupWait::Connection;
        hydrationWrite("running");
    } else if (tSetupConnection == SetupConnection::Foreground) {
        gUi->setupWait(waiting);
    }
}

static void hydrationStep(const char *step) {
    setupStep(step);
    {
        std::lock_guard<std::mutex> lock(gHydrationLock);
        gHydrateStep = step;
    }
    hydrationWrite("running");
    LOG("hydrate: %s", step);
}

static bool hydrateHistory(const wstring &gitDir, const string &commit) {
    string url, sha;
    {
        std::lock_guard<std::recursive_mutex> lock(gStateLock);
        url = S.bundleHistory;
        sha = S.bundleHistorySha256;
    }
    if (url.empty() || sha.empty()) return false;
    ULONGLONG started = GetTickCount64();
    wstring packDir = gitDir + L"\\objects\\pack", pack = packDir + L"\\pack-stella-history.pack";
    string gd = utf8(gitDir);
    try {
        mkdirs(packDir);
        if (isURL(url)) {
            if (sha.size() != 64 || sha.find_first_not_of("0123456789abcdefABCDEF") != string::npos)
                fail("Invalid history pack checksum.");
            mkdirs(P.runtimes());
            wstring cached = P.runtimes() + L"\\history-" + wide(sha) + L".pack";
            download(url, cached, sha);
            if (!CopyFileW(cached.c_str(), pack.c_str(), FALSE)) fail("Could not stage the verified history pack.");
            DeleteFileW(cached.c_str());
        } else {
            if (!CopyFileW(wide(url).c_str(), pack.c_str(), FALSE)) fail("could not copy the history pack " + url);
            if (_stricmp(sha256File(pack).c_str(), sha.c_str()) != 0) fail("Checksum mismatch for " + url + ".");
        }
        gGit->run({"--git-dir", gd, "index-pack", utf8(pack)}, P.app());
        if (gGit->raw({"--git-dir", gd, "cat-file", "-e", commit + "^{commit}"}, P.app()).code != 0)
            fail("the history pack has no " + short12(commit));
        LOG("hydrate: history from the app bundle in %.1fs", (GetTickCount64() - started) / 1000.0);
        return true;
    } catch (const LauncherError &e) {
        if (e.retryDownload) throw;
        LOG("hydrate: no history from the app bundle (%s); fetching it", e.message.c_str());
        for (const wchar_t *ext : {L"pack", L"idx", L"rev"}) DeleteFileW((packDir + L"\\pack-stella-history." + ext).c_str());
        return false;
    }
}

class PackagesBeside {
public:
    explicit PackagesBeside(bool rune) {
        if (gBunBin.empty()) return;
        Env env = baseEnvironment();
        thread_ = std::thread([rune, env]() {
            SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
            tChildPriority = BELOW_NORMAL_PRIORITY_CLASS;
            try {
                preparePackages(rune, true, &env);
            } catch (const LauncherError &e) {
                LOG("hydrate: packages beside git failed (%s); trying again after it", e.message.c_str());
            } catch (...) {
                LOG("hydrate: packages beside git failed; trying again after it");
            }
        });
    }
    ~PackagesBeside() { join(); }
    void join() {
        if (thread_.joinable()) thread_.join();
    }

private:
    std::thread thread_;
};

static void hydrate(bool rune) {
    wstring app = P.app(), gitDir = app + L"\\.git-hydrate", finalDir = app + L"\\.git";
    string branch = O.sourceRef.empty() ? followedUpstreamBranch() : O.sourceRef;
    auto localRef = [&](const string &b) {
        return string("refs/remotes/") + kUpstreamRemoteName + "/" + (O.sourceRef.empty() ? string(kUpstreamBranch) : b);
    };
    string commit, signedTree, bundleBranch;
    {
        std::lock_guard<std::recursive_mutex> lock(gStateLock);
        commit = S.bundleCommit;
        signedTree = S.bundleTree;
        bundleBranch = S.bundleBranch;
    }
    if (commit.empty()) fail("no app bundle to hydrate");
    bool placed = false;
    try {
        hydrationStep("git");
        PackagesBeside packages(rune);
        ensureGit(false);
        string remote;
        vector<std::pair<wstring, wstring>> auth;
        if (!O.source.empty()) {
            remote = O.source;
        } else {
            string token;
            bootstrapAccess(remote, token, true);
            auth = {{L"GIT_CONFIG_COUNT", L"2"},
                    {L"GIT_CONFIG_KEY_0", L"http.extraHeader"},
                    {L"GIT_CONFIG_VALUE_0", wide("Authorization: Bearer " + token)},
                    {L"GIT_CONFIG_KEY_1", L"protocol.version"},
                    {L"GIT_CONFIG_VALUE_1", L"1"}};
        }
        string gd = utf8(gitDir), wt = utf8(app);
        auto hgit = [&](vector<string> args) {
            vector<string> full = {"--git-dir", gd, "--work-tree", wt};
            full.insert(full.end(), args.begin(), args.end());
            return gGit->run(full, app);
        };
        removeTree(gitDir);
        hgit({"init", "-q"});
        // As cloneSource: an LF working tree whatever PortableGit's system
        // autocrlf says, or every file reads as changed.
        hgit({"config", "core.autocrlf", "false"});
        hgit({"config", "core.longpaths", "true"});
        // Windows' ctime is when a file was made (here, when the bundle unpacked): with it
        // trusted, the bundle's index below would read every file as changed.
        hgit({"config", "core.trustctime", "false"});
        hgit({"symbolic-ref", "HEAD", string("refs/heads/") + kUpstreamBranch});
        hgit({"remote", "add", kUpstreamRemoteName, remote});
        if (hydrateHistory(gitDir, commit)) {
            hgit({"update-ref", localRef(branch), commit});
        } else {
            ULONGLONG started = GetTickCount64();
            auto fetchBranch = [&](const string &b) {
                gGit->network({"--git-dir", gd, "fetch", "-q", "--no-tags", kUpstreamRemoteName,
                           "+refs/heads/" + b + ":" + localRef(b)},
                          app, auth);
                branch = b;
            };
            if (O.sourceRef.empty()) withUpstreamBranch(fetchBranch);
            else fetchBranch(branch);
            LOG("hydrate: fetched %s in %.1fs", branch.c_str(), (GetTickCount64() - started) / 1000.0);
        }
        if (gGit->raw({"--git-dir", gd, "cat-file", "-e", commit + "^{commit}"}, app).code != 0) {
            gGit->network({"--git-dir", gd, "fetch", "-q", "--no-tags", kUpstreamRemoteName, commit}, app, auth);
        }
        hgit({"update-ref", string("refs/heads/") + kUpstreamBranch, commit});
        hgit({"config", string("branch.") + kUpstreamBranch + ".remote", kUpstreamRemoteName});
        hgit({"config", string("branch.") + kUpstreamBranch + ".merge", string("refs/heads/") + kUpstreamBranch});
        // The bundle's index of the commit, against its files (build-app-bundle.mjs): the
        // reset then reads no file. Without it git hashes every one, and Defender scans each
        // as it is first read (~60 s).
        wstring bundledIndex = app + L"\\packages\\desktop-rune\\.cache\\hydrate-git-index";
        if (exists(bundledIndex) && MoveFileExW(bundledIndex.c_str(), (gitDir + L"\\index").c_str(), MOVEFILE_REPLACE_EXISTING))
            LOG("hydrate: git index from the app bundle");
        ULONGLONG resetStarted = GetTickCount64();
        hgit({"reset", "-q"});
        string status = hgit({"status", "--porcelain=v1", "--untracked-files=no"});
        if (!status.empty()) fail("the app bundle differs from " + short12(commit) + ": " + status.substr(0, 300));
        LOG("hydrate: checked the bundle against %s in %.1fs", short12(commit).c_str(), (GetTickCount64() - resetStarted) / 1000.0);
        if (!signedTree.empty()) {
            string tree = hgit({"rev-parse", "--verify", commit + "^{tree}"});
            if (tree != signedTree)
                fail("the app bundle's " + short12(commit) + " has the tree " + short12(tree) + ", not the signed " + short12(signedTree));
        }
        if (appReleaseOn()) {
            try {
                fetchReleaseNotes(gd, kUpstreamRemoteName, auth, app);
            } catch (const LauncherError &e) {
                if (signedTree.empty()) throw;
                LOG("hydrate: could not fetch the release notes (%s); the signed manifest covers %s", e.message.c_str(),
                    short12(commit).c_str());
            }
        }
        requireSourceRelease(gd, commit, bundleBranch.empty() ? branch : bundleBranch, !signedTree.empty(), app, true);
        if (!moveWithRetry(gitDir, finalDir)) fail(format("could not move .git into place (error %lu)", GetLastError()));
        placed = true;
        // init with --work-tree records it; a clone does not.
        gGit->raw({"config", "--unset", "core.worktree"}, app);

        hydrationStep("sign");
        if (!gSigner) gSigner.reset(new TreeSigner());
        signHead(commit);
        {
            std::lock_guard<std::recursive_mutex> lock(gStateLock);
            S.forgetBundle();
            if (!S.save()) LOG("hydrate: the state didn't save; the next start finds the checkout signed");
        }
        placed = false;

        hydrationStep("packages");
        packages.join();
        prepare(rune, true);
    } catch (...) {
        removeTree(gitDir);
        if (placed) removeTree(finalDir);
        throw;
    }
}

static std::mutex gKnownGoodOwedLock;
static string gKnownGoodOwed;

static bool markKnownGood(const string &commit) {
    if (!exists(P.app() + L"\\.git") || !gGit) {
        LOG("supervisor: %s ran stable, but its checkout isn't there; not marking it known-good", short12(commit).c_str());
        return false;
    }
    try {
        gGit->run({"update-ref", kKnownGoodRef, commit}, P.app());
        LOG("supervisor: %ds stable; %s = %s (the app bundle's)", (int)O.stableSeconds, kKnownGoodRef, short12(commit).c_str());
        return true;
    } catch (const LauncherError &e) {
        LOG("supervisor: could not mark known-good: %s", e.message.c_str());
        return false;
    }
}

static bool markBundleKnownGood(const string &commit) {
    std::lock_guard<std::mutex> lock(gKnownGoodOwedLock);
    if (hydrationRunning()) {
        gKnownGoodOwed = commit;
        LOG("supervisor: %ds stable on the app bundle %s; marking it known-good once setup finishes", (int)O.stableSeconds,
            short12(commit).c_str());
        return false;
    }
    return markKnownGood(commit);
}

static void hydrateMain() {
    ULONGLONG started = GetTickCount64();
    SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
    tChildPriority = BELOW_NORMAL_PRIORITY_CLASS;
    SetupConnectionScope connection(SetupConnection::Hydrate);
    setupBegin(SetupHydrate, "git");
    try {
        hydrate(true);
        {
            std::lock_guard<std::mutex> lock(gHydrationLock);
            gHydrateStep = "done";
        }
        hydrationWrite("done");
        LOG("hydrate: done in %.1fs", (GetTickCount64() - started) / 1000.0);
        setupEnd(SetupHydrate, "done");
    } catch (const LauncherError &e) {
        string step;
        {
            std::lock_guard<std::mutex> lock(gHydrationLock);
            step = gHydrateStep;
        }
        LOG("hydrate: failed at %s: %s", step.c_str(), e.message.c_str());
        hydrationWrite("failed", &e.message);
        setupEnd(SetupHydrate, "failed", e.message);
    } catch (...) {
        string error = "unexpected error";
        LOG("hydrate: failed: %s", error.c_str());
        hydrationWrite("failed", &error);
        setupEnd(SetupHydrate, "failed", error);
    }
    setupCountsFlush();
    std::lock_guard<std::mutex> lock(gKnownGoodOwedLock);
    if (!gKnownGoodOwed.empty()) markKnownGood(gKnownGoodOwed);
    gKnownGoodOwed.clear();
    gHydrateFinished = true;
}

static bool hydrationRunning() { return gHydrating && !gHydrateFinished; }

static void hydrationRetire() {
    if (!gHydrating || !gHydrateFinished) return;
    {
        std::lock_guard<std::mutex> lock(gHydrationLock);
        gHydrateStep = "pending";
    }
    gHydrateFinished = false;
    gHydrating = false;
}

static void hydrateStart() {
    if (hydrationRunning()) return;
    hydrationRetire();
    if (gHydrating.exchange(true)) return;
    std::thread(hydrateMain).detach();
}

static bool electronForced() {
    if (sourceIsRuneOnly()) return false;
    return !O.engine.empty() && O.engine != L"rune";
}

static wstring prepareForLaunch() {
    for (auto &dir : {P.root, P.logs(), P.runtimes()}) mkdirs(dir);
    if (hydrationRunning()) {
        LOG("launcher: first-install setup is still running; waiting for it before starting Stella");
        progress("Finishing setup…", 0.40, 0.90);
        bool waiting = false;
        while (hydrationRunning()) {
            const bool next = gHydrationConnectionWaiting;
            if (next != waiting) { gUi->setupWait(next ? SetupWait::Connection : SetupWait::None); waiting = next; }
            if (gCancelConnectionWait) {
                if (waiting) gUi->setupWait(SetupWait::None);
                throw SetupConnectionCancelled{};
            }
            Sleep(250);
        }
        if (waiting) gUi->setupWait(SetupWait::None);
    }
    followServerFile();
    if (!exists(P.app() + L"\\.git")) startBunPrefetch();
    if (!gHydrating) {
        settleHydratedCheckout();
        settleOrphanedApp();
    }
    bool bundleBeforeReady;
    {
        std::lock_guard<std::recursive_mutex> lock(gStateLock);
        bundleBeforeReady = !S.bundleCommit.empty() && S.bundleReadyAt.empty();
    }
    if (!exists(P.app() + L"\\.git") && (!exists(P.app()) || gInstallFailed || bundleBeforeReady))
        setupBegin(SetupInstall, "bootstrap");
    if (!exists(P.app() + L"\\.git") && !exists(P.app()) && !electronForced()) {
        string manifest = trim(utf8(envVar(L"STELLA_LAUNCHER_BUNDLE_MANIFEST")));
        bool publishedManifest = manifest.empty() && O.source.empty() && !O.backendOverride && !O.backendArg && !gHasServer;
        string offerBranch = followedUpstreamBranch();
        if (manifest.empty() && O.source.empty()) {
            setupStep("bootstrap");
            string remote, token;
            bootstrapAccess(remote, token, true, &manifest, publishedManifest, &offerBranch);
        }
        if (!manifest.empty()) {
            setupStep("bundle");
            gSetupPublishedBundle = false;
            gSetupPublishedBundle = bundleInstall(manifest, offerBranch) && publishedManifest;
        } else if (O.source.empty()) {
            LOG("install: this backend doesn't offer a bundle; using the app source");
        }
    }
    string bundleCommit;
    {
        std::lock_guard<std::recursive_mutex> lock(gStateLock);
        bundleCommit = S.bundleCommit;
    }
    if (!exists(P.app() + L"\\.git") && !bundleCommit.empty() && exists(P.app())) {
        if (!gSigner) gSigner.reset(new TreeSigner());
        startEnginePrefetch();
        if (engineRequested()) {
            setupStep("bun");
            ensureBun();
            setupStep("engine");
            ensureEngine();
            setupStep("start");
            useGitAt(gitRoot());
            gBundleStage = true;
            if (!gHydrating) {
                {
                    std::lock_guard<std::mutex> lock(gHydrationLock);
                    gHydrateStep = "pending";
                }
                hydrationWrite("pending");
            }
            LOG("install: starting stella-engine %s from the app bundle %s; hydrating once Stella is up",
                gEngineVersion.c_str(), short12(bundleCommit).c_str());
            return gEngineBin;
        }
        LOG("install: Electron starts here; hydrating the app bundle first");
        progress("Setting things up…", 0.40, 0.90);
        setupStep("bun");
        ensureBun();
        hydrate(false);
    }
    gBundleStage = false;
    setupStep("git");
    ensureTools();
    if (!exists(P.app() + L"\\.git")) {
        setupStep("source");
        cloneSource();
        setupStep("sign");
        signHead("");
        resetInstallState();
    }
    settleInterruptedMove();
    excludeMergeTemps();
    if (outsideChanges(gOutside)) {
        if (!gOutside.files.empty())
            LOG("verify: %zu file(s) changed outside Stella since the last signed version (HEAD %s, tree %s)",
                gOutside.files.size(), short12(gOutside.head).c_str(), short12(gOutside.tree).c_str());
        else
            LOG("verify: HEAD %s (tree %s) has no signature this install accepts", short12(gOutside.head).c_str(),
                short12(gOutside.tree).c_str());
        throw OutsideChangesFound();
    }
    LOG("verify: HEAD signed and clean");
    if (!gTrialPipe) {
        SharedHost host;
        if (!sk_tree_ratchet(&host.h)) LOG("signing: classical notes still count here");
    }
    try {
        catchUpStuckUpdate();
    } catch (const LauncherError &e) {
        LOG("catch-up: %s", e.message.c_str());
    }
    try {
        healReturnedVersion();
    } catch (const LauncherError &e) {
        LOG("heal: %s", e.message.c_str());
    }
    takePublishedEngineVersion();
    refreshInstallInfo();
    startEnginePrefetch();
    setupStep("bun");
    ensureBun();
    bool rune = engineRequested();
    setupStep("packages");
    wstring electron = prepare(rune);
    if (!rune) {
        setupStep("start");
        return electron;
    }
    setupStep("engine");
    ensureEngine();
    setupStep("start");
    LOG("launcher: starting stella-engine %s (%s) instead of Electron", gEngineVersion.c_str(), utf8(gEngineBin).c_str());
    return gEngineBin;
}

static string repair(const string &failure, const vector<string> &output) {
    gRepairUsed = true;
    auto fail = [](const string &why) {
        LOG("repair: %s", why.c_str());
        return why;
    };
    wstring work = P.root + L"\\repair", script = work + L"\\launcher-repair.mjs";
    wstring failureFile = work + L"\\failure.txt", resultFile = work + L"\\result.json";
    try {
        ensureTools();
        if (gBunBin.empty()) ensureBun();
    } catch (const LauncherError &e) {
        return fail("Repair couldn't set itself up: " + e.message);
    }
    mkdirs(work);
    string knownGood;
    if (hasKnownGood()) try { knownGood = gGit->run({"rev-parse", kKnownGoodRef}, P.app()); } catch (const LauncherError &) {}
    string text, source;
    for (const string &ref : {knownGood, string("HEAD")}) {
        if (ref.empty()) continue;
        CmdResult r = gGit->raw({"show", ref + ":packages/desktop/scripts/launcher-repair.mjs"}, P.app());
        if (r.code == 0 && !r.out.empty()) {
            text = r.out;
            source = ref == "HEAD" ? ref : short12(ref);
            break;
        }
    }
    if (text.empty()) return fail("This version of Stella can't repair itself.");
    writeFileAtomic(script, text);
    string details = failure + "\n\nOutput:\n";
    for (auto &line : output) details += line + "\n";
    writeFileAtomic(failureFile, details);
    DeleteFileW(resultFile.c_str());
    wstring userData, dataDir;
    if (P.isolated) {
        userData = P.isolatedUserData();
        dataDir = P.isolatedHome();
    } else {
        userData = envVar(L"APPDATA") + L"\\Stella";
        dataDir = envVar(L"STELLA_DATA_DIR");
        if (dataDir.empty()) dataDir = envVar(L"USERPROFILE") + L"\\.stella";
    }
    Env env = baseEnvironment();
    for (auto &kv : gGit->runtimeEnv()) env[kv.first] = kv.second;
    if (!O.backendOverride && gHasServer) env[L"STELLA_LAUNCHER_SERVER_ID"] = wide(gServer.serverId);
    double timeout = envSeconds(L"STELLA_LAUNCHER_REPAIR_SECONDS", 600);
    vector<wstring> argv = {gBunBin, script, L"--app", P.app(), L"--data-dir", dataDir, L"--user-data", userData,
                            L"--work", work, L"--failure", failureFile, L"--log", P.electronLog(),
                            L"--known-good", wide(knownGood), L"--backend", backendURL(),
                            L"--timeout", std::to_wstring((int)timeout), L"--result", resultFile};
    LOG("repair: running the repair from %s (%ds)", source.c_str(), (int)timeout);
    ULONGLONG started = GetTickCount64();
    CmdResult r;
    try {
        r = runCmd(argv, P.app(), env, P.logs() + L"\\repair.log", timeout + 60);
    } catch (const LauncherError &e) {
        return fail("Repair couldn't start: " + e.message);
    }
    if (r.timedOut) return fail("Repair ran out of time.");
    string data;
    mj_value *json = readFile(resultFile, data) ? mj_parse(data.data(), data.size()) : nullptr;
    if (!json) return fail("Repair stopped without an answer.");
    const mj_value *ok = mj_get(json, "ok");
    const char *message = mj_get_string(json, "message"), *route = mj_get_string(json, "route");
    bool fixed = ok && ok->type == MJ_BOOL && ok->boolean;
    string said = message ? message : "";
    LOG("repair: %s finished in %ds: %s", route ? route : "?", (int)((GetTickCount64() - started) / 1000), said.c_str());
    mj_free(json);
    if (!fixed) return fail(said.empty() ? "Repair couldn't fix it." : said);
    try {
        signHead("");
    } catch (const LauncherError &e) {
        return fail("Repair couldn't save its fix: " + e.message);
    }
    gRepaired = true;
    return string();
}

static int run() {
    LOG("launcher: start version=%llu root=%s server=%s selfTest=%d pid=%lu", kLauncherVersion, utf8(P.root).c_str(),
        gHasServer ? gServer.origin.c_str() : "default", O.selfTest ? 1 : 0, GetCurrentProcessId());
    adoptGit();
    refreshInstallInfo();
    if (O.start && O.show) gUi->starting("Starting Stella…", 0, 0.05, true);
    Choice next = O.start || (!O.recovery && !O.selfTest) ? Choice::Retry : gUi->idle();
    if (next == Choice::Quit || next == Choice::None) return 0;
    bool checkUpdate = !O.start, quietCheck = !O.start && !O.recovery && !O.selfTest, handedOver = O.start;
    LOG("launcher: %s", O.recovery ? "recovery window" : "starting Stella");
    struct EarlyCrashes : SkEarlyCrashes {
        EarlyCrashes() : SkEarlyCrashes() {}
        ~EarlyCrashes() { sk_early_crashes_reset(this); }
        void clear() { sk_early_crashes_reset(this); }
    } crashes;
    string lastReason;
    vector<string> lastOutput;
    bool restartedAfterTimeout = false;
    for (;;) {
        bool failed = false, triedPullForward = false, profileInUse = false, retryDownload = false, retryBundle = false;
        string reason;
        vector<string> output;
        bool restart = next == Choice::Retry;
        try {
            if (next == Choice::Repair) {
                string why = repair(lastReason, lastOutput);
                if (!why.empty()) {
                    next = recover(why, lastOutput, "Repair didn't work");
                    if (next == Choice::Quit || next == Choice::None) return 1;
                    checkUpdate = false;
                    continue;
                }
            } else if (next == Choice::Accept) {
                gUi->starting("Starting Stella…", 0, 0.05, false);
                ensureTools();
                try {
                    acceptOutsideChanges(gOutside);
                } catch (const LauncherError &e) {
                    LOG("outside: accepting failed: %s", e.message.c_str());
                }
            } else if (next == Choice::Return || next == Choice::Reinstall) {
                gUi->starting(next == Choice::Return ? "Restoring the last working version…" : "Reinstalling Stella…", 0,
                              next == Choice::Return ? 0.3 : 0.1, false);
                try {
                    if (next == Choice::Return) {
                        ensureTools();
                        returnToKnownGood(false);
                    } else reinstall();
                } catch (const LauncherError &e) {
                    LOG("recovery: %s failed: %s", choiceName(next), e.message.c_str());
                }
            }
            next = Choice::Retry;
            gUi->starting("Starting Stella…", 0, 0.05, false);
            if (checkUpdate) {
                checkUpdate = false;
                bool quiet = quietCheck;
                quietCheck = false;
                if (updateBeforeStart(quiet)) {
                    LOG("launcher: handed over to the update at Start");
                    return 0;
                }
            } else if (restart && updateBeforeRestart(handedOver)) {
                LOG("launcher: handed over to the update before starting Stella again");
                return 0;
            }
            handedOver = false;
            gSetupStartup = {};
            gCancelConnectionWait = false;
            wstring electron;
            {
                SetupConnectionScope connection(SetupConnection::Foreground);
                electron = prepareForLaunch();
            }
            gUi->starting("Starting Stella…", 0.94, 1, false);
            Outcome outcome = supervise(electron);
            if (outcome.kind != OutcomeKind::Relaunch) gUi->hideHold(false);
            if (outcome.kind != OutcomeKind::Relaunch)
                trialGiveUp(!outcome.reason.empty() ? outcome.reason
                            : outcome.kind == OutcomeKind::Crashed ? "Stella crashed" : "Stella quit");
            string ranEngine = isEngine(electron) ? gEngineVersion : string();
            if (gSetupStartup.ready) restartedAfterTimeout = false;
            switch (outcome.kind) {
            case OutcomeKind::Quit:
                if (!outcome.reason.empty()) {
                    LOG("launcher: %s", outcome.reason.c_str());
                    if (setupActive(SetupInstall)) setupEnd(SetupInstall, "failed", outcome.reason);
                    if (recoverStartFailure(ranEngine) || pullForwardAfterFailure()) {
                        crashes.clear();
                        continue;
                    }
                    failed = true;
                    triedPullForward = true;
                    reason = outcome.reason;
                    output = outcome.output;
                    break;
                }
                if (finishSetupBeforeExit()) {
                    next = Choice::Retry;
                    checkUpdate = false;
                    continue;
                }
                LOG("launcher: Stella quit; exiting");
                if (setupActive(SetupInstall)) setupEnd(SetupInstall, "abandoned");
                setupCountsFlush();
                return 0;
            case OutcomeKind::Relaunch:
                LOG("launcher: relaunch requested");
                if (outcome.quiet) quietSet(outcome.quiet, "Stella restarts by itself");
                else quietEnd("Stella restarts as asked");
                continue;
            case OutcomeKind::Crashed: {
                string tree;
                if (outcome.sinceReady < O.stableSeconds) {
                    try { tree = gGit->run({"rev-parse", "HEAD^{tree}"}, P.app()); } catch (const LauncherError &) {}
                }
                int inARow = sk_early_crash(&crashes, tree.c_str(), isEngine(electron) ? ranEngine.c_str() : nullptr,
                                            outcome.sinceReady, O.stableSeconds);
                LOG("launcher: Stella crashed %ds after ready (%s); early crashes in a row %d", (int)outcome.sinceReady,
                    outcome.detail.c_str(), inARow);
                if (inARow >= SK_EARLY_CRASHES_TO_RECOVER) {
                    crashes.clear();
                    if (recoverStartFailure(ranEngine)) continue;
                    failed = true;
                    reason = "Stella crashed twice shortly after starting (" + outcome.detail + ").";
                    output = outcome.output;
                } else {
                    continue;
                }
                break;
            }
            case OutcomeKind::ProfileInUse:
                LOG("launcher: %s", outcome.reason.c_str());
                crashes.clear();
                profileInUse = true;
                failed = true;
                triedPullForward = true;
                reason = outcome.reason;
                output = outcome.output;
                break;
            case OutcomeKind::Failed:
                if (!restartedAfterTimeout && gSetupStartup.termination && !strcmp(gSetupStartup.termination, "timeout")) {
                    LOG("launcher: %s Starting the same version once more before going back", outcome.reason.c_str());
                    restartedAfterTimeout = true;
                    checkUpdate = false;
                    continue;
                }
                if (recoverStartFailure(ranEngine)) {
                    LOG("launcher: %s", outcome.reason.c_str());
                    continue;
                }
                failed = true;
                reason = outcome.reason;
                output = outcome.output;
                break;
            }
        } catch (const SetupConnectionCancelled &) {
            gUi->hideHold(false);
            if (setupActive(SetupInstall)) setupEnd(SetupInstall, "abandoned");
            setupCountsFlush();
            return 0;
        } catch (const OutsideChangesFound &) {
            gUi->hideHold(false);
            trialGiveUp("Stella's files were changed outside Stella");
            refreshInstallInfo();
            next = gUi->changed(gOutside, hasKnownGood());
            quietEnd("a choice in the window");
            LOG("outside: chose %s", choiceName(next));
            if (next == Choice::Quit || next == Choice::None) return O.selfTest ? 1 : 0;
            checkUpdate = false;
            continue;
        } catch (const LauncherError &e) {
            gUi->hideHold(false);
            trialGiveUp(e.message);
            failed = true;
            retryDownload = e.retryDownload;
            retryBundle = e.retryBundle;
            vector<string> lines = splitLines(e.message);
            reason = lines.empty() ? e.message : lines[0];
            for (size_t i = 1; i < lines.size(); i++) output.push_back(lines[i]);
            if (output.size() > kOutputLines) output.erase(output.begin(), output.end() - kOutputLines);
        }
        if (!failed) continue;
        LOG("launcher: failure: %s", reason.c_str());
        if (!triedPullForward && !retryDownload && !retryBundle && pullForwardAfterFailure()) {
            crashes.clear();
            next = Choice::Retry;
            checkUpdate = false;
            continue;
        }
        if (setupActive(SetupInstall)) {
            setupEnd(SetupInstall, "failed", reason);
            setupCountsFlushLater();
        }
        lastReason = reason;
        lastOutput = output;
        quietCheck = false;
        if (retryDownload) {
            output.insert(output.begin(), reason);
            next = recover("Check your connection, then try again. Stella keeps what it already downloaded.",
                           output, "Couldn't finish downloading Stella", false, knownGoodStartsOffline());
        } else if (retryBundle) {
            output.insert(output.begin(), reason);
            next = recover("The download is missing or didn't pass its check. Try again to get a fresh copy.",
                           output, "Couldn't finish downloading Stella", false);
        } else {
            next = profileInUse ? recover(reason, output, "Stella is already running", false)
                                : recover(reason, output, gRepaired ? "Stella still couldn't start" : "");
        }
        if (next == Choice::Quit || next == Choice::None) {
            setupCountsFlush();
            return 1;
        }
        checkUpdate = next == Choice::Retry;
    }
}

static HANDLE trialAdopt() {
    HANDLE lock = (HANDLE)(ULONG_PTR)O.trialLock, pipe = (HANDLE)(ULONG_PTR)O.trialPipe;
    SetHandleInformation(lock, HANDLE_FLAG_INHERIT, 0);
    SetHandleInformation(pipe, HANDLE_FLAG_INHERIT, 0);
    gTrialPipe = pipe;
    gTrialParent = OpenProcess(SYNCHRONIZE, FALSE, O.trialParent);
    BY_HANDLE_FILE_INFORMATION held;
    FileIdentity file = fileIdentity(P.lockFile());
    if (!GetFileInformationByHandle(lock, &held) || !file.known || held.dwVolumeSerialNumber != file.volume ||
        held.nFileIndexHigh != file.indexHigh || held.nFileIndexLow != file.indexLow) {
        LOG("launcher: the handle handed over isn't %s; not using it", utf8(P.lockFile()).c_str());
        return INVALID_HANDLE_VALUE;
    }
    LOG("launcher: started on trial (version %llu); holding the lock handed over", kLauncherVersion);
    adoptEarlierJob();
    return lock;
}

int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR, int) {
    if (printVersion()) return 0;
    CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    INITCOMMONCONTROLSEX icc = {sizeof(icc), ICC_STANDARD_CLASSES | ICC_PROGRESS_CLASS};
    InitCommonControlsEx(&icc);
    SetCurrentProcessExplicitAppUserModelID(kAppUserModelID);
    if (AttachConsole(ATTACH_PARENT_PROCESS)) gConsole = GetStdHandle(STD_ERROR_HANDLE);

    P = Paths::resolve();
    parseOptions();
    if (!O.source.empty()) appReleaseNoteRemote(O.source);
    if (firstInstallPathTooLong()) {
        wstring message = P.isolated
            ? L"Choose a shorter install folder, then open Stella again. If you set STELLA_LAUNCHER_ROOT, change it to a shorter path."
            : L"Stella cannot install in this Windows profile with long paths turned off. Try a Windows account with a shorter profile folder, or ask your administrator about enabling long paths.";
        message += L"\n\nInstall folder:\n" + P.root;
        if (O.selfTest) {
            LOG("launcher: %s", utf8(message).c_str());
        } else {
            MessageBoxW(nullptr, message.c_str(), L"Stella's install folder is too long", MB_OK | MB_ICONWARNING);
        }
        return 1;
    }
    rememberOwnImage();
    mkdirs(P.logs());
    for (const wstring &log : {P.launcherLog(), P.electronLog(), P.installLog()}) trimLog(log);
    gLogFile = CreateFileW(P.launcherLog().c_str(), FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_ALWAYS,
                           FILE_ATTRIBUTE_NORMAL, nullptr);
    {
        // A launcher handing over in a quiet restart's chain (a trial, a newer launcher).
        string quiet = trim(utf8(envVar(kQuietEnv)));
        if (!quiet.empty()) quietSet(quietKind(quiet.c_str()), "handed a restart Stella asked to keep in the background");
        quietForChild(nullptr);
    }
    if (!O.selfTest && !O.start && (GetAsyncKeyState(VK_SHIFT) & 0x8000)) O.recovery = true;
    HANDLE lock = INVALID_HANDLE_VALUE;
    if (O.trial) {
        lock = trialAdopt();
    } else {
        if (O.after) waitForPreviousLauncher(O.after);
        finishSelfUpdate();
    }
    for (int attempt = 0; lock == INVALID_HANDLE_VALUE; attempt++) {
        lock = CreateFileW(P.lockFile().c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL,
                           nullptr);
        if (lock != INVALID_HANDLE_VALUE || !O.after || attempt >= 40) break;
        Sleep(250);
    }
    // A launcher handing over to another (an update, a trial) has a moment with no window to find:
    // this launch waits for the next one's window, or for the lock if nothing takes over.
    for (ULONGLONG until = GetTickCount64() + 10000; lock == INVALID_HANDLE_VALUE;) {
        if (showRunningLauncher(!O.recovery, O.openUrls)) {
            LOG("launcher: another launcher owns %s; showed its window", utf8(P.root).c_str());
            return 0;
        }
        if (GetTickCount64() >= until) {
            LOG("launcher: another launcher owns %s and shows no window; exiting", utf8(P.root).c_str());
            return O.selfTest ? 1 : 0;
        }
        Sleep(200);
        lock = CreateFileW(P.lockFile().c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL,
                           nullptr);
    }
    gLockHandle = lock;
    if (!O.trial) removeOldLauncher();
    if (O.recovery && !O.trial) {
        std::lock_guard<std::mutex> guard(gTrialLock);
        TrialRecord t = trialRead();
        if (t.refused) {
            LOG("update: --recovery: launcher %llu may be tried again", t.refused);
            t.refused = 0;
            trialWrite(t);
        }
    }
    S = State::load();
    for (const wstring &url : O.openUrls) queueOpenUrl(url, false);
    followServerFile();
    setupNoteAbandoned();
    handOverDownloadSource();
    if (!P.isolated && !O.selfTest) installSelf();
    startUpdateChecks();

    static NativeUi window;
    static DialogUi dialogs;
    int code;
    if (window.create()) {
        gUi = &window;
        code = window.run(run);
    } else {
        gUi = &dialogs;
        code = run();
        gProgress.hide();
    }
    LOG("launcher: exit %d", code);
    return code;
}
