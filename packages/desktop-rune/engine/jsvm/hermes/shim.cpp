#include "hermes/Public/JSOutOfMemoryError.h"
#include "hermes/Public/RuntimeConfig.h"
#include "hermes/VM/Runtime.h"
#include "hermes/VM/StringPrimitive.h"
#include <algorithm>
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
};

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
  uint8_t pad[2];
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
    return new Holder{vm::Runtime::create(b.build())};
  } catch (...) {
    return nullptr;
  }
}

napi_env sth_env(void *h, hermes_napi_host *host) {
  return hermes_napi_create_env(&*static_cast<Holder *>(h)->rt, host);
}

void sth_destroy(void *h) {
  try {
    delete static_cast<Holder *>(h);
  } catch (...) {
  }
}

int sth_guard(void (*fn)(void *), void *data, char *msg, size_t cap) {
  try {
    fn(data);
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

int sth_drain(void *h) {
  auto &rt = *static_cast<Holder *>(h)->rt;
  if (rt.drainJobs() == vm::ExecutionStatus::EXCEPTION) {
    rt.clearThrownValue();
    return 1;
  }
  return 0;
}

void sth_collect(void *h) {
  auto &rt = *static_cast<Holder *>(h)->rt;
  rt.collect("stella-idle");
  rt.getHeap().returnFreeMemory();
}

void sth_heap_info(void *h, sth_heap *out) {
  vm::GCBase::HeapInfo hi;
  static_cast<Holder *>(h)->rt->getHeap().getHeapInfoWithMallocSize(hi);
  out->allocated = hi.allocatedBytes;
  out->heap_size = hi.heapSize;
  out->va = hi.va;
  out->malloc_estimate = hi.mallocSizeEstimate;
  out->external = hi.externalBytes;
  out->collections = hi.numCollections;
}

size_t sth_heap_census(void *h, char *out, size_t cap) {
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

int sth_heap_snapshot(void *h, const char *path) {
#ifdef HERMES_MEMORY_INSTRUMENTATION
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
#else
  return 2;
#endif
}

void sth_free_bytecode(uint8_t *b) {
  hermes_free_bytecode(b);
}

napi_status sth_run_source(napi_env env, const uint8_t *src, size_t size, const char *url, int lazy, napi_value *result) {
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
  }
}

}