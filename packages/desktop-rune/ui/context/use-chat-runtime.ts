import { useContext } from 'react'
import {
  ChatComposerContext,
  ChatRuntimeContext,
  type ChatRuntime,
} from '@/context/chat-runtime-context'

export function useChatRuntime(): ChatRuntime {
  const ctx = useContext(ChatRuntimeContext)
  if (!ctx) {
    throw new Error('useChatRuntime must be used within ChatRuntimeProvider')
  }
  return ctx
}

export function useChatComposer(): ChatRuntime["composer"] {
  const ctx = useContext(ChatComposerContext)
  if (!ctx) {
    throw new Error('useChatComposer must be used within ChatRuntimeProvider')
  }
  return ctx
}
