//! The processor Stella needs. Its Bun refuses to run without SSE4.2, and the engine's allocator is built for the
//! same level (jsvm/hermes/build-hermes.ts), so on x64 without it nothing Stella ships can start. Processors have
//! had it since about 2009; virtual machines with a generic model (kvm64, qemu64) hide it.

/// Shown in the launcher's window, which fits two lines, and counted as `unsupported-cpu` (setup_report.h reads
/// "processor isn't supported"). install.sh says it at more length.
pub const UNSUPPORTED: &str = "This processor isn't supported: it lacks SSE4.2. In a virtual machine, use the host's processor.";

/// True only for an x64 processor that says it has no SSE4.2; arm64 is never held back.
pub fn unsupported() -> bool {
    #[cfg(target_arch = "x86_64")]
    return !std::arch::is_x86_feature_detected!("sse4.2");
    #[cfg(not(target_arch = "x86_64"))]
    false
}
