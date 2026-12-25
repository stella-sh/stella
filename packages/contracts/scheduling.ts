import type { ScheduleEventSource, WatchEvent } from './schedule-triggers.js'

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
      model?: string
    }
  | {
      kind: 'watch'
      scriptPath?: string
      script?: string
      instructions?: string
      route?: 'orchestrator' | 'agent'
      threadId?: string
      model?: string
      once?: boolean
      runsOn?: 'either'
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
  createdByThreadId?: string
  occurrence?: LocalCronOccurrence
  lastOccurrenceKey?: number
  timingRevision?: number
  eventCursor?: string
  secret?: string
  sampleFound?: string
  /** On its way to the account that got its chat. `asked`: sent, with no answer known yet. `changed`: edited here since. */
  move?: { from: string; to: string; asked?: { atMs: number; args: Record<string, unknown>; changed?: true } }
  /** The account its chat is in, once that is known. `held`: someone else is signed in, or nobody, and it waits. */
  account?: string
  held?: true
  /** What its event source reported while it was held, for a restart in between. */
  missed?: (WatchEvent & { truncated?: true })[]
  createdAt: number
  updatedAt: number
}

export type LocalCronOccurrence = {
  key: number
  dueAtMs: number
  zone?: string
  attempts: number
  retryAtMs?: number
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
  retry?: { attempts: number; retryAtMs: number }
  lastStatus?: string
  lastError?: string
  lastSentText?: string
  lastSentAtMs?: number
  /** As for a schedule. */
  account?: string
  held?: true
  createdAt: number
  updatedAt: number
}

export type ScheduledConversationEvent = {
  /** Private on-disk field, omitted when returning events to a window. */
  account?: string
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


export const isSpentOneShot = (job: LocalCronJobRecord): boolean =>
  !job.enabled &&
  !job.lastError &&
  ((job.schedule.kind === 'at' &&
    job.lastRunAtMs !== undefined &&
    !(job.payload.kind === 'watch' && job.payload.on)) ||
    (job.payload.kind === 'watch' && job.payload.once === true && job.lastStatus === 'done'))

export const isAgentFollowUp = (
  job: Pick<LocalCronJobRecord, 'payload' | 'createdByThreadId'>,
): boolean =>
  Boolean(job.createdByThreadId) &&
  (job.payload.kind === 'task' || job.payload.kind === 'watch') &&
  Boolean(job.payload.threadId)
