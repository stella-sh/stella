import type { ToastOptions } from "@/kit";
import { openSignInDialogFrom } from '@/global/auth/sign-in-from'

type ToastAction = NonNullable<ToastOptions['action']>

export const SIGN_IN_TOAST_ACTION: ToastAction = {
  label: 'Sign in',
  onClick: () => openSignInDialogFrom('error_toast'),
}

export const OPEN_SETTINGS_TOAST_ACTION: ToastAction = {
  label: 'Open settings',
  onClick: () => {
    void import('@/shell/settings-dialog-store').then(({ settingsDialog }) => {
      settingsDialog.open()
    })
  },
}
