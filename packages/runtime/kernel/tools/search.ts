import path from "path";
import { spawn } from "child_process";
import { StringDecoder } from "node:string_decoder";
import { forkDelayed } from "@stella/node-shared/shared/effect-timers.js";
import type { ToolContext, ToolResult } from "./types.js";
import { rejectUnlessItStarts, resolveRipgrepPath } from "./ripgrep.js";
import {
  expandHomePath,
  toolContextHome,
  truncate,
  MAX_OUTPUT,
  MAX_OUTPUT_LINES,
} from "./utils.js";
import { isBlockedPath } from "./command-safety.js";
import {
  type FileSearchRequest,
  searchFilesInProcess,
} from "./file-search-fallback.js";
import {
  listDirectoryAsTask,
  searchFilesAsTask,
  statAsTask,
  taskChildEnv,
  taskIoIdentity,
} from "./identity-file-io.js";
import { isolateToolProcessLaunch } from "./process-isolation.js";
import { tryIndexedFiles, tryIndexedGrep } from "./grep-index.js";
import type { ToolProcessIdentity } from "./types.js";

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

// ripgrep exits 2 when it couldn't open something, even with every other file searched.
const unreadablePaths = (stderr: string): string | null => {
  const lines = stderr.split("\n").filter((line) => line.trim());
  const complete = lines.length > 1 ? lines.slice(0, -1) : lines;
  if (complete.length === 0 || !complete.every((line) => /\(os error \d+\)|File system loop found/.test(line))) return null;
  const shown = complete.slice(0, 3).map((line) => line.replace(/^rg: /, "")).join("; ");
  return lines.length > 3 ? `${shown}; and more` : shown;
};

/** This copy is what failed to start, not a computer that is out of processes or memory. */
const copyIsUnusable = (error: NodeJS.ErrnoException): boolean =>
  !["EAGAIN", "EMFILE", "ENFILE", "ENOMEM"].includes(error.code ?? "");

const spawnRipgrepOnce = (
  ripgrepPath: string,
  args: string[],
  cwd: string,
  timeoutMs?: number,
  identity?: ToolProcessIdentity | null,
) =>
  new Promise<{
    ok: boolean;
    matched: boolean;
    output: string;
    truncated?: boolean;
    error?: string;
    unreadable?: string;
    unusable?: boolean;
  }>((resolve) => {
    // A task whose tools run in a more privileged process searches as itself: ripgrep follows a link named on its
    // command line, so as this process it could read whatever a link in the task's workspace points at.
    const launch = isolateToolProcessLaunch({
      command: ripgrepPath,
      commandArgs: args,
      ...(identity ? { identity } : {}),
    });
    const child = spawn(launch.command, launch.args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      ...(identity ? { env: taskChildEnv(identity) } : {}),
      ...(launch.nativeIdentity
        ? { uid: launch.nativeIdentity.uid, gid: launch.nativeIdentity.gid }
        : {}),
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
      unreadable?: string;
      unusable?: boolean;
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
        unusable: copyIsUnusable(error),
      });
    });
    child.on("close", (code, signal) => {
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
        const output = flushStdout();
        const error = flushStderr();
        const unreadable = code === 2 ? unreadablePaths(error) : null;
        if (unreadable) {
          finish({ ok: true, matched: output.length > 0, output, unreadable });
        } else {
          finish({
            ok: false,
            matched: false,
            output,
            error: error || `rg exited ${code ?? signal}`,
            // Killed as it starts, or a status ripgrep never gives: the system won't run this copy.
            unusable: code !== 2 && output.length === 0,
          });
        }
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
  unreadable?: string;
  unusable?: boolean;
}> => {
  for (;;) {
    const ripgrepPath = await resolveRipgrepPath(context).catch(() => null);
    if (!ripgrepPath) {
      return { ok: false, matched: false, output: "", error: "ripgrep is unavailable", unusable: true };
    }
    // Bun's spawn throws, instead of emitting an error, for a program the system refuses.
    const result = await spawnRipgrepOnce(ripgrepPath, args, cwd, timeoutMs, taskIoIdentity(context)).catch(
      (error: NodeJS.ErrnoException) => ({ ok: false, matched: false, output: "", error: error.message, unusable: copyIsUnusable(error) }),
    );
    if (!result.unusable || !(await rejectUnlessItStarts(ripgrepPath, taskIoIdentity(context)))) return result;
  }
};

// Lookaround and backreferences need PCRE2; ripgrep 11, still on older Linux, has no --engine=auto.
const ANY_REGEX_ENGINE = "--auto-hybrid-regex";
// Linux distributions built ripgrep without PCRE2 up to version 13; the built-in search knows these patterns.
const NEEDS_PCRE2 = /PCRE2 is not available in this build|look-around, including look-ahead and look-behind, is not supported|backreferences are not supported/;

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
  const probe = [ANY_REGEX_ENGINE, "--quiet", "--max-count", "1"];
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
  skipCaseInsensitiveProbe?: boolean;
  skipLiteralProbe?: boolean;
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

  if (!args.caseInsensitive && !args.skipCaseInsensitiveProbe) {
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

  if (!args.skipLiteralProbe && regexMetaPattern.test(args.pattern)) {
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

const rankSimilarEntries = (
  parent: string,
  target: string,
  entries: string[],
): string[] =>
  entries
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

const findSimilarPaths = async (
  missingPath: string,
  context?: ToolContext,
): Promise<string[]> => {
  const parent = path.dirname(missingPath);
  const target = path.basename(missingPath).toLowerCase();
  if (!taskIoIdentity(context)) {
    const indexedFiles = tryIndexedFiles({
      basePath: parent,
      ...(context ? { context } : {}),
    });
    if (indexedFiles && indexedFiles.length > 0) {
      const prefix = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`;
      const children = new Set<string>();
      for (let i = 0; i < indexedFiles.length; i += 1) {
        const rel = indexedFiles[i]!.slice(prefix.length);
        const sepIdx = rel.indexOf(path.sep);
        children.add(sepIdx === -1 ? rel : rel.slice(0, sepIdx));
      }
      const ranked = rankSimilarEntries(parent, target, [...children]);
      if (ranked.length > 0) return ranked;
    }
  }
  const entries = await listDirectoryAsTask(context, parent);
  return rankSimilarEntries(parent, target, entries);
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

  const baseKind = await statAsTask(context, basePath);
  if (!baseKind) {
    const similar = await findSimilarPaths(basePath, context);
    return {
      error:
        `Path not found: ${basePath}` +
        (similar.length > 0
          ? `\nSimilar paths:\n${similar.map((entry) => `- ${entry}`).join("\n")}`
          : "\nCheck the path or search its nearest existing parent directory."),
    };
  }

  const ioIdentity = taskIoIdentity(context);
  const searchCwd =
    ioIdentity && scopedRoot
      ? scopedRoot
      : baseKind === "directory"
        ? basePath
        : path.dirname(basePath);

  if (!ioIdentity && baseKind === "directory" && pattern.length >= 3) {
    const indexed = tryIndexedGrep({
      basePath,
      pattern,
      ...(glob ? { glob } : {}),
      ...(type ? { type } : {}),
      outputMode,
      caseInsensitive,
      ...(contextLines !== undefined ? { contextLines } : {}),
      maxResults,
      ...(context ? { context } : {}),
    });
    if (indexed) {
      if (indexed.status === "no_match") {
        const hint = await buildZeroMatchHint({
          pattern,
          basePath,
          cwd: searchCwd,
          ...(glob ? { glob } : {}),
          ...(type ? { type } : {}),
          caseInsensitive,
          skipCaseInsensitiveProbe: indexed.skipCaseInsensitiveProbe,
          skipLiteralProbe: indexed.skipLiteralProbe,
          ...(context ? { context } : {}),
        });
        return {
          result:
            `No matches found for pattern: ${pattern}` +
            (hint ? `\n\nRecovery hint: ${hint}` : ""),
        };
      }
      return {
        result: `Found matches:\n\n${truncate(indexed.output)}`,
      };
    }
  }

  const rgArgs: string[] = [ANY_REGEX_ENGINE];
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
    const unread = rgResult.unreadable ? `\n\nNot everything could be read, so there may be more: ${rgResult.unreadable}` : "";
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
          (unread ? `No matches for ${pattern} in what could be read.${unread}` : `No matches found for pattern: ${pattern}`) +
          (hint ? `\n\nRecovery hint: ${hint}` : ""),
      };
    }
    return {
      result: `Found matches:\n\n${truncate(rgResult.output)}${unread}`,
    };
  }
  if (!rgResult.unusable && !NEEDS_PCRE2.test(rgResult.error ?? "")) return { error: `The search didn't run: ${rgResult.error}` };

  const searchRequest: FileSearchRequest = {
    basePath,
    baseIsFile: baseKind === "file",
    pattern,
    caseInsensitive,
    ...(glob ? { glob } : {}),
    ...(type ? { type } : {}),
    ...(contextLines ? { contextLines } : {}),
    outputMode,
    maxResults,
  };
  const searched = ioIdentity
    ? await searchFilesAsTask(context, searchRequest)
    : await searchFilesInProcess(searchRequest);
  if ("error" in searched) return { error: searched.error };
  const results = searched.results;

  const unsearched = searched.unsearched?.length
    ? `\n\nThis search left something out, so there may be more: ${searched.unsearched.join("; ")}.`
    : "";

  if (results.length === 0) {
    return {
      result: unsearched
        ? `No matches for ${pattern} in what was searched.${unsearched}`
        : `No matches found for pattern: ${pattern}`,
    };
  }

  return {
    result: `Found ${results.length} result(s):\n\n${truncate(results.join("\n"))}${unsearched}`,
  };
};
