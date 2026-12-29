import type { MessageMetadata } from '@/features/chat/lib/event-transforms'
import type { ChatContext } from '@/shared/types/desktop'

export type AttachmentRef = {
  id?: string
  url?: string
  mimeType?: string
  previewUrl?: string
  name?: string
  size?: number
  kind?: string
  path?: string
  originalPath?: string
}

export type SendMessageArgs = {
  text: string
  selectedText: string | null
  chatContext: ChatContext | null
  /** The composer can clear: the message is on its way as row `sent.id`, showing `sent.text`. */
  onClear: (sent?: { id: string; text: string }) => void
  onOptimisticStart?: () => void
  onRestore?: () => void
  metadata?: MessageMetadata
  /** Told once the send is in the cloud outbox (durably, or only in memory), or null when nothing was queued. */
  onQueued?: (queued: QueuedSend | null) => void
  /** The sent message's id, when its bubble already shows under it (a dictation sent before its transcript, `voiceSends`). */
  clientMessageId?: string
  sentAt?: number
  uploadIds?: readonly string[]
}

export type QueuedSend = { clientMsgId: string; durable: boolean }
