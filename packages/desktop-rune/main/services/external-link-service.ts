import {
  BrowserWindow,
  shell,
  type WindowOpenDetails,
  type WindowOpenResponse,
} from '../../host/platform/index.ts'

const MAX_EXTERNAL_URL_LENGTH = 4096
const EXTERNAL_OPEN_MIN_INTERVAL_MS = 300
const EXTERNAL_OPEN_WINDOW_MS = 15_000
const EXTERNAL_OPEN_MAX_PER_WINDOW = 20

export class ExternalLinkService {
  private readonly externalOpenRateBySender = new Map<
    number,
    { windowStartMs: number; count: number; lastOpenedAtMs: number }
  >()

  private trustedDevOrigin: string | null = null

  private canvasShareHandler: ((url: string) => boolean) | null = null

  setCanvasShareHandler(handler: ((url: string) => boolean) | null) {
    this.canvasShareHandler = handler
  }

  private popupHandler:
    | ((opener: BrowserWindow, details: WindowOpenDetails) => WindowOpenResponse | null)
    | null = null

  setPopupHandler(handler: NonNullable<typeof this.popupHandler>) {
    this.popupHandler = handler
  }

  private tryHandleCanvasShare(url: string) {
    try {
      return this.canvasShareHandler?.(url) ?? false
    } catch {
      return false
    }
  }

  /**
   * `scheme://host` of a URL. `URL.origin` is "null" for a custom scheme
   * like the renderer's `stella-app:`, so it can't be compared directly.
   */
  private originOf(parsed: URL) {
    return `${parsed.protocol}//${parsed.host}`
  }

  private parseUrl(value: string) {
    try {
      return new URL(value)
    } catch {
      return null
    }
  }

  isAppUrl(url: string) {
    const parsed = this.parseUrl(url)
    if (!parsed) return false
    if (parsed.protocol === 'about:' && parsed.href === 'about:blank') return true
    if (this.trustedDevOrigin && this.originOf(parsed) === this.trustedDevOrigin) {
      return true
    }
    return false
  }

  trustRendererOrigin(origin: string) {
    this.trustedDevOrigin = origin
  }

  isTrustedRendererUrl(url: string) {
    const parsed = this.parseUrl(url)
    if (!parsed) return false
    if (this.trustedDevOrigin && this.originOf(parsed) === this.trustedDevOrigin) {
      return true
    }
    return false
  }

  normalizeExternalHttpUrl(value: unknown) {
    if (typeof value !== 'string') {
      return null
    }
    const trimmed = value.trim()
    if (!trimmed || trimmed.length > MAX_EXTERNAL_URL_LENGTH) {
      return null
    }
    const parsed = this.parseUrl(trimmed)
    if (!parsed) {
      return null
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null
    }
    return trimmed
  }

  openSafeExternalUrl(value: unknown) {
    const safeUrl = this.normalizeExternalHttpUrl(value)
    if (!safeUrl) {
      return false
    }
    void shell.openExternal(safeUrl)
    return true
  }

  consumeExternalOpenBudget(senderId: number) {
    const now = performance.now()
    const existing = this.externalOpenRateBySender.get(senderId)
    if (!existing || now - existing.windowStartMs > EXTERNAL_OPEN_WINDOW_MS) {
      this.externalOpenRateBySender.set(senderId, {
        windowStartMs: now,
        count: 1,
        lastOpenedAtMs: now,
      })
      return true
    }
    if (now - existing.lastOpenedAtMs < EXTERNAL_OPEN_MIN_INTERVAL_MS) {
      return false
    }
    if (existing.count >= EXTERNAL_OPEN_MAX_PER_WINDOW) {
      return false
    }
    existing.count += 1
    existing.lastOpenedAtMs = now
    return true
  }

  clearSenderRateLimits() {
    this.externalOpenRateBySender.clear()
  }

  openUrlFromPage(url: string) {
    if (!this.isAppUrl(url) && !this.tryHandleCanvasShare(url)) {
      this.openSafeExternalUrl(url)
    }
  }

  setupExternalLinkHandlers(window: BrowserWindow) {
    window.webContents.setWindowOpenHandler((details) => {
      const popup = this.popupHandler?.(window, details)
      if (popup) return popup
      this.openUrlFromPage(details.url)
      return { action: 'deny' }
    })

    window.webContents.on('will-navigate', (event, url) => {
      if (!this.isAppUrl(url)) {
        event.preventDefault()
        this.openUrlFromPage(url)
      }
    })
  }
}
