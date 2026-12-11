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
}

export type SendMessageArgs = {
  text: string
  selectedText: string | null
  chatContext: ChatContext | null
  onClear: () => void
  onOptimisticStart?: () => void
  onRestore?: () => void
  metadata?: MessageMetadata
  /** The sent message's id, when its bubble already shows under it (a dictation sent before its transcript, `voiceSends`). */
  clientMessageId?: string
  /** When Send was pressed, when that was before this send (a dictation sent before its transcript). */
  sentAt?: number
  /**
   * The upload tray's files this message carries, taken from the tray when Send was pressed (none
   * for a dictation sent before its transcript). Left out, the tray's unsent files when it goes.
   */
  uploadIds?: readonly string[]
}
