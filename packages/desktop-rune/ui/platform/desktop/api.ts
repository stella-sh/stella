import type { DesktopApi } from '@/shared/types/desktop'

export const getDesktopApi = (): DesktopApi | undefined => {
  return window.desktop
}

