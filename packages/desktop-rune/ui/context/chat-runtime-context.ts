import { createContext } from 'react'
import type { useFullShellChat } from '@/shell/use-full-shell-chat'

export type ChatRuntime = ReturnType<typeof useFullShellChat>["runtime"]

export const ChatRuntimeContext = createContext<ChatRuntime | null>(null)

/** The runtime's composer alone, for what has no use for the conversation and shouldn't render as it grows. */
export const ChatComposerContext = createContext<ChatRuntime["composer"] | null>(null)
