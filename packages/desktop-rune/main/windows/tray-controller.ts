import { Menu, Notification, Tray, nativeImage } from '../../host/platform/index.ts'
import fs from 'fs'
import path from 'path'
import { onMainLocaleChanged, t } from '../services/i18n-service.js'
import { DESKTOP_DIR, PUBLIC_DIR } from '../app-paths.js'

type TrayControllerOptions = {
  onShowWindow: () => void
  onQuit: () => void
}

export const resolveTrayIconPath = (): string | null => {
  const candidates = [
    path.join(DESKTOP_DIR, 'build', 'icon.ico'),
    path.join(DESKTOP_DIR, 'build', 'icon.png'),
    path.join(PUBLIC_DIR, 'stella-app-icon.png'),
  ]
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null
}

export class TrayController {
  private tray: Tray | null = null
  private hintShown = false
  private unsubscribeLocale: (() => void) | null = null

  constructor(private readonly options: TrayControllerOptions) {}

  private applyLocalizedChrome(tray: Tray) {
    tray.setToolTip(t('desktop.tray.tooltip'))
    tray.setContextMenu(
      Menu.buildFromTemplate([
        {
          label: t('desktop.tray.openStella'),
          click: () => this.options.onShowWindow(),
        },
        { type: 'separator' },
        {
          label: t('desktop.tray.quitStella'),
          click: () => this.options.onQuit(),
        },
      ]),
    )
  }

  create(): Tray | null {
    if (this.tray && !this.tray.isDestroyed()) {
      return this.tray
    }

    const iconPath = resolveTrayIconPath()
    let image = iconPath
      ? nativeImage.createFromPath(iconPath)
      : nativeImage.createEmpty()
    if (image.isEmpty()) {
      console.warn(
        `[tray] No usable tray icon (resolved: ${iconPath ?? 'none'}); the tray will render a blank glyph.`,
      )
    } else if (iconPath && !iconPath.endsWith('.ico')) {
      image = image.resize({ width: 16, height: 16, quality: 'best' })
    }

    const tray = new Tray(image)
    this.applyLocalizedChrome(tray)
    this.unsubscribeLocale?.()
    this.unsubscribeLocale = onMainLocaleChanged(() => {
      if (tray.isDestroyed()) return
      this.applyLocalizedChrome(tray)
    })
    tray.on('click', () => this.options.onShowWindow())
    tray.on('double-click', () => this.options.onShowWindow())

    this.tray = tray
    return tray
  }

  notifyMinimizedToTray() {
    if (this.hintShown) return
    this.hintShown = true
    if (!this.tray || this.tray.isDestroyed()) return
    if (process.platform !== 'win32') return
    new Notification({
      title: t('desktop.tray.balloon.title'),
      body: t('desktop.tray.balloon.content'),
    }).show()
  }

  destroy() {
    this.unsubscribeLocale?.()
    this.unsubscribeLocale = null
    if (this.tray && !this.tray.isDestroyed()) {
      this.tray.destroy()
    }
    this.tray = null
  }
}
