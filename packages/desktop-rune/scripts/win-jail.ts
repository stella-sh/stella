// Windows home jail for Rune test copies (session.ts winHomeJail): a copy's processes run as the local account
// `stella-test-copy` (made once by an administrator: `bun scripts/session.ts windows-account`, which runs
// scripts/windows-test-account.ps1), never as the user, on a desktop of their own. Windows then keeps them out of the
// user's profile, registry and processes; the run folder and the checkout (read-write) and Bun, git and the engine
// (read-only) are granted to the account by ACL (`grant`, taken back from the run folder at stop by `revoke`).
//
//   bun --no-env-file --config=<empty> win-jail.ts run --spec <file> --job <name> [--hide] -- <command> [args…]
//       The broker. It runs as the user (session.ts starts it in a folder only the user can write, with a minimal
//       environment, no .env and no bunfig), reads the spec (the account record's path, the child's working folder
//       and its whole environment: nothing of the broker's own environment reaches the child), makes a desktop for
//       the run that only the account (and the user) may use, and starts the command there as the account
//       (CreateProcessWithLogonW, the account's profile loaded) inside a job object named Local\<job>, killed when the
//       broker ends. It waits until every process in the job has exited. `stop` ends the job itself (endJob).
//       A spec without an account (no test account made yet, or the home jail turned off) starts the command as the
//       user on the current desktop, in the same kind of job: whatever the copy starts, an engine it relaunched itself
//       included, stays in the job (no breakaway), so `stop` ends all of it and nothing else.
//
// The account record (`~/.cache/stella-verify/windows-test-account.json`) holds the account's name and pinned SID and
// its password encrypted with DPAPI for the user who made it: only that Windows user can start copies as it.

import { dlopen, FFIType, ptr, toArrayBuffer } from "bun:ffi";
import { spawnSync } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export type TestAccount = { user: string; sid: string; password: string; denied?: string[] };
/** `account`: the test account's record, to run as it; none: the command runs as this user, still in the run's job. */
export type LaunchSpec = { account?: string; cwd: string; env: Record<string, string> };

export const TEST_ACCOUNT_RECORD = path.join(os.homedir(), ".cache", "stella-verify", "windows-test-account.json");

export const readTestAccount = (file = TEST_ACCOUNT_RECORD): TestAccount | null => {
  try {
    const record = JSON.parse(readFileSync(file, "utf8")) as TestAccount;
    return record.user && /^S-1-5-21-[\d-]+$/.test(record.sid) && record.password ? record : null;
  } catch {
    return null;
  }
};

const wide = (text: string) => Buffer.from(`${text}\0`, "utf16le");
const readWide = (k: { lstrlenW: (p: never) => number }, at: number) => Buffer.from(toArrayBuffer(at as never, 0, k.lstrlenW(at as never) * 2)).toString("utf16le");

const kernel32 = () => dlopen("kernel32.dll", {
  CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
  OpenJobObjectW: { args: [FFIType.u32, FFIType.i32, FFIType.ptr], returns: FFIType.ptr },
  SetInformationJobObject: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
  AssignProcessToJobObject: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  QueryInformationJobObject: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
  TerminateJobObject: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
  TerminateProcess: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
  ResumeThread: { args: [FFIType.ptr], returns: FFIType.u32 },
  WaitForSingleObject: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
  GetExitCodeProcess: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  GetStdHandle: { args: [FFIType.i32], returns: FFIType.ptr },
  CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
  LocalFree: { args: [FFIType.ptr], returns: FFIType.ptr },
  GetLastError: { args: [], returns: FFIType.u32 },
  RtlZeroMemory: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.void },
  lstrlenW: { args: [FFIType.ptr], returns: FFIType.i32 },
  OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
  CreateProcessW: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.i32, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  SetHandleInformation: { args: [FFIType.ptr, FFIType.u32, FFIType.u32], returns: FFIType.i32 },
}).symbols;

/** JOBOBJECT_BASIC_ACCOUNTING_INFORMATION.ActiveProcesses, or -1 when the job can't be queried. */
const activeProcesses = (k: ReturnType<typeof kernel32>, job: unknown) => {
  const accounting = Buffer.alloc(48);
  return k.QueryInformationJobObject(job as never, 1, ptr(accounting), accounting.length, null) ? accounting.readUInt32LE(40) : -1;
};

export function endJob(job: string, timeoutMs = 15_000): "ended" | "gone" {
  const k = kernel32();
  const JOB_OBJECT_QUERY = 0x4;
  const JOB_OBJECT_TERMINATE = 0x8;
  const SYNCHRONIZE = 0x100000;
  const handle = k.OpenJobObjectW(JOB_OBJECT_QUERY | JOB_OBJECT_TERMINATE | SYNCHRONIZE, 0, ptr(wide(`Local\\${job}`)));
  if (!handle) {
    const error = k.GetLastError();
    if (error === 2) return "gone";
    throw new Error(`could not open the run's job ${job} (error ${error})`);
  }
  try {
    if (activeProcesses(k, handle) !== 0 && !k.TerminateJobObject(handle, 1)) throw new Error(`could not end the run's job ${job} (error ${k.GetLastError()})`);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const active = activeProcesses(k, handle);
      if (active === 0) return "ended";
      if (active < 0) throw new Error(`could not query the run's job ${job} (error ${k.GetLastError()})`);
      if (Date.now() > deadline) throw new Error(`the run's job ${job} still has ${active} processes`);
      Bun.sleepSync(100);
    }
  } finally {
    k.CloseHandle(handle);
  }
}

/** The account's password, decrypted with the user's DPAPI key, as a NUL-terminated UTF-16 buffer (zero it after). */
const unprotect = (k: ReturnType<typeof kernel32>, protectedB64: string): Buffer => {
  const crypt32 = dlopen("crypt32.dll", { CryptUnprotectData: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 } }).symbols;
  const input = Buffer.from(protectedB64, "base64");
  const inBlob = Buffer.alloc(16); // DATA_BLOB { DWORD cbData; BYTE *pbData }
  inBlob.writeUInt32LE(input.length, 0);
  inBlob.writeBigUInt64LE(BigInt(ptr(input)), 8);
  const outBlob = Buffer.alloc(16);
  if (!crypt32.CryptUnprotectData(ptr(inBlob), null, null, null, null, 0x1 /* UI_FORBIDDEN */, ptr(outBlob))) {
    throw new Error(`could not decrypt the test account's password (DPAPI error ${k.GetLastError()}); run \`bun scripts/session.ts windows-account\` again as this Windows user.`);
  }
  const size = outBlob.readUInt32LE(0);
  const data = Number(outBlob.readBigUInt64LE(8));
  const plain = Buffer.from(toArrayBuffer(data as never, 0, size)).toString("utf8");
  k.RtlZeroMemory(data as never, size);
  k.LocalFree(data as never);
  return wide(plain);
};

/** One argument quoted the way CommandLineToArgvW and the MSVC runtime read it back. */
const quoteArg = (arg: string) => {
  if (arg && !/[\s"]/.test(arg)) return arg;
  let out = '"';
  let slashes = 0;
  for (const ch of arg) {
    if (ch === "\\") { slashes++; continue; }
    if (ch === '"') { out += "\\".repeat(slashes * 2 + 1) + '"'; slashes = 0; continue; }
    out += "\\".repeat(slashes) + ch;
    slashes = 0;
  }
  return `${out}${"\\".repeat(slashes * 2)}"`;
};

/** A sorted Unicode environment block from exactly these variables. */
const environmentBlock = (env: Record<string, string>) => {
  const entries = Object.entries(env).filter(([key, value]) => key && !key.startsWith("=") && !key.includes("=") && typeof value === "string" && !value.includes("\0"));
  entries.sort(([a], [b]) => (a.toUpperCase() < b.toUpperCase() ? -1 : a.toUpperCase() > b.toUpperCase() ? 1 : 0));
  return Buffer.from(`${entries.map(([key, value]) => `${key}=${value}`).join("\0")}\0\0`, "utf16le");
};

const user32 = () => dlopen("user32.dll", {
  CreateDesktopW: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.ptr },
  CloseDesktop: { args: [FFIType.ptr], returns: FFIType.i32 },
  OpenDesktopW: { args: [FFIType.ptr, FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
  OpenWindowStationW: { args: [FFIType.ptr, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
  CloseWindowStation: { args: [FFIType.ptr], returns: FFIType.i32 },
}).symbols;

const advapi32 = () => dlopen("advapi32.dll", {
  CreateProcessWithLogonW: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  ConvertSecurityDescriptorToStringSecurityDescriptorW: { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  GetSecurityInfo: { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.u32 },
  SetSecurityInfo: { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.u32 },
  GetSecurityDescriptorDacl: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  OpenProcessToken: { args: [FFIType.i64, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
  GetTokenInformation: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
  ConvertSidToStringSidW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
}).symbols;

/** A self-relative security descriptor from SDDL (LocalFree it). */
const descriptor = (a: ReturnType<typeof advapi32>, sddl: string): number => {
  const out = Buffer.alloc(8);
  if (!a.ConvertStringSecurityDescriptorToSecurityDescriptorW(ptr(wide(sddl)), 1, ptr(out), null)) throw new Error(`bad security descriptor ${sddl}`);
  return Number(out.readBigUInt64LE(0));
};

/**
 * The window station's DACL gets a narrow entry for the account (read its attributes, use global atoms, make the
 * run's desktop): not its clipboard, its screen or its other desktops. The run's desktop is the account's and the
 * user's only, so nothing it runs can reach the user's Default desktop (his windows, his input).
 */
const WINSTA_ACCOUNT_RIGHTS = 0x2 | 0x8 | 0x20; // READATTRIBUTES | CREATEDESKTOP | ACCESSGLOBALATOMS
const openWindowStationTo = (k: ReturnType<typeof kernel32>, a: ReturnType<typeof advapi32>, u: ReturnType<typeof user32>, sid: string) => {
  const READ_CONTROL = 0x20000;
  const WRITE_DAC = 0x40000;
  const station = u.OpenWindowStationW(ptr(wide("WinSta0")), 0, READ_CONTROL | WRITE_DAC);
  if (!station) throw new Error(`could not open the window station to grant the test account (error ${k.GetLastError()})`);
  try {
    const sdOut = Buffer.alloc(8);
    const SE_WINDOW_OBJECT = 7;
    const DACL = 4;
    const got = a.GetSecurityInfo(station, SE_WINDOW_OBJECT, DACL, null, null, null, null, ptr(sdOut));
    if (got !== 0) throw new Error(`could not read the window station's DACL (error ${got})`);
    const sd = Number(sdOut.readBigUInt64LE(0));
    const strOut = Buffer.alloc(8);
    if (!a.ConvertSecurityDescriptorToStringSecurityDescriptorW(sd as never, 1, DACL, ptr(strOut), null)) throw new Error("could not read the window station's DACL");
    const strPtr = Number(strOut.readBigUInt64LE(0));
    const sddl = readWide(k, strPtr);
    k.LocalFree(strPtr as never);
    k.LocalFree(sd as never);
    if (sddl.toUpperCase().includes(`;;;${sid.toUpperCase()})`)) return;
    const updated = descriptor(a, `${sddl}(A;;0x${WINSTA_ACCOUNT_RIGHTS.toString(16)};;;${sid})`);
    const present = Buffer.alloc(4);
    const daclOut = Buffer.alloc(8);
    const defaulted = Buffer.alloc(4);
    a.GetSecurityDescriptorDacl(updated as never, ptr(present), ptr(daclOut), ptr(defaulted));
    const set = a.SetSecurityInfo(station, SE_WINDOW_OBJECT, DACL, null, null, Number(daclOut.readBigUInt64LE(0)) as never, null);
    k.LocalFree(updated as never);
    if (set !== 0) throw new Error(`could not grant the test account the window station (error ${set})`);
  } finally {
    u.CloseWindowStation(station);
  }
};

export type TokenSids = { user: string; groups: { sid: string; attributes: number }[] };

export function tokenSids(): TokenSids {
  const k = kernel32();
  const a = advapi32();
  const handleOut = Buffer.alloc(8);
  if (!a.OpenProcessToken(-1, 0x8 /* TOKEN_QUERY */, ptr(handleOut))) throw new Error(`OpenProcessToken failed (${k.GetLastError()})`);
  const token = Number(handleOut.readBigUInt64LE(0));
  const sidString = (sid: number) => {
    const out = Buffer.alloc(8);
    if (!a.ConvertSidToStringSidW(sid as never, ptr(out))) throw new Error(`ConvertSidToStringSid failed (${k.GetLastError()})`);
    const at = Number(out.readBigUInt64LE(0));
    const text = readWide(k, at);
    k.LocalFree(at as never);
    return text;
  };
  const query = (infoClass: number) => {
    const size = Buffer.alloc(4);
    a.GetTokenInformation(token as never, infoClass, null, 0, ptr(size));
    const buffer = Buffer.alloc(size.readUInt32LE(0) || 4096);
    if (!a.GetTokenInformation(token as never, infoClass, ptr(buffer), buffer.length, ptr(size))) throw new Error(`GetTokenInformation(${infoClass}) failed (${k.GetLastError()})`);
    return buffer;
  };
  try {
    const user = query(1); // TOKEN_USER { SID_AND_ATTRIBUTES User }
    const groups = query(2); // TOKEN_GROUPS { DWORD GroupCount; SID_AND_ATTRIBUTES Groups[] } (16 bytes each from 8)
    const count = groups.readUInt32LE(0);
    if (!count) throw new Error("the token lists no groups");
    return {
      user: sidString(Number(user.readBigUInt64LE(0))),
      groups: Array.from({ length: count }, (_, i) => ({ sid: sidString(Number(groups.readBigUInt64LE(8 + i * 16))), attributes: groups.readUInt32LE(16 + i * 16) })),
    };
  } finally {
    k.CloseHandle(token as never);
  }
}

export const callerSids = (token = tokenSids()) => [
  token.user,
  ...token.groups.map((group) => group.sid).filter((sid) => /^S-1-5-5-/.test(sid) || /^S-1-11-/.test(sid) || (/^S-1-5-21-/.test(sid) && !/-51[3-5]$/.test(sid))),
];

export type ProbeResult = { token: TokenSids; realHomeListed: boolean; runHomeListed: boolean; openedHarness: boolean; openedDefaultDesktop: boolean };

export function probe(realHome: string, runHome: string, harnessPid: number): ProbeResult {
  const k = kernel32();
  const u = user32();
  const listed = (dir: string) => spawnSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"), ["/d", "/c", "dir", "/b", dir], { encoding: "utf8", windowsVerbatimArguments: false, windowsHide: true }).status === 0;
  // PROCESS_VM_READ, PROCESS_QUERY_INFORMATION, PROCESS_TERMINATE, one at a time: any of them is too much (every
  // signed-in account may query a process's limited information, so that one says nothing).
  const openedHarness = [0x10, 0x400, 0x1].some((access) => { const h = k.OpenProcess(access, 0, harnessPid); if (h) k.CloseHandle(h); return !!h; });
  // DESKTOP_READOBJECTS, DESKTOP_WRITEOBJECTS, DESKTOP_JOURNALPLAYBACK, DESKTOP_SWITCHDESKTOP on the user's desktop.
  const openedDefaultDesktop = [0x1, 0x80, 0x20, 0x100].some((access) => { const h = u.OpenDesktopW(ptr(wide("Default")), 0, 0, access); if (h) u.CloseDesktop(h); return !!h; });
  return { token: tokenSids(), realHomeListed: listed(realHome), runHomeListed: listed(runHome), openedHarness, openedDefaultDesktop };
}

const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION = 0x400;

export function runAsAccount(account: TestAccount, spec: LaunchSpec, job: string, command: string[], { hide = false }: { hide?: boolean } = {}): number {
  const k = kernel32();
  const a = advapi32();
  const u = user32();
  const me = spawnSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true }).stdout?.match(/"(S-1-5-21-[\d-]+)"/)?.[1];
  if (!me) throw new Error("could not read this user's SID");
  openWindowStationTo(k, a, u, account.sid);
  // The run's desktop: the account and this user (the harness's screenshots and input go through the app's own
  // control port, not the desktop), never anyone else.
  const desktopName = `stella-${job}`.slice(0, 60);
  const sd = descriptor(a, `D:P(A;;GA;;;SY)(A;;GA;;;${me})(A;;GA;;;${account.sid})`);
  const sa = Buffer.alloc(24); // SECURITY_ATTRIBUTES { DWORD nLength; LPVOID lpSecurityDescriptor; BOOL bInheritHandle }
  sa.writeUInt32LE(24, 0);
  sa.writeBigUInt64LE(BigInt(sd), 8);
  const GENERIC_ALL = 0x10000000;
  const desktop = u.CreateDesktopW(ptr(wide(desktopName)), null, null, 0, GENERIC_ALL, ptr(sa));
  k.LocalFree(sd as never);
  if (!desktop) throw new Error(`could not make the run's desktop (error ${k.GetLastError()})`);

  const jobHandle = makeJob(k, job);

  const startup = Buffer.alloc(104); // STARTUPINFOW
  startup.writeUInt32LE(104, 0);
  const desktopPath = wide(`WinSta0\\${desktopName}`);
  startup.writeBigUInt64LE(BigInt(ptr(desktopPath)), 16);
  startup.writeUInt32LE(0x100 /* USESTDHANDLES */ | (hide ? 0x1 /* USESHOWWINDOW */ : 0), 60);
  if (hide) startup.writeUInt16LE(0 /* SW_HIDE */, 64);
  for (const [offset, which] of [[80, -10], [88, -11], [96, -12]] as const) startup.writeBigUInt64LE(BigInt(k.GetStdHandle(which) ?? 0), offset);
  const info = Buffer.alloc(24);
  const commandLine = wide(command.map(quoteArg).join(" "));
  const env = environmentBlock(spec.env);
  const cwd = wide(spec.cwd);
  const application = wide(command[0]!);
  const password = unprotect(k, account.password);
  const CREATE_SUSPENDED = 0x4;
  const CREATE_NEW_PROCESS_GROUP = 0x200;
  const CREATE_UNICODE_ENVIRONMENT = 0x400;
  const LOGON_WITH_PROFILE = 0x1;
  const ok = a.CreateProcessWithLogonW(ptr(wide(account.user)), ptr(wide(".")), ptr(password), LOGON_WITH_PROFILE, ptr(application), ptr(commandLine), CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NEW_PROCESS_GROUP, ptr(env), ptr(cwd), ptr(startup), ptr(info));
  const error = k.GetLastError();
  password.fill(0);
  if (!ok) throw new Error(`could not start ${command[0]} as ${account.user} (CreateProcessWithLogonW error ${error}${error === 1326 ? ": wrong password; run `bun scripts/session.ts windows-account` again" : ""})`);
  try {
    return runInJob(k, jobHandle, info, command[0]!);
  } finally {
    u.CloseDesktop(desktop);
  }
}

/** The run's job, named Local\<job>: everything in it ends when its last handle (the broker's) closes. */
const makeJob = (k: ReturnType<typeof kernel32>, job: string) => {
  const jobHandle = k.CreateJobObjectW(null, ptr(wide(`Local\\${job}`)));
  if (!jobHandle) throw new Error(`CreateJobObject failed (${k.GetLastError()})`);
  const limits = Buffer.alloc(144); // JOBOBJECT_EXTENDED_LIMIT_INFORMATION: BasicLimitInformation.LimitFlags at 16
  limits.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION, 16);
  if (!k.SetInformationJobObject(jobHandle, 9, ptr(limits), limits.length)) { k.CloseHandle(jobHandle); throw new Error(`SetInformationJobObject failed (${k.GetLastError()})`); }
  return jobHandle;
};

/** A child started suspended (PROCESS_INFORMATION in `info`) goes into the job before it runs; then the broker waits
 * for it and for everything else in the job, and returns its exit code. */
const runInJob = (k: ReturnType<typeof kernel32>, jobHandle: NonNullable<ReturnType<ReturnType<typeof kernel32>["CreateJobObjectW"]>>, info: Buffer, what: string): number => {
  const child = Number(info.readBigUInt64LE(0));
  const thread = Number(info.readBigUInt64LE(8));
  if (!k.AssignProcessToJobObject(jobHandle, child as never)) {
    const assignError = k.GetLastError();
    k.TerminateProcess(child as never, 1);
    k.CloseHandle(jobHandle);
    throw new Error(`could not put ${what} in the run's job (error ${assignError}); it was ended before it ran`);
  }
  if (k.ResumeThread(thread as never) === 0xffffffff) { k.TerminateJobObject(jobHandle, 1); k.CloseHandle(jobHandle); throw new Error(`could not resume ${what} (error ${k.GetLastError()})`); }
  k.CloseHandle(thread as never);
  while (k.WaitForSingleObject(child as never, 500) === 0x102 /* WAIT_TIMEOUT */) {}
  const code = Buffer.alloc(4);
  k.GetExitCodeProcess(child as never, ptr(code));
  k.CloseHandle(child as never);
  // An engine the copy relaunched itself outlives the first one: the broker (the run's recorded process) stays while it runs.
  for (;;) {
    const active = activeProcesses(k, jobHandle);
    if (active <= 0) break;
    Bun.sleepSync(500);
  }
  k.CloseHandle(jobHandle);
  return code.readUInt32LE(0);
};

/** No test account: the command runs as this user, on this desktop, inside the run's job (see the header). */
export function runAsUser(spec: LaunchSpec, job: string, command: string[]): number {
  const k = kernel32();
  const jobHandle = makeJob(k, job);
  const startup = Buffer.alloc(104); // STARTUPINFOW
  startup.writeUInt32LE(104, 0);
  startup.writeUInt32LE(0x100 /* USESTDHANDLES */, 60);
  const HANDLE_FLAG_INHERIT = 0x1;
  for (const [offset, which] of [[80, -10], [88, -11], [96, -12]] as const) {
    const handle = k.GetStdHandle(which);
    if (handle) k.SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
    startup.writeBigUInt64LE(BigInt(handle ?? 0), offset);
  }
  const info = Buffer.alloc(24);
  const commandLine = wide(command.map(quoteArg).join(" "));
  const env = environmentBlock(spec.env);
  const cwd = wide(spec.cwd);
  const application = wide(command[0]!);
  const CREATE_SUSPENDED = 0x4;
  const CREATE_NEW_PROCESS_GROUP = 0x200;
  const CREATE_UNICODE_ENVIRONMENT = 0x400;
  if (!k.CreateProcessW(ptr(application), ptr(commandLine), null, null, 1, CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NEW_PROCESS_GROUP, ptr(env), ptr(cwd), ptr(startup), ptr(info))) {
    const error = k.GetLastError();
    k.CloseHandle(jobHandle);
    throw new Error(`could not start ${command[0]} (CreateProcess error ${error})`);
  }
  return runInJob(k, jobHandle, info, command[0]!);
}

const hasEntry = (target: string, account: TestAccount, kind: "rw" | "rx" | "deny") => {
  const r = spawnSync("icacls", [target], { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) return false;
  const lines = (r.stdout ?? "").split(/\r?\n/).filter((line) => line.includes(account.sid) || line.toLowerCase().includes(`\\${account.user.toLowerCase()}:`));
  return lines.some((line) => !line.includes("(I)") && (kind === "deny" ? line.includes("(DENY)") : kind === "rw" ? /\((M|F)\)/.test(line) : /\((RX|M|F)\)/.test(line)));
};

export function grant(account: TestAccount, kind: "rw" | "rx" | "deny", targets: string[]): string[] {
  const failed: string[] = [];
  for (const target of targets) {
    if (hasEntry(target, account, kind)) continue;
    let folder = false;
    try { folder = statSync(target).isDirectory(); } catch { failed.push(`${target}: missing`); continue; }
    const inherit = folder ? "(OI)(CI)" : "";
    const spec = kind === "rw" ? `*${account.sid}:${inherit}(M)` : kind === "rx" ? `*${account.sid}:${inherit}(RX)` : `*${account.sid}:(R)`;
    const r = spawnSync("icacls", [target, kind === "deny" ? "/deny" : "/grant", spec, "/C", "/Q"], { encoding: "utf8", timeout: 600_000, windowsHide: true });
    if (r.status !== 0 || !hasEntry(target, account, kind)) failed.push(`${target}: ${(r.stdout + r.stderr).trim().split(/\r?\n/)[0] || "not applied"}`);
  }
  return failed;
}

export function revoke(account: TestAccount, targets: string[]): string[] {
  const failed: string[] = [];
  for (const target of targets) {
    if (!statSync(target, { throwIfNoEntry: false })) continue;
    const r = spawnSync("icacls", [target, "/remove", `*${account.sid}`, "/C", "/Q"], { encoding: "utf8", timeout: 600_000, windowsHide: true });
    if (r.status !== 0) failed.push(`${target}: ${(r.stdout + r.stderr).trim().split(/\r?\n/)[0]}`);
  }
  return failed;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const split = argv.indexOf("--");
  const head = split >= 0 ? argv.slice(0, split) : argv;
  const tail = split >= 0 ? argv.slice(split + 1) : [];
  const opt = (name: string) => { const i = head.indexOf(name); return i >= 0 ? head[i + 1] : undefined; };
  const die = (message: string): never => { console.error(`win-jail: ${message}`); process.exit(125); };
  if (head[0] === "probe") {
    const [out, realHome, runHome, pid] = ["--out", "--real-home", "--run-home", "--pid"].map(opt);
    if (!out || !realHome || !runHome || !pid) die("usage: win-jail.ts probe --out <file> --real-home <dir> --run-home <dir> --pid <harness pid>");
    try { writeFileSync(out!, JSON.stringify(probe(realHome!, runHome!, Number(pid)))); process.exit(0); } catch (error) { die((error as Error).message); }
  }
  if (head[0] !== "run") die("usage: win-jail.ts run --spec <file> --job <name> [--hide] -- <command> [args…]");
  const specFile = opt("--spec");
  const job = opt("--job");
  if (!specFile || !job || !/^[\w.-]{1,80}$/.test(job) || !tail.length) die("usage: win-jail.ts run --spec <file> --job <name> [--hide] -- <command> [args…]");
  let spec: LaunchSpec;
  try { spec = JSON.parse(readFileSync(specFile!, "utf8")); } catch (error) { die(`no launch spec at ${specFile}: ${(error as Error).message}`); }
  if (!spec!.account) {
    try { process.exit(runAsUser(spec!, job!, tail)); } catch (error) { die((error as Error).message); }
  }
  const account = readTestAccount(spec!.account);
  if (!account) die(`no test account record (${spec!.account}); run \`bun scripts/session.ts windows-account\` once.`);
  try {
    process.exit(runAsAccount(account!, spec!, job!, tail, { hide: head.includes("--hide") }));
  } catch (error) {
    die((error as Error).message);
  }
}
