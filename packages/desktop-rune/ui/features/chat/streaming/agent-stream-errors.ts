import { translateNow } from '@/shared/i18n/active-translator'
import { classifyStellaProviderError } from './stella-provider-error-classifier'
import { PI_RUNTIME_MISSING, PI_RUNTIME_UNAVAILABLE, PI_SEND_HOLD_FAILED } from '@/features/chat/pi/pi-chat-store'

const KNOWN_REASONS: Record<string, string> = {
  [PI_RUNTIME_MISSING]: 'chat.agentNotReady.runtimeMissing',
  [PI_RUNTIME_UNAVAILABLE]: 'chat.agentNotReady.runtimeUnavailable',
  [PI_SEND_HOLD_FAILED]: 'chat.agentNotReady.holdFailed',
}

export const knownReasonText = (reason: string): string =>
  KNOWN_REASONS[reason] ? translateNow(KNOWN_REASONS[reason]) : reason

const isTokenReadinessIssue = (reason: string | null): boolean => {
  if (!reason) return false

  const normalized = reason.toLowerCase()
  return (
    normalized.includes('awaiting auth token') ||
    normalized.includes('missing auth token') ||
    normalized.includes('auth is still syncing')
  )
}

export const resolveAgentNotReadyToast = (
  reason: string | null,
): { title: string; description?: string } => {
  if (!reason) {
    return {
      title: translateNow('chat.agentNotReady.startingTitle'),
      description: translateNow('chat.agentNotReady.startingDescription'),
    }
  }

  if (isTokenReadinessIssue(reason)) {
    return {
      title: translateNow('chat.agentNotReady.syncingTitle'),
      description: translateNow('chat.agentNotReady.syncingDescription'),
    }
  }

  if (reason.toLowerCase().includes('proxy url')) {
    return {
      title: translateNow('chat.agentNotReady.setupTitle'),
      description: translateNow('chat.agentNotReady.setupDescription'),
    }
  }

  const classification = classifyStellaProviderError(reason)
  return {
    title: translateNow('chat.agentNotReady.couldNotStartTitle'),
    description:
      KNOWN_REASONS[reason]
        ? knownReasonText(reason)
        : classification.kind === 'unknown'
          ? classification.detail
          : reason,
  }
}
