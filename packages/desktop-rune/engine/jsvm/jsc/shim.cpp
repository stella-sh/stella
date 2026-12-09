#include <cmakeconfig.h>
#include <wtf/Platform.h>
#include <JavaScriptCore/JSCInlines.h>
#include <JavaScriptCore/APICast.h>
#include <JavaScriptCore/AOTRemovableFeature.h>
#include <JavaScriptCore/CallFrameInlines.h>
#include <JavaScriptCore/Completion.h>
#include <JavaScriptCore/Error.h>
#include <JavaScriptCore/ErrorInstance.h>
#include <JavaScriptCore/Exception.h>
#include <JavaScriptCore/Heap.h>
#include <JavaScriptCore/BlockDirectoryInlines.h>
#include <JavaScriptCore/BytecodeCacheError.h>
#include <JavaScriptCore/CachedBytecode.h>
#include <wtf/FileHandle.h>
#include <wtf/text/ExternalStringImpl.h>
#include <JavaScriptCore/HeapObserver.h>
#include <JavaScriptCore/JSArray.h>
#include <JavaScriptCore/JSArrayBuffer.h>
#include <JavaScriptCore/JSBigInt.h>
#include <JavaScriptCore/JSBigIntInlines.h>
#include <JavaScriptCore/JSContextRef.h>
#include <JavaScriptCore/JSContextRefPrivate.h>
#include <JavaScriptCore/JSGenericTypedArrayViewInlines.h>
#include <JavaScriptCore/JSLock.h>
#include <JavaScriptCore/MicrotaskQueue.h>
#include <JavaScriptCore/JSNativeStdFunction.h>
#include <JavaScriptCore/JSONObject.h>
#include <JavaScriptCore/JSPromise.h>
#include <JavaScriptCore/JSTypedArrays.h>
#include <JavaScriptCore/ObjectConstructor.h>
#include <JavaScriptCore/Options.h>
#include <JavaScriptCore/SourceCode.h>
#include <JavaScriptCore/SourceProvider.h>
#include <JavaScriptCore/StrongInlines.h>
#include <JavaScriptCore/ThrowScope.h>
#include <JavaScriptCore/TopExceptionScope.h>
#include <JavaScriptCore/VM.h>
#include <wtf/FastMalloc.h>
#include <wtf/MonotonicTime.h>
#include <wtf/RunLoop.h>
#include <wtf/SHA1.h>
#include <wtf/text/StringBuilder.h>
#include <wtf/text/WTFString.h>
#include <JavaScriptCore/StackFrame.h>
#include <bmalloc/mimalloc.h>
#if !defined(__APPLE__)
#define ZSTD_STATIC_LINKING_ONLY
#include <zstd.h>
#endif
#include <JavaScriptCore/InitializeThreading.h>
#include <JavaScriptCore/InternalFieldTuple.h>
#include <JavaScriptCore/ParserError.h>
#include <atomic>
#include <mutex>
#if OS(WINDOWS)
#include <io.h>
#include <windows.h>
#else
#include <signal.h>
#if OS(DARWIN)
// <ucontext.h> refuses to compile on Darwin without _XOPEN_SOURCE; the signal-handler context lives in <sys/ucontext.h>.
#include <sys/ucontext.h>
#else
#include <ucontext.h>
#endif
#if defined(__GLIBC__) || OS(DARWIN)
#include <execinfo.h>
#endif
#include <unistd.h>
#endif
#include <thread>
#include <unordered_map>
#include <vector>

using namespace JSC;
using Enc = uint64_t;

static inline Enc enc(JSValue v) { return static_cast<Enc>(JSValue::encode(v)); }
static inline JSValue dec(Enc v) { return JSValue::decode(static_cast<EncodedJSValue>(v)); }
static inline JSObject* objectOf(Enc e)
{
    JSValue v = dec(e);
    return v && v.isObject() ? asObject(v) : nullptr;
}

// Hooks Bun's WebKit fork expects from its embedder.
extern "C" const JSC::RemovableFeatureState Bun__removableFeatureState {};
extern "C" void Bun__abortForRemovedFeature(uint16_t) { CRASH(); }
extern "C" JSC::EncodedJSValue Bun__throwForRemovedFeature(JSC::JSGlobalObject*, uint16_t) { CRASH(); }
extern "C" JSC::EncodedJSValue Bun__throwForRemovedBuiltin(JSC::JSGlobalObject*, uint16_t, uint32_t) { CRASH(); }
extern "C" JSC::EncodedJSValue Bun__throwForRemovedFunction(JSC::JSGlobalObject*, uint16_t, WTF::StringImpl*) { CRASH(); }
extern "C" const char* Bun__removableFeatureName(uint16_t) { return nullptr; }
extern "C" void Bun__initializeSHA1(void* context) { new (NotNull, context) SHA1; }
extern "C" void Bun__updateSHA1(void* context, std::span<const uint8_t> bytes) { static_cast<SHA1*>(context)->addBytes(bytes); }
extern "C" void Bun__finishSHA1(void* context, std::array<uint8_t, 20>& digest) { static_cast<SHA1*>(context)->computeHash(digest); }
extern "C" void Bun__didFinishFirstCollectionOfCompiledProgram() { }
extern "C" void Bun__reportUnhandledError(JSC::JSGlobalObject*, JSC::EncodedJSValue) { }

extern "C" void mi_on_thread_idle(void) noexcept;
extern "C" bool mi_on_thread_idle_pending(void) noexcept;

// JSC's GC, sweeper and deferred-work timers are WTF RunLoop timers. With these hooks defined, the
// fork routes them to the embedder's loop (USE(BUN_EVENT_LOOP)); the engine's JS thread polls
// `sj_timers_next` and calls `sj_timers_run`. Timers may be re-armed from GC threads, which wakes the loop.
struct SjTimer;
struct SjLoop {
    std::mutex lock;
    std::vector<SjTimer*> timers;
    void (*wake)(void*) { nullptr };
    void* wakeContext { nullptr };
    std::thread::id thread;
    bool orphaned { false };
};
struct SjTimer {
    WTF::RunLoop::TimerBase* owner;
    SjLoop* loop;
    double due { -1 };
    double interval { 0 };
    bool repeat { false };
};
static thread_local SjLoop* t_loop = nullptr;
static double nowSeconds() { return MonotonicTime::now().secondsSinceEpoch().value(); }

extern "C" bool Bun__thisThreadHasVM() { return t_loop != nullptr; }
extern "C" void* WTFTimer__create(WTF::RunLoop::TimerBase* owner)
{
    if (!t_loop)
        return nullptr;
    auto* timer = new SjTimer { owner, t_loop };
    std::lock_guard<std::mutex> guard(t_loop->lock);
    t_loop->timers.push_back(timer);
    return timer;
}
extern "C" void WTFTimer__update(void* p, double seconds, bool repeat)
{
    auto* timer = static_cast<SjTimer*>(p);
    SjLoop* loop = timer->loop;
    {
        std::lock_guard<std::mutex> guard(loop->lock);
        timer->due = nowSeconds() + std::max(seconds, 0.0);
        timer->interval = seconds;
        timer->repeat = repeat;
        if (std::this_thread::get_id() != loop->thread && loop->wake)
            loop->wake(loop->wakeContext);
    }
}
extern "C" void WTFTimer__cancel(void* p)
{
    auto* timer = static_cast<SjTimer*>(p);
    std::lock_guard<std::mutex> guard(timer->loop->lock);
    timer->due = -1;
}
extern "C" void WTFTimer__deinit(void* p)
{
    auto* timer = static_cast<SjTimer*>(p);
    SjLoop* loop = timer->loop;
    bool last;
    {
        std::lock_guard<std::mutex> guard(loop->lock);
        auto& list = loop->timers;
        list.erase(std::remove(list.begin(), list.end(), timer), list.end());
        last = loop->orphaned && list.empty();
    }
    delete timer;
    if (last)
        delete loop;
}
extern "C" bool WTFTimer__isActive(const void* p)
{
    auto* timer = static_cast<const SjTimer*>(p);
    std::lock_guard<std::mutex> guard(timer->loop->lock);
    return timer->due >= 0;
}
extern "C" double WTFTimer__secondsUntilTimer(const void* p)
{
    auto* timer = static_cast<const SjTimer*>(p);
    std::lock_guard<std::mutex> guard(timer->loop->lock);
    return timer->due < 0 ? -1 : std::max(0.0, timer->due - nowSeconds());
}
extern "C" void WTFTimer__fire(WTF::RunLoop::TimerBase*);

#if !defined(__APPLE__)
// ICU data in Bun's archives is repacked with a zstd frame per item; ICU calls this weak hook on each item it loads.
static std::atomic<size_t> g_icuBytes { 0 };
extern "C" const unsigned char bun_icu_zstd_dict[];
extern "C" const unsigned bun_icu_zstd_dict_size;
extern "C" const void* bun_icu_maybe_decompress(const void* item, int32_t* length)
{
    uint32_t magic;
    if (!item)
        return item;
    memcpy(&magic, item, sizeof(magic));
    if (magic != ZSTD_MAGICNUMBER) [[likely]]
        return item;
    static std::mutex lock;
    static auto* cache = new std::unordered_map<const void*, std::pair<void*, size_t>>();
    static ZSTD_DCtx* context = ZSTD_createDCtx();
    static ZSTD_DDict* dictionary = bun_icu_zstd_dict_size ? ZSTD_createDDict_byReference(bun_icu_zstd_dict, bun_icu_zstd_dict_size) : nullptr;
    std::lock_guard<std::mutex> guard(lock);
    size_t bound = *length > 0 ? static_cast<size_t>(*length) : 1u << 20;
    size_t compressedSize = ZSTD_findFrameCompressedSize(item, bound);
    if (ZSTD_isError(compressedSize))
        return item;
    unsigned long long size = ZSTD_getFrameContentSize(item, compressedSize);
    if (size == ZSTD_CONTENTSIZE_UNKNOWN || size == ZSTD_CONTENTSIZE_ERROR)
        return item;
    auto it = cache->find(item);
    if (it != cache->end()) {
        *length = static_cast<int32_t>(it->second.second);
        return it->second.first;
    }
    void* buffer = malloc((size + 15) & ~15ull);
    size_t result = dictionary ? ZSTD_decompress_usingDDict(context, buffer, size, item, compressedSize, dictionary) : ZSTD_decompressDCtx(context, buffer, size, item, compressedSize);
    if (ZSTD_isError(result)) {
        free(buffer);
        return item;
    }
    (*cache)[item] = { buffer, size };
    g_icuBytes += size;
    *length = static_cast<int32_t>(size);
    return buffer;
}
#endif

static String utf8(const char* p, size_t len)
{
    return String::fromUTF8ReplacingInvalidSequences(std::span<const char8_t>(reinterpret_cast<const char8_t*>(p), len));
}

class SjHeapGuard;

// Whether a VM generation is still running. Its native functions can outlive it (a FinalizationRegistry or a promise
// of the dead global, kept by a conservative stack root, may still call them), so they hold this and not the
// generation's state.
struct SjLife : ThreadSafeRefCounted<SjLife> {
    static Ref<SjLife> create() { return adoptRef(*new SjLife); }
    std::atomic<bool> alive { true };
};

struct SjVm {
    JSGlobalContextRef context;
    JSGlobalObject* global;
    VM* vm;
    Strong<Unknown> pending;
    SjHeapGuard* guard;
    Ref<SjLife> life;
};

using SjSink = void (*)(void*, const char*, size_t);
using SjNative = int (*)(void* data, SjVm*, size_t argc, const Enc* argv, Enc* out);
using SjFree = void (*)(void* data, void* context);

static int capture(SjVm* s, TopExceptionScope& scope)
{
    Exception* e = scope.exception();
    if (!e)
        return 0;
    if (s->vm->isTerminationException(e) && s->vm->isEntered())
        return 1;
    scope.clearException();
    s->pending.set(*s->vm, e->value());
    return 1;
}

static char g_note[200];
static volatile size_t g_noteLen;
static volatile size_t g_heapBytes;

extern "C" void sj_note(const char* phase, const uint8_t* detail, size_t len)
{
    size_t n = 0;
    for (; phase[n] && n < sizeof(g_note) - 1; n++)
        g_note[n] = phase[n];
    if (len && n < sizeof(g_note) - 2) {
        g_note[n++] = ' ';
        for (size_t i = 0; i < len && n < sizeof(g_note); i++)
            g_note[n++] = static_cast<char>(detail[i]);
    }
    g_noteLen = n;
}

static size_t appendText(char* out, size_t at, size_t cap, const char* text, size_t len)
{
    for (size_t i = 0; i < len && at < cap; i++)
        out[at++] = text[i];
    return at;
}

static size_t appendNumber(char* out, size_t at, size_t cap, unsigned long long v)
{
    char digits[24];
    size_t n = 0;
    do {
        digits[n++] = static_cast<char>('0' + v % 10);
        v /= 10;
    } while (v);
    while (n && at < cap)
        out[at++] = digits[--n];
    return at;
}

static void writeCrashNote(const char* what, unsigned long long code)
{
    char line[320];
    size_t cap = sizeof(line) - 1, n = 0;
    static const char head[] = "[engine] fatal ";
    n = appendText(line, n, cap, head, sizeof(head) - 1);
    n = appendText(line, n, cap, what, strlen(what));
    n = appendNumber(line, n, cap, code);
    if (t_loop) {
        static const char during[] = " on a JavaScriptCore thread during ";
        n = appendText(line, n, cap, during, sizeof(during) - 1);
        n = appendText(line, n, cap, g_note, g_noteLen);
    } else {
        static const char outside[] = " outside JavaScript; last JS phase ";
        n = appendText(line, n, cap, outside, sizeof(outside) - 1);
        n = appendText(line, n, cap, g_note, g_noteLen);
    }
    static const char heap[] = "; JS heap at last GC ";
    n = appendText(line, n, cap, heap, sizeof(heap) - 1);
    n = appendNumber(line, n, cap, g_heapBytes / 1048576);
    static const char tail[] = " MB\n";
    n = appendText(line, n, cap, tail, sizeof(tail) - 1);
#if OS(WINDOWS)
    _write(2, line, static_cast<unsigned>(n));
#else
    ssize_t ignored = write(2, line, n);
    (void)ignored;
#endif
}

#if OS(WINDOWS)
static LPTOP_LEVEL_EXCEPTION_FILTER g_previousFilter;

static LONG WINAPI crashFilter(EXCEPTION_POINTERS* info)
{
    writeCrashNote("exception code ", info && info->ExceptionRecord ? info->ExceptionRecord->ExceptionCode : 0);
    return g_previousFilter ? g_previousFilter(info) : EXCEPTION_CONTINUE_SEARCH;
}

static void installCrashNote()
{
    g_previousFilter = SetUnhandledExceptionFilter(crashFilter);
}
#else
static struct sigaction g_previousActions[NSIG];

static void writeHex(const char* label, uintptr_t v)
{
    char line[64];
    size_t n = appendText(line, 0, sizeof(line), label, strlen(label));
    char digits[16];
    size_t d = 0;
    do {
        digits[d++] = "0123456789abcdef"[v & 15];
        v >>= 4;
    } while (v && d < sizeof(digits));
    n = appendText(line, n, sizeof(line), "0x", 2);
    while (d && n < sizeof(line) - 1)
        line[n++] = digits[--d];
    line[n++] = '\n';
    ssize_t ignored = write(2, line, n);
    (void)ignored;
}

static void crashSignal(int sig, siginfo_t* info, void* context)
{
    writeCrashNote("signal ", static_cast<unsigned long long>(sig));
    if (info)
        writeHex("[engine]   fault address ", reinterpret_cast<uintptr_t>(info->si_addr));
#if OS(LINUX) && CPU(X86_64)
    if (context)
        writeHex("[engine]   pc ", static_cast<uintptr_t>(static_cast<ucontext_t*>(context)->uc_mcontext.gregs[REG_RIP]));
#elif OS(LINUX) && CPU(ARM64)
    if (context)
        writeHex("[engine]   pc ", static_cast<uintptr_t>(static_cast<ucontext_t*>(context)->uc_mcontext.pc));
#elif OS(DARWIN) && CPU(ARM64)
    if (context)
        writeHex("[engine]   pc ", static_cast<uintptr_t>(__darwin_arm_thread_state64_get_pc(static_cast<ucontext_t*>(context)->uc_mcontext->__ss)));
#elif OS(DARWIN) && CPU(X86_64)
    if (context)
        writeHex("[engine]   pc ", static_cast<uintptr_t>(static_cast<ucontext_t*>(context)->uc_mcontext->__ss.__rip));
#else
    UNUSED_PARAM(context);
#endif
#if defined(__GLIBC__) || OS(DARWIN)
    void* frames[48];
    int count = backtrace(frames, 48);
    backtrace_symbols_fd(frames, count, 2);
#endif
#if OS(DARWIN)
    // Darwin gives a sent SIGSEGV/SIGBUS (kill) a fault's si_code and no sender pid, so the two can't be told apart, and
    // returning from a sent one runs nothing again: the process lived on after its note. Run the previous handler here
    // instead (Rust's stack-guard handler reports a guard-page hit and aborts; for anything else it resets the action and
    // returns), then end with the default action either way.
    const struct sigaction& previous = g_previousActions[sig];
    if ((previous.sa_flags & SA_SIGINFO) && previous.sa_sigaction)
        previous.sa_sigaction(sig, info, context);
    else if (!(previous.sa_flags & SA_SIGINFO) && previous.sa_handler != SIG_DFL && previous.sa_handler != SIG_IGN && previous.sa_handler)
        previous.sa_handler(sig);
#else
    // A fault the kernel raised (si_code > 0 on Linux): returning runs the faulting instruction again, into the previous
    // handler. A sent signal (si_code <= 0) does not fault again, so it ends with the default action below.
    sigaction(sig, &g_previousActions[sig], nullptr);
    if (info && info->si_code > 0) {
        raise(sig);
        return;
    }
#endif
    signal(sig, SIG_DFL);
    sigset_t only;
    sigemptyset(&only);
    sigaddset(&only, sig);
    pthread_sigmask(SIG_UNBLOCK, &only, nullptr);
    raise(sig);
    _exit(128 + sig);
}

static void installCrashNote()
{
#if defined(__GLIBC__) || OS(DARWIN)
    void* warm[1];
    backtrace(warm, 1);
#endif
    for (int sig : { SIGSEGV, SIGBUS, SIGILL, SIGFPE, SIGABRT, SIGTRAP }) {
        struct sigaction action = { };
        action.sa_sigaction = crashSignal;
        action.sa_flags = SA_SIGINFO | SA_ONSTACK | SA_NODEFER;
        sigemptyset(&action.sa_mask);
        sigaction(sig, &action, &g_previousActions[sig]);
    }
}
#endif

extern "C" bool sj_init(const char* options)
{
    installCrashNote();
    bool ok = true;
    JSC::Options::initialize([&] {
        if (options && *options)
            ok = JSC::Options::setOptions(options);
    });
    JSC::initialize();
    return ok;
}

extern "C" void sj_set_wake(void (*wake)(void*), void* wakeContext)
{
    if (!t_loop)
        return;
    std::lock_guard<std::mutex> guard(t_loop->lock);
    t_loop->wake = wake;
    t_loop->wakeContext = wakeContext;
}

static String v8StackFrames(VM& vm, Vector<StackFrame>& frames, unsigned& line, unsigned& column, String& sourceURL)
{
    StringBuilder out;
    bool positioned = false;
    for (auto& frame : frames) {
        out.append("\n    at "_s);
        if (frame.isAsyncFrame())
            out.append("async "_s);
        String name = frame.functionName(vm);
        if (!frame.hasLineAndColumnInfo()) {
            out.append(name.isEmpty() ? "<anonymous>"_s : StringView(name), " (native)"_s);
            continue;
        }
        String url = frame.sourceURL(vm);
        LineColumn position = frame.computeLineAndColumn();
        if (!positioned) {
            line = position.line;
            column = position.column;
            sourceURL = url;
            positioned = true;
        }
        bool topLevel = name.isEmpty() || name == "global code"_s || name == "eval code"_s || name == "module code"_s;
        if (!topLevel)
            out.append(name, " ("_s);
        out.append(url.isEmpty() ? "<anonymous>"_s : StringView(url), ':', position.line, ':', position.column);
        if (!topLevel)
            out.append(')');
    }
    return out.toString();
}

class SjHeapGuard final : public HeapObserver {
public:
    explicit SjHeapGuard(VM& vm)
        : m_vm(vm)
    {
    }
    void willGarbageCollect() final { }
    void didGarbageCollect(CollectionScope scope) final
    {
        size_t live = m_vm.heap.size();
        g_heapBytes = live;
        size_t limit = this->limit.load(std::memory_order_relaxed);
        if (scope == CollectionScope::Full && limit && live > limit && !overLimit.exchange(true))
            m_vm.notifyNeedTermination();
    }

    std::atomic<size_t> limit { 0 };
    std::atomic<bool> overLimit { false };

private:
    VM& m_vm;
};

extern "C" void sj_set_heap_limit(SjVm* s, size_t bytes)
{
    s->guard->limit = bytes;
}

extern "C" bool sj_take_over_limit(SjVm* s)
{
    return s->guard->overLimit.exchange(false);
}

extern "C" bool sj_terminating(SjVm* s)
{
    return s->vm->hasPendingTerminationException() || s->vm->hasTerminationRequest();
}

// One VM per JS thread: each VM generation is a fresh global object in it, so a reload keeps the heap, and
// the VM goes away with the thread's last generation (sj_thread_exit).
static thread_local JSContextGroupRef t_group = nullptr;
static thread_local SjHeapGuard* t_guard = nullptr;
static thread_local unsigned t_generations = 0;

extern "C" SjVm* sj_create()
{
    if (!t_loop) {
        t_loop = new SjLoop;
        t_loop->thread = std::this_thread::get_id();
    }
    if (!t_group)
        t_group = JSContextGroupCreate();
    JSGlobalContextRef context = JSGlobalContextCreateInGroup(t_group, nullptr);
    if (!context)
        return nullptr;
    JSGlobalObject* global = toJS(context);
    VM& vm = global->vm();
    JSLockHolder lock(vm);
    if (!t_guard) {
        t_guard = new SjHeapGuard(vm);
        vm.heap.addObserver(t_guard);
        vm.ensureTerminationException();
        vm.setOnComputeErrorInfo(v8StackFrames);
    }
    vm.clearHasTerminationRequest();
    vm.setStartupJITDeferralScale(1);
    t_guard->overLimit = false;
    t_generations++;
    return new SjVm { context, global, &vm, Strong<Unknown>(vm), t_guard, SjLife::create() };
}

extern "C" void sj_thread_exit()
{
    if (!t_group || t_generations || toJS(t_group)->isEntered())
        return;
    {
        VM& vm = *toJS(t_group);
        JSLockHolder lock(vm);
        vm.heap.removeObserver(t_guard);
    }
    JSContextGroupRelease(t_group);
    t_group = nullptr;
    delete t_guard;
    t_guard = nullptr;
    bool empty;
    {
        std::lock_guard<std::mutex> guard(t_loop->lock);
        t_loop->wake = nullptr;
        t_loop->orphaned = true;
        empty = t_loop->timers.empty();
    }
    if (empty)
        delete t_loop;
    t_loop = nullptr;
}
extern "C" void sj_destroy(SjVm* s)
{
    VM& vm = *s->vm;
    s->life->alive = false;
    {
        JSLockHolder lock(vm);
        s->pending = Strong<Unknown>();
        vm.defaultMicrotaskQueue().clear();
        s->global->clearWeakTickets();
    }
    JSGlobalContextRelease(s->context);
    delete s;
    t_generations--;
    {
        JSLockHolder lock(vm);
        vm.deleteAllCode(DeleteAllCodeIfNotCollecting);
        vm.heap.collectNow(Sync, CollectionScope::Full);
    }
    if (t_loop) {
        std::lock_guard<std::mutex> guard(t_loop->lock);
        t_loop->wake = nullptr;
    }
}

extern "C" void sj_lock(SjVm* s) { s->vm->apiLock().lock(); }
extern "C" void sj_unlock(SjVm* s) { s->vm->apiLock().unlock(); }

extern "C" Enc sj_take_exception(SjVm* s)
{
    JSValue v = s->pending.get();
    s->pending.clear();
    return enc(v);
}

extern "C" Enc sj_global(SjVm* s) { return enc(s->global); }
extern "C" Enc sj_undefined() { return enc(jsUndefined()); }
extern "C" Enc sj_null() { return enc(jsNull()); }
extern "C" Enc sj_bool(bool b) { return enc(jsBoolean(b)); }
extern "C" Enc sj_number(double d) { return enc(jsNumber(d)); }

// A unit's source with the program bytecode `sj_bytecode` made for it; JSC decodes functions from it as they are first
// called, and keeps the payload only while it decodes from it.
class SjBytecodeSource final : public StringSourceProvider {
public:
    static Ref<SjBytecodeSource> create(const String& source, const SourceOrigin& origin, String&& url, Ref<CachedBytecode>&& bytecode)
    {
        return adoptRef(*new SjBytecodeSource(source, origin, WTF::move(url), WTF::move(bytecode)));
    }

    RefPtr<CachedBytecode> cachedBytecode() const final { return m_bytecode.ptr(); }

private:
    SjBytecodeSource(const String& source, const SourceOrigin& origin, String&& url, Ref<CachedBytecode>&& bytecode)
        : StringSourceProvider(source, origin, SourceTaintedOrigin::Untainted, WTF::move(url), TextPosition(), SourceProviderSourceType::Program)
        , m_bytecode(WTF::move(bytecode))
    {
    }

    const Ref<CachedBytecode> m_bytecode;
};

static int evalProvider(SjVm* s, Ref<SourceProvider>&& provider, Enc* out)
{
    VM& vm = *s->vm;
    auto scope = DECLARE_TOP_EXCEPTION_SCOPE(vm);
    SourceCode code(WTF::move(provider));
    NakedPtr<Exception> exception;
    JSValue result = JSC::evaluate(s->global, code, JSValue(), exception);
    if (exception) {
        scope.clearException();
        if (vm.isTerminationException(exception.get()) && vm.isEntered()) {
            vm.throwTerminationExceptionIfNeeded();
            return 1;
        }
        s->pending.set(vm, exception->value());
        return 1;
    }
    *out = enc(result);
    return capture(s, scope);
}

extern "C" int sj_eval(SjVm* s, const char* src, size_t len, const char* url, size_t urlLen, Enc* out)
{
    String urlString = utf8(url, urlLen);
    SourceOrigin origin { URL({ }, urlString) };
    return evalProvider(s, StringSourceProvider::create(utf8(src, len), origin, String(urlString), SourceTaintedOrigin::Untainted, TextPosition(), SourceProviderSourceType::Program), out);
}

// A unit from the unit cache: an ASCII source stays in the cache's mapped file as an external Latin-1 string (so its
// pages are file-backed and can be dropped) until JSC lets go of it; `bytecode`, when given, is what `sj_bytecode` made.
extern "C" int sj_eval_unit(SjVm* s, const char* src, size_t len, void (*releaseSource)(void*), void* sourceContext, const char* url, size_t urlLen, const uint8_t* bytecode, size_t bytecodeLen, void (*releaseBytecode)(void*), void* bytecodeContext, Enc* out)
{
    String urlString = utf8(url, urlLen);
    SourceOrigin origin { URL({ }, urlString) };
    bool external = releaseSource && len;
    String source = external
        ? String(ExternalStringImpl::create(std::span<const Latin1Character>(reinterpret_cast<const Latin1Character*>(src), len), sourceContext, [releaseSource](void* context, void*, unsigned) { releaseSource(context); }))
        : utf8(src, len);
    if (releaseSource && !external)
        releaseSource(sourceContext);
    if (!bytecode)
        return evalProvider(s, StringSourceProvider::create(source, origin, String(urlString), SourceTaintedOrigin::Untainted, TextPosition(), SourceProviderSourceType::Program), out);
    auto payload = CachedBytecode::create(std::span<uint8_t>(const_cast<uint8_t*>(bytecode), bytecodeLen), [releaseBytecode, bytecodeContext](const void*) { releaseBytecode(bytecodeContext); }, { });
    return evalProvider(s, SjBytecodeSource::create(source, origin, String(urlString), WTF::move(payload)), out);
}

// A VM of its own per compiling thread, with a timer loop nothing runs: it only parses and encodes, and goes with
// the thread.
struct SjGenerator {
    RefPtr<VM> vm;
    bool ownsLoop { false };

    ~SjGenerator()
    {
        if (!vm)
            return;
        {
            JSLockHolder lock(*vm);
            vm = nullptr;
        }
        if (!ownsLoop || !t_loop)
            return;
        bool empty;
        {
            std::lock_guard<std::mutex> guard(t_loop->lock);
            t_loop->orphaned = true;
            empty = t_loop->timers.empty();
        }
        if (empty)
            delete t_loop;
        t_loop = nullptr;
    }
};
static thread_local SjGenerator t_generator;

static void writeUtf8(const String&, SjSink, void*);

extern "C" int sj_bytecode(const char* src, size_t len, const char* url, size_t urlLen, SjSink sink, void* sinkContext)
{
    if (!t_generator.vm) {
        if (!t_loop) {
            t_loop = new SjLoop;
            t_loop->thread = std::this_thread::get_id();
            t_generator.ownsLoop = true;
        }
        t_generator.vm = VM::create(HeapType::Small);
    }
    VM& vm = *t_generator.vm;
    JSLockHolder lock(vm);
    String urlString = utf8(url, urlLen);
    SourceCode code(StringSourceProvider::create(utf8(src, len), SourceOrigin { URL({ }, urlString) }, String(urlString), SourceTaintedOrigin::Untainted, TextPosition(), SourceProviderSourceType::Program));
    FileSystem::FileHandle noFile;
    BytecodeCacheError error;
    RefPtr<CachedBytecode> bytecode = generateProgramBytecode(vm, code, noFile, error);
    if (!bytecode) {
        writeUtf8(error.isValid() ? error.message() : "JavaScriptCore made no bytecode"_s, sink, sinkContext);
        return 1;
    }
    auto bytes = bytecode->span();
    sink(sinkContext, reinterpret_cast<const char*>(bytes.data()), bytes.size());
    return 0;
}
extern "C" int sj_check_syntax(SjVm* s, const char* src, size_t len, const char* url, size_t urlLen)
{
    VM& vm = *s->vm;
    String source = utf8(src, len);
    String urlString = utf8(url, urlLen);
    ParserError error;
    if (checkSyntax(vm, makeSource(source, SourceOrigin { URL({ }, urlString) }, SourceTaintedOrigin::Untainted, urlString), error))
        return 0;
    s->pending.set(vm, error.toErrorObject(s->global, makeSource(source, SourceOrigin { URL({ }, urlString) }, SourceTaintedOrigin::Untainted, urlString)));
    return 1;
}

extern "C" int sj_call(SjVm* s, Enc fn, Enc thisValue, Enc argsArray, Enc* out)
{
    VM& vm = *s->vm;
    auto scope = DECLARE_TOP_EXCEPTION_SCOPE(vm);
    JSValue f = dec(fn);
    auto callData = JSC::getCallData(f);
    if (callData.type == CallData::Type::None) {
        s->pending.set(vm, createTypeError(s->global, "not a function"_s));
        return 1;
    }
    MarkedArgumentBuffer args;
    if (auto* array = dynamicDowncast<JSArray>(dec(argsArray))) {
        unsigned n = array->length();
        for (unsigned i = 0; i < n; i++)
            args.append(array->getIndexQuickly(i));
    }
    JSValue result = JSC::call(s->global, f, callData, dec(thisValue), args);
    if (capture(s, scope))
        return 1;
    *out = enc(result);
    return 0;
}

extern "C" void sj_drain(SjVm* s)
{
    s->vm->drainMicrotasks();
}

enum SjKind { KUndefined, KNull, KBool, KNumber, KString, KSymbol, KObject, KFunction, KBigInt, KArray, KBytes };

extern "C" int sj_kind(Enc e)
{
    JSValue v = dec(e);
    if (v.isUndefined())
        return KUndefined;
    if (v.isNull())
        return KNull;
    if (v.isBoolean())
        return KBool;
    if (v.isNumber())
        return KNumber;
    if (v.isString())
        return KString;
    if (v.isSymbol())
        return KSymbol;
    if (v.isBigInt())
        return KBigInt;
    if (v.isCallable())
        return KFunction;
    JSCell* cell = v.asCell();
    if (isTypedView(cell->type()) || cell->type() == DataViewType || dynamicDowncast<JSArrayBuffer>(cell))
        return KBytes;
    if (isJSArray(cell))
        return KArray;
    return KObject;
}

extern "C" bool sj_as_number(Enc e, double* out)
{
    JSValue v = dec(e);
    if (!v.isNumber())
        return false;
    *out = v.asNumber();
    return true;
}

extern "C" bool sj_as_bool(Enc e, bool* out)
{
    JSValue v = dec(e);
    if (!v.isBoolean())
        return false;
    *out = v.asBoolean();
    return true;
}

static void writeUtf8(const String& str, SjSink sink, void* context)
{
    if (str.is8Bit()) {
        auto span = str.span8();
        bool ascii = true;
        for (auto c : span) {
            if (c & 0x80) {
                ascii = false;
                break;
            }
        }
        if (ascii) {
            sink(context, reinterpret_cast<const char*>(span.data()), span.size());
            return;
        }
    }
    (void)tryGetUTF8([&](std::span<const char8_t> bytes) {
        sink(context, reinterpret_cast<const char*>(bytes.data()), bytes.size());
        return 0;
    }, StringView(str));
}

extern "C" int sj_to_utf8(SjVm* s, Enc e, SjSink sink, void* context)
{
    VM& vm = *s->vm;
    auto scope = DECLARE_TOP_EXCEPTION_SCOPE(vm);
    String str = dec(e).toWTFString(s->global);
    if (capture(s, scope))
        return 1;
    writeUtf8(str, sink, context);
    return 0;
}

extern "C" Enc sj_string(SjVm* s, const char* p, size_t len)
{
    std::span<const char8_t> span(reinterpret_cast<const char8_t*>(p), len);
    bool ascii = true;
    for (auto c : span) {
        if (c & 0x80) {
            ascii = false;
            break;
        }
    }
    if (ascii)
        return enc(jsString(*s->vm, String(std::span<const Latin1Character>(reinterpret_cast<const Latin1Character*>(p), len))));
    return enc(jsString(*s->vm, utf8(p, len)));
}

extern "C" bool sj_bytes(Enc e, uint8_t** ptr, size_t* len, void** pinned)
{
    JSValue v = dec(e);
    if (!v.isCell())
        return false;
    ArrayBuffer* buffer = nullptr;
    if (auto* view = dynamicDowncast<JSArrayBufferView>(v)) {
        bool detached = view->isDetached();
        if (pinned && !detached)
            buffer = view->possiblySharedBuffer();
        *ptr = detached ? nullptr : static_cast<uint8_t*>(view->vector());
        *len = detached ? 0 : view->byteLength();
    } else if (auto* object = dynamicDowncast<JSArrayBuffer>(v)) {
        buffer = object->impl();
        *ptr = buffer ? static_cast<uint8_t*>(buffer->data()) : nullptr;
        *len = buffer ? buffer->byteLength() : 0;
    } else
        return false;
    if (pinned) {
        *pinned = nullptr;
        if (buffer && *len) {
            buffer->ref();
            buffer->pin();
            *pinned = buffer;
        }
    }
    return true;
}

extern "C" void sj_unpin(void* pinned)
{
    auto* buffer = static_cast<ArrayBuffer*>(pinned);
    buffer->unpin();
    buffer->deref();
}
extern "C" bool sj_bigint_i64(Enc e, int64_t* out)
{
    JSValue v = dec(e);
    if (!v.isBigInt())
        return false;
    *out = JSBigInt::toBigInt64(v);
    return true;
}

extern "C" Enc sj_bigint(SjVm* s, int64_t n)
{
    return enc(JSBigInt::createFrom(s->global, n));
}

extern "C" Enc sj_object(SjVm* s) { return enc(constructEmptyObject(s->global)); }

extern "C" Enc sj_array(SjVm* s, unsigned n)
{
    return enc(constructEmptyArray(s->global, nullptr, n));
}

static Identifier ident(VM& vm, const char* key, size_t len)
{
    return Identifier::fromString(vm, utf8(key, len));
}

extern "C" int sj_get(SjVm* s, Enc obj, const char* key, size_t len, Enc* out)
{
    VM& vm = *s->vm;
    auto scope = DECLARE_TOP_EXCEPTION_SCOPE(vm);
    JSValue v = dec(obj);
    if (!v.isObject()) {
        *out = enc(jsUndefined());
        return 0;
    }
    JSValue r = asObject(v)->get(s->global, ident(vm, key, len));
    if (capture(s, scope))
        return 1;
    *out = enc(r);
    return 0;
}

extern "C" int sj_get_value(SjVm* s, Enc obj, Enc key, Enc* out)
{
    VM& vm = *s->vm;
    auto scope = DECLARE_TOP_EXCEPTION_SCOPE(vm);
    JSValue v = dec(obj);
    auto name = dec(key).toPropertyKey(s->global);
    if (capture(s, scope))
        return 1;
    JSValue r = v.get(s->global, name);
    if (capture(s, scope))
        return 1;
    *out = enc(r);
    return 0;
}

extern "C" int sj_set(SjVm* s, Enc obj, const char* key, size_t len, Enc value)
{
    VM& vm = *s->vm;
    auto scope = DECLARE_TOP_EXCEPTION_SCOPE(vm);
    JSObject* o = objectOf(obj);
    if (!o)
        return 0;
    PutPropertySlot slot(o);
    o->methodTable()->put(o, s->global, ident(vm, key, len), dec(value), slot);
    return capture(s, scope);
}

extern "C" int sj_get_index(SjVm* s, Enc obj, unsigned i, Enc* out)
{
    VM& vm = *s->vm;
    auto scope = DECLARE_TOP_EXCEPTION_SCOPE(vm);
    JSValue r = dec(obj).get(s->global, i);
    if (capture(s, scope))
        return 1;
    *out = enc(r);
    return 0;
}

extern "C" int sj_set_index(SjVm* s, Enc obj, unsigned i, Enc value)
{
    VM& vm = *s->vm;
    auto scope = DECLARE_TOP_EXCEPTION_SCOPE(vm);
    JSObject* o = objectOf(obj);
    if (!o)
        return 0;
    o->putDirectIndex(s->global, i, dec(value));
    return capture(s, scope);
}

extern "C" int sj_length(SjVm* s, Enc obj, unsigned* out)
{
    VM& vm = *s->vm;
    auto scope = DECLARE_TOP_EXCEPTION_SCOPE(vm);
    JSValue v = dec(obj);
    if (auto* array = dynamicDowncast<JSArray>(v)) {
        *out = array->length();
        return 0;
    }
    JSValue n = v.get(s->global, vm.propertyNames->length);
    if (capture(s, scope))
        return 1;
    *out = n.toUInt32(s->global);
    return capture(s, scope);
}

extern "C" int sj_keys(SjVm* s, Enc obj, Enc* out)
{
    VM& vm = *s->vm;
    auto scope = DECLARE_TOP_EXCEPTION_SCOPE(vm);
    JSObject* o = objectOf(obj);
    if (!o) {
        *out = enc(constructEmptyArray(s->global, nullptr, 0));
        return 0;
    }
    JSArray* keys = ownPropertyKeys(s->global, o, PropertyNameMode::Strings, DontEnumPropertiesMode::Exclude);
    if (capture(s, scope))
        return 1;
    *out = enc(keys);
    return 0;
}

extern "C" Enc sj_array_buffer(SjVm* s, void* bytes, size_t len, SjFree release, void* context)
{
    VM& vm = *s->vm;
    RefPtr<ArrayBuffer> buffer;
    if (!len)
        buffer = ArrayBuffer::create(0, 1);
    else
        buffer = ArrayBuffer::createFromBytes({ static_cast<const uint8_t*>(bytes), len }, createSharedTask<void(void*)>([release, context](void* p) {
            if (release)
                release(p, context);
        }));
    return enc(JSArrayBuffer::create(vm, s->global->arrayBufferStructure(ArrayBufferSharingMode::Default), WTF::move(buffer)));
}

extern "C" Enc sj_typed_array(SjVm* s, int type, Enc bufferValue, size_t count)
{
    auto* buffer = uncheckedDowncast<JSArrayBuffer>(dec(bufferValue));
    RefPtr<ArrayBuffer> impl = buffer->impl();
    switch (type) {
    case 1:
        return enc(JSInt32Array::create(s->global, s->global->typedArrayStructure(TypeInt32, false), WTF::move(impl), 0, count));
    case 2:
        return enc(JSFloat64Array::create(s->global, s->global->typedArrayStructure(TypeFloat64, false), WTF::move(impl), 0, count));
    default:
        return enc(JSUint8Array::create(s->global, s->global->typedArrayStructure(TypeUint8, false), WTF::move(impl), 0, count));
    }
}

extern "C" int sj_json_parse(SjVm* s, const char* p, size_t len, Enc* out)
{
    VM& vm = *s->vm;
    auto scope = DECLARE_TOP_EXCEPTION_SCOPE(vm);
    String text = utf8(p, len);
    JSValue r = JSONParseWithException(s->global, text);
    if (capture(s, scope))
        return 1;
    *out = enc(r);
    return 0;
}

extern "C" int sj_json_stringify(SjVm* s, Enc value, SjSink sink, void* context)
{
    VM& vm = *s->vm;
    auto scope = DECLARE_TOP_EXCEPTION_SCOPE(vm);
    String str = JSONStringify(s->global, dec(value), 0u);
    if (capture(s, scope))
        return 1;
    if (str.isNull())
        return 2;
    writeUtf8(str, sink, context);
    return 0;
}

extern "C" Enc sj_error(SjVm* s, int kind, const char* msg, size_t len)
{
    String message = utf8(msg, len);
    switch (kind) {
    case 1:
        return enc(createTypeError(s->global, message));
    case 2:
        return enc(createRangeError(s->global, message));
    case 3:
        return enc(createSyntaxError(s->global, message));
    default:
        return enc(createError(s->global, message));
    }
}

extern "C" Enc sj_function(SjVm* s, const char* name, size_t len, SjNative callback, void* data)
{
    VM& vm = *s->vm;
    String fnName = utf8(name, len);
    auto* fn = JSNativeStdFunction::create(vm, s->global, 0, fnName, [s, callback, data, life = RefPtr { s->life.ptr() }](JSGlobalObject* globalObject, CallFrame* callFrame) -> EncodedJSValue {
        VM& vm = globalObject->vm();
        auto scope = DECLARE_THROW_SCOPE(vm);
        if (!life->alive) [[unlikely]] {
            throwTypeError(globalObject, scope, "this VM generation has ended"_s);
            return { };
        }
        size_t argc = callFrame->argumentCount();
        const Enc* argv = argc ? reinterpret_cast<const Enc*>(callFrame->addressOfArgumentsStart()) : nullptr;
        Enc out = enc(jsUndefined());
        int status = callback(data, s, argc, argv, &out);
        if (status) {
            JSValue thrown = status == 2 ? s->pending.get() : dec(out);
            s->pending.clear();
            if (!scope.exception() && vm.hasTerminationRequest())
                vm.throwTerminationExceptionIfNeeded();
            if (scope.exception() || vm.hasTerminationRequest())
                return { };
            throwException(globalObject, scope, thrown ? thrown : jsUndefined());
            return { };
        }
        JSValue result = dec(out);
        if (!result || scope.exception() || vm.hasTerminationRequest()) [[unlikely]] {
            if (!scope.exception())
                vm.throwTerminationExceptionIfNeeded();
            if (!scope.exception())
                throwOutOfMemoryError(globalObject, scope);
            return { };
        }
        return JSValue::encode(result);
    });
    return enc(fn);
}

extern "C" void sj_protect(SjVm* s, Enc v) { gcProtect(dec(v)); }
extern "C" void sj_unprotect(SjVm* s, Enc v) { gcUnprotect(dec(v)); }

extern "C" Enc sj_promise(SjVm* s)
{
    return enc(JSPromise::create(*s->vm, s->global->promiseStructure()));
}

extern "C" int sj_settle(SjVm* s, Enc promise, Enc value, bool reject)
{
    VM& vm = *s->vm;
    auto scope = DECLARE_TOP_EXCEPTION_SCOPE(vm);
    auto* p = uncheckedDowncast<JSPromise>(dec(promise));
    if (reject)
        p->reject(vm, dec(value));
    else
        p->resolve(s->global, vm, dec(value));
    return capture(s, scope);
}

extern "C" int sj_on_unhandled_rejection(SjVm* s, Enc fn)
{
    JSValueRef exception = nullptr;
    JSGlobalContextSetUnhandledRejectionCallback(s->context, toRef(asObject(dec(fn))), &exception);
    if (exception) {
        s->pending.set(*s->vm, toJS(s->global, exception));
        return 1;
    }
    return 0;
}

// Memory census for idle-footprint work (STELLA_JSC_MEMDEBUG=1, STELLA_JSC_MEMDEBUG_STATS=1 adds mimalloc's stats and arenas):
// mimalloc's pages by size class (committed vs live bytes, own and abandoned) and the JSC MarkedBlocks by subspace (blocks vs
// marked bytes), printed to stderr around each collection.
extern "C" void mi_purge_holes_report(void) noexcept;
struct SjCensusClass { size_t blockSize; size_t committed; size_t live; size_t areas; };
struct SjCensus { SjCensusClass classes[128]; int n; size_t committed; size_t live; size_t areas; };
static bool sjCensusArea(const mi_heap_t*, const mi_heap_area_t* area, void*, size_t, void* arg)
{
    auto* c = static_cast<SjCensus*>(arg);
    size_t live = area->used * area->block_size;
    c->committed += area->committed;
    c->live += live;
    c->areas++;
    int i = 0;
    for (; i < c->n && c->classes[i].blockSize != area->block_size; i++) { }
    if (i == c->n && c->n < 128)
        c->classes[c->n++] = { area->block_size, 0, 0, 0 };
    if (i < 128) {
        c->classes[i].committed += area->committed;
        c->classes[i].live += live;
        c->classes[i].areas++;
    }
    return true;
}
static void sjCensusPrint(const char* what, mi_heap_t* heap, SjCensus& c)
{
    if (!c.areas)
        return;
    fprintf(stderr, "[memdebug]   %s heap %p: %zu pages, committed %.1f MB, live %.1f MB, slack %.1f MB\n", what, static_cast<void*>(heap), c.areas, c.committed / 1048576.0, c.live / 1048576.0, (c.committed - c.live) / 1048576.0);
    std::sort(c.classes, c.classes + c.n, [](auto& a, auto& b) { return a.committed - a.live > b.committed - b.live; });
    for (int i = 0; i < c.n && i < 12; i++)
        fprintf(stderr, "[memdebug]     block %7zu: %4zu pages, committed %6.2f MB, live %6.2f MB\n", c.classes[i].blockSize, c.classes[i].areas, c.classes[i].committed / 1048576.0, c.classes[i].live / 1048576.0);
}
static bool sjCensusHeap(mi_heap_t* heap, void*)
{
    auto* own = new SjCensus {};
    mi_heap_visit_blocks(heap, false, sjCensusArea, own);
    sjCensusPrint("owned", heap, *own);
    auto* abandoned = new SjCensus {};
    mi_heap_visit_abandoned_blocks(heap, false, sjCensusArea, abandoned);
    sjCensusPrint("abandoned", heap, *abandoned);
    delete own;
    delete abandoned;
    return true;
}static void sjBlockCensus(VM& vm)
{
    struct Row { Subspace* subspace; size_t cellSize; size_t blocks; size_t live; };
    Vector<Row> rows;
    vm.heap.objectSpace().forEachBlock([&](MarkedBlock::Handle* handle) {
        Subspace* subspace = handle->subspace();
        size_t cellSize = handle->cellSize();
        Row* row = nullptr;
        for (auto& r : rows) {
            if (r.subspace == subspace && r.cellSize == cellSize) { row = &r; break; }
        }
        if (!row) {
            rows.append(Row { subspace, cellSize, 0, 0 });
            row = &rows.last();
        }
        row->blocks++;
        row->live += handle->block().markCount() * cellSize;
    });
    std::sort(rows.begin(), rows.end(), [](auto& a, auto& b) { return a.blocks > b.blocks; });
    size_t blocks = 0, live = 0;
    for (auto& r : rows) { blocks += r.blocks; live += r.live; }
    fprintf(stderr, "[memdebug]   JSC blocks %zu (%.1f MB), marked %.1f MB in %zu directories\n", blocks, blocks * MarkedBlock::blockSize / 1048576.0, live / 1048576.0, rows.size());
    for (size_t i = 0; i < rows.size() && i < 25; i++)
        fprintf(stderr, "[memdebug]     %-40s cell %5zu: %4zu blocks, marked %6.2f MB\n", rows[i].subspace ? rows[i].subspace->name().data() : "?", rows[i].cellSize, rows[i].blocks, rows[i].live / 1048576.0);
}

static void sjMemDebug(VM& vm, const char* when)
{
    static int enabled = -1;
    if (enabled < 0)
        enabled = getenv("STELLA_JSC_MEMDEBUG") ? 1 : 0;
    if (!enabled)
        return;
    fprintf(stderr, "[memdebug] ===== %s: JSC heap size %.1f MB, capacity %.1f MB, extra %.1f MB, objects %zu\n", when, vm.heap.size() / 1048576.0, vm.heap.capacity() / 1048576.0, vm.heap.extraMemorySize() / 1048576.0, (size_t)vm.heap.objectCount());
    mi_subproc_visit_heaps(mi_subproc_main(), sjCensusHeap, nullptr);
    sjBlockCensus(vm);
    if (getenv("STELLA_JSC_MEMDEBUG_STATS")) {
        mi_stats_print_out([](const char* msg, void*) { fputs(msg, stderr); }, nullptr);
        mi_arenas_print();
        mi_purge_holes_report();
    }
}

extern "C" void sj_collect(SjVm* s, bool shrink)
{
    VM& vm = *s->vm;
    if (!shrink) {
        vm.heap.collectNow(Sync, CollectionScope::Full);
        sjMemDebug(vm, "gc(): after GC");
        WTF::releaseFastMallocFreeMemory();
        sjMemDebug(vm, "gc(): after release");
        return;
    }
    vm.deleteAllCode(DeleteAllCodeIfNotCollecting);
    vm.heap.collectNow(Sync, CollectionScope::Full);
    vm.shrinkFootprintNow();
    g_heapBytes = vm.heap.size();
    sjMemDebug(vm, "after GC, before release");
    WTF::releaseFastMallocFreeMemory();
    mi_collect(true);
    for (int i = 0; i < 4; i++)
        mi_on_thread_idle();
    sjMemDebug(vm, "after release");
}

extern "C" void sj_defer_jit(SjVm* s, double scale)
{
    s->vm->setStartupJITDeferralScale(scale);
}

extern "C" bool sj_jit_enabled()
{
    return Options::useJIT();
}

extern "C" void sj_heap(SjVm* s, double* out)
{
    VM& vm = *s->vm;
    out[0] = vm.heap.size();
    out[1] = vm.heap.capacity();
    out[2] = vm.heap.extraMemorySize();
    out[3] = vm.heap.objectCount();
#if !defined(__APPLE__)
    out[4] = g_icuBytes.load();
#else
    out[4] = 0;
#endif
}

extern "C" double sj_timers_next_ms()
{
    if (!t_loop)
        return -1;
    std::lock_guard<std::mutex> guard(t_loop->lock);
    double next = -1;
    for (auto* t : t_loop->timers) {
        if (t->due >= 0 && (next < 0 || t->due < next))
            next = t->due;
    }
    return next < 0 ? -1 : std::max(0.0, (next - nowSeconds()) * 1000);
}

extern "C" int sj_timers_run()
{
    if (!t_loop)
        return 0;
    int fired = 0;
    for (int guardCount = 0; guardCount < 64; guardCount++) {
        WTF::RunLoop::TimerBase* owner = nullptr;
        {
            std::lock_guard<std::mutex> guard(t_loop->lock);
            double now = nowSeconds();
            for (auto* t : t_loop->timers) {
                if (t->due >= 0 && t->due <= now) {
                    owner = t->owner;
                    t->due = t->repeat ? now + std::max(t->interval, 0.001) : -1;
                    break;
                }
            }
        }
        if (!owner)
            break;
        WTFTimer__fire(owner);
        fired++;
    }
    return fired;
}

extern "C" void sj_thread_idle() { mi_on_thread_idle(); }

// The JS thread is about to wait a while after it worked: sweep its mimalloc heaps (pending cross-thread frees, and the free
// runs inside pages that still hold live blocks go back to the OS: MADV_FREE_REUSABLE on Darwin, MADV_DONTNEED on Linux).
// True while some runs were held back because their pages were allocated from since the previous sweep.
extern "C" void sj_release_free()
{
    mi_collect(true);
    mi_on_thread_idle();
}

extern "C" bool sj_trim()
{
    static const bool log = getenv("STELLA_JSC_MEMDEBUG");
    auto started = std::chrono::steady_clock::now();
    mi_on_thread_idle();
    bool pending = mi_on_thread_idle_pending();
    if (log)
        fprintf(stderr, "[memdebug] trim %.3f ms%s\n", std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count(), pending ? " (pending)" : "");
    return pending;
}
static InternalFieldTuple* asyncContextData(SjVm* s)
{
#if USE(BUN_JSC_ADDITIONS)
    JSGlobalObject* g = s->global;
    if (!g->m_asyncContextData)
        g->m_asyncContextData.set(*s->vm, g, InternalFieldTuple::create(*s->vm, g->internalFieldTupleStructure(), jsUndefined(), jsUndefined()));
    return g->m_asyncContextData.get();
#else
    return nullptr;
#endif
}

extern "C" Enc sj_async_context_get(SjVm* s)
{
    auto* data = asyncContextData(s);
    return enc(data ? data->getInternalField(0) : jsUndefined());
}

extern "C" void sj_async_context_set(SjVm* s, Enc value)
{
    if (!s->vm->isAsyncContextTrackingEnabled())
        s->vm->setAsyncContextTrackingEnabled();
    if (auto* data = asyncContextData(s))
        data->putInternalField(*s->vm, 0, dec(value));
}
