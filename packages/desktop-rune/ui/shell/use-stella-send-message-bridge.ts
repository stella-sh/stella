import { useEffect } from 'react'
import {
  STELLA_SEND_MESSAGE_EVENT,
  type StellaSendMessageDetail,
  toStellaMessageMetadata,
} from '@/shared/lib/stella-send-message'
import type { MessageMetadata } from '@/features/chat/lib/event-transforms'
import { revealChatOverCatalogApp } from './catalog/catalog-launch'

type UseStellaSendMessageBridgeOptions = {
  sendContextlessMessage: (
    text: string,
    metadata?: MessageMetadata,
  ) => Promise<boolean>
  sendAgentInputMessage: (
    detail: StellaSendMessageDetail,
    metadata?: MessageMetadata,
  ) => void
}

export function useStellaSendMessageBridge({
  sendContextlessMessage,
  sendAgentInputMessage,
}: UseStellaSendMessageBridgeOptions): void {
  useEffect(() => {
    const handleSuggestionMessage = (event: Event) => {
      const detail = (event as CustomEvent<StellaSendMessageDetail>).detail
      if (!detail?.text) return
      const metadata = toStellaMessageMetadata(detail)
      if (detail.targetAgentId) {
        sendAgentInputMessage(detail, metadata)
        return
      }
      revealChatOverCatalogApp()
      void sendContextlessMessage(detail.text, metadata).then(
        (accepted) => detail.onResult?.(accepted),
        () => detail.onResult?.(false),
      )
    }

    window.addEventListener(STELLA_SEND_MESSAGE_EVENT, handleSuggestionMessage)
    return () => {
      window.removeEventListener(
        STELLA_SEND_MESSAGE_EVENT,
        handleSuggestionMessage,
      )
    }
  }, [sendAgentInputMessage, sendContextlessMessage])
}
