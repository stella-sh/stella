import { spawn } from "node:child_process";
import { realpath } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import type { GpuHealth, GpuSsh } from "@stella/contracts/backend/gpu";
import { forkDelayed, sleepUnlessAborted } from "@stella/node-shared/shared/effect-timers.js";
import { scopedFileAccess } from "../identity-file-io.js";
import { isolateToolProcessLaunch } from "../process-isolation.js";
import type { ToolContext } from "../types.js";

export type GpuConnection = Pick<GpuSsh, "host" | "port" | "user"> & { keyPath: string; knownHostsPath: string };

const inTree = (root: string, file: string): boolean => {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && !relative.split(path.sep).includes("..");
};

const leaseFiles = async (context: ToolContext, drive: string, leaseId: string) => {
  const root = context.toolWorkspaceRoot ?? context.agentWorkingDirectory ?? context.workingDirectory;
  if (
    !root ||
    !path.isAbsolute(root) ||
    !/^[a-f0-9-]{36}$/i.test(leaseId) ||
    /[\r\n]|\$\{/.test(root) ||
    (context.executionHost === "sandbox" && (!context.toolWorkspaceRoot || !context.toolProcessIdentity))
  ) {
    throw new Error("A private task workspace is required for GPU access.");
  }
  const directory = path.join(root, ".stella-gpu");
  const physical = await realpath(root);
  const driveRoot = await realpath(drive).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return drive;
  });
  if (inTree(drive, directory) || inTree(driveRoot, path.join(physical, ".stella-gpu"))) {
    throw new Error("GPU access keys cannot be kept in Drive. Use a private task workspace.");
  }
  return {
    files: scopedFileAccess({ ...context, toolWorkspaceRoot: root })!,
    keyPath: path.join(directory, `${leaseId}.key`),
    knownHostsPath: path.join(directory, `${leaseId}.known_hosts`),
  };
};

export const removeGpuKeys = async (context: ToolContext, drive: string, leaseId: string) => {
  const { files, keyPath, knownHostsPath } = await leaseFiles(context, drive, leaseId);
  await Promise.allSettled([files.unlink(keyPath), files.unlink(knownHostsPath)]);
};

export const installGpuKeys = async (
  context: ToolContext,
  drive: string,
  leaseId: string,
  credentials: GpuSsh,
): Promise<GpuConnection> => {
  const { host, port, user, privateKey, hostKey } = credentials;
  const pub = /^ssh-ed25519 ([A-Za-z0-9+/]{68})(?: [^\r\n]*)?$/.exec(hostKey.trim());
  if (
    !pub ||
    host.includes("%") ||
    (!isIP(host) && !/^[a-z0-9][a-z0-9.-]{0,252}$/i.test(host)) ||
    !/^[a-z_][a-z0-9_-]*$/i.test(user) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !privateKey.startsWith("-----BEGIN OPENSSH PRIVATE KEY-----")
  ) {
    throw new Error("Invalid GPU connection details.");
  }
  const { files, keyPath, knownHostsPath } = await leaseFiles(context, drive, leaseId);
  const name = port === 22 ? host : `[${host}]:${port}`;
  const secret = Buffer.from(`${privateKey.trim()}\n`);
  try {
    await files.writePrivate(knownHostsPath, Buffer.from(`${name} ssh-ed25519 ${pub[1]}\n`));
    await files.writePrivate(keyPath, secret);
    return { host, port, user, keyPath, knownHostsPath };
  } catch {
    await removeGpuKeys(context, drive, leaseId).catch(() => undefined);
    throw new Error("Could not install the GPU keys in this task's private workspace.");
  } finally {
    secret.fill(0);
  }
};

const sshOptions = ({ keyPath, knownHostsPath }: GpuConnection) => [
  "-F",
  "none",
  "-oBatchMode=yes",
  "-oIdentitiesOnly=yes",
  "-oIdentityAgent=none",
  "-oStrictHostKeyChecking=yes",
  "-oGlobalKnownHostsFile=none",
  "-oUpdateHostKeys=no",
  "-oHostKeyAlgorithms=ssh-ed25519",
  `-oUserKnownHostsFile=${JSON.stringify(knownHostsPath.replaceAll("%", "%%"))}`,
  "-i",
  keyPath.replaceAll("%", "%%"),
];

const quote = (s: string) => (/^[a-zA-Z0-9_./=:@-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);

export const gpuCommands = (access: GpuConnection) => {
  const { user, host, port } = access;
  const options = sshOptions(access).map(quote).join(" ");
  const remote = quote(`${user}@${isIP(host) === 6 ? `[${host}]` : host}`);
  const ssh = `ssh ${options} -p ${port}`;
  return {
    ssh: `${ssh} ${user}@${host} 'cd /workspace && nvidia-smi'`,
    upload: `scp ${options} -P ${port} ./job.sh ${remote}:/workspace/`,
    sync: `rsync -a -e ${quote(ssh)} ./input/ ${remote}:/workspace/input/`,
    run: `${ssh} ${user}@${host} 'cd /workspace && tmux new-session -d -s job "bash job.sh >job.log 2>&1"'`,
    pull: `rsync -a -e ${quote(ssh)} ${remote}:/workspace/ ./results/`,
  };
};

const SAMPLE = 524_288;
const MAX_HEADER = 8_192;
const PROBE_COMMAND = "cat /run/stella/health.json; head -c 524288 /dev/urandom";

const metric = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100_000_000;

const healthOf = (data: Buffer, elapsedMs: number): GpuHealth | undefined => {
  const lf = data.indexOf(10);
  if (lf <= 0 || lf > MAX_HEADER || data.length !== lf + 1 + SAMPLE) return;
  try {
    const { diskGb, ramGb, cpuCores, gpus, bar1Mb, vramMb } = JSON.parse(data.toString("utf8", 0, lf));
    if (
      !metric(diskGb) ||
      !metric(ramGb) ||
      !metric(cpuCores) ||
      !Array.isArray(gpus) ||
      !gpus.length ||
      gpus.length > 16 ||
      !gpus.every((name) => typeof name === "string" && /^[\w ().,+/-]{1,128}$/.test(name)) ||
      ![bar1Mb, vramMb].every((arr) => Array.isArray(arr) && arr.length === gpus.length && arr.every(metric))
    )
      return;
    const networkMbps = Math.round((SAMPLE * 8) / (10 * Math.max(0.1, elapsedMs))) / 100;
    return { networkMbps, diskGb, ramGb, cpuCores, gpus, bar1Mb, vramMb };
  } catch {
    return;
  }
};

const probeOnce = async (context: ToolContext, access: GpuConnection, timeoutMs: number, signal?: AbortSignal) => {
  const binary =
    process.platform === "win32"
      ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "OpenSSH", "ssh.exe")
      : "/usr/bin/ssh";
  const launch = isolateToolProcessLaunch({
    command: binary,
    commandArgs: [
      ...sshOptions(access),
      "-T",
      "-oConnectTimeout=5",
      "-p",
      String(access.port),
      `${access.user}@${access.host}`,
      PROBE_COMMAND,
    ],
    ...(context.toolProcessIdentity ? { identity: context.toolProcessIdentity } : {}),
  });
  return await new Promise<GpuHealth | undefined>((resolve) => {
    const child = spawn(launch.command, launch.args, {
      stdio: ["ignore", "pipe", "ignore"],
      env: { PATH: "/usr/bin:/bin", ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}) },
      ...(launch.nativeIdentity ?? {}),
    });
    const data = Buffer.alloc(MAX_HEADER + 1 + SAMPLE);
    let length = 0;
    let first = 0;
    let last = 0;
    const kill = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    };
    const cancel = forkDelayed(timeoutMs, kill);
    signal?.addEventListener("abort", kill, { once: true });
    child.stdout.on("data", (part: Buffer) => {
      if (length + part.length > data.length) {
        kill();
        return;
      }
      last = performance.now();
      if (!length) first = last;
      length += part.copy(data, length);
    });
    child.on("error", () => resolve(undefined));
    child.stdout.on("error", kill);
    child.once("close", (code) => {
      signal?.removeEventListener("abort", kill);
      cancel();
      resolve(code === 0 ? healthOf(data.subarray(0, length), last - first) : undefined);
    });
  });
};

export const probeGpu = async (context: ToolContext, access: GpuConnection, signal?: AbortSignal) => {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const health = await probeOnce(context, access, Math.min(6_000, deadline - Date.now()), signal);
    if (health) return health;
    await sleepUnlessAborted(Math.min(2_000, Math.max(0, deadline - Date.now())), signal);
  }
  return undefined;
};
