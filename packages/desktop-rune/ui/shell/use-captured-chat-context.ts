import { useCallback, useEffect, useRef, useState } from 'react'
import { getDesktopApi } from '@/platform/desktop/api'
import type { ChatContext, ChatContextUpdate } from '@/shared/types/desktop'

type UseCapturedChatContextOptions = {
  onContextUpdate?: (
    update: ChatContextUpdate | null,
    desktopApi: NonNullable<ReturnType<typeof getDesktopApi>>,
  ) => void
}

export function normalizeChatContext(
  context: ChatContext | null,
): ChatContext | null {
  if (!context) return null
  const normalized: ChatContext = context.window
    ? context
    : {
        ...context,
        browserUrl: null,
        windowScreenshot: null,
        windowAxTree: null,
        capturePending: false,
        windowContextEnabled: undefined,
      }
  const hasWindow = Boolean(normalized.window)
  const hasBrowserUrl = Boolean(normalized.browserUrl)
  const hasSelectedText = Boolean(normalized.selectedText)
  const hasActivity = Boolean(normalized.activity?.id)
  const hasAppSelection = Boolean(
    normalized.appSelection?.snapshot ||
      normalized.appSelections?.some((selection) =>
        Boolean(selection?.snapshot),
      ),
  )
  const hasScreenshots = Boolean(normalized.regionScreenshots?.length)
  const hasFiles = Boolean(normalized.files?.length)
  const hasPastedTexts = Boolean(normalized.pastedTexts?.length)
  const hasShowCaptures = Boolean(normalized.showCaptures?.length)
  const hasPendingCapture = Boolean(normalized.capturePending)
  const hasWindowScreenshot = Boolean(normalized.windowScreenshot)
  const hasWindowAxTree = Boolean(normalized.windowAxTree?.trim())

  if (
    !hasWindow &&
    !hasBrowserUrl &&
    !hasSelectedText &&
    !hasActivity &&
    !hasAppSelection &&
    !hasScreenshots &&
    !hasFiles &&
    !hasPastedTexts &&
    !hasShowCaptures &&
    !hasPendingCapture &&
    !hasWindowScreenshot &&
    !hasWindowAxTree
  ) {
    return null
  }

  return normalized
}

export function useCapturedChatContext(options?: UseCapturedChatContextOptions) {
  const onContextUpdateRef = useRef(options?.onContextUpdate)
  onContextUpdateRef.current = options?.onContextUpdate
  const [chatContextState, setChatContextState] = useState<ChatContext | null>(null)
  const [selectedTextState, setSelectedTextState] = useState<string | null>(null)
  const chatContextRef = useRef<ChatContext | null>(null)
  const selectedTextRef = useRef<string | null>(null)
  /** True once the capture service's state is known (initial read, live event, or local commit). */
  const serviceSyncedRef = useRef(false)
  /** Monotonic counter bumped on every local commit so an older in-flight `getContext()` cannot overwrite a clear. */
  const localVersionRef = useRef(0)

  const commitContext = useCallback((nextContext: ChatContext | null) => {
    localVersionRef.current += 1
    const normalizedContext = normalizeChatContext(nextContext)
    const nextSelectedText = normalizedContext?.selectedText ?? null
    if (
      serviceSyncedRef.current &&
      Object.is(normalizedContext, chatContextRef.current) &&
      Object.is(nextSelectedText, selectedTextRef.current)
    ) {
      return
    }
    serviceSyncedRef.current = true
    chatContextRef.current = normalizedContext
    selectedTextRef.current = nextSelectedText
    setChatContextState(normalizedContext)
    setSelectedTextState(nextSelectedText)
    getDesktopApi()?.capture.setContext(normalizedContext)
  }, [])

  const setChatContext = useCallback(
    (
      value:
        | ChatContext
        | null
        | ((prev: ChatContext | null) => ChatContext | null),
    ) => {
      const nextContext =
        typeof value === 'function'
          ? value(chatContextRef.current)
          : value
      commitContext(nextContext)
    },
    [commitContext],
  )

  const setSelectedText = useCallback(
    (
      value:
        | string
        | null
        | ((prev: string | null) => string | null),
    ) => {
      const nextSelectedText =
        typeof value === 'function'
          ? value(selectedTextRef.current)
          : value

      if (serviceSyncedRef.current && Object.is(nextSelectedText, selectedTextRef.current)) {
        return
      }

      const baseContext = chatContextRef.current
      const nextContext = nextSelectedText
        ? {
            ...(baseContext ?? {
              window: null,
              browserUrl: null,
              regionScreenshots: [],
            }),
            selectedText: nextSelectedText,
          }
        : (baseContext
            ? { ...baseContext, selectedText: null }
            : null)

      commitContext(nextContext)
    },
    [commitContext],
  )

  useEffect(() => {
    const desktopApi = getDesktopApi()
    if (!desktopApi) return

    let disposed = false
    let receivedLiveUpdate = false
    const readVersion = localVersionRef.current
    const unsubscribe = desktopApi.capture.onContext((payload) => {
      if (disposed) return
      receivedLiveUpdate = true
      serviceSyncedRef.current = true
      const update = (payload as ChatContextUpdate | null) ?? null
      const context = normalizeChatContext(update?.context ?? null)
      chatContextRef.current = context
      selectedTextRef.current = context?.selectedText ?? null
      setChatContextState(context)
      setSelectedTextState(context?.selectedText ?? null)
      onContextUpdateRef.current?.(update, desktopApi)
    })

    desktopApi.capture
      .getContext()
      .then((context) => {
        if (disposed || receivedLiveUpdate || localVersionRef.current !== readVersion) return
        serviceSyncedRef.current = true
        const normalizedContext = normalizeChatContext(context)
        chatContextRef.current = normalizedContext
        selectedTextRef.current = normalizedContext?.selectedText ?? null
        setChatContextState(normalizedContext)
        setSelectedTextState(normalizedContext?.selectedText ?? null)
      })
      .catch((error) => {
        console.warn('Failed to load chat context', error)
      })

    return () => {
      disposed = true
      unsubscribe?.()
    }
  }, [])

  return {
    chatContext: chatContextState,
    setChatContext,
    selectedText: selectedTextState,
    setSelectedText,
  }
}
