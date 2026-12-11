import type { ScheduleEventSource } from './schedule-triggers.js'

export type LocalCronSchedule =
  | {
      kind: 'at'
      atMs: number
    }
  | {
      kind: 'every'
      everyMs: number
      anchorMs?: number
    }
  | {
      kind: 'cron'
      expr: string
      tz?: string
    }

export type LocalCronPayload =
  | {
      kind: 'notify'
      text: string
    }
  | {
      kind: 'task'
      prompt: string
      route?: 'orchestrator' | 'agent'
      threadId?: string
    }
  | {
      kind: 'watch'
      scriptPath?: string
      script?: string
      instructions?: string
      route?: 'orchestrator' | 'agent'
      threadId?: string
      once?: boolean
      /** A cloud watch whose check runs on this computer while it is connected and in the cloud while it is not. */
      runsOn?: 'either'
      /**
       * The event source that sets the watch off instead of its clock. The job's `schedule` is then a placeholder
       * and its script, when it has one, decides per event whether there is a finding.
       */
      on?: ScheduleEventSource
    }
  | {
      kind: 'script'
      scriptPath: string
    }
  | {
      kind: 'agent'
      prompt: string
      agentType?: string
    }

export type LocalCronTriggerKind =
  | 'reminder'
  | 'task'
  | 'watch'
  | 'legacy-script'
  | 'legacy-agent'

export const getCronTriggerKind = (
  payload: LocalCronPayload,
): LocalCronTriggerKind => {
  switch (payload.kind) {
    case 'notify':
      return 'reminder'
    case 'task':
      return 'task'
    case 'watch':
      return 'watch'
    case 'script':
      return 'legacy-script'
    case 'agent':
      return 'legacy-agent'
  }
}

export type LocalHeartbeatActiveHours = {
  start: string
  end: string
  timezone?: string
}

export type LocalCronJobRecord = {
  id: string
  conversationId: string
  name: string
  description?: string
  enabled: boolean
  schedule: LocalCronSchedule
  zone?: string
  payload: LocalCronPayload
  deliver?: boolean
  deleteAfterRun?: boolean
  nextRunAtMs: number
  runningAtMs?: number
  lastRunAtMs?: number
  lastStatus?: string
  lastError?: string
  lastDurationMs?: number
  lastOutputPreview?: string
  pendingEscalation?: {
    reason: 'change' | 'sensor-error'
    summary: string
    atMs: number
  }
  runsOn?: 'computer' | 'either'
  waitingSinceMs?: number
  failureToldAtMs?: number
  /** The agent thread that made it, when an agent did rather than Stella. */
  createdByThreadId?: string
  /** The firing in progress, kept until it reaches a final outcome so a retry or restart repeats it, never doubles it. */
  occurrence?: LocalCronOccurrence
  /** The last occurrence key handed out; keys only grow, so two firings never share one. */
  lastOccurrenceKey?: number
  /** Counts edits to the job's timing, so a firing claimed before one settles without spending the new timing. */
  timingRevision?: number
  /** An event watch on this computer: where its source left off, so a restart resumes instead of replaying. */
  eventCursor?: string
  /** A webhook's verification secret Stella made, on the create result only. */
  secret?: string
  /** What a cloud event watch's script found in the sample event it was tried on, on that answer only. */
  sampleFound?: string
  createdAt: number
  updatedAt: number
}

/**
 * One firing of a computer's schedule. Its key is saved before anything crosses to the worker and every request
 * for the firing is named from it (`schedule:<jobId>:<key>`), so a retry or a recovery after a restart is
 * recognised by whoever already took it in.
 */
export type LocalCronOccurrence = {
  key: number
  dueAtMs: number
  /** For a cron that follows the computer's zone: the zone `dueAtMs` was planned in, so the run after it follows its civil day. */
  zone?: string
  /** Tries that ended without an answer (the worker went away or could not start). */
  attempts: number
  retryAtMs?: number
  /** The job's `timingRevision` when this firing was claimed. */
  timingRevision?: number
}

export type LocalHeartbeatConfigRecord = {
  id: string
  conversationId: string
  enabled: boolean
  intervalMs: number
  prompt?: string
  checklist?: string
  ackMaxChars?: number
  deliver?: boolean
  agentType?: string
  activeHours?: LocalHeartbeatActiveHours
  targetDeviceId?: string
  runningAtMs?: number
  lastRunAtMs?: number
  nextRunAtMs: number
  lastStatus?: string
  lastError?: string
  lastSentText?: string
  lastSentAtMs?: number
  createdAt: number
  updatedAt: number
}

export type ScheduledConversationEvent = {
  _id: string
  conversationId: string
  timestamp: number
  type: 'assistant_message'
  payload: Record<string, unknown>
}

export type LocalSchedulerSnapshot = {
  cronJobs: LocalCronJobRecord[]
  heartbeats: LocalHeartbeatConfigRecord[]
}

export type LocalCronJobCreateInput = {
  name: string
  schedule: LocalCronSchedule
  payload: LocalCronPayload
  conversationId: string
  description?: string
  enabled?: boolean
  deliver?: boolean
  deleteAfterRun?: boolean
  createdByThreadId?: string
  /** A sample event to try a cloud event watch's script on before it is saved. */
  testEvent?: unknown
}

export type LocalCronJobUpdatePatch = {
  name?: string
  schedule?: LocalCronSchedule
  payload?: LocalCronPayload
  conversationId?: string
  description?: string
  enabled?: boolean
  deliver?: boolean
  deleteAfterRun?: boolean
  /** A sample event to try a cloud event watch's script on. */
  testEvent?: unknown
}

export type LocalHeartbeatUpsertInput = {
  conversationId: string
  enabled?: boolean
  intervalMs?: number
  prompt?: string
  checklist?: string
  ackMaxChars?: number
  deliver?: boolean
  agentType?: string
  activeHours?: LocalHeartbeatActiveHours
  targetDeviceId?: string
}

export type ScheduleToolAffectedRef = {
  kind: 'cron' | 'heartbeat'
  id: string
  conversationId: string
  name: string
  enabled: boolean
  nextRunAtMs: number
}

export type ScheduleToolChangeSet = {
  added: Array<{ kind: 'cron' | 'heartbeat'; id: string }>
  updated: Array<{ kind: 'cron' | 'heartbeat'; id: string }>
  removed: Array<{ kind: 'cron' | 'heartbeat'; id: string }>
}

export type ScheduleToolDetails = {
  schedule: {
    affected: ScheduleToolAffectedRef[]
    changes: ScheduleToolChangeSet
  }
}


/**
 * A one-time schedule that already ran: the cloud marks it done, and this computer keeps it disabled with its last
 * run. So is a `once` watch that found its change (saved disabled, `lastStatus` done), whatever its schedule. It no
 * longer counts toward the schedule limit and is left out of schedule_list's index.
 */
export const isSpentOneShot = (job: LocalCronJobRecord): boolean =>
  !job.enabled &&
  !job.lastError &&
  ((job.schedule.kind === 'at' &&
    job.lastRunAtMs !== undefined &&
    !(job.payload.kind === 'watch' && job.payload.on)) ||
    (job.payload.kind === 'watch' && job.payload.once === true && job.lastStatus === 'done'))

/**
 * An agent's own follow-up: a task or watch an agent made that wakes an agent thread (its own, or a teammate's).
 * It is part of that agent's work, not something the user asked to be reminded of, so the user's chat gets no
 * notice of it and the schedule list keeps it apart from the user's own schedules.
 */
export const isAgentFollowUp = (
  job: Pick<LocalCronJobRecord, 'payload' | 'createdByThreadId'>,
): boolean =>
  Boolean(job.createdByThreadId) &&
  (job.payload.kind === 'task' || job.payload.kind === 'watch') &&
  Boolean(job.payload.threadId)
