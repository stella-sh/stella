import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { Cron } from 'croner'
import { instantOfWallClock, nextCronRunAfter, wallClockOf } from '@stella/contracts/cron-next'
import {
  MORNING_BRIEF_FOR_EVERYONE,
  MORNING_BRIEF_INTENT,
  MORNING_BRIEF_NAME,
  MORNING_BRIEF_TIME,
  MORNING_BRIEF_PROMPT,
  morningBriefDue,
} from '@stella/contracts/morning-brief'
import { deviceTimeZone } from '@stella/contracts/schedule-zone'
import { currentWorkAccount, inWorkAs, OtherAccountError } from './shared/work-accounts.js'
import { z } from 'zod'
import {
  Cause,
  Effect,
  Exit,
  Fiber,
  Layer,
  ManagedRuntime,
  Option,
  Scope,
} from 'effect'
import {
  ensurePrivateDirSync,
  readPrivateJsonFileSync,
  writePrivateFileSync,
} from '@stella/node-shared/shared/private-fs.js'
import {
  clipRunError,
  readFileIfPresent,
  runScheduleScript,
  scheduleScriptsDir,
  scriptBaselinePath,
  SCRIPT_RUN_TIMEOUT_MS,
} from './shared/schedule-scripts.js'
import {
  assertValidEventSource,
  startEventSource,
  type RunningEventSource,
} from './event-sources.js'
import {
  EVENT_IDLE_AT_MS,
  EVENT_SOURCE_WORDS,
  isComputerEventSource,
  isEventIdle,
  outsideData,
  publicEventSource,
  type ComputerEventSource,
  type WatchEvent,
} from '@stella/contracts/schedule-triggers'
import type { StellaHostRunnerTarget } from '@stella/node-shared/lifecycle-targets.js'
import { chatFileStem } from '@stella/node-shared/storage/chat-files.js'
import type { RuntimeAutomationTurnResult } from '@stella/contracts/protocol'
import { onServerClockMove, savedAgeMs } from '@stella/contracts/server-clock'
import { SCHEDULES_MAX } from '@stella/contracts/backend/schedules'
import {
  SCHEDULE_THREAD_ID_MAX_CHARS,
  scheduledThreadFallbackNote,
  scheduledThreadMessage,
  type ScheduledThreadFire,
} from '@stella/contracts/schedule-thread'
import type {
  LocalCronJobCreateInput,
  LocalCronJobRecord,
  LocalCronOccurrence,
  LocalCronJobUpdatePatch,
  LocalCronPayload,
  LocalCronSchedule,
  LocalHeartbeatActiveHours,
  LocalHeartbeatConfigRecord,
  LocalHeartbeatUpsertInput,
  LocalSchedulerSnapshot,
  ScheduledConversationEvent,
} from '@stella/contracts/scheduling'
import {
  isAgentFollowUp, isSpentOneShot } from '@stella/contracts/scheduling'
import { scheduleModelArg } from '@stella/contracts/schedule-model'

const DEFAULT_HEARTBEAT_PROMPT =
  'Read the heartbeat checklist if provided. Follow it strictly. Do not infer or repeat old tasks from prior chats. If nothing needs attention, reply with just <no-reply/>: that sends nothing.'
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30 * 60 * 1000
const DUPLICATE_SUPPRESSION_MS = 24 * 60 * 60 * 1000
const MIN_HEARTBEAT_INTERVAL_MS = 60_000
const MAX_PREVIEW_CHARS = 800
const MAX_GENERATED_EVENTS_PER_CONVERSATION = 500
const MAX_TIMER_DELAY_MS = 5 * 60_000
const FLOATING_CRON_ZONE_CHECK_MS = 60_000
const FLOATING_CRON_NEAR_WINDOW_MS = 24 * 60 * 60_000
const WATCH_CHECK_CONCURRENCY = 4
const ACTIVE_HOURS_TIME_PATTERN = /^([01]\d|2[0-3]|24):([0-5]\d)$/
const STATE_VERSION = 1
const TURN_REPLIES_IN_CONVERSATION_SINCE_MS = Date.UTC(2026, 9, 11, 5)

const schedulerRuntime = ManagedRuntime.make(Layer.empty)

const STOP_JOIN_TIMEOUT_MS = 30_000

const OCCURRENCE_MAX_ATTEMPTS = 10
const OCCURRENCE_RETRY_BASE_MS = 5_000
const OCCURRENCE_RETRY_MAX_MS = 15 * 60_000
const retryDelayMs = (attempts: number) =>
  Math.min(OCCURRENCE_RETRY_MAX_MS, OCCURRENCE_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1))

/** One due sooner than this isn't moved to the account: it runs here first. */
const MOVE_CLEAR_MS = 2 * 60_000
/** How long one that may be in the account already waits for the account's answer before it runs here. */
const MOVE_ANSWER_MS = 30_000
/** How long one waits when the file that says whose chat it is in can't be read. */
const UNREAD_RETRY_MS = 30_000

const occurrenceRequestId = (jobId: string, key: number) => `schedule:${jobId}:${key}`

const WATCH_CHECKPOINTS_DIRNAME = 'local-scheduler-watch-checkpoints'
// Gives up waiting on a stopped host's script after this long (its process id may belong to something else by then).
const ORPHAN_CHECK_MAX_WAIT_MS = 10 * 60_000
const ORPHAN_CHECK_RECHECK_MS = 5_000
const LEGACY_WATCH_CHECK_DIRNAMES = ['local-scheduler-checks', 'local-scheduler-checkpoints']
const LEGACY_ATTEMPTS_DIRNAME = '.watch-checks'
const LEGACY_ATTEMPT_MARKER = '.stella-watch-check'

type WatchEscalation = NonNullable<LocalCronJobRecord['pendingEscalation']>

type WatchCheckpoint = {
  v: 2
  jobId: string
  scriptPath: string
  key: number
  pid: number
  startedAtMs: number
  existed: boolean
}

const readdirQuietly = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir)
  } catch {
    return []
  }
}

const rmdirIfEmpty = (dir: string) => {
  try {
    fs.rmdirSync(dir)
  } catch {
  }
}

/** Removes a folder Stella made; a link in it (a junction on Windows too) goes, never what it points at. */
const removeTreeNoFollow = (dir: string) => {
  const real = fs.realpathSync(dir)
  for (const name of fs.readdirSync(dir)) {
    const entry = path.join(dir, name)
    const stat = fs.lstatSync(entry)
    if (stat.isDirectory() && !stat.isSymbolicLink() && fs.realpathSync(entry) === path.join(real, name)) {
      removeTreeNoFollow(entry)
    } else {
      try {
        fs.unlinkSync(entry)
      } catch (error) {
        if (process.platform !== 'win32') throw error
        fs.rmdirSync(entry)
      }
    }
  }
  fs.rmdirSync(dir)
}

const isProcessAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}


const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error)

type LocalSchedulerState = {
  morningBrief?: { id: string; inputAt: number }
  version: number
  cronJobs: LocalCronJobRecord[]
  heartbeats: LocalHeartbeatConfigRecord[]
  generatedEvents: Record<string, ScheduledConversationEvent[]>
  /** Current verified owner. Ignore a saved value until the host confirms who is signed in. */
  account?: string | null
}

export type LocalSchedulerNotifier = (params: {
  title: string
  body: string
  conversationId: string
  source: 'cron' | 'heartbeat'
  refId: string
}) => void

type LocalSchedulerServiceOptions = {
  stellaDataDir: string
  stellaAppDir?: string
  runnerTarget: StellaHostRunnerTarget
  showNotification?: LocalSchedulerNotifier
  getScriptAuthEnv?: () => Promise<Record<string, string> | null>
}

const SCRIPT_AUTH_ENV_TIMEOUT_MS = 5_000

const resolveScriptAuthEnv = (
  getter: LocalSchedulerServiceOptions['getScriptAuthEnv'],
): Promise<Record<string, string> | null> =>
  getter
    ? schedulerRuntime.runPromise(
        Effect.tryPromise(() => getter()).pipe(
          Effect.timeoutOption(SCRIPT_AUTH_ENV_TIMEOUT_MS),
          Effect.map(Option.getOrNull),
          Effect.orElseSucceed(() => null),
        ),
      )
    : Promise.resolve(null)

type LocalSchedulerRunner = ReturnType<StellaHostRunnerTarget['getRunner']>

const ORPHAN_SCRIPT_MIN_AGE_MS = 7 * 24 * 60 * 60_000
const ORPHANED_SCRIPT_KEEP_MS = 30 * 24 * 60 * 60_000

const scriptPathsNamedIn = (value: unknown): Set<string> => {
  const found = new Set<string>()
  const visit = (node: unknown, depth: number) => {
    if (depth > 12 || !node || typeof node !== 'object') return
    for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
      if (key === 'scriptPath' && typeof child === 'string' && child) {
        found.add(path.resolve(child))
      } else {
        visit(child, depth + 1)
      }
    }
  }
  visit(value, 0)
  return found
}

const createEmptyState = (): LocalSchedulerState => ({
  version: STATE_VERSION,
  cronJobs: [],
  heartbeats: [],
  generatedEvents: {},
})

const EVENT_QUEUE_MAX = 100
const EVENTS_PER_RUN = 20
const EVENT_WAKES_PER_HOUR = 12
const EVENT_RETRY_AFTER_FAILURE_MS = 15 * 60_000
const EVENT_MAX_BYTES = 64 * 1024
const EVENT_FINDING_MAX_CHARS = 4_000
const EVENT_CURSOR_SAVE_MS = 1_000

const eventSourceOf = (job: Pick<LocalCronJobRecord, 'payload'>): ComputerEventSource | null =>
  job.payload.kind === 'watch' && job.payload.on && isComputerEventSource(job.payload.on)
    ? job.payload.on
    : null

const fitEvent = (event: WatchEvent): WatchEvent & { truncated?: true } => {
  if (Buffer.byteLength(JSON.stringify(event)) <= EVENT_MAX_BYTES) return event
  const raw = typeof event.data === 'string' ? event.data : (JSON.stringify(event.data) ?? '')
  return {
    ...event,
    data: Buffer.from(raw).subarray(0, EVENT_MAX_BYTES / 2).toString('utf8'),
    truncated: true,
  }
}

const renderLocalEvent = (on: ComputerEventSource, event: WatchEvent & { truncated?: true }): string => {
  const body = typeof event.data === 'string' ? event.data : (JSON.stringify(event.data, null, 2) ?? '')
  const from =
    on.source === 'command'
      ? `Output of ${on.command}`
      : on.source === 'file'
        ? `Change to ${on.path}`
        : on.source === 'stream'
          ? `Message from ${on.url}`
          : `${event.name ?? on.event ?? 'Notification'} from MCP server ${on.server}`
  return [
    `${from}, at ${new Date(event.receivedAt).toISOString()}`,
    body.length > EVENT_FINDING_MAX_CHARS ? `${body.slice(0, EVENT_FINDING_MAX_CHARS - 1)}…` : body,
    ...(event.truncated ? ['(The event was larger than Stella keeps; this is its start.)'] : []),
  ].join('\n')
}

const shownCronJob = (job: LocalCronJobRecord): LocalCronJobRecord => {
  const copy = cloneCronJob(job)
  delete copy.move
  delete copy.account
  delete copy.held
  delete copy.missed
  if (copy.payload.kind === 'watch' && copy.payload.on) {
    copy.payload.on = publicEventSource(copy.payload.on)
  } else if (copy.schedule.kind === 'cron') {
    const zone = copy.schedule.tz?.trim() || copy.zone || deviceTimeZone()
    if (zone) copy.zone = zone
  }
  return copy
}

const shownHeartbeat = (config: LocalHeartbeatConfigRecord): LocalHeartbeatConfigRecord => {
  const copy = cloneHeartbeat(config)
  delete copy.account
  delete copy.held
  return copy
}

type LocalEventSource = {
  key: string
  running: RunningEventSource
  queue: Array<{ seq: number; event: WatchEvent & { truncated?: true } }>
  seq: number
  cursors: Array<{ seq: number; cursor: string }>
  wakes: number[]
  /** Why it fails, while its watch is held. */
  untold?: string
}

const cloneCronJob = (job: LocalCronJobRecord): LocalCronJobRecord => ({
  ...job,
  schedule: { ...job.schedule },
  payload: { ...job.payload },
  ...(job.pendingEscalation
    ? { pendingEscalation: { ...job.pendingEscalation } }
    : {}),
  ...(job.occurrence ? { occurrence: { ...job.occurrence } } : {}),
})

const finiteNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

const normalizeOccurrence = (job: LocalCronJobRecord): LocalCronJobRecord => {
  const raw = job.occurrence as Record<string, unknown> | undefined
  delete job.occurrence
  const key = finiteNumber(raw?.key)
  const dueAtMs = finiteNumber(raw?.dueAtMs)
  if (raw && typeof raw === 'object' && key !== undefined && dueAtMs !== undefined) {
    const retryAtMs = finiteNumber(raw.retryAtMs)
    const zone = typeof raw.zone === 'string' && raw.zone.trim() ? raw.zone.trim() : undefined
    const timingRevision = finiteNumber(raw.timingRevision)
    job.occurrence = {
      key: Math.floor(key),
      dueAtMs,
      attempts: Math.max(0, Math.floor(finiteNumber(raw.attempts) ?? 0)),
      ...(retryAtMs !== undefined ? { retryAtMs } : {}),
      ...(zone ? { zone } : {}),
      ...(timingRevision !== undefined ? { timingRevision } : {}),
    }
  }
  if (finiteNumber(job.timingRevision) === undefined) delete job.timingRevision
  const lastKey = finiteNumber(job.lastOccurrenceKey)
  if (lastKey === undefined) delete job.lastOccurrenceKey
  if (job.pendingEscalation && !job.occurrence) {
    const legacyKey = Math.floor(job.pendingEscalation.atMs)
    job.occurrence = { key: legacyKey, dueAtMs: job.pendingEscalation.atMs, attempts: 0 }
  }
  if (job.occurrence) {
    job.lastOccurrenceKey = Math.max(job.lastOccurrenceKey ?? 0, job.occurrence.key)
  }
  return job
}

const dropLegacyWatchCheck = (job: LocalCronJobRecord): LocalCronJobRecord => {
  delete (job as { watchCheck?: unknown }).watchCheck
  return job
}

const cronDueAt = (job: LocalCronJobRecord) =>
  job.occurrence ? (job.occurrence.retryAtMs ?? job.occurrence.dueAtMs) : job.nextRunAtMs

const isPendingFloatingCron = (job: LocalCronJobRecord) =>
  job.enabled &&
  job.runningAtMs === undefined &&
  job.schedule.kind === 'cron' &&
  !job.schedule.tz?.trim() &&
  !isEventIdle(cronDueAt(job))

const payloadScriptPath = (payload: LocalCronPayload): string | null =>
  payload.kind === 'script' || payload.kind === 'watch'
    ? (payload.scriptPath ?? null)
    : null

const cloneHeartbeat = (
  config: LocalHeartbeatConfigRecord,
): LocalHeartbeatConfigRecord => ({
  ...config,
  ...(config.activeHours ? { activeHours: { ...config.activeHours } } : {}),
  ...(config.retry ? { retry: { ...config.retry } } : {}),
})

const normalizeHeartbeatRetry = (
  config: LocalHeartbeatConfigRecord,
): LocalHeartbeatConfigRecord => {
  const raw = config.retry as Record<string, unknown> | undefined
  delete config.retry
  const attempts = finiteNumber(raw?.attempts)
  const retryAtMs = finiteNumber(raw?.retryAtMs)
  if (attempts !== undefined && attempts > 0 && retryAtMs !== undefined) {
    config.retry = { attempts: Math.floor(attempts), retryAtMs }
  }
  return config
}

const cloneGeneratedEvent = (
  event: ScheduledConversationEvent,
): ScheduledConversationEvent => ({
  ...event,
  payload: { ...event.payload },
})

const scheduleNoteId = (jobId: string, what: 'run' | 'failed', atMs: number): string =>
  `local-${what}:${crypto.createHash('sha256').update(`${jobId}\0${atMs}`).digest('hex').slice(0, 40)}`

const truncatePreview = (value: string, maxChars = MAX_PREVIEW_CHARS) =>
  value.length > maxChars ? `${value.slice(0, maxChars)}...` : value

const scriptFailureText = (run: { timedOut: boolean; durationMs: number; exitCode: number; stderr: string }) => {
  const status = run.timedOut ? `script timed out after ${run.durationMs}ms` : `exit ${run.exitCode}`
  const stderr = run.stderr.trim()
  if (!stderr) return status
  return `${status}\n${clipRunError(stderr, MAX_PREVIEW_CHARS - status.length - 1)}`
}

const asTrimmedString = (value: unknown) =>
  typeof value === 'string' ? value.trim() : ''

const normalizeIntervalMs = (value?: number) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_HEARTBEAT_INTERVAL_MS
  }
  return Math.max(MIN_HEARTBEAT_INTERVAL_MS, Math.floor(value))
}

const ensureConversationId = (value: unknown) => {
  const conversationId = asTrimmedString(value)
  if (!conversationId) {
    throw new Error('conversationId is required.')
  }
  return conversationId
}

const ensureName = (value: unknown) => {
  const name = asTrimmedString(value)
  if (!name) {
    throw new Error('name is required.')
  }
  return name
}

const assertValidSchedule = (schedule: unknown): LocalCronSchedule => {
  if (!schedule || typeof schedule !== 'object') {
    throw new Error('schedule must be an object.')
  }
  const record = schedule as Record<string, unknown>
  const kind = asTrimmedString(record.kind)
  if (kind === 'at') {
    const atMs = Number(record.atMs)
    if (!Number.isFinite(atMs) || atMs <= 0) {
      throw new Error('schedule.kind="at" requires atMs (epoch ms).')
    }
    return { kind: 'at', atMs }
  }
  if (kind === 'every') {
    const everyMs = Number(record.everyMs)
    if (!Number.isFinite(everyMs) || everyMs <= 0) {
      throw new Error('schedule.kind="every" requires everyMs (> 0).')
    }
    const anchorRaw = record.anchorMs
    const anchorMs =
      typeof anchorRaw === 'number' && Number.isFinite(anchorRaw)
        ? anchorRaw
        : undefined
    return {
      kind: 'every',
      everyMs: Math.floor(everyMs),
      ...(anchorMs ? { anchorMs } : {}),
    }
  }
  if (kind === 'cron') {
    const expr = asTrimmedString(record.expr)
    if (!expr) {
      throw new Error('schedule.kind="cron" requires expr.')
    }
    const tz = asTrimmedString(record.tz)
    return { kind: 'cron', expr, ...(tz ? { tz } : {}) }
  }
  throw new Error('schedule.kind must be "at", "every", or "cron".')
}

const assertValidScriptPath = (value: unknown, scriptsDir: string): string => {
  const raw = asTrimmedString(value)
  if (!raw) {
    throw new Error('payload.kind="script" requires scriptPath.')
  }
  if (!path.isAbsolute(raw)) {
    throw new Error('payload.scriptPath must be absolute.')
  }
  const normalized = path.resolve(raw)
  const dir = path.resolve(scriptsDir)
  const rel = path.relative(dir, normalized)
  if (rel.startsWith('..') || path.isAbsolute(rel) || rel.length === 0) {
    throw new Error(
      `payload.scriptPath must live inside ${dir} (got ${normalized}).`,
    )
  }
  return normalized
}

const assertValidPayload = (
  payload: unknown,
  scriptsDir: string,
): LocalCronPayload => {
  if (!payload || typeof payload !== 'object') {
    throw new Error('payload must be an object.')
  }
  const record = payload as Record<string, unknown>
  const kind = asTrimmedString(record.kind)

  if (kind === 'notify') {
    const text = asTrimmedString(record.text)
    if (!text) {
      throw new Error('payload.kind="notify" requires text.')
    }
    return { kind: 'notify', text }
  }
  if (kind === 'task') {
    const prompt = asTrimmedString(record.prompt)
    if (!prompt) {
      throw new Error('payload.kind="task" requires prompt.')
    }
    const threadId = normalizeThreadId(record.threadId)
    const model = scheduleModelArg(record.model)
    return {
      kind: 'task',
      prompt,
      ...(record.route === 'agent' ? { route: 'agent' as const } : {}),
      ...(threadId ? { threadId } : {}),
      ...(model ? { model } : {}),
    }
  }
  if (kind === 'watch') {
    const on = record.on === undefined || record.on === null ? undefined : assertValidEventSource(record.on)
    const scriptPath =
      on && !asTrimmedString(record.scriptPath)
        ? undefined
        : assertValidScriptPath(record.scriptPath, scriptsDir)
    const instructions = asTrimmedString(record.instructions)
    const threadId = normalizeThreadId(record.threadId)
    const model = scheduleModelArg(record.model)
    return {
      kind: 'watch',
      ...(scriptPath ? { scriptPath } : {}),
      ...(on ? { on } : {}),
      ...(instructions ? { instructions } : {}),
      ...(record.route === 'agent' ? { route: 'agent' as const } : {}),
      ...(threadId ? { threadId } : {}),
      ...(model ? { model } : {}),
      ...(record.once === true ? { once: true } : {}),
    }
  }
  if (kind === 'script') {
    const scriptPath = assertValidScriptPath(record.scriptPath, scriptsDir)
    return { kind: 'script', scriptPath }
  }
  if (kind === 'agent') {
    const prompt = asTrimmedString(record.prompt)
    if (!prompt) {
      throw new Error('payload.kind="agent" requires prompt.')
    }
    const agentType = asTrimmedString(record.agentType) || undefined
    return {
      kind: 'agent',
      prompt,
      ...(agentType ? { agentType } : {}),
    }
  }
  throw new Error(
    'payload.kind must be "notify", "task", "watch", "script", or "agent".',
  )
}

const normalizeThreadId = (value: unknown): string | undefined => {
  const threadId = asTrimmedString(value)
  if (!threadId) return undefined
  if (threadId.length > SCHEDULE_THREAD_ID_MAX_CHARS) {
    throw new Error('threadId is too long.')
  }
  return threadId
}

const floatingZone = (schedule: LocalCronSchedule): string | undefined =>
  schedule.kind === 'cron' && !schedule.tz?.trim() ? (deviceTimeZone() ?? undefined) : undefined

const computeOptionalNextRunAtMs = (
  schedule: LocalCronSchedule,
  afterMs: number,
  zone: string | undefined = floatingZone(schedule),
): number | null => {
  if (schedule.kind === 'at') {
    return schedule.atMs > afterMs ? schedule.atMs : afterMs
  }
  if (schedule.kind === 'every') {
    const everyMs = Math.max(1, Math.floor(schedule.everyMs))
    const anchor = Math.max(0, Math.floor(schedule.anchorMs ?? afterMs))
    if (afterMs < anchor) {
      return anchor
    }
    return anchor + (Math.floor((afterMs - anchor) / everyMs) + 1) * everyMs
  }

  const timezone = schedule.tz?.trim() || zone
  const cron = new Cron(schedule.expr, { timezone, catch: false })
  return nextCronRunAfter(cron, afterMs, timezone)
}

const computeNextRunAtMs = (
  schedule: LocalCronSchedule,
  afterMs: number,
  zone: string | undefined = floatingZone(schedule),
) => {
  const next = computeOptionalNextRunAtMs(schedule, afterMs, zone)
  if (next === null) {
    throw new Error('Unable to compute next run for cron expression.')
  }
  return next
}

const HOUR_MS = 60 * 60_000
const PREVIOUS_RUN_WINDOWS_MS = [2 * HOUR_MS, 26 * HOUR_MS, 8 * 24 * HOUR_MS, 32 * 24 * HOUR_MS]
const PREVIOUS_RUN_MAX_STEPS = 400

const previousCronRun = (schedule: Extract<LocalCronSchedule, { kind: 'cron' }>, beforeMs: number, zone: string) => {
  const cron = new Cron(schedule.expr, { timezone: zone, catch: false })
  for (const windowMs of PREVIOUS_RUN_WINDOWS_MS) {
    let at = nextCronRunAfter(cron, beforeMs - windowMs - 1, zone)
    if (at === null || at >= beforeMs) continue
    for (let step = 0; step < PREVIOUS_RUN_MAX_STEPS; step += 1) {
      const next = nextCronRunAfter(cron, at, zone)
      if (next === null || next >= beforeMs) break
      at = next
    }
    return at
  }
  return null
}

const sameCivilTime = (atMs: number, plannedIn: string, zone: string) =>
  plannedIn === zone ? atMs : instantOfWallClock(wallClockOf(atMs, plannedIn), zone)

const civilRunIn = (
  schedule: Extract<LocalCronSchedule, { kind: 'cron' }>,
  atMs: number,
  plannedIn: string | undefined,
  zone: string,
): number | null => {
  if (plannedIn) {
    if (computeOptionalNextRunAtMs(schedule, atMs - 1, plannedIn) !== atMs) return atMs
    return computeOptionalNextRunAtMs(schedule, sameCivilTime(atMs, plannedIn, zone) - 1, zone)
  }
  const next = computeOptionalNextRunAtMs(schedule, atMs - 1, zone)
  if (next === atMs) return atMs
  const previous = previousCronRun(schedule, atMs, zone)
  if (next === null) return previous
  return previous !== null && atMs - previous < next - atMs ? previous : next
}

const planNextRun = (job: LocalCronJobRecord, afterMs: number) => {
  if (eventSourceOf(job)) {
    job.nextRunAtMs = EVENT_IDLE_AT_MS
    delete job.zone
    return
  }
  const zone = floatingZone(job.schedule)
  job.nextRunAtMs = computeNextRunAtMs(job.schedule, afterMs, zone)
  if (zone) job.zone = zone
  else delete job.zone
}

const planNextRunAfterCompletion = (job: LocalCronJobRecord, afterMs: number): boolean => {
  if (eventSourceOf(job)) {
    job.nextRunAtMs = EVENT_IDLE_AT_MS
    delete job.zone
    return true
  }
  const zone = floatingZone(job.schedule)
  const next = computeOptionalNextRunAtMs(job.schedule, afterMs, zone)
  if (next === null) {
    job.enabled = false
    delete job.zone
    return false
  }
  job.nextRunAtMs = next
  if (zone) job.zone = zone
  else delete job.zone
  return true
}

const resolveHeartbeatPrompt = (params: {
  prompt?: string
  checklist?: string
}) => {
  const base = asTrimmedString(params.prompt) || DEFAULT_HEARTBEAT_PROMPT
  const checklist = asTrimmedString(params.checklist)
  if (!checklist) {
    return base
  }
  return `${base}\n\nHeartbeat checklist:\n${checklist}`
}

const buildTaskFirePrompt = (name: string, intent: string) =>
  `Scheduled task "${name}" fired. Carry out the stored intent below now — answer directly or spawn agents as you normally would. Your final reply is delivered to the user as an assistant message and a native notification, so make it a concise user-facing report of what happened.

Stored intent:
${intent}`

const buildWatchChangePrompt = (
  name: string,
  details: string,
  instructions: string | undefined,
  once: boolean,
  listening = false,
) =>
  `Watch "${name}" detected a change. Raw change details from its check script:

${details}

${instructions ? `When it was set up, the user asked: ${instructions}\n${once ? 'It has done its job and stops checking now.' : listening ? 'It keeps listening for its next event.' : 'It keeps checking on its schedule.'}\nHandle the finding as they asked: tell them, ask them, or act.` : 'Tell the user what changed, and act on it only if the watch clearly implies an action.'} Your final reply is delivered as an assistant message and a native notification — keep it concise and user-facing.`

const buildWatchAgentPrompt = (
  name: string,
  details: string,
  instructions: string,
) =>
  `${instructions}

A watch ("${name}") just found what the user was waiting for:
${details}

The user approved this when they set the watch up, so go ahead now, then report what you did.`

const buildWatchFailurePrompt = (
  name: string,
  jobId: string,
  scriptPath: string,
  details: string,
) =>
  `Watch "${name}" (${jobId}) FAILED to run its check (sensor error — NOT a detected change):

${details}

The deterministic check script lives at ${scriptPath} (baseline state sidecar: ${scriptPath}.state.json). Repair the sensor: investigate the target source, then replace its check by updating this watch with a new script, which runs once before it is saved. If the watch is no longer viable, say so and remove it. Your final reply is delivered as an assistant message and a native notification — keep it concise and user-facing.`

const isHeartbeatContentEffectivelyEmpty = (
  content: string | undefined,
): boolean => {
  if (content === undefined) {
    return false
  }

  const lines = content.split('\n')
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) {
      continue
    }
    if (/^#+(\s|$)/.test(trimmed)) {
      continue
    }
    if (/^[-*+]\s*(\[[\sXx]?\]\s*)?$/.test(trimmed)) {
      continue
    }
    return false
  }
  return true
}

const normalizeActiveHours = (
  value: unknown,
): LocalHeartbeatActiveHours | undefined => {
  if (value === undefined || value === null) {
    return undefined
  }
  if (!value || typeof value !== 'object') {
    throw new Error('activeHours must be an object.')
  }
  const record = value as Record<string, unknown>
  const start = asTrimmedString(record.start)
  const end = asTrimmedString(record.end)
  if (!start || !end) {
    throw new Error('activeHours.start and activeHours.end are required.')
  }
  const timezone = asTrimmedString(record.timezone)
  return {
    start,
    end,
    ...(timezone ? { timezone } : {}),
  }
}

const resolveActiveHoursTimezone = (raw?: string) => {
  const trimmed = raw?.trim()
  if (!trimmed || trimmed === 'local' || trimmed === 'user') {
    return Intl.DateTimeFormat().resolvedOptions().timeZone
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed }).format(new Date())
    return trimmed
  } catch {
    return Intl.DateTimeFormat().resolvedOptions().timeZone
  }
}

const parseActiveHoursTime = (
  opts: { allow24: boolean },
  raw?: string,
): number | null => {
  if (!raw || !ACTIVE_HOURS_TIME_PATTERN.test(raw)) {
    return null
  }
  const [hourStr, minuteStr] = raw.split(':')
  const hour = Number(hourStr)
  const minute = Number(minuteStr)
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) {
    return null
  }
  if (hour === 24) {
    if (!opts.allow24 || minute !== 0) {
      return null
    }
    return 24 * 60
  }
  return hour * 60 + minute
}

const resolveMinutesInTimeZone = (
  nowMs: number,
  timeZone: string,
): number | null => {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(nowMs))
    const map: Record<string, string> = {}
    for (const part of parts) {
      if (part.type !== 'literal') {
        map[part.type] = part.value
      }
    }
    const hour = Number(map.hour)
    const minute = Number(map.minute)
    if (!Number.isFinite(hour) || !Number.isFinite(minute)) {
      return null
    }
    return hour * 60 + minute
  } catch {
    return null
  }
}

const isWithinActiveHours = (
  active: LocalHeartbeatActiveHours | undefined,
  nowMs: number,
) => {
  if (!active) {
    return true
  }
  const startMin = parseActiveHoursTime({ allow24: false }, active.start)
  const endMin = parseActiveHoursTime({ allow24: true }, active.end)
  if (startMin === null || endMin === null) {
    return true
  }
  if (startMin === endMin) {
    return true
  }
  const currentMin = resolveMinutesInTimeZone(
    nowMs,
    resolveActiveHoursTimezone(active.timezone),
  )
  if (currentMin === null) {
    return true
  }
  if (endMin > startMin) {
    return currentMin >= startMin && currentMin < endMin
  }
  return currentMin >= startMin || currentMin < endMin
}

const nextActiveHoursStartMs = (
  active: LocalHeartbeatActiveHours | undefined,
  nowMs: number,
  fallbackIntervalMs: number,
): number => {
  const fallback = nowMs + fallbackIntervalMs
  if (!active) return fallback
  const startMin = parseActiveHoursTime({ allow24: false }, active.start)
  const endMin = parseActiveHoursTime({ allow24: true }, active.end)
  if (startMin === null || endMin === null || startMin === endMin) return fallback
  const tz = resolveActiveHoursTimezone(active.timezone)
  const wall = wallClockOf(nowMs, tz)
  const startHour = Math.floor(startMin / 60)
  const startMinute = startMin % 60
  const baseUtcDay = Date.UTC(wall.year, wall.month, wall.day)
  for (let dayOffset = 0; dayOffset <= 2; dayOffset += 1) {
    const day = new Date(baseUtcDay + dayOffset * 24 * 60 * 60_000)
    const candidate = instantOfWallClock(
      {
        year: day.getUTCFullYear(),
        month: day.getUTCMonth(),
        day: day.getUTCDate(),
        hour: startHour,
        minute: startMinute,
        second: 0,
        millisecond: 0,
      },
      tz,
    )
    if (candidate > nowMs && isWithinActiveHours(active, candidate)) {
      return Math.max(fallback, candidate)
    }
  }
  return fallback
}

const sortByUpdatedDesc = <T extends { updatedAt: number; createdAt: number }>(
  rows: T[],
) =>
  [...rows].sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) {
      return b.updatedAt - a.updatedAt
    }
    return b.createdAt - a.createdAt
  })

const scheduledConversationEventSchema = z.object({
  _id: z.string(),
  conversationId: z.string(),
  timestamp: z.number(),
  type: z.literal('assistant_message'),
  payload: z.record(z.string(), z.unknown()),
})

const isScheduledConversationEvent = (
  value: unknown,
): value is ScheduledConversationEvent =>
  scheduledConversationEventSchema.safeParse(value).success

const cronJobRecordShapeSchema = z.object({
  id: z.string(),
  enabled: z.boolean(),
  nextRunAtMs: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
})

const buildCronJobRecordValidator =
  (scriptsDir: string) =>
  (value: unknown): value is LocalCronJobRecord => {
    if (!value || typeof value !== 'object') {
      return false
    }
    try {
      const record = value as Record<string, unknown>
      assertValidSchedule(record.schedule)
      assertValidPayload(record.payload, scriptsDir)
      ensureConversationId(record.conversationId)
      ensureName(record.name)
      return cronJobRecordShapeSchema.safeParse(value).success
    } catch {
      return false
    }
  }

const heartbeatRecordSchema = z.object({
  id: z.string(),
  conversationId: z.string().refine((entry) => entry.trim().length > 0),
  enabled: z.boolean(),
  intervalMs: z.number(),
  nextRunAtMs: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
})

const isHeartbeatRecord = (
  value: unknown,
): value is LocalHeartbeatConfigRecord =>
  heartbeatRecordSchema.safeParse(value).success

const sanitizeState = (
  value: unknown,
  scriptsDir: string,
): LocalSchedulerState => {
  if (!value || typeof value !== 'object') {
    return createEmptyState()
  }
  const isCronJobRecord = buildCronJobRecordValidator(scriptsDir)
  const record = value as Record<string, unknown>
  const cronJobs = Array.isArray(record.cronJobs)
    ? record.cronJobs.filter(isCronJobRecord).map(cloneCronJob).map(normalizeOccurrence).map(dropLegacyWatchCheck)
    : []
  const heartbeats = Array.isArray(record.heartbeats)
    ? record.heartbeats.filter(isHeartbeatRecord).map(cloneHeartbeat).map(normalizeHeartbeatRetry)
    : []
  const generatedEventsRecord =
    record.generatedEvents && typeof record.generatedEvents === 'object'
      ? (record.generatedEvents as Record<string, unknown>)
      : {}
  const generatedEvents: Record<string, ScheduledConversationEvent[]> = {}
  const watchIds = new Set(
    cronJobs.filter((job) => job.payload.kind === 'watch').map((job) => job.id),
  )
  const isCopyOfTurnReply = (event: ScheduledConversationEvent) => {
    if (event.timestamp < TURN_REPLIES_IN_CONVERSATION_SINCE_MS) return false
    const payload = event.payload
    return (
      payload.source === 'heartbeat' ||
      (typeof payload.cronJobId === 'string' && watchIds.has(payload.cronJobId))
    )
  }

  for (const [conversationId, events] of Object.entries(
    generatedEventsRecord,
  )) {
    if (!Array.isArray(events)) {
      continue
    }
    const validEvents = events
      .filter(isScheduledConversationEvent)
      .filter((event) => !isCopyOfTurnReply(event))
      .map(cloneGeneratedEvent)
    if (validEvents.length > 0) {
      generatedEvents[conversationId] = validEvents.slice(
        -MAX_GENERATED_EVENTS_PER_CONVERSATION,
      )
    }
  }

  return {
    version: STATE_VERSION,
    ...(record.morningBrief && typeof record.morningBrief === 'object' &&
      'id' in record.morningBrief && typeof record.morningBrief.id === 'string' &&
      'inputAt' in record.morningBrief && typeof record.morningBrief.inputAt === 'number'
      ? { morningBrief: { id: record.morningBrief.id, inputAt: record.morningBrief.inputAt } } : {}),
    cronJobs,
    heartbeats,
    generatedEvents,
    ...(typeof record.account === 'string' || record.account === null ? { account: record.account } : {}),
  }
}

export class LocalSchedulerService {
  private readonly statePath: string
  private readonly scriptsDir: string
  private readonly listeners = new Set<() => void>()
  private state = createEmptyState()
  private serviceScope: Scope.Closeable | null = null
  private timerFiber: Fiber.Fiber<void, unknown> | null = null
  private notifyTimerFiber: Fiber.Fiber<void, unknown> | null = null
  private tickFiber: Fiber.Fiber<void, unknown> | null = null
  private started = false
  private tickInFlight = false
  private recheckAfterTick = false
  private dirEnsured = false
  private unsubscribeClockMove: (() => void) | null = null
  private scriptsNamedInFile: Set<string> | null = null
  private readonly eventSources = new Map<string, LocalEventSource>()
  private cursorSaveFiber: Fiber.Fiber<void, unknown> | null = null
  private damage: {
    damagedCopy: string | null
    from: 'file' | 'last-good' | null
    conversationIds: string[]
  } | null = null

  constructor(private readonly options: LocalSchedulerServiceOptions) {
    this.statePath = path.join(options.stellaDataDir, 'local-scheduler.json')
    this.scriptsDir = scheduleScriptsDir(options.stellaDataDir)
  }

  getScheduleScriptsDir(): string {
    return this.scriptsDir
  }

  start() {
    if (this.started) {
      return
    }
    this.started = true
    this.serviceScope = Scope.makeUnsafe()
    this.state = this.readState()
    // A previous sign-in on disk is not evidence of who started this session.
    this.state.account = undefined
    if (!fs.existsSync(this.statePath) || this.damage) {
      this.persistState()
    }
    if (this.clearRecoveredRunningFlags()) {
      this.persistState()
    }
    if (this.settleHeld()) this.persistState()
    try {
      this.sweepWatchCheckpoints()
    } catch (error) {
      console.warn('[local-scheduler] could not sweep watch checkpoints', error)
    }
    for (const job of this.state.cronJobs) if (job.move?.asked) this.waitForAccount(job)
    this.reportDamage()
    this.collectOrphanScripts()
    this.syncEventSources()
    const now = Date.now()
    this.followZoneChange(now)
    this.rescheduleAfterClockChange(now)
    this.unsubscribeClockMove = onServerClockMove(() => {
      this.wake()
    })
    this.scheduleNextTick()
  }

  sleepState(): { busy: boolean; liveEventSources: number; wakeAt: number | null; zoneSensitive: boolean } {
    const now = Date.now()
    this.followZoneChange(now)
    const busy =
      this.tickInFlight ||
      this.state.cronJobs.some((job) => job.runningAtMs !== undefined) ||
      this.state.heartbeats.some((config) => config.runningAtMs !== undefined)
    return {
      busy,
      liveEventSources: this.eventSources.size,
      wakeAt: this.getNextDueAt(),
      zoneSensitive: this.state.cronJobs.some(isPendingFloatingCron),
    }
  }

  wake() {
    if (!this.started) return
    if (this.tickInFlight) {
      this.recheckAfterTick = true
      const now = Date.now()
      this.followZoneChange(now)
      this.rescheduleAfterClockChange(now)
      this.drainDueNotifications(now)
      this.scheduleNextNotifyWhileBusy()
      return
    }
    this.scheduleNextTick(0)
  }

  stop() {
    this.started = false
    this.recheckAfterTick = false
    this.unsubscribeClockMove?.()
    this.unsubscribeClockMove = null
    this.syncEventSources()
    this.cursorSaveFiber = null
    const scope = this.serviceScope
    this.serviceScope = null
    this.timerFiber = null
    this.notifyTimerFiber = null
    const inFlightTick = this.tickFiber
    if (!scope) {
      return
    }
    void schedulerRuntime
      .runPromise(
        Effect.gen(function* () {
          if (inFlightTick) {
            yield* Fiber.await(inFlightTick).pipe(
              Effect.timeout(STOP_JOIN_TIMEOUT_MS),
              Effect.ignore,
            )
          }
          yield* Scope.close(scope, Exit.failCause(Cause.interrupt()))
        }),
      )
      .catch(() => undefined)
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Ownership is independent of the chat: another person may now be using the same local chat.
   * Jobs made signed out, with no owner, keep the computer's existing behavior. */
  private canAccess(entry: { account?: string }): boolean {
    const caller = currentWorkAccount()
    return (caller === undefined || caller === this.state.account) &&
      (entry.account === undefined || entry.account === this.state.account)
  }

  private ownerForNewSchedule(): string | undefined {
    if (this.state.account === undefined || !this.canAccess({})) throw new OtherAccountError()
    return this.state.account ?? undefined
  }

  getSnapshot(): LocalSchedulerSnapshot {
    return {
      cronJobs: sortByUpdatedDesc(this.state.cronJobs.filter((entry) => this.canAccess(entry))).map(shownCronJob),
      heartbeats: sortByUpdatedDesc(this.state.heartbeats.filter((entry) => this.canAccess(entry))).map(shownHeartbeat),
    }
  }

  /** A partial list is not proof that a task lost its last wake source. */
  hasHeldWakers(threadId?: string): boolean {
    return this.state.cronJobs.some((job) => job.held && job.enabled &&
      (job.payload.kind === 'task' || job.payload.kind === 'watch') && job.payload.threadId &&
      (!threadId || job.payload.threadId === threadId))
  }

  listCronJobs() {
    return this.getSnapshot().cronJobs
  }

  listHeartbeats() {
    return this.getSnapshot().heartbeats
  }

  getHeartbeatConfig(conversationId: string) {
    const match = this.state.heartbeats.find(
      (config) => config.conversationId === conversationId,
    )
    return match && this.canAccess(match) ? shownHeartbeat(match) : null
  }

  /** This computer only. Once the chat moves, its account owns setup and any dismissal there. */
  noteMorningBriefInput(conversationId: string) {
    if (!MORNING_BRIEF_FOR_EVERYONE || this.state.account !== null || !this.canAccess({})) return
    const now = Date.now()
    const brief = this.state.morningBrief
    if (brief) {
      if (!this.state.cronJobs.some(job => job.id === brief.id && job.conversationId === conversationId)) return
      brief.inputAt = now
      this.persistState()
      return
    }
    if (this.state.cronJobs.some(job => this.canAccess(job) && job.name.toLowerCase() === MORNING_BRIEF_NAME.toLowerCase())) return
    const job = this.addCronJob({
      name: MORNING_BRIEF_NAME, conversationId, schedule: MORNING_BRIEF_TIME,
      payload: { kind: 'task', prompt: MORNING_BRIEF_INTENT },
    })
    this.state.morningBrief = { id: job.id, inputAt: now }
    this.persistState()
  }

  addCronJob(input: LocalCronJobCreateInput) {
    const now = Date.now()
    const conversationId = ensureConversationId(input.conversationId)
    const name = ensureName(input.name)
    const payload = assertValidPayload(input.payload, this.scriptsDir)
    const schedule: LocalCronSchedule = eventSourceOf({ payload })
      ? { kind: 'at', atMs: now }
      : assertValidSchedule(input.schedule)
    const enabled = input.enabled !== false
    const live = this.state.cronJobs.filter((entry) => !isSpentOneShot(entry)).length
    if (live >= SCHEDULES_MAX) {
      throw new Error(`You already have ${SCHEDULES_MAX} schedules on this computer. Remove one before adding another.`)
    }

    const account = this.ownerForNewSchedule()
    const job: LocalCronJobRecord = {
      id: `cron:${crypto.randomUUID()}`,
      conversationId,
      ...(account !== undefined ? { account } : {}),
      name,
      ...(asTrimmedString(input.description)
        ? { description: asTrimmedString(input.description) }
        : {}),
      enabled,
      schedule,
      payload,
      ...(typeof input.deliver === 'boolean' ? { deliver: input.deliver } : {}),
      ...(typeof input.deleteAfterRun === 'boolean'
        ? { deleteAfterRun: input.deleteAfterRun }
        : {}),
      ...(normalizeThreadId(input.createdByThreadId)
        ? { createdByThreadId: normalizeThreadId(input.createdByThreadId) }
        : {}),
      nextRunAtMs: now,
      createdAt: now,
      updatedAt: now,
    }
    planNextRun(job, now)
    this.state.cronJobs.push(job)
    this.afterMutation()
    return shownCronJob(job)
  }

  updateCronJob(jobId: string, patch: LocalCronJobUpdatePatch) {
    const job = this.state.cronJobs.find((entry) => entry.id === jobId)
    if (!job || !this.canAccess(job)) return null
    const spentBefore = isSpentOneShot(job) ? structuredClone(job) : null

    const nextPayload =
      patch.payload !== undefined
        ? assertValidPayload(patch.payload, this.scriptsDir)
        : job.payload
    const heldSource = eventSourceOf(job)
    if (
      heldSource &&
      nextPayload.kind === 'watch' &&
      nextPayload.on &&
      JSON.stringify(nextPayload.on) === JSON.stringify(publicEventSource(heldSource))
    ) {
      nextPayload.on = heldSource
    }
    const onEvents = eventSourceOf({ payload: nextPayload }) !== null
    if (Boolean(heldSource) !== onEvents) {
      throw new Error(
        heldSource
          ? 'This watch runs on events: change its source with on, or remove it and add one on a schedule.'
          : 'This watch runs on a schedule: remove it and add one with on to run it on events.',
      )
    }
    if (onEvents && patch.schedule !== undefined && JSON.stringify(patch.schedule) !== JSON.stringify(job.schedule)) {
      throw new Error('This watch runs on events, not a schedule: change its source with on.')
    }
    const nextSchedule =
      patch.schedule !== undefined && !onEvents
        ? assertValidSchedule(patch.schedule)
        : job.schedule

    const now = Date.now()
    const priorScriptPath = payloadScriptPath(job.payload)
    const inFlight = job.runningAtMs !== undefined
    const timelineChanged = JSON.stringify(nextSchedule) !== JSON.stringify(job.schedule)
    const resumed = patch.enabled === true && !job.enabled
    const payloadChanged = patch.payload !== undefined && JSON.stringify(nextPayload) !== JSON.stringify(job.payload)
    if (!inFlight) this.settleWatchCheckpointQuietly(job)
    if (job.move?.asked) job.move.asked.changed = true
    job.name = patch.name !== undefined ? ensureName(patch.name) : job.name
    job.conversationId =
      patch.conversationId !== undefined
        ? ensureConversationId(patch.conversationId)
        : job.conversationId
    job.schedule = nextSchedule
    job.payload = nextPayload
    if (patch.description !== undefined) {
      const description = asTrimmedString(patch.description)
      job.description = description || undefined
    }
    if (patch.enabled !== undefined) {
      job.enabled = Boolean(patch.enabled)
    }
    if (patch.deliver !== undefined) {
      job.deliver = patch.deliver
    }
    if (patch.deleteAfterRun !== undefined) {
      job.deleteAfterRun = patch.deleteAfterRun
    }
    if (nextPayload.kind !== 'watch') {
      job.pendingEscalation = undefined
    }
    const dropped =
      !inFlight && job.occurrence && !job.pendingEscalation && (timelineChanged || payloadChanged)
        ? job.occurrence
        : undefined
    if (dropped) job.occurrence = undefined
    if (timelineChanged) job.timingRevision = (job.timingRevision ?? 0) + 1
    if (timelineChanged || resumed) {
      planNextRun(job, now)
    } else if (dropped) {
      planNextRun(job, Math.max(now, dropped.dueAtMs))
    }
    if (onEvents && JSON.stringify(eventSourceOf(job)) !== JSON.stringify(heldSource)) {
      job.eventCursor = undefined
      job.missed = undefined
    }
    job.updatedAt = now
    if (
      spentBefore &&
      !isSpentOneShot(job) &&
      this.state.cronJobs.filter((entry) => entry !== job && !isSpentOneShot(entry)).length >= SCHEDULES_MAX
    ) {
      this.state.cronJobs[this.state.cronJobs.indexOf(job)] = spentBefore
      throw new Error(`You already have ${SCHEDULES_MAX} schedules on this computer. Remove one before running this one again.`)
    }

    if (
      priorScriptPath &&
      payloadScriptPath(nextPayload) !== priorScriptPath &&
      !this.isScriptPathReferenced(priorScriptPath, job.id)
    ) {
      this.removeScriptFile(priorScriptPath)
    }

    this.afterMutation()
    return shownCronJob(job)
  }

  removeCronJob(jobId: string) {
    const index = this.state.cronJobs.findIndex((entry) => entry.id === jobId)
    if (index < 0 || !this.canAccess(this.state.cronJobs[index]!)) return false
    const removed = this.state.cronJobs[index]
    this.state.cronJobs.splice(index, 1)
    const removedScript = payloadScriptPath(removed.payload)
    this.dropWatchCheckpoint(removed.id)
    if (
      removedScript &&
      !this.isScriptPathReferenced(removedScript, removed.id)
    ) {
      this.removeScriptFile(removedScript)
    }
    this.afterMutation()
    return true
  }

  /** These chats are gone from this computer: what already came in them goes from here too, never a schedule still to run. */
  forgetReminders(conversationIds: readonly string[]) {
    for (const id of conversationIds) {
      const kept = this.state.generatedEvents[id]?.filter((event) => !this.canReadEvent(event))
      if (kept?.length) this.state.generatedEvents[id] = kept
      else delete this.state.generatedEvents[id]
    }
    this.state.cronJobs = this.state.cronJobs.filter((job) => !(this.canAccess(job) && isSpentOneShot(job) && conversationIds.includes(job.conversationId)))
    this.afterMutation()
    this.keepLastGood(this.state)
  }

  private readonly heldUntil = new Map<string, number>()

  private waitForAccount(job: LocalCronJobRecord) {
    this.heldUntil.set(job.id, Date.now() + MOVE_ANSWER_MS)
  }

  private dueAt(job: LocalCronJobRecord) {
    if (job.held) return EVENT_IDLE_AT_MS
    return Math.max(cronDueAt(job), this.heldUntil.get(job.id) ?? 0)
  }

  /** null: signed out. undefined: waiting for the first confirmed identity. */
  setAccount(account: string | null | undefined) {
    const known = this.state.account === account
    this.state.account = account
    if (this.settleHeld() || !known) this.afterMutation()
    for (const job of this.state.cronJobs) {
      const untold = job.held ? undefined : this.eventSources.get(job.id)?.untold
      if (untold !== undefined) this.noteSourceHealth(job.id, untold)
    }
  }

  /**
   * Whose chat each schedule reports to, from what the account said about the chat, and whether it waits for them. Noted
   * here too, as that can be forgotten. One made in a chat only on this computer is the account's whose work made it;
   * otherwise that chat, like one never answered for, is nobody's. Until it was
   * said once who is signed in, all that are somebody's wait.
   */
  private settleHeld(): boolean {
    // Empty when it isn't there. Null when it can't be read right now, which says nothing.
    const read = (...name: string[]): string | null => {
      try {
        return fs.readFileSync(path.join(path.dirname(this.statePath), 'agent', ...name), 'utf-8') || null
      } catch (error) {
        return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? '' : null
      }
    }
    let owners: Record<string, { owner?: unknown } | undefined> | null | undefined
    const ownerOf = (conversationId: string): string | null => {
      if (owners === undefined) {
        const text = read('owners.json')
        try {
          const value: unknown = text === null ? null : JSON.parse(text || '{}')
          owners = value && typeof value === 'object' && !Array.isArray(value) ? (value as NonNullable<typeof owners>) : null
        } catch {
          owners = null
        }
      }
      const owner = owners?.[conversationId]?.owner
      return owners && (typeof owner === 'string' ? owner : '')
    }
    let named: Map<string, string> | null | undefined
    const workOf = (conversationId: string): string | null => {
      if (named === undefined) {
        // The list of active chats names the account while the chat's own file couldn't be written.
        const text = read('active.json')
        try {
          const value: unknown = text === null ? null : JSON.parse(text || '[]')
          named = Array.isArray(value)
            ? new Map(value.flatMap((entry) => (typeof entry?.id === 'string' && typeof entry.account === 'string' ? [[entry.id, entry.account]] : [])))
            : null
        } catch {
          named = null
        }
      }
      return named && (named.get(conversationId) ?? read('local-work', chatFileStem(conversationId)))
    }
    let changed = false
    for (const entry of [...this.state.cronJobs, ...this.state.heartbeats]) {
      let waitsFor: string | null | undefined = entry.account
      if (waitsFor === undefined) {
        const local = entry.conversationId.startsWith('local_')
        waitsFor = local ? workOf(entry.conversationId) : ownerOf(entry.conversationId)
        if (waitsFor === null) {
          // It stays as it is, and doesn't run before the file could be read again.
          this.heldUntil.set(entry.id, Date.now() + UNREAD_RETRY_MS)
          continue
        }
        if (!local && waitsFor) {
          entry.account = waitsFor
          changed = true
        }
      }
      const held = (Boolean(waitsFor) && waitsFor !== this.state.account)
      if (held === (entry.held === true)) continue
      if (held) entry.held = true
      else delete entry.held
      changed = true
    }
    return changed
  }

  private anyHeld() {
    return [...this.state.cronJobs, ...this.state.heartbeats].some((entry) => entry.held)
  }

  /** The chats kept on this computer that a schedule reports to, or did before it was to move. */
  chatsWithSchedules(): string[] {
    const jobs = this.state.cronJobs.filter((job) => this.canAccess(job) && !isSpentOneShot(job))
    return [...new Set(jobs.map((job) => job.move?.from ?? job.conversationId).filter((id) => id.startsWith('local_')))]
  }

  /**
   * The chats in `copied` went to the account, and what their schedules find goes to the account's chat from here on.
   * Reminders and tasks move there too; watches run on something on this computer and stay, as do paused ones, which
   * the account could only take running. One that belongs to a task of the old chat stays with it.
   */
  followCopiedChats(copied: Record<string, string>, account: string): string[] {
    if (account !== this.state.account) return []
    const brief = this.state.cronJobs.find(job => job.id === this.state.morningBrief?.id)
    if (brief && copied[brief.conversationId]) this.removeCronJob(brief.id)
    let changed = false
    for (const job of this.state.cronJobs) {
      if (!this.canAccess(job)) continue
      const to = copied[job.conversationId]
      const { payload } = job
      if (!to || isSpentOneShot(job) || ((payload.kind === 'task' || payload.kind === 'watch') && payload.threadId)) continue
      if (job.enabled && job.deliver !== false && (payload.kind === 'notify' || payload.kind === 'task')) {
        job.move = { from: job.conversationId, to }
      }
      job.conversationId = to
      job.account = account
      changed = true
    }
    if (changed) this.afterMutation()
    return this.state.cronJobs
      .filter((job) => this.canAccess(job) && job.move && job.enabled && copied[job.move.from] === job.move.to)
      .map((job) => job.id)
  }

  /** What to ask the account for, noted before it is sent. Null while it's running or about to. */
  startMove(jobId: string, argsOf: (job: LocalCronJobRecord) => Record<string, unknown>) {
    const job = this.state.cronJobs.find((entry) => entry.id === jobId)
    if (!job?.move || !this.canAccess(job) || job.runningAtMs !== undefined) return null
    const earlier = job.move.asked
    if (!earlier && (job.occurrence || job.nextRunAtMs < Date.now() + MOVE_CLEAR_MS)) return null
    this.waitForAccount(job)
    const asked = earlier ?? { atMs: Date.now(), args: argsOf(job) }
    job.move.asked = asked
    this.persistState()
    return { asked, again: earlier !== undefined, updatedAt: job.updatedAt }
  }

  /**
   * `made`: the account has it, since before this was asked or only now. The one here goes; a run missed before the
   * account had it still happens here, once. False when it was changed or removed here meanwhile: then the account's goes.
   */
  endMove(jobId: string, answer: { made: 'before' | 'now'; again: boolean; updatedAt: number } | 'refused' | 'unknown'): boolean {
    const job = this.state.cronJobs.find((entry) => entry.id === jobId)
    // A late reply must not remove the held job or issue a compensating delete as a different account.
    if (job && !this.canAccess(job)) return true
    this.heldUntil.delete(jobId)
    if (answer === 'unknown' || answer === 'refused') {
      if (answer === 'refused' && job?.move) delete job.move.asked
      this.afterMutation()
      return true
    }
    if (!job?.move || job.move.asked?.changed || job.updatedAt !== answer.updatedAt) {
      if (job?.move) delete job.move.asked
      this.afterMutation()
      return false
    }
    if (answer.again && answer.made === 'now' && job.schedule.kind !== 'at' && cronDueAt(job) <= Date.now()) {
      job.schedule = { kind: 'at', atMs: job.nextRunAtMs }
      job.deleteAfterRun = true
      delete job.move
      this.afterMutation()
      return true
    }
    return this.removeCronJob(jobId)
  }

  runCronJob(jobId: string) {
    const job = this.state.cronJobs.find((entry) => entry.id === jobId)
    if (!job || !this.canAccess(job)) return null
    const now = Date.now()
    if (job.occurrence) {
      if (job.runningAtMs === undefined) {
        job.occurrence.retryAtMs = now
      }
    } else {
      job.nextRunAtMs = now
    }
    job.updatedAt = now
    this.afterMutation(0)
    return shownCronJob(job)
  }

  upsertHeartbeat(input: LocalHeartbeatUpsertInput) {
    const conversationId = ensureConversationId(input.conversationId)
    const now = Date.now()
    const intervalMs = normalizeIntervalMs(input.intervalMs)
    const activeHours =
      input.activeHours !== undefined
        ? normalizeActiveHours(input.activeHours)
        : undefined
    const prompt =
      input.prompt !== undefined
        ? asTrimmedString(input.prompt) || undefined
        : undefined
    const checklist =
      input.checklist !== undefined
        ? asTrimmedString(input.checklist) || undefined
        : undefined
    const targetDeviceId =
      input.targetDeviceId !== undefined
        ? asTrimmedString(input.targetDeviceId) || undefined
        : undefined
    const agentType =
      input.agentType !== undefined
        ? asTrimmedString(input.agentType) || undefined
        : undefined
    const ackMaxChars =
      typeof input.ackMaxChars === 'number' &&
      Number.isFinite(input.ackMaxChars)
        ? Math.max(0, Math.floor(input.ackMaxChars))
        : undefined

    const existing = this.state.heartbeats.find(
      (entry) => entry.conversationId === conversationId,
    )
    if (existing) {
      if (!this.canAccess(existing)) throw new OtherAccountError()
      existing.enabled =
        input.enabled !== undefined ? Boolean(input.enabled) : existing.enabled
      existing.intervalMs = intervalMs
      if (input.prompt !== undefined) {
        existing.prompt = prompt
      }
      if (input.checklist !== undefined) {
        existing.checklist = checklist
      }
      if (input.ackMaxChars !== undefined) {
        existing.ackMaxChars = ackMaxChars
      }
      if (input.deliver !== undefined) {
        existing.deliver = input.deliver
      }
      if (input.agentType !== undefined) {
        existing.agentType = agentType
      }
      if (input.activeHours !== undefined) {
        existing.activeHours = activeHours
      }
      if (input.targetDeviceId !== undefined) {
        existing.targetDeviceId = targetDeviceId
      }
      existing.runningAtMs = undefined
      delete existing.retry
      existing.nextRunAtMs = now + intervalMs
      existing.updatedAt = now
      this.afterMutation()
      return shownHeartbeat(existing)
    }

    const record: LocalHeartbeatConfigRecord = {
      account: this.ownerForNewSchedule(),
      id: `heartbeat:${crypto.randomUUID()}`,
      conversationId,
      enabled: input.enabled !== false,
      intervalMs,
      ...(prompt ? { prompt } : {}),
      ...(checklist ? { checklist } : {}),
      ...(ackMaxChars !== undefined ? { ackMaxChars } : {}),
      ...(input.deliver !== undefined ? { deliver: input.deliver } : {}),
      ...(agentType ? { agentType } : {}),
      ...(activeHours ? { activeHours } : {}),
      ...(targetDeviceId ? { targetDeviceId } : {}),
      nextRunAtMs: now + intervalMs,
      createdAt: now,
      updatedAt: now,
    }
    this.state.heartbeats.push(record)
    this.afterMutation()
    return shownHeartbeat(record)
  }

  runHeartbeat(conversationId: string) {
    const config = this.state.heartbeats.find(
      (entry) => entry.conversationId === conversationId,
    )
    if (!config || !this.canAccess(config)) return null
    config.nextRunAtMs = Date.now()
    config.updatedAt = Date.now()
    delete config.retry
    this.afterMutation(0)
    return shownHeartbeat(config)
  }

  private canReadEvent(event: ScheduledConversationEvent): boolean {
    const id = event.payload.cronJobId
    const account = event.account ?? (typeof id === 'string' ? this.state.cronJobs.find((job) => job.id === id)?.account : undefined)
    return this.canAccess({ account })
  }

  listConversationEvents(conversationId: string, maxItems = 200) {
    const events = (this.state.generatedEvents[conversationId] ?? [])
      .filter((event) => this.canReadEvent(event))
      .map(({ account: _owner, ...event }) => event)
    const normalizedMax = Math.max(1, maxItems)
    if (events.length <= normalizedMax) {
      return events.map(cloneGeneratedEvent)
    }
    return events.slice(events.length - normalizedMax).map(cloneGeneratedEvent)
  }

  private get lastGoodPath() {
    return `${this.statePath}.last-good`
  }

  private readState(): LocalSchedulerState {
    this.damage = null
    this.scriptsNamedInFile = null
    let read
    try {
      read = readPrivateJsonFileSync(this.statePath, 'local-scheduler.json')
    } catch (error) {
      console.error('[local-scheduler] Could not read local-scheduler.json:', error)
      return createEmptyState()
    }
    if (read.kind === 'missing') return createEmptyState()
    if (read.kind === 'ok') {
      this.keepLastGood(read.value)
      this.scriptsNamedInFile = scriptPathsNamedIn(read.value)
      return sanitizeState(read.value, this.scriptsDir)
    }
    let from: 'file' | 'last-good' | null = null
    let state = createEmptyState()
    if (read.recovered !== undefined) {
      state = sanitizeState(read.recovered, this.scriptsDir)
      from = 'file'
    } else {
      try {
        const lastGood = readPrivateJsonFileSync(this.lastGoodPath, 'local-scheduler.json.last-good')
        if (lastGood.kind === 'ok') {
          state = sanitizeState(lastGood.value, this.scriptsDir)
          from = 'last-good'
        }
      } catch {
      }
    }
    const conversationIds = new Set(state.cronJobs.map((job) => job.conversationId))
    if (read.damagedCopy) {
      try {
        const raw = fs.readFileSync(read.damagedCopy, 'utf-8')
        for (const match of raw.matchAll(/"conversationId"\s*:\s*"([^"\\]{1,200})"/g)) {
          conversationIds.add(match[1]!)
        }
      } catch {
      }
    }
    this.damage = { damagedCopy: read.damagedCopy, from, conversationIds: [...conversationIds] }
    console.error(
      `[local-scheduler] local-scheduler.json was damaged; ${
        from ? `recovered ${state.cronJobs.length} schedule(s) from ${from === 'file' ? 'the file' : 'the last good copy'}` : 'no schedules could be recovered'
      }.`,
    )
    return state
  }

  private keepLastGood(value: unknown) {
    try {
      // Not what a held watch saw: it goes once it was told, and this copy is only made again at the next start.
      const body = JSON.stringify(value, function (this: object, key, kept: unknown) {
        return key === 'missed' && 'nextRunAtMs' in this ? undefined : kept
      })
      const current = fs.existsSync(this.lastGoodPath) ? fs.readFileSync(this.lastGoodPath, 'utf-8') : null
      if (current !== body) writePrivateFileSync(this.lastGoodPath, body)
    } catch (error) {
      console.warn('[local-scheduler] Could not keep a last-good copy of local-scheduler.json:', error)
    }
  }

  private reportDamage() {
    const damage = this.damage
    if (!damage) return
    const names = this.state.cronJobs.map((job) => job.name?.trim() || job.id)
    const kept = damage.damagedCopy ? ` The damaged file is kept at ${damage.damagedCopy}.` : ''
    const text = damage.from
      ? `[Schedules recovered] This computer's schedules file (local-scheduler.json) was damaged. ${
          names.length
        } schedule(s) came back from ${
          damage.from === 'file' ? 'the file itself' : 'the copy kept at the last start, so changes made since then are missing'
        }${names.length ? `: ${names.join(', ')}` : ''}. Check the schedule list that nothing is missing and recreate anything that is.${kept}`
      : `[Schedules lost] This computer's schedules file (local-scheduler.json) was damaged and none of its schedules could be recovered. Recreate them; the user may need to say which they had.${kept}`
    for (const conversationId of damage.conversationIds) {
      this.appendGeneratedAssistantMessage(conversationId, { text, source: 'cron' })
    }
    this.fireOsNotification({
      title: damage.from ? 'Schedules recovered' : 'Schedules lost',
      body: damage.from
        ? `This computer's schedules file was damaged; ${names.length} schedule(s) came back.`
        : "This computer's schedules file was damaged and its schedules could not be recovered.",
      conversationId: damage.conversationIds[0] ?? '',
      source: 'cron',
      refId: 'local-scheduler-damage',
    })
    this.persistState()
    this.emitChange()
  }

  private collectOrphanScripts() {
    const named = this.scriptsNamedInFile
    if (!named) return
    let entries: string[]
    try {
      entries = fs.readdirSync(this.scriptsDir)
    } catch {
      return
    }
    const referenced = new Set<string>(named)
    for (const job of this.state.cronJobs) {
      const scriptPath = payloadScriptPath(job.payload)
      if (scriptPath) {
        referenced.add(path.resolve(scriptPath))
      }
    }
    const now = Date.now()
    const orphanedDir = path.join(this.scriptsDir, '.orphaned')
    for (const entry of entries) {
      if (!entry.endsWith('.ts') && !entry.endsWith('.state.json')) {
        continue
      }
      const abs = path.resolve(this.scriptsDir, entry)
      const owners = entry.endsWith('.state.json')
        ? [abs.replace(/\.state\.json$/u, ''), abs.replace(/\.state\.json$/u, '.ts')]
        : [abs]
      if (owners.some((owner) => referenced.has(owner))) {
        continue
      }
      try {
        if (now - fs.statSync(abs).mtimeMs < ORPHAN_SCRIPT_MIN_AGE_MS) continue
        fs.mkdirSync(orphanedDir, { recursive: true })
        const kept = path.join(orphanedDir, entry)
        fs.renameSync(abs, kept)
        fs.utimesSync(kept, new Date(now), new Date(now))
      } catch {
      }
    }
    try {
      for (const entry of fs.readdirSync(orphanedDir)) {
        const abs = path.join(orphanedDir, entry)
        if (now - fs.statSync(abs).mtimeMs > ORPHANED_SCRIPT_KEEP_MS) {
          fs.rmSync(abs, { force: true })
        }
      }
    } catch {
    }
  }

  private isScriptPathReferenced(scriptPath: string, exceptJobId?: string) {
    const target = path.resolve(scriptPath)
    return this.state.cronJobs.some((job) => {
      if (job.id === exceptJobId) return false
      const jobScript = payloadScriptPath(job.payload)
      return jobScript !== null && path.resolve(jobScript) === target
    })
  }

  private removeScriptFile(scriptPath: string) {
    try {
      fs.rmSync(scriptPath, { force: true })
    } catch {
    }
    try {
      fs.rmSync(`${scriptPath}.state.json`, { force: true })
    } catch {
    }
  }

  private watchCheckpointPath(jobId: string) {
    const name = crypto.createHash('sha256').update(jobId).digest('hex').slice(0, 40)
    return path.join(this.options.stellaDataDir, WATCH_CHECKPOINTS_DIRNAME, name)
  }

  private writeWatchCheckpoint(checkpoint: WatchCheckpoint, baseline?: Buffer | null) {
    const base = this.watchCheckpointPath(checkpoint.jobId)
    if (baseline) writePrivateFileSync(`${base}.state`, baseline)
    writePrivateFileSync(`${base}.json`, JSON.stringify(checkpoint))
  }

  private readWatchCheckpoint(jobId: string): WatchCheckpoint | null {
    const raw = readFileIfPresent(`${this.watchCheckpointPath(jobId)}.json`)
    if (!raw) return null
    try {
      const value = JSON.parse(raw.toString('utf-8')) as Partial<WatchCheckpoint>
      if (
        value?.v === 2 &&
        value.jobId === jobId &&
        typeof value.scriptPath === 'string' &&
        typeof value.existed === 'boolean' &&
        [value.key, value.pid, value.startedAtMs].every((n) => finiteNumber(n) !== undefined)
      ) {
        return value as WatchCheckpoint
      }
    } catch {
    }
    console.warn('[local-scheduler] dropping a damaged watch checkpoint', jobId)
    return null
  }

  private dropWatchCheckpoint(jobId: string) {
    const base = this.watchCheckpointPath(jobId)
    try {
      fs.rmSync(`${base}.json`, { force: true })
      fs.rmSync(`${base}.state`, { force: true })
    } catch (error) {
      console.warn('[local-scheduler] could not remove a watch checkpoint', jobId, error)
    }
  }

  private settleWatchCheckpoint(job: LocalCronJobRecord): boolean {
    const checkpoint = this.readWatchCheckpoint(job.id)
    if (checkpoint) {
      const now = Date.now()
      const sinceBoot = now - os.uptime() * 1000
      const mayRun =
        checkpoint.pid === 0
          ? now - checkpoint.startedAtMs < SCRIPT_RUN_TIMEOUT_MS * 2
          : checkpoint.pid !== process.pid && isProcessAlive(checkpoint.pid)
      if (checkpoint.startedAtMs > sinceBoot && now - checkpoint.startedAtMs < ORPHAN_CHECK_MAX_WAIT_MS && mayRun) {
        return false
      }
      const recorded = job.occurrence?.key !== checkpoint.key || job.pendingEscalation !== undefined
      if (!recorded && payloadScriptPath(job.payload) === checkpoint.scriptPath) {
        const baselinePath = scriptBaselinePath(checkpoint.scriptPath)
        const saved = checkpoint.existed ? readFileIfPresent(`${this.watchCheckpointPath(job.id)}.state`) : null
        if (checkpoint.existed && !saved) throw new Error("The copy of the watch's baseline is missing.")
        if (saved) writePrivateFileSync(baselinePath, saved)
        else fs.rmSync(baselinePath, { force: true })
      }
    }
    this.dropWatchCheckpoint(job.id)
    return true
  }

  private settleWatchCheckpointQuietly(job: LocalCronJobRecord) {
    try {
      this.settleWatchCheckpoint(job)
    } catch (error) {
      console.warn('[local-scheduler] could not settle a watch check', job.id, error)
    }
  }

  private sweepWatchCheckpoints() {
    const kept = new Set(this.state.cronJobs.map((job) => path.basename(this.watchCheckpointPath(job.id))))
    const dir = path.join(this.options.stellaDataDir, WATCH_CHECKPOINTS_DIRNAME)
    for (const entry of readdirQuietly(dir)) {
      if (!kept.has(entry.replace(/\.(json|state)$/u, ''))) fs.rmSync(path.join(dir, entry), { force: true })
    }
    for (const name of LEGACY_WATCH_CHECK_DIRNAMES) {
      fs.rmSync(path.join(this.options.stellaDataDir, name), { recursive: true, force: true })
    }
    const roots = new Set([path.join(this.scriptsDir, LEGACY_ATTEMPTS_DIRNAME)])
    for (const job of this.state.cronJobs) {
      const scriptPath = payloadScriptPath(job.payload)
      if (scriptPath) roots.add(path.join(path.dirname(scriptPath), LEGACY_ATTEMPTS_DIRNAME))
    }
    for (const root of roots) {
      for (const jobDir of readdirQuietly(root)) {
        for (const attempt of readdirQuietly(path.join(root, jobDir))) {
          const attemptDir = path.join(root, jobDir, attempt)
          try {
            const marker = path.join(attemptDir, LEGACY_ATTEMPT_MARKER)
            const named = fs.lstatSync(marker).isFile() && JSON.parse(fs.readFileSync(marker, 'utf-8'))
            if (named?.stella === 'watch-check' && named.id === attempt) removeTreeNoFollow(attemptDir)
          } catch {
          }
        }
        rmdirIfEmpty(path.join(root, jobDir))
      }
      rmdirIfEmpty(root)
    }
  }

  private persistState() {
    if (!this.dirEnsured) {
      const dir = path.dirname(this.statePath)
      if (!fs.existsSync(dir)) {
        ensurePrivateDirSync(dir)
      }
      this.dirEnsured = true
    }
    try {
      writePrivateFileSync(this.statePath, JSON.stringify(this.state))
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        ensurePrivateDirSync(path.dirname(this.statePath))
        writePrivateFileSync(this.statePath, JSON.stringify(this.state))
        return
      }
      throw error
    }
  }

  private emitChange(options?: { syncSources?: boolean }) {
    if (options?.syncSources) {
      this.syncEventSources()
    }
    for (const listener of this.listeners) {
      listener()
    }
  }

  private syncEventSources() {
    const wanted = new Map<string, { job: LocalCronJobRecord; on: ComputerEventSource }>()
    if (this.started) {
      for (const job of this.state.cronJobs) {
        const on = job.enabled ? eventSourceOf(job) : null
        // Another account is signed in: what runs or reads something here is its own account's work, and starts again
        // once that is back, as after a restart. A stream from the web goes on.
        if (on && on.source !== 'stream' && job.held && this.state.account) continue
        if (on) wanted.set(job.id, { job, on })
      }
    }
    for (const [jobId, source] of this.eventSources) {
      const want = wanted.get(jobId)
      if (want && JSON.stringify(want.on) === source.key) {
        wanted.delete(jobId)
        continue
      }
      this.eventSources.delete(jobId)
      void source.running.stop().catch((error: unknown) => {
        console.warn('[local-scheduler] an event source did not stop cleanly', jobId, error)
      })
    }
    for (const [jobId, { job, on }] of wanted) {
      const source: LocalEventSource = {
        key: JSON.stringify(on),
        running: { stop: async () => undefined },
        queue: (job.missed ?? []).map((event, index) => ({ seq: index + 1, event })),
        seq: job.missed?.length ?? 0,
        cursors: [],
        wakes: [],
      }
      this.eventSources.set(jobId, source)
      if (job.missed && isEventIdle(job.nextRunAtMs)) job.nextRunAtMs = Date.now()
      const mine = () => this.eventSources.get(jobId) === source
      try {
        source.running = startEventSource(
          on,
          {
            onEvent: (event) => {
              if (mine()) this.takeEvent(jobId, source, event)
            },
            onError: (message) => {
              if (mine()) this.noteSourceHealth(jobId, message)
            },
            onReady: () => {
              if (mine()) this.noteSourceHealth(jobId, null)
            },
            onCursor: (cursor) => {
              if (mine()) source.cursors.push({ seq: source.seq, cursor })
              if (mine() && source.queue.length === 0) this.saveEventCursor(jobId, source)
            },
          },
          {
            ...(job.eventCursor ? { cursor: job.eventCursor } : {}),
            stellaAppDir: this.options.stellaAppDir ?? '',
          },
        )
      } catch (error) {
        this.noteSourceHealth(jobId, errorText(error))
      }
    }
  }

  private takeEvent(jobId: string, source: LocalEventSource, event: WatchEvent) {
    const job = this.state.cronJobs.find((entry) => entry.id === jobId)
    if (!job || !job.enabled) return
    source.seq += 1
    source.queue.push({ seq: source.seq, event: fitEvent(event) })
    if (source.queue.length > EVENT_QUEUE_MAX) source.queue.splice(0, source.queue.length - EVENT_QUEUE_MAX)
    // One that resumes from its cursor gets them again by itself.
    if (job.held && source.cursors.length === 0 && job.eventCursor === undefined) {
      job.missed = source.queue.slice(-EVENTS_PER_RUN).map((item) => item.event)
      this.saveSoon()
    }
    if (job.runningAtMs !== undefined || job.occurrence || !isEventIdle(job.nextRunAtMs)) return
    job.nextRunAtMs = Date.now()
    this.scheduleNextTick(0)
  }

  private saveEventCursor(jobId: string, source: LocalEventSource) {
    const handledSeq = source.queue[0] ? source.queue[0].seq - 1 : source.seq
    let cursor: string | undefined
    while (source.cursors[0] && source.cursors[0].seq <= handledSeq) cursor = source.cursors.shift()!.cursor
    const job = this.state.cronJobs.find((entry) => entry.id === jobId)
    if (cursor === undefined || !job || job.eventCursor === cursor) return
    job.eventCursor = cursor
    this.saveSoon()
  }

  private saveSoon() {
    if (this.cursorSaveFiber || !this.serviceScope) return
    this.cursorSaveFiber = schedulerRuntime.runSync(
      Effect.forkIn(
        Effect.sleep(EVENT_CURSOR_SAVE_MS).pipe(
          Effect.andThen(
            Effect.sync(() => {
              this.cursorSaveFiber = null
              if (!this.started) return
              try {
                this.persistState()
              } catch (error) {
                console.warn('[local-scheduler] could not save an event watch\'s place', error)
              }
            }),
          ),
        ),
        this.serviceScope,
        { startImmediately: true },
      ),
    )
  }

  private noteSourceHealth(jobId: string, message: string | null) {
    const job = this.state.cronJobs.find((entry) => entry.id === jobId)
    if (!job) return
    const source = this.eventSources.get(jobId)
    if (source) source.untold = undefined
    if (job.held && message !== null) {
      // The source says it once. Told when the person is back, if it still fails then.
      if (source) source.untold = message
      return
    }
    const failing = job.lastStatus === 'sensor-error'
    if (message === null) {
      if (!failing) return
      job.lastStatus = 'listening'
      job.lastError = undefined
    } else {
      job.lastStatus = 'sensor-error'
      job.lastError = truncatePreview(message)
      const runner = this.options.runnerTarget.getRunner()
      const on = eventSourceOf(job)
      if (!failing && runner && (runner.tellStella || runner.messageAgent) && on) {
        const told = Date.now()
        void this.tellOwner(
          job,
          runner,
          scheduleNoteId(job.id, 'failed', told),
          [
              `[Watch "${job.name?.trim() || job.id}" on ${os.hostname().trim() || 'a computer'} can't hear its source] (${job.id})`,
              `Its ${EVENT_SOURCE_WORDS[on.source]} is failing: ${message.trim()}`,
              'It keeps trying by itself and picks up when the source is back. Nobody else was told.',
            ].join('\n'),
        )
          .catch((error: unknown) => {
            console.warn('[local-scheduler] telling Stella of a failing event source failed', job.id, error)
          })
      }
    }
    job.updatedAt = Date.now()
    try {
      this.persistState()
    } catch {
    }
    for (const listener of this.listeners) listener()
  }

  private afterMutation(overrideDelayMs?: number) {
    this.settleHeld()
    this.persistState()
    this.emitChange({ syncSources: true })
    this.scheduleNextTick(overrideDelayMs)
  }

  private clearRecoveredRunningFlags() {
    let changed = false
    for (const job of this.state.cronJobs) {
      if (job.runningAtMs !== undefined) {
        job.runningAtMs = undefined
        changed = true
      }
    }
    for (const config of this.state.heartbeats) {
      if (config.runningAtMs !== undefined) {
        config.runningAtMs = undefined
        changed = true
      }
    }
    return changed
  }

  private maxTimerDelayMs(now: number): number {
    for (const job of this.state.cronJobs) {
      if (isPendingFloatingCron(job) && cronDueAt(job) - now <= FLOATING_CRON_NEAR_WINDOW_MS) {
        return FLOATING_CRON_ZONE_CHECK_MS
      }
    }
    return MAX_TIMER_DELAY_MS
  }

  private scheduleNextTick(overrideDelayMs?: number) {
    const previous = this.timerFiber
    this.timerFiber = null
    if (previous) {
      schedulerRuntime.runFork(Fiber.interrupt(previous))
    }
    if (!this.started || !this.serviceScope) {
      return
    }
    if (this.tickInFlight) {
      this.scheduleNextNotifyWhileBusy()
      return
    }

    let delayMs = overrideDelayMs
    if (delayMs === undefined) {
      // One that waits is looked at again now and then: what it waits for can end without anyone saying so.
      const dueAt = this.getNextDueAt() ?? (this.anyHeld() ? EVENT_IDLE_AT_MS : null)
      if (dueAt === null) {
        return
      }
      const now = Date.now()
      delayMs = Math.max(0, Math.min(dueAt - now, this.maxTimerDelayMs(now)))
    }

    const fiber: Fiber.Fiber<void, unknown> = schedulerRuntime.runSync(
      Effect.forkIn(
        Effect.sleep(Math.max(0, delayMs)).pipe(
          Effect.flatMap(() =>
            Effect.suspend(() => {
              if (this.timerFiber !== fiber) {
                return Effect.void
              }
              this.timerFiber = null
              this.tickFiber = fiber
              return this.runDueItemsEffect().pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    if (this.tickFiber === fiber) {
                      this.tickFiber = null
                    }
                  }),
                ),
              )
            }),
          ),
        ),
        this.serviceScope,
        { startImmediately: true },
      ),
    )
    this.timerFiber = fiber
  }

  private cancelNotifyTimer() {
    const previous = this.notifyTimerFiber
    this.notifyTimerFiber = null
    if (previous) {
      schedulerRuntime.runFork(Fiber.interrupt(previous))
    }
  }

  private getNextNotifyDueAt(): number | null {
    let nextDueAt: number | null = null
    for (const job of this.state.cronJobs) {
      if (!job.enabled || job.runningAtMs !== undefined || job.payload.kind !== 'notify') {
        continue
      }
      const dueAt = this.dueAt(job)
      if (nextDueAt === null || dueAt < nextDueAt) {
        nextDueAt = dueAt
      }
    }
    return nextDueAt
  }

  private getNextRunnerFreeDueAt(): number | null {
    let nextDueAt: number | null = null
    for (const job of this.state.cronJobs) {
      if (!job.enabled || job.runningAtMs !== undefined || this.cronRequiresRunner(job)) {
        continue
      }
      const dueAt = this.dueAt(job)
      if (isEventIdle(dueAt)) continue
      if (nextDueAt === null || dueAt < nextDueAt) {
        nextDueAt = dueAt
      }
    }
    return nextDueAt
  }

  private runnerBackoffDelayMs(): number {
    const now = Date.now()
    const nextRunnerFree = this.getNextRunnerFreeDueAt()
    if (nextRunnerFree !== null && nextRunnerFree < now + 5_000) {
      return Math.max(0, nextRunnerFree - now)
    }
    return 5_000
  }

  private scheduleNextNotifyWhileBusy() {
    this.cancelNotifyTimer()
    if (!this.started || !this.serviceScope || !this.tickInFlight) {
      return
    }
    const dueAt = this.getNextNotifyDueAt()
    if (dueAt === null) return
    const now = Date.now()
    const delayMs = Math.max(0, Math.min(dueAt - now, this.maxTimerDelayMs(now)))
    const fiber: Fiber.Fiber<void, unknown> = schedulerRuntime.runSync(
      Effect.forkIn(
        Effect.sleep(delayMs).pipe(
          Effect.andThen(
            Effect.sync(() => {
              if (this.notifyTimerFiber !== fiber) return
              this.notifyTimerFiber = null
              if (!this.started || !this.tickInFlight) return
              const fireNow = Date.now()
              this.followZoneChange(fireNow)
              this.rescheduleAfterClockChange(fireNow)
              this.drainDueNotifications(fireNow)
              this.scheduleNextNotifyWhileBusy()
            }),
          ),
        ),
        this.serviceScope,
        { startImmediately: true },
      ),
    )
    this.notifyTimerFiber = fiber
  }

  private getNextDueAt(): number | null {
    let nextDueAt: number | null = null
    for (const job of this.state.cronJobs) {
      if (!job.enabled || job.runningAtMs !== undefined) {
        continue
      }
      const dueAt = this.dueAt(job)
      if (isEventIdle(dueAt)) continue
      if (nextDueAt === null || dueAt < nextDueAt) {
        nextDueAt = dueAt
      }
    }
    for (const config of this.state.heartbeats) {
      if (!config.enabled || config.runningAtMs !== undefined) {
        continue
      }
      const dueAt = this.heartbeatDueAt(config)
      if (nextDueAt === null || dueAt < nextDueAt) {
        nextDueAt = dueAt
      }
    }
    return nextDueAt
  }

  private heartbeatDueAt(config: LocalHeartbeatConfigRecord) {
    if (config.held) return EVENT_IDLE_AT_MS
    return Math.max(config.retry?.retryAtMs ?? config.nextRunAtMs, this.heldUntil.get(config.id) ?? 0)
  }

  private followZoneChange(now: number) {
    let hasFloatingCron = false
    for (const job of this.state.cronJobs) {
      if (job.schedule.kind === 'cron' && !job.schedule.tz?.trim()) {
        hasFloatingCron = true
        break
      }
    }
    if (!hasFloatingCron) return
    const zone = deviceTimeZone()
    if (!zone) return
    let moved = false
    for (const job of this.state.cronJobs) {
      const schedule = job.schedule
      if (schedule.kind !== 'cron' || schedule.tz?.trim() || job.zone === zone) continue
      const plannedIn = job.zone
      job.zone = zone
      moved = true
      if (job.runningAtMs !== undefined || job.occurrence) {
        if (job.occurrence && !job.occurrence.zone && plannedIn) job.occurrence.zone = plannedIn
        continue
      }
      if (!job.enabled) continue
      const movedNext = civilRunIn(schedule, job.nextRunAtMs, plannedIn, zone)
      if (movedNext === null) {
        job.enabled = false
        delete job.zone
      } else {
        job.nextRunAtMs = movedNext
      }
      job.updatedAt = now
    }
    if (!moved) return
    this.persistState()
    this.emitChange()
  }

  private rescheduleAfterClockChange(now: number) {
    let changed = false
    for (const job of this.state.cronJobs) {
      const retryAtMs = job.occurrence?.retryAtMs
      if (retryAtMs !== undefined && retryAtMs > now + OCCURRENCE_RETRY_MAX_MS) {
        job.occurrence!.retryAtMs = now
        changed = true
      }
      if (
        job.enabled &&
        job.runningAtMs === undefined &&
        job.nextRunAtMs > now &&
        !isEventIdle(job.nextRunAtMs) &&
        !Number.isFinite(savedAgeMs(job.updatedAt, now))
      ) {
        planNextRunAfterCompletion(job, now)
        job.updatedAt = now
        changed = true
      }
    }
    for (const config of this.state.heartbeats) {
      if (config.retry && config.retry.retryAtMs > now + OCCURRENCE_RETRY_MAX_MS) {
        config.retry.retryAtMs = now
        changed = true
      }
      if (
        config.enabled &&
        config.runningAtMs === undefined &&
        config.nextRunAtMs > now &&
        !Number.isFinite(savedAgeMs(config.updatedAt, now))
      ) {
        config.nextRunAtMs = now + normalizeIntervalMs(config.intervalMs)
        config.updatedAt = now
        changed = true
      }
    }
    if (!changed) return
    this.persistState()
    this.emitChange()
  }

  private getNextDueItem(
    now: number,
    allowRunnerItems = true,
  ):
    | { kind: 'cron'; record: LocalCronJobRecord }
    | { kind: 'heartbeat'; record: LocalHeartbeatConfigRecord }
    | null {
    let bestCron: LocalCronJobRecord | null = null
    let bestCronDue = Infinity
    for (const job of this.state.cronJobs) {
      if (!job.enabled || job.runningAtMs !== undefined) continue
      const dueAt = this.dueAt(job)
      if (dueAt > now) continue
      if (!allowRunnerItems && this.cronRequiresRunner(job)) continue
      if (dueAt < bestCronDue) {
        bestCron = job
        bestCronDue = dueAt
      }
    }

    let bestHeartbeat: LocalHeartbeatConfigRecord | null = null
    let bestHeartbeatDue = Infinity
    if (allowRunnerItems) {
      for (const config of this.state.heartbeats) {
        if (!config.enabled || config.runningAtMs !== undefined) continue
        const dueAt = this.heartbeatDueAt(config)
        if (dueAt > now) continue
        if (dueAt < bestHeartbeatDue) {
          bestHeartbeat = config
          bestHeartbeatDue = dueAt
        }
      }
    }

    if (!bestCron && !bestHeartbeat) return null
    if (!bestHeartbeat) return { kind: 'cron', record: bestCron! }
    if (!bestCron) return { kind: 'heartbeat', record: bestHeartbeat }
    return bestCronDue <= bestHeartbeatDue
      ? { kind: 'cron', record: bestCron }
      : { kind: 'heartbeat', record: bestHeartbeat }
  }

  private cronRequiresRunner(job: LocalCronJobRecord): boolean {
    return (
      job.payload.kind === 'agent' ||
      job.payload.kind === 'task' ||
      job.payload.kind === 'watch'
    )
  }

  private requiresRunner(
    item: NonNullable<ReturnType<LocalSchedulerService['getNextDueItem']>>,
  ): boolean {
    if (item.kind === 'heartbeat') return true
    return this.cronRequiresRunner(item.record)
  }

  private drainDueNotifications(now: number): boolean {
    // Every round comes through here before it runs anything. What one has to wait for may have been noted only after
    // the account last changed.
    if ((this.anyHeld() || (this.getNextDueAt() ?? Infinity) <= now) && this.settleHeld()) {
      this.persistState()
      this.emitChange({ syncSources: true })
    }
    const due: LocalCronJobRecord[] = []
    for (const job of this.state.cronJobs) {
      if (
        job.enabled &&
        job.runningAtMs === undefined &&
        job.payload.kind === 'notify' &&
        this.dueAt(job) <= now
      ) {
        due.push(job)
      }
    }
    if (due.length === 0) return false
    if (due.length > 1) {
      due.sort((a, b) => this.dueAt(a) - this.dueAt(b))
    }
    let sourcesChanged = false
    let mutated = false
    const pendingNotifications: Array<Parameters<LocalSchedulerNotifier>[0]> = []
    for (const active of due) {
      if (active.payload.kind !== 'notify') continue
      try {
        const startedAt = Date.now()
        this.claimOccurrence(active)
        const text = active.payload.text.trim()
        const deliver = active.deliver !== false
        active.runningAtMs = undefined
        active.lastRunAtMs = startedAt
        active.lastDurationMs = 0
        active.lastStatus = text ? 'ok' : 'no-response'
        active.lastError = undefined
        active.lastOutputPreview = text ? truncatePreview(text) : undefined
        active.updatedAt = startedAt

        if (deliver && text) {
          this.appendGeneratedAssistantMessage(active.conversationId, {
            text,
            source: 'cron',
            cronJobId: active.id,
            cronJobName: active.name,
          })
          pendingNotifications.push({
            title: active.name?.trim() || 'Stella',
            body: text,
            conversationId: active.conversationId,
            source: 'cron',
            refId: active.id,
          })
        }

        const kept = this.advanceCronAfterRun(active, startedAt, false)
        if (!kept || !active.enabled) sourcesChanged = true
        mutated = true
      } catch (error) {
        console.error('[local-scheduler] failed to advance due notification; disabling to prevent loop', active.id, error)
        active.runningAtMs = undefined
        active.occurrence = undefined
        active.enabled = false
        active.lastStatus = 'error'
        active.lastError = truncatePreview(errorText(error))
        active.updatedAt = Date.now()
        sourcesChanged = true
        mutated = true
      }
    }
    if (!mutated) return false
    this.persistState()
    for (const notification of pendingNotifications) {
      this.fireOsNotification(notification)
    }
    this.emitChange({ syncSources: sourcesChanged })
    return true
  }

  private collectDuePollingWatches(now: number, first: LocalCronJobRecord): LocalCronJobRecord[] {
    const batch: LocalCronJobRecord[] = [first]
    const seenScripts = new Set<string>()
    if (first.payload.kind === 'watch' && first.payload.scriptPath) {
      seenScripts.add(path.resolve(first.payload.scriptPath))
    }
    for (const job of this.state.cronJobs) {
      if (job.runningAtMs !== undefined && job.payload.kind === 'watch' && job.payload.scriptPath) {
        seenScripts.add(path.resolve(job.payload.scriptPath))
      }
    }
    for (const job of this.state.cronJobs) {
      if (batch.length >= WATCH_CHECK_CONCURRENCY) break
      if (job === first || !job.enabled || job.runningAtMs !== undefined) continue
      if (
        job.payload.kind === 'watch' &&
        job.payload.scriptPath &&
        !eventSourceOf(job) &&
        !job.pendingEscalation &&
        this.dueAt(job) <= now
      ) {
        const canonical = path.resolve(job.payload.scriptPath)
        if (seenScripts.has(canonical)) continue
        seenScripts.add(canonical)
        batch.push(job)
      }
    }
    if (batch.length > 1) {
      batch.sort((a, b) => this.dueAt(a) - this.dueAt(b))
    }
    return batch
  }

  private runDueItemsEffect(): Effect.Effect<void, unknown> {
    return Effect.suspend(() => {
      if (!this.started || this.tickInFlight) {
        return Effect.void
      }
      this.tickInFlight = true
      let nextDelayOverride: number | undefined
      let lastClockCheckAt = 0

      const drainLoop: Effect.Effect<void, unknown> = Effect.suspend(() => {
        if (!this.started) {
          return Effect.void
        }
        const now = Date.now()
        if (lastClockCheckAt === 0 || this.recheckAfterTick || Math.abs(now - lastClockCheckAt) >= 1_000) {
          this.recheckAfterTick = false
          lastClockCheckAt = now
          this.followZoneChange(now)
          this.rescheduleAfterClockChange(now)
        }

        if (this.drainDueNotifications(now)) {
          return drainLoop
        }

        const dueItem = this.getNextDueItem(now, true)
        if (!dueItem) {
          return Effect.void
        }

        const needsRunner = this.requiresRunner(dueItem)
        const runner = needsRunner
          ? this.options.runnerTarget.getRunner()
          : null
        if (needsRunner && !runner) {
          const runnerFree = this.getNextDueItem(now, false)
          if (runnerFree) {
            return Effect.tryPromise({
              try: () => this.executeDueItem(runnerFree, null),
              catch: (error) => error,
            }).pipe(Effect.flatMap(() => drainLoop))
          }
          nextDelayOverride = this.runnerBackoffDelayMs()
          return Effect.void
        }

        this.scheduleNextNotifyWhileBusy()

        if (
          dueItem.kind === 'cron' &&
          runner &&
          dueItem.record.payload.kind === 'watch' &&
          dueItem.record.payload.scriptPath &&
          !eventSourceOf(dueItem.record) &&
          !dueItem.record.pendingEscalation
        ) {
          const watchBatch = this.collectDuePollingWatches(now, dueItem.record)
          return Effect.tryPromise({
            try: () => this.executePollingWatchBatch(watchBatch, runner),
            catch: (error) => error,
          }).pipe(
            Effect.flatMap((result) => {
              if (result === 'busy') {
                nextDelayOverride = this.runnerBackoffDelayMs()
                return Effect.void
              }
              return drainLoop
            }),
          )
        }

        return Effect.tryPromise({
          try: () => this.executeDueItem(dueItem, runner),
          catch: (error) => error,
        }).pipe(
          Effect.flatMap((result) => {
            if (result === 'busy') {
              nextDelayOverride = this.runnerBackoffDelayMs()
              return Effect.void
            }
            return drainLoop
          }),
        )
      })

      return drainLoop.pipe(
        Effect.onExit(() =>
          Effect.sync(() => {
            this.cancelNotifyTimer()
            this.tickInFlight = false
            if (this.recheckAfterTick) {
              this.recheckAfterTick = false
              this.scheduleNextTick(0)
            } else {
              this.scheduleNextTick(nextDelayOverride)
            }
          }),
        ),
      )
    })
  }

  private async executeDueItem(
    dueItem: NonNullable<ReturnType<LocalSchedulerService['getNextDueItem']>>,
    runner: LocalSchedulerRunner,
  ): Promise<'done' | 'busy'> {
    try {
      return dueItem.kind === 'cron'
        ? await inWorkAs(dueItem.record.account, () => this.executeCronJob(dueItem.record, runner))
        : await inWorkAs(dueItem.record.account, () => this.executeHeartbeat(dueItem.record, runner!))
    } catch (error) {
      console.error('[local-scheduler] a scheduled run failed unexpectedly', dueItem.record.id, error)
      const record =
        dueItem.kind === 'cron'
          ? this.state.cronJobs.find((entry) => entry.id === dueItem.record.id)
          : this.state.heartbeats.find((entry) => entry.id === dueItem.record.id)
      if (record && record.runningAtMs !== undefined) {
        record.runningAtMs = undefined
        record.updatedAt = Date.now()
        try {
          this.persistState()
        } catch {
        }
        this.emitChange()
      }
      return 'busy'
    }
  }

  private appendGeneratedAssistantMessage(
    conversationId: string,
    payload: Record<string, unknown>,
  ) {
    const bucket = this.state.generatedEvents[conversationId] ?? []
    const owner = this.state.cronJobs.find((job) => job.id === payload.cronJobId)?.account
    bucket.push({
      ...(owner ? { account: owner } : {}),
      _id: `schedule:${crypto.randomUUID()}`,
      conversationId,
      timestamp: Date.now(),
      type: 'assistant_message',
      payload,
    })
    if (bucket.length > MAX_GENERATED_EVENTS_PER_CONVERSATION) {
      bucket.splice(0, bucket.length - MAX_GENERATED_EVENTS_PER_CONVERSATION)
    }
    this.state.generatedEvents[conversationId] = bucket
  }

  private fireOsNotification(params: {
    title: string
    body: string
    conversationId: string
    source: 'cron' | 'heartbeat'
    refId: string
  }) {
    if (!this.options.showNotification) return
    try {
      this.options.showNotification(params)
    } catch {
    }
  }

  private advanceCronAfterRun(
    active: LocalCronJobRecord,
    finishedAt: number,
    failed: boolean,
  ): boolean {
    const dueAtMs = active.occurrence?.dueAtMs ?? 0
    const dueZone = active.occurrence ? (active.occurrence.zone ?? active.zone) : undefined
    const retimed = active.occurrence !== undefined && (active.occurrence.timingRevision ?? 0) !== (active.timingRevision ?? 0)
    active.occurrence = undefined
    if (eventSourceOf(active)) {
      const source = this.eventSources.get(active.id)
      if (source) this.saveEventCursor(active.id, source)
      active.nextRunAtMs =
        source && source.queue.length > 0
          ? finishedAt + (failed ? EVENT_RETRY_AFTER_FAILURE_MS : 0)
          : EVENT_IDLE_AT_MS
      return true
    }
    if (retimed) return true
    if (active.schedule.kind === 'at') {
      if (failed) {
        active.enabled = false
        return true
      }
      if (active.deleteAfterRun) {
        const removedScript = payloadScriptPath(active.payload)
        this.state.cronJobs = this.state.cronJobs.filter(
          (entry) => entry.id !== active.id,
        )
        if (
          removedScript &&
          !this.isScriptPathReferenced(removedScript, active.id)
        ) {
          this.removeScriptFile(removedScript)
        }
        return false
      }
      active.enabled = false
      return true
    }
    const zone = floatingZone(active.schedule)
    const civilDue = zone && dueZone && dueAtMs > 0 ? sameCivilTime(dueAtMs, dueZone, zone) : dueAtMs
    planNextRunAfterCompletion(active, Math.max(finishedAt, dueAtMs, civilDue))
    return true
  }

  private async executePollingWatchBatch(
    batch: LocalCronJobRecord[],
    runner: NonNullable<LocalSchedulerRunner>,
  ): Promise<'done' | 'busy'> {
    const claimed: Array<{ active: LocalCronJobRecord; scriptPath: string; startedAt: number; occurrence: LocalCronOccurrence }> = []
    for (const candidate of batch) {
      const active = this.state.cronJobs.find((entry) => entry.id === candidate.id)
      if (!active || active.held || !active.enabled || active.runningAtMs !== undefined) continue
      if (active.payload.kind !== 'watch' || !active.payload.scriptPath || eventSourceOf(active) || active.pendingEscalation) {
        continue
      }
      const startedAt = Date.now()
      const occurrence = this.claimOccurrence(active)
      active.runningAtMs = startedAt
      active.lastError = undefined
      active.updatedAt = startedAt
      claimed.push({ active, scriptPath: active.payload.scriptPath, startedAt, occurrence })
    }
    if (claimed.length === 0) return 'done'
    try {
      this.persistState()
    } catch (error) {
      for (const entry of claimed) this.retryAfterNoAnswer(entry.active, runner, entry.startedAt, entry.occurrence, error)
      return 'done'
    }
    this.emitChange()

    const checked = await Promise.all(
      claimed.map(async (entry) => {
        try {
          return { entry, found: await inWorkAs(entry.active.account, () =>
            this.checkScriptWatch(entry.active, entry.scriptPath, entry.startedAt, entry.occurrence)) }
        } catch (error) {
          this.retryAfterNoAnswer(entry.active, runner, entry.startedAt, entry.occurrence, error)
          return { entry, found: null }
        }
      }),
    )
    let overall: 'done' | 'busy' = 'done'
    for (const { entry, found } of checked) {
      if (!found || !this.state.cronJobs.includes(entry.active)) continue
      try {
        const delivered = await inWorkAs(entry.active.account, () =>
          this.deliverWatchEscalation(entry.active, runner, entry.startedAt, entry.occurrence, found))
        if (delivered === 'busy') overall = 'busy'
      } catch (error) {
        this.retryAfterNoAnswer(entry.active, runner, entry.startedAt, entry.occurrence, error)
      }
    }
    return overall
  }

  private async executeCronJob(
    job: LocalCronJobRecord,
    runner: LocalSchedulerRunner,
  ): Promise<'done' | 'busy'> {
    const active = this.state.cronJobs.find((entry) => entry.id === job.id)
    if (!active || active.held || !active.enabled) {
      return 'done'
    }

    const startedAt = Date.now()
    const occurrence = this.claimOccurrence(active)
    active.runningAtMs = startedAt
    active.lastError = undefined
    active.updatedAt = startedAt
    const deferPreRunPersist =
      active.payload.kind === 'watch' && eventSourceOf(active) !== null && !active.pendingEscalation
    if (!deferPreRunPersist) {
      this.persistState()
      this.emitChange()
    }

    try {
      return await this.executeClaimedCronJob(active, runner, startedAt, occurrence)
    } catch (error) {
      return this.retryAfterNoAnswer(active, runner, startedAt, occurrence, error)
    }
  }

  private claimOccurrence(job: LocalCronJobRecord): LocalCronOccurrence {
    if (job.occurrence) {
      job.occurrence.retryAtMs = undefined
      return job.occurrence
    }
    const key = Math.max(Math.floor(job.nextRunAtMs), Math.floor(job.lastOccurrenceKey ?? 0) + 1)
    job.occurrence = {
      key,
      dueAtMs: job.nextRunAtMs,
      attempts: 0,
      ...(job.zone ? { zone: job.zone } : {}),
      ...(job.timingRevision ? { timingRevision: job.timingRevision } : {}),
    }
    job.lastOccurrenceKey = key
    return job.occurrence
  }

  private retryAfterNoAnswer(
    active: LocalCronJobRecord,
    runner: LocalSchedulerRunner,
    claimedAt: number,
    occurrence: LocalCronOccurrence,
    error: unknown,
  ): 'done' {
    console.warn('[local-scheduler] a scheduled run got no answer', active.id, error)
    if (!this.state.cronJobs.includes(active)) return 'done'
    const now = Date.now()
    if (active.runningAtMs === claimedAt) active.runningAtMs = undefined
    if (active.occurrence !== occurrence) {
      active.updatedAt = now
      this.persistState()
      this.emitChange()
      return 'done'
    }
    occurrence.attempts += 1
    const reason = errorText(error).trim() || 'The worker did not answer.'
    active.updatedAt = now
    if (occurrence.attempts < OCCURRENCE_MAX_ATTEMPTS) {
      occurrence.retryAtMs = now + retryDelayMs(occurrence.attempts)
      active.lastStatus = 'retrying'
      active.lastError = truncatePreview(
        `${reason} Trying again at ${new Date(occurrence.retryAtMs).toISOString()}.`,
      )
      this.persistState()
      this.emitChange()
      return 'done'
    }
    const escalation = active.pendingEscalation
    const payload = active.payload
    active.pendingEscalation = undefined
    active.lastRunAtMs = now
    active.lastDurationMs = now - claimedAt
    active.lastStatus = 'error'
    active.lastError = truncatePreview(`${reason} (gave up after ${occurrence.attempts} tries)`)
    active.lastOutputPreview = undefined
    this.advanceCronAfterRun(active, now, true)
    if (runner) {
      const what =
        payload.kind === 'task' || payload.kind === 'agent'
          ? payload.prompt
          : payload.kind === 'watch'
            ? escalation
              ? escalation.reason === 'change'
                ? `It found: ${escalation.summary}\n\nWhat to do with a finding: ${payload.instructions ?? 'Tell the user what it found.'}`
                : `Its check failed: ${escalation.summary}\n\nIts check script: ${payload.scriptPath}`
              : `Its check script: ${payload.scriptPath}`
            : ''
      this.tellRunFailed(active, runner, active.lastError, occurrence, what)
    }
    this.persistState()
    this.emitChange({ syncSources: !active.enabled })
    return 'done'
  }

  private async executeClaimedCronJob(
    active: LocalCronJobRecord,
    runner: LocalSchedulerRunner,
    startedAt: number,
    occurrence: LocalCronOccurrence,
  ): Promise<'done' | 'busy'> {
    const markBusyWithoutRunner = (): 'busy' => {
      active.runningAtMs = undefined
      active.updatedAt = Date.now()
      this.persistState()
      this.emitChange()
      return 'busy'
    }

    switch (active.payload.kind) {
      case 'notify':
        return this.executeCronNotify(active, startedAt)
      case 'script':
        return await this.executeCronScript(active, startedAt)
      case 'task':
        if (!runner) return markBusyWithoutRunner()
        return await this.executeCronTask(active, runner, startedAt, occurrence)
      case 'watch':
        if (!runner) return markBusyWithoutRunner()
        return await this.executeCronWatch(active, runner, startedAt, occurrence)
      case 'agent':
        if (!runner) return markBusyWithoutRunner()
        return await this.executeCronAgent(active, runner, startedAt, occurrence)
    }
  }

  private executeCronNotify(
    active: LocalCronJobRecord,
    startedAt: number,
  ): 'done' {
    if (active.payload.kind !== 'notify') return 'done'
    const finishedAt = Date.now()
    const text = active.payload.text.trim()
    const deliver = active.deliver !== false
    active.runningAtMs = undefined
    active.lastRunAtMs = finishedAt
    active.lastDurationMs = finishedAt - startedAt
    active.lastStatus = text ? 'ok' : 'no-response'
    active.lastError = undefined
    active.lastOutputPreview = text ? truncatePreview(text) : undefined
    active.updatedAt = finishedAt

    if (deliver && text) {
      this.appendGeneratedAssistantMessage(active.conversationId, {
        text,
        source: 'cron',
        cronJobId: active.id,
        cronJobName: active.name,
      })
    }

    const kept = this.advanceCronAfterRun(active, finishedAt, false)
    this.persistState()
    if (deliver && text) {
      this.fireOsNotification({
        title: active.name?.trim() || 'Stella',
        body: text,
        conversationId: active.conversationId,
        source: 'cron',
        refId: active.id,
      })
    }
    this.emitChange({ syncSources: !kept || !active.enabled })
    return 'done'
  }

  private async executeCronScript(
    active: LocalCronJobRecord,
    startedAt: number,
  ): Promise<'done'> {
    if (active.payload.kind !== 'script') return 'done'
    const scriptPath = active.payload.scriptPath
    const authEnv = await resolveScriptAuthEnv(this.options.getScriptAuthEnv)
    let runResult
    try {
      runResult = await runScheduleScript(
        scriptPath,
        authEnv ? { env: authEnv } : undefined,
      )
    } catch (error) {
      runResult = {
        exitCode: -1,
        stdout: '',
        stderr: (error as Error).message,
        durationMs: Date.now() - startedAt,
        timedOut: false,
      }
    }

    const finishedAt = Date.now()
    active.runningAtMs = undefined
    active.lastRunAtMs = finishedAt
    active.lastDurationMs = finishedAt - startedAt
    active.updatedAt = finishedAt

    const failed = runResult.exitCode !== 0
    if (failed) {
      active.lastStatus = runResult.timedOut ? 'timeout' : 'error'
      active.lastError = scriptFailureText(runResult)
      active.lastOutputPreview = undefined
      this.advanceCronAfterRun(active, finishedAt, true)
      this.persistState()
      this.emitChange()
      return 'done'
    }

    const text = runResult.stdout.trim()
    const deliver = active.deliver !== false
    active.lastStatus = text ? 'ok' : 'no-response'
    active.lastError = undefined
    active.lastOutputPreview = text ? truncatePreview(text) : undefined

    if (deliver && text) {
      this.appendGeneratedAssistantMessage(active.conversationId, {
        text,
        source: 'cron',
        cronJobId: active.id,
        cronJobName: active.name,
      })
    }

    this.advanceCronAfterRun(active, finishedAt, false)
    this.persistState()
    this.emitChange()
    return 'done'
  }

  private async deliverToThread(
    active: LocalCronJobRecord,
    runner: NonNullable<LocalSchedulerRunner>,
    occurrence: LocalCronOccurrence,
    fire: ScheduledThreadFire,
  ): Promise<
    | { status: 'none' }
    | { status: 'delivered'; outcome: string }
    | { status: 'fallback'; note: string; reason: string }
  > {
    const payload = active.payload
    const threadId =
      payload.kind === 'task' || payload.kind === 'watch' ? payload.threadId : undefined
    if (!threadId) return { status: 'none' }
    const model = payload.kind === 'task' || payload.kind === 'watch' ? payload.model : undefined
    if (!runner.messageAgent) {
      const reason = 'this computer cannot reach right now'
      return { status: 'fallback', note: scheduledThreadFallbackNote(threadId, reason), reason }
    }
    const outcome = await runner.messageAgent({
      threadId,
      messageId: occurrenceRequestId(active.id, occurrence.key),
      text: scheduledThreadMessage({ scheduleId: active.id, name: active.name }, fire),
      ...(model ? { model } : {}),
    })
    if (outcome === 'not_found' || outcome === 'refused') {
      const reason = outcome === 'not_found' ? 'no longer exists on this computer' : 'did not accept the message'
      return { status: 'fallback', note: scheduledThreadFallbackNote(threadId, reason), reason }
    }
    return { status: 'delivered', outcome }
  }

  private finishThreadDelivery(
    active: LocalCronJobRecord,
    startedAt: number,
    outcome: string,
  ): void {
    const finishedAt = Date.now()
    active.runningAtMs = undefined
    active.lastRunAtMs = finishedAt
    active.lastDurationMs = finishedAt - startedAt
    active.updatedAt = finishedAt
    active.lastStatus = `thread-${outcome}`
    active.lastError = undefined
    this.advanceCronAfterRun(active, finishedAt, false)
    this.persistState()
    this.emitChange()
  }

  private async runForStella(
    active: LocalCronJobRecord,
    runner: NonNullable<LocalSchedulerRunner>,
    userPrompt: string,
    occurrence: LocalCronOccurrence,
  ): Promise<RuntimeAutomationTurnResult> {
    const result = await runner.runAutomationTurn({
      conversationId: active.conversationId,
      userPrompt,
      agentType: 'orchestrator',
      userMessageEventId: occurrenceRequestId(active.id, occurrence.key),
    })
    if (result.status !== 'error' || result.code !== 'brain_elsewhere' || !runner.tellStella) {
      return result
    }
    try {
      await runner.tellStella({
        conversationId: active.conversationId,
        noteId: scheduleNoteId(active.id, 'run', occurrence.key),
        text: userPrompt,
      })
      return { status: 'ok', finalText: '' }
    } catch (error) {
      throw new Error(`${result.error} Sending it there failed too: ${errorText(error)}`)
    }
  }

  private async tellOwner(
    job: LocalCronJobRecord,
    runner: NonNullable<LocalSchedulerRunner>,
    noteId: string,
    text: string,
  ): Promise<void> {
    const creator = isAgentFollowUp(job) ? job.createdByThreadId : undefined
    if (creator && runner.messageAgent) {
      try {
        const outcome = await runner.messageAgent({ threadId: creator, messageId: noteId, text })
        if (outcome !== 'not_found' && outcome !== 'refused') return
      } catch (error) {
        console.warn('[local-scheduler] telling the agent of its follow-up failed', job.id, error)
      }
    }
    if (!runner.tellStella) throw new Error('Stella cannot be told from here.')
    await runner.tellStella({ conversationId: job.conversationId, noteId, text })
  }

  private settleUndeliveredFollowUp(
    active: LocalCronJobRecord,
    runner: NonNullable<LocalSchedulerRunner>,
    startedAt: number,
    occurrence: LocalCronOccurrence,
    reason: string,
    what: string,
  ): 'done' {
    const finishedAt = Date.now()
    const threadId =
      active.payload.kind === 'task' || active.payload.kind === 'watch' ? active.payload.threadId : undefined
    const error = `It was set to wake agent ${threadId}, which ${reason}.`
    active.pendingEscalation = undefined
    active.runningAtMs = undefined
    active.lastRunAtMs = finishedAt
    active.lastDurationMs = finishedAt - startedAt
    active.updatedAt = finishedAt
    active.lastStatus = 'error'
    active.lastError = error
    active.lastOutputPreview = undefined
    this.advanceCronAfterRun(active, finishedAt, true)
    active.enabled = false
    this.tellRunFailed(active, runner, error, occurrence, what)
    this.persistState()
    this.emitChange({ syncSources: true })
    return 'done'
  }

  private tellRunFailed(
    active: LocalCronJobRecord,
    runner: NonNullable<LocalSchedulerRunner>,
    error: string,
    occurrence: LocalCronOccurrence,
    what: string,
  ): void {
    if ((!runner.tellStella && !runner.messageAgent) || active.failureToldAtMs !== undefined) return
    const told = Date.now()
    active.failureToldAtMs = told
    const name = active.name?.trim() || active.id
    const label = active.payload.kind === 'watch' ? 'Watch' : 'Scheduled task'
    const after = !active.enabled
      ? "It won't run again by itself."
      : eventSourceOf(active)
        ? 'It stays on and runs again on its next event.'
        : `It stays on; its next run is at ${new Date(active.nextRunAtMs).toISOString()}.`
    const text = [
      `[${label} "${name}" on ${os.hostname().trim() || 'a computer'} didn't run] (${active.id})`,
      `It was due at ${new Date(occurrence.dueAtMs).toISOString()} and failed on that computer: ${error.trim()}`,
      after,
      'Nobody else was told.',
      '',
      active.payload.kind === 'task' ? `Its instructions:\n${what}` : what,
    ].join('\n')
    void this.tellOwner(active, runner, scheduleNoteId(active.id, 'failed', occurrence.key), text)
      .catch((sendError: unknown) => {
        console.warn('[local-scheduler] telling Stella of a failed run failed', active.id, sendError)
        if (active.failureToldAtMs === told) {
          active.failureToldAtMs = undefined
          this.persistState()
        }
      })
  }

  private async executeCronTask(
    active: LocalCronJobRecord,
    runner: NonNullable<LocalSchedulerRunner>,
    startedAt: number,
    occurrence: LocalCronOccurrence,
  ): Promise<'done' | 'busy'> {
    if (active.payload.kind !== 'task') return 'done'
    const brief = this.state.morningBrief
    const morning = brief?.id === active.id && active.payload.prompt === MORNING_BRIEF_INTENT
    const taskPrompt = morning ? MORNING_BRIEF_PROMPT : active.payload.prompt
    if (brief?.id === active.id && (!MORNING_BRIEF_FOR_EVERYONE || this.state.account !== null ||
        !morningBriefDue(startedAt, occurrence.dueAtMs, active.lastRunAtMs ?? 0, brief.inputAt))) {
      active.runningAtMs = undefined
      active.lastStatus = 'no-response'
      this.advanceCronAfterRun(active, startedAt, false)
      this.persistState()
      this.emitChange()
      return 'done'
    }

    const delivered = await this.deliverToThread(active, runner, occurrence, {
      kind: 'task',
      prompt: taskPrompt,
    })
    if (delivered.status === 'delivered') {
      this.finishThreadDelivery(active, startedAt, delivered.outcome)
      return 'done'
    }

    if (delivered.status === 'fallback' && isAgentFollowUp(active)) {
      return this.settleUndeliveredFollowUp(active, runner, startedAt, occurrence, delivered.reason, taskPrompt)
    }

    if (
      delivered.status === 'none' &&
      active.payload.route === 'agent' &&
      runner.startAgent
    ) {
      await runner.startAgent({
        conversationId: active.conversationId,
        key: `task-${active.id}-${occurrence.key}`,
        description: active.name,
        prompt: taskPrompt,
        ...(active.payload.model ? { model: active.payload.model } : {}),
      })
      const finishedAt = Date.now()
      active.runningAtMs = undefined
      active.lastRunAtMs = finishedAt
      active.lastDurationMs = finishedAt - startedAt
      active.updatedAt = finishedAt
      active.lastStatus = 'agent-started'
      active.lastError = undefined
      active.failureToldAtMs = undefined
      active.lastOutputPreview = undefined
      this.advanceCronAfterRun(active, finishedAt, false)
      this.persistState()
      this.emitChange()
      return 'done'
    }

    const runResult = await this.runForStella(
      active,
      runner,
      morning ? taskPrompt
        : `${delivered.status === 'fallback' ? `${delivered.note}\n\n` : ''}${buildTaskFirePrompt(active.name, taskPrompt)}`,
      occurrence,
    )

    if (runResult.status === 'busy') {
      active.runningAtMs = undefined
      active.updatedAt = Date.now()
      this.persistState()
      this.emitChange()
      return 'busy'
    }

    const finishedAt = Date.now()
    active.runningAtMs = undefined
    active.lastRunAtMs = finishedAt
    active.lastDurationMs = finishedAt - startedAt
    active.updatedAt = finishedAt

    if (runResult.status === 'error') {
      active.lastStatus = 'error'
      active.lastError = runResult.error
      active.lastOutputPreview = undefined
      this.advanceCronAfterRun(active, finishedAt, true)
      this.tellRunFailed(active, runner, runResult.error, occurrence, taskPrompt)
      this.persistState()
      this.emitChange()
      return 'done'
    }

    const finalText = runResult.finalText.trim()
    active.lastStatus = finalText ? 'ok' : 'no-response'
    active.lastError = undefined
    active.failureToldAtMs = undefined
    active.lastOutputPreview = finalText ? truncatePreview(finalText) : undefined

    this.advanceCronAfterRun(active, finishedAt, false)
    this.persistState()
    this.emitChange()
    return 'done'
  }

  private async executeCronWatch(
    active: LocalCronJobRecord,
    runner: NonNullable<LocalSchedulerRunner>,
    startedAt: number,
    occurrence: LocalCronOccurrence,
  ): Promise<'done' | 'busy'> {
    if (active.payload.kind !== 'watch') return 'done'
    const watch = active.payload
    const scriptPath = watch.scriptPath
    const on = eventSourceOf(active)
    if (!scriptPath && !on) {
      active.runningAtMs = undefined
      active.occurrence = undefined
      active.enabled = false
      active.lastStatus = 'error'
      active.lastError = 'A watch on this computer needs its check script.'
      active.updatedAt = Date.now()
      this.persistState()
      this.emitChange()
      return 'done'
    }

    let escalation = active.pendingEscalation
      ? { ...active.pendingEscalation }
      : null

    if (escalation) {
      // Its check already ended with this finding: it is handed over again.
    } else if (on) {
      const found = await this.checkEvents(active, on, startedAt)
      if (!found) return 'done'
      escalation = found
      active.pendingEscalation = escalation
      active.updatedAt = Date.now()
      this.persistState()
      this.emitChange()
    } else if (scriptPath) {
      escalation = await this.checkScriptWatch(active, scriptPath, startedAt, occurrence)
    }
    if (!escalation) return 'done'
    return await this.deliverWatchEscalation(active, runner, startedAt, occurrence, escalation)
  }

  private async checkScriptWatch(
    active: LocalCronJobRecord,
    scriptPath: string,
    startedAt: number,
    occurrence: LocalCronOccurrence,
  ): Promise<WatchEscalation | null> {
    if (!this.settleWatchCheckpoint(active)) {
      active.runningAtMs = undefined
      occurrence.retryAtMs = Date.now() + ORPHAN_CHECK_RECHECK_MS
      active.updatedAt = Date.now()
      this.persistState()
      this.emitChange()
      return null
    }
    const baselinePath = scriptBaselinePath(scriptPath)
    const baseline = readFileIfPresent(baselinePath)
    const putBack = () => {
      if (baseline) writePrivateFileSync(baselinePath, baseline)
      else fs.rmSync(baselinePath, { force: true })
    }
    const authEnv = await resolveScriptAuthEnv(this.options.getScriptAuthEnv)
    let checkpointError: unknown
    let escalation: WatchEscalation | undefined
    let noChange: { kept: boolean } | undefined
    const checkpoint: WatchCheckpoint = {
      v: 2,
      jobId: active.id,
      scriptPath,
      key: occurrence.key,
      pid: 0,
      startedAtMs: startedAt,
      existed: baseline !== null,
    }
    try {
      this.writeWatchCheckpoint(checkpoint, baseline)
    } catch (error) {
      this.dropWatchCheckpoint(active.id)
      throw new Error(`Could not save this check's checkpoint: ${errorText(error)}`)
    }
    const runResult = await runScheduleScript(scriptPath, {
      ...(authEnv ? { env: authEnv } : {}),
      onSpawn: (pid) => {
        try {
          this.writeWatchCheckpoint({ ...checkpoint, pid })
        } catch (error) {
          checkpointError = error
          throw error
        }
      },
    })
    try {
      if (checkpointError !== undefined) {
        throw new Error(`Could not save this check's checkpoint: ${errorText(checkpointError)}`)
      }
      const checkedAt = Date.now()
      active.lastRunAtMs = checkedAt
      active.lastDurationMs = checkedAt - startedAt
      const text = runResult.exitCode === 0 ? runResult.stdout.trim() : ''
      if (runResult.exitCode === 0 && !text) {
        active.runningAtMs = undefined
        active.lastStatus = 'no-change'
        active.lastError = undefined
        active.lastOutputPreview = undefined
        noChange = { kept: this.advanceCronAfterRun(active, checkedAt, false) }
        this.persistState()
      } else {
        if (runResult.exitCode !== 0) putBack()
        escalation =
          runResult.exitCode === 0
            ? { reason: 'change', summary: text, atMs: checkedAt }
            : { reason: 'sensor-error', summary: scriptFailureText(runResult), atMs: checkedAt }
        active.pendingEscalation = escalation
        active.updatedAt = Date.now()
        this.persistState()
      }
    } catch (error) {
      if (active.pendingEscalation === escalation) active.pendingEscalation = undefined
      putBack()
      this.dropWatchCheckpoint(active.id)
      throw error
    }
    this.dropWatchCheckpoint(active.id)
    this.emitChange(noChange ? { syncSources: !noChange.kept || !active.enabled } : undefined)
    return escalation ?? null
  }

  private async deliverWatchEscalation(
    active: LocalCronJobRecord,
    runner: NonNullable<LocalSchedulerRunner>,
    startedAt: number,
    occurrence: LocalCronOccurrence,
    escalation: NonNullable<LocalCronJobRecord['pendingEscalation']>,
  ): Promise<'done' | 'busy'> {
    if (active.payload.kind !== 'watch') return 'done'
    const watch = active.payload
    const on = eventSourceOf(active)
    const scriptRef = watch.scriptPath ?? ''

    const delivered = await this.deliverToThread(
      active,
      runner,
      occurrence,
      escalation.reason === 'change'
        ? {
            kind: 'finding',
            found: escalation.summary,
            instructions: watch.instructions ?? 'Tell the user what it found.',
            once: watch.once === true,
            ...(on ? { listening: true } : {}),
          }
        : {
            kind: 'failure',
            error: escalation.summary,
            instructions: watch.instructions ?? 'Tell the user what it found.',
            repair: `Its check script is ${scriptRef} (baseline state: ${scriptRef}.state.json). Repair it: find out what changed, fix the script, dry-run it, and update the schedule (${active.id}) if needed. If the watch is no longer viable, say so and remove it.`,
          },
    )
    if (delivered.status === 'delivered') {
      const finishedAt = Date.now()
      active.pendingEscalation = undefined
      active.runningAtMs = undefined
      active.lastRunAtMs = finishedAt
      active.lastDurationMs = finishedAt - startedAt
      active.updatedAt = finishedAt
      active.lastStatus = `thread-${delivered.outcome}`
      active.lastError = undefined
      const kept = this.advanceCronAfterRun(active, finishedAt, false)
      let disabledNow = !kept || !active.enabled
      if (escalation.reason === 'change' && watch.once === true) {
        active.enabled = false
        active.lastStatus = 'done'
        disabledNow = true
      } else if (escalation.reason === 'sensor-error') {
        active.lastStatus = 'sensor-error'
        active.lastError = escalation.summary
      }
      this.persistState()
      this.emitChange({ syncSources: disabledNow })
      return 'done'
    }
    if (delivered.status === 'fallback' && isAgentFollowUp(active)) {
      return this.settleUndeliveredFollowUp(
        active,
        runner,
        startedAt,
        occurrence,
        delivered.reason,
        watch.instructions ?? escalation.summary,
      )
    }
    const fallbackNote =
      delivered.status === 'fallback' ? `${delivered.note}\n\n` : ''

    const toAgent =
      !watch.threadId &&
      escalation.reason === 'change' &&
      watch.route === 'agent' &&
      Boolean(watch.instructions) &&
      Boolean(runner.startAgent)
    const turnResult: Awaited<ReturnType<typeof runner.runAutomationTurn>> =
      toAgent
        ? await runner.startAgent!({
            conversationId: active.conversationId,
            key: `watch-${active.id}-${occurrence.key}`,
            description: active.name,
            prompt: buildWatchAgentPrompt(
              active.name,
              escalation.summary,
              watch.instructions!,
            ),
            ...(watch.model ? { model: watch.model } : {}),
          }).then(() => ({ status: 'ok' as const, finalText: '' }))
        : await this.runForStella(
            active,
            runner,
            `${fallbackNote}${
              escalation.reason === 'change'
                ? buildWatchChangePrompt(
                    active.name,
                    escalation.summary,
                    watch.instructions,
                    watch.once === true,
                    on !== null,
                  )
                : buildWatchFailurePrompt(active.name, active.id, scriptRef, escalation.summary)
            }`,
            occurrence,
          )

    if (turnResult.status === 'busy') {
      active.pendingEscalation = escalation
      active.runningAtMs = undefined
      active.updatedAt = Date.now()
      this.persistState()
      this.emitChange()
      return 'busy'
    }

    const finishedAt = Date.now()
    active.pendingEscalation = undefined
    active.runningAtMs = undefined
    active.lastRunAtMs = finishedAt
    active.lastDurationMs = finishedAt - startedAt
    active.updatedAt = finishedAt

    if (turnResult.status === 'error') {
      active.lastStatus = 'error'
      active.lastError = turnResult.error
      active.lastOutputPreview = undefined
      const kept = this.advanceCronAfterRun(active, finishedAt, true)
      this.tellRunFailed(
        active,
        runner,
        turnResult.error,
        occurrence,
        escalation.reason === 'change'
          ? `It found: ${escalation.summary}\n\nWhat to do with a finding: ${watch.instructions ?? 'Tell the user what it found.'}`
          : `Its check failed: ${escalation.summary}\n\nIts check script: ${scriptRef}`,
      )
      this.persistState()
      this.emitChange({ syncSources: !kept || !active.enabled })
      return 'done'
    }

    const finalText = turnResult.finalText.trim()
    active.lastStatus =
      escalation.reason === 'change'
        ? finalText
          ? 'ok'
          : 'no-response'
        : 'sensor-error'
    active.lastError =
      escalation.reason === 'sensor-error' ? escalation.summary : undefined
    active.failureToldAtMs = undefined
    active.lastOutputPreview = finalText ? truncatePreview(finalText) : undefined

    const kept = this.advanceCronAfterRun(active, finishedAt, false)
    let disabledNow = !kept || !active.enabled
    if (escalation.reason === 'change' && watch.once === true) {
      active.enabled = false
      active.lastStatus = 'done'
      disabledNow = true
    }
    this.persistState()
    this.emitChange({ syncSources: disabledNow })
    return 'done'
  }

  private async checkEvents(
    active: LocalCronJobRecord,
    on: ComputerEventSource,
    startedAt: number,
  ): Promise<NonNullable<LocalCronJobRecord['pendingEscalation']> | null> {
    const source = this.eventSources.get(active.id)
    const scriptPath = payloadScriptPath(active.payload)
    const once = active.payload.kind === 'watch' && active.payload.once === true
    const settle = (nextRunAtMs?: number): null => {
      const at = Date.now()
      active.runningAtMs = undefined
      active.updatedAt = at
      if (nextRunAtMs === undefined) this.advanceCronAfterRun(active, at, false)
      else {
        active.occurrence = undefined
        active.nextRunAtMs = nextRunAtMs
      }
      this.emitChange()
      return null
    }
    if (!source || source.queue.length === 0) return settle()
    source.wakes = source.wakes.filter((at) => at > startedAt - HOUR_MS)
    if (source.wakes.length >= EVENT_WAKES_PER_HOUR) return settle(source.wakes[0]! + HOUR_MS)

    const authEnv = scriptPath ? await resolveScriptAuthEnv(this.options.getScriptAuthEnv) : null
    const parts: string[] = []
    let failure: string | null = null
    for (let taken = 0; taken < EVENTS_PER_RUN && source.queue.length > 0; taken += 1) {
      const item = source.queue[0]!
      let part: string
      if (scriptPath) {
        let run
        try {
          run = await runScheduleScript(scriptPath, {
            env: { ...(authEnv ?? {}), STELLA_EVENT: JSON.stringify(item.event) },
          })
        } catch (error) {
          run = { exitCode: -1, stdout: '', stderr: errorText(error), durationMs: 0, timedOut: false }
        }
        if (this.eventSources.get(active.id) !== source) {
          if (this.state.cronJobs.includes(active)) return settle()
          return null
        }
        if (run.exitCode !== 0) {
          if (parts.length > 0) break
          failure = scriptFailureText(run)
        }
        part = run.exitCode === 0 ? run.stdout.trim() : ''
      } else {
        part = renderLocalEvent(on, item.event)
      }
      const index = source.queue.indexOf(item)
      if (index >= 0) source.queue.splice(index, 1)
      if (failure) break
      if (part) {
        parts.push(part)
        if (once) break
      }
    }

    active.missed = undefined
    const checkedAt = Date.now()
    active.lastRunAtMs = checkedAt
    active.lastDurationMs = checkedAt - startedAt
    if (!failure && parts.length === 0) {
      if (active.lastStatus !== 'sensor-error') {
        active.lastStatus = 'no-change'
        active.lastError = undefined
      }
      active.lastOutputPreview = undefined
      return settle()
    }
    source.wakes.push(checkedAt)
    if (failure) return { reason: 'sensor-error', summary: failure, atMs: checkedAt }
    const found = parts.join('\n\n')
    return {
      reason: 'change',
      summary: outsideData(
        EVENT_SOURCE_WORDS[on.source],
        found.length > EVENT_FINDING_MAX_CHARS ? `${found.slice(0, EVENT_FINDING_MAX_CHARS - 1)}…` : found,
      ),
      atMs: checkedAt,
    }
  }

  private async executeCronAgent(
    active: LocalCronJobRecord,
    runner: NonNullable<LocalSchedulerRunner>,
    startedAt: number,
    occurrence: LocalCronOccurrence,
  ): Promise<'done' | 'busy'> {
    if (active.payload.kind !== 'agent') return 'done'

    const runResult = await runner.runAutomationTurn({
      conversationId: active.conversationId,
      userPrompt: active.payload.prompt,
      storageMode: 'local',
      agentType: active.payload.agentType ?? 'general',
      userMessageEventId: occurrenceRequestId(active.id, occurrence.key),
    })

    if (runResult.status === 'busy') {
      active.runningAtMs = undefined
      active.updatedAt = Date.now()
      this.persistState()
      this.emitChange()
      return 'busy'
    }

    const finishedAt = Date.now()
    active.runningAtMs = undefined
    active.lastRunAtMs = finishedAt
    active.lastDurationMs = finishedAt - startedAt
    active.updatedAt = finishedAt

    if (runResult.status === 'error') {
      active.lastStatus = 'error'
      active.lastError = runResult.error
      active.lastOutputPreview = undefined
      this.advanceCronAfterRun(active, finishedAt, true)
      this.persistState()
      this.emitChange()
      return 'done'
    }

    const finalText = runResult.finalText.trim()
    active.lastStatus = finalText ? 'ok' : 'no-response'
    active.lastError = undefined
    active.lastOutputPreview = finalText
      ? truncatePreview(finalText)
      : undefined

    this.advanceCronAfterRun(active, finishedAt, false)
    this.persistState()
    this.emitChange()
    return 'done'
  }

  private async executeHeartbeat(
    config: LocalHeartbeatConfigRecord,
    runner: NonNullable<LocalSchedulerRunner>,
  ): Promise<'done' | 'busy'> {
    const active = this.state.heartbeats.find((entry) => entry.id === config.id)
    if (!active || active.held || !active.enabled) {
      return 'done'
    }

    const startedAt = Date.now()
    const intervalMs = normalizeIntervalMs(active.intervalMs)

    if (!isWithinActiveHours(active.activeHours, startedAt)) {
      active.runningAtMs = undefined
      active.lastRunAtMs = startedAt
      active.lastStatus = 'skipped:quiet-hours'
      active.nextRunAtMs = nextActiveHoursStartMs(active.activeHours, startedAt, intervalMs)
      active.updatedAt = startedAt
      delete active.retry
      this.persistState()
      this.emitChange()
      return 'done'
    }

    if (
      active.checklist &&
      isHeartbeatContentEffectivelyEmpty(active.checklist)
    ) {
      active.runningAtMs = undefined
      active.lastRunAtMs = startedAt
      active.lastStatus = 'skipped:empty-checklist'
      active.nextRunAtMs = startedAt + intervalMs
      active.updatedAt = startedAt
      delete active.retry
      this.persistState()
      this.emitChange()
      return 'done'
    }

    const requestId = `heartbeat:${active.id}:${Math.floor(active.nextRunAtMs)}`
    active.runningAtMs = startedAt
    active.lastError = undefined
    active.updatedAt = startedAt
    this.persistState()
    this.emitChange()

    try {
      return await this.executeClaimedHeartbeat(active, runner, startedAt, requestId)
    } catch (error) {
      console.warn('[local-scheduler] a heartbeat got no answer', active.id, error)
      if (!this.state.heartbeats.includes(active)) return 'done'
      const now = Date.now()
      const attempts = (active.retry?.attempts ?? 0) + 1
      if (active.runningAtMs === startedAt) active.runningAtMs = undefined
      active.lastStatus = 'failed'
      active.lastError = truncatePreview(errorText(error))
      active.updatedAt = now
      if (attempts < OCCURRENCE_MAX_ATTEMPTS && retryDelayMs(attempts) < intervalMs) {
        active.retry = { attempts, retryAtMs: now + retryDelayMs(attempts) }
      } else {
        delete active.retry
        active.lastRunAtMs = now
        active.nextRunAtMs = now + intervalMs
      }
      this.persistState()
      this.emitChange()
      return 'done'
    }
  }

  private async executeClaimedHeartbeat(
    active: LocalHeartbeatConfigRecord,
    runner: NonNullable<LocalSchedulerRunner>,
    startedAt: number,
    requestId: string,
  ): Promise<'done' | 'busy'> {
    const runResult = await runner.runAutomationTurn({
      conversationId: active.conversationId,
      userPrompt: resolveHeartbeatPrompt({
        prompt: active.prompt,
        checklist: active.checklist,
      }),
      storageMode: 'local',
      agentType: active.agentType ?? 'orchestrator',
      userMessageEventId: requestId,
    })

    if (runResult.status === 'busy') {
      active.runningAtMs = undefined
      active.updatedAt = Date.now()
      this.persistState()
      this.emitChange()
      return 'busy'
    }

    const finishedAt = Date.now()
    active.runningAtMs = undefined
    active.lastRunAtMs = finishedAt
    active.nextRunAtMs = finishedAt + normalizeIntervalMs(active.intervalMs)
    delete active.retry
    active.updatedAt = finishedAt

    if (runResult.status === 'error') {
      active.lastStatus = 'failed'
      active.lastError = runResult.error
      this.persistState()
      this.emitChange()
      return 'done'
    }

    const finalText = runResult.finalText.trim()
    if (!finalText) {
      active.lastStatus = 'no-response'
      active.lastError = undefined
      this.persistState()
      this.emitChange()
      return 'done'
    }

    const dedupeText = active.lastSentText?.trim() ?? ''
    const lastSentAtMs =
      typeof active.lastSentAtMs === 'number' ? active.lastSentAtMs : 0
    const isDuplicate =
      Boolean(dedupeText) &&
      dedupeText === finalText &&
      lastSentAtMs > 0 &&
      finishedAt - lastSentAtMs < DUPLICATE_SUPPRESSION_MS

    if (isDuplicate) {
      active.lastStatus = 'skipped:duplicate'
      active.lastError = undefined
      this.persistState()
      this.emitChange()
      return 'done'
    }

    const deliver = active.deliver !== false
    if (deliver) {
      active.lastSentText = finalText
      active.lastSentAtMs = finishedAt
    }

    active.lastStatus = deliver ? 'sent' : 'completed'
    active.lastError = undefined
    this.persistState()
    this.emitChange()
    return 'done'
  }
}
