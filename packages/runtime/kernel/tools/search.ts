import { promises as fs } from "fs";
import path from "path";
import { spawn } from "child_process";
import { StringDecoder } from "node:string_decoder";
import { forkDelayed } from "@stella/node-shared/shared/effect-timers.js";
import type { ToolContext, ToolResult } from "./types.js";
import { invalidateRipgrepPathCache, resolveRipgrepPath } from "./ripgrep.js";
import {
  expandHomePath,
  toolContextHome,
  toPosix,
  globToRegExp,
  walkFiles,
  readFileSafe,
  truncate,
  MAX_OUTPUT,
  MAX_OUTPUT_LINES,
} from "./utils.js";
import { isBlockedPath } from "./command-safety.js";

// Keep slightly more than truncate()'s display budget so truncate() still
// observes overflow on clean line boundaries while bounding memory and stopping
// broad ripgrep scans early.
const RG_STDOUT_MAX_BYTES = MAX_OUTPUT + 4096;
const RG_STDOUT_MAX_LINES = MAX_OUTPUT_LINES + 1;
const RG_STDERR_MAX_BYTES = 8 * 1024;
const RG_CAP_KILL_GRACE_MS = 250;

const countNewlines = (buf: Buffer): number => {
  let count = 0;
  let pos = buf.indexOf(10, 0);
  while (pos !== -1) {
    count += 1;
    pos = buf.indexOf(10, pos + 1);
  }
  return count;
};

const spawnRipgrepOnce = (
  ripgrepPath: string,
  args: string[],
  cwd: string,
  timeoutMs?: number,
) =>
  new Promise<{
    ok: boolean;
    matched: boolean;
    output: string;
    truncated?: boolean;
    error?: string;
    enoent?: boolean;
  }>((resolve) => {
    const child = spawn(ripgrepPath, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    const stdoutParts: string[] = [];
    const stderrParts: string[] = [];
    let stdoutBytes = 0;
    let stdoutLines = 0;
    let stderrBytes = 0;
    let stdoutCapped = false;
    let stdoutEnded = false;
    let stderrEnded = false;
    let settled = false;
    let cancelCapKill: (() => void) | null = null;

    const flushStdout = (): string => {
      if (!stdoutEnded) {
        stdoutEnded = true;
        const tail = stdoutDecoder.end();
        if (tail) stdoutParts.push(tail);
      }
      return stdoutParts.join("");
    };
    const flushStderr = (): string => {
      if (!stderrEnded) {
        stderrEnded = true;
        const tail = stderrDecoder.end();
        if (tail) stderrParts.push(tail);
      }
      return stderrParts.join("");
    };
    const finish = (result: {
      ok: boolean;
      matched: boolean;
      output: string;
      truncated?: boolean;
      error?: string;
      enoent?: boolean;
    }) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      cancelCapKill?.();
      cancelCapKill = null;
      resolve(result);
    };
    const timer = timeoutMs
      ? setTimeout(() => {
          try {
            child.kill();
          } catch {}
          finish({
            ok: false,
            matched: false,
            output: flushStdout(),
            error: `ripgrep probe timed out after ${timeoutMs}ms`,
          });
        }, timeoutMs)
      : null;

    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});

    child.stdout.on("data", (data: Buffer) => {
      if (stdoutCapped) return;
      const remaining = RG_STDOUT_MAX_BYTES - stdoutBytes;
      const accepted =
        data.length <= remaining ? data : data.subarray(0, remaining);
      if (accepted.length > 0) {
        const text = stdoutDecoder.write(accepted);
        if (text) stdoutParts.push(text);
        stdoutBytes += accepted.length;
        stdoutLines += countNewlines(accepted);
      }
      if (
        data.length > remaining ||
        stdoutBytes >= RG_STDOUT_MAX_BYTES ||
        stdoutLines >= RG_STDOUT_MAX_LINES
      ) {
        stdoutCapped = true;
        flushStdout();
        child.stdout.destroy();
        try {
          child.kill();
        } catch {}
        cancelCapKill = forkDelayed(RG_CAP_KILL_GRACE_MS, () => {
          try {
            child.kill("SIGKILL");
          } catch {}
        });
      }
    });
    child.stderr.on("data", (data: Buffer) => {
      if (stderrBytes >= RG_STDERR_MAX_BYTES) return;
      const remaining = RG_STDERR_MAX_BYTES - stderrBytes;
      const accepted =
        data.length <= remaining ? data : data.subarray(0, remaining);
      if (accepted.length > 0) {
        const text = stderrDecoder.write(accepted);
        if (text) stderrParts.push(text);
        stderrBytes += accepted.length;
      }
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      finish({
        ok: false,
        matched: false,
        output: "",
        error: error.message,
        enoent: error.code === "ENOENT",
      });
    });
    child.on("close", (code) => {
      if (stdoutCapped) {
        finish({
          ok: true,
          matched: true,
          output: flushStdout(),
          truncated: true,
        });
      } else if (code === 0) {
        finish({ ok: true, matched: true, output: flushStdout() });
      } else if (code === 1) {
        finish({ ok: true, matched: false, output: "" });
      } else {
        finish({
          ok: false,
          matched: false,
          output: flushStdout(),
          error: flushStderr() || `rg exited ${code}`,
        });
      }
    });
  });

const runRipgrep = async (
  args: string[],
  cwd: string,
  context?: ToolContext,
  timeoutMs?: number,
): Promise<{
  ok: boolean;
  matched: boolean;
  output: string;
  error?: string;
}> => {
  let ripgrepPath = await resolveRipgrepPath(context).catch(() => null);
  if (!ripgrepPath) {
    return {
      ok: false,
      matched: false,
      output: "",
      error: "ripgrep is unavailable",
    };
  }
  let result = await spawnRipgrepOnce(ripgrepPath, args, cwd, timeoutMs);
  if (result.enoent) {
    invalidateRipgrepPathCache();
    ripgrepPath = await resolveRipgrepPath(context).catch(() => null);
    if (!ripgrepPath) {
      return {
        ok: false,
        matched: false,
        output: "",
        error: "ripgrep is unavailable",
      };
    }
    result = await spawnRipgrepOnce(ripgrepPath, args, cwd, timeoutMs);
  }
  return result;
};

const regexMetaPattern = /[.*+?^${}()|[\]\\]/;

const buildProbeArgs = (args: {
  pattern: string;
  basePath: string;
  glob?: string;
  type?: string;
  caseInsensitive?: boolean;
  literal?: boolean;
  hidden?: boolean;
}): string[] => {
  const probe = ["--quiet", "--max-count", "1"];
  if (args.caseInsensitive) probe.push("-i");
  if (args.literal) probe.push("-F");
  if (args.hidden) probe.push("--hidden", "--no-ignore");
  if (args.glob) probe.push(`--glob=${args.glob}`);
  if (args.type) probe.push(`--type=${args.type}`);
  probe.push("--", args.pattern, args.basePath);
  return probe;
};

const buildZeroMatchHint = async (args: {
  pattern: string;
  basePath: string;
  cwd: string;
  glob?: string;
  type?: string;
  caseInsensitive: boolean;
  context?: ToolContext;
}): Promise<string | null> => {
  const runProbe = (
    overrides: Pick<
      Parameters<typeof buildProbeArgs>[0],
      "caseInsensitive" | "literal" | "hidden"
    >,
  ) =>
    runRipgrep(
      buildProbeArgs({
        pattern: args.pattern,
        basePath: args.basePath,
        ...(args.glob ? { glob: args.glob } : {}),
        ...(args.type ? { type: args.type } : {}),
        ...overrides,
      }),
      args.cwd,
      args.context,
      5_000,
    );

  const probes: Array<Promise<{ hint: string } | null>> = [];

  if (!args.caseInsensitive) {
    probes.push(
      runProbe({ caseInsensitive: true }).then((result) =>
        result.ok && result.matched
          ? {
              hint: "A case-insensitive search does match; retry with case_insensitive=true or correct the casing.",
            }
          : null,
      ),
    );
  }

  if (regexMetaPattern.test(args.pattern)) {
    probes.push(
      runProbe({
        caseInsensitive: args.caseInsensitive,
        literal: true,
      }).then((result) =>
        result.ok && result.matched
          ? {
              hint: "The literal text does match; escape regular-expression metacharacters in the pattern.",
            }
          : null,
      ),
    );
  }

  probes.push(
    runProbe({
      caseInsensitive: args.caseInsensitive,
      hidden: true,
    }).then((result) =>
      result.ok && result.matched
        ? {
            hint: "The pattern exists only in hidden or ignored files; search the relevant hidden path explicitly.",
          }
        : null,
    ),
  );

  const settled = await Promise.all(probes);
  const hints = settled
    .filter((entry): entry is { hint: string } => entry !== null)
    .map((entry) => entry.hint);

  return hints.length > 0 ? hints.join(" ") : null;
};

const editDistance = (left: string, right: string): number => {
  const previous = Array.from(
    { length: right.length + 1 },
    (_, index) => index,
  );
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    const current = [leftIndex];
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      current[rightIndex] = Math.min(
        (current[rightIndex - 1] ?? 0) + 1,
        (previous[rightIndex] ?? 0) + 1,
        (previous[rightIndex - 1] ?? 0) +
          (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1),
      );
    }
    previous.splice(0, previous.length, ...current);
  }
  return previous[right.length] ?? Math.max(left.length, right.length);
};

const findSimilarPaths = async (missingPath: string): Promise<string[]> => {
  const parent = path.dirname(missingPath);
  const target = path.basename(missingPath).toLowerCase();
  let entries: string[];
  try {
    entries = await fs.readdir(parent);
  } catch {
    return [];
  }
  return entries
    .map((entry) => {
      const normalized = entry.toLowerCase();
      const distance =
        normalized === target
          ? 0
          : normalized.startsWith(target) || target.startsWith(normalized)
            ? 1
            : editDistance(normalized, target);
      return { entry, distance };
    })
    .filter(
      ({ distance }) => distance <= Math.max(2, Math.ceil(target.length / 3)),
    )
    .sort(
      (left, right) =>
        left.distance - right.distance || left.entry.localeCompare(right.entry),
    )
    .slice(0, 5)
    .map(({ entry }) => path.join(parent, entry));
};

const isPathInsideRoot = (candidate: string, root: string): boolean => {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
};

export const handleGrep = async (
  args: Record<string, unknown>,
  context?: ToolContext,
): Promise<ToolResult> => {
  const pattern = String(args.pattern ?? "");
  const scopedRoot = context?.toolWorkspaceRoot?.trim()
    ? path.resolve(context.toolWorkspaceRoot)
    : null;
  const rawPath = expandHomePath(
    String(
      args.path ??
        scopedRoot ??
        context?.workingDirectory ??
        context?.stellaAppDir ??
        process.cwd(),
    ),
    toolContextHome(context),
  );
  const basePath =
    scopedRoot && !path.isAbsolute(rawPath)
      ? path.resolve(scopedRoot, rawPath)
      : path.resolve(rawPath);
  const glob = args.glob ? String(args.glob) : undefined;
  const type = args.type ? String(args.type) : undefined;
  const outputMode = String(args.output_mode ?? "files_with_matches");
  const caseInsensitive = Boolean(args.case_insensitive ?? false);
  const contextLines = args.context_lines
    ? Number(args.context_lines)
    : undefined;
  const maxResults = args.max_results ? Number(args.max_results) : 100;

  const pathBlock = isBlockedPath(basePath);
  if (pathBlock) return { error: pathBlock };
  if (scopedRoot && !isPathInsideRoot(basePath, scopedRoot)) {
    return { error: "Path is outside the shared session workspace." };
  }

  let baseStat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    baseStat = await fs.stat(basePath);
  } catch {
    const similar = await findSimilarPaths(basePath);
    return {
      error:
        `Path not found: ${basePath}` +
        (similar.length > 0
          ? `\nSimilar paths:\n${similar.map((entry) => `- ${entry}`).join("\n")}`
          : "\nCheck the path or search its nearest existing parent directory."),
    };
  }

  const searchCwd = baseStat.isDirectory() ? basePath : path.dirname(basePath);

  const rgArgs: string[] = [];
  if (outputMode === "files_with_matches") rgArgs.push("-l");
  if (outputMode === "count") rgArgs.push("-c");
  if (outputMode === "content") {
    rgArgs.push("-n");
    if (contextLines) rgArgs.push("-C", String(contextLines));
  }
  if (caseInsensitive) rgArgs.push("-i");
  // Model-controlled values ride in `--flag=value` form, and `--` ends option
  // parsing before the pattern: otherwise a pattern such as `--pre=<cmd>`
  // becomes a ripgrep flag that executes a program.
  if (glob) rgArgs.push(`--glob=${glob}`);
  if (type) rgArgs.push(`--type=${type}`);
  rgArgs.push("--max-count", String(maxResults));
  rgArgs.push("--", pattern, basePath);

  const rgResult = await runRipgrep(rgArgs, searchCwd, context);
  if (rgResult.ok) {
    const lines = rgResult.output.trim();
    if (!lines) {
      const hint = await buildZeroMatchHint({
        pattern,
        basePath,
        cwd: searchCwd,
        ...(glob ? { glob } : {}),
        ...(type ? { type } : {}),
        caseInsensitive,
        ...(context ? { context } : {}),
      });
      return {
        result:
          `No matches found for pattern: ${pattern}` +
          (hint ? `\n\nRecovery hint: ${hint}` : ""),
      };
    }
    return {
      result: `Found matches:\n\n${truncate(rgResult.output)}`,
    };
  }

  const files = baseStat.isFile() ? [basePath] : await walkFiles(basePath);
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, caseInsensitive ? "gi" : "g");
  } catch (error) {
    return {
      error: `Invalid regular expression '${pattern}': ${(error as Error).message}. Escape metacharacters to search for literal text.`,
    };
  }
  const results: string[] = [];

  const globRegex = glob ? globToRegExp(toPosix(glob)) : null;

  for (const file of files) {
    if (globRegex) {
      const rel = toPosix(path.relative(basePath, file));
      if (!globRegex.test(rel)) continue;
    }
    try {
      const read = await readFileSafe(file);
      if (!read.ok) continue;
      const lines = read.content.split("\n");
      let matchCount = 0;
      lines.forEach((line, index) => {
        if (regex.test(line)) {
          matchCount += 1;
          if (outputMode === "content") {
            results.push(`${file}:${index + 1}:${line}`);
          }
        }
        regex.lastIndex = 0;
      });
      if (matchCount > 0) {
        if (outputMode === "files_with_matches") {
          results.push(file);
        } else if (outputMode === "count") {
          results.push(`${file}:${matchCount}`);
        }
      }
    } catch {
    }
    if (results.length >= maxResults) break;
  }

  if (results.length === 0) {
    return { result: `No matches found for pattern: ${pattern}` };
  }

  return {
    result: `Found ${results.length} result(s):\n\n${truncate(results.join("\n"))}`,
  };
};
