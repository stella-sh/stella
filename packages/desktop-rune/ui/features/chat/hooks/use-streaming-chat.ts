import type { MessageRecord } from '@stella/contracts/local-chat'
import type { SendMessageArgs } from '../streaming/chat-types'
import type { HeldSendOrigin } from './use-streaming-chat-core'
import { useLocale } from '@/shared/i18n'
import { useTierRestrictedModelToast } from './use-tier-restricted-model-toast'
import {
  useStreamingChatCore,
} from './use-streaming-chat-core'

type UseStreamingChatOptions = {
  conversationId: string | null
  persistedMessages: MessageRecord[]
  retryHeld?: (sent: SendMessageArgs, from: HeldSendOrigin) => Promise<boolean>
}

export function useStreamingChat({
  conversationId,
  persistedMessages,
  retryHeld,
}: UseStreamingChatOptions) {
  const locale = useLocale()
  const notifyTierRestrictedModel = useTierRestrictedModelToast()

  return useStreamingChatCore({
    conversationId,
    locale,
    notifyTierRestrictedModel,
    persistedMessages,
    retryHeld,
  })
}
