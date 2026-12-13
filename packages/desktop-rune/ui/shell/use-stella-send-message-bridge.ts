import { useEffect } from 'react'
import {
  STELLA_SEND_MESSAGE_EVENT,
  type StellaSendMessageDetail,
  toStellaMessageMetadata,
} from '@/shared/lib/stella-send-message'
import type { MessageMetadata } from '@/features/chat/lib/event-transforms'
import { revealChatOverCatalogApp } from './catalog/catalog-launch'
import { MEET_STELLA_GUIDE_VIEW_PATH } from '@stella/contracts/welcome-message'
import { recordAnonymousCount } from '@/features/anonymous-counts/record-anonymous-count'

const countTap = (detail: StellaSendMessageDetail) => {
  const starter = detail.starter ?? (detail.viewPath === MEET_STELLA_GUIDE_VIEW_PATH ? 'meet' : undefined)
  if (starter) recordAnonymousCount({ type: 'starter_tap', starter })
  if (detail.nextStep) recordAnonymousCount({ type: 'next_step', action: 'tapped' })
}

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
      // A local View can start before its card arrives. Resolve its published title at the press, not from its slug.
      const title = detail.viewPath ? globalThis.stella.views?.history?.(detail.viewPath).at(-1)?.title : undefined
      const metadata = toStellaMessageMetadata(detail, title)
      if (detail.targetAgentId) {
        sendAgentInputMessage(detail, metadata)
        return
      }
      countTap(detail)
      if (detail.uiVisibility !== 'hidden') revealChatOverCatalogApp()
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
