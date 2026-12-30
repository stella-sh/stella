#define NOMINMAX
#include <windows.h>
#include <UIAutomationClient.h>
#include <dwmapi.h>
#include <d3d11.h>
#include <wrl.h>
#include <wrl/wrappers/corewrappers.h>
#include <windows.graphics.capture.h>
#include <Windows.Graphics.Capture.Interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <gdiplus.h>
#include <objidl.h>
#include <shellapi.h>
#include <shobjidl.h>
#include <tlhelp32.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <map>
#include <memory>
#include <mutex>
#include <set>
#include <sstream>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

#pragma comment(lib, "gdiplus.lib")
#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "dwmapi.lib")
#pragma comment(lib, "d3d11.lib")
#pragma comment(lib, "runtimeobject.lib")

#ifndef PW_RENDERFULLCONTENT
#define PW_RENDERFULLCONTENT 0x00000002
#endif

struct ComInit {
    bool ok = false;
    ComInit() {
        ok = SUCCEEDED(RoInitialize(RO_INIT_MULTITHREADED));
    }
    ~ComInit() {
        if (ok) RoUninitialize();
    }
};

template <typename T>
static void safeRelease(T*& ptr) {
    if (ptr) {
        ptr->Release();
        ptr = nullptr;
    }
}

static std::wstring toWide(const std::string& s) {
    if (s.empty()) return L"";
    int len = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), NULL, 0);
    if (len <= 0) return L"";
    std::wstring out(len, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), &out[0], len);
    return out;
}

static std::string toUtf8(const std::wstring& ws) {
    if (ws.empty()) return "";
    int len = WideCharToMultiByte(CP_UTF8, 0, ws.c_str(), (int)ws.size(), NULL, 0, NULL, NULL);
    if (len <= 0) return "";
    std::string out(len, '\0');
    WideCharToMultiByte(CP_UTF8, 0, ws.c_str(), (int)ws.size(), &out[0], len, NULL, NULL);
    return out;
}

static std::wstring bstrToWstring(BSTR bstr) {
    if (!bstr) return L"";
    return std::wstring(bstr, SysStringLen(bstr));
}

static std::string jsonEscape(const std::string& s) {
    std::string out;
    out.reserve(s.size() + 16);
    for (unsigned char c : s) {
        switch (c) {
        case '"': out += "\\\""; break;
        case '\\': out += "\\\\"; break;
        case '\b': out += "\\b"; break;
        case '\f': out += "\\f"; break;
        case '\n': out += "\\n"; break;
        case '\r': out += "\\r"; break;
        case '\t': out += "\\t"; break;
        default:
            if (c < 0x20) {
                char buf[8];
                snprintf(buf, sizeof(buf), "\\u%04x", c);
                out += buf;
            } else {
                out.push_back((char)c);
            }
            break;
        }
    }
    return out;
}

static std::string jsonString(const std::string& s) {
    return "\"" + jsonEscape(s) + "\"";
}

struct Json {
    enum Type { Null, Bool, Number, String, Array, Object } type = Null;
    bool boolValue = false;
    double numberValue = 0;
    std::string stringValue;
    std::vector<Json> arrayValue;
    std::map<std::string, Json> objectValue;

    const Json* get(const std::string& key) const {
        if (type != Object) return nullptr;
        auto it = objectValue.find(key);
        return it == objectValue.end() ? nullptr : &it->second;
    }
    std::string str(const std::string& key, const std::string& fallback = "") const {
        const Json* value = get(key);
        return value && value->type == String ? value->stringValue : fallback;
    }
    double num(const std::string& key, double fallback = 0) const {
        const Json* value = get(key);
        return value && value->type == Number ? value->numberValue : fallback;
    }
};

struct JsonParser {
    const std::string& s;
    size_t i = 0;

    explicit JsonParser(const std::string& input) : s(input) {}

    void skipWs() {
        while (i < s.size() && (s[i] == ' ' || s[i] == '\n' || s[i] == '\r' || s[i] == '\t')) i++;
    }

    bool consume(char c) {
        skipWs();
        if (i < s.size() && s[i] == c) {
            i++;
            return true;
        }
        return false;
    }

    static void appendUtf8(std::string& out, unsigned codepoint) {
        if (codepoint <= 0x7f) {
            out.push_back((char)codepoint);
        } else if (codepoint <= 0x7ff) {
            out.push_back((char)(0xc0 | (codepoint >> 6)));
            out.push_back((char)(0x80 | (codepoint & 0x3f)));
        } else {
            out.push_back((char)(0xe0 | (codepoint >> 12)));
            out.push_back((char)(0x80 | ((codepoint >> 6) & 0x3f)));
            out.push_back((char)(0x80 | (codepoint & 0x3f)));
        }
    }

    std::string parseStringRaw() {
        std::string out;
        if (!consume('"')) return out;
        while (i < s.size()) {
            char c = s[i++];
            if (c == '"') break;
            if (c != '\\') {
                out.push_back(c);
                continue;
            }
            if (i >= s.size()) break;
            char esc = s[i++];
            switch (esc) {
            case '"': out.push_back('"'); break;
            case '\\': out.push_back('\\'); break;
            case '/': out.push_back('/'); break;
            case 'b': out.push_back('\b'); break;
            case 'f': out.push_back('\f'); break;
            case 'n': out.push_back('\n'); break;
            case 'r': out.push_back('\r'); break;
            case 't': out.push_back('\t'); break;
            case 'u': {
                unsigned cp = 0;
                for (int n = 0; n < 4 && i < s.size(); n++, i++) {
                    char h = s[i];
                    cp <<= 4;
                    if (h >= '0' && h <= '9') cp += h - '0';
                    else if (h >= 'a' && h <= 'f') cp += h - 'a' + 10;
                    else if (h >= 'A' && h <= 'F') cp += h - 'A' + 10;
                }
                appendUtf8(out, cp);
                break;
            }
            default:
                out.push_back(esc);
                break;
            }
        }
        return out;
    }

    Json parseValue() {
        skipWs();
        if (i >= s.size()) return {};
        if (s[i] == '"') {
            Json v;
            v.type = Json::String;
            v.stringValue = parseStringRaw();
            return v;
        }
        if (s[i] == '{') return parseObject();
        if (s[i] == '[') return parseArray();
        if (s.compare(i, 4, "true") == 0) {
            i += 4;
            Json v;
            v.type = Json::Bool;
            v.boolValue = true;
            return v;
        }
        if (s.compare(i, 5, "false") == 0) {
            i += 5;
            Json v;
            v.type = Json::Bool;
            return v;
        }
        if (s.compare(i, 4, "null") == 0) {
            i += 4;
            return {};
        }
        return parseNumber();
    }

    Json parseNumber() {
        skipWs();
        size_t start = i;
        if (i < s.size() && s[i] == '-') i++;
        while (i < s.size() && s[i] >= '0' && s[i] <= '9') i++;
        if (i < s.size() && s[i] == '.') {
            i++;
            while (i < s.size() && s[i] >= '0' && s[i] <= '9') i++;
        }
        if (i < s.size() && (s[i] == 'e' || s[i] == 'E')) {
            i++;
            if (i < s.size() && (s[i] == '+' || s[i] == '-')) i++;
            while (i < s.size() && s[i] >= '0' && s[i] <= '9') i++;
        }
        Json v;
        v.type = Json::Number;
        v.numberValue = atof(s.substr(start, i - start).c_str());
        return v;
    }

    Json parseArray() {
        Json v;
        v.type = Json::Array;
        consume('[');
        skipWs();
        if (consume(']')) return v;
        while (i < s.size()) {
            v.arrayValue.push_back(parseValue());
            skipWs();
            if (consume(']')) break;
            consume(',');
        }
        return v;
    }

    Json parseObject() {
        Json v;
        v.type = Json::Object;
        consume('{');
        skipWs();
        if (consume('}')) return v;
        while (i < s.size()) {
            std::string key = parseStringRaw();
            consume(':');
            v.objectValue[key] = parseValue();
            skipWs();
            if (consume('}')) break;
            consume(',');
        }
        return v;
    }
};

struct Frame {
    double x = 0, y = 0, width = 0, height = 0;
    bool present = false;
};

struct ElementRecord {
    int index = -1;
    std::vector<int> runtimeId;
    std::wstring automationId;
    std::wstring name;
    std::wstring controlType;
    std::wstring localizedControlType;
    std::wstring className;
    std::wstring value;
    long long nativeWindowHandle = 0;
    Frame frame;
    std::vector<std::string> actions;
};

struct WindowProcess {
    HWND hwnd = NULL;
    DWORD pid = 0;
    std::wstring processName;
    std::wstring title;
};

struct Snapshot {
    std::wstring appName;
    DWORD pid = 0;
    long long windowId = 0;
    std::wstring windowTitle;
    Frame windowBounds;
    std::string screenshotBase64;
    std::vector<std::string> treeLines;
    std::wstring focusedSummary;
    std::wstring selectedText;
    std::vector<ElementRecord> elements;
    std::vector<std::string> warnings;
    std::string captureMethod;
    std::string popupState;
    int screenshotWidth = 0;
    int screenshotHeight = 0;
    std::string appInstructions;
    unsigned long long revision = 0;
    unsigned long long materializedRevision = 0;
    bool cacheHit = false;
    std::string cacheKey;
    int pendingActionCount = 0;
    std::string screenshotPolicy = "always";
    bool uiaEventsObserved = false;
    bool elementCacheValidated = false;
    int settleWaitedMs = 0;
    int settleEventCount = 0;
    bool settleTimedOut = false;
    unsigned long long settleBaselineRevision = 0;
    unsigned long long settleFinalRevision = 0;
};

static const int screenshotLongEdgeCapPx = 1024;
static const int adaptiveQuietMs = 140;
static const int adaptiveSettleTimeoutMs = 5000;
static bool processPerMonitorDpiAware = false;

static bool enablePerMonitorDpiAwareness() {
    HMODULE user32 = GetModuleHandleW(L"user32.dll");
    if (user32) {
        typedef BOOL (WINAPI *SetProcessDpiAwarenessContextFn)(DPI_AWARENESS_CONTEXT);
        SetProcessDpiAwarenessContextFn setContext =
            reinterpret_cast<SetProcessDpiAwarenessContextFn>(
                GetProcAddress(user32, "SetProcessDpiAwarenessContext"));
        if (setContext && setContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)) return true;
    }
    return !!SetProcessDPIAware();
}

static bool envFlag(const char* name) {
    char buffer[32] = {};
    DWORD len = GetEnvironmentVariableA(name, buffer, sizeof(buffer));
    if (len == 0 || len >= sizeof(buffer)) return false;
    std::string v(buffer);
    std::transform(v.begin(), v.end(), v.begin(), ::tolower);
    return v == "1" || v == "true" || v == "yes" || v == "on";
}

static const char* kAgentCursorPngBase64 =
    "iVBORw0KGgoAAAANSUhEUgAAAC4AAAAwCAYAAABuZUjcAAAABmJLR0QA/wD/AP+gvaeTAAAEeklEQVRoge2YXWgcVRTHf2dndzOzm6+KiUUMhNooNG0qeQhNJaZpEiNFm6ItPhQSxYBiBeubCmJ9ENsH0QcRpakWLJogQdpSUCJpkgcJJimIGLGlsMU8pEpr0jQfm93k+DCTr5pkszuzTcH9wzCXYff+f+cy95xzBzLKKKN7UpLoB6pqAk3AY8AvwFciMpluMFdSVVNV+3S5/lTVZlX1bTTfqlLVl1VVY19e09HGAR07HtHYyMx8AIOqWrdRbIlWrRRg8tzfRKMGoxdvE2mJMHLqJrMTc+VAp6r2qmpN+lGXKxH4rwBU3M+0BohqgKkZP8Ptk/Q33SDSNk18SquALieA/XfrFVpzc6pqCPgjfj32UKQlwtSMn6gG7CCw75obZMuhICWNQiAEwGXgY+CMiIxvCLgD3wycHjl1k+H2yWXQ80FMi0EsF0r2QXkj5BcCMA60AydF5OeNAPcB/bMTc+X9TTeYuGX8B3rCDxMGTBowlQVbd8HuetheBmI7DAFtQJuIXLkr4A58HdAZaZvmt9bYqtB3jsMPwN5qqK2EosKF6S4B54ELwKCIzKUN3IHvjU9p1feHZ7g16k8IvXQcy4JHS6ChHBp2QFH+wrTXgR+AHqBHRK6mA7wG6Br6RulrlaSgY6Z9j5v2eMuDsHcr1BdDRQEEF/PQMNAHDDjXoIiMugJ34Htjk1R9cRj+iaYGHTMhnrU4DoagcjPUFED1fVAWhvBiILPAWeClOwNIFnw/cLbrJHSfcw8dzwKxwDKVkKVYlhK2lG05sDMMFaZQZxgIdIjIQTfgPuD30b945P1X7XznJbRlOeMlz44SYA/GHJArIhPzLElVOScDfJRfaKe8dEOvpVTK8xlgfHd9eqE3IbxCgGoMgO+WrnZK4CJyG2jbXmbnaa+hCy14AT+fkcVTGIi9OVu8WHGAVhG7uHgFHbaUZywfnxLkAH6yoAt4XEQOrJQSUwJ3eo+h2kpvoB8OwYdWgNcIkINcBupFpFZEflqNwU0L2lZUaFdEN9B12cInZoBSfFHgGFAmIj8mMncD/jXYZTwV6LCpHM01eDcYIBu5BuwRkfdEJLoe85TBnb7iUsOO5KFzTOVYnp/n/AbYm2+niPQl4+/2tHK+KN/uPZKBPpHnp8bwAZwGDorIWLLGbsEvgN0wrQc6ZCpv5xlU2NDHReRFEYmnYuwWfBAYqS9e30Z8Pdeg3jAAPheRt9wYuwJ3WoDOigK7y1sL+slsWfpOH3Hj6xrcUU/QB7s2rw5dHII3gn6Aq0CziMy6NfUCvBugtpBVK+Kbpp9sJAo8n8pGXEmuwZ20OPzEJlbsPZ62fJTaNh+IyKBrYkdefbzpKwtDeIWGqRk/wBXghEdegHfgA2EfbMtZ/p4/i0GOfVY5IiLTHnkB2MvhgQbAPm6N+Rb76X329F0i0umRz4K8WvFBIF5p+hZOLofs1hTgHY880iNV/XZOVbs1rt0a1zn7U3THRnMllKrmq2qHqsadq0NV8xP/8x6Rqlqqam00R0YZZZTR/0T/AonhuxCuMeKdAAAAAElFTkSuQmCC";

class AgentCursorOverlay {
public:
    AgentCursorOverlay() {
        worker_ = std::thread(&AgentCursorOverlay::run, this);
        std::unique_lock<std::mutex> lock(mutex_);
        started_.wait(lock, [this] { return startedReady_; });
    }

    ~AgentCursorOverlay() {
        {
            std::lock_guard<std::mutex> lock(mutex_);
            stopping_ = true;
        }
        wake_.notify_all();
        if (worker_.joinable()) worker_.join();
    }

    AgentCursorOverlay(const AgentCursorOverlay&) = delete;
    AgentCursorOverlay& operator=(const AgentCursorOverlay&) = delete;

    void moveTo(POINT target, HWND targetWindow) {
        std::lock_guard<std::mutex> lock(mutex_);
        if (!startupOk_ || stopping_) return;
        target_ = target;
        targetWindow_ = targetWindow;
        hasTarget_ = true;
        visible_ = true;
        lastActivity_ = std::chrono::steady_clock::now();
        wake_.notify_all();
    }

    void hide() {
        std::lock_guard<std::mutex> lock(mutex_);
        visible_ = false;
        hasTarget_ = false;
        wake_.notify_all();
    }

private:
    static constexpr int kCanvasSize = 64;
    static constexpr double kBaseRotation = -44.0;
    static constexpr double kThinkDurationSeconds = 1.41;
    static constexpr double kThinkPeriodSeconds = 0.66;
    static constexpr double kThinkAmplitudeDegrees = 12.5;
    static constexpr double kIdleTimeoutSeconds = 20.0;

    static LRESULT CALLBACK windowProc(HWND hwnd, UINT message, WPARAM wParam, LPARAM lParam) {
        switch (message) {
        case WM_NCHITTEST:
            return HTTRANSPARENT;
        case WM_MOUSEACTIVATE:
            return MA_NOACTIVATE;
        case WM_ERASEBKGND:
            return 1;
        case WM_DESTROY:
            return 0;
        default:
            return DefWindowProcW(hwnd, message, wParam, lParam);
        }
    }

    static std::vector<unsigned char> decodeBase64(const char* input) {
        static const char alphabet[] =
            "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        std::vector<unsigned char> output;
        unsigned int value = 0;
        int bits = -8;
        for (const unsigned char* cursor = reinterpret_cast<const unsigned char*>(input);
             cursor && *cursor; ++cursor) {
            if (*cursor == '=') break;
            const char* found = strchr(alphabet, *cursor);
            if (!found) continue;
            value = (value << 6) | (unsigned int)(found - alphabet);
            bits += 6;
            if (bits >= 0) {
                output.push_back((unsigned char)((value >> bits) & 0xff));
                bits -= 8;
            }
        }
        return output;
    }

    bool loadCursorAsset() {
        std::vector<unsigned char> bytes = decodeBase64(kAgentCursorPngBase64);
        if (bytes.empty()) return false;
        HGLOBAL memory = GlobalAlloc(GMEM_MOVEABLE, bytes.size());
        if (!memory) return false;
        void* destination = GlobalLock(memory);
        if (!destination) {
            GlobalFree(memory);
            return false;
        }
        memcpy(destination, bytes.data(), bytes.size());
        GlobalUnlock(memory);
        IStream* stream = nullptr;
        if (FAILED(CreateStreamOnHGlobal(memory, TRUE, &stream)) || !stream) {
            GlobalFree(memory);
            return false;
        }
        std::unique_ptr<Gdiplus::Bitmap> bitmap;
        {
            Gdiplus::Bitmap decoded(stream);
            if (decoded.GetLastStatus() == Gdiplus::Ok) {
                bitmap.reset(decoded.Clone(
                    0,
                    0,
                    decoded.GetWidth(),
                    decoded.GetHeight(),
                    PixelFormat32bppARGB));
            }
        }
        stream->Release();
        if (!bitmap || bitmap->GetLastStatus() != Gdiplus::Ok) return false;
        cursorAsset_ = std::move(bitmap);
        return true;
    }

    bool createWindow() {
        if (!loadCursorAsset()) return false;
        HINSTANCE instance = GetModuleHandleW(nullptr);
        static const wchar_t className[] = L"StellaComputerAgentCursor";
        WNDCLASSEXW windowClass = {};
        windowClass.cbSize = sizeof(windowClass);
        windowClass.hInstance = instance;
        windowClass.lpfnWndProc = &AgentCursorOverlay::windowProc;
        windowClass.lpszClassName = className;
        windowClass.hCursor = LoadCursor(nullptr, IDC_ARROW);
        RegisterClassExW(&windowClass);
        hwnd_ = CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
            className,
            L"Stella computer-use cursor",
            WS_POPUP,
            0, 0, kCanvasSize, kCanvasSize,
            nullptr, nullptr, instance, nullptr);
        if (!hwnd_) return false;
#ifndef WDA_EXCLUDEFROMCAPTURE
#define WDA_EXCLUDEFROMCAPTURE 0x00000011
#endif
        SetWindowDisplayAffinity(hwnd_, WDA_EXCLUDEFROMCAPTURE);
        return true;
    }

    void render(double x, double y, double rotation, HWND targetWindow) {
        if (!hwnd_ || !cursorAsset_) return;
        Gdiplus::Bitmap canvas(kCanvasSize, kCanvasSize, PixelFormat32bppARGB);
        Gdiplus::Graphics graphics(&canvas);
        graphics.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
        graphics.SetInterpolationMode(Gdiplus::InterpolationModeHighQualityBicubic);
        graphics.Clear(Gdiplus::Color(0, 0, 0, 0));

        Gdiplus::GraphicsPath glowPath;
        glowPath.AddEllipse(Gdiplus::RectF(8.0f, 8.0f, 48.0f, 48.0f));
        Gdiplus::PathGradientBrush glowBrush(&glowPath);
        glowBrush.SetCenterColor(Gdiplus::Color(100, 51, 156, 255));
        Gdiplus::Color edge(0, 51, 156, 255);
        INT edgeCount = 1;
        glowBrush.SetSurroundColors(&edge, &edgeCount);
        graphics.FillPath(&glowBrush, &glowPath);

        graphics.TranslateTransform((Gdiplus::REAL)(kCanvasSize / 2), (Gdiplus::REAL)(kCanvasSize / 2));
        graphics.RotateTransform((Gdiplus::REAL)rotation);
        graphics.TranslateTransform(-12.0f, -12.0f);
        graphics.TranslateTransform(12.0f, -2.5f);
        graphics.RotateTransform(44.0f);
        graphics.DrawImage(cursorAsset_.get(), Gdiplus::RectF(0, 0, 23, 24));

        HBITMAP bitmap = nullptr;
        if (canvas.GetHBITMAP(Gdiplus::Color(0, 0, 0, 0), &bitmap) != Gdiplus::Ok || !bitmap) return;
        HDC screen = GetDC(nullptr);
        HDC memory = CreateCompatibleDC(screen);
        HGDIOBJ previous = SelectObject(memory, bitmap);
        POINT destination = {
            (LONG)std::lround(x - kCanvasSize / 2.0),
            (LONG)std::lround(y - kCanvasSize / 2.0),
        };
        SIZE size = { kCanvasSize, kCanvasSize };
        POINT source = { 0, 0 };
        BLENDFUNCTION blend = { AC_SRC_OVER, 0, 255, AC_SRC_ALPHA };
        if (targetWindow && IsWindow(targetWindow) && targetWindow != attachedTargetWindow_) {
            SetWindowLongPtrW(hwnd_, GWLP_HWNDPARENT, reinterpret_cast<LONG_PTR>(targetWindow));
            attachedTargetWindow_ = targetWindow;
        }
        SetWindowPos(hwnd_, HWND_TOP, destination.x, destination.y,
                     kCanvasSize, kCanvasSize,
                     SWP_NOACTIVATE | SWP_SHOWWINDOW);
        UpdateLayeredWindow(hwnd_, screen, &destination, &size, memory, &source,
                            0, &blend, ULW_ALPHA);
        SelectObject(memory, previous);
        DeleteObject(bitmap);
        DeleteDC(memory);
        ReleaseDC(nullptr, screen);
    }

    void hideWindow() {
        if (hwnd_) ShowWindow(hwnd_, SW_HIDE);
    }

    static void pumpMessages() {
        MSG message = {};
        while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
    }

    void run() {
        const HRESULT comResult = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        const bool ownsComApartment = SUCCEEDED(comResult);
        startupOk_ = (ownsComApartment || comResult == RPC_E_CHANGED_MODE) && createWindow();
        {
            std::lock_guard<std::mutex> lock(mutex_);
            if (startupOk_) {
                POINT cursor = {};
                if (GetCursorPos(&cursor)) {
                    currentX_ = (double)cursor.x;
                    currentY_ = (double)cursor.y;
                }
            }
            startedReady_ = true;
        }
        started_.notify_all();
        if (!startupOk_) {
            if (ownsComApartment) CoUninitialize();
            return;
        }

        std::unique_lock<std::mutex> lock(mutex_);
        while (!stopping_) {
            pumpMessages();
            const auto now = std::chrono::steady_clock::now();
            if (hasTarget_) {
                const POINT target = target_;
                const HWND targetWindow = targetWindow_;
                const double startX = currentX_;
                const double startY = currentY_;
                hasTarget_ = false;
                const double distance = std::hypot((double)target.x - startX, (double)target.y - startY);
                const double duration = std::max(0.045, std::min(0.12, distance / 4500.0));
                const bool useScoot = distance <= 196.0;
                const double directX = distance > 0.001 ? ((double)target.x - startX) / distance : 0.0;
                const double directY = distance > 0.001 ? ((double)target.y - startY) / distance : 0.0;
                const double scootRotation = std::max(-1.0, std::min(1.0, directX * 0.75 - directY * 0.62)) * 70.0;
                const double clickX = std::sin(-44.0 * 3.141592653589793 / 180.0);
                const double clickY = -std::cos(-44.0 * 3.141592653589793 / 180.0);
                const double startHandle = std::max(48.0, std::min({640.0, distance * 0.41960295031576633, distance * 0.9}));
                const double endHandle = std::max(48.0, std::min({640.0, distance * 0.15, distance * 0.9}));
                const double virtualLeft = (double)GetSystemMetrics(SM_XVIRTUALSCREEN) + 20.0;
                const double virtualTop = (double)GetSystemMetrics(SM_YVIRTUALSCREEN) + 20.0;
                const double virtualRight = virtualLeft + (double)GetSystemMetrics(SM_CXVIRTUALSCREEN) - 40.0;
                const double virtualBottom = virtualTop + (double)GetSystemMetrics(SM_CYVIRTUALSCREEN) - 40.0;
                const auto clampX = [virtualLeft, virtualRight](double value) {
                    return std::max(virtualLeft, std::min(virtualRight, value));
                };
                const auto clampY = [virtualTop, virtualBottom](double value) {
                    return std::max(virtualTop, std::min(virtualBottom, value));
                };
                const double control1X = clampX(startX + clickX * startHandle);
                const double control1Y = clampY(startY + clickY * startHandle);
                const double control2X = clampX((double)target.x - clickX * endHandle);
                const double control2Y = clampY((double)target.y - clickY * endHandle);
                lock.unlock();
                const auto startedAt = std::chrono::steady_clock::now();
                while (true) {
                    pumpMessages();
                    const double elapsed = std::chrono::duration<double>(
                        std::chrono::steady_clock::now() - startedAt).count();
                    const double progress = std::min(1.0, elapsed / duration);
                    const double eased = progress * progress * (3.0 - 2.0 * progress);
                    double nextX = startX + ((double)target.x - startX) * eased;
                    double nextY = startY + ((double)target.y - startY) * eased;
                    double rotation = kBaseRotation;
                    if (useScoot) {
                        rotation += std::sin(eased * 3.141592653589793) * scootRotation;
                    } else {
                        const double inverse = 1.0 - eased;
                        nextX = inverse * inverse * inverse * startX
                            + 3.0 * inverse * inverse * eased * control1X
                            + 3.0 * inverse * eased * eased * control2X
                            + eased * eased * eased * (double)target.x;
                        nextY = inverse * inverse * inverse * startY
                            + 3.0 * inverse * inverse * eased * control1Y
                            + 3.0 * inverse * eased * eased * control2Y
                            + eased * eased * eased * (double)target.y;
                        const double tangentX = 3.0 * inverse * inverse * (control1X - startX)
                            + 6.0 * inverse * eased * (control2X - control1X)
                            + 3.0 * eased * eased * ((double)target.x - control2X);
                        const double tangentY = 3.0 * inverse * inverse * (control1Y - startY)
                            + 6.0 * inverse * eased * (control2Y - control1Y)
                            + 3.0 * eased * eased * ((double)target.y - control2Y);
                        if (std::hypot(tangentX, tangentY) > 0.001) {
                            rotation = std::atan2(tangentY, tangentX) * 180.0 / 3.141592653589793 + 90.0;
                        }
                    }
                    render(nextX, nextY, rotation, targetWindow);
                    if (progress >= 1.0) break;
                    std::this_thread::sleep_for(std::chrono::milliseconds(16));
                }
                lock.lock();
                currentX_ = (double)target.x;
                currentY_ = (double)target.y;
                wobbleStartedAt_ = std::chrono::steady_clock::now();
                wobbling_ = true;
                lastActivity_ = wobbleStartedAt_;
                continue;
            }

            if (visible_) {
                const double idleSeconds = std::chrono::duration<double>(now - lastActivity_).count();
                if (idleSeconds > kIdleTimeoutSeconds) {
                    visible_ = false;
                    wobbling_ = false;
                    hideWindow();
                } else {
                    double rotation = kBaseRotation;
                    if (wobbling_) {
                        const double elapsed = std::chrono::duration<double>(now - wobbleStartedAt_).count();
                        if (elapsed >= kThinkDurationSeconds) {
                            wobbling_ = false;
                        } else {
                            const double envelope = std::sin((elapsed / kThinkDurationSeconds) * 3.141592653589793);
                            rotation += std::sin((elapsed / kThinkPeriodSeconds) * 2.0 * 3.141592653589793)
                                * envelope * kThinkAmplitudeDegrees;
                        }
                    }
                    const HWND targetWindow = targetWindow_;
                    lock.unlock();
                    render(currentX_, currentY_, rotation, targetWindow);
                    lock.lock();
                }
            }
            if (!visible_) hideWindow();
            wake_.wait_for(lock, std::chrono::milliseconds(16), [this] {
                return stopping_ || hasTarget_;
            });
        }
        lock.unlock();
        hideWindow();
        if (hwnd_) {
            DestroyWindow(hwnd_);
            hwnd_ = nullptr;
        }
        if (ownsComApartment) CoUninitialize();
    }

    std::thread worker_;
    std::mutex mutex_;
    std::condition_variable wake_;
    std::condition_variable started_;
    bool startedReady_ = false;
    bool startupOk_ = false;
    bool stopping_ = false;
    bool visible_ = false;
    bool hasTarget_ = false;
    bool wobbling_ = false;
    HWND hwnd_ = nullptr;
    HWND targetWindow_ = nullptr;
    HWND attachedTargetWindow_ = nullptr;
    std::unique_ptr<Gdiplus::Bitmap> cursorAsset_;
    POINT target_ = {};
    double currentX_ = 0;
    double currentY_ = 0;
    std::chrono::steady_clock::time_point lastActivity_ = std::chrono::steady_clock::now();
    std::chrono::steady_clock::time_point wobbleStartedAt_ = std::chrono::steady_clock::now();
};

static AgentCursorOverlay* gAgentCursorOverlay = nullptr;

static std::string readUtf8File(const std::wstring& path) {
    HANDLE file = CreateFileW(
        path.c_str(),
        GENERIC_READ,
        FILE_SHARE_READ,
        nullptr,
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL,
        nullptr);
    if (file == INVALID_HANDLE_VALUE) return "";
    std::string contents;
    char chunk[8192];
    DWORD read = 0;
    while (ReadFile(file, chunk, (DWORD)sizeof(chunk), &read, nullptr) && read > 0) {
        contents.append(chunk, read);
    }
    CloseHandle(file);
    return contents;
}

static std::string appInstructionsFor(const std::wstring& processName) {
    wchar_t directory[32768] = {};
    DWORD length = GetEnvironmentVariableW(
        L"STELLA_COMPUTER_APP_INSTRUCTIONS_DIR",
        directory,
        (DWORD)(sizeof(directory) / sizeof(directory[0])));
    if (length == 0 || length >= sizeof(directory) / sizeof(directory[0])) return "";

    std::wstring safeName = processName;
    size_t slash = safeName.find_last_of(L"\\/");
    if (slash != std::wstring::npos) safeName = safeName.substr(slash + 1);
    std::vector<std::wstring> candidates = {safeName + L".md"};
    size_t dot = safeName.find_last_of(L'.');
    if (dot != std::wstring::npos) candidates.push_back(safeName.substr(0, dot) + L".md");
    for (const std::wstring& candidate : candidates) {
        std::wstring path = directory;
        if (!path.empty() && path.back() != L'\\' && path.back() != L'/') path += L'\\';
        std::string contents = readUtf8File(path + candidate);
        if (!contents.empty()) return contents;
    }
    return "";
}

static std::wstring lowerW(std::wstring value) {
    std::transform(value.begin(), value.end(), value.begin(), towlower);
    return value;
}

static std::wstring getWindowText(HWND hwnd) {
    int len = GetWindowTextLengthW(hwnd);
    if (len <= 0) return L"";
    std::wstring text(len + 1, L'\0');
    GetWindowTextW(hwnd, &text[0], len + 1);
    text.resize(wcslen(text.c_str()));
    return text;
}

static std::wstring baseNameFromPath(const std::wstring& path) {
    size_t slash = path.find_last_of(L"\\/");
    std::wstring name = slash == std::wstring::npos ? path : path.substr(slash + 1);
    if (name.size() > 4 && lowerW(name.substr(name.size() - 4)) == L".exe") {
        name.resize(name.size() - 4);
    }
    return name;
}

static std::wstring processNameForPid(DWORD pid) {
    std::wstring fallback;
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot != INVALID_HANDLE_VALUE) {
        PROCESSENTRY32W entry = {};
        entry.dwSize = sizeof(entry);
        if (Process32FirstW(snapshot, &entry)) {
            do {
                if (entry.th32ProcessID == pid) {
                    fallback = baseNameFromPath(entry.szExeFile);
                    break;
                }
            } while (Process32NextW(snapshot, &entry));
        }
        CloseHandle(snapshot);
    }

    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (process) {
        wchar_t path[MAX_PATH * 4] = {};
        DWORD size = (DWORD)(sizeof(path) / sizeof(path[0]));
        if (QueryFullProcessImageNameW(process, 0, path, &size)) {
            fallback = baseNameFromPath(path);
        }
        CloseHandle(process);
    }
    return fallback.empty() ? L"unknown" : fallback;
}

static long long hwndValue(HWND hwnd) {
    return (long long)(uintptr_t)hwnd;
}

static HWND hwndFromValue(long long value) {
    return (HWND)(uintptr_t)value;
}

static long long parseHwndTarget(const std::wstring& query) {
    std::wstring lower = lowerW(query);
    const std::wstring prefix = L"hwnd:";
    if (lower.rfind(prefix, 0) != 0) return 0;
    wchar_t* end = nullptr;
    unsigned long long value = wcstoull(lower.c_str() + prefix.size(), &end, 10);
    return value > 0 ? (long long)value : 0;
}

static std::wstring classNameForWindow(HWND hwnd);

static DWORD integrityRidForProcess(DWORD pid) {
    HANDLE process = pid == GetCurrentProcessId()
        ? GetCurrentProcess()
        : OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) return 0;

    HANDLE token = NULL;
    DWORD rid = 0;
    if (OpenProcessToken(process, TOKEN_QUERY, &token)) {
        DWORD bytes = 0;
        GetTokenInformation(token, TokenIntegrityLevel, NULL, 0, &bytes);
        if (bytes > 0) {
            std::vector<BYTE> buffer(bytes);
            if (GetTokenInformation(token, TokenIntegrityLevel, buffer.data(), bytes, &bytes)) {
                TOKEN_MANDATORY_LABEL* label = reinterpret_cast<TOKEN_MANDATORY_LABEL*>(buffer.data());
                DWORD count = *GetSidSubAuthorityCount(label->Label.Sid);
                rid = *GetSidSubAuthority(label->Label.Sid, count - 1);
            }
        }
        CloseHandle(token);
    }
    if (pid != GetCurrentProcessId()) CloseHandle(process);
    return rid;
}

static std::string integrityName(DWORD rid) {
    if (rid == 0) return "unknown";
    if (rid < SECURITY_MANDATORY_MEDIUM_RID) return "low";
    if (rid < SECURITY_MANDATORY_HIGH_RID) return "medium";
    if (rid < SECURITY_MANDATORY_SYSTEM_RID) return "high";
    return "system";
}

static void ensureCanPostMessages(DWORD targetPid) {
    DWORD currentRid = integrityRidForProcess(GetCurrentProcessId());
    DWORD targetRid = integrityRidForProcess(targetPid);
    if (currentRid != 0 && targetRid != 0 && targetRid > currentRid) {
        throw std::runtime_error(
            "Windows blocked background input because the target app is running at a higher integrity level (" +
            integrityName(targetRid) + ") than Stella (" + integrityName(currentRid) + "). Run the target normally or use a matching-integrity Stella helper."
        );
    }
}

static void appendWindowProcess(std::vector<WindowProcess>& windows, const WindowProcess& item) {
    if (!item.hwnd || !IsWindow(item.hwnd) || item.pid == 0) return;
    for (WindowProcess& existing : windows) {
        if (existing.hwnd == item.hwnd) {
            if (existing.title.empty()) existing.title = item.title;
            if (existing.processName == L"unknown" && item.processName != L"unknown") existing.processName = item.processName;
            return;
        }
    }
    windows.push_back(item);
}

static BOOL CALLBACK enumWindowsProc(HWND hwnd, LPARAM lParam) {
    if (!IsWindowVisible(hwnd)) return TRUE;
    RECT rect = {};
    if (!GetWindowRect(hwnd, &rect) || rect.right <= rect.left || rect.bottom <= rect.top) return TRUE;
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    if (pid == 0) return TRUE;
    auto* out = reinterpret_cast<std::vector<WindowProcess>*>(lParam);
    WindowProcess item;
    item.hwnd = hwnd;
    item.pid = pid;
    item.title = getWindowText(hwnd);
    item.processName = processNameForPid(pid);
    appendWindowProcess(*out, item);
    return TRUE;
}

static void appendUiaWindowElement(IUIAutomationElement* element, std::vector<WindowProcess>& windows) {
    if (!element) return;
    UIA_HWND native = NULL;
    if (FAILED(element->get_CurrentNativeWindowHandle(&native)) || native == 0) return;
    HWND hwnd = (HWND)(intptr_t)native;
    if (!IsWindow(hwnd) || !IsWindowVisible(hwnd)) return;
    RECT rect = {};
    if (!GetWindowRect(hwnd, &rect) || rect.right <= rect.left || rect.bottom <= rect.top) return;
    int elementPid = 0;
    DWORD pid = 0;
    if (SUCCEEDED(element->get_CurrentProcessId(&elementPid)) && elementPid > 0) pid = (DWORD)elementPid;
    if (pid == 0) GetWindowThreadProcessId(hwnd, &pid);
    if (pid == 0) return;
    WindowProcess item;
    item.hwnd = hwnd;
    item.pid = pid;
    BSTR name = nullptr;
    if (SUCCEEDED(element->get_CurrentName(&name))) item.title = bstrToWstring(name);
    if (name) SysFreeString(name);
    if (item.title.empty()) item.title = getWindowText(hwnd);
    item.processName = processNameForPid(pid);
    appendWindowProcess(windows, item);
}

static void appendUiaWindows(IUIAutomation* uia, std::vector<WindowProcess>& windows) {
    if (!uia) return;
    IUIAutomationElement* root = nullptr;
    if (FAILED(uia->GetRootElement(&root)) || !root) return;
    VARIANT controlType;
    VariantInit(&controlType);
    controlType.vt = VT_I4;
    controlType.lVal = UIA_WindowControlTypeId;
    IUIAutomationCondition* condition = nullptr;
    IUIAutomationElementArray* elements = nullptr;
    if (SUCCEEDED(uia->CreatePropertyCondition(UIA_ControlTypePropertyId, controlType, &condition)) &&
        SUCCEEDED(root->FindAll(TreeScope_Children, condition, &elements)) && elements) {
        int length = 0;
        elements->get_Length(&length);
        for (int i = 0; i < length; i++) {
            IUIAutomationElement* element = nullptr;
            if (SUCCEEDED(elements->GetElement(i, &element)) && element) {
                appendUiaWindowElement(element, windows);
            }
            safeRelease(element);
        }
    }
    safeRelease(elements);
    safeRelease(condition);
    safeRelease(root);
}

static std::vector<WindowProcess> listWindowProcesses(IUIAutomation* uia = nullptr) {
    std::vector<WindowProcess> windows;
    EnumWindows(enumWindowsProc, reinterpret_cast<LPARAM>(&windows));
    appendUiaWindows(uia, windows);
    return windows;
}

static WindowProcess windowProcessFromHwnd(HWND hwnd) {
    if (!hwnd || !IsWindow(hwnd)) {
        throw std::runtime_error("windowNotFound");
    }
    RECT rect = {};
    if (!GetWindowRect(hwnd, &rect) || rect.right <= rect.left || rect.bottom <= rect.top) {
        throw std::runtime_error("windowNotFound");
    }
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    if (pid == 0) throw std::runtime_error("windowNotFound");
    WindowProcess item;
    item.hwnd = hwnd;
    item.pid = pid;
    item.title = getWindowText(hwnd);
    item.processName = processNameForPid(pid);
    return item;
}

static WindowProcess resolveApp(IUIAutomation* uia, const std::wstring& query, long long windowId = 0) {
    if (windowId > 0) return windowProcessFromHwnd(hwndFromValue(windowId));
    long long targetHwnd = parseHwndTarget(query);
    if (targetHwnd > 0) return windowProcessFromHwnd(hwndFromValue(targetHwnd));

    std::wstring normalized = query;
    std::wstring processQuery = normalized;
    if (processQuery.size() > 4 && lowerW(processQuery.substr(processQuery.size() - 4)) == L".exe") {
        processQuery.resize(processQuery.size() - 4);
    }
    std::wstring lowerQuery = lowerW(normalized);
    std::wstring lowerProcessQuery = lowerW(processQuery);
    DWORD pidQuery = (DWORD)_wtoi(normalized.c_str());

    std::vector<WindowProcess> windows = listWindowProcesses();
    for (int pass = 0; pass < 2; ++pass) {
        if (pass == 1) appendUiaWindows(uia, windows);
        for (const auto& win : windows) {
            if (pidQuery > 0 && win.pid == pidQuery) return win;
        }
        for (const auto& win : windows) {
            std::wstring name = lowerW(win.processName);
            std::wstring title = lowerW(win.title);
            if (name == lowerProcessQuery || name + L".exe" == lowerQuery || title == lowerQuery ||
                (!lowerQuery.empty() && title.find(lowerQuery) != std::wstring::npos)) {
                return win;
            }
        }
    }

    if (envFlag("STELLA_COMPUTER_WINDOWS_ALLOW_APP_LAUNCH")) {
        HWND previousForeground = GetForegroundWindow();
        SHELLEXECUTEINFOW info = {};
        info.cbSize = sizeof(info);
        info.fMask = SEE_MASK_NOCLOSEPROCESS;
        info.lpFile = normalized.c_str();
        info.nShow = SW_SHOWNOACTIVATE;
        if (ShellExecuteExW(&info) && info.hProcess) {
            DWORD launchedPid = GetProcessId(info.hProcess);
            for (int i = 0; i < 125; i++) {
                Sleep(40);
                for (const auto& win : listWindowProcesses(uia)) {
                    if (win.pid == launchedPid) {
                        HWND currentForeground = GetForegroundWindow();
                        if (previousForeground && currentForeground && previousForeground != currentForeground && IsWindow(previousForeground)) {
                            SetForegroundWindow(previousForeground);
                        }
                        CloseHandle(info.hProcess);
                        return win;
                    }
                }
            }
            CloseHandle(info.hProcess);
        }
        HWND currentForeground = GetForegroundWindow();
        if (previousForeground && currentForeground && previousForeground != currentForeground && IsWindow(previousForeground)) {
            SetForegroundWindow(previousForeground);
        }
    }

    throw std::runtime_error("appNotFound(\"" + toUtf8(query) + "\")");
}

static WindowProcess launchApp(IUIAutomation* uia, const std::wstring& query, bool startMinimized) {
    HWND previousForeground = GetForegroundWindow();
    std::set<long long> existingWindows;
    for (const auto& win : listWindowProcesses(uia)) {
        existingWindows.insert(hwndValue(win.hwnd));
    }
    SHELLEXECUTEINFOW info = {};
    info.cbSize = sizeof(info);
    info.fMask = SEE_MASK_NOCLOSEPROCESS;
    info.lpFile = query.c_str();
    info.nShow = startMinimized ? SW_SHOWMINNOACTIVE : SW_SHOWNOACTIVATE;
    DWORD launchedPid = 0;
    bool launchedOk = !!ShellExecuteExW(&info);
    if (launchedOk && info.hProcess) {
        launchedPid = GetProcessId(info.hProcess);
    }
    if (!launchedOk) {
        IApplicationActivationManager* activation = nullptr;
        HRESULT hr = CoCreateInstance(
            CLSID_ApplicationActivationManager,
            NULL,
            CLSCTX_INPROC_SERVER,
            IID_PPV_ARGS(&activation)
        );
        if (SUCCEEDED(hr) && activation) {
            hr = activation->ActivateApplication(query.c_str(), nullptr, AO_NONE, &launchedPid);
            activation->Release();
            launchedOk = SUCCEEDED(hr);
        }
    }
    if (!launchedOk) {
        throw std::runtime_error("launchFailed(\"" + toUtf8(query) + "\")");
    }

    WindowProcess launched;
    for (int i = 0; i < 250 && !launched.hwnd; i++) {
        Sleep(40);
        std::vector<WindowProcess> windows = listWindowProcesses(uia);
        for (const auto& win : windows) {
            if (launchedPid > 0 && win.pid == launchedPid) {
                launched = win;
                break;
            }
        }
        if (!launched.hwnd) {
            std::wstring lowerQuery = lowerW(query);
            for (const auto& win : windows) {
                std::wstring name = lowerW(win.processName);
                std::wstring title = lowerW(win.title);
                if (name == lowerQuery || name + L".exe" == lowerQuery ||
                    (!lowerQuery.empty() && title.find(lowerQuery) != std::wstring::npos)) {
                    launched = win;
                    break;
                }
            }
        }
        if (!launched.hwnd) {
            for (const auto& win : windows) {
                if (!existingWindows.count(hwndValue(win.hwnd))) {
                    launched = win;
                    break;
                }
            }
        }
    }
    if (info.hProcess) CloseHandle(info.hProcess);
    if (previousForeground && IsWindow(previousForeground) && GetForegroundWindow() != previousForeground) {
        SetForegroundWindow(previousForeground);
    }
    if (!launched.hwnd) {
        throw std::runtime_error("launchWindowNotFound(\"" + toUtf8(query) + "\")");
    }
    if (startMinimized) {
        ShowWindow(launched.hwnd, SW_SHOWMINNOACTIVE);
        ShowWindow(launched.hwnd, SW_MINIMIZE);
    }
    return launched;
}

static Frame frameFromRect(const RECT& rect) {
    Frame frame;
    frame.present = true;
    frame.x = rect.left;
    frame.y = rect.top;
    frame.width = rect.right - rect.left;
    frame.height = rect.bottom - rect.top;
    if (frame.width < 0 || frame.height < 0) frame.present = false;
    return frame;
}

static Frame windowBounds(HWND hwnd, IUIAutomationElement* element) {
    RECT rect = {};
    if (hwnd && SUCCEEDED(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &rect, sizeof(rect))) &&
        rect.right > rect.left && rect.bottom > rect.top) {
        return frameFromRect(rect);
    }
    if (hwnd && GetWindowRect(hwnd, &rect)) {
        return frameFromRect(rect);
    }
    if (element) {
        HRESULT hr = element->get_CurrentBoundingRectangle(&rect);
        if (SUCCEEDED(hr)) return frameFromRect(rect);
    }
    return {};
}

static bool sameFrame(const Frame& a, const Frame& b) {
    return a.present && b.present && a.x == b.x && a.y == b.y && a.width == b.width && a.height == b.height;
}

static HWND popupOwner(HWND hwnd) {
    HWND owner = GetWindow(hwnd, GW_OWNER);
    if (!owner && classNameForWindow(hwnd) == L"#32768") {
        GUITHREADINFO info = {sizeof(info)};
        if (GetGUIThreadInfo(GetWindowThreadProcessId(hwnd, nullptr), &info)) owner = info.hwndMenuOwner;
    }
    return owner ? GetAncestor(owner, GA_ROOT) : nullptr;
}

struct PopupLayout {
    HWND root;
    DWORD pid;
    std::string key;
    std::vector<std::pair<HWND, RECT>> windows;

    void add(HWND hwnd) {
        DWORD pidNow = 0;
        GetWindowThreadProcessId(hwnd, &pidNow);
        if (pidNow != pid || !IsWindowVisible(hwnd) || IsIconic(hwnd)) return;
        DWORD cloaked = 0;
        RECT rect = {};
        if ((SUCCEEDED(DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && cloaked) ||
            !GetWindowRect(hwnd, &rect) || IsRectEmpty(&rect)) return;
        for (const auto& window : windows) if (window.first == hwnd) return;
        windows.emplace_back(hwnd, rect);
        key += ";" + std::to_string(hwndValue(hwnd)) + ":" + std::to_string(rect.left) + "," +
               std::to_string(rect.top) + "," + std::to_string(rect.right) + "," + std::to_string(rect.bottom);
    }

    static BOOL CALLBACK combo(HWND hwnd, LPARAM context) {
        // A ComboLBox is a desktop child, not an owned top-level window.
        if (classNameForWindow(hwnd) != L"ComboBox") return TRUE;
        COMBOBOXINFO info = {sizeof(info)};
        if (GetComboBoxInfo(hwnd, &info) && info.hwndList && !IsChild(hwnd, info.hwndList)) {
            reinterpret_cast<PopupLayout*>(context)->add(info.hwndList);
        }
        return TRUE;
    }

    static BOOL CALLBACK visit(HWND hwnd, LPARAM context) {
        auto& layout = *reinterpret_cast<PopupLayout*>(context);
        if (hwnd == layout.root) return FALSE;
        DWORD pid = 0;
        GetWindowThreadProcessId(hwnd, &pid);
        if (pid != layout.pid || !IsWindowVisible(hwnd) || IsIconic(hwnd) ||
            (GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & WS_EX_TRANSPARENT)) return TRUE;
        HWND owner = popupOwner(hwnd);
        for (int i = 0; owner && owner != layout.root && i < 8; ++i) owner = popupOwner(owner);
        if (owner != layout.root || lowerW(classNameForWindow(hwnd)) == L"tooltips_class32") return TRUE;
        layout.add(hwnd);
        return TRUE;
    }

    explicit PopupLayout(const WindowProcess& target) : root(target.hwnd), pid(target.pid) {
        key = std::to_string(hwndValue(popupOwner(root))) + ":" + toUtf8(classNameForWindow(root)) +
              ":" + std::to_string(GetDpiForWindow(root));
        EnumWindows(visit, reinterpret_cast<LPARAM>(this));
        EnumChildWindows(root, combo, reinterpret_cast<LPARAM>(this));
    }

    void describe(Snapshot& snapshot) const {
        if (windows.empty()) return;
        std::vector<std::string> labels = {"Separate popups (front first). Observe and act with each popup's window_id, not the underlying window:"};
        for (const auto& item : windows) {
            HWND hwnd = item.first;
            const RECT& r = item.second;
            labels.push_back("Popup window_id=" + std::to_string(hwndValue(hwnd)) + " " + toUtf8(classNameForWindow(hwnd)) +
                " " + jsonString(toUtf8(getWindowText(hwnd).substr(0, 100))) + " at (" +
                std::to_string(r.left - (int)snapshot.windowBounds.x) + "," + std::to_string(r.top - (int)snapshot.windowBounds.y) +
                ") " + std::to_string(r.right - r.left) + "x" + std::to_string(r.bottom - r.top) + " window pixels");
            if (labels.size() > 8) break;
        }
        snapshot.treeLines.insert(snapshot.treeLines.begin(), labels.begin(), labels.end());
    }
};

static std::vector<int> runtimeIdVector(SAFEARRAY* runtime) {
    std::vector<int> values;
    if (!runtime) return values;
    LONG lower = 0, upper = -1;
    SafeArrayGetLBound(runtime, 1, &lower);
    SafeArrayGetUBound(runtime, 1, &upper);
    for (LONG i = lower; i <= upper; i++) {
        int value = 0;
        if (SUCCEEDED(SafeArrayGetElement(runtime, &i, &value))) values.push_back(value);
    }
    return values;
}

static std::vector<int> getRuntimeId(IUIAutomationElement* element) {
    SAFEARRAY* runtime = nullptr;
    std::vector<int> values;
    if (element && SUCCEEDED(element->GetRuntimeId(&runtime))) {
        values = runtimeIdVector(runtime);
    }
    if (runtime) SafeArrayDestroy(runtime);
    return values;
}

static std::wstring getBstrProperty(HRESULT (IUIAutomationElement::*getter)(BSTR*), IUIAutomationElement* element) {
    BSTR bstr = nullptr;
    std::wstring out;
    if (element && SUCCEEDED((element->*getter)(&bstr))) {
        out = bstrToWstring(bstr);
    }
    if (bstr) SysFreeString(bstr);
    return out;
}

static std::wstring controlTypeName(CONTROLTYPEID id) {
    switch (id) {
    case UIA_ButtonControlTypeId: return L"ControlType.Button";
    case UIA_CalendarControlTypeId: return L"ControlType.Calendar";
    case UIA_CheckBoxControlTypeId: return L"ControlType.CheckBox";
    case UIA_ComboBoxControlTypeId: return L"ControlType.ComboBox";
    case UIA_EditControlTypeId: return L"ControlType.Edit";
    case UIA_HyperlinkControlTypeId: return L"ControlType.Hyperlink";
    case UIA_ImageControlTypeId: return L"ControlType.Image";
    case UIA_ListItemControlTypeId: return L"ControlType.ListItem";
    case UIA_ListControlTypeId: return L"ControlType.List";
    case UIA_MenuControlTypeId: return L"ControlType.Menu";
    case UIA_MenuBarControlTypeId: return L"ControlType.MenuBar";
    case UIA_MenuItemControlTypeId: return L"ControlType.MenuItem";
    case UIA_ProgressBarControlTypeId: return L"ControlType.ProgressBar";
    case UIA_RadioButtonControlTypeId: return L"ControlType.RadioButton";
    case UIA_ScrollBarControlTypeId: return L"ControlType.ScrollBar";
    case UIA_SliderControlTypeId: return L"ControlType.Slider";
    case UIA_SpinnerControlTypeId: return L"ControlType.Spinner";
    case UIA_StatusBarControlTypeId: return L"ControlType.StatusBar";
    case UIA_TabControlTypeId: return L"ControlType.Tab";
    case UIA_TabItemControlTypeId: return L"ControlType.TabItem";
    case UIA_TextControlTypeId: return L"ControlType.Text";
    case UIA_ToolBarControlTypeId: return L"ControlType.ToolBar";
    case UIA_ToolTipControlTypeId: return L"ControlType.ToolTip";
    case UIA_TreeControlTypeId: return L"ControlType.Tree";
    case UIA_TreeItemControlTypeId: return L"ControlType.TreeItem";
    case UIA_CustomControlTypeId: return L"ControlType.Custom";
    case UIA_GroupControlTypeId: return L"ControlType.Group";
    case UIA_ThumbControlTypeId: return L"ControlType.Thumb";
    case UIA_DataGridControlTypeId: return L"ControlType.DataGrid";
    case UIA_DataItemControlTypeId: return L"ControlType.DataItem";
    case UIA_DocumentControlTypeId: return L"ControlType.Document";
    case UIA_SplitButtonControlTypeId: return L"ControlType.SplitButton";
    case UIA_WindowControlTypeId: return L"ControlType.Window";
    case UIA_PaneControlTypeId: return L"ControlType.Pane";
    case UIA_HeaderControlTypeId: return L"ControlType.Header";
    case UIA_HeaderItemControlTypeId: return L"ControlType.HeaderItem";
    case UIA_TableControlTypeId: return L"ControlType.Table";
    case UIA_TitleBarControlTypeId: return L"ControlType.TitleBar";
    case UIA_SeparatorControlTypeId: return L"ControlType.Separator";
    default: return L"ControlType." + std::to_wstring(id);
    }
}

template <typename T>
static T* getPattern(IUIAutomationElement* element, PATTERNID patternId) {
    if (!element) return nullptr;
    T* pattern = nullptr;
    HRESULT hr = element->GetCurrentPatternAs(patternId, __uuidof(T), reinterpret_cast<void**>(&pattern));
    return SUCCEEDED(hr) ? pattern : nullptr;
}

static std::wstring getElementValue(IUIAutomationElement* element) {
    IUIAutomationValuePattern* value = getPattern<IUIAutomationValuePattern>(element, UIA_ValuePatternId);
    std::wstring out;
    if (value) {
        BSTR bstr = nullptr;
        if (SUCCEEDED(value->get_CurrentValue(&bstr))) out = bstrToWstring(bstr);
        if (bstr) SysFreeString(bstr);
        value->Release();
    }
    if (out.size() > 500) out.resize(500);
    return out;
}

static std::vector<std::string> getPatternNames(IUIAutomationElement* element) {
    std::vector<std::string> names;
    if (!element) return names;
    IUIAutomationInvokePattern* invoke = getPattern<IUIAutomationInvokePattern>(element, UIA_InvokePatternId);
    if (invoke) {
        names.push_back("Invoke");
        invoke->Release();
    }
    IUIAutomationTogglePattern* toggle = getPattern<IUIAutomationTogglePattern>(element, UIA_TogglePatternId);
    if (toggle) {
        names.push_back("Toggle");
        toggle->Release();
    }
    IUIAutomationSelectionItemPattern* selection = getPattern<IUIAutomationSelectionItemPattern>(element, UIA_SelectionItemPatternId);
    if (selection) {
        names.push_back("Select");
        selection->Release();
    }
    IUIAutomationExpandCollapsePattern* expand = getPattern<IUIAutomationExpandCollapsePattern>(element, UIA_ExpandCollapsePatternId);
    if (expand) {
        ExpandCollapseState state = ExpandCollapseState_LeafNode;
        if (SUCCEEDED(expand->get_CurrentExpandCollapseState(&state))) {
            if (state == ExpandCollapseState_Expanded) names.push_back("Collapse");
            else if (state == ExpandCollapseState_Collapsed) names.push_back("Expand");
            else {
                names.push_back("Expand");
                names.push_back("Collapse");
            }
        } else {
            names.push_back("Expand");
            names.push_back("Collapse");
        }
        expand->Release();
    }
    IUIAutomationScrollItemPattern* scrollItem = getPattern<IUIAutomationScrollItemPattern>(element, UIA_ScrollItemPatternId);
    if (scrollItem) {
        names.push_back("ScrollIntoView");
        scrollItem->Release();
    }
    IUIAutomationScrollPattern* scroll = getPattern<IUIAutomationScrollPattern>(element, UIA_ScrollPatternId);
    if (scroll) {
        names.push_back("Scroll");
        scroll->Release();
    }
    IUIAutomationValuePattern* value = getPattern<IUIAutomationValuePattern>(element, UIA_ValuePatternId);
    if (value) {
        names.push_back("SetValue");
        value->Release();
    }
    std::sort(names.begin(), names.end());
    names.erase(std::unique(names.begin(), names.end()), names.end());
    return names;
}

static ElementRecord elementRecord(IUIAutomationElement* element, int index, const Frame& windowFrame) {
    ElementRecord record;
    record.index = index;
    record.runtimeId = getRuntimeId(element);
    record.automationId = getBstrProperty(&IUIAutomationElement::get_CurrentAutomationId, element);
    record.name = getBstrProperty(&IUIAutomationElement::get_CurrentName, element);
    record.localizedControlType = getBstrProperty(&IUIAutomationElement::get_CurrentLocalizedControlType, element);
    record.className = getBstrProperty(&IUIAutomationElement::get_CurrentClassName, element);
    record.value = getElementValue(element);
    CONTROLTYPEID ctid = 0;
    if (SUCCEEDED(element->get_CurrentControlType(&ctid))) record.controlType = controlTypeName(ctid);
    UIA_HWND handle = NULL;
    if (SUCCEEDED(element->get_CurrentNativeWindowHandle(&handle))) {
        record.nativeWindowHandle = (long long)(intptr_t)handle;
    }
    RECT rect = {};
    if (SUCCEEDED(element->get_CurrentBoundingRectangle(&rect))) {
        Frame absolute = frameFromRect(rect);
        if (absolute.present) {
            record.frame = absolute;
            if (windowFrame.present) {
                record.frame.x -= windowFrame.x;
                record.frame.y -= windowFrame.y;
            }
        }
    }
    record.actions = getPatternNames(element);
    return record;
}

static std::wstring elementTitle(const ElementRecord& record) {
    if (!record.name.empty()) return record.name;
    if (!record.automationId.empty()) return L"ID: " + record.automationId;
    return L"";
}

static std::string frameJson(const Frame& frame) {
    if (!frame.present) return "null";
    std::ostringstream out;
    out << "{\"x\":" << frame.x << ",\"y\":" << frame.y << ",\"width\":" << frame.width
        << ",\"height\":" << frame.height << "}";
    return out.str();
}

static const size_t MAX_TREE_ELEMENTS = 3000;
static const int MAX_TREE_DEPTH = 24;

static std::string runtimeIdKey(const std::vector<int>& runtimeId) {
    std::ostringstream key;
    for (int value : runtimeId) key << value << ".";
    return key.str();
}

static void appendTreeLine(const ElementRecord& record, int depth, std::vector<std::string>& lines) {
    std::wstring role = !record.localizedControlType.empty() ? record.localizedControlType : record.controlType;
    std::wstring title = elementTitle(record);
    std::string line((depth + 1), '\t');
    line += std::to_string(record.index) + " " + toUtf8(role) + " " + toUtf8(title);
    if (!record.value.empty() && record.value != title) {
        std::string value = toUtf8(record.value);
        std::replace(value.begin(), value.end(), '\r', ' ');
        std::replace(value.begin(), value.end(), '\n', ' ');
        line += " Value: " + value;
    }
    if (!record.actions.empty()) {
        line += " Secondary Actions: ";
        for (size_t i = 0; i < record.actions.size(); i++) {
            if (i) line += ", ";
            line += record.actions[i];
        }
    }
    if (record.frame.present) {
        line += " Frame: {x: " + std::to_string((int)std::round(record.frame.x)) +
            ", y: " + std::to_string((int)std::round(record.frame.y)) +
            ", width: " + std::to_string((int)std::round(record.frame.width)) +
            ", height: " + std::to_string((int)std::round(record.frame.height)) + "}";
    }
    lines.push_back(line);
}

static bool isUiaLeafControlType(CONTROLTYPEID ctid) {
    return ctid == UIA_SeparatorControlTypeId ||
           ctid == UIA_ThumbControlTypeId ||
           ctid == UIA_ProgressBarControlTypeId;
}

static bool getCachedBoolProp(IUIAutomationElement* element, PROPERTYID propId) {
    VARIANT var;
    VariantInit(&var);
    bool result = false;
    if (SUCCEEDED(element->GetCachedPropertyValue(propId, &var)) && var.vt == VT_BOOL) {
        result = (var.boolVal != VARIANT_FALSE);
    }
    VariantClear(&var);
    return result;
}

static std::vector<int> getCachedRuntimeId(IUIAutomationElement* element) {
    std::vector<int> result;
    VARIANT var;
    VariantInit(&var);
    if (SUCCEEDED(element->GetCachedPropertyValue(UIA_RuntimeIdPropertyId, &var)) &&
        var.vt == (VT_ARRAY | VT_I4) && var.parray) {
        LONG lower = 0, upper = -1;
        if (SUCCEEDED(SafeArrayGetLBound(var.parray, 1, &lower)) &&
            SUCCEEDED(SafeArrayGetUBound(var.parray, 1, &upper))) {
            for (LONG i = lower; i <= upper; i++) {
                int value = 0;
                if (SUCCEEDED(SafeArrayGetElement(var.parray, &i, &value))) {
                    result.push_back(value);
                }
            }
        }
    }
    VariantClear(&var);
    return result;
}

static IUIAutomationCacheRequest* createTreeCacheRequest(IUIAutomation* uia) {
    if (!uia) return nullptr;
    IUIAutomationCacheRequest* req = nullptr;
    if (FAILED(uia->CreateCacheRequest(&req)) || !req) return nullptr;
    req->put_TreeScope(TreeScope_Element);
    const PROPERTYID props[] = {
        UIA_RuntimeIdPropertyId,
        UIA_AutomationIdPropertyId,
        UIA_NamePropertyId,
        UIA_LocalizedControlTypePropertyId,
        UIA_ClassNamePropertyId,
        UIA_ControlTypePropertyId,
        UIA_NativeWindowHandlePropertyId,
        UIA_BoundingRectanglePropertyId,
        UIA_IsInvokePatternAvailablePropertyId,
        UIA_IsTogglePatternAvailablePropertyId,
        UIA_IsSelectionItemPatternAvailablePropertyId,
        UIA_IsExpandCollapsePatternAvailablePropertyId,
        UIA_IsScrollItemPatternAvailablePropertyId,
        UIA_IsScrollPatternAvailablePropertyId,
        UIA_IsValuePatternAvailablePropertyId,
        UIA_ValueValuePropertyId,
        UIA_ExpandCollapseExpandCollapseStatePropertyId,
    };
    for (PROPERTYID prop : props) {
        if (FAILED(req->AddProperty(prop))) {
            req->Release();
            return nullptr;
        }
    }
    return req;
}

static ElementRecord cachedElementRecord(IUIAutomationElement* element, int index, const Frame& windowFrame,
                                         const std::vector<int>& runtimeId, CONTROLTYPEID* ctidOut,
                                         UIA_HWND* nativeOut) {
    ElementRecord record;
    record.index = index;
    record.runtimeId = runtimeId;
    record.automationId = getBstrProperty(&IUIAutomationElement::get_CachedAutomationId, element);
    record.name = getBstrProperty(&IUIAutomationElement::get_CachedName, element);
    record.localizedControlType = getBstrProperty(&IUIAutomationElement::get_CachedLocalizedControlType, element);
    record.className = getBstrProperty(&IUIAutomationElement::get_CachedClassName, element);

    CONTROLTYPEID ctid = 0;
    if (SUCCEEDED(element->get_CachedControlType(&ctid))) record.controlType = controlTypeName(ctid);
    if (ctidOut) *ctidOut = ctid;

    UIA_HWND handle = NULL;
    if (SUCCEEDED(element->get_CachedNativeWindowHandle(&handle))) {
        record.nativeWindowHandle = (long long)(intptr_t)handle;
    }
    if (nativeOut) *nativeOut = handle;

    RECT rect = {};
    if (SUCCEEDED(element->get_CachedBoundingRectangle(&rect))) {
        Frame absolute = frameFromRect(rect);
        if (absolute.present) {
            record.frame = absolute;
            if (windowFrame.present) {
                record.frame.x -= windowFrame.x;
                record.frame.y -= windowFrame.y;
            }
        }
    }

    if (getCachedBoolProp(element, UIA_IsValuePatternAvailablePropertyId)) {
        VARIANT var;
        VariantInit(&var);
        if (SUCCEEDED(element->GetCachedPropertyValue(UIA_ValueValuePropertyId, &var)) &&
            var.vt == VT_BSTR && var.bstrVal) {
            record.value = bstrToWstring(var.bstrVal);
            if (record.value.size() > 500) record.value.resize(500);
        }
        VariantClear(&var);
        record.actions.push_back("SetValue");
    }
    if (getCachedBoolProp(element, UIA_IsInvokePatternAvailablePropertyId)) record.actions.push_back("Invoke");
    if (getCachedBoolProp(element, UIA_IsTogglePatternAvailablePropertyId)) record.actions.push_back("Toggle");
    if (getCachedBoolProp(element, UIA_IsSelectionItemPatternAvailablePropertyId)) record.actions.push_back("Select");
    if (getCachedBoolProp(element, UIA_IsExpandCollapsePatternAvailablePropertyId)) {
        VARIANT var;
        VariantInit(&var);
        if (SUCCEEDED(element->GetCachedPropertyValue(UIA_ExpandCollapseExpandCollapseStatePropertyId, &var)) &&
            var.vt == VT_I4) {
            if (var.lVal == ExpandCollapseState_Expanded) record.actions.push_back("Collapse");
            else if (var.lVal == ExpandCollapseState_Collapsed) record.actions.push_back("Expand");
            else {
                record.actions.push_back("Expand");
                record.actions.push_back("Collapse");
            }
        } else {
            record.actions.push_back("Expand");
            record.actions.push_back("Collapse");
        }
        VariantClear(&var);
    }
    if (getCachedBoolProp(element, UIA_IsScrollItemPatternAvailablePropertyId)) record.actions.push_back("ScrollIntoView");
    if (getCachedBoolProp(element, UIA_IsScrollPatternAvailablePropertyId)) record.actions.push_back("Scroll");
    std::sort(record.actions.begin(), record.actions.end());
    record.actions.erase(std::unique(record.actions.begin(), record.actions.end()), record.actions.end());
    return record;
}

static void renderTreeVisit(IUIAutomation* uia, IUIAutomationElement* node, int depth, HWND root, const Frame& windowFrame,
                            std::set<std::string>& visited, std::vector<ElementRecord>& records,
                            std::vector<std::string>& lines,
                            std::map<std::string, IUIAutomationElement*>* liveElements = nullptr,
                            IUIAutomationCacheRequest* cacheRequest = nullptr,
                            IUIAutomationCondition* trueCondition = nullptr,
                            bool nodeCached = false) {
    if (!node || records.size() >= MAX_TREE_ELEMENTS || depth > MAX_TREE_DEPTH) return;

    IUIAutomationCacheRequest* ownedCache = nullptr;
    IUIAutomationCondition* ownedCondition = nullptr;
    IUIAutomationElement* updatedRoot = nullptr;
    if (depth == 0) {
        if (!trueCondition) {
            uia->CreateTrueCondition(&ownedCondition);
            trueCondition = ownedCondition;
        }
        if (!cacheRequest) {
            ownedCache = createTreeCacheRequest(uia);
            cacheRequest = ownedCache;
        }
        if (cacheRequest && !nodeCached &&
            SUCCEEDED(node->BuildUpdatedCache(cacheRequest, &updatedRoot)) && updatedRoot) {
            node = updatedRoot;
            nodeCached = true;
        }
    }

    UIA_HWND native = nullptr;
    bool hasNative = nodeCached
        ? SUCCEEDED(node->get_CachedNativeWindowHandle(&native))
        : SUCCEEDED(node->get_CurrentNativeWindowHandle(&native));
    if (depth > 0 && hasNative && native &&
        (HWND)native != root && !IsChild(root, (HWND)native)) {
        safeRelease(updatedRoot);
        safeRelease(ownedCache);
        safeRelease(ownedCondition);
        return;
    }

    std::vector<int> runtime = nodeCached ? getCachedRuntimeId(node) : getRuntimeId(node);
    std::string runtimeKey = runtimeIdKey(runtime);
    if (runtimeKey.empty()) runtimeKey = std::to_string((uintptr_t)node);
    if (!visited.insert(runtimeKey).second) {
        safeRelease(updatedRoot);
        safeRelease(ownedCache);
        safeRelease(ownedCondition);
        return;
    }

    int index = (int)records.size();
    CONTROLTYPEID ctid = 0;
    ElementRecord record = nodeCached
        ? cachedElementRecord(node, index, windowFrame, runtime, &ctid, &native)
        : elementRecord(node, index, windowFrame);
    if (!nodeCached) {
        node->get_CurrentControlType(&ctid);
    }
    records.push_back(record);
    appendTreeLine(record, depth, lines);
    if (liveElements && !runtimeKey.empty()) {
        node->AddRef();
        (*liveElements)[runtimeKey] = node;
    }

    if (!native && isUiaLeafControlType(ctid)) {
        safeRelease(updatedRoot);
        safeRelease(ownedCache);
        safeRelease(ownedCondition);
        return;
    }

    IUIAutomationElementArray* children = nullptr;
    bool childrenCached = false;
    if (trueCondition) {
        if (cacheRequest && SUCCEEDED(node->FindAllBuildCache(TreeScope_Children, trueCondition, cacheRequest, &children)) && children) {
            childrenCached = true;
        } else if (SUCCEEDED(node->FindAll(TreeScope_Children, trueCondition, &children)) && children) {
            childrenCached = false;
        }
    }
    if (children) {
        int length = 0;
        children->get_Length(&length);
        for (int i = 0; i < length; i++) {
            IUIAutomationElement* child = nullptr;
            if (SUCCEEDED(children->GetElement(i, &child))) {
                renderTreeVisit(uia, child, depth + 1, root, windowFrame, visited, records, lines, liveElements,
                                cacheRequest, trueCondition, childrenCached);
            }
            safeRelease(child);
        }
    }
    safeRelease(children);
    safeRelease(updatedRoot);
    safeRelease(ownedCache);
    safeRelease(ownedCondition);
}

static int pngEncoderClsid(CLSID* clsid) {
    UINT num = 0, size = 0;
    Gdiplus::GetImageEncodersSize(&num, &size);
    if (!size) return -1;
    std::vector<BYTE> buffer(size);
    Gdiplus::ImageCodecInfo* codecs = reinterpret_cast<Gdiplus::ImageCodecInfo*>(buffer.data());
    Gdiplus::GetImageEncoders(num, size, codecs);
    for (UINT i = 0; i < num; i++) {
        if (wcscmp(codecs[i].MimeType, L"image/png") == 0) {
            *clsid = codecs[i].Clsid;
            return (int)i;
        }
    }
    return -1;
}

static std::string base64Encode(const std::vector<BYTE>& bytes) {
    static const char* table = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    out.reserve(((bytes.size() + 2) / 3) * 4);
    for (size_t i = 0; i < bytes.size(); i += 3) {
        unsigned value = bytes[i] << 16;
        if (i + 1 < bytes.size()) value |= bytes[i + 1] << 8;
        if (i + 2 < bytes.size()) value |= bytes[i + 2];
        out.push_back(table[(value >> 18) & 63]);
        out.push_back(table[(value >> 12) & 63]);
        out.push_back(i + 1 < bytes.size() ? table[(value >> 6) & 63] : '=');
        out.push_back(i + 2 < bytes.size() ? table[value & 63] : '=');
    }
    return out;
}

static std::string encodeBitmapPngBase64(Gdiplus::Bitmap& gdipBitmap, int* widthOut = nullptr, int* heightOut = nullptr) {
    std::string out;
    UINT sourceWidth = gdipBitmap.GetWidth();
    UINT sourceHeight = gdipBitmap.GetHeight();
    UINT outputWidth = sourceWidth;
    UINT outputHeight = sourceHeight;
    std::unique_ptr<Gdiplus::Bitmap> scaled;
    int longEdge = (int)std::max(sourceWidth, sourceHeight);
    if (longEdge > screenshotLongEdgeCapPx) {
        double scale = (double)screenshotLongEdgeCapPx / (double)longEdge;
        outputWidth = (UINT)std::max(1.0, std::round(sourceWidth * scale));
        outputHeight = (UINT)std::max(1.0, std::round(sourceHeight * scale));
        scaled.reset(new Gdiplus::Bitmap(outputWidth, outputHeight, PixelFormat32bppARGB));
        Gdiplus::Graphics graphics(scaled.get());
        graphics.SetCompositingMode(Gdiplus::CompositingModeSourceCopy);
        graphics.SetInterpolationMode(Gdiplus::InterpolationModeHighQualityBicubic);
        graphics.SetPixelOffsetMode(Gdiplus::PixelOffsetModeHighQuality);
        graphics.DrawImage(&gdipBitmap, 0, 0, outputWidth, outputHeight);
    }
    Gdiplus::Bitmap* encodedBitmap = scaled ? scaled.get() : &gdipBitmap;
    CLSID clsid = {};
    IStream* stream = nullptr;
    if (pngEncoderClsid(&clsid) >= 0 && SUCCEEDED(CreateStreamOnHGlobal(NULL, TRUE, &stream))) {
        if (encodedBitmap->Save(stream, &clsid, NULL) == Gdiplus::Ok) {
            STATSTG stat = {};
            if (SUCCEEDED(stream->Stat(&stat, STATFLAG_NONAME))) {
                LARGE_INTEGER zero = {};
                stream->Seek(zero, STREAM_SEEK_SET, NULL);
                std::vector<BYTE> bytes((size_t)stat.cbSize.QuadPart);
                ULONG read = 0;
                if (SUCCEEDED(stream->Read(bytes.data(), (ULONG)bytes.size(), &read))) {
                    bytes.resize(read);
                    out = base64Encode(bytes);
                }
            }
        }
    }
    safeRelease(stream);
    if (!out.empty()) {
        if (widthOut) *widthOut = (int)outputWidth;
        if (heightOut) *heightOut = (int)outputHeight;
    }
    return out;
}

static bool sampledBitmapLooksBlack(HDC dc, int width, int height) {
    int sampleCount = 0;
    int visibleCount = 0;
    int xStep = std::max(1, width / 20);
    int yStep = std::max(1, height / 20);
    for (int y = 0; y < height; y += yStep) {
        for (int x = 0; x < width; x += xStep) {
            COLORREF pixel = GetPixel(dc, x, y);
            if (pixel == CLR_INVALID) continue;
            sampleCount++;
            int brightness = (int)GetRValue(pixel) + (int)GetGValue(pixel) + (int)GetBValue(pixel);
            if (brightness > 36) visibleCount++;
        }
    }
    return sampleCount > 0 && visibleCount == 0;
}

namespace window_capture {
using Microsoft::WRL::ComPtr;
using Microsoft::WRL::Wrappers::HStringReference;
namespace Graphics = ABI::Windows::Graphics;
namespace Capture = Graphics::Capture;
namespace Dx = Graphics::DirectX;

struct Still {
    ComPtr<Capture::IDirect3D11CaptureFramePool> pool;
    ComPtr<Capture::IGraphicsCaptureSession> session;

    ~Still() {
        ComPtr<ABI::Windows::Foundation::IClosable> closable;
        if (session && SUCCEEDED(session.As(&closable))) closable->Close();
        if (pool && SUCCEEDED(pool.As(&closable))) closable->Close();
    }
};

struct WgcCache {
    ComPtr<IGraphicsCaptureItemInterop> itemFactory;
    ComPtr<Capture::IDirect3D11CaptureFramePoolStatics2> poolFactory;
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> context;
    ComPtr<Dx::Direct3D11::IDirect3DDevice> direct3d;
    ComPtr<ID3D11Texture2D> staging;
    UINT stagingWidth = 0;
    UINT stagingHeight = 0;

    void resetDevice() {
        staging.Reset();
        stagingWidth = 0;
        stagingHeight = 0;
        direct3d.Reset();
        context.Reset();
        device.Reset();
    }

    bool ensureReady() {
        if (!itemFactory && FAILED(RoGetActivationFactory(
                HStringReference(RuntimeClass_Windows_Graphics_Capture_GraphicsCaptureItem).Get(),
                IID_PPV_ARGS(&itemFactory)))) return false;
        if (!poolFactory && FAILED(RoGetActivationFactory(
                HStringReference(RuntimeClass_Windows_Graphics_Capture_Direct3D11CaptureFramePool).Get(),
                IID_PPV_ARGS(&poolFactory)))) return false;
        if (device && FAILED(device->GetDeviceRemovedReason())) resetDevice();
        if (!device) {
            ComPtr<IDXGIDevice> dxgi;
            ComPtr<IInspectable> wrapped;
            if (FAILED(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                                         nullptr, 0, D3D11_SDK_VERSION, &device, nullptr, &context)) ||
                FAILED(device.As(&dxgi)) || FAILED(CreateDirect3D11DeviceFromDXGIDevice(dxgi.Get(), &wrapped)) ||
                FAILED(wrapped.As(&direct3d))) {
                resetDevice();
                return false;
            }
        }
        return true;
    }

    ID3D11Texture2D* ensureStaging(const D3D11_TEXTURE2D_DESC& srcDesc) {
        if (staging && stagingWidth == srcDesc.Width && stagingHeight == srcDesc.Height) {
            return staging.Get();
        }
        staging.Reset();
        stagingWidth = 0;
        stagingHeight = 0;
        D3D11_TEXTURE2D_DESC desc = srcDesc;
        desc.BindFlags = desc.MiscFlags = 0;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        desc.Usage = D3D11_USAGE_STAGING;
        if (FAILED(device->CreateTexture2D(&desc, nullptr, &staging))) {
            staging.Reset();
            return nullptr;
        }
        stagingWidth = srcDesc.Width;
        stagingHeight = srcDesc.Height;
        return staging.Get();
    }
};

static WgcCache g_wgcCache;

static std::string capture(HWND hwnd, int width, int height, int* widthOut, int* heightOut) {
    if (!g_wgcCache.ensureReady()) return {};

    ComPtr<Capture::IGraphicsCaptureItem> item;
    Graphics::SizeInt32 size = {};
    if (FAILED(g_wgcCache.itemFactory->CreateForWindow(hwnd, IID_PPV_ARGS(&item))) ||
        FAILED(item->get_Size(&size)) ||
        size.Width != width || size.Height != height) return {};

    Still still;
    HRESULT poolHr = g_wgcCache.poolFactory->CreateFreeThreaded(
        g_wgcCache.direct3d.Get(), static_cast<Dx::DirectXPixelFormat>(DXGI_FORMAT_B8G8R8A8_UNORM),
        1, size, &still.pool);
    if (FAILED(poolHr)) {
        g_wgcCache.resetDevice();
        if (!g_wgcCache.ensureReady() ||
            FAILED(g_wgcCache.poolFactory->CreateFreeThreaded(
                g_wgcCache.direct3d.Get(), static_cast<Dx::DirectXPixelFormat>(DXGI_FORMAT_B8G8R8A8_UNORM),
                1, size, &still.pool))) return {};
    }
    if (FAILED(still.pool->CreateCaptureSession(item.Get(), &still.session))) return {};
    ComPtr<Capture::IGraphicsCaptureSession2> cursor;
    if (SUCCEEDED(still.session.As(&cursor))) cursor->put_IsCursorCaptureEnabled(false);
    if (FAILED(still.session->StartCapture())) return {};
    ComPtr<Capture::IDirect3D11CaptureFrame> frame;
    const ULONGLONG deadline = GetTickCount64() + 250;
    do {
        if (FAILED(still.pool->TryGetNextFrame(&frame))) return {};
        if (!frame) Sleep(1);
    } while (!frame && GetTickCount64() < deadline);
    ComPtr<Dx::Direct3D11::IDirect3DSurface> surface;
    ComPtr<Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess> access;
    ComPtr<ID3D11Texture2D> texture;
    if (!frame || FAILED(frame->get_ContentSize(&size)) || size.Width != width || size.Height != height ||
        FAILED(frame->get_Surface(&surface)) || FAILED(surface.As(&access)) ||
        FAILED(access->GetInterface(IID_PPV_ARGS(&texture)))) return {};

    D3D11_TEXTURE2D_DESC desc = {};
    texture->GetDesc(&desc);
    if (desc.Width != (UINT)width || desc.Height != (UINT)height || desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM) return {};
    ID3D11Texture2D* staging = g_wgcCache.ensureStaging(desc);
    if (!staging) {
        g_wgcCache.resetDevice();
        return {};
    }
    g_wgcCache.context->CopyResource(staging, texture.Get());
    D3D11_MAPPED_SUBRESOURCE mapped = {};
    if (FAILED(g_wgcCache.context->Map(staging, 0, D3D11_MAP_READ, 0, &mapped))) {
        g_wgcCache.resetDevice();
        return {};
    }
    BYTE* data = static_cast<BYTE*>(mapped.pData);
    bool visible = false;
    for (int y = 0; y < height && !visible; y += std::max(1, height / 20)) {
        for (int x = 0; x < width; x += std::max(1, width / 20)) {
            const BYTE* p = data + y * mapped.RowPitch + x * 4;
            if (p[0] || p[1] || p[2]) { visible = true; break; }
        }
    }
    std::string result;
    if (visible) {
        Gdiplus::Bitmap pixels(width, height, mapped.RowPitch, PixelFormat32bppRGB, data);
        result = encodeBitmapPngBase64(pixels, widthOut, heightOut);
    }
    g_wgcCache.context->Unmap(staging, 0);
    return result;
}
}

static std::string capturePrintWindowPngBase64(HWND hwnd, const Frame& bounds, int* widthOut, int* heightOut) {
    RECT full = {};
    if (IsHungAppWindow(hwnd) || !GetWindowRect(hwnd, &full)) return {};
    int width = (int)bounds.width, height = (int)bounds.height;
    // PrintWindow includes invisible resize borders. Crop to the DWM frame used by UIA and clicks.
    int dx = (int)bounds.x - full.left, dy = (int)bounds.y - full.top;
    if (dx < 0 || dy < 0 || width + dx > full.right - full.left || height + dy > full.bottom - full.top) return {};
    HDC screen = GetDC(NULL);
    HDC mem = CreateCompatibleDC(screen);
    int fullWidth = full.right - full.left, fullHeight = full.bottom - full.top;
    HBITMAP bitmap = CreateCompatibleBitmap(screen, fullWidth, fullHeight);
    HGDIOBJ old = SelectObject(mem, bitmap);
    std::string out;
    if (old) {
        RECT fill = {0, 0, fullWidth, fullHeight};
        FillRect(mem, &fill, (HBRUSH)GetStockObject(BLACK_BRUSH));
        BOOL ok = PrintWindow(hwnd, mem, PW_RENDERFULLCONTENT);
        if (!ok) ok = PrintWindow(hwnd, mem, 0);
        bool usable = ok && !sampledBitmapLooksBlack(mem, fullWidth, fullHeight);
        SelectObject(mem, old);
        if (usable) {
            Gdiplus::Bitmap pixels(bitmap, NULL);
            std::unique_ptr<Gdiplus::Bitmap> crop;
            if (width != fullWidth || height != fullHeight) {
                crop.reset(pixels.Clone(dx, dy, width, height, PixelFormat32bppRGB));
                usable = crop && crop->GetLastStatus() == Gdiplus::Ok;
            }
            if (usable) out = encodeBitmapPngBase64(crop ? *crop : pixels, widthOut, heightOut);
        }
    }
    DeleteDC(mem);
    DeleteObject(bitmap);
    ReleaseDC(NULL, screen);
    return out;
}

static std::wstring focusedSummary(IUIAutomation* uia, DWORD pid) {
    IUIAutomationElement* focused = nullptr;
    std::wstring out;
    if (SUCCEEDED(uia->GetFocusedElement(&focused)) && focused) {
        int focusedPid = 0;
        if (SUCCEEDED(focused->get_CurrentProcessId(&focusedPid)) && (DWORD)focusedPid == pid) {
            std::wstring role = getBstrProperty(&IUIAutomationElement::get_CurrentLocalizedControlType, focused);
            std::wstring name = getBstrProperty(&IUIAutomationElement::get_CurrentName, focused);
            out = name.empty() ? role : role + L" " + name;
        }
    }
    safeRelease(focused);
    return out;
}

static std::wstring selectedText(IUIAutomation* uia, DWORD pid) {
    IUIAutomationElement* focused = nullptr;
    std::wstring out;
    if (FAILED(uia->GetFocusedElement(&focused)) || !focused) return out;
    int focusedPid = 0;
    if (FAILED(focused->get_CurrentProcessId(&focusedPid)) || (DWORD)focusedPid != pid) {
        safeRelease(focused);
        return out;
    }
    IUIAutomationTextPattern* text = getPattern<IUIAutomationTextPattern>(focused, UIA_TextPatternId);
    if (text) {
        IUIAutomationTextRangeArray* ranges = nullptr;
        if (SUCCEEDED(text->GetSelection(&ranges)) && ranges) {
            int length = 0;
            ranges->get_Length(&length);
            if (length > 0) {
                IUIAutomationTextRange* range = nullptr;
                if (SUCCEEDED(ranges->GetElement(0, &range)) && range) {
                    BSTR bstr = nullptr;
                    if (SUCCEEDED(range->GetText(2048, &bstr))) out = bstrToWstring(bstr);
                    if (bstr) SysFreeString(bstr);
                }
                safeRelease(range);
            }
        }
        safeRelease(ranges);
    }
    safeRelease(text);
    safeRelease(focused);
    return out;
}

class TargetEventTracker : public IUIAutomationStructureChangedEventHandler,
                           public IUIAutomationPropertyChangedEventHandler,
                           public IUIAutomationEventHandler {
public:
    std::atomic<ULONG> references{1};
    std::atomic<unsigned long long> revision{0};
    std::atomic<unsigned long long> eventCount{0};
    std::atomic<unsigned long long> lastEventTickMs{0};

    void recordMutation() {
        revision.fetch_add(1, std::memory_order_relaxed);
        eventCount.fetch_add(1, std::memory_order_relaxed);
        lastEventTickMs.store(GetTickCount64(), std::memory_order_relaxed);
    }

    void invalidateForAction() {
        revision.fetch_add(1, std::memory_order_relaxed);
        lastEventTickMs.store(GetTickCount64(), std::memory_order_relaxed);
    }

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** object) override {
        if (!object) return E_POINTER;
        if (riid == __uuidof(IUnknown) || riid == __uuidof(IUIAutomationStructureChangedEventHandler)) {
            *object = static_cast<IUIAutomationStructureChangedEventHandler*>(this);
        } else if (riid == __uuidof(IUIAutomationPropertyChangedEventHandler)) {
            *object = static_cast<IUIAutomationPropertyChangedEventHandler*>(this);
        } else if (riid == __uuidof(IUIAutomationEventHandler)) {
            *object = static_cast<IUIAutomationEventHandler*>(this);
        } else {
            *object = nullptr;
            return E_NOINTERFACE;
        }
        AddRef();
        return S_OK;
    }

    ULONG STDMETHODCALLTYPE AddRef() override { return references.fetch_add(1) + 1; }
    ULONG STDMETHODCALLTYPE Release() override {
        ULONG remaining = references.fetch_sub(1) - 1;
        if (!remaining) delete this;
        return remaining;
    }
    HRESULT STDMETHODCALLTYPE HandleStructureChangedEvent(
        IUIAutomationElement*, StructureChangeType, SAFEARRAY*) override {
        recordMutation();
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE HandlePropertyChangedEvent(
        IUIAutomationElement*, PROPERTYID, VARIANT) override {
        recordMutation();
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE HandleAutomationEvent(IUIAutomationElement*, EVENTID) override {
        recordMutation();
        return S_OK;
    }
};

struct TargetState {
    WindowProcess process;
    IUIAutomationElement* root = nullptr;
    TargetEventTracker* tracker = nullptr;
    std::map<std::string, IUIAutomationElement*> liveElements;
    Snapshot cachedSnapshot;
    bool hasSnapshot = false;
    unsigned long long materializedRevision = 0;
    unsigned long long pendingBaselineRevision = 0;
    unsigned long long pendingBaselineEventCount = 0;
    unsigned long long lastActionBaselineEventCount = 0;
    int pendingActionCount = 0;
    bool visualContextNeeded = false;
    std::vector<unsigned> lastCapturedGapLayout;
    bool visualOnly = false;
    bool handlersInstalled = false;

    void clearLiveElements() {
        for (auto& item : liveElements) safeRelease(item.second);
        liveElements.clear();
    }
};

static std::map<long long, std::unique_ptr<TargetState>> targetStates;

static void detachTargetHandlers(IUIAutomation* uia, TargetState& state) {
    if (!state.handlersInstalled || !state.root || !state.tracker) return;
    uia->RemoveStructureChangedEventHandler(
        state.root,
        static_cast<IUIAutomationStructureChangedEventHandler*>(state.tracker));
    uia->RemovePropertyChangedEventHandler(
        state.root,
        static_cast<IUIAutomationPropertyChangedEventHandler*>(state.tracker));
    const EVENTID events[] = {
        UIA_LayoutInvalidatedEventId,
        UIA_Text_TextChangedEventId,
        UIA_Selection_InvalidatedEventId,
    };
    for (EVENTID eventId : events) {
        uia->RemoveAutomationEventHandler(
            eventId,
            state.root,
            static_cast<IUIAutomationEventHandler*>(state.tracker));
    }
    state.handlersInstalled = false;
}

static void releaseTargetState(IUIAutomation* uia, TargetState& state) {
    detachTargetHandlers(uia, state);
    state.clearLiveElements();
    safeRelease(state.root);
    if (state.tracker) state.tracker->Release();
    state.tracker = nullptr;
}

static void releaseAllTargetStates(IUIAutomation* uia) {
    for (auto& item : targetStates) releaseTargetState(uia, *item.second);
    targetStates.clear();
}

static bool validateTargetState(TargetState& state, const WindowProcess& process) {
    if (!IsWindow(process.hwnd) || process.hwnd != state.process.hwnd || process.pid != state.process.pid) {
        return false;
    }
    if (state.visualOnly) return true;
    if (!state.root) return false;
    int rootPid = 0;
    UIA_HWND rootHwnd = NULL;
    return SUCCEEDED(state.root->get_CurrentProcessId(&rootPid)) &&
           SUCCEEDED(state.root->get_CurrentNativeWindowHandle(&rootHwnd)) &&
           (DWORD)rootPid == process.pid && (HWND)(intptr_t)rootHwnd == process.hwnd;
}

static void installTargetHandlers(IUIAutomation* uia, TargetState& state) {
    state.tracker = new TargetEventTracker();
    HRESULT structureResult = uia->AddStructureChangedEventHandler(
        state.root,
        TreeScope_Subtree,
        nullptr,
        static_cast<IUIAutomationStructureChangedEventHandler*>(state.tracker));
    PROPERTYID properties[] = {
        UIA_NamePropertyId,
        UIA_ValueValuePropertyId,
        UIA_BoundingRectanglePropertyId,
        UIA_IsOffscreenPropertyId,
        UIA_IsEnabledPropertyId,
        UIA_HasKeyboardFocusPropertyId,
        UIA_ExpandCollapseExpandCollapseStatePropertyId,
        UIA_ToggleToggleStatePropertyId,
        UIA_SelectionItemIsSelectedPropertyId,
    };
    HRESULT propertyResult = uia->AddPropertyChangedEventHandlerNativeArray(
        state.root,
        TreeScope_Subtree,
        nullptr,
        static_cast<IUIAutomationPropertyChangedEventHandler*>(state.tracker),
        properties,
        (int)(sizeof(properties) / sizeof(properties[0])));
    const EVENTID events[] = {
        UIA_LayoutInvalidatedEventId,
        UIA_Text_TextChangedEventId,
        UIA_Selection_InvalidatedEventId,
    };
    bool automationInstalled = false;
    for (EVENTID eventId : events) {
        if (SUCCEEDED(uia->AddAutomationEventHandler(
                eventId,
                state.root,
                TreeScope_Subtree,
                nullptr,
                static_cast<IUIAutomationEventHandler*>(state.tracker)))) {
            automationInstalled = true;
        }
    }
    state.handlersInstalled = SUCCEEDED(structureResult) || SUCCEEDED(propertyResult) || automationInstalled;
}

static TargetState& targetStateFor(IUIAutomation* uia, const WindowProcess& process, bool visualOnly = false) {
    long long key = hwndValue(process.hwnd);
    auto existing = targetStates.find(key);
    if (existing != targetStates.end() && !validateTargetState(*existing->second, process)) {
        releaseTargetState(uia, *existing->second);
        targetStates.erase(existing);
        existing = targetStates.end();
    }
    if (existing != targetStates.end()) {
        existing->second->process = process;
        return *existing->second;
    }

    for (auto it = targetStates.begin(); it != targetStates.end();) {
        if (IsWindow(it->second->process.hwnd)) {
            ++it;
        } else {
            releaseTargetState(uia, *it->second);
            it = targetStates.erase(it);
        }
    }
    std::unique_ptr<TargetState> state(new TargetState());
    state->process = process;
    state->visualOnly = visualOnly;
    if (!visualOnly) {
        if (FAILED(uia->ElementFromHandle(process.hwnd, &state->root)) || !state->root) {
            throw std::runtime_error("No top-level UI Automation window is available for " + toUtf8(process.processName));
        }
        installTargetHandlers(uia, *state);
    }
    TargetState& result = *state;
    targetStates[key] = std::move(state);
    return result;
}

struct AdaptiveSettle {
    bool observed = false;
    int waitedMs = 0;
    int eventCount = 0;
    bool timedOut = false;
    unsigned long long baselineRevision = 0;
    unsigned long long finalRevision = 0;
    int pendingActionCount = 0;
};

static Snapshot snapshotForTarget(IUIAutomation* uia, TargetState& state, const std::string& screenshotPolicy);

static bool targetShowsLoading(IUIAutomation* uia, TargetState& state) {
    // A provider can expose desktop siblings under a dropdown. Only inspect the window-scoped tree.
    if (!state.hasSnapshot || (state.tracker && state.materializedRevision != state.tracker->revision.load())) {
        snapshotForTarget(uia, state, "never");
    }
    for (const auto& record : state.cachedSnapshot.elements) {
        if (record.controlType != L"ControlType.ProgressBar") continue;
        auto it = state.liveElements.find(runtimeIdKey(record.runtimeId));
        BOOL offscreen = TRUE;
        if (it != state.liveElements.end() && SUCCEEDED(it->second->get_CurrentIsOffscreen(&offscreen)) && !offscreen) return true;
    }
    return false;
}

static AdaptiveSettle waitForTargetQuiet(
    IUIAutomation* uia,
    TargetState& state,
    unsigned long long baselineRevision,
    unsigned long long baselineEventCount) {
    AdaptiveSettle settle;
    settle.observed = state.handlersInstalled;
    settle.baselineRevision = baselineRevision;
    settle.pendingActionCount = state.pendingActionCount;
    unsigned long long start = GetTickCount64();
    unsigned long long deadline = start + adaptiveSettleTimeoutMs;
    unsigned long long nextLoadingCheck = start;
    bool loading = false;
    const unsigned long long graceDeadline = start + (state.pendingActionCount > 0 ? adaptiveQuietMs : 60);
    while (GetTickCount64() < graceDeadline) {
        if (state.pendingActionCount > 0 && state.tracker &&
            state.tracker->eventCount.load() > state.lastActionBaselineEventCount) break;
        Sleep(5);
    }
    while (true) {
        unsigned long long now = GetTickCount64();
        unsigned long long revision = state.tracker ? state.tracker->revision.load() : baselineRevision;
        unsigned long long lastEvent = state.tracker ? state.tracker->lastEventTickMs.load() : start;
        bool changed = revision > baselineRevision;
        bool quiet = !changed || now >= lastEvent + adaptiveQuietMs;
        if (quiet && now >= nextLoadingCheck) {
            loading = targetShowsLoading(uia, state);
            nextLoadingCheck = now + 100;
        }
        if (quiet && !loading) break;
        if (now >= deadline) {
            settle.timedOut = true;
            break;
        }
        Sleep(20);
    }
    settle.waitedMs = (int)(GetTickCount64() - start);
    settle.finalRevision = state.tracker ? state.tracker->revision.load() : baselineRevision;
    unsigned long long totalEvents = state.tracker ? state.tracker->eventCount.load() : baselineEventCount;
    settle.eventCount = (int)(totalEvents >= baselineEventCount ? totalEvents - baselineEventCount : 0);
    return settle;
}

static std::unordered_map<HWND, ULONGLONG> g_printWindowBlankUntil;

static void captureSnapshotImage(Snapshot& snapshot, HWND hwnd, bool visualOnly) {
    const Frame& bounds = snapshot.windowBounds;
    if (!bounds.present || bounds.width <= 0 || bounds.height <= 0 || bounds.width * bounds.height > 33554432 ||
        !IsWindowVisible(hwnd) || IsIconic(hwnd)) {
        snapshot.warnings.push_back("Screenshot unavailable: window is hidden, minimized or has invalid bounds.");
        return;
    }
    ULONGLONG now = GetTickCount64();
    auto cachedBlank = g_printWindowBlankUntil.find(hwnd);
    bool skipPrintWindow = (cachedBlank != g_printWindowBlankUntil.end() && now < cachedBlank->second);
    if (!visualOnly && !skipPrintWindow) {
        snapshot.captureMethod = "printwindow";
        snapshot.screenshotBase64 = capturePrintWindowPngBase64(hwnd, bounds, &snapshot.screenshotWidth, &snapshot.screenshotHeight);
        if (snapshot.screenshotBase64.empty()) {
            g_printWindowBlankUntil[hwnd] = now + 30000ULL;
        }
    }
    if (snapshot.screenshotBase64.empty()) {
        snapshot.captureMethod = "windows.graphics.capture";
        snapshot.screenshotBase64 = window_capture::capture(hwnd, (int)bounds.width, (int)bounds.height,
                                                            &snapshot.screenshotWidth, &snapshot.screenshotHeight);
        if (snapshot.screenshotBase64.empty() && skipPrintWindow) {
            g_printWindowBlankUntil.erase(hwnd);
        }
    }
    DWORD currentPid = 0;
    GetWindowThreadProcessId(hwnd, &currentPid);
    if (currentPid != snapshot.pid || !sameFrame(bounds, windowBounds(hwnd, nullptr))) {
        snapshot.screenshotBase64.clear();
        snapshot.screenshotWidth = snapshot.screenshotHeight = 0;
        snapshot.warnings.push_back("Window changed during capture; observe it again.");
    } else if (snapshot.screenshotBase64.empty()) {
        snapshot.warnings.push_back("Screenshot unavailable: Windows could not capture this window in isolation.");
    }
}

static Snapshot materializeSnapshot(IUIAutomation* uia, TargetState& state, const Frame& bounds) {
    Snapshot snapshot;
    snapshot.appName = state.process.processName;
    snapshot.pid = state.process.pid;
    snapshot.windowId = hwndValue(state.process.hwnd);
    snapshot.windowTitle = getWindowText(state.process.hwnd);
    snapshot.windowBounds = bounds;
    snapshot.appInstructions = appInstructionsFor(state.process.processName);
    snapshot.cacheKey = "hwnd:" + std::to_string(snapshot.windowId);
    snapshot.uiaEventsObserved = state.handlersInstalled;
    if (state.visualOnly) {
        snapshot.warnings.push_back("After a timeout Stella is using window capture without accessibility for this window. Use fresh screenshot coordinates, not element indices.");
        return snapshot;
    }
    state.clearLiveElements();
    std::set<std::string> visited;
    renderTreeVisit(
        uia,
        state.root,
        0,
        state.process.hwnd,
        snapshot.windowBounds,
        visited,
        snapshot.elements,
        snapshot.treeLines,
        &state.liveElements);
    if (GetForegroundWindow() == state.process.hwnd) {
        snapshot.focusedSummary = focusedSummary(uia, state.process.pid);
        snapshot.selectedText = selectedText(uia, state.process.pid);
    }
    unsigned long long revision = state.tracker ? state.tracker->revision.load() : 0;
    snapshot.revision = revision;
    snapshot.materializedRevision = revision;
    snapshot.pendingActionCount = state.pendingActionCount;
    snapshot.elementCacheValidated = true;
    state.materializedRevision = revision;
    return snapshot;
}

// A provider can expose a toolbar and one huge invokable pane, but none of
// the rows painted inside it. A real item/button inside that pane still wins.
static bool isSurfaceContainer(const ElementRecord& record, const Frame& bounds) {
    const auto& f = record.frame;
    const auto& type = record.controlType;
    if (type == L"ControlType.Window") return true;
    if (f.width < 96 || f.height < 64 || f.width * f.height < bounds.width * bounds.height / 16) return false;
    return type == L"ControlType.Pane" || type == L"ControlType.Group" || type == L"ControlType.Custom" ||
           type == L"ControlType.List" || type == L"ControlType.Tree" || type == L"ControlType.Table" ||
           type == L"ControlType.DataGrid" || type == L"ControlType.Tab" || type == L"ControlType.Image" ||
           (type == L"ControlType.Document" && record.value.empty()) ||
           (type == L"ControlType.Button" && (record.name.empty() || f.width * f.height >= bounds.width * bounds.height / 2));
}

// Sample window-relative UIA frames, not summed areas (nested controls overlap).
// Look for one contiguous gap, not the padding between rows in an ordinary form.
static std::vector<unsigned> uncoveredLayout(const Snapshot& snapshot) {
    const auto& bounds = snapshot.windowBounds;
    if (!bounds.present || bounds.width < 96 || bounds.height < 64) return {};
    constexpr int cols = 24, rows = 16;
    std::vector<unsigned> covered(rows);
    for (const auto& record : snapshot.elements) {
        const auto& f = record.frame;
        if (!f.present || isSurfaceContainer(record, bounds)) continue;
        auto cell = [](double pos, double size, int count) {
            return (int)std::clamp(std::ceil(pos * count / size - 0.5), 0.0, (double)count);
        };
        int left = cell(f.x, bounds.width, cols), right = cell(f.x + f.width, bounds.width, cols);
        int top = cell(f.y, bounds.height, rows), bottom = cell(f.y + f.height, bounds.height, rows);
        unsigned mask = (1u << right) - (1u << left);
        for (int y = top; y < bottom; ++y) covered[y] |= mask;
    }
    for (int top = 0; top < rows; ++top) {
        unsigned occupied = 0;
        for (int y = top; y < rows; ++y) {
            occupied |= covered[y];
            int height = y - top + 1;
            if (height < 3) continue;
            int width = 0;
            for (int x = 0; x < cols; ++x) {
                width = (occupied & (1u << x)) ? 0 : width + 1;
                if (width >= 4 && width * height >= cols * rows / 8) return covered;
            }
        }
    }
    return {};
}

static Snapshot snapshotForTarget(IUIAutomation* uia, TargetState& state, const std::string& screenshotPolicy) {
    unsigned long long revision = state.tracker ? state.tracker->revision.load() : 0;
    const Frame bounds = windowBounds(state.process.hwnd, state.root);
    PopupLayout layout(state.process);
    const bool reuse = state.hasSnapshot && state.handlersInstalled && state.materializedRevision == revision &&
                       layout.key == state.cachedSnapshot.popupState &&
                       sameFrame(bounds, state.cachedSnapshot.windowBounds) && state.process.title == state.cachedSnapshot.windowTitle;
    if (!reuse) {
        state.cachedSnapshot = materializeSnapshot(uia, state, bounds);
        state.cachedSnapshot.popupState = layout.key;
        state.hasSnapshot = true;
    }
    Snapshot snapshot = state.cachedSnapshot;
    snapshot.cacheHit = reuse;
    snapshot.pendingActionCount = state.pendingActionCount;
    snapshot.screenshotPolicy = screenshotPolicy;
    layout.describe(snapshot);
    auto gaps = screenshotPolicy == "auto" ? uncoveredLayout(snapshot) : std::vector<unsigned>{};
    bool newGap = !gaps.empty() && gaps != state.lastCapturedGapLayout;
    bool capture = screenshotPolicy == "always" ||
                   (screenshotPolicy == "auto" && (state.visualContextNeeded || newGap || snapshot.elements.size() < 3 ||
                                                    !layout.windows.empty() || popupOwner(state.process.hwnd)));
    if (capture) captureSnapshotImage(snapshot, state.process.hwnd, state.visualOnly);
    if (screenshotPolicy == "auto" && (gaps.empty() || !snapshot.screenshotBase64.empty())) {
        state.lastCapturedGapLayout = std::move(gaps);
    }
    return snapshot;
}

static Snapshot buildSnapshot(
    IUIAutomation* uia,
    const std::wstring& query,
    long long windowId = 0,
    const std::string& screenshotPolicy = "always",
    bool visualOnly = false) {
    WindowProcess process = resolveApp(uia, query, windowId);
    TargetState& state = targetStateFor(uia, process, visualOnly);
    AdaptiveSettle pendingSettle;
    bool settledPendingActions = false;
    if (state.pendingActionCount > 0) {
        pendingSettle = waitForTargetQuiet(
            uia,
            state,
            state.pendingBaselineRevision,
            state.pendingBaselineEventCount);
        settledPendingActions = true;
    }
    Snapshot snapshot = snapshotForTarget(uia, state, screenshotPolicy);
    if (settledPendingActions) {
        snapshot.settleWaitedMs = pendingSettle.waitedMs;
        snapshot.settleEventCount = pendingSettle.eventCount;
        snapshot.settleTimedOut = pendingSettle.timedOut;
        snapshot.settleBaselineRevision = pendingSettle.baselineRevision;
        snapshot.settleFinalRevision = pendingSettle.finalRevision;
    }
    state.pendingActionCount = 0;
    state.visualContextNeeded = false;
    return snapshot;
}

static std::vector<int> parseRuntimeId(const Json* element) {
    std::vector<int> out;
    if (!element) return out;
    const Json* runtime = element->get("runtimeId");
    if (!runtime || runtime->type != Json::Array) return out;
    for (const Json& value : runtime->arrayValue) {
        if (value.type == Json::Number) out.push_back((int)value.numberValue);
    }
    return out;
}

static Frame parseFrame(const Json* element, const char* key = "frame") {
    Frame frame;
    if (!element) return frame;
    const Json* f = element->get(key);
    if (!f || f->type != Json::Object) return frame;
    frame.present = true;
    frame.x = f->num("x");
    frame.y = f->num("y");
    frame.width = f->num("width");
    frame.height = f->num("height");
    return frame;
}

static bool sameRuntimeId(const std::vector<int>& left, const std::vector<int>& right) {
    return !left.empty() && left == right;
}

static void collectAllElements(IUIAutomation* uia, IUIAutomationElement* root, std::vector<IUIAutomationElement*>& out) {
    if (!root) return;
    root->AddRef();
    out.push_back(root);
    IUIAutomationCondition* condition = nullptr;
    IUIAutomationElementArray* descendants = nullptr;
    if (SUCCEEDED(uia->CreateTrueCondition(&condition)) &&
        SUCCEEDED(root->FindAll(TreeScope_Descendants, condition, &descendants)) && descendants) {
        int length = 0;
        descendants->get_Length(&length);
        for (int i = 0; i < length; i++) {
            IUIAutomationElement* element = nullptr;
            if (SUCCEEDED(descendants->GetElement(i, &element)) && element) out.push_back(element);
        }
    }
    safeRelease(descendants);
    safeRelease(condition);
}

static IUIAutomationElement* findElement(IUIAutomation* uia, IUIAutomationElement* root, const Json* recordJson) {
    if (!recordJson || recordJson->type != Json::Object) return nullptr;
    std::vector<int> wantedRuntime = parseRuntimeId(recordJson);
    std::wstring wantedAutomationId = toWide(recordJson->str("automationId"));
    std::wstring wantedName = toWide(recordJson->str("name"));
    std::wstring wantedType = toWide(recordJson->str("controlType"));
    std::vector<IUIAutomationElement*> all;
    collectAllElements(uia, root, all);
    for (IUIAutomationElement* element : all) {
        if (sameRuntimeId(getRuntimeId(element), wantedRuntime)) {
            for (IUIAutomationElement* other : all) if (other != element) other->Release();
            return element;
        }
    }
    for (IUIAutomationElement* element : all) {
        if (!wantedRuntime.empty()) break;
        std::wstring automationId = getBstrProperty(&IUIAutomationElement::get_CurrentAutomationId, element);
        std::wstring name = getBstrProperty(&IUIAutomationElement::get_CurrentName, element);
        CONTROLTYPEID ctid = 0;
        std::wstring type;
        if (SUCCEEDED(element->get_CurrentControlType(&ctid))) type = controlTypeName(ctid);
        if (((!wantedAutomationId.empty() && wantedAutomationId == automationId) ||
             (!wantedName.empty() && wantedName == name)) &&
            wantedType == type) {
            for (IUIAutomationElement* other : all) if (other != element) other->Release();
            return element;
        }
    }
    for (IUIAutomationElement* element : all) element->Release();
    return nullptr;
}

static IUIAutomationElement* findValidatedCachedElement(TargetState& state, const Json* recordJson) {
    std::vector<int> wantedRuntime = parseRuntimeId(recordJson);
    if (wantedRuntime.empty()) return nullptr;
    auto cached = state.liveElements.find(runtimeIdKey(wantedRuntime));
    if (cached == state.liveElements.end() || !cached->second) return nullptr;
    int pid = 0;
    if (FAILED(cached->second->get_CurrentProcessId(&pid)) ||
        (DWORD)pid != state.process.pid ||
        !sameRuntimeId(getRuntimeId(cached->second), wantedRuntime)) {
        safeRelease(cached->second);
        state.liveElements.erase(cached);
        return nullptr;
    }
    cached->second->AddRef();
    return cached->second;
}

static POINT screenPointFromFrame(const Frame& local, const Frame& window) {
    POINT p = {};
    p.x = (LONG)std::round(window.x + local.x + local.width / 2.0);
    p.y = (LONG)std::round(window.y + local.y + local.height / 2.0);
    return p;
}

struct PointerTarget {
    bool present = false;
    POINT start = {};
    std::vector<POINT> path;
};

static PointerTarget pointerTarget(const Json& operation, const Frame& bounds) {
    const std::string tool = operation.str("tool");
    if (!operation.get("element") && tool != "click" && tool != "drag" && tool != "scroll") return {};
    if (!bounds.present) throw std::runtime_error("Target bounds unavailable. Observe the window again.");
    if (tool == "drag" && operation.get("element")) throw std::runtime_error("Drag requires coordinates.");
    const Frame element = parseFrame(operation.get("element"));
    if (element.present) {
        POINT p = screenPointFromFrame(element, bounds);
        return {true, p, {}};
    }
    if (tool == "scroll") {
        POINT p = {(LONG)std::round(bounds.x + bounds.width / 2), (LONG)std::round(bounds.y + bounds.height / 2)};
        return {true, p, {}};
    }
    if (operation.get("element")) return {};
    const double width = operation.num("screenshot_width", bounds.width);
    const double height = operation.num("screenshot_height", bounds.height);
    auto point = [&](double x, double y) -> POINT {
        if (!(x >= 0 && x < width && y >= 0 && y < height)) throw std::runtime_error("Point outside the observed screenshot.");
        return {(LONG)std::min(bounds.x + bounds.width - 1, std::round(bounds.x + x * bounds.width / width)),
                (LONG)std::min(bounds.y + bounds.height - 1, std::round(bounds.y + y * bounds.height / height))};
    };
    if (tool == "drag") {
        std::vector<POINT> points;
        if (const Json* path = operation.get("path")) {
            if (operation.get("from_x") || operation.get("from_y") || operation.get("to_x") || operation.get("to_y") ||
                path->type != Json::Array || path->arrayValue.size() < 2 || path->arrayValue.size() > 400) {
                throw std::runtime_error("Drag requires either 2-400 path points or from/to coordinates.");
            }
            for (const Json& pair : path->arrayValue) {
                const auto& xy = pair.arrayValue;
                if (pair.type != Json::Array || xy.size() != 2 || xy[0].type != Json::Number || xy[1].type != Json::Number) {
                    throw std::runtime_error("Drag points must be [x, y] pairs.");
                }
                points.push_back(point(xy[0].numberValue, xy[1].numberValue));
            }
        } else {
            points = {point(operation.num("from_x", -1), operation.num("from_y", -1)),
                      point(operation.num("to_x", -1), operation.num("to_y", -1))};
        }
        return {true, points.front(), std::move(points)};
    }
    POINT p = point(operation.num("x", -1), operation.num("y", -1));
    return {true, p, {}};
}

static std::string dispatchBlocker(const WindowProcess& target, const Json& operation, const Frame& bounds,
                                   const PointerTarget& pointer) {
    DWORD pid = 0;
    GetWindowThreadProcessId(target.hwnd, &pid);
    if (pid != target.pid || !IsWindowVisible(target.hwnd) || IsIconic(target.hwnd)) {
        return "Target window is no longer visible. Observe it again.";
    }
    if (pointer.present && !sameFrame(windowBounds(target.hwnd, nullptr), bounds)) {
        return "Target window moved or resized before dispatch. Observe it again.";
    }
    PopupLayout layout(target);
    for (const auto& popup : layout.windows) {
        if (!IsWindowEnabled(target.hwnd) || (pointer.present &&
            (PtInRect(&popup.second, pointer.start) || std::any_of(pointer.path.begin(), pointer.path.end(),
                [&](POINT p) { return PtInRect(&popup.second, p); })))) {
            return "A popup blocks the target. Observe and act on window_id=" + std::to_string(hwndValue(popup.first)) + ".";
        }
    }
    if (!IsWindowEnabled(target.hwnd)) return "Target window is disabled. Check list_windows for a modal dialog.";
    if (operation.get("popup_state") && operation.str("popup_state") != layout.key) {
        return "The window's popup layout changed. Observe the window again.";
    }
    return {};
}

static LPARAM toLParam(int x, int y) {
    return (LPARAM)(((y & 0xffff) << 16) | (x & 0xffff));
}

static WPARAM toWheelWParam(int delta) {
    return (WPARAM)((delta & 0xffff) << 16);
}

static bool withinRoot(HWND root, HWND child) {
    return child && (root == child || IsChild(root, child) || GetAncestor(child, GA_ROOT) == root);
}

static HWND deepestChildFromPoint(HWND root, POINT screen) {
    HWND current = root;
    for (int depth = 0; depth < 16; depth++) {
        POINT client = screen;
        ScreenToClient(current, &client);
        HWND child = ChildWindowFromPointEx(current, client, CWP_SKIPINVISIBLE | CWP_SKIPDISABLED | CWP_SKIPTRANSPARENT);
        if (!child || child == current || !withinRoot(root, child)) return current;
        current = child;
    }
    return current;
}

static HWND resolveMessageTarget(HWND root, POINT screen, POINT* clientOut) {
    HWND target = deepestChildFromPoint(root, screen);
    *clientOut = screen;
    ScreenToClient(target, clientOut);
    return target;
}

static HMENU popupMenu(HWND hwnd) {
    DWORD_PTR result = 0;
    if (!SendMessageTimeoutW(hwnd, MN_GETHMENU, 0, 0, SMTO_ABORTIFHUNG | SMTO_BLOCK, 100, &result)) return nullptr;
    return reinterpret_cast<HMENU>(result);
}

static void selectMenuItem(HWND hwnd, POINT screen) {
    // TrackPopupMenu reads the physical cursor for mouse messages. Navigate the menu's own
    // queue instead, and only commit when the intended row is still highlighted.
    HMENU menu = popupMenu(hwnd);
    const int count = menu ? GetMenuItemCount(menu) : 0;
    int target = -1;
    RECT item = {};
    for (int i = 0; i < count; ++i) {
        if (GetMenuItemRect(nullptr, menu, i, &item) && PtInRect(&item, screen)) {
            target = i;
            break;
        }
    }
    if (target < 0 || (GetMenuState(menu, target, MF_BYPOSITION) & (MF_SEPARATOR | MF_GRAYED | MF_DISABLED))) {
        throw std::runtime_error("No enabled menu item at this point. Observe the menu again.");
    }
    const UINT id = GetMenuItemID(menu, target);
    auto highlighted = [&]() {
        for (int i = 0; i < count; ++i) {
            UINT flags = GetMenuState(menu, i, MF_BYPOSITION);
            if (flags != (UINT)-1 && (flags & MF_HILITE)) return i;
        }
        return -1;
    };
    int current = highlighted();
    const ULONGLONG deadline = GetTickCount64() + 500;
    for (int moves = 0; current != target && moves < count && GetTickCount64() < deadline; ++moves) {
        if (popupMenu(hwnd) != menu || !PostMessageW(hwnd, WM_KEYDOWN, current < 0 || current < target ? VK_DOWN : VK_UP, 1)) break;
        const ULONGLONG until = GetTickCount64() + 80;
        int previous = current;
        do {
            Sleep(2);
            current = highlighted();
        } while (current == previous && GetTickCount64() < until);
        if (current == previous) break;
    }
    if (popupMenu(hwnd) != menu || highlighted() != target || GetMenuItemID(menu, target) != id ||
        !GetMenuItemRect(nullptr, menu, target, &item) || !PtInRect(&item, screen) ||
        !PostMessageW(hwnd, WM_KEYDOWN, VK_RETURN, 1)) {
        throw std::runtime_error("The popup menu did not select the requested row. Observe it again.");
    }
}

static void sendMouseClick(HWND hwnd, POINT screen, const std::string& button, int count) {
    POINT client = {};
    HWND target = resolveMessageTarget(hwnd, screen, &client);
    UINT down = WM_LBUTTONDOWN, up = WM_LBUTTONUP;
    WPARAM downFlag = MK_LBUTTON;
    if (button == "right") {
        down = WM_RBUTTONDOWN;
        up = WM_RBUTTONUP;
        downFlag = MK_RBUTTON;
    } else if (button == "middle") {
        down = WM_MBUTTONDOWN;
        up = WM_MBUTTONUP;
        downFlag = MK_MBUTTON;
    }
    LPARAM lp = toLParam(client.x, client.y);
    int clicks = std::max(1, count);
    for (int i = 0; i < clicks; i++) {
        PostMessageW(target, WM_MOUSEMOVE, 0, lp);
        PostMessageW(target, down, downFlag, lp);
        Sleep(12);
        PostMessageW(target, up, 0, lp);
        if (i + 1 < clicks) Sleep(50);
    }
}

// Preserve legacy pacing for straight drags. Dense strokes need no extra
// samples between nearby points, but always visit each supplied waypoint.
static std::vector<POINT> dragSamples(const std::vector<POINT>& path, int straightSteps) {
    std::vector<POINT> samples;
    // Bound movement sleeps to 800 samples even on long zigzags.
    const int segmentLimit = std::min(10, 800 / (int)(path.size() - 1));
    for (size_t i = 1; i < path.size(); ++i) {
        POINT from = path[i - 1], to = path[i];
        double dx = to.x - from.x, dy = to.y - from.y;
        int steps = path.size() == 2 ? straightSteps : std::clamp((int)std::ceil(std::hypot(dx, dy) / 24), 1, segmentLimit);
        for (int step = 1; step <= steps; ++step) {
            samples.push_back({(LONG)std::round(from.x + dx * step / steps),
                               (LONG)std::round(from.y + dy * step / steps)});
        }
    }
    return samples;
}

static void sendDrag(HWND hwnd, const std::vector<POINT>& path) {
    POINT start = {};
    HWND target = resolveMessageTarget(hwnd, path.front(), &start);
    auto samples = dragSamples(path, 12);
    for (auto& point : samples) {
        if (!ScreenToClient(target, &point)) throw std::runtime_error("Drag target is no longer available.");
    }
    LPARAM last = toLParam(start.x, start.y);
    if (!PostMessageW(target, WM_MOUSEMOVE, 0, last) || !PostMessageW(target, WM_LBUTTONDOWN, MK_LBUTTON, last)) {
        throw std::runtime_error("Could not start drag.");
    }
    for (POINT p : samples) {
        if (!PostMessageW(target, WM_MOUSEMOVE, MK_LBUTTON, toLParam(p.x, p.y))) {
            PostMessageW(target, WM_LBUTTONUP, 0, last);
            throw std::runtime_error("Could not continue drag.");
        }
        last = toLParam(p.x, p.y);
        Sleep(10);
    }
    if (!PostMessageW(target, WM_LBUTTONUP, 0, last)) throw std::runtime_error("Could not end drag.");
}

static void sendScroll(HWND hwnd, POINT screen, const std::string& direction, double pages) {
    POINT client = {};
    HWND target = resolveMessageTarget(hwnd, screen, &client);
    int delta = (int)std::round(120 * pages);
    UINT message = WM_MOUSEWHEEL;
    if (direction == "down" || direction == "right") delta *= -1;
    if (direction == "left" || direction == "right") message = WM_MOUSEHWHEEL;
    PostMessageW(target, message, toWheelWParam(delta), toLParam(client.x, client.y));
}

static void sendText(HWND hwnd, const std::wstring& text) {
    for (wchar_t ch : text) {
        PostMessageW(hwnd, WM_CHAR, (WPARAM)ch, 0);
        Sleep(4);
    }
}

static bool sendTextToEditHandle(HWND hwnd, const std::wstring& text, IUIAutomationElement* element) {
    if (!hwnd) return false;
    if (SendMessageW(hwnd, EM_SETSEL, (WPARAM)-1, (LPARAM)-1) >= 0) {
        SendMessageW(hwnd, EM_REPLACESEL, TRUE, (LPARAM)text.c_str());
        return true;
    }
    std::wstring current = element ? getElementValue(element) : L"";
    return SendMessageW(hwnd, WM_SETTEXT, 0, (LPARAM)(current + text).c_str()) != 0;
}

static int virtualKey(const std::string& key) {
    std::string k = key;
    std::transform(k.begin(), k.end(), k.begin(), ::tolower);
    static const std::map<std::string, int> keys = {
        {"return", VK_RETURN}, {"enter", VK_RETURN}, {"tab", VK_TAB}, {"escape", VK_ESCAPE}, {"esc", VK_ESCAPE},
        {"backspace", VK_BACK}, {"back_space", VK_BACK}, {"delete", VK_DELETE}, {"space", VK_SPACE},
        {"left", VK_LEFT}, {"up", VK_UP}, {"right", VK_RIGHT}, {"down", VK_DOWN},
        {"home", VK_HOME}, {"end", VK_END}, {"page_up", VK_PRIOR}, {"prior", VK_PRIOR},
        {"page_down", VK_NEXT}, {"next", VK_NEXT}, {"insert", VK_INSERT},
        {"ctrl", VK_CONTROL}, {"control", VK_CONTROL}, {"shift", VK_SHIFT}, {"alt", VK_MENU},
        {"super", VK_LWIN}, {"win", VK_LWIN}, {"cmd", VK_LWIN},
        {"lctrl", VK_LCONTROL}, {"rctrl", VK_RCONTROL}, {"lalt", VK_LMENU}, {"ralt", VK_RMENU},
        {"lshift", VK_LSHIFT}, {"rshift", VK_RSHIFT}, {"lwin", VK_LWIN}, {"rwin", VK_RWIN}
    };
    auto it = keys.find(k);
    if (it != keys.end()) return it->second;
    if (k.size() >= 2 && k[0] == 'f') {
        int n = atoi(k.c_str() + 1);
        if (n >= 1 && n <= 12) return VK_F1 + n - 1;
    }
    if (k.size() == 4 && k.substr(0, 3) == "kp_" && k[3] >= '0' && k[3] <= '9') return VK_NUMPAD0 + (k[3] - '0');
    if (k.size() == 1) {
        char c = (char)toupper(k[0]);
        if ((c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z')) return c;
    }
    throw std::runtime_error("Unsupported key: " + key);
}

struct InputState {
    HWND foreground = NULL;
    POINT cursor = {};
    bool cursorKnown = false;
};

static InputState captureInputState() {
    InputState state;
    state.foreground = GetForegroundWindow();
    state.cursorKnown = !!GetCursorPos(&state.cursor);
    return state;
}

static void restoreInputState(const InputState& state) {
    if (state.cursorKnown) SetCursorPos(state.cursor.x, state.cursor.y);
    if (state.foreground && IsWindow(state.foreground) && GetForegroundWindow() != state.foreground) {
        SetForegroundWindow(state.foreground);
    }
}

static void ensureForegroundInputTarget(HWND hwnd) {
    if (!hwnd || !IsWindow(hwnd)) throw std::runtime_error("foreground dispatch target window is unavailable");
    if (GetForegroundWindow() == hwnd) return;
    ShowWindow(hwnd, SW_SHOWNOACTIVATE);
    SetForegroundWindow(hwnd);
    ULONGLONG deadline = GetTickCount64() + 80ULL;
    while (GetForegroundWindow() != hwnd && GetTickCount64() < deadline) {
        Sleep(5);
    }
    if (GetForegroundWindow() != hwnd) {
        throw std::runtime_error("foreground dispatch was blocked by Windows foreground activation policy");
    }
}

static bool isKnownBackgroundDropTarget(const WindowProcess& process, const std::string& eventKind) {
    std::wstring haystack = lowerW(process.processName + L" " + classNameForWindow(process.hwnd));
    bool chromium = haystack.find(L"chrome_widgetwin") != std::wstring::npos ||
                    haystack.find(L"chrome") != std::wstring::npos ||
                    haystack.find(L"msedge") != std::wstring::npos ||
                    haystack.find(L"electron") != std::wstring::npos;
    bool xaml = haystack.find(L"applicationframewindow") != std::wstring::npos ||
                haystack.find(L"windows.ui.core") != std::wstring::npos ||
                haystack.find(L"xaml") != std::wstring::npos;
    bool gtk = haystack.find(L"gtk") != std::wstring::npos || haystack.find(L"gdk") != std::wstring::npos;
    bool vcl = haystack.find(L"tapplication") != std::wstring::npos || haystack.find(L"vcl") != std::wstring::npos;
    if (eventKind == "mouse" || eventKind == "drag" || eventKind == "scroll") {
        return chromium || xaml || gtk || vcl;
    }
    if (eventKind == "keyboard" || eventKind == "text") {
        return xaml || gtk || vcl;
    }
    return false;
}

static bool shouldUseForegroundDispatch(const WindowProcess& process, const std::string& eventKind, const std::string& dispatch) {
    if (dispatch == "foreground") return true;
    bool knownDrop = isKnownBackgroundDropTarget(process, eventKind);
    if (dispatch == "auto") return knownDrop;
    if (dispatch == "background" && knownDrop) {
        throw std::runtime_error(
            "background_unavailable: Windows is likely to silently drop " + eventKind +
            " input for this target framework; retry with --dispatch foreground or --dispatch auto."
        );
    }
    return false;
}

static void guardForegroundPoint(HWND hwnd, POINT screen, const InputState& state) {
    POINT cursor = {};
    if (GetForegroundWindow() != hwnd || !GetCursorPos(&cursor) || cursor.x != screen.x || cursor.y != screen.y ||
        !withinRoot(hwnd, WindowFromPoint(screen))) {
        restoreInputState(state);
        throw std::runtime_error("Foreground point is covered or no longer on the target window. Observe again.");
    }
}

static void sendForegroundClick(HWND hwnd, POINT screen, const std::string& button, int count) {
    InputState state = captureInputState();
    ensureForegroundInputTarget(hwnd);
    SetCursorPos(screen.x, screen.y);
    DWORD down = MOUSEEVENTF_LEFTDOWN, up = MOUSEEVENTF_LEFTUP;
    if (button == "right") {
        down = MOUSEEVENTF_RIGHTDOWN;
        up = MOUSEEVENTF_RIGHTUP;
    } else if (button == "middle") {
        down = MOUSEEVENTF_MIDDLEDOWN;
        up = MOUSEEVENTF_MIDDLEUP;
    }
    int clicks = std::max(1, count);
    for (int i = 0; i < clicks; i++) {
        guardForegroundPoint(hwnd, screen, state);
        mouse_event(down, 0, 0, 0, 0);
        Sleep(12);
        mouse_event(up, 0, 0, 0, 0);
        if (i + 1 < clicks) Sleep(50);
    }
    restoreInputState(state);
}

static void sendForegroundDrag(HWND hwnd, const std::vector<POINT>& path) {
    const auto samples = dragSamples(path, 16);
    InputState state = captureInputState();
    ensureForegroundInputTarget(hwnd);
    auto covered = [&](POINT p) { return !withinRoot(hwnd, WindowFromPoint(p)); };
    if (std::any_of(samples.begin(), samples.end(), covered)) {
        restoreInputState(state);
        throw std::runtime_error("Drag path is covered or outside the target window. Observe again.");
    }
    SetCursorPos(path.front().x, path.front().y);
    guardForegroundPoint(hwnd, path.front(), state);
    mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0);
    bool complete = true;
    for (POINT p : samples) {
        if (GetForegroundWindow() != hwnd || covered(p) || !SetCursorPos(p.x, p.y)) {
            complete = false;
            break;
        }
        Sleep(10);
    }
    mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0);
    restoreInputState(state);
    if (!complete) throw std::runtime_error("Drag interrupted by a foreground window change. Observe again.");
}

static void sendForegroundScroll(HWND hwnd, POINT screen, const std::string& direction, double pages) {
    InputState state = captureInputState();
    ensureForegroundInputTarget(hwnd);
    SetCursorPos(screen.x, screen.y);
    int delta = (int)std::round(120 * pages);
    DWORD flag = MOUSEEVENTF_WHEEL;
    if (direction == "down" || direction == "right") delta *= -1;
    if (direction == "left" || direction == "right") flag = MOUSEEVENTF_HWHEEL;
    guardForegroundPoint(hwnd, screen, state);
    mouse_event(flag, 0, 0, (DWORD)delta, 0);
    restoreInputState(state);
}

static std::vector<std::string> keyParts(const std::string& key) {
    std::vector<std::string> parts;
    std::string current;
    for (char c : key) {
        if (c == '+') {
            if (!current.empty()) parts.push_back(current);
            current.clear();
        } else {
            current.push_back(c);
        }
    }
    if (!current.empty()) parts.push_back(current);
    return parts;
}

static DWORD keyHoldMs(const Json& operation) {
    const Json* hold = operation.get("hold_ms");
    if (!hold) return 25;
    if (hold->type != Json::Number || !(hold->numberValue >= 1 && hold->numberValue <= 2000) ||
        hold->numberValue != std::floor(hold->numberValue)) {
        throw std::runtime_error("hold_ms must be an integer from 1 to 2000.");
    }
    return (DWORD)hold->numberValue;
}

static void sendKey(HWND hwnd, const std::string& key, DWORD holdMs, bool foreground) {
    const auto parts = keyParts(key);
    if (parts.empty()) throw std::runtime_error("press_key requires a key.");
    // Resolve the entire chord before pressing anything. In particular, an
    // unsupported final key must never leave a modifier down.
    std::vector<INPUT> chord;
    for (size_t i = 0; i < parts.size(); ++i) {
        WORD vk = (WORD)virtualKey(parts[i]);
        if (i + 1 < parts.size() && vk != VK_CONTROL && vk != VK_SHIFT && vk != VK_MENU &&
            vk != VK_LWIN && vk != VK_RWIN && !(vk >= VK_LSHIFT && vk <= VK_RMENU)) {
            throw std::runtime_error("Unsupported modifier: " + parts[i]);
        }
        const UINT scan = MapVirtualKeyW(vk, MAPVK_VK_TO_VSC_EX);
        INPUT input = {};
        input.type = INPUT_KEYBOARD;
        input.ki.wVk = vk;
        input.ki.wScan = LOBYTE(scan);
        // Some layouts return the unprefixed keypad scan code for navigation
        // keys even with VK_TO_VSC_EX. Distinguish the dedicated key cluster.
        if (HIBYTE(scan) == 0xE0 || (vk >= VK_PRIOR && vk <= VK_DOWN) ||
            vk == VK_INSERT || vk == VK_DELETE || vk == VK_RCONTROL || vk == VK_RMENU ||
            vk == VK_LWIN || vk == VK_RWIN) {
            input.ki.dwFlags = KEYEVENTF_EXTENDEDKEY;
        }
        chord.push_back(input);
    }
    InputState state;
    if (foreground) {
        state = captureInputState();
        ensureForegroundInputTarget(hwnd);
    }
    auto send = [&](INPUT& input, bool up) noexcept {
        if (foreground) {
            if (up) input.ki.dwFlags |= KEYEVENTF_KEYUP;
            return SendInput(1, &input, sizeof(INPUT)) == 1;
        }
        DWORD flags = 1 | ((DWORD)input.ki.wScan << 16);
        if (input.ki.dwFlags & KEYEVENTF_EXTENDEDKEY) flags |= 1u << 24;
        if (up) flags |= 0xC0000000u;
        return PostMessageW(hwnd, up ? WM_KEYUP : WM_KEYDOWN, input.ki.wVk, flags) != FALSE;
    };
    // No throwing work between key-down and release. Unwind every successful
    // down in reverse order, even on partial delivery or a failed key-up.
    size_t pressed = 0;
    while (pressed < chord.size() && send(chord[pressed], false)) ++pressed;
    bool ok = pressed == chord.size();
    if (ok) Sleep(holdMs);
    while (pressed) {
        INPUT& input = chord[--pressed];
        if (!send(input, true) && !send(input, true)) ok = false;
    }
    if (foreground) restoreInputState(state);
    if (!ok) throw std::runtime_error("Windows did not deliver the complete key press and release.");
}

static void sendForegroundText(HWND hwnd, const std::wstring& text) {
    InputState state = captureInputState();
    ensureForegroundInputTarget(hwnd);
    for (wchar_t ch : text) {
        INPUT inputs[2] = {};
        inputs[0].type = INPUT_KEYBOARD;
        inputs[0].ki.wScan = ch;
        inputs[0].ki.dwFlags = KEYEVENTF_UNICODE;
        inputs[1].type = INPUT_KEYBOARD;
        inputs[1].ki.wScan = ch;
        inputs[1].ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
        SendInput(2, inputs, sizeof(INPUT));
        Sleep(4);
    }
    restoreInputState(state);
}

static bool invokePreferredClick(IUIAutomationElement* element) {
    IUIAutomationInvokePattern* invoke = getPattern<IUIAutomationInvokePattern>(element, UIA_InvokePatternId);
    if (invoke) {
        HRESULT hr = invoke->Invoke();
        invoke->Release();
        if (SUCCEEDED(hr)) return true;
    }
    IUIAutomationSelectionItemPattern* select = getPattern<IUIAutomationSelectionItemPattern>(element, UIA_SelectionItemPatternId);
    if (select) {
        HRESULT hr = select->Select();
        select->Release();
        if (SUCCEEDED(hr)) return true;
    }
    IUIAutomationTogglePattern* toggle = getPattern<IUIAutomationTogglePattern>(element, UIA_TogglePatternId);
    if (toggle) {
        HRESULT hr = toggle->Toggle();
        toggle->Release();
        if (SUCCEEDED(hr)) return true;
    }
    IUIAutomationExpandCollapsePattern* expand = getPattern<IUIAutomationExpandCollapsePattern>(element, UIA_ExpandCollapsePatternId);
    if (expand) {
        ExpandCollapseState state = ExpandCollapseState_LeafNode;
        HRESULT hr = expand->get_CurrentExpandCollapseState(&state);
        bool attempted = false;
        if (SUCCEEDED(hr) && state == ExpandCollapseState_Collapsed) {
            hr = expand->Expand();
            attempted = true;
        } else if (SUCCEEDED(hr) && state == ExpandCollapseState_Expanded) {
            hr = expand->Collapse();
            attempted = true;
        }
        expand->Release();
        if (attempted && SUCCEEDED(hr)) return true;
    }
    return false;
}

static bool elementContainsScreenPoint(IUIAutomationElement* element, const WindowProcess& target, POINT screen, const Frame& windowFrame, double* areaOut) {
    if (!element) return false;
    int elementPid = 0;
    if (FAILED(element->get_CurrentProcessId(&elementPid)) || elementPid <= 0) return false;
    if ((DWORD)elementPid != target.pid) {
        // Hosted controls can belong to a different process. Require its live
        // child window at the actual point, not just an overlapping UIA frame.
        HWND child = deepestChildFromPoint(target.hwnd, screen);
        DWORD owner = 0;
        if (!IsChild(target.hwnd, child) || !GetWindowThreadProcessId(child, &owner) || owner != (DWORD)elementPid) return false;
        ensureCanPostMessages(owner);
    }
    RECT rect = {};
    if (FAILED(element->get_CurrentBoundingRectangle(&rect))) return false;
    if (rect.right <= rect.left || rect.bottom <= rect.top) return false;
    if (screen.x < rect.left || screen.x > rect.right || screen.y < rect.top || screen.y > rect.bottom) return false;
    if (windowFrame.present) {
        double windowRight = windowFrame.x + windowFrame.width;
        double windowBottom = windowFrame.y + windowFrame.height;
        if (rect.right < windowFrame.x || rect.left > windowRight || rect.bottom < windowFrame.y || rect.top > windowBottom) return false;
    }
    if (areaOut) *areaOut = (double)(rect.right - rect.left) * (double)(rect.bottom - rect.top);
    return true;
}

static bool invokeClickableElementAtPoint(TargetState& state, POINT screen, const Frame& bounds) {
    IUIAutomationElement* best = nullptr;
    double bestArea = 1.0e300;
    for (const auto& record : state.cachedSnapshot.elements) {
        const Frame& f = record.frame;
        if (!f.present || screen.x < bounds.x + f.x || screen.x >= bounds.x + f.x + f.width ||
            screen.y < bounds.y + f.y || screen.y >= bounds.y + f.y + f.height) continue;
        if (isSurfaceContainer(record, bounds)) continue;
        if (std::none_of(record.actions.begin(), record.actions.end(), [](const std::string& action) {
            return action == "Invoke" || action == "Select" || action == "Toggle" || action == "Expand" || action == "Collapse";
        })) continue;
        auto entry = state.liveElements.find(runtimeIdKey(record.runtimeId));
        if (entry == state.liveElements.end()) continue;
        double area = 0;
        if (elementContainsScreenPoint(entry->second, state.process, screen, bounds, &area) && area < bestArea) {
            best = entry->second;
            bestArea = area;
        }
    }
    return best && invokePreferredClick(best);
}

static void invokeSecondaryAction(IUIAutomationElement* element, const std::string& action, int index) {
    std::string lower = action;
    std::transform(lower.begin(), lower.end(), lower.begin(), ::tolower);
    if (lower == "invoke") {
        IUIAutomationInvokePattern* pattern = getPattern<IUIAutomationInvokePattern>(element, UIA_InvokePatternId);
        if (pattern) { HRESULT hr = pattern->Invoke(); pattern->Release(); if (SUCCEEDED(hr)) return; }
    } else if (lower == "toggle") {
        IUIAutomationTogglePattern* pattern = getPattern<IUIAutomationTogglePattern>(element, UIA_TogglePatternId);
        if (pattern) { HRESULT hr = pattern->Toggle(); pattern->Release(); if (SUCCEEDED(hr)) return; }
    } else if (lower == "select") {
        IUIAutomationSelectionItemPattern* pattern = getPattern<IUIAutomationSelectionItemPattern>(element, UIA_SelectionItemPatternId);
        if (pattern) { HRESULT hr = pattern->Select(); pattern->Release(); if (SUCCEEDED(hr)) return; }
    } else if (lower == "expand" || lower == "collapse") {
        IUIAutomationExpandCollapsePattern* pattern = getPattern<IUIAutomationExpandCollapsePattern>(element, UIA_ExpandCollapsePatternId);
        if (pattern) {
            HRESULT hr = lower == "expand" ? pattern->Expand() : pattern->Collapse();
            pattern->Release();
            if (SUCCEEDED(hr)) return;
        }
    } else if (lower == "scrollintoview") {
        IUIAutomationScrollItemPattern* pattern = getPattern<IUIAutomationScrollItemPattern>(element, UIA_ScrollItemPatternId);
        if (pattern) { HRESULT hr = pattern->ScrollIntoView(); pattern->Release(); if (SUCCEEDED(hr)) return; }
    } else if (lower == "setfocus") {
        if (!envFlag("STELLA_COMPUTER_WINDOWS_ALLOW_FOCUS_ACTIONS")) {
            throw std::runtime_error("SetFocus is disabled by default to avoid stealing user focus; set STELLA_COMPUTER_WINDOWS_ALLOW_FOCUS_ACTIONS=1 to enable it.");
        }
        HRESULT hr = element->SetFocus();
        if (SUCCEEDED(hr)) return;
    }
    throw std::runtime_error(action + " is not a valid secondary action for " + std::to_string(index));
}

static void selectExactText(
    IUIAutomationElement* element,
    const std::wstring& exactText,
    const std::wstring& prefix,
    const std::wstring& suffix,
    const std::string& selectionMode) {
    if (!element) throw std::runtime_error("select-text target element is unavailable");
    IUIAutomationTextPattern* pattern = getPattern<IUIAutomationTextPattern>(element, UIA_TextPatternId);
    if (!pattern) {
        throw std::runtime_error("select-text requires a UIA TextPattern-capable element");
    }
    IUIAutomationTextRange* document = nullptr;
    BSTR documentText = nullptr;
    HRESULT hr = pattern->get_DocumentRange(&document);
    if (SUCCEEDED(hr) && document) hr = document->GetText(-1, &documentText);
    if (FAILED(hr) || !document || !documentText) {
        if (documentText) SysFreeString(documentText);
        safeRelease(document);
        safeRelease(pattern);
        throw std::runtime_error("select-text could not read the UIA text document");
    }
    std::wstring fullText(documentText, SysStringLen(documentText));
    SysFreeString(documentText);

    std::vector<size_t> matches;
    size_t searchFrom = 0;
    while (searchFrom <= fullText.size()) {
        size_t found = fullText.find(exactText, searchFrom);
        if (found == std::wstring::npos) break;
        bool prefixMatches = prefix.empty() ||
            (found >= prefix.size() && fullText.compare(found - prefix.size(), prefix.size(), prefix) == 0);
        size_t after = found + exactText.size();
        bool suffixMatches = suffix.empty() ||
            (after + suffix.size() <= fullText.size() && fullText.compare(after, suffix.size(), suffix) == 0);
        if (prefixMatches && suffixMatches) matches.push_back(found);
        searchFrom = found + std::max<size_t>(1, exactText.size());
    }
    if (matches.empty()) {
        safeRelease(document);
        safeRelease(pattern);
        throw std::runtime_error("select-text could not find the exact text with the requested context");
    }
    if (matches.size() > 1) {
        safeRelease(document);
        safeRelease(pattern);
        throw std::runtime_error("select-text matched more than once; provide --prefix or --suffix to disambiguate");
    }

    size_t matchStart = matches.front();
    size_t matchEnd = matchStart + exactText.size();
    size_t targetStart = selectionMode == "cursor-after" ? matchEnd : matchStart;
    size_t targetEnd = selectionMode == "cursor-before" ? matchStart : matchEnd;
    if (selectionMode != "text" && selectionMode != "cursor-before" && selectionMode != "cursor-after") {
        safeRelease(document);
        safeRelease(pattern);
        throw std::runtime_error("select-text selection must be text, cursor-before, or cursor-after");
    }

    IUIAutomationTextRange* range = nullptr;
    hr = document->Clone(&range);
    if (SUCCEEDED(hr) && range) {
        hr = range->MoveEndpointByRange(
            TextPatternRangeEndpoint_End,
            document,
            TextPatternRangeEndpoint_Start);
    }
    int moved = 0;
    if (SUCCEEDED(hr)) {
        hr = range->MoveEndpointByUnit(
            TextPatternRangeEndpoint_End,
            TextUnit_Character,
            (int)targetEnd,
            &moved);
    }
    if (SUCCEEDED(hr)) {
        hr = range->MoveEndpointByUnit(
            TextPatternRangeEndpoint_Start,
            TextUnit_Character,
            (int)targetStart,
            &moved);
    }
    if (SUCCEEDED(hr)) hr = range->Select();
    safeRelease(range);
    safeRelease(document);
    safeRelease(pattern);
    if (FAILED(hr)) throw std::runtime_error("select-text could not set the requested UIA text range");
}

static bool invokeScroll(IUIAutomationElement* element, const std::string& direction, double pages) {
    IUIAutomationScrollPattern* scroll = getPattern<IUIAutomationScrollPattern>(element, UIA_ScrollPatternId);
    if (!scroll) return false;
    ScrollAmount horizontal = ScrollAmount_NoAmount;
    ScrollAmount vertical = ScrollAmount_NoAmount;
    if (direction == "up") vertical = ScrollAmount_LargeDecrement;
    else if (direction == "down") vertical = ScrollAmount_LargeIncrement;
    else if (direction == "left") horizontal = ScrollAmount_LargeDecrement;
    else if (direction == "right") horizontal = ScrollAmount_LargeIncrement;
    int repeat = std::max(1, (int)std::ceil(pages));
    bool ok = true;
    for (int i = 0; i < repeat; i++) {
        ok = SUCCEEDED(scroll->Scroll(horizontal, vertical)) && ok;
        if (i + 1 < repeat) Sleep(40);
    }
    scroll->Release();
    return ok;
}

static bool isTextCandidate(HWND rootHwnd, IUIAutomationElement* element) {
    if (!element) return false;
    UIA_HWND native = NULL;
    if (FAILED(element->get_CurrentNativeWindowHandle(&native)) || native == 0 || !IsChild(rootHwnd, (HWND)(intptr_t)native)) return false;
    std::wstring control = controlTypeName([&] { CONTROLTYPEID c = 0; element->get_CurrentControlType(&c); return c; }());
    std::wstring cls = getBstrProperty(&IUIAutomationElement::get_CurrentClassName, element);
    std::wstring hay = lowerW(control + L" " + cls);
    return hay.find(L"edit") != std::wstring::npos || hay.find(L"document") != std::wstring::npos ||
           hay.find(L"rich") != std::wstring::npos || hay.find(L"text") != std::wstring::npos;
}

static IUIAutomationElement* findTextEntryElement(IUIAutomation* uia, IUIAutomationElement* root, const WindowProcess& target) {
    DWORD pid = target.pid;
    IUIAutomationElement* focused = nullptr;
    if (GetForegroundWindow() == target.hwnd && SUCCEEDED(uia->GetFocusedElement(&focused)) && focused) {
        int focusedPid = 0;
        if (SUCCEEDED(focused->get_CurrentProcessId(&focusedPid)) && (DWORD)focusedPid == pid) {
            IUIAutomationValuePattern* value = getPattern<IUIAutomationValuePattern>(focused, UIA_ValuePatternId);
            BOOL readOnly = TRUE;
            if (value && SUCCEEDED(value->get_CurrentIsReadOnly(&readOnly)) && !readOnly) {
                value->Release();
                return focused;
            }
            safeRelease(value);
        }
    }
    safeRelease(focused);

    std::vector<IUIAutomationElement*> all;
    collectAllElements(uia, root, all);
    all.erase(std::remove_if(all.begin(), all.end(), [&](IUIAutomationElement* element) {
        int owner = 0;
        UIA_HWND native = nullptr;
        if (SUCCEEDED(element->get_CurrentProcessId(&owner)) && (DWORD)owner == pid &&
            SUCCEEDED(element->get_CurrentNativeWindowHandle(&native)) && (!native || withinRoot(target.hwnd, (HWND)native))) return false;
        element->Release();
        return true;
    }), all.end());
    IUIAutomationElement* candidate = nullptr;
    for (IUIAutomationElement* element : all) {
        IUIAutomationValuePattern* value = getPattern<IUIAutomationValuePattern>(element, UIA_ValuePatternId);
        BOOL readOnly = TRUE;
        bool writable = value && SUCCEEDED(value->get_CurrentIsReadOnly(&readOnly)) && !readOnly;
        safeRelease(value);
        CONTROLTYPEID ctid = 0;
        element->get_CurrentControlType(&ctid);
        if (writable && (ctid == UIA_EditControlTypeId || ctid == UIA_DocumentControlTypeId)) {
            candidate = element;
            break;
        }
    }
    if (!candidate) {
        for (IUIAutomationElement* element : all) {
            IUIAutomationValuePattern* value = getPattern<IUIAutomationValuePattern>(element, UIA_ValuePatternId);
            BOOL readOnly = TRUE;
            bool writable = value && SUCCEEDED(value->get_CurrentIsReadOnly(&readOnly)) && !readOnly;
            safeRelease(value);
            if (writable) {
                candidate = element;
                break;
            }
        }
    }
    for (IUIAutomationElement* element : all) if (element != candidate) element->Release();
    return candidate;
}

static HWND findTextEntryWindowHandle(IUIAutomation* uia, IUIAutomationElement* root, HWND rootHwnd, IUIAutomationElement* preferred) {
    if (isTextCandidate(rootHwnd, preferred)) {
        UIA_HWND native = NULL;
        preferred->get_CurrentNativeWindowHandle(&native);
        return (HWND)(intptr_t)native;
    }
    std::vector<IUIAutomationElement*> all;
    collectAllElements(uia, root, all);
    HWND hwnd = NULL;
    for (IUIAutomationElement* element : all) {
        if (!isTextCandidate(rootHwnd, element)) continue;
        UIA_HWND native = NULL;
        element->get_CurrentNativeWindowHandle(&native);
        hwnd = (HWND)(intptr_t)native;
        break;
    }
    for (IUIAutomationElement* element : all) element->Release();
    return hwnd;
}

static bool invokeTypeText(IUIAutomation* uia, IUIAutomationElement* root, const WindowProcess& process, const std::wstring& text) {
    IUIAutomationElement* element = findTextEntryElement(uia, root, process);
    HWND target = findTextEntryWindowHandle(uia, root, process.hwnd, element);
    if (target && sendTextToEditHandle(target, text, element)) {
        safeRelease(element);
        return true;
    }
    if (element) {
        IUIAutomationValuePattern* value = getPattern<IUIAutomationValuePattern>(element, UIA_ValuePatternId);
        BOOL readOnly = TRUE;
        if (value && SUCCEEDED(value->get_CurrentIsReadOnly(&readOnly)) && !readOnly) {
            if (!envFlag("STELLA_COMPUTER_WINDOWS_ALLOW_UIA_TEXT_FALLBACK")) {
                safeRelease(value);
                safeRelease(element);
                throw std::runtime_error("UIA ValuePattern text fallback is disabled by default because it may bring the target app to the foreground; set STELLA_COMPUTER_WINDOWS_ALLOW_UIA_TEXT_FALLBACK=1 to enable it.");
            }
            std::wstring current = getElementValue(element);
            std::wstring combined = current + text;
            BSTR next = SysAllocString(combined.c_str());
            HRESULT hr = value->SetValue(next);
            SysFreeString(next);
            safeRelease(value);
            safeRelease(element);
            return SUCCEEDED(hr);
        }
        safeRelease(value);
    }
    safeRelease(element);
    return false;
}

struct ActionProbe {
    bool cursorKnown = false;
    POINT cursor = {};
    long long foreground = 0;
};

static ActionProbe captureProbe() {
    ActionProbe probe;
    probe.cursorKnown = !!GetCursorPos(&probe.cursor);
    probe.foreground = (long long)GetForegroundWindow();
    return probe;
}

static std::string receiptJson(
    const ActionProbe& before,
    const std::string& route,
    const std::string& dispatch,
    const AdaptiveSettle* settle,
    bool deferred,
    unsigned long long baselineRevision,
    unsigned long long finalRevision,
    int pendingActionCount) {
    POINT after = {};
    bool afterKnown = !!GetCursorPos(&after);
    bool cursorMoved = !before.cursorKnown || !afterKnown || before.cursor.x != after.x || before.cursor.y != after.y;
    bool foregroundChanged = before.foreground != (long long)GetForegroundWindow();
    std::ostringstream out;
    out << "{\"ok\":true,\"route\":" << jsonString(route)
        << ",\"dispatch\":" << jsonString(dispatch)
        << ",\"lane\":\"same_session\",\"background_safe\":" << ((!cursorMoved && !foregroundChanged) ? "true" : "false")
        << ",\"cursor_moved\":" << (cursorMoved ? "true" : "false")
        << ",\"foreground_changed\":" << (foregroundChanged ? "true" : "false")
        << ",\"session\":\"parent\""
        << ",\"deferred\":" << (deferred ? "true" : "false")
        << ",\"baselineRevision\":" << baselineRevision
        << ",\"finalRevision\":" << finalRevision
        << ",\"pendingActionCount\":" << pendingActionCount;
    if (settle) {
        out << ",\"settle\":{\"observed\":" << (settle->observed ? "true" : "false")
            << ",\"quietMs\":" << adaptiveQuietMs
            << ",\"waitedMs\":" << settle->waitedMs
            << ",\"eventCount\":" << settle->eventCount
            << ",\"timedOut\":" << (settle->timedOut ? "true" : "false")
            << ",\"reason\":" << jsonString(settle->timedOut ? "uia-event-timeout" : "uia-event-quiet")
            << ",\"baselineRevision\":" << settle->baselineRevision
            << ",\"finalRevision\":" << settle->finalRevision
            << ",\"pendingActionCount\":" << settle->pendingActionCount << "}";
    }
    out << "}";
    return out.str();
}

static std::string elementJson(const ElementRecord& record) {
    std::ostringstream out;
    out << "{\"index\":" << record.index << ",\"runtimeId\":[";
    for (size_t i = 0; i < record.runtimeId.size(); i++) {
        if (i) out << ",";
        out << record.runtimeId[i];
    }
    out << "],\"automationId\":" << jsonString(toUtf8(record.automationId))
        << ",\"name\":" << jsonString(toUtf8(record.name))
        << ",\"controlType\":" << jsonString(toUtf8(record.controlType))
        << ",\"localizedControlType\":" << jsonString(toUtf8(record.localizedControlType))
        << ",\"className\":" << jsonString(toUtf8(record.className))
        << ",\"value\":" << jsonString(toUtf8(record.value))
        << ",\"nativeWindowHandle\":" << record.nativeWindowHandle
        << ",\"frame\":" << frameJson(record.frame)
        << ",\"actions\":[";
    for (size_t i = 0; i < record.actions.size(); i++) {
        if (i) out << ",";
        out << jsonString(record.actions[i]);
    }
    out << "]}";
    return out.str();
}

static std::string snapshotJson(const Snapshot& snapshot) {
    std::ostringstream out;
    out << "{\"app\":{\"name\":" << jsonString(toUtf8(snapshot.appName))
        << ",\"bundleIdentifier\":" << jsonString(toUtf8(snapshot.appName))
        << ",\"pid\":" << snapshot.pid << "},\"windowId\":" << snapshot.windowId
        << ",\"windowTitle\":" << jsonString(toUtf8(snapshot.windowTitle))
        << ",\"popupState\":" << jsonString(snapshot.popupState)
        << ",\"windowBounds\":" << frameJson(snapshot.windowBounds)
        << ",\"screenshotPngBase64\":";
    if (snapshot.screenshotBase64.empty()) out << "null";
    else out << jsonString(snapshot.screenshotBase64);
    out << ",\"treeLines\":[";
    for (size_t i = 0; i < snapshot.treeLines.size(); i++) {
        if (i) out << ",";
        out << jsonString(snapshot.treeLines[i]);
    }
    out << "],\"focusedSummary\":";
    if (snapshot.focusedSummary.empty()) out << "null";
    else out << jsonString(toUtf8(snapshot.focusedSummary));
    out << ",\"selectedText\":";
    if (snapshot.selectedText.empty()) out << "null";
    else out << jsonString(toUtf8(snapshot.selectedText));
    out << ",\"appInstructions\":";
    if (snapshot.appInstructions.empty()) out << "null";
    else out << jsonString(snapshot.appInstructions);
    out << ",\"revision\":" << snapshot.revision
        << ",\"materializedRevision\":" << snapshot.materializedRevision
        << ",\"cacheHit\":" << (snapshot.cacheHit ? "true" : "false")
        << ",\"cacheKey\":" << jsonString(snapshot.cacheKey)
        << ",\"pendingActionCount\":" << snapshot.pendingActionCount
        << ",\"screenshotPolicy\":" << jsonString(snapshot.screenshotPolicy)
        << ",\"screenshot\":";
    if (snapshot.screenshotWidth <= 0 || snapshot.screenshotHeight <= 0) {
        out << "null";
    } else {
        out << "{\"widthPx\":" << snapshot.screenshotWidth
            << ",\"heightPx\":" << snapshot.screenshotHeight << "}";
    }
    out << ",\"reliability\":{\"uiaEventsObserved\":" << (snapshot.uiaEventsObserved ? "true" : "false")
        << ",\"elementCacheValidated\":" << (snapshot.elementCacheValidated ? "true" : "false")
        << ",\"perMonitorDpiAware\":" << (processPerMonitorDpiAware ? "true" : "false")
        << ",\"screenshotLongEdgeCapPx\":" << screenshotLongEdgeCapPx
        << ",\"settleWaitedMs\":" << snapshot.settleWaitedMs
        << ",\"settleEventCount\":" << snapshot.settleEventCount
        << ",\"settleTimedOut\":" << (snapshot.settleTimedOut ? "true" : "false")
        << ",\"settleBaselineRevision\":" << snapshot.settleBaselineRevision
        << ",\"settleFinalRevision\":" << snapshot.settleFinalRevision << "}";
    out << ",\"warnings\":[";
    for (size_t i = 0; i < snapshot.warnings.size(); i++) {
        if (i) out << ",";
        out << jsonString(snapshot.warnings[i]);
    }
    out << "],\"capture\":{\"method\":";
    if (snapshot.captureMethod.empty()) out << "null";
    else out << jsonString(snapshot.captureMethod);
    out << ",\"occluded\":false}";
    out << ",\"elements\":[";
    for (size_t i = 0; i < snapshot.elements.size(); i++) {
        if (i) out << ",";
        out << elementJson(snapshot.elements[i]);
    }
    out << "]}";
    return out.str();
}

static std::string listAppsText(IUIAutomation* uia) {
    std::vector<WindowProcess> windows = listWindowProcesses(uia);
    std::sort(windows.begin(), windows.end(), [](const WindowProcess& a, const WindowProcess& b) {
        if (lowerW(a.processName) == lowerW(b.processName)) return a.pid < b.pid;
        return lowerW(a.processName) < lowerW(b.processName);
    });
    std::ostringstream out;
    for (size_t i = 0; i < windows.size(); i++) {
        if (i) out << "\n";
        std::string title = toUtf8(windows[i].title.empty() ? L"untitled" : windows[i].title);
        std::string name = toUtf8(windows[i].processName);
        out << name << " -- " << name << " [running, pid=" << windows[i].pid
            << ", target=hwnd:" << hwndValue(windows[i].hwnd) << ", window=" << title << "]";
    }
    return out.str();
}

static std::wstring classNameForWindow(HWND hwnd) {
    wchar_t buffer[256] = {};
    int length = GetClassNameW(hwnd, buffer, (int)(sizeof(buffer) / sizeof(buffer[0])));
    return length > 0 ? std::wstring(buffer, buffer + length) : L"";
}

static std::string windowRecordJson(const WindowProcess& window) {
    RECT rect = {};
    Frame bounds;
    if (GetWindowRect(window.hwnd, &rect)) bounds = frameFromRect(rect);
    std::ostringstream out;
    out << "{\"pid\":" << window.pid
        << ",\"windowId\":" << hwndValue(window.hwnd)
        << ",\"app\":" << jsonString(toUtf8(window.processName))
        << ",\"title\":" << jsonString(toUtf8(window.title))
        << ",\"bounds\":" << frameJson(bounds)
        << ",\"foreground\":" << (GetForegroundWindow() == window.hwnd ? "true" : "false")
        << ",\"className\":" << jsonString(toUtf8(classNameForWindow(window.hwnd)))
        << "}";
    return out.str();
}

static std::string listWindowsText(IUIAutomation* uia) {
    std::vector<WindowProcess> windows = listWindowProcesses(uia);
    std::sort(windows.begin(), windows.end(), [](const WindowProcess& a, const WindowProcess& b) {
        if (lowerW(a.processName) == lowerW(b.processName)) return hwndValue(a.hwnd) < hwndValue(b.hwnd);
        return lowerW(a.processName) < lowerW(b.processName);
    });
    std::ostringstream out;
    for (size_t i = 0; i < windows.size(); i++) {
        if (i) out << "\n";
        RECT rect = {};
        Frame bounds;
        if (GetWindowRect(windows[i].hwnd, &rect)) bounds = frameFromRect(rect);
        std::string title = toUtf8(windows[i].title.empty() ? L"untitled" : windows[i].title);
        std::string name = toUtf8(windows[i].processName);
        out << name << " -- " << title << " [pid=" << windows[i].pid
            << ", window-id=" << hwndValue(windows[i].hwnd)
            << ", target=hwnd:" << hwndValue(windows[i].hwnd);
        if (bounds.present) {
            out << ", bounds=" << (int)std::round(bounds.x) << "," << (int)std::round(bounds.y)
                << " " << (int)std::round(bounds.width) << "x" << (int)std::round(bounds.height);
        }
        out << ", class=" << toUtf8(classNameForWindow(windows[i].hwnd)) << "]";
    }
    return out.str();
}

static std::string listWindowsJson(IUIAutomation* uia) {
    std::vector<WindowProcess> windows = listWindowProcesses(uia);
    std::sort(windows.begin(), windows.end(), [](const WindowProcess& a, const WindowProcess& b) {
        if (lowerW(a.processName) == lowerW(b.processName)) return hwndValue(a.hwnd) < hwndValue(b.hwnd);
        return lowerW(a.processName) < lowerW(b.processName);
    });
    std::ostringstream out;
    out << "{\"ok\":true,\"text\":" << jsonString(listWindowsText(uia)) << ",\"windows\":[";
    for (size_t i = 0; i < windows.size(); i++) {
        if (i) out << ",";
        out << windowRecordJson(windows[i]);
    }
    out << "]}";
    return out.str();
}

static std::string doctorText(IUIAutomation* uia) {
    DWORD sessionId = 0;
    bool hasSession = !!ProcessIdToSessionId(GetCurrentProcessId(), &sessionId);
    HDESK inputDesktop = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
    bool hasInputDesktop = inputDesktop != NULL;
    if (inputDesktop) CloseDesktop(inputDesktop);
    std::vector<WindowProcess> windows = listWindowProcesses(uia);
    DWORD foregroundPid = 0;
    HWND foreground = GetForegroundWindow();
    if (foreground) GetWindowThreadProcessId(foreground, &foregroundPid);

    std::ostringstream out;
    out << "Windows runtime: stella-computer-helper.exe\n";
    out << "UI Automation: available\n";
    out << "Process session: " << (hasSession ? std::to_string(sessionId) : "unknown");
    if (hasSession && sessionId == 0) out << " (not an interactive user desktop)";
    out << "\n";
    out << "Interactive desktop: " << (hasInputDesktop ? "available" : "not available") << "\n";
    out << "Process integrity: " << integrityName(integrityRidForProcess(GetCurrentProcessId())) << "\n";
    out << "Visible top-level windows: " << windows.size() << "\n";
    if (foreground) {
        out << "Foreground window: target=hwnd:" << hwndValue(foreground) << " pid=" << foregroundPid << "\n";
    }
    out << "Background input: Win32 messages can be blocked by higher-integrity target apps; Stella reports that instead of pretending the click worked.";
    return out.str();
}

static long long operationWindowId(const Json& operation) {
    const Json* value = operation.get("windowId");
    return value && value->type == Json::Number ? (long long)value->numberValue : 0;
}

static std::string failJson(const std::string& error) {
    return "{\"ok\":false,\"error\":" + jsonString(error) + "}";
}

static std::string okSnapshotJson(const Snapshot& snapshot) {
    return "{\"ok\":true,\"snapshot\":" + snapshotJson(snapshot) + "}";
}

static std::string executeOperation(IUIAutomation* uia, const Json& operation);

static std::string executeBatchOperation(IUIAutomation* uia, const Json& operation) {
    const Json* commands = operation.get("commands");
    if (!commands || commands->type != Json::Array) {
        throw std::runtime_error("batch commands must be an array");
    }
    if (commands->arrayValue.empty() || commands->arrayValue.size() > 64) {
        throw std::runtime_error("batch commands must contain between 1 and 64 operations");
    }

    std::ostringstream results;
    size_t completed = 0;
    std::string failure;
    for (size_t index = 0; index < commands->arrayValue.size(); index++) {
        const Json& command = commands->arrayValue[index];
        if (command.type != Json::Object) {
            failure = "batch command " + std::to_string(index) + " must be an object";
        } else if (command.str("tool") == "batch") {
            failure = "nested batch operations are not supported";
        }

        std::string result;
        if (failure.empty()) {
            try {
                result = executeOperation(uia, command);
                JsonParser parser(result);
                Json parsed = parser.parseValue();
                const Json* ok = parsed.get("ok");
                if (!ok || ok->type != Json::Bool || !ok->boolValue) {
                    const Json* error = parsed.get("error");
                    failure = error && error->type == Json::String
                        ? error->stringValue
                        : "batch command " + std::to_string(index) + " failed";
                }
            } catch (const std::exception& error) {
                failure = error.what();
            }
        }

        if (index) results << ",";
        results << "{\"index\":" << index;
        if (failure.empty()) {
            results << ",\"ok\":true,\"result\":" << result << "}";
            completed += 1;
            continue;
        }
        results << ",\"ok\":false,\"error\":" << jsonString(failure) << "}";
        break;
    }
    std::ostringstream out;
    out << "{\"ok\":" << (failure.empty() ? "true" : "false")
        << ",\"completed\":" << completed
        << ",\"results\":[" << results.str() << "]";
    if (!failure.empty()) out << ",\"error\":" << jsonString(failure);
    out << "}";
    return out.str();
}

struct DaemonOptions {
    std::wstring pipeName;
    std::wstring pidFile;
};

static bool writeDaemonPidFile(const std::wstring& path, const std::string& text) {
    HANDLE file = CreateFileW(path.c_str(), GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (file == INVALID_HANDLE_VALUE) return false;
    DWORD written = 0;
    BOOL ok = WriteFile(file, text.data(), (DWORD)text.size(), &written, NULL);
    // The runtime compares the PID file's mtime with the executable's to detect
    // upgrades. An archive extracted with a future timestamp must not cause a
    // daemon restart (and loss of all UIA revisions) on every request.
    std::vector<wchar_t> pathBuffer(32768);
    DWORD length = GetModuleFileNameW(nullptr, pathBuffer.data(), (DWORD)pathBuffer.size());
    WIN32_FILE_ATTRIBUTE_DATA attributes{};
    FILETIME now{};
    GetSystemTimeAsFileTime(&now);
    if (ok && length && length < pathBuffer.size() &&
        GetFileAttributesExW(pathBuffer.data(), GetFileExInfoStandard, &attributes) &&
        CompareFileTime(&attributes.ftLastWriteTime, &now) > 0) {
        SetFileTime(file, nullptr, nullptr, &attributes.ftLastWriteTime);
    }
    CloseHandle(file);
    return ok && written == text.size();
}

static DaemonOptions parseDaemonOptions(int argc, char** argv) {
    DaemonOptions options;
    for (int i = 2; i + 1 < argc; i++) {
        std::string key = argv[i] ? argv[i] : "";
        std::wstring value = toWide(argv[i + 1] ? argv[i + 1] : "");
        if (key == "--pipe-name") {
            options.pipeName = value;
            i++;
        } else if (key == "--pid-file") {
            options.pidFile = value;
            i++;
        }
    }
    if (options.pipeName.empty() || options.pidFile.empty()) {
        throw std::runtime_error("stella-computer-helper daemon requires --pipe-name and --pid-file.");
    }
    return options;
}

static std::string daemonEnvelope(long long seq, int status, const std::string& stdoutText, const std::string& stderrText) {
    std::ostringstream out;
    out << "{\"seq\":" << seq
        << ",\"status\":" << status
        << ",\"stdout\":" << jsonString(stdoutText)
        << ",\"stderr\":" << jsonString(stderrText)
        << "}";
    return out.str();
}

static std::string readPipeRequest(HANDLE pipe) {
    std::string request;
    char buffer[4096];
    while (true) {
        DWORD read = 0;
        BOOL ok = ReadFile(pipe, buffer, sizeof(buffer), &read, NULL);
        if (!ok || read == 0) break;
        request.append(buffer, buffer + read);
        if (request.find('\n') != std::string::npos) break;
    }
    size_t newline = request.find('\n');
    if (newline != std::string::npos) request.resize(newline);
    return request;
}

static void writePipeResponse(HANDLE pipe, const std::string& response) {
    std::string text = response + "\n";
    DWORD written = 0;
    WriteFile(pipe, text.data(), (DWORD)text.size(), &written, NULL);
    FlushFileBuffers(pipe);
}

static std::string executeDaemonPayload(IUIAutomation* uia, const std::string& payload) {
    if (payload.empty()) return "";
    try {
        JsonParser parser(payload);
        Json request = parser.parseValue();
        long long seq = (long long)request.num("seq", 0);
        const Json* operation = request.get("operation");
        if (!operation || operation->type != Json::Object) {
            return daemonEnvelope(seq, 1, "", "invalid daemon request");
        }
        try {
            return daemonEnvelope(seq, 0, executeOperation(uia, *operation), "");
        } catch (const std::exception& error) {
            return daemonEnvelope(seq, 0, failJson(error.what()), "");
        }
    } catch (const std::exception& error) {
        return daemonEnvelope(0, 1, "", error.what());
    }
}

static int runDaemon(IUIAutomation* uia, const DaemonOptions& options) {
    writeDaemonPidFile(options.pidFile, std::to_string(GetCurrentProcessId()));
    while (true) {
        HANDLE pipe = CreateNamedPipeW(
            options.pipeName.c_str(),
            PIPE_ACCESS_DUPLEX,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
            1,
            1024 * 1024,
            1024 * 1024,
            0,
            NULL
        );
        if (pipe == INVALID_HANDLE_VALUE) {
            Sleep(200);
            continue;
        }
        BOOL connected = ConnectNamedPipe(pipe, NULL) ? TRUE : (GetLastError() == ERROR_PIPE_CONNECTED);
        if (connected) {
            std::string request = readPipeRequest(pipe);
            std::string response = executeDaemonPayload(uia, request);
            if (!response.empty()) writePipeResponse(pipe, response);
        }
        DisconnectNamedPipe(pipe);
        CloseHandle(pipe);
    }
}

static int operationElementIndex(const Json& operation) {
    const Json* element = operation.get("element");
    return element ? (int)element->num("index", -1) : -1;
}

static bool operationBool(const Json& operation, const std::string& key, bool fallback = false) {
    const Json* value = operation.get(key);
    return value && value->type == Json::Bool ? value->boolValue : fallback;
}

static std::string operationScreenshotPolicy(const Json& operation) {
    std::string policy = operation.str("screenshot_policy", "always");
    if (policy != "auto" && policy != "always" && policy != "never") {
        throw std::runtime_error("screenshot_policy must be auto, always, or never");
    }
    return policy;
}

static bool isAtomicActionTool(const std::string& tool) {
    return tool == "click" || tool == "perform_secondary_action" ||
        tool == "scroll" || tool == "drag" || tool == "type_text" ||
        tool == "press_key" || tool == "set_value" || tool == "select_text";
}

static std::string staleObservationJson(
    const Json& precondition,
    unsigned long long currentRevision,
    const std::string& reason) {
    std::ostringstream out;
    out << "{\"ok\":false,\"code\":\"stale_observation\",\"error\":"
        << jsonString(reason)
        << ",\"observed_state_id\":" << jsonString(precondition.str("state_id"))
        << ",\"current_revision\":" << currentRevision << "}";
    return out.str();
}

static std::string validateAtomicPrecondition(
    IUIAutomation* uia,
    const Json& command,
    const Json& precondition) {
    const Json* expectedPidValue = precondition.get("target_pid");
    const Json* expectedRevisionValue = precondition.get("revision");
    const Json* expectedMaterializedValue = precondition.get("materialized_revision");
    if (precondition.str("state_id").empty() ||
        !expectedPidValue || expectedPidValue->type != Json::Number ||
        !expectedRevisionValue || expectedRevisionValue->type != Json::Number ||
        !expectedMaterializedValue || expectedMaterializedValue->type != Json::Number) {
        throw std::runtime_error(
            "atomic action precondition requires state_id, target_pid, revision, and materialized_revision");
    }

    std::wstring app = toWide(command.str("app"));
    long long windowId = operationWindowId(command);
    WindowProcess process = resolveApp(uia, app, windowId);
    TargetState& targetState = targetStateFor(uia, process);
    unsigned long long currentRevision = targetState.tracker
        ? targetState.tracker->revision.load()
        : 0;
    unsigned long long expectedPid = (unsigned long long)expectedPidValue->numberValue;
    unsigned long long expectedRevision =
        (unsigned long long)expectedRevisionValue->numberValue;
    unsigned long long expectedMaterialized =
        (unsigned long long)expectedMaterializedValue->numberValue;
    if ((unsigned long long)process.pid != expectedPid) {
        return staleObservationJson(
            precondition,
            currentRevision,
            "Observed Windows target process changed before dispatch.");
    }
    const Json* expectedWindowValue = precondition.get("window_id");
    if (expectedWindowValue) {
        if (expectedWindowValue->type != Json::Number) {
            throw std::runtime_error("atomic action window_id precondition must be a number");
        }
        if ((unsigned long long)hwndValue(process.hwnd) !=
            (unsigned long long)expectedWindowValue->numberValue) {
            return staleObservationJson(
                precondition,
                currentRevision,
                "Observed Windows target window changed before dispatch.");
        }
    }
    const Frame bounds = parseFrame(&command, "windowBounds");
    if (bounds.present) {
        const std::string reason = dispatchBlocker(process, command, bounds, pointerTarget(command, bounds));
        if (!reason.empty()) return staleObservationJson(precondition, currentRevision, reason);
    }
    // Window-scoped actions tolerate unrelated UIA churn. The target and
    // dispatch checks above still apply, as does live element resolution.
    if (precondition.str("scope") != "window" &&
        (currentRevision != expectedRevision || targetState.materializedRevision != expectedMaterialized)) {
        return staleObservationJson(
            precondition,
            currentRevision,
            "Observed Windows app state changed before dispatch.");
    }
    return "";
}

static std::string executeAtomicActionOperation(IUIAutomation* uia, const Json& operation) {
    const Json* command = operation.get("command");
    const Json* precondition = operation.get("precondition");
    if (!command || command->type != Json::Object ||
        !precondition || precondition->type != Json::Object) {
        throw std::runtime_error("atomic_action requires command and precondition objects");
    }
    if (!isAtomicActionTool(command->str("tool"))) {
        throw std::runtime_error("atomic_action requires one supported mutating command");
    }
    std::string stale = validateAtomicPrecondition(uia, *command, *precondition);
    if (!stale.empty()) return stale;
    return executeOperation(uia, *command);
}

static std::string executeAtomicBatchOperation(IUIAutomation* uia, const Json& operation) {
    const Json* commands = operation.get("commands");
    if (!commands || commands->type != Json::Array) {
        throw std::runtime_error("atomic_batch commands must be an array");
    }
    if (commands->arrayValue.empty() || commands->arrayValue.size() > 64) {
        throw std::runtime_error("atomic_batch commands must contain between 1 and 64 operations");
    }

    for (size_t index = 0; index < commands->arrayValue.size(); index++) {
        const Json& item = commands->arrayValue[index];
        const Json* command = item.get("command");
        const Json* precondition = item.get("precondition");
        if (item.type != Json::Object || !command || command->type != Json::Object ||
            !precondition || precondition->type != Json::Object) {
            throw std::runtime_error(
                "atomic_batch command " + std::to_string(index) +
                " requires command and precondition objects");
        }
        if (!isAtomicActionTool(command->str("tool"))) {
            throw std::runtime_error(
                "atomic_batch command " + std::to_string(index) +
                " is not a supported mutating command");
        }
        std::string stale = validateAtomicPrecondition(uia, *command, *precondition);
        if (!stale.empty()) return stale;
    }

    std::ostringstream results;
    size_t completed = 0;
    std::string failure;
    for (size_t index = 0; index < commands->arrayValue.size(); index++) {
        const Json& command = *commands->arrayValue[index].get("command");
        std::string result;
        try {
            result = executeOperation(uia, command);
            JsonParser parser(result);
            Json parsed = parser.parseValue();
            const Json* ok = parsed.get("ok");
            if (!ok || ok->type != Json::Bool || !ok->boolValue) {
                const Json* error = parsed.get("error");
                failure = error && error->type == Json::String
                    ? error->stringValue
                    : "atomic_batch command " + std::to_string(index) + " failed";
            }
        } catch (const std::exception& error) {
            failure = error.what();
        }

        if (index) results << ",";
        results << "{\"index\":" << index;
        if (failure.empty()) {
            results << ",\"ok\":true,\"result\":" << result << "}";
            completed += 1;
            continue;
        }
        results << ",\"ok\":false,\"error\":" << jsonString(failure) << "}";
        break;
    }
    std::ostringstream out;
    out << "{\"ok\":" << (failure.empty() ? "true" : "false")
        << ",\"completed\":" << completed
        << ",\"results\":[" << results.str() << "]";
    if (!failure.empty()) out << ",\"error\":" << jsonString(failure);
    out << "}";
    return out.str();
}

static std::string executeOperation(IUIAutomation* uia, const Json& operation) {
    std::string tool = operation.str("tool");
    if (tool == "atomic_action") {
        return executeAtomicActionOperation(uia, operation);
    }
    if (tool == "atomic_batch") {
        return executeAtomicBatchOperation(uia, operation);
    }
    if (tool == "batch") {
        return executeBatchOperation(uia, operation);
    }
    if (tool == "list_apps") {
        return "{\"ok\":true,\"text\":" + jsonString(listAppsText(uia)) + "}";
    }
    if (tool == "list_windows") {
        return listWindowsJson(uia);
    }
    if (tool == "doctor") {
        return "{\"ok\":true,\"text\":" + jsonString(doctorText(uia)) + "}";
    }
    std::wstring app = toWide(operation.str("app"));
    long long windowId = operationWindowId(operation);
    if (tool == "get_app_state") {
        if (operationBool(operation, "resolve_only")) {
            WindowProcess process = resolveApp(uia, app, windowId);
            Snapshot identity;
            identity.appName = process.processName;
            identity.pid = process.pid;
            identity.windowId = hwndValue(process.hwnd);
            return okSnapshotJson(identity);
        }
        return okSnapshotJson(buildSnapshot(uia, app, windowId, operationScreenshotPolicy(operation), operationBool(operation, "visual_only")));
    }
    if (tool == "launch_app") {
        const Json* startMinimizedValue = operation.get("start_minimized");
        bool startMinimized = startMinimizedValue && startMinimizedValue->type == Json::Bool && startMinimizedValue->boolValue;
        WindowProcess launched = launchApp(uia, app, startMinimized);
        Snapshot snapshot = buildSnapshot(uia, app, hwndValue(launched.hwnd), "always");
        std::ostringstream out;
        out << "{\"ok\":true,\"text\":"
            << jsonString("Launched " + toUtf8(launched.processName) + " target=hwnd:" + std::to_string(hwndValue(launched.hwnd)))
            << ",\"windows\":[" << windowRecordJson(launched) << "]"
            << ",\"snapshot\":" << snapshotJson(snapshot) << "}";
        return out.str();
    }

    WindowProcess process = resolveApp(uia, app, windowId);
    TargetState& targetState = targetStateFor(uia, process);
    IUIAutomationElement* root = targetState.root;
    if (root) root->AddRef();
    IUIAutomationElement* element = nullptr;
    try {
    const Json* elementJsonValue = operation.get("element");
    element = findValidatedCachedElement(targetState, elementJsonValue);
    if (!element && root) element = findElement(uia, root, elementJsonValue);
    if (elementJsonValue && !element) throw std::runtime_error("The selected element disappeared. Observe the window again.");
    Frame windowFrame = parseFrame(&operation, "windowBounds");
    if (!windowFrame.present) windowFrame = windowBounds(process.hwnd, root);
    const PointerTarget pointer = pointerTarget(operation, windowFrame);
    ActionProbe probe = captureProbe();
    unsigned long long baselineRevision = targetState.tracker ? targetState.tracker->revision.load() : 0;
    unsigned long long baselineEventCount = targetState.tracker ? targetState.tracker->eventCount.load() : 0;
    std::string route = "unknown";
    std::string dispatch = operation.str("dispatch", "background");
    if (dispatch != "background" && dispatch != "foreground" && dispatch != "auto") {
        throw std::runtime_error("unsupported dispatch mode: " + dispatch);
    }

    const std::string blocker = dispatchBlocker(process, operation, windowFrame, pointer);
    if (!blocker.empty()) throw std::runtime_error(blocker);
    if (targetState.tracker && targetState.tracker->revision.load() != baselineRevision) {
        throw std::runtime_error("Target changed during dispatch preparation. Observe it again.");
    }
    if (gAgentCursorOverlay && pointer.present && (tool == "click" || tool == "drag")) {
        gAgentCursorOverlay->moveTo(pointer.start, process.hwnd);
    }

    if (tool == "click") {
        std::string button = operation.str("mouse_button", "left");
        bool handled = false;
        const std::wstring pointerClass = classNameForWindow(process.hwnd);
        if (pointerClass == L"#32768" && dispatch != "foreground") {
            if (!pointer.present || button != "left" || operation.num("click_count", 1) != 1) {
                throw std::runtime_error("background_unavailable: Native popup menus require a single left click.");
            }
            ensureCanPostMessages(process.pid);
            selectMenuItem(process.hwnd, pointer.start);
            route = "hwnd.postmessage.menu";
            handled = true;
        } else if (pointerClass != L"ComboLBox" && element && button != "right" && button != "middle") {
            handled = invokePreferredClick(element);
            if (handled) route = "uia.pattern.click";
        }
        if (!handled) {
            if (!pointer.present) throw std::runtime_error("The element has no clickable bounds. Observe the window again.");
            POINT point = pointer.start;
            int clickCount = (int)operation.num("click_count", 1);
            if (dispatch != "foreground" && pointerClass != L"ComboLBox" && button == "left" && clickCount == 1) {
                handled = invokeClickableElementAtPoint(targetState, point, windowFrame);
                if (handled) route = "uia.hit_test.click";
            }
            if (!handled) {
                if (shouldUseForegroundDispatch(process, "mouse", dispatch)) {
                    sendForegroundClick(process.hwnd, point, button, clickCount);
                    route = "foreground.sendinput.click";
                } else {
                    ensureCanPostMessages(process.pid);
                    sendMouseClick(process.hwnd, point, button, clickCount);
                    route = "hwnd.postmessage.click";
                }
            }
        }
    } else if (tool == "perform_secondary_action") {
        if (!element) throw std::runtime_error("unknown element_index '" + std::to_string(operationElementIndex(operation)) + "'");
        std::string action = operation.str("action");
        invokeSecondaryAction(element, action, operationElementIndex(operation));
        route = "uia.secondary_action." + action;
    } else if (tool == "scroll") {
        std::string direction = operation.str("direction", "down");
        double pages = operation.num("pages", 1);
        bool handled = element && invokeScroll(element, direction, pages);
        if (handled) {
            route = "uia.scroll";
        } else {
            POINT point = pointer.start;
            if (shouldUseForegroundDispatch(process, "scroll", dispatch)) {
                sendForegroundScroll(process.hwnd, point, direction, pages);
                route = "foreground.sendinput.scroll";
            } else {
                ensureCanPostMessages(process.pid);
                sendScroll(process.hwnd, point, direction, pages);
                route = "hwnd.postmessage.scroll";
            }
        }
    } else if (tool == "drag") {
        if (shouldUseForegroundDispatch(process, "drag", dispatch)) {
            sendForegroundDrag(process.hwnd, pointer.path);
            route = "foreground.sendinput.drag";
        } else {
            ensureCanPostMessages(process.pid);
            sendDrag(process.hwnd, pointer.path);
            route = "hwnd.postmessage.drag";
        }
    } else if (tool == "type_text") {
        std::wstring text = toWide(operation.str("text"));
        if (root && invokeTypeText(uia, root, process, text)) route = "uia_or_hwnd.text_target";
        else {
            if (shouldUseForegroundDispatch(process, "text", dispatch)) {
                sendForegroundText(process.hwnd, text);
                route = "foreground.sendinput.text";
            } else {
                ensureCanPostMessages(process.pid);
                sendText(process.hwnd, text);
                route = "hwnd.postmessage.text";
            }
        }
    } else if (tool == "press_key") {
        if (shouldUseForegroundDispatch(process, "keyboard", dispatch)) {
            sendKey(process.hwnd, operation.str("key"), keyHoldMs(operation), true);
            route = "foreground.sendinput.key";
        } else {
            ensureCanPostMessages(process.pid);
            sendKey(process.hwnd, operation.str("key"), keyHoldMs(operation), false);
            route = "hwnd.postmessage.key";
        }
    } else if (tool == "set_value") {
        if (!element) throw std::runtime_error("unknown element_index '" + std::to_string(operationElementIndex(operation)) + "'");
        IUIAutomationValuePattern* value = getPattern<IUIAutomationValuePattern>(element, UIA_ValuePatternId);
        if (!value) throw std::runtime_error("Cannot set a value for an element that is not settable");
        std::wstring next = toWide(operation.str("value"));
        BSTR bstr = SysAllocString(next.c_str());
        HRESULT hr = value->SetValue(bstr);
        SysFreeString(bstr);
        value->Release();
        if (FAILED(hr)) throw std::runtime_error("Cannot set a value for an element that is not settable");
        route = "uia.value.set";
    } else if (tool == "select_text") {
        if (!element) throw std::runtime_error("unknown element_index '" + std::to_string(operationElementIndex(operation)) + "'");
        selectExactText(
            element,
            toWide(operation.str("text")),
            toWide(operation.str("prefix")),
            toWide(operation.str("suffix")),
            operation.str("selection", "text"));
        route = "uia.text.select";
    } else {
        throw std::runtime_error("unsupportedTool(\"" + tool + "\")");
    }

    if (targetState.pendingActionCount == 0) {
        targetState.pendingBaselineRevision = baselineRevision;
        targetState.pendingBaselineEventCount = baselineEventCount;
    }
    targetState.lastActionBaselineEventCount = baselineEventCount;
    targetState.pendingActionCount += 1;
    targetState.visualContextNeeded = targetState.visualContextNeeded ||
        tool == "click" || tool == "scroll" || tool == "drag" ||
        tool == "press_key" || tool == "perform_secondary_action";
    if (targetState.tracker) targetState.tracker->invalidateForAction();
    unsigned long long invalidatedRevision = targetState.tracker
        ? targetState.tracker->revision.load()
        : baselineRevision + 1;
    bool deferred = operationBool(operation, "defer_observation");
    if (deferred) {
        std::string response = "{\"ok\":true,\"receipt\":" +
            receiptJson(probe, route, dispatch, nullptr, true, baselineRevision, invalidatedRevision, targetState.pendingActionCount) +
            ",\"revision\":" + std::to_string(invalidatedRevision) + ",\"deferred\":true}";
        safeRelease(element);
        safeRelease(root);
        return response;
    }

    AdaptiveSettle settle = waitForTargetQuiet(
        uia,
        targetState,
        targetState.pendingBaselineRevision,
        targetState.pendingBaselineEventCount);
    Snapshot refreshed = snapshotForTarget(uia, targetState, operationScreenshotPolicy(operation));
    refreshed.settleWaitedMs = settle.waitedMs;
    refreshed.settleEventCount = settle.eventCount;
    refreshed.settleTimedOut = settle.timedOut;
    refreshed.settleBaselineRevision = settle.baselineRevision;
    refreshed.settleFinalRevision = settle.finalRevision;
    std::string response = "{\"ok\":true,\"receipt\":" +
        receiptJson(probe, route, dispatch, &settle, false, baselineRevision, settle.finalRevision, targetState.pendingActionCount) +
        ",\"revision\":" + std::to_string(settle.finalRevision) +
        ",\"deferred\":false,\"snapshot\":" + snapshotJson(refreshed) + "}";
    targetState.pendingActionCount = 0;
    targetState.visualContextNeeded = false;
    safeRelease(element);
    safeRelease(root);
    return response;
    } catch (...) {
        safeRelease(element);
        safeRelease(root);
        throw;
    }
}

int main(int argc, char** argv) {
    processPerMonitorDpiAware = enablePerMonitorDpiAwareness();
    SetConsoleOutputCP(CP_UTF8);
    bool daemonMode = argc >= 2 && std::string(argv[1] ? argv[1] : "") == "daemon";
    if (!daemonMode && argc != 2) {
        printf("%s\n", failJson("Usage: stella-computer-helper.exe <operation.json> | daemon --pipe-name PIPE --pid-file PATH").c_str());
        return 0;
    }

    ComInit com;
    if (!com.ok) {
        printf("%s\n", failJson("COM initialization failed").c_str());
        return 0;
    }

    ULONG_PTR gdiplusToken = 0;
    Gdiplus::GdiplusStartupInput gdiplusInput;
    Gdiplus::GdiplusStartup(&gdiplusToken, &gdiplusInput, NULL);

    IUIAutomation* uia = nullptr;
    HRESULT hr = CoCreateInstance(__uuidof(CUIAutomation), NULL, CLSCTX_INPROC_SERVER,
                                  __uuidof(IUIAutomation), reinterpret_cast<void**>(&uia));
    if (FAILED(hr) || !uia) {
        if (gdiplusToken) Gdiplus::GdiplusShutdown(gdiplusToken);
        printf("%s\n", failJson("UI Automation initialization failed").c_str());
        return 0;
    }

    if (!envFlag("STELLA_COMPUTER_NO_OVERLAY")) {
        gAgentCursorOverlay = new AgentCursorOverlay();
    }

    if (daemonMode) {
        try {
            int code = runDaemon(uia, parseDaemonOptions(argc, argv));
            delete gAgentCursorOverlay;
            gAgentCursorOverlay = nullptr;
            releaseAllTargetStates(uia);
            safeRelease(uia);
            if (gdiplusToken) Gdiplus::GdiplusShutdown(gdiplusToken);
            return code;
        } catch (const std::exception& error) {
            delete gAgentCursorOverlay;
            gAgentCursorOverlay = nullptr;
            releaseAllTargetStates(uia);
            safeRelease(uia);
            if (gdiplusToken) Gdiplus::GdiplusShutdown(gdiplusToken);
            printf("%s\n", failJson(error.what()).c_str());
            return 0;
        }
    }

    try {
        std::ifstream input(argv[1], std::ios::binary);
        std::stringstream buffer;
        buffer << input.rdbuf();
        JsonParser parser(buffer.str());
        Json operation = parser.parseValue();
        std::string response = executeOperation(uia, operation);
        fwrite(response.c_str(), 1, response.size(), stdout);
        fwrite("\n", 1, 1, stdout);
    } catch (const std::exception& error) {
        std::string response = failJson(error.what());
        fwrite(response.c_str(), 1, response.size(), stdout);
        fwrite("\n", 1, 1, stdout);
    }

    delete gAgentCursorOverlay;
    gAgentCursorOverlay = nullptr;
    releaseAllTargetStates(uia);
    safeRelease(uia);
    if (gdiplusToken) Gdiplus::GdiplusShutdown(gdiplusToken);
    return 0;
}
