import type {
  Sandbox,
  SandboxReleaseOptions,
  SandboxUnsavedHold,
  SandboxBoot,
  SandboxEgressPolicy,
  SandboxExecResult,
  SandboxNormalizeWorkspace,
  SandboxPortFetchRequest,
  SandboxPortFetchResponse,
  SandboxPrepareFilesRequest,
  SandboxProcessInfo,
  SandboxProcessStatus,
  SandboxSessionConfig,
  SandboxSessionHints,
  SandboxState,
  SandboxStopDaemonRequest,
} from "./sandbox-container.js";

export type {
  SandboxNormalizeWorkspace,
  SandboxPortFetchRequest,
  SandboxPortFetchResponse,
  SandboxPrepareFilesRequest,
  SandboxSessionHints,
  SandboxStopDaemonRequest,
};

export type ExecResult = SandboxExecResult;

export type ExecOptions = {
  saving?: boolean;
  timeout?: number;
  cwd?: string;
  env?: Record<string, string | undefined>;
};

export type ProcessOptions = {
  processId?: string;
  timeout?: number;
  cwd?: string;
  env?: Record<string, string | undefined>;
};

export type ReadFileResult =
  | { success: true; encoding: "base64" | "utf-8"; content: string; size: number }
  | { success: true; encoding: "none"; content: ReadableStream; size: number };

export interface Process {
  readonly id: string;
  readonly status: SandboxProcessStatus;
  readonly exitCode?: number;
  getStatus(): Promise<SandboxProcessStatus>;
  getLogs(): Promise<{ stdout: string; stderr: string }>;
  waitForExit(timeoutMs?: number): Promise<{ exitCode: number }>;
  kill(signal?: string): Promise<void>;
}

export interface ExecutionSession {
  readonly id: string;
  readonly sessionHints?: SandboxSessionHints;
  exec(command: string, options?: ExecOptions): Promise<ExecResult>;
  readFile(path: string, options: { encoding: "none" }): Promise<
    Extract<ReadFileResult, { encoding: "none" }>
  >;
  readFile(
    path: string,
    options?: { encoding?: "base64" | "utf-8" },
  ): Promise<Extract<ReadFileResult, { encoding: "base64" | "utf-8" }>>;
  writeFile(
    path: string,
    content: string | ReadableStream<Uint8Array>,
    options?: { encoding?: "base64" | "utf-8" },
  ): Promise<{ success: boolean }>;
  prepareFiles(request: SandboxPrepareFilesRequest): Promise<{ success: boolean }>;
  deleteFile(path: string): Promise<{ success: boolean }>;
  mkdir(
    path: string,
    options?: { recursive?: boolean },
  ): Promise<{ success: boolean }>;
  exists(path: string): Promise<{ exists: boolean }>;
  startProcess(command: string, options?: ProcessOptions): Promise<Process>;
  getProcess(id: string): Promise<Process | null>;
  killProcess(id: string, signal?: string): Promise<void>;
  fetchPort?(request: SandboxPortFetchRequest): Promise<SandboxPortFetchResponse>;
  markWorldMaterialized?(world: string): Promise<void>;
  markSkillsMaterialized?(digest: string): Promise<void>;
  markClaudeKeeperWarmed?(threadId: string): Promise<void>;
}

export interface SandboxHandle extends Omit<ExecutionSession, "id"> {
  createSession(options: {
    id: string;
    cwd?: string;
    env?: Record<string, string | undefined>;
    commandTimeoutMs?: number;
    saveTarget?: SandboxSessionConfig["saveTarget"];
    normalize?: SandboxNormalizeWorkspace;
  }): Promise<ExecutionSession>;
  getSession(id: string): Promise<ExecutionSession>;
  deleteSession(id: string): Promise<void>;
  getState(): Promise<SandboxState>;
  destroy(options?: { keepSnapshot?: boolean; save?: SandboxUnsavedHold }): Promise<void>;
  release(options?: SandboxReleaseOptions): Promise<void>;
  setEgress(policy: SandboxEgressPolicy | null): Promise<{ restarted: boolean }>;
  stopDaemonIfRunning?(request: SandboxStopDaemonRequest): Promise<boolean>;
}

type Stub = DurableObjectStub<Sandbox>;

const wrapProcess = (stub: Stub, info: SandboxProcessInfo): Process => ({
  id: info.id,
  status: info.status,
  ...(info.exitCode === undefined ? {} : { exitCode: info.exitCode }),
  getStatus: async () => (await stub.getProcess(info.id))?.status ?? "error",
  getLogs: async () => await stub.processLogs(info.id),
  waitForExit: async (timeoutMs = 15 * 60_000) =>
    await stub.waitForExit(info.id, timeoutMs),
  kill: async (signal = "SIGTERM") => {
    await stub.killProcess(info.id, signal);
  },
});

const isMissingRpcMethod = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error);
  return /does not have method|not a function|is not a function|method .* not found/iu.test(
    message,
  );
};

const quoteSh = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

const scoped = (
  stub: Stub,
  boot: SandboxBoot,
  session: SandboxSessionConfig | undefined,
  renewStub?: () => Stub,
): Omit<ExecutionSession, "id"> => {
  // A stub whose call failed (its Durable Object reset under a deploy, a dropped connection) may stay broken, so the
  // next port call goes through a fresh one.
  let portStub = stub;
  const env = (extra?: Record<string, string | undefined>) =>
    session?.env || extra ? { ...session?.env, ...extra } : undefined;
  return {
    exec: async (command, options = {}) =>
      await stub.exec(boot, {
        command,
        cwd: options.cwd ?? session?.cwd,
        env: env(options.env),
        timeoutMs: options.timeout ?? session?.commandTimeoutMs,
        ...(options.saving ? { saving: true } : {}),
      }),
    readFile: (async (
      path: string,
      options: { encoding?: "base64" | "utf-8" | "none" } = {},
    ) =>
      await stub.readFile(
        boot,
        path,
        options.encoding ?? "utf-8",
      )) as ExecutionSession["readFile"],
    writeFile: async (path, content, options = {}) =>
      await stub.writeFile(boot, path, content, options.encoding ?? "utf-8"),
    prepareFiles: async (request) => {
      try {
        return await stub.prepareFiles(boot, request);
      } catch (error) {
        if (!isMissingRpcMethod(error)) throw error;
        const preCommands: string[] = [];
        for (const target of request.removePaths ?? []) {
          preCommands.push(`rm -rf -- ${quoteSh(target)}`);
        }
        for (const dir of request.dirs ?? []) {
          preCommands.push(`mkdir -p -- ${quoteSh(dir.path)}`);
          if (dir.owner) preCommands.push(`chown ${quoteSh(dir.owner)} -- ${quoteSh(dir.path)}`);
          if (dir.mode) preCommands.push(`chmod ${quoteSh(dir.mode)} -- ${quoteSh(dir.path)}`);
        }
        if (preCommands.length > 0) {
          const pre = await stub.exec(boot, { command: preCommands.join(" && ") });
          if (!pre.success) throw new Error(pre.stderr || "prepareFiles fallback failed.");
        }
        for (const file of request.files ?? []) {
          await stub.writeFile(boot, file.path, file.content, "utf-8");
          if (file.mode) {
            const chmodRes = await stub.exec(boot, {
              command: `chmod ${quoteSh(file.mode)} -- ${quoteSh(file.path)}`,
            });
            if (!chmodRes.success) throw new Error(chmodRes.stderr || "chmod fallback failed.");
          }
        }
        return { success: true };
      }
    },
    deleteFile: async (path) => await stub.deleteFile(boot, path),
    mkdir: async (path, options = {}) =>
      await stub.mkdir(boot, path, options.recursive === true),
    exists: async (path) => ({ exists: await stub.exists(boot, path) }),
    startProcess: async (command, options = {}) =>
      wrapProcess(
        stub,
        await stub.startProcess(boot, {
          command,
          processId:
            options.processId?.trim() || `stella-process-${crypto.randomUUID()}`,
          cwd: options.cwd ?? session?.cwd,
          env: env(options.env),
          timeoutMs: options.timeout,
        }),
      ),
    getProcess: async (id) => {
      const info = await stub.getProcess(id);
      return info ? wrapProcess(stub, info) : null;
    },
    killProcess: async (id, signal) => {
      await stub.killProcess(id, signal);
    },
    fetchPort: async (request) => {
      try {
        return await portStub.fetchPort(boot, request);
      } catch (error) {
        if (renewStub) portStub = renewStub();
        throw error;
      }
    },
    markWorldMaterialized: async (world) => {
      await stub.markWorldMaterialized(world).catch(() => undefined);
    },
    markSkillsMaterialized: async (digest) => {
      await stub.markSkillsMaterialized(digest).catch(() => undefined);
    },
    markClaudeKeeperWarmed: async (threadId) => {
      await stub.markClaudeKeeperWarmed(threadId).catch(() => undefined);
    },
  };
};

export const sandboxClient = (
  namespace: DurableObjectNamespace<Sandbox>,
  sandboxId: string,
  boot: SandboxBoot,
): SandboxHandle => {
  const stub = namespace.getByName(sandboxId.toLowerCase());
  const renew = () => namespace.getByName(sandboxId.toLowerCase());
  const session = (
    config: SandboxSessionConfig,
    sessionHints?: SandboxSessionHints,
  ): ExecutionSession => ({
    id: config.id,
    ...(sessionHints ? { sessionHints } : {}),
    ...scoped(stub, boot, config, renew),
  });
  return {
    ...scoped(stub, boot, undefined, renew),
    createSession: async (options) => {
      const config: SandboxSessionConfig = {
        id: options.id,
        ...(options.saveTarget ? { saveTarget: options.saveTarget } : {}),
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.env ? { env: options.env } : {}),
        ...(options.commandTimeoutMs
          ? { commandTimeoutMs: options.commandTimeoutMs }
          : {}),
      };
      let sessionHints: SandboxSessionHints | undefined;
      try {
        sessionHints = await stub.ensureSession(boot, config, options.normalize);
      } catch (error) {
        if (!isMissingRpcMethod(error)) throw error;
        await stub.ensure(boot);
        await stub.putSession(config);
        if (options.normalize) {
          const normalized = await stub.exec(boot, {
            command: options.normalize.command,
          });
          if (!normalized.success) {
            throw new Error(
              `Cloud workspace mount boundary validation failed: ${normalized.stderr.slice(-800)}`,
            );
          }
        }
      }
      return session(config, sessionHints);
    },
    getSession: async (id) => {
      const config = await stub.getSession(id);
      if (!config) throw new Error(`Sandbox session ${id} does not exist.`);
      return session(config);
    },
    deleteSession: async (id) => {
      await stub.deleteSession(id);
    },
    getState: async () => await stub.state(),
    destroy: async (options) => {
      await stub.destroy(options);
    },
    release: async (options) => {
      await stub.release(options);
    },
    setEgress: async (policy) => await stub.setEgress(policy),
    stopDaemonIfRunning: async (request) => {
      try {
        return await stub.stopDaemonIfRunning(request);
      } catch (error) {
        if (!isMissingRpcMethod(error)) throw error;
        if (request.daemonProcessId) {
          return await stub.killProcess(request.daemonProcessId, "SIGKILL");
        }
        return false;
      }
    },
  };
};

export type LegacyDirectoryBackup = {
  readonly id: string;
  readonly dir: string;
  readonly localBucket?: boolean;
};
