import {
  accessSync,
  lstatSync,
  chmodSync,
  constants as fsConstants,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import type { Writable } from "node:stream";
import { forkDelayed, sleep } from "@stella/node-shared/shared/effect-timers.js";
import { startTransientScope, type ScopeProperty } from "./systemd-user-scopes.js";

export type LinuxLaunchSlotHost = {
  runtimeDir: string;
  slice: string;
  sliceCgroup: string;
  memoryMax: number;
  swapMax: number | null;
};

export type LinuxLaunchSlotHooks = {
  readCgroup: (pid: number | "self") => string | null;
  raiseOomScore: (pid: number) => void;
  nextScopeUnit: (label: "shell") => string;
  scopeProperties: (
    host: LinuxLaunchSlotHost,
    label: "shell",
    pid: number,
    withOomPolicy: boolean,
  ) => ScopeProperty[];
  collectIfEmpty: (host: LinuxLaunchSlotHost, unit: string) => void;
};

export type ClaimedLinuxLaunchSlot = {
  child: ChildProcess;
  unit: string;
  cgroupDir: string;
  host: LinuxLaunchSlotHost;
};

type ReadySlot = {
  unit: string;
  cgroupDir: string;
  child: ChildProcess;
  control: Writable;
  nonce: string;
  host: LinuxLaunchSlotHost;
  detachIdleListeners: () => void;
};

const READY_SLOTS = 8;
const READY_SLOTS_RETRY_MS = 30_000;
const PLACEMENT_CHECK_DELAYS_MS = [0, 2, 5, 10, 25, 50];
const COMPILE_TIMEOUT_MS = 10_000;
const COMPILER_CANDIDATES = ["/usr/bin/cc", "/usr/bin/gcc", "/usr/bin/clang"];

const WAITER_C_SOURCE = String.raw`
#include <errno.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define MAX_FRAME_BYTES (16U * 1024U * 1024U)
#define MAX_VECTOR_LEN 65536U

static void write_all(int fd, const char *s, size_t len) {
  while (len > 0) {
    ssize_t n = write(fd, s, len);
    if (n < 0) {
      if (errno == EINTR) continue;
      return;
    }
    s += (size_t)n;
    len -= (size_t)n;
  }
}

static void write_err(const char *prefix, const char *detail) {
  write_all(2, prefix, strlen(prefix));
  if (detail) write_all(2, detail, strlen(detail));
  write_all(2, "\n", 1);
}

static int read_u32(const uint8_t *buf, size_t total, size_t *pos, uint32_t *out) {
  if (total - *pos < 4) return 0;
  const uint8_t *p = buf + *pos;
  *out = (uint32_t)p[0]
       | ((uint32_t)p[1] << 8)
       | ((uint32_t)p[2] << 16)
       | ((uint32_t)p[3] << 24);
  *pos += 4;
  return 1;
}

static int read_cstr(uint8_t *buf, size_t total, size_t *pos, char **out) {
  uint32_t len = 0;
  if (!read_u32(buf, total, pos, &len)) return 0;
  if ((size_t)len >= total - *pos) return 0;
  if (buf[*pos + (size_t)len] != '\0') return 0;
  *out = (char *)(buf + *pos);
  *pos += (size_t)len + 1;
  return 1;
}

int main(int argc, char **argv) {
  if (argc < 2 || argv[1][0] == '\0') _exit(126);

  size_t cap = 4096;
  size_t total = 0;
  uint8_t *buf = (uint8_t *)malloc(cap);
  if (!buf) _exit(126);

  for (;;) {
    if (total == cap) {
      if (cap >= MAX_FRAME_BYTES) {
        close(3);
        _exit(126);
      }
      size_t next_cap = cap * 2;
      if (next_cap > MAX_FRAME_BYTES) next_cap = MAX_FRAME_BYTES;
      uint8_t *next_buf = (uint8_t *)realloc(buf, next_cap);
      if (!next_buf) {
        close(3);
        _exit(126);
      }
      buf = next_buf;
      cap = next_cap;
    }
    ssize_t n = read(3, buf + total, cap - total);
    if (n < 0) {
      if (errno == EINTR) continue;
      close(3);
      _exit(126);
    }
    if (n == 0) break;
    total += (size_t)n;
  }

  close(3);

  if (total == 0) _exit(0);
  if (total < 4 || memcmp(buf, "SLG1", 4) != 0) _exit(126);

  size_t pos = 4;
  char *nonce = NULL;
  char *cwd = NULL;
  char *exe = NULL;
  if (!read_cstr(buf, total, &pos, &nonce) ||
      !read_cstr(buf, total, &pos, &cwd) ||
      !read_cstr(buf, total, &pos, &exe)) {
    _exit(126);
  }
  if (strcmp(nonce, argv[1]) != 0) _exit(126);

  uint32_t exec_argc = 0;
  if (!read_u32(buf, total, &pos, &exec_argc) || exec_argc == 0 || exec_argc > MAX_VECTOR_LEN) {
    _exit(126);
  }
  char **exec_argv = (char **)malloc(((size_t)exec_argc + 1) * sizeof(char *));
  if (!exec_argv) _exit(126);
  for (uint32_t i = 0; i < exec_argc; i++) {
    if (!read_cstr(buf, total, &pos, &exec_argv[i])) _exit(126);
  }
  exec_argv[exec_argc] = NULL;

  uint32_t exec_envc = 0;
  if (!read_u32(buf, total, &pos, &exec_envc) || exec_envc > MAX_VECTOR_LEN) {
    _exit(126);
  }
  char **exec_envp = (char **)malloc(((size_t)exec_envc + 1) * sizeof(char *));
  if (!exec_envp) _exit(126);
  for (uint32_t i = 0; i < exec_envc; i++) {
    if (!read_cstr(buf, total, &pos, &exec_envp[i])) _exit(126);
  }
  exec_envp[exec_envc] = NULL;

  if (pos != total) _exit(126);

  if (chdir(cwd) != 0) {
    write_err("stella-launch-slot: chdir failed: ", strerror(errno));
    _exit(126);
  }

  execve(exe, exec_argv, exec_envp);
  write_err("stella-launch-slot: execve failed: ", strerror(errno));
  _exit(127);
}
`;

const WAITER_SOURCE_HASH = createHash("sha256")
  .update(WAITER_C_SOURCE)
  .digest("hex")
  .slice(0, 16);

const readySlots: ReadySlot[] = [];
let readySlotsFilling = 0;
let readySlotsFailedAt = 0;
let refillScheduled = false;
let compiledWaiterPath: string | null | undefined;
let waiterCompilePromise: Promise<string | null> | null = null;
let waiterCompileFailedAt = 0;

const swallowError = () => {};

const isExecutable = (file: string): boolean => {
  try {
    accessSync(file, fsConstants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

const findCompiler = (): string | null => {
  for (const candidate of COMPILER_CANDIDATES) {
    if (isExecutable(candidate)) return candidate;
  }
  return null;
};

const compileWaiterBinary = async (runtimeDir: string): Promise<string | null> => {
  const dir = path.join(runtimeDir, "stella-launch-slot");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    const uid = process.getuid?.();
    if (!st.isDirectory() || st.isSymbolicLink() || (uid !== undefined && st.uid !== uid)) {
      return null;
    }
    chmodSync(dir, 0o700);
  } catch {
    return null;
  }
  const dest = path.join(dir, `waiter-${WAITER_SOURCE_HASH}`);
  if (isExecutable(dest)) return dest;

  const compiler = findCompiler();
  if (!compiler) return null;

  const tmp = path.join(
    dir,
    `waiter-${WAITER_SOURCE_HASH}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`,
  );
  const ok = await new Promise<boolean>((resolve) => {
    let settled = false;
    let cancelTimer: (() => void) | undefined;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      cancelTimer?.();
      resolve(value);
    };
    let child: ChildProcess;
    try {
      child = spawn(compiler, ["-O2", "-Wall", "-x", "c", "-", "-o", tmp], {
        cwd: "/",
        env: { PATH: "/usr/bin:/bin" },
        stdio: ["pipe", "ignore", "ignore"],
      });
    } catch {
      finish(false);
      return;
    }
    cancelTimer = forkDelayed(COMPILE_TIMEOUT_MS, () => {
      try {
        child.kill("SIGKILL");
      } catch {}
      finish(false);
    });
    child.on("error", () => finish(false));
    child.stdin?.on("error", () => {});
    child.on("close", (code) => finish(code === 0));
    child.stdin?.end(WAITER_C_SOURCE);
  });

  if (!ok) {
    try {
      rmSync(tmp, { force: true });
    } catch {}
    return null;
  }

  try {
    chmodSync(tmp, 0o700);
    renameSync(tmp, dest);
    return isExecutable(dest) ? dest : null;
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {}
    return isExecutable(dest) ? dest : null;
  }
};

const ensureWaiterBinary = (runtimeDir: string): Promise<string | null> => {
  if (compiledWaiterPath && isExecutable(compiledWaiterPath)) {
    return Promise.resolve(compiledWaiterPath);
  }
  if (waiterCompileFailedAt && Date.now() - waiterCompileFailedAt < READY_SLOTS_RETRY_MS) {
    return Promise.resolve(null);
  }
  if (!waiterCompilePromise) {
    waiterCompilePromise = compileWaiterBinary(runtimeDir)
      .catch(() => null)
      .then((bin) => {
        waiterCompilePromise = null;
        if (bin) {
          compiledWaiterPath = bin;
          waiterCompileFailedAt = 0;
        } else {
          waiterCompileFailedAt = Date.now();
        }
        return bin;
      });
  }
  return waiterCompilePromise;
};

const slotAlive = (child: ChildProcess): boolean =>
  child.exitCode === null && child.signalCode === null;

const unrefHandle = (handle: unknown): void => {
  (handle as { unref?: () => void } | null | undefined)?.unref?.();
};

const refHandle = (handle: unknown): void => {
  (handle as { ref?: () => void } | null | undefined)?.ref?.();
};

const discardWaiter = (child: ChildProcess, control: Writable | null): void => {
  try {
    control?.end();
  } catch {}
  try {
    child.stdin?.end();
  } catch {}
  if (slotAlive(child) && child.pid) {
    try {
      process.kill(child.pid, "SIGTERM");
    } catch {}
  }
};

const verifyPlacement = async (
  hooks: LinuxLaunchSlotHooks,
  child: ChildProcess,
  pid: number,
  expectedCgroup: string,
): Promise<boolean> => {
  for (const delay of PLACEMENT_CHECK_DELAYS_MS) {
    if (delay > 0) await sleep(delay);
    if (!slotAlive(child)) return false;
    if (hooks.readCgroup(pid) === expectedCgroup) return true;
  }
  return false;
};

const makeReadySlot = async (
  host: LinuxLaunchSlotHost,
  hooks: LinuxLaunchSlotHooks,
): Promise<ReadySlot | null> => {
  const waiterBin = await ensureWaiterBinary(host.runtimeDir);
  if (!waiterBin) return null;

  const nonce = randomBytes(16).toString("hex");
  let child: ChildProcess;
  try {
    child = spawn(waiterBin, [nonce], {
      cwd: "/",
      env: {},
      stdio: ["pipe", "pipe", "pipe", "pipe"],
      detached: true,
    });
  } catch {
    return null;
  }

  const control = (child.stdio[3] as Writable | null | undefined) ?? null;
  child.on("error", swallowError);
  child.stdin?.on("error", swallowError);
  child.stdout?.on("error", swallowError);
  child.stderr?.on("error", swallowError);
  control?.on("error", swallowError);

  child.unref();
  unrefHandle(child.stdin);
  unrefHandle(child.stdout);
  unrefHandle(child.stderr);
  unrefHandle(control);

  const pid = child.pid;
  if (!pid || !control) {
    discardWaiter(child, control);
    return null;
  }

  hooks.raiseOomScore(pid);
  const unit = hooks.nextScopeUnit("shell");
  let created = false;
  try {
    created =
      (await startTransientScope(
        host.runtimeDir,
        unit,
        hooks.scopeProperties(host, "shell", pid, true),
      )) ||
      (await startTransientScope(
        host.runtimeDir,
        unit,
        hooks.scopeProperties(host, "shell", pid, false),
      ));
  } catch {
    discardWaiter(child, control);
    return null;
  }

  const expectedCgroup = `${host.sliceCgroup}/${unit}`;
  const placed = created && (await verifyPlacement(hooks, child, pid, expectedCgroup));
  if (!placed) {
    discardWaiter(child, control);
    if (created) hooks.collectIfEmpty(host, unit);
    return null;
  }

  let idleExitListener: (() => void) | null = null;
  const slot: ReadySlot = {
    unit,
    cgroupDir: `/sys/fs/cgroup${expectedCgroup}`,
    child,
    control,
    nonce,
    host,
    detachIdleListeners: () => {
      if (idleExitListener) {
        child.off("exit", idleExitListener);
        idleExitListener = null;
      }
      child.off("error", swallowError);
      child.stdin?.off("error", swallowError);
      child.stdout?.off("error", swallowError);
      child.stderr?.off("error", swallowError);
    },
  };
  idleExitListener = () => {
    const index = readySlots.indexOf(slot);
    if (index >= 0) readySlots.splice(index, 1);
  };
  child.once("exit", idleExitListener);
  return slot;
};

export const fillLinuxLaunchSlots = (
  host: LinuxLaunchSlotHost,
  hooks: LinuxLaunchSlotHooks,
): void => {
  if (process.platform !== "linux") return;
  if (readySlotsFailedAt && Date.now() - readySlotsFailedAt < READY_SLOTS_RETRY_MS) return;
  while (readySlots.length + readySlotsFilling < READY_SLOTS) {
    readySlotsFilling += 1;
    void makeReadySlot(host, hooks)
      .catch(() => null)
      .then((slot) => {
        readySlotsFilling -= 1;
        if (!slot) {
          readySlotsFailedAt = Date.now();
          return;
        }
        readySlotsFailedAt = 0;
        if (readySlots.length >= READY_SLOTS || !slotAlive(slot.child)) {
          slot.detachIdleListeners();
          discardWaiter(slot.child, slot.control);
          hooks.collectIfEmpty(host, slot.unit);
          return;
        }
        readySlots.push(slot);
      });
  }
};

const encodeGoFrame = (
  nonce: string,
  cwd: string,
  executablePath: string,
  argv: readonly string[],
  envp: readonly string[],
): Buffer | null => {
  const strings: Buffer[] = [];
  const encodeOne = (value: string): Buffer | null => {
    if (value.includes("\0")) return null;
    const buf = Buffer.from(value, "utf8");
    strings.push(buf);
    return buf;
  };
  if (!encodeOne(nonce) || !encodeOne(cwd) || !encodeOne(executablePath)) return null;
  for (const arg of argv) {
    if (!encodeOne(arg)) return null;
  }
  for (const entry of envp) {
    if (!encodeOne(entry)) return null;
  }

  let total = 4 + 4 + 4; // magic + argc + envc
  for (const buf of strings) total += 4 + buf.length + 1;

  const out = Buffer.allocUnsafe(total);
  let pos = 0;
  out.write("SLG1", pos, 4, "ascii");
  pos += 4;

  const writeStr = (buf: Buffer) => {
    out.writeUInt32LE(buf.length, pos);
    pos += 4;
    buf.copy(out, pos);
    pos += buf.length;
    out[pos++] = 0;
  };

  let idx = 0;
  writeStr(strings[idx++]!);
  writeStr(strings[idx++]!);
  writeStr(strings[idx++]!);

  out.writeUInt32LE(argv.length, pos);
  pos += 4;
  for (let i = 0; i < argv.length; i++) writeStr(strings[idx++]!);

  out.writeUInt32LE(envp.length, pos);
  pos += 4;
  for (let i = 0; i < envp.length; i++) writeStr(strings[idx++]!);

  return out;
};

const takeReadySlot = (): ReadySlot | null => {
  while (readySlots.length > 0) {
    const slot = readySlots.shift()!;
    if (slotAlive(slot.child)) return slot;
    slot.detachIdleListeners();
  }
  return null;
};

const scheduleFillLinuxLaunchSlots = (
  host: LinuxLaunchSlotHost,
  hooks: LinuxLaunchSlotHooks,
): void => {
  if (refillScheduled) return;
  refillScheduled = true;
  queueMicrotask(() => {
    refillScheduled = false;
    fillLinuxLaunchSlots(host, hooks);
  });
};

export const claimLinuxLaunchSlot = (
  host: LinuxLaunchSlotHost,
  hooks: LinuxLaunchSlotHooks,
  launch: {
    cwd: string;
    executablePath: string;
    argv: readonly string[];
    env: NodeJS.ProcessEnv;
  },
): ClaimedLinuxLaunchSlot | null => {
  if (process.platform !== "linux") return null;

  const envp: string[] = [];
  for (const [key, value] of Object.entries(launch.env)) {
    if (value !== undefined) envp.push(`${key}=${value}`);
  }

  const slot = takeReadySlot();
  if (!slot) {
    scheduleFillLinuxLaunchSlots(host, hooks);
    return null;
  }

  const frame = encodeGoFrame(
    slot.nonce,
    launch.cwd,
    launch.executablePath,
    launch.argv,
    envp,
  );
  if (!frame) {
    if (slotAlive(slot.child) && readySlots.length < READY_SLOTS) {
      readySlots.unshift(slot);
    } else {
      slot.detachIdleListeners();
      discardWaiter(slot.child, slot.control);
      hooks.collectIfEmpty(host, slot.unit);
    }
    return null;
  }

  slot.detachIdleListeners();
  slot.child.ref();
  refHandle(slot.child.stdin);
  refHandle(slot.child.stdout);
  refHandle(slot.child.stderr);

  try {
    slot.control.end(frame);
  } catch {
    discardWaiter(slot.child, slot.control);
    hooks.collectIfEmpty(host, slot.unit);
    scheduleFillLinuxLaunchSlots(host, hooks);
    return null;
  }

  scheduleFillLinuxLaunchSlots(host, hooks);

  return {
    child: slot.child,
    unit: slot.unit,
    cgroupDir: slot.cgroupDir,
    host: slot.host,
  };
};
