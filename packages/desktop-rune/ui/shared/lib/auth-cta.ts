import type { ToastOptions } from "@/kit";
import { openSignInDialogFrom } from '@/global/auth/sign-in-from'
import { translateNow } from '@/shared/i18n'

type ToastAction = NonNullable<ToastOptions['action']>

export const SIGN_IN_TOAST_ACTION: ToastAction = {
  get label() {
    return translateNow('common.signIn')
  },
  onClick: () => openSignInDialogFrom('error_toast'),
}

export const OPEN_SETTINGS_TOAST_ACTION: ToastAction = {
  get label() {
    return translateNow('ui.toast.openSettings')
  },
  onClick: () => {
    void import('@/shell/settings-dialog-store').then(({ settingsDialog }) => {
      settingsDialog.open()
    })
  },
}
