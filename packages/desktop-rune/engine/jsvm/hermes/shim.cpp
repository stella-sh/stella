#include "hermes/Public/JSOutOfMemoryError.h"
#include "hermes/Public/RuntimeConfig.h"
#include "hermes/VM/Runtime.h"
#include "hermes/VM/Profiler/SamplingProfiler.h"
#include "hermes/VM/StringPrimitive.h"
#include <algorithm>
#include <chrono>
#include <map>
#include <vector>
#include "llvh/Support/ErrorHandling.h"
#include "napi/hermes_napi.h"
#include "napi/hermes_napi_compile.h"
#include "hermes_napi_internal.h"
#include "hermes/BCGen/HBC/BytecodeStream.h"
#include "hermes/BCGen/HBC/HBC.h"
#include "hermes/Support/Buffer.h"
#include "llvh/Support/SHA1.h"
#include "llvh/Support/raw_ostream.h"
#include <cstdio>
#if defined(__linux__) || defined(__APPLE__)
#include <execinfo.h>
#endif
#include <mutex>
#include <atomic>
#include <cstdlib>

#include <cstdint>
#include <cstring>
#include <exception>
#include <memory>
#include <string>

using namespace hermes;

namespace {

struct Fatal {
  std::string what;
};

struct Holder {
  std::shared_ptr<vm::Runtime> rt;
  unsigned finalizedAtGC = 0;
  std::chrono::steady_clock::time_point coldCodeAt{};
  // STELLA_JS_PROFILE=<dir>: the VM is sampled (STELLA_JS_PROFILE_HZ, 1000) from its creation and its Chrome trace is
  // written to <dir> on the first drain STELLA_JS_PROFILE_MS (8000) after it.
  std::chrono::steady_clock::time_point profileUntil{};
  bool profiling = false;
};

const char *profileDir() {
  const char *dir = std::getenv("STELLA_JS_PROFILE");
  return dir && *dir ? dir : nullptr;
}

void dumpProfile(Holder &holder) {
#if HERMESVM_SAMPLING_PROFILER_AVAILABLE
  holder.profiling = false;
  static std::atomic<unsigned> seq{0};
  std::string path = std::string(profileDir()) + "/hermes-" + std::to_string(std::chrono::system_clock::now().time_since_epoch().count()) + "-" + std::to_string(seq++) + ".trace.json";
  std::error_code ec;
  llvh::raw_fd_ostream os(path, ec);
  if (!ec && holder.rt->samplingProfiler)
    holder.rt->samplingProfiler->dumpChromeTrace(os);
#endif
}

void (*fatalHook)(const char *) = nullptr;

void onTerminate() {
  fprintf(stderr, "[js] a C++ exception escaped the VM guard; native stack:\n");
#if defined(__linux__) || defined(__APPLE__)
  void *frames[96];
  int n = backtrace(frames, 96);
  backtrace_symbols_fd(frames, n, 2);
#endif
  abort();
}

void onFatal(void *, const std::string &reason, bool) {
  if (fatalHook)
    fatalHook(reason.c_str());
  throw Fatal{reason};
}

// A C++ exception (JSOutOfMemoryError, a fatal) must never unwind through Rust frames: every VM call Rust makes goes
// through a wrapper that parks the exception here and returns an error status; the next C++ boundary (sth_guard or
// the native entry) rethrows it from a C++ frame.
thread_local std::exception_ptr escaped;

napi_status escape() {
  escaped = std::current_exception();
  return napi_generic_failure;
}

void rethrowEscaped() {
  if (escaped) {
    std::exception_ptr e = escaped;
    escaped = nullptr;
    std::rethrow_exception(e);
  }
}

#define STH_SAFE(call)                                                                                                 \
  if (escaped)                                                                                                         \
    return napi_generic_failure;                                                                                       \
  try {                                                                                                                \
    return call;                                                                                                       \
  } catch (...) {                                                                                                      \
    return escape();                                                                                                   \
  }

struct RustNative {
  napi_value (*call)(napi_env, napi_callback_info, void *);
};

napi_value nativeEntry(napi_env env, napi_callback_info info) {
  void *data = nullptr;
  napi_get_cb_info(env, info, nullptr, nullptr, nullptr, &data);
  napi_value result = static_cast<RustNative *>(data)->call(env, info, data);
  rethrowEscaped();
  return result;
}

void copyMsg(char *msg, size_t cap, const char *what) {
  if (!msg || !cap)
    return;
  std::strncpy(msg, what, cap - 1);
  msg[cap - 1] = 0;
}

} // namespace

extern "C" {

struct sth_config {
  uint32_t size;
  uint8_t jit;
  uint8_t force_jit;
  uint8_t boot_old_gen;
  uint8_t pad[1];
  uint32_t init_heap_mb;
  uint32_t max_heap_mb;
  double occupancy;
  uint32_t jit_threshold;
};

struct sth_heap {
  uint64_t allocated;
  uint64_t heap_size;
  uint64_t va;
  uint64_t malloc_estimate;
  uint64_t external;
  uint32_t collections;
};

void sth_on_fatal(void (*hook)(const char *)) {
  fatalHook = hook;
  llvh::install_fatal_error_handler(onFatal, nullptr);
}

void *sth_create(const sth_config *c) {
  static std::once_flag terminateHook;
  std::call_once(terminateHook, [] { std::set_terminate(onTerminate); });
  try {
    auto gc = vm::GCConfig::Builder()
                  .withInitHeapSize((llvh::gcheapsize_t)c->init_heap_mb << 20)
                  .withMaxHeapSize((llvh::gcheapsize_t)c->max_heap_mb << 20)
                  .withOccupancyTarget(c->occupancy)
                  .withShouldReleaseUnused(vm::kReleaseUnusedYoungAlways)
                  // Boot allocations go straight to the old generation; Runtime::collect (sth_collect) ends it.
                  .withAllocInYoung(c->boot_old_gen == 0)
                  .withName("stella")
                  .build();
    auto b = vm::RuntimeConfig::Builder()
                 .withGCConfig(gc)
                 .withMicrotaskQueue(true)
                 .withES6BlockScoping(true)
                 .withEnableAsyncGenerators(true)
                 .withEnableHermesInternal(true)
                 .withEnableJIT(c->jit != 0)
                 .withForceJIT(c->force_jit != 0);
    if (c->jit_threshold)
      b.withJITThreshold(c->jit_threshold);
    bool profile = profileDir() != nullptr;
    if (profile)
      b.withEnableSampleProfiling(true);
    auto *holder = new Holder{vm::Runtime::create(b.build())};
#if HERMESVM_SAMPLING_PROFILER_AVAILABLE
    if (profile) {
      const char *hz = std::getenv("STELLA_JS_PROFILE_HZ");
      const char *ms = std::getenv("STELLA_JS_PROFILE_MS");
      vm::SamplingProfiler::enable(hz ? std::atof(hz) : 1000);
      holder->profiling = true;
      holder->profileUntil = std::chrono::steady_clock::now() + std::chrono::milliseconds(ms ? std::atol(ms) : 8000);
    }
#endif
    return holder;
  } catch (...) {
    return nullptr;
  }
}

napi_env sth_env(void *h, hermes_napi_host *host) {
  return hermes_napi_create_env(&*static_cast<Holder *>(h)->rt, host);
}

// The caller holds a lifetime guard across this request. Hermes permits this
// atomic notification from a foreign thread; only the VM processes the break.
void sth_interrupt(void *h) {
  static_cast<Holder *>(h)->rt->triggerTimeoutAsyncBreak();
}

void sth_destroy(void *h) {
  try {
    delete static_cast<Holder *>(h);
  } catch (...) {
  }
}

int sth_guard(void (*fn)(void *), void *data, char *msg, size_t cap) {
  try {
    rethrowEscaped();
    fn(data);
    rethrowEscaped();
    return 0;
  } catch (const vm::JSOutOfMemoryError &e) {
    copyMsg(msg, cap, e.what());
    return 2;
  } catch (const Fatal &f) {
    copyMsg(msg, cap, f.what.c_str());
    return 3;
  } catch (const std::exception &e) {
    copyMsg(msg, cap, e.what());
    return 3;
  } catch (...) {
    copyMsg(msg, cap, "unknown native exception");
    return 3;
  }
}

int sth_escape_pending() {
  return escaped ? 1 : 0;
}

napi_status sth_create_native(napi_env env, const char *name, size_t length, void *data, napi_value *result) {
  STH_SAFE(napi_create_function(env, name, length, nativeEntry, data, result))
}

napi_status sth_napi_create_bigint_int64(napi_env env, int64_t value, napi_value* result) { STH_SAFE(napi_create_bigint_int64(env, value, result)) }
napi_status sth_napi_get_value_bigint_int64(napi_env env, napi_value value, int64_t* result, bool* lossless) { STH_SAFE(napi_get_value_bigint_int64(env, value, result, lossless)) }
napi_status sth_napi_get_property_names(napi_env env, napi_value object, napi_value* result) { STH_SAFE(napi_get_property_names(env, object, result)) }
napi_status sth_napi_get_array_length(napi_env env, napi_value value, uint32_t* result) { STH_SAFE(napi_get_array_length(env, value, result)) }
napi_status sth_napi_get_element(napi_env env, napi_value object, uint32_t index, napi_value* result) { STH_SAFE(napi_get_element(env, object, index, result)) }
napi_status sth_napi_get_property(napi_env env, napi_value object, napi_value key, napi_value* result) { STH_SAFE(napi_get_property(env, object, key, result)) }
napi_status sth_napi_get_global(napi_env env, napi_value* result) { STH_SAFE(napi_get_global(env, result)) }
napi_status sth_napi_get_undefined(napi_env env, napi_value* result) { STH_SAFE(napi_get_undefined(env, result)) }
napi_status sth_napi_get_null(napi_env env, napi_value* result) { STH_SAFE(napi_get_null(env, result)) }
napi_status sth_napi_get_boolean(napi_env env, bool value, napi_value* result) { STH_SAFE(napi_get_boolean(env, value, result)) }
napi_status sth_napi_create_double(napi_env env, double value, napi_value* result) { STH_SAFE(napi_create_double(env, value, result)) }
napi_status sth_napi_create_string_utf8(napi_env env, const char* str, size_t length, napi_value* result) { STH_SAFE(napi_create_string_utf8(env, str, length, result)) }
napi_status sth_napi_create_object(napi_env env, napi_value* result) { STH_SAFE(napi_create_object(env, result)) }
napi_status sth_napi_create_array_with_length(napi_env env, size_t length, napi_value* result) { STH_SAFE(napi_create_array_with_length(env, length, result)) }
napi_status sth_napi_set_element(napi_env env, napi_value object, uint32_t index, napi_value value) { STH_SAFE(napi_set_element(env, object, index, value)) }
napi_status sth_napi_is_array(napi_env env, napi_value value, bool* result) { STH_SAFE(napi_is_array(env, value, result)) }
napi_status sth_napi_set_property(napi_env env, napi_value object, napi_value key, napi_value value) { STH_SAFE(napi_set_property(env, object, key, value)) }
napi_status sth_napi_set_named_property(napi_env env, napi_value object, const char* utf8name, napi_value value) { STH_SAFE(napi_set_named_property(env, object, utf8name, value)) }
napi_status sth_napi_get_named_property(napi_env env, napi_value object, const char* utf8name, napi_value* result) { STH_SAFE(napi_get_named_property(env, object, utf8name, result)) }
napi_status sth_napi_get_cb_info(napi_env env, napi_callback_info cbinfo, size_t* argc, napi_value* argv, napi_value* this_arg, void** data) { STH_SAFE(napi_get_cb_info(env, cbinfo, argc, argv, this_arg, data)) }
napi_status sth_napi_call_function(napi_env env, napi_value recv, napi_value func, size_t argc, const napi_value* argv, napi_value* result) { STH_SAFE(napi_call_function(env, recv, func, argc, argv, result)) }
napi_status sth_napi_typeof(napi_env env, napi_value value, napi_valuetype* result) { STH_SAFE(napi_typeof(env, value, result)) }
napi_status sth_napi_get_value_double(napi_env env, napi_value value, double* result) { STH_SAFE(napi_get_value_double(env, value, result)) }
napi_status sth_napi_get_value_bool(napi_env env, napi_value value, bool* result) { STH_SAFE(napi_get_value_bool(env, value, result)) }
napi_status sth_napi_get_value_string_utf8(napi_env env, napi_value value, char* buf, size_t bufsize, size_t* result) { STH_SAFE(napi_get_value_string_utf8(env, value, buf, bufsize, result)) }
napi_status sth_napi_coerce_to_string(napi_env env, napi_value value, napi_value* result) { STH_SAFE(napi_coerce_to_string(env, value, result)) }
napi_status sth_napi_is_typedarray(napi_env env, napi_value value, bool* result) { STH_SAFE(napi_is_typedarray(env, value, result)) }
napi_status sth_napi_get_typedarray_info(napi_env env, napi_value typedarray, napi_typedarray_type* type, size_t* length, void** data, napi_value* arraybuffer, size_t* byte_offset) { STH_SAFE(napi_get_typedarray_info(env, typedarray, type, length, data, arraybuffer, byte_offset)) }
napi_status sth_napi_is_arraybuffer(napi_env env, napi_value value, bool* result) { STH_SAFE(napi_is_arraybuffer(env, value, result)) }
napi_status sth_napi_get_arraybuffer_info(napi_env env, napi_value arraybuffer, void** data, size_t* byte_length) { STH_SAFE(napi_get_arraybuffer_info(env, arraybuffer, data, byte_length)) }
napi_status sth_napi_is_dataview(napi_env env, napi_value value, bool* result) { STH_SAFE(napi_is_dataview(env, value, result)) }
napi_status sth_napi_get_dataview_info(napi_env env, napi_value dataview, size_t* bytelength, void** data, napi_value* arraybuffer, size_t* byte_offset) { STH_SAFE(napi_get_dataview_info(env, dataview, bytelength, data, arraybuffer, byte_offset)) }
napi_status sth_napi_detach_arraybuffer(napi_env env, napi_value buffer) { STH_SAFE(napi_detach_arraybuffer(env, buffer)) }
napi_status sth_napi_create_arraybuffer(napi_env env, size_t byte_length, void** data, napi_value* result) { STH_SAFE(napi_create_arraybuffer(env, byte_length, data, result)) }
napi_status sth_napi_create_external_arraybuffer(napi_env env, void* external_data, size_t byte_length, node_api_basic_finalize finalize_cb, void* finalize_hint, napi_value* result) { STH_SAFE(napi_create_external_arraybuffer(env, external_data, byte_length, finalize_cb, finalize_hint, result)) }
napi_status sth_napi_create_typedarray(napi_env env, napi_typedarray_type type, size_t length, napi_value arraybuffer, size_t byte_offset, napi_value* result) { STH_SAFE(napi_create_typedarray(env, type, length, arraybuffer, byte_offset, result)) }
napi_status sth_napi_create_reference(napi_env env, napi_value value, uint32_t initial_refcount, napi_ref* result) { STH_SAFE(napi_create_reference(env, value, initial_refcount, result)) }
napi_status sth_napi_delete_reference(node_api_basic_env env, napi_ref ref) { STH_SAFE(napi_delete_reference(env, ref)) }
napi_status sth_napi_get_reference_value(napi_env env, napi_ref ref, napi_value* result) { STH_SAFE(napi_get_reference_value(env, ref, result)) }
napi_status sth_napi_create_promise(napi_env env, napi_deferred* deferred, napi_value* promise) { STH_SAFE(napi_create_promise(env, deferred, promise)) }
napi_status sth_napi_resolve_deferred(napi_env env, napi_deferred deferred, napi_value resolution) { STH_SAFE(napi_resolve_deferred(env, deferred, resolution)) }
napi_status sth_napi_reject_deferred(napi_env env, napi_deferred deferred, napi_value rejection) { STH_SAFE(napi_reject_deferred(env, deferred, rejection)) }
napi_status sth_napi_create_error(napi_env env, napi_value code, napi_value msg, napi_value* result) { STH_SAFE(napi_create_error(env, code, msg, result)) }
napi_status sth_napi_create_type_error(napi_env env, napi_value code, napi_value msg, napi_value* result) { STH_SAFE(napi_create_type_error(env, code, msg, result)) }
napi_status sth_napi_throw(napi_env env, napi_value error) { STH_SAFE(napi_throw(env, error)) }
napi_status sth_napi_is_exception_pending(napi_env env, bool* result) { STH_SAFE(napi_is_exception_pending(env, result)) }
napi_status sth_napi_get_and_clear_last_exception(napi_env env, napi_value* result) { STH_SAFE(napi_get_and_clear_last_exception(env, result)) }
napi_status sth_napi_open_handle_scope(napi_env env, napi_handle_scope* result) { STH_SAFE(napi_open_handle_scope(env, result)) }
napi_status sth_napi_close_handle_scope(napi_env env, napi_handle_scope scope) { STH_SAFE(napi_close_handle_scope(env, scope)) }

napi_status sth_run_bytecode(napi_env env, const uint8_t *data, size_t size, void (*finalize)(const uint8_t *, size_t, void *), void *hint, const char *url, const hermes_bytecode_flags *flags, napi_value *result) {
  STH_SAFE(hermes_run_bytecode(env, data, size, finalize, hint, url, flags, result))
}

int sth_drain(void *h) {
  if (escaped)
    return 2;
  try {
    auto &holder = *static_cast<Holder *>(h);
    auto &rt = *holder.rt;
    if (holder.profiling && std::chrono::steady_clock::now() >= holder.profileUntil)
      dumpProfile(holder);
    if (rt.drainJobs() == vm::ExecutionStatus::EXCEPTION) {
      rt.clearThrownValue();
      return 1;
    }
    // End of the job: WeakRef targets deref'd during it may be collected again (ES ClearKeptObjects).
    rt.clearKeptObjects();
    // A FinalizationRegistry target can only have died in a collection, so registries are scanned once per collection.
    unsigned gcs = rt.getHeap().getNumGCs();
    if (gcs == holder.finalizedAtGC)
      return 0;
    holder.finalizedAtGC = gcs;
    if (rt.cleanUpFinalizationCallbacks() == vm::ExecutionStatus::EXCEPTION || rt.drainJobs() == vm::ExecutionStatus::EXCEPTION) {
      rt.clearThrownValue();
      return 1;
    }
    return 0;
  } catch (...) {
    escape();
    return 2;
  }
}

void sth_collect(void *h) {
  if (escaped)
    return;
  try {
    auto &holder = *static_cast<Holder *>(h);
    auto &rt = *holder.rt;
    rt.collect("stella-idle");
    rt.getHeap().returnFreeMemory();
    auto now = std::chrono::steady_clock::now();
    if (now - holder.coldCodeAt >= std::chrono::seconds(60) && rt.dropColdCode().ran)
      holder.coldCodeAt = now;
  } catch (...) {
    escape();
  }
}

void sth_heap_info(void *h, sth_heap *out) {
  try {
    vm::GCBase::HeapInfo hi;
    static_cast<Holder *>(h)->rt->getHeap().getHeapInfoWithMallocSize(hi);
    out->allocated = hi.allocatedBytes;
    out->heap_size = hi.heapSize;
    out->va = hi.va;
    out->malloc_estimate = hi.mallocSizeEstimate;
    out->external = hi.externalBytes;
    out->collections = hi.numCollections;
  } catch (...) {
    escape();
  }
}

static size_t heapCensus(void *h, char *out, size_t cap);

size_t sth_heap_census(void *h, char *out, size_t cap) {
  if (escaped)
    return 0;
  try {
    return heapCensus(h, out, cap);
  } catch (...) {
    escape();
    return 0;
  }
}

static size_t heapCensus(void *h, char *out, size_t cap) {
  auto &rt = *static_cast<Holder *>(h)->rt;
  rt.collect("stella-census");
  struct Bucket {
    size_t count = 0, bytes = 0, malloc = 0;
  };
  std::map<std::string, Bucket> kinds;
  struct Big {
    size_t bytes;
    std::string kind, text;
  };
  std::vector<Big> big;
  std::map<std::string, Bucket> prefixes;
  rt.getHeap().forAllObjs([&](vm::GCCell *cell) {
    std::string kind = vm::cellKindStr(cell->getKind());
    size_t bytes = cell->getAllocatedSize();
    size_t malloc = cell->getVT()->getMallocSize(cell);
    auto &b = kinds[kind];
    b.count++;
    b.bytes += bytes;
    b.malloc += malloc;
    size_t total = bytes + malloc;
    if (auto *s = vm::dyn_vmcast<vm::StringPrimitive>(cell); s && s->getStringLength() >= 128) {
      std::string p;
      if (s->isASCII()) {
        auto ref = s->getStringRef<char>();
        for (size_t i = 0; i < ref.size() && p.size() < 40; ++i)
          p.push_back(ref[i] >= 32 && ref[i] < 127 && ref[i] != '"' && ref[i] != '\\' ? ref[i] : ' ');
      } else {
        auto ref = s->getStringRef<char16_t>();
        for (size_t i = 0; i < ref.size() && p.size() < 40; ++i)
          p.push_back(ref[i] >= 32 && ref[i] < 127 && ref[i] != '"' && ref[i] != '\\' ? (char)ref[i] : ' ');
      }
      auto &pb = prefixes[p];
      pb.count++;
      pb.bytes += total;
    }
    if (total < 16384)
      return;
    std::string text;
    if (auto *s = vm::dyn_vmcast<vm::StringPrimitive>(cell)) {
      if (s->isASCII()) {
        auto ref = s->getStringRef<char>();
        for (size_t i = 0; i < ref.size() && text.size() < 100; ++i)
          text.push_back(ref[i] >= 32 && ref[i] < 127 && ref[i] != '"' && ref[i] != '\\' ? ref[i] : ' ');
      }
      text += " len=" + std::to_string(s->getStringLength());
    }
    big.push_back({total, kind, text});
  });
  std::sort(big.begin(), big.end(), [](const Big &a, const Big &b) { return a.bytes > b.bytes; });
  std::string json = "{\"kinds\":{";
  bool first = true;
  for (auto &[k, b] : kinds) {
    json += (first ? "\"" : ",\"") + k + "\":[" + std::to_string(b.count) + "," + std::to_string(b.bytes) + "," + std::to_string(b.malloc) + "]";
    first = false;
  }
  json += "},\"bigCount\":" + std::to_string(big.size()) + ",\"big\":[";
  for (size_t i = 0; i < big.size() && i < 40; ++i)
    json += (i ? ",[" : "[") + std::to_string(big[i].bytes) + ",\"" + big[i].kind + "\",\"" + big[i].text + "\"]";
  json += "],\"prefixes\":[";
  std::vector<std::pair<std::string, Bucket>> ps(prefixes.begin(), prefixes.end());
  std::sort(ps.begin(), ps.end(), [](auto &a, auto &b) { return a.second.bytes > b.second.bytes; });
  for (size_t i = 0; i < ps.size() && i < 60; ++i)
    json += (i ? ",[" : "[") + std::to_string(ps[i].second.bytes) + "," + std::to_string(ps[i].second.count) + ",\"" + ps[i].first + "\"]";
  json += "]}";
  if (json.size() < cap)
    memcpy(out, json.c_str(), json.size() + 1);
  return json.size() + 1;
}

#ifdef HERMES_MEMORY_INSTRUMENTATION
static int heapSnapshot(void *h, const char *path) {
  auto &rt = *static_cast<Holder *>(h)->rt;
  rt.collect("stella-snapshot");
  std::error_code ec;
  llvh::raw_fd_ostream os(path, ec);
  if (ec)
    return 1;
  rt.getHeap().createSnapshot(os, false);
  os.close();
  llvh::raw_fd_ostream scripts((std::string(path) + ".scripts.json").c_str(), ec);
  if (ec)
    return 1;
  scripts << "[";
  bool first = true;
  for (auto &rm : rt.getRuntimeModules()) {
    scripts << (first ? "" : ",") << "[" << rm.getScriptID() << ",\"";
    first = false;
    for (char c : rm.getSourceURL()) {
      if (c == '"' || c == '\\')
        scripts << '\\';
      scripts << c;
    }
    scripts << "\"]";
  }
  scripts << "]";
  return 0;
}
#endif

int sth_heap_snapshot(void *h, const char *path) {
#ifdef HERMES_MEMORY_INSTRUMENTATION
  if (escaped)
    return 3;
  try {
    return heapSnapshot(h, path);
  } catch (...) {
    escape();
    return 3;
  }
#else
  return 2;
#endif
}

void sth_free_bytecode(uint8_t *b) {
  hermes_free_bytecode(b);
}

static napi_status runSource(napi_env env, const uint8_t *src, size_t size, const char *url, int lazy, int interruptible, napi_value *result);

napi_status sth_run_source(napi_env env, const uint8_t *src, size_t size, const char *url, int lazy, int interruptible, napi_value *result) {
  STH_SAFE(runSource(env, src, size, url, lazy, interruptible, result))
}

static napi_status runSource(napi_env env, const uint8_t *src, size_t size, const char *url, int lazy, int interruptible, napi_value *result) {
  NAPI_PREAMBLE(env);
  using namespace hermes::vm;
  Runtime &runtime = env->runtime;
  auto buffer = std::make_unique<hermes::StdStringBuffer>(std::string(reinterpret_cast<const char *>(src), size));
  hermes::hbc::CompileFlags flags;
  flags.format = hermes::Execute;
  flags.includeLibHermes = false;
  flags.enableGenerator = true;
  flags.enableES6BlockScoping = true;
  flags.enableAsyncGenerators = true;
  flags.enableTDZ = true;
  flags.lazy = lazy != 0;
  flags.emitAsyncBreakCheck = interruptible != 0;
  llvh::StringRef sourceURL = url ? url : "";
  auto bc = hermes::hbc::createBCProviderFromSrc(std::move(buffer), sourceURL, {}, flags);
  if (!bc.first) {
    (void)runtime.raiseSyntaxError(TwineChar16(bc.second));
    return captureRuntimeException(env, napi_pending_exception);
  }
  RuntimeModuleFlags rmflags{};
  auto res = runtime.runBytecode(std::move(bc.first), rmflags, sourceURL, Runtime::makeNullHandle<Environment>());
  if (LLVM_UNLIKELY(res == ExecutionStatus::EXCEPTION))
    return captureRuntimeException(env, napi_pending_exception);
  *result = env->addToCurrentScope(*res);
  return napi_clear_last_error(env);
}

int sth_compile_free(const uint8_t *src, size_t size, const char *url, int optimize, uint8_t **out, size_t *out_size, char *err, size_t cap) {
  using namespace hermes;
  try {
    auto buffer = std::make_unique<StdStringBuffer>(std::string(reinterpret_cast<const char *>(src), size));
    hbc::CompileFlags flags;
    flags.format = EmitBundle;
    flags.includeLibHermes = false;
    flags.enableGenerator = true;
    flags.enableES6BlockScoping = true;
    flags.enableAsyncGenerators = true;
    flags.enableTDZ = true;
    auto res = hbc::createBCProviderFromSrc(std::move(buffer), url ? url : "", "", flags, "global", nullptr, nullptr, optimize ? hbc::fullOptimizationPipeline : nullptr);
    if (!res.first) {
      if (err && cap) {
        std::snprintf(err, cap, "%s", res.second.c_str());
      }
      return 1;
    }
    auto hash = llvh::SHA1::hash(llvh::makeArrayRef(src, size));
    std::string bytes;
    llvh::raw_string_ostream os(bytes);
    BytecodeGenerationOptions opts(EmitBundle);
    opts.optimizationEnabled = optimize != 0;
    hbc::serializeBytecodeModule(*res.first->getBytecodeModule(), hash, os, opts);
    os.flush();
    auto *mem = static_cast<uint8_t *>(std::malloc(bytes.size()));
    if (!mem)
      return 2;
    std::memcpy(mem, bytes.data(), bytes.size());
    *out = mem;
    *out_size = bytes.size();
    return 0;
  } catch (const std::exception &e) {
    if (err && cap)
      std::snprintf(err, cap, "%s", e.what());
    return 3;
  } catch (const Fatal &f) {
    if (err && cap)
      std::snprintf(err, cap, "%s", f.what.c_str());
    return 3;
  } catch (...) {
    if (err && cap)
      std::snprintf(err, cap, "unknown native exception");
    return 3;
  }
}

}