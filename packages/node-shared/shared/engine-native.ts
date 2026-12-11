type Bytes = Uint8Array | ArrayBuffer;
type ImageOps = { resize?: { width: number; height: number; fit: "fill" | "contain" | "cover" | "inside" }; rotate?: number; flipX?: boolean; flipY?: boolean; crop?: { x: number; y: number; width: number; height: number } };
type ImageOutput = { format: "png" | "jpeg" | "webp"; quality?: number };
type MediaKind = "camera" | "microphone" | "screen" | "accessibility";

/** The engine's natives the shared host code calls directly (the full ABI is packages/hermes-host/src/native.ts). */
export type EngineNative = {
  core: { sleepSync(ms: number): void; generation?(): number; reloadVm?(reason?: string): boolean };
  rune?: { ready?(): void; restored?(): void; keep?(key: string, value: string | null): void; kept?(key: string): string | null; launch?(): string };
  net: {
    requestSync(target: string, message: Bytes | string, timeoutMs: number, until?: Bytes | string | null): { connected: boolean; reply: ArrayBuffer; closed: boolean; timedOut: boolean };
    /** Whether this process carries a listener on `path` through a hibernation that no generation adopted yet; `listen` on it takes it back. */
    carries?(path: string): boolean;
  };
  image: {
    transformAsync(source: Bytes | string, ops: ImageOps & { trimBottom: { pad: number; minHeight: number; tolerance: number } }, output: ImageOutput): Promise<{ data: ArrayBuffer; drawn: number }>;
    transformAsync(source: Bytes | string, ops: ImageOps, output: ImageOutput): Promise<ArrayBuffer>;
    probe(source: Bytes | string): { width: number; height: number; format: string; orientation: number } | null;
    transform(source: Bytes | string, ops: ImageOps, output: ImageOutput): ArrayBuffer;
    decodeRgba(source: Bytes | string): { width: number; height: number; data: ArrayBuffer };
    encodeRgba(rgba: Bytes, width: number, height: number, format: "png" | "jpeg" | "webp", quality: number): ArrayBuffer;
  };
  platform: {
    systemIdleSeconds(): number;
    mediaAccess(kind: MediaKind): "granted" | "denied" | "not-determined" | "restricted" | "unknown";
    requestMediaAccess(kind: MediaKind): Promise<boolean>;
    defaultAudioOutput(): { name: string; uid: string } | null;
    protectData(data: Bytes, entropy: Bytes | null): ArrayBuffer;
    unprotectData(data: Bytes, entropy: Bytes | null): ArrayBuffer;
    registryString(hive: "HKCU" | "HKLM", key: string, value: string): string | null;
    workArea(): { x: number; y: number; width: number; height: number; dpi: number; screenWidth: number; screenHeight: number };
    firstPipeInstance(name: string): boolean;
    isProcessorFeaturePresent(feature: number): boolean;
    processImagePath(pid: number): string | null;
  };
};

/** The engine's natives when this code runs on the engine's embedded JS VM (Hermes or JSC); undefined on Bun or Node. */
export const engineNative = (): EngineNative | undefined => {
  const native = (globalThis as { __stellaNative?: { core?: unknown } }).__stellaNative;
  return typeof native?.core === "object" ? (native as unknown as EngineNative) : undefined;
};

/** True on the engine's VM, where `process.execPath` is the engine and Bun-only APIs (bun:ffi, Workers, HTMLRewriter) are absent. */
export const hostRunsInEngine = (): boolean => engineNative() !== undefined;
/** The engine VM's generation: 1 on a first boot (and on Bun), above 1 when the engine booted this host again in place after its VM died. */
export const engineVmGeneration = (): number => engineNative()?.core.generation?.() ?? 1;
/** True in a host generation the engine booted because a hibernated host was woken (its carried sockets are still open). */
export const engineWokeFromHibernation = (): boolean =>
  (globalThis as { __stellaNative?: { rune?: { woke?(): boolean } } }).__stellaNative?.rune?.woke?.() === true;
/** The engine process (the one owning Stella's windows): this process on the engine's VM, the parent of a Bun host the engine started on its bridge. */
export const enginePid = (): number => (hostRunsInEngine() || !process.env.STELLA_RUNE_BRIDGE_OUT_FD ? process.pid : process.ppid);
/** Tells the engine this VM generation's host is up; until then a boot exception or the engine's boot deadline hands the failure to the launcher. */
export const engineHostReady = (): void => engineNative()?.rune?.ready?.();

/** What a launch frame needs from the engine, read synchronously on the engine's VM (the appearance the engine seeded from
 * the last run, null while unknown, and a quiet relaunch's "hidden" | "minimized" | "behind"); null on Bun or Node. */
export const engineLaunchState = (): { appearance: { dark: boolean; reducedMotion?: boolean; accentColor?: string } | null; quiet: string | null } | null => {
  const raw = engineNative()?.rune?.launch?.();
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw) as { appearance?: { dark: boolean } | null; quiet?: string | null };
    return { appearance: parsed.appearance ?? null, quiet: parsed.quiet ?? null };
  } catch {
    return null;
  }
};

export const engineUiRestored = (): void => engineNative()?.rune?.restored?.();
/** Engine-process state that outlives VM generations (gone with the engine); null on Bun or Node, where the process is the host. */
export const engineKept = (key: string): string | null => engineNative()?.rune?.kept?.(key) ?? null;
export const engineKeep = (key: string, value: string | null): void => engineNative()?.rune?.keep?.(key, value);
