import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  HARDWARE_NVIDIA_GENERATIONS,
  isHardwareGeneration,
  isHardwareOs,
  type HardwareArch,
  type HardwareEvent,
  type HardwareGpuKind,
  type HardwareGpuVendor,
  type HardwareRam,
  type HardwareVram,
} from "@stella/contracts/telemetry/anonymous-counts";

type Gpu = {
  vendor: HardwareGpuVendor;
  kind: HardwareGpuKind;
  vramBytes: number | null;
  gen?: string;
};

const GIB = 1024 ** 3;
const COMMAND_TIMEOUT_MS = 8_000;

const run = (file: string, args: string[], timeout = COMMAND_TIMEOUT_MS): Promise<string | null> =>
  new Promise((resolve) => {
    try {
      execFile(
        file,
        args,
        { encoding: "utf8", windowsHide: true, timeout, maxBuffer: 1024 * 1024 },
        (error, stdout) => resolve(error ? null : stdout),
      );
    } catch {
      resolve(null);
    }
  });

const VRAM_STEPS: readonly [number, HardwareVram][] = [
  [2, "2"], [3, "3"], [4, "4"], [6, "6"], [8, "8"], [10, "10"], [12, "12"], [16, "16"], [20, "20"], [24, "24"], [32, "32"],
];
const RAM_STEPS: readonly [number, HardwareRam][] = [
  [8, "8"], [12, "12"], [16, "16"], [24, "24"], [32, "32"], [48, "48"], [64, "64"], [96, "96"],
];

// Reported sizes sit at or under the nominal one (firmware and integrated-graphics reservations), so round up.
const roundUp = <T extends string>(gib: number, steps: readonly [number, T][], above: T): T =>
  steps.find(([gb]) => gib <= gb * 1.02)?.[1] ?? above;

export const vramBucket = (bytes: number): HardwareVram =>
  bytes / GIB < 1.5 ? "lt2" : roundUp(bytes / GIB, VRAM_STEPS, "48+");

export const ramBucket = (bytes: number): HardwareRam =>
  bytes / GIB < 5.5 ? "lt8" : roundUp(bytes / GIB, RAM_STEPS, "128+");

const nvidiaGeneration = (computeCap: string | undefined): string => {
  const match = /^(\d+)\.(\d+)$/.exec(computeCap?.trim() ?? "");
  if (!match) return "unknown";
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const gen: (typeof HARDWARE_NVIDIA_GENERATIONS)[number] =
    major < 6 ? "maxwell-or-older"
    : major === 6 ? "pascal"
    : major === 7 ? (minor >= 5 ? "turing" : "volta")
    : major === 8 ? (minor >= 9 ? "ada" : "ampere")
    : major === 9 ? "hopper"
    : "blackwell";
  return gen;
};

const NVIDIA_SMI_PATHS =
  process.platform === "win32"
    ? [
        path.join(process.env.SystemRoot || "C:\\Windows", "System32", "nvidia-smi.exe"),
        path.join(process.env.ProgramFiles || "C:\\Program Files", "NVIDIA Corporation", "NVSMI", "nvidia-smi.exe"),
        "nvidia-smi",
      ]
    : ["nvidia-smi"];

type NvidiaCard = { vramBytes: number; gen: string };

const readNvidiaCards = async (): Promise<NvidiaCard[] | null> => {
  for (const file of NVIDIA_SMI_PATHS) {
    const withCap = await run(file, ["--query-gpu=memory.total,compute_cap", "--format=csv,noheader,nounits"]);
    const text = withCap ?? (await run(file, ["--query-gpu=memory.total", "--format=csv,noheader,nounits"]));
    if (text === null) continue;
    const cards = text
      .split(/\r?\n/)
      .map((line) => line.split(",").map((part) => part.trim()))
      .filter(([mib]) => mib && Number.isFinite(Number(mib)) && Number(mib) > 0)
      .map(([mib, cap]) => ({ vramBytes: Number(mib) * 1024 * 1024, gen: nvidiaGeneration(cap) }));
    if (cards.length > 0) return cards;
  }
  return null;
};

const INTEL_DISCRETE = (device: number) =>
  (device >= 0x4905 && device <= 0x4909) || (device >= 0x5690 && device <= 0x56cf) || (device >= 0xe200 && device <= 0xe2ff);

const AMD_APUS = new Set([
  0x9874, 0x9875, 0x9876, 0x9877, 0x98e4, 0x15dd, 0x15d8, 0x1636, 0x164c, 0x1638, 0x15e7, 0x1681, 0x164e, 0x1506,
  0x15bf, 0x15c8, 0x1900, 0x1901, 0x150e, 0x1586, 0x13c0, 0x163f, 0x1435, 0x13fe, 0x1114,
]);
const AMD_APU = (device: number) =>
  AMD_APUS.has(device) ||
  (device >= 0x1304 && device <= 0x131d) ||
  (device >= 0x9830 && device <= 0x985f) ||
  (device >= 0x9900 && device <= 0x99ff);

const VIRTUAL_VENDORS = new Set([0x1af4, 0x15ad, 0x1234, 0x1414, 0x80ee, 0x1b36, 0x1013]);

const pciGpu = (vendor: number, device: number, vramBytes: number | null): Gpu => {
  switch (vendor) {
    case 0x10de:
      return { vendor: "nvidia", kind: "discrete", vramBytes };
    case 0x1002: {
      const integrated = AMD_APU(device) || (vramBytes !== null && vramBytes < 3 * GIB);
      return { vendor: "amd", kind: integrated ? "integrated" : vramBytes === null ? "unknown" : "discrete", vramBytes };
    }
    case 0x8086:
      return INTEL_DISCRETE(device)
        ? { vendor: "intel", kind: "discrete", vramBytes }
        : { vendor: "intel", kind: "integrated", vramBytes: null };
    case 0x5143:
      return { vendor: "qualcomm", kind: "integrated", vramBytes: null };
    case 0x106b:
      return { vendor: "apple", kind: "unified", vramBytes: null };
    default:
      return VIRTUAL_VENDORS.has(vendor)
        ? { vendor: "virtual", kind: "unknown", vramBytes: null }
        : { vendor: "other", kind: "unknown", vramBytes };
  }
};

const KIND_RANK: Record<HardwareGpuKind, number> = { discrete: 4, unified: 3, integrated: 2, unknown: 1, none: 0 };
const VENDOR_RANK: Partial<Record<HardwareGpuVendor, number>> = { nvidia: 3, amd: 2, intel: 1 };

const best = (gpus: Gpu[]): Gpu | null =>
  gpus.reduce<Gpu | null>((top, gpu) => {
    if (!top) return gpu;
    const kind = KIND_RANK[gpu.kind] - KIND_RANK[top.kind];
    if (kind !== 0) return kind > 0 ? gpu : top;
    if (gpu.vendor === "virtual" || top.vendor === "virtual") return top.vendor === "virtual" ? gpu : top;
    const vram = (gpu.vramBytes ?? 0) - (top.vramBytes ?? 0);
    if (vram !== 0) return vram > 0 ? gpu : top;
    return (VENDOR_RANK[gpu.vendor] ?? 0) > (VENDOR_RANK[top.vendor] ?? 0) ? gpu : top;
  }, null);

const withNvidia = async (gpus: Gpu[]): Promise<Gpu[]> => {
  if (!gpus.some((gpu) => gpu.vendor === "nvidia")) return gpus;
  const cards = await readNvidiaCards();
  if (!cards) return gpus.map((gpu) => (gpu.vendor === "nvidia" ? { ...gpu, gen: "unknown" } : gpu));
  const biggest = cards.reduce((a, b) => (b.vramBytes > a.vramBytes ? b : a));
  return gpus.map((gpu) => (gpu.vendor === "nvidia" ? { ...gpu, vramBytes: biggest.vramBytes, gen: biggest.gen } : gpu));
};

const readHex = async (file: string): Promise<number | null> => {
  const text = await readFile(file, "utf8").catch(() => null);
  const value = text === null ? NaN : Number.parseInt(text.trim(), 16);
  return Number.isFinite(value) ? value : null;
};

const LINUX_PLATFORM_DRIVERS: Record<string, Gpu> = {
  asahi: { vendor: "apple", kind: "unified", vramBytes: null },
  msm: { vendor: "qualcomm", kind: "integrated", vramBytes: null },
  panfrost: { vendor: "other", kind: "integrated", vramBytes: null },
  panthor: { vendor: "other", kind: "integrated", vramBytes: null },
  v3d: { vendor: "other", kind: "integrated", vramBytes: null },
  vc4: { vendor: "other", kind: "integrated", vramBytes: null },
  "mediatek-drm": { vendor: "other", kind: "integrated", vramBytes: null },
  "rockchip-drm": { vendor: "other", kind: "integrated", vramBytes: null },
};

const linuxGpus = async (): Promise<Gpu[]> => {
  const root = "/sys/bus/pci/devices";
  const devices = await readdir(root).catch(() => [] as string[]);
  const gpus: Gpu[] = [];
  for (const name of devices) {
    const dir = path.join(root, name);
    const cls = await readHex(path.join(dir, "class"));
    if (cls === null || cls >> 16 !== 0x03) continue;
    const vendor = await readHex(path.join(dir, "vendor"));
    const device = await readHex(path.join(dir, "device"));
    if (vendor === null || device === null) continue;
    const vramText = await readFile(path.join(dir, "mem_info_vram_total"), "utf8").catch(() => null);
    const vram = vramText === null ? NaN : Number(vramText.trim());
    gpus.push(pciGpu(vendor, device, Number.isFinite(vram) && vram > 0 ? vram : null));
  }
  if (gpus.length > 0) return gpus;
  const cards = (await readdir("/sys/class/drm").catch(() => [] as string[])).filter((card) => /^card\d+$/.test(card));
  for (const card of cards) {
    const driver = await readFile(path.join("/sys/class/drm", card, "device", "uevent"), "utf8").catch(() => "");
    const name = /^DRIVER=(.+)$/m.exec(driver)?.[1]?.trim() ?? "";
    gpus.push(LINUX_PLATFORM_DRIVERS[name] ?? { vendor: "other", kind: "unknown", vramBytes: null });
  }
  return gpus;
};

const WINDOWS_QUERY = [
  "$ErrorActionPreference='SilentlyContinue'",
  "$cls='HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}'",
  "$reg=@(Get-ChildItem $cls | ForEach-Object { $p=Get-ItemProperty $_.PSPath; $m=$p.'HardwareInformation.qwMemorySize'; if (-not $m) { $s=$p.'HardwareInformation.MemorySize'; if ($s -is [byte[]]) { $m=[BitConverter]::ToUInt32($s,0) } else { $m=$s } }; [pscustomobject]@{id=[string]$p.MatchingDeviceId; mem=[double]$m} })",
  "$gpus=@(Get-CimInstance Win32_VideoController | ForEach-Object { $pnp=([string]$_.PNPDeviceID).ToLower(); $mem=($reg | Where-Object { $_.id -and $pnp.StartsWith($_.id.ToLower()) } | Measure-Object -Property mem -Maximum).Maximum; [pscustomobject]@{pnp=$pnp; mem=[double]$mem; ram=[double]$_.AdapterRAM} })",
  "ConvertTo-Json -Compress -Depth 3 @{gpus=$gpus}",
].join("; ");

// Win32_VideoController.AdapterRAM is a uint32, so any card with 4 GB or more reads as the ceiling.
const ADAPTER_RAM_CEILING = 4 * GIB - 1024 * 1024;

const windowsGpus = async (): Promise<Gpu[] | null> => {
  const text = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_QUERY], 20_000);
  if (text === null) return null;
  let parsed: { gpus?: unknown } | null;
  try {
    parsed = JSON.parse(text.trim()) as { gpus?: unknown } | null;
  } catch {
    return null;
  }
  const rows = Array.isArray(parsed?.gpus) ? parsed.gpus : parsed?.gpus ? [parsed.gpus] : [];
  return rows.flatMap((row: unknown) => {
    const { pnp, mem, ram } = (row ?? {}) as { pnp?: unknown; mem?: unknown; ram?: unknown };
    if (typeof pnp !== "string") return [];
    const vramBytes =
      typeof mem === "number" && mem > 0 ? mem : typeof ram === "number" && ram > 0 && ram < ADAPTER_RAM_CEILING ? ram : null;
    if (/ven_qcom|ven_5143/.test(pnp)) return [{ vendor: "qualcomm", kind: "integrated", vramBytes: null } satisfies Gpu];
    const vendor = /ven_([0-9a-f]{4})/.exec(pnp)?.[1];
    const device = /dev_([0-9a-f]{4})/.exec(pnp)?.[1];
    if (!vendor || !device) return [{ vendor: "other", kind: "unknown", vramBytes: null } satisfies Gpu];
    return [pciGpu(Number.parseInt(vendor, 16), Number.parseInt(device, 16), vramBytes)];
  });
};

const appleChip = (brand: string): string => {
  const match = /\bM(\d)\s*(Pro|Max|Ultra)?\b/i.exec(brand);
  if (!match) return "apple-other";
  const chip = `m${match[1]}${match[2] ? `-${match[2].toLowerCase()}` : ""}`;
  return isHardwareGeneration(chip) ? chip : "apple-other";
};

const macSize = (text: unknown): number | null => {
  const match = typeof text === "string" ? /([\d.]+)\s*(GB|MB)/i.exec(text) : null;
  if (!match) return null;
  return Number(match[1]) * (match[2]!.toUpperCase() === "GB" ? GIB : 1024 * 1024);
};

const intelMacGpus = async (): Promise<Gpu[]> => {
  const text = await run("/usr/sbin/system_profiler", ["SPDisplaysDataType", "-json"], 20_000);
  let items: Record<string, unknown>[] = [];
  try {
    items = (JSON.parse(text ?? "") as { SPDisplaysDataType?: Record<string, unknown>[] }).SPDisplaysDataType ?? [];
  } catch {
    return [];
  }
  return items.map((item) => {
    const vendorText = String(item.sppci_vendor ?? item.spdisplays_vendor ?? "").toLowerCase();
    const vendor: HardwareGpuVendor = /amd|ati/.test(vendorText)
      ? "amd"
      : /nvidia/.test(vendorText)
        ? "nvidia"
        : /intel/.test(vendorText)
          ? "intel"
          : "other";
    const builtIn = String(item.sppci_bus ?? "").includes("builtin") || item.spdisplays_vram_shared !== undefined;
    const vramBytes = builtIn ? null : macSize(item.spdisplays_vram ?? item.sppci_vram);
    return { vendor, kind: builtIn ? "integrated" : "discrete", vramBytes } satisfies Gpu;
  });
};

const macGpu = async (): Promise<{ gpu: Gpu | null; arm: boolean }> => {
  const translated = (await run("/usr/sbin/sysctl", ["-n", "sysctl.proc_translated"]))?.trim() === "1";
  const arm = process.arch === "arm64" || translated;
  if (arm) {
    const brand = (await run("/usr/sbin/sysctl", ["-n", "machdep.cpu.brand_string"])) ?? "";
    return { gpu: { vendor: "apple", kind: "unified", vramBytes: null, gen: appleChip(brand) }, arm };
  }
  return { gpu: best(await intelMacGpus()), arm };
};

const osLabel = (): string => {
  const release = os.release();
  if (process.platform === "win32") {
    const build = Number(release.split(".")[2]);
    return !Number.isFinite(build) ? "windows" : build >= 22000 ? "win11" : "win10";
  }
  if (process.platform === "darwin") {
    const darwin = Number(release.split(".")[0]);
    const label = `macos${darwin >= 25 ? darwin + 1 : darwin - 9}`;
    return isHardwareOs(label) ? label : "macos10";
  }
  return "linux";
};

const archLabel = (arm: boolean): HardwareArch => {
  if (arm || process.arch === "arm64") return "arm64";
  if (process.platform === "win32" && /arm/i.test(`${process.env.PROCESSOR_IDENTIFIER ?? ""} ${process.env.PROCESSOR_ARCHITEW6432 ?? ""}`))
    return "arm64";
  if (process.platform === "linux" && /^(aarch64|arm64)$/.test(os.machine?.() ?? "")) return "arm64";
  return process.arch === "x64" ? "x64" : "other";
};

export const readHardware = async (): Promise<HardwareEvent> => {
  let gpu: Gpu | null = null;
  let arm = false;
  let read = true;
  try {
    if (process.platform === "darwin") {
      ({ gpu, arm } = await macGpu());
    } else if (process.platform === "win32") {
      const listed = await windowsGpus();
      read = listed !== null;
      gpu = best(await withNvidia(listed ?? []));
    } else {
      gpu = best(await withNvidia(await linuxGpus()));
    }
  } catch {
    read = false;
  }
  const kind: HardwareGpuKind = gpu?.kind ?? (read ? "none" : "unknown");
  const vram: HardwareVram =
    !gpu ? (read ? "none" : "unknown")
    : gpu.kind === "integrated" || gpu.kind === "unified" ? "shared"
    : gpu.vramBytes !== null ? vramBucket(gpu.vramBytes)
    : "unknown";
  return {
    type: "hardware",
    gpu: gpu?.vendor ?? (read ? "none" : "unknown"),
    gpuKind: kind,
    vram,
    ram: ramBucket(os.totalmem()),
    arch: archLabel(arm),
    os: osLabel(),
    ...(gpu?.gen ? { gen: gpu.gen } : {}),
  };
};