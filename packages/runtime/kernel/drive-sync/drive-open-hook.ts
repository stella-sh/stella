/**
 * The code tool's file functions on a Drive file kept online only: the read that was refused asks the runtime for the
 * file's bytes, waits, and runs again, so a path may be written or computed in any way (a loop over readdirSync, join,
 * a variable). Only a refused call does any of this; every other one costs nothing.
 *
 * Runs inside the code worker, a process of its own, from this function's source text: it may use nothing from this
 * module. The request and its answer are files (drive-open.ts), because a sync function can't wait for a message.
 */
export const installDriveOpenHook = (
  fs: typeof import("node:fs"),
  path: typeof import("node:path"),
  fileURLToPath: (url: string | URL) => string,
  env: { folder?: string; requests?: string },
): void => {
  const requests = env.requests;
  const folder = env.folder;
  if (!requests || !folder) return;
  type Fn = (...args: unknown[]) => unknown;
  const lib = fs as unknown as Record<string, Fn>;
  const { realpathSync, existsSync, writeFileSync, readFileSync, renameSync, rmSync } = fs;
  const accessSync = fs.accessSync;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const { waitAsync } = Atomics as unknown as { waitAsync: (array: Int32Array, index: number, value: number, ms: number) => { value: unknown } };
  const ACK_MS = 5_000;
  const POLL_MS = 15;
  let sequence = 0;

  const refused = (error: unknown): boolean => {
    const code = (error as { code?: unknown } | null)?.code;
    return code === "EACCES" || code === "EPERM";
  };
  const textOf = (value: unknown): string | null => {
    if (typeof value === "string") return value;
    try {
      if (value instanceof URL) return fileURLToPath(value);
      if (value instanceof Uint8Array) return new TextDecoder().decode(value);
    } catch {}
    return null;
  };
  /** The Drive paths a refused call was about: the one its error names, and its own path arguments. */
  const driveTargets = (error: unknown, args: unknown[]): string[] => {
    let root: string;
    try {
      root = realpathSync(folder);
    } catch {
      return [];
    }
    const found = new Set<string>();
    for (const value of [(error as { path?: unknown }).path, (error as { dest?: unknown }).dest, args[0], args[1]]) {
      const text = textOf(value);
      if (!text) continue;
      try {
        const absolute = path.resolve(text);
        const full = path.join(realpathSync(path.dirname(absolute)), path.basename(absolute));
        if (full.startsWith(root + path.sep)) found.add(full);
      } catch {}
    }
    return [...found];
  };
  const ask = (targets: string[]): string => {
    const base = path.join(requests, `n${process.pid}-${Date.now().toString(36)}-${sequence++}`);
    writeFileSync(`${base}.tmp`, ["open", process.cwd(), ...targets].join("\0"), { mode: 0o600 });
    renameSync(`${base}.tmp`, `${base}.req`);
    return base;
  };
  type Answer = { downloaded: number; message: string };
  /** The runtime's answer once it is there; null while it works; "gone" when nobody is answering. */
  const answerOf = (base: string, since: number): Answer | null | "gone" => {
    if (existsSync(`${base}.ok`)) {
      const [count = "0", ...rest] = readFileSync(`${base}.ok`, "utf8").split("\n");
      rmSync(`${base}.ok`, { force: true });
      return { downloaded: Number(count) || 0, message: rest.join("\n").trim() };
    }
    if (existsSync(`${base}.busy`) || Date.now() - since < ACK_MS) return null;
    rmSync(`${base}.req`, { force: true });
    return existsSync(`${base}.ok`) ? null : "gone";
  };
  const explain = (error: unknown, answer: Answer | "gone"): unknown => {
    if (answer !== "gone" && answer.message && error instanceof Error && !error.message.includes(answer.message)) {
      error.message = `${error.message}\n${answer.message}`;
    }
    return error;
  };
  const askSync = (error: unknown, args: unknown[]): Answer | "gone" => {
    try {
      if (!existsSync(requests)) return "gone";
      const targets = driveTargets(error, args);
      if (targets.length === 0) return "gone";
      const since = Date.now();
      const base = ask(targets);
      for (;;) {
        const answer = answerOf(base, since);
        if (answer !== null) return answer;
        Atomics.wait(pause, 0, 0, POLL_MS);
      }
    } catch {
      return "gone";
    }
  };
  const askLater = async (error: unknown, args: unknown[]): Promise<Answer | "gone"> => {
    try {
      if (!existsSync(requests)) return "gone";
      const targets = driveTargets(error, args);
      if (targets.length === 0) return "gone";
      const since = Date.now();
      const base = ask(targets);
      for (;;) {
        const answer = answerOf(base, since);
        if (answer !== null) return answer;
        // The same wait as above without holding the worker up (this function can't import Effect's timers).
        await waitAsync(pause, 0, 0, POLL_MS).value;
      }
    } catch {
      return "gone";
    }
  };
  /** Whether the call is worth making again. Once more when nothing came down: another reader may just have fetched it. */
  const retry = (answer: Answer | "gone", tries: { left: number }): boolean =>
    answer !== "gone" && (answer.downloaded > 0 || (!answer.message && tries.left-- > 0));
  const put = (target: Record<string, Fn>, name: string, make: (original: Fn) => Fn) => {
    const original = target[name];
    if (typeof original !== "function") return;
    const wrapped = make(original);
    try {
      Object.defineProperty(wrapped, "name", { value: original.name, configurable: true });
      for (const key of Reflect.ownKeys(original)) {
        if (key === "length" || key === "name" || key === "prototype") continue;
        Object.defineProperty(wrapped, key, Object.getOwnPropertyDescriptor(original, key)!);
      }
      target[name] = wrapped;
    } catch {}
  };

  // A folder copied whole (cp) meets its online-only files one by one: it runs again for as long as each try
  // brought something down.
  for (const name of ["readFileSync", "openSync", "copyFileSync", "cpSync", "accessSync", "writeFileSync", "appendFileSync"]) {
    put(lib, name, (original) =>
      function (this: unknown, ...args: unknown[]) {
        const tries = { left: 1 };
        for (;;) {
          try {
            return original.apply(this, args);
          } catch (error) {
            if (!refused(error)) throw error;
            const answer = askSync(error, args);
            if (!retry(answer, tries)) throw explain(error, answer);
          }
        }
      },
    );
  }
  for (const name of ["readFile", "open", "copyFile", "cp", "access", "writeFile", "appendFile"]) {
    put(lib, name, (original) =>
      function (this: unknown, ...args: unknown[]) {
        const callback = args.at(-1);
        if (typeof callback !== "function") return original.apply(this, args);
        const tries = { left: 1 };
        const run = (): unknown =>
          original.call(this, ...args.slice(0, -1), (error: unknown, ...rest: unknown[]) => {
            if (!refused(error)) return callback(error, ...rest);
            void askLater(error, args).then((answer) => {
              if (!retry(answer, tries)) callback(explain(error, answer), ...rest);
              else run();
            });
          });
        return run();
      },
    );
  }
  for (const name of ["createReadStream", "openAsBlob"]) {
    put(lib, name, (original) =>
      function (this: unknown, ...args: unknown[]) {
        try {
          if (textOf(args[0]) && (args[1] as { fd?: unknown } | undefined)?.fd == null) accessSync(args[0] as string, fs.constants.R_OK);
        } catch (error) {
          if (refused(error)) askSync(error, [args[0]]);
        }
        return original.apply(this, args);
      },
    );
  }
  const promises = fs.promises as unknown as Record<string, Fn>;
  for (const name of ["readFile", "open", "copyFile", "cp", "access", "writeFile", "appendFile"]) {
    put(promises, name, (original) =>
      async function (this: unknown, ...args: unknown[]) {
        const tries = { left: 1 };
        for (;;) {
          try {
            return await original.apply(this, args);
          } catch (error) {
            if (!refused(error)) throw error;
            const answer = await askLater(error, args);
            if (!retry(answer, tries)) throw explain(error, answer);
          }
        }
      },
    );
  }
};
