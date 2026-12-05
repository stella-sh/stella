import { N } from "./natives";

const info = N.core.info;
export const EOL = info.platform === "win32" ? "\r\n" : "\n";
export const homedir = () => (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.HOME || info.homedir;
export const tmpdir = () => {
  const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
  const t = info.platform === "win32" ? env.TEMP || env.TMP : env.TMPDIR;
  return (t || info.tmpdir).replace(/[\\/]+$/, "") || "/";
};
export const hostname = () => info.hostname;
export const platform = () => info.platform;
export const arch = () => info.arch;
export const type = () => info.osType;
export const release = () => info.osRelease;
export const version = () => info.osVersion;
export const machine = () => (info.arch === "x64" ? "x86_64" : "arm64");
export const endianness = () => "LE" as const;
export const totalmem = () => info.totalmem;
export const freemem = () => Math.max(0, info.totalmem - N.core.memoryUsage().rss);
export const availableParallelism = () => info.cpuCount;
export const cpus = () => Array.from({ length: info.cpuCount }, () => ({ model: info.cpuModel, speed: 0, times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } }));
export const loadavg = () => [0, 0, 0];
export const uptime = () => N.core.now() / 1000;
export const networkInterfaces = () => ({});
export const userInfo = () => ({ uid: info.uid, gid: info.gid, username: info.username, homedir: info.homedir, shell: info.shell });
export const setPriority = (pidOrPriority: number, priority?: number) => (priority === undefined ? N.core.setPriority(0, pidOrPriority) : N.core.setPriority(pidOrPriority, priority));
export const getPriority = (pid = 0) => N.core.getPriority(pid);
export const constants = {
  signals: { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGUSR1: 10, SIGUSR2: 12, SIGTERM: 15 } as Record<string, number>,
  priority: { PRIORITY_LOW: 19, PRIORITY_BELOW_NORMAL: 10, PRIORITY_NORMAL: 0, PRIORITY_ABOVE_NORMAL: -7, PRIORITY_HIGH: -14, PRIORITY_HIGHEST: -20 },
  errno: {} as Record<string, number>,
};
export const devNull = info.platform === "win32" ? "\\\\.\\nul" : "/dev/null";
export default { EOL, homedir, tmpdir, hostname, platform, arch, type, release, version, machine, endianness, totalmem, freemem, availableParallelism, cpus, loadavg, uptime, networkInterfaces, userInfo, setPriority, getPriority, constants, devNull };