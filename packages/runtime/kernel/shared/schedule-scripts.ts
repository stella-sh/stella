import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { spawn } from 'child_process'
import { runErrorCauseLine } from '@stella/contracts/schedule-format'
import {
  ensurePrivateDirSync,
  writePrivateFileSync,
} from '@stella/node-shared/shared/private-fs.js'

export const SCHEDULE_SCRIPTS_DIRNAME = 'schedule-scripts'

export const scheduleScriptsDir = (stellaDataDir: string): string =>
  path.join(stellaDataDir, SCHEDULE_SCRIPTS_DIRNAME)

export const SCRIPT_RUN_TIMEOUT_MS = 30_000

export const scriptBaselinePath = (scriptPath: string) => `${scriptPath}.state.json`

export const readFileIfPresent = (filePath: string): Buffer | null => {
  try {
    return fs.readFileSync(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw error
  }
}

export const SCRIPT_CAPTURE_BYTES = 16 * 1024

export type ScriptRunResult = {
  /** It never started (the interpreter could not be spawned). */
  spawnFailed?: true
  exitCode: number
  stdout: string
  stderr: string
  durationMs: number
  timedOut: boolean
}

/** The start of `text` up to `maxChars`, ending on a whole line when one ends in its second half. */
const headLines = (text: string, maxChars: number): string => {
  const head = text.slice(0, Math.max(0, maxChars))
  const end = head.lastIndexOf('\n')
  return end >= head.length / 2 ? head.slice(0, end) : head
}

/** The end of `text` up to `maxChars`, starting on a whole line when one starts in its first half. */
const tailLines = (text: string, maxChars: number): string => {
  const tail = maxChars > 0 ? text.slice(-maxChars) : ''
  const start = tail.indexOf('\n')
  return start >= 0 && start < tail.length / 2 ? tail.slice(start + 1) : tail
}

/**
 * A failed run's error output, clipped to `maxChars` without losing why it failed: its first lines (where a thrown
 * error and its stack start), the line naming the error when neither end has it, and its last lines (where Bun,
 * Node and Python print a code frame's error or a traceback's exception).
 */
export const clipRunError = (text: string, maxChars: number): string => {
  if (text.length <= maxChars) return text
  const head = headLines(text, Math.floor(maxChars * 0.35))
  const cause = runErrorCauseLine(text)
  const fullTail = tailLines(text, maxChars - head.length - 3)
  const reserve =
    cause && !head.includes(cause) && !fullTail.includes(cause)
      ? cause.length > maxChars / 4
        ? `${cause.slice(0, Math.floor(maxChars / 4) - 1)}…`
        : cause
      : ''
  const tail = reserve ? tailLines(text, maxChars - head.length - reserve.length - 6) : fullTail
  const clipped = [head, '…', ...(reserve ? [reserve, '…'] : []), tail].join('\n')
  return clipped.length > maxChars ? clipped.slice(0, maxChars) : clipped
}

/**
 * Collects a script's stderr while it runs, holding at most about 3 × SCRIPT_CAPTURE_BYTES: its start, a rolling window
 * of its end, and the last line naming an error that scrolled out between them, so a long log never pushes out the error
 * it ended on.
 */
class ErrorOutputCapture {
  private head: string | null = null
  private rest = ''
  private dropped = 0
  private droppedCause: string | undefined

  push(chunk: string) {
    this.rest += chunk
    if (this.head === null) {
      if (this.rest.length <= SCRIPT_CAPTURE_BYTES * 2) return
      this.head = headLines(this.rest, SCRIPT_CAPTURE_BYTES)
      this.rest = this.rest.slice(this.head.length)
    }
    if (this.rest.length <= SCRIPT_CAPTURE_BYTES * 2) return
    const from = this.rest.length - SCRIPT_CAPTURE_BYTES
    const lineStart = this.rest.indexOf('\n', from)
    const cut = lineStart >= 0 && lineStart < from + SCRIPT_CAPTURE_BYTES / 2 ? lineStart + 1 : from
    const gone = this.rest.slice(0, cut)
    this.droppedCause = runErrorCauseLine(gone) ?? this.droppedCause
    this.dropped += gone.length
    this.rest = this.rest.slice(cut)
  }

  /** What was collected, clipped to SCRIPT_CAPTURE_BYTES around its cause. */
  text(): string {
    if (this.head === null) return clipRunError(this.rest, SCRIPT_CAPTURE_BYTES)
    const cause = this.droppedCause && !runErrorCauseLine(this.rest) ? `${this.droppedCause}\n…\n` : ''
    return clipRunError(`${this.head}\n…[${this.dropped} chars cut]\n${cause}${this.rest}`, SCRIPT_CAPTURE_BYTES)
  }
}

const truncateOutput = (value: string): string => {
  if (value.length <= SCRIPT_CAPTURE_BYTES) {
    return value
  }
  const head = value.slice(0, SCRIPT_CAPTURE_BYTES)
  const dropped = value.length - SCRIPT_CAPTURE_BYTES
  return `${head}\n…[${dropped} bytes truncated]`
}

export const createScheduleScriptAuthEnv = (
  auth:
    | { baseUrl?: string | null; authToken?: string | null }
    | null
    | undefined,
  backendUrl?: string | null,
): Record<string, string> | null => {
  const baseUrl = auth?.baseUrl?.trim() || null
  const authToken = auth?.authToken?.trim() || null
  if (!baseUrl || !authToken) return null
  const xApiBaseUrl = backendUrl?.trim() || null
  return {
    STELLA_SITE_BASE_URL: baseUrl,
    STELLA_SITE_AUTH_TOKEN: authToken,
    ...(xApiBaseUrl
      ? {
          STELLA_X_API_BASE_URL: xApiBaseUrl,
          STELLA_X_API_AUTH_TOKEN: authToken,
        }
      : {}),
  }
}

export const runScheduleScript = (
  scriptPath: string,
  options?: {
    signal?: AbortSignal
    env?: Record<string, string>
    /** Defaults to the script's folder. */
    cwd?: string
    /** Only what a program needs to start (PATH, home, temp, locale), none of Stella's own environment. */
    bareEnv?: boolean
    /** Called with the script's process id as soon as it has one. */
    onSpawn?: (pid: number) => void
  },
): Promise<ScriptRunResult> =>
  new Promise((resolve) => {
    const startedAt = Date.now()
    const bunExecutable = process.env.STELLA_BUN_PATH?.trim() || 'bun'
    const child = spawn(bunExecutable, ['run', scriptPath], {
      cwd: options?.cwd ?? path.dirname(scriptPath),
      env: {
        ...(options?.bareEnv ? bareEnvironment() : process.env),
        ...(options?.env ?? {}),
        STELLA_SCHEDULE_SCRIPT_PATH: scriptPath,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    if (child.pid !== undefined) options?.onSpawn?.(child.pid)

    let stdout = ''
    const stderr = new ErrorOutputCapture()
    let timedOut = false
    let settled = false

    const finish = (
      exitCode: number,
      tail: { kind: 'exit' | 'kill' | 'error' } & {
        message?: string
      },
    ) => {
      if (settled) return
      settled = true
      const durationMs = Date.now() - startedAt
      const result: ScriptRunResult = {
        ...(tail.kind === 'error' ? { spawnFailed: true as const } : {}),
        exitCode,
        stdout: truncateOutput(stdout),
        stderr:
          tail.kind === 'error' && tail.message
            ? `${stderr.text()}\n[spawn error: ${tail.message}]`
            : stderr.text(),
        durationMs,
        timedOut,
      }
      resolve(result)
    }

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf-8')
      if (stdout.length > SCRIPT_CAPTURE_BYTES * 2) {
        stdout = stdout.slice(0, SCRIPT_CAPTURE_BYTES * 2)
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderr.push(chunk)
    })

    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, SCRIPT_RUN_TIMEOUT_MS)
    timer.unref?.()

    const onAbort = () => {
      child.kill('SIGKILL')
    }
    options?.signal?.addEventListener('abort', onAbort, { once: true })

    child.on('error', (error) => {
      clearTimeout(timer)
      options?.signal?.removeEventListener('abort', onAbort)
      finish(-1, { kind: 'error', message: error.message })
    })

    child.on('close', (code, signal) => {
      clearTimeout(timer)
      options?.signal?.removeEventListener('abort', onAbort)
      const exitCode = typeof code === 'number' ? code : signal ? -1 : 0
      finish(exitCode, { kind: signal ? 'kill' : 'exit' })
    })
  })

const BARE_ENV_KEYS = ['PATH', 'Path', 'HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'windir', 'LANG', 'LC_ALL', 'TZ', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy']

const bareEnvironment = (): NodeJS.ProcessEnv =>
  Object.fromEntries(BARE_ENV_KEYS.flatMap((key) => (process.env[key] !== undefined ? [[key, process.env[key]]] : [])))

/**
 * A cloud watch's check (an ES module, `export default async function check({ state, event })`) as a script this
 * computer runs the way it runs its own watches: the module goes in as text and loads from a data: URL, its state is
 * the baseline beside the script (`<script>.state.json`), the event comes from STELLA_EVENT_FILE or STELLA_EVENT, and
 * what it found is printed. Used for a signed-out computer's "either" watch and for a check the cloud hands over.
 */
export const moduleCheckScript = (source: string): string => `// Made by Stella: runs a cloud watch's check on this computer.
import fs from "node:fs";
const SOURCE = ${JSON.stringify(source)};
// What the check logs is not what it found: only its returned finding goes to stdout.
console.log = console.info = console.debug = console.warn = (...args) => console.error(...args);
const self = process.env.STELLA_SCHEDULE_SCRIPT_PATH || import.meta.path;
const statePath = \`\${self}.state.json\`;
const check = (await import("data:text/javascript;base64," + Buffer.from(SOURCE, "utf8").toString("base64"))).default;
if (typeof check !== "function") throw new Error("The watch script must export a default function.");
let state = null;
try { state = JSON.parse(fs.readFileSync(statePath, "utf8")); } catch {}
const eventFile = process.env.STELLA_EVENT_FILE;
const eventText = eventFile ? fs.readFileSync(eventFile, "utf8") : process.env.STELLA_EVENT;
const event = eventText ? JSON.parse(eventText) : undefined;
const out = (await check({ state, ...(event !== undefined ? { event } : {}) })) ?? {};
if ("state" in out) fs.writeFileSync(statePath, JSON.stringify(out.state ?? null));
const found = typeof out.found === "string" ? out.found.trim() : "";
if (found) process.stdout.write(found);
`

/** Writes an "either" watch's module as a watch script in the scripts folder, for a computer that keeps it alone. */
export const writeModuleCheckScript = (scriptsDir: string, name: string, source: string): string => {
  ensurePrivateDirSync(scriptsDir)
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 40) || 'watch'
  const scriptPath = path.join(scriptsDir, `either-${slug}-${crypto.randomBytes(4).toString('hex')}.ts`)
  writePrivateFileSync(scriptPath, moduleCheckScript(source))
  return scriptPath
}

/** As a cloud check: the state it keeps (WATCH_STATE_MAX_BYTES) and the finding it hands over. */
const MODULE_STATE_MAX_BYTES = 64_000
const MODULE_FOUND_MAX_CHARS = 4_000

export type ModuleCheckAnswer =
  | { ok: true; found: string; stateJson: string | null }
  | { ok: false; error: string; notRun?: true }

/**
 * One check the cloud handed this computer: run in a folder of its own with its state and event beside it, and
 * none of Stella's environment. `notRun` when it never started (no Bun), so the cloud runs it instead.
 */
export const runModuleCheck = async (
  input: { script: string; stateJson: string | null; event?: unknown },
  tmpRoot: string,
): Promise<ModuleCheckAnswer> => {
  let dir: string
  let scriptPath: string
  let eventPath: string
  try {
    ensurePrivateDirSync(tmpRoot)
    dir = fs.mkdtempSync(path.join(tmpRoot, 'check-'))
    scriptPath = path.join(dir, 'check.ts')
    eventPath = path.join(dir, 'event.json')
    writePrivateFileSync(scriptPath, moduleCheckScript(input.script))
    if (input.stateJson !== null) writePrivateFileSync(scriptBaselinePath(scriptPath), input.stateJson)
    if (input.event !== undefined) writePrivateFileSync(eventPath, JSON.stringify(input.event))
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), notRun: true }
  }
  try {
    const run = await runScheduleScript(scriptPath, {
      cwd: dir,
      bareEnv: true,
      ...(input.event !== undefined ? { env: { STELLA_EVENT_FILE: eventPath } } : {}),
    })
    if (run.spawnFailed) return { ok: false, error: run.stderr.trim(), notRun: true }
    if (run.timedOut) return { ok: false, error: `The check took longer than ${SCRIPT_RUN_TIMEOUT_MS / 1000}s.` }
    if (run.exitCode !== 0) return { ok: false, error: run.stderr.trim() || `The check exited with code ${run.exitCode}.` }
    const state = readFileIfPresent(scriptBaselinePath(scriptPath))
    if (state && state.byteLength > MODULE_STATE_MAX_BYTES) {
      return { ok: false, error: `The check's state is larger than ${MODULE_STATE_MAX_BYTES} bytes; keep only what the next check compares against.` }
    }
    const found = run.stdout.trim()
    return {
      ok: true,
      found: found.length > MODULE_FOUND_MAX_CHARS ? `${found.slice(0, MODULE_FOUND_MAX_CHARS - 1)}…` : found,
      stateJson: state ? state.toString('utf-8') : null,
    }
  } catch (error) {
    // It ran: whatever broke after that is its failure, never a reason to run it again elsewhere.
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
    }
  }
}
