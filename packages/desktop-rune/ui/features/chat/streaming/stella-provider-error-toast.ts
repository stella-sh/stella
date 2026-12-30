import {
  BYOK_TOAST_ACTION,
  OPEN_MODEL_PICKER_EVENT,
  openModelPickerAt,
} from '@/global/billing/byok-action'
import type { ManagedModelAudience } from '@/global/billing/audience'
import {
  buildCapabilityRestrictionToast,
  readBillingAudience,
  resolveDeniedCapability,
  type Capability,
} from '@/global/billing/capabilities'
import { translateNow } from '@/shared/i18n/active-translator'
import { showToast, type ToastOptions } from "@/kit";
import { modelUnavailableIsFinal, modelUnavailableNamesModel } from '@stella/contracts/gateway/model-unavailable'
import { modelUnavailableDetailText } from '@/features/chat/turn-notice-text'
import { STELLA_SEND_MESSAGE_EVENT, type StellaSendMessageDetail } from '@/shared/lib/stella-send-message'
import { accountMenu } from '@/shell/account-menu/account-menu-store'
import { planUsageDialog } from '@/global/billing/plan-usage-dialog-store'
import {
  detectLlmRouteFailure,
  detectLlmRouteFailureKind,
} from "@stella/contracts/llm-route-failure"
import { getProviderDisplayName } from "@stella/contracts/provider-display"
import { stellaFreeAllowanceOnOtherAccount } from '@stella/contracts/stella-usage-limit'
import {
  presentComposerNotice,
  type ComposerNoticeKind,
} from '@/features/chat/composer-notice-store'
import {
  connectPlanActionLabel,
  connectPlanCopy,
  connectPlanOfferEnabled,
  openConnectPlan,
  openEngineConnectFallback,
} from '@/features/chat/connect-plan/connect-plan'
import {
  claudeCodeKeychainUnreachableMatcher,
  geminiWarningCause,
  classifyStellaProviderError,
  isChatGptPlanError,
  isStellaLimitOrAuthClassification,
  type StellaProviderErrorKind,
} from './stella-provider-error-classifier'
import { openExternalUrl } from '@/platform/desktop/open-external'
import { engineFailureMarkOf } from '@stella/contracts/engine-failure-marks'
import { openSignInDialogFrom } from '@/global/auth/sign-in-from'

type Translate = (
  key: string,
  params?: Record<string, string | number>,
) => string

export type StellaProviderErrorToastOptions = {
  audience?: ManagedModelAudience | null
  t?: Translate
}

const stripClaudeCodeMark = (message: string) =>
  message.replace(/^\s*\[claude-code\/[a-z-]+\]\s*/i, '').trim()

const stripEngineMark = (message: string) =>
  message.replace(/^\s*\[[a-z-]+\/[a-z-]+\]\s*/i, '').replace(/`/g, '').trim()

const claudeLoginEmailOf = (message: string): string | undefined =>
  /(?:login for|sign-in for|signed in to|Sign in to)\s+([^\s@]+@[^\s@]+?)(?=[.,;)]?(?:\s|$))/i.exec(
    message,
  )?.[1]

const openBilling = () => planUsageDialog.openPlans()
const openSignInDialog = () => openSignInDialogFrom('error_toast')
const openHeldSendSignIn = () => openSignInDialogFrom('trial_used')

const openModelPicker = () => {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new Event(OPEN_MODEL_PICKER_EVENT))
}

const CHATGPT_PROVIDER = 'chatgpt'

const chooseModelAction = () => ({
  label: translateNow('chat.providerError.chooseModel'),
  onClick: openModelPicker,
})

const tryAgainAction = () => ({
  label: translateNow('common.tryAgain'),
  onClick: () => {
    window.dispatchEvent(
      new CustomEvent<StellaSendMessageDetail>(STELLA_SEND_MESSAGE_EVENT, { detail: { text: translateNow('common.tryAgain') } }),
    )
  },
})

const GOOGLE_ANTIGRAVITY_URL = 'https://antigravity.google.com/'

const openGeminiVerification = async () => {
  const status = await window.desktop?.system?.antigravityStatus?.().catch(() => undefined)
  openExternalUrl(status?.verifyUrl ?? GOOGLE_ANTIGRAVITY_URL)
}

const chooseLocalModelAction = () => ({
  label: translateNow('chat.providerError.chooseModel'),
  onClick: () => openModelPickerAt('local'),
})

const upgradeAction = () => ({
  label: translateNow('chat.providerError.upgrade'),
  onClick: openBilling,
})

const signInAction = () => ({
  label: translateNow('common.signIn'),
  onClick: openSignInDialog,
})

const openAiPlansAction = () => ({
  label: translateNow('chat.providerError.openAiPlans'),
  onClick: () => accountMenu.open(),
})

export const isStellaLimitOrAuthReason = (
  reason: string | null | undefined,
): boolean =>
  isStellaLimitOrAuthClassification(classifyStellaProviderError(reason))

const resolveCapabilityToast = (
  capability: Capability | undefined,
  options: StellaProviderErrorToastOptions,
): ToastOptions | null => {
  if (!capability) return null
  const audience =
    options.audience === undefined ? readBillingAudience() : options.audience
  const restriction = resolveDeniedCapability(audience, capability)
  if (!restriction) return null
  return buildCapabilityRestrictionToast(restriction, options.t)
}

export const resolveStellaProviderErrorToast = (
  reason: string | null | undefined,
  options: StellaProviderErrorToastOptions = {},
): ToastOptions => {
  const t = options.t ?? translateNow
  const classification = classifyStellaProviderError(reason)
  const message = classification.message
  const onChatGptPlan = isChatGptPlanError(message)

  const routeFailure = detectLlmRouteFailure(message)
  const routeFailureKind = routeFailure?.kind ?? null
  if (routeFailureKind === 'missing-credential') {
    const provider = routeFailure?.provider
    if (provider === CHATGPT_PROVIDER) {
      return {
        title: translateNow('chat.providerError.chatGptMissing.title'),
        description: translateNow('chat.providerError.chatGptMissing.description'),
        variant: 'error',
        duration: 10000,
        action: openAiPlansAction(),
        secondaryAction: chooseModelAction(),
      }
    }
    const name = provider ? getProviderDisplayName(provider) : null
    return {
      title: translateNow('chat.providerError.keyNeeded.title'),
      description: name
        ? translateNow('chat.providerError.keyNeeded.descriptionNamed', { name })
        : translateNow('chat.providerError.keyNeeded.description'),
      variant: 'error',
      duration: 8000,
      action: name
        ? { label: translateNow('chat.providerError.keyNeeded.addKey', { name }), onClick: () => openModelPickerAt(provider) }
        : chooseModelAction(),
      secondaryAction: name ? chooseModelAction() : BYOK_TOAST_ACTION,
    }
  }
  if (
    routeFailureKind === 'unknown-model' ||
    routeFailureKind === 'unsupported-provider'
  ) {
    return {
      title: translateNow('chat.providerError.modelUnavailable.title'),
      description: translateNow('chat.providerError.modelUnavailable.routeDescription'),
      variant: 'error',
      duration: 8000,
      action: chooseModelAction(),
    }
  }
  if (routeFailureKind === 'no-stella-route') {
    return {
      title: translateNow('chat.providerError.noModel.title'),
      description: translateNow('chat.providerError.noModel.description'),
      variant: 'error',
      duration: 8000,
      action: signInAction(),
      secondaryAction: BYOK_TOAST_ACTION,
    }
  }

  switch (classification.kind) {
    case 'claude-code-login': {
      const email = claudeLoginEmailOf(message)
      return {
        title: translateNow('claudeLogin.endedTitle'),
        description: email
          ? translateNow('claudeLogin.endedDescriptionEmail', { email })
          : translateNow('claudeLogin.endedDescription'),
        variant: 'error',
        duration: 10000,
      }
    }
    case 'claude-code-not-installed':
      return {
        title: translateNow('claudeInstall.chatTitle'),
        description: translateNow('claudeInstall.chatDescription'),
        variant: 'error',
        duration: 10000,
      }
    case 'claude-code-unusable':
      if (message.toLowerCase().includes(claudeCodeKeychainUnreachableMatcher)) {
        return {
          title: translateNow('claudeLogin.keychainTitle'),
          description: translateNow('claudeLogin.keychainDescription'),
          variant: 'error',
          duration: 15000,
        }
      }
      return {
        title: translateNow('chat.providerError.claudeCodeUnusable.title'),
        description: stripClaudeCodeMark(message),
        variant: 'error',
        duration: 15000,
      }
    case 'claude-code-usage-limit':
      return {
        title: translateNow('chat.providerError.claudeUsageLimit.title'),
        description:
          stripClaudeCodeMark(message) ||
          translateNow('chat.providerError.claudeUsageLimit.description'),
        variant: 'error',
        duration: 10000,
        action: chooseModelAction(),
        secondaryAction: openAiPlansAction(),
      }
    case 'sign-in-required':
      return {
        title: translateNow('chat.heldSend.title'),
        description: translateNow('chat.heldSend.description'),
        variant: 'error',
        duration: 8000,
        action: { label: translateNow('chat.heldSend.signIn'), onClick: openHeldSendSignIn },
        secondaryAction: {
          label: translateNow('chat.connectPlan.pillAction'),
          onClick: () =>
            openConnectPlan({
              conversationId: null,
              reason: 'no-engine',
              description: translateNow('chat.connectPlan.chooseBody'),
            }),
        },
      }
    case 'chatgpt-auth':
      return {
        title: translateNow('chat.providerError.chatGptAuth.title'),
        description: translateNow('chat.providerError.chatGptAuth.description'),
        variant: 'error',
        duration: 12000,
        action: openAiPlansAction(),
        secondaryAction: chooseModelAction(),
      }
    case 'chatgpt-plan-unavailable':
      return {
        title: translateNow('chat.providerError.chatGptPlanUnavailable.title'),
        description: translateNow('chat.providerError.chatGptPlanUnavailable.description'),
        variant: 'error',
        duration: 12000,
        action: chooseModelAction(),
        secondaryAction: openAiPlansAction(),
      }
    case 'chatgpt-usage-limit':
      return {
        title: translateNow('chat.providerError.chatGptUsageLimit.title'),
        description: translateNow('chat.providerError.chatGptUsageLimit.description'),
        variant: 'error',
        duration: 10000,
        action: chooseModelAction(),
        secondaryAction: BYOK_TOAST_ACTION,
      }
    case 'gemini-usage-limit':
      return {
        title: translateNow('chat.providerError.geminiUsageLimit.title'),
        description: translateNow('chat.providerError.geminiUsageLimit.description'),
        variant: 'error',
        duration: 10000,
        action: chooseModelAction(),
        secondaryAction: BYOK_TOAST_ACTION,
      }
    case 'gemini-login':
      return {
        title: translateNow('chat.providerError.geminiLogin.title'),
        description: translateNow('chat.providerError.geminiLogin.description'),
        variant: 'error',
        duration: 10000,
        action: openAiPlansAction(),
        secondaryAction: chooseModelAction(),
      }
    case 'capability-required': {
      const precise = resolveCapabilityToast(classification.capability, options)
      if (precise) return precise
      return {
        title: t('billing.capabilityRestriction.genericTitle'),
        description: t('billing.capabilityRestriction.genericDescription'),
        variant: 'error',
        duration: 8000,
        action: upgradeAction(),
      }
    }
    case 'free-allowance-exhausted':
      if (connectPlanOfferEnabled()) {
        const copy = connectPlanCopy('allowance', {
          onOtherAccount: stellaFreeAllowanceOnOtherAccount(classification.message),
        })
        return {
          title: copy.title,
          description: copy.description,
          variant: 'default',
          duration: 10000,
          action: { label: t('chat.connectPlan.plans'), onClick: openBilling },
          secondaryAction: { label: connectPlanActionLabel(), onClick: openEngineConnectFallback },
        }
      }
      return {
        title: translateNow('chat.connectPlan.outTitle'),
        description: translateNow('chat.connectPlan.outBody'),
        variant: 'default',
        duration: 10000,
        action: upgradeAction(),
        secondaryAction: BYOK_TOAST_ACTION,
      }
    case 'billing':
      return {
        title: translateNow('billing.v3.usage.outTitle'),
        description: translateNow('chat.providerError.planLimit.description'),
        variant: 'default',
        duration: 8000,
        action: upgradeAction(),
        secondaryAction: BYOK_TOAST_ACTION,
      }
    case 'provider-usage-limit':
      return {
        title: translateNow('chat.providerError.providerUsageLimit.title'),
        description: translateNow('chat.providerError.providerUsageLimit.description'),
        variant: 'error',
        duration: 10000,
        action: chooseModelAction(),
        secondaryAction: openAiPlansAction(),
      }
    case 'rate-limit':
      return {
        title: classification.detail
          ? translateNow('chat.providerError.rateLimit.tooManyTitle')
          : translateNow('chat.providerError.rateLimit.title'),
        description:
          classification.detail ??
          translateNow('chat.providerError.rateLimit.description'),
        variant: 'error',
        duration: 8000,
        action: chooseModelAction(),
        secondaryAction: BYOK_TOAST_ACTION,
      }
    case 'account-auth':
      return {
        title: translateNow('chat.providerError.accountAuth.title'),
        description: translateNow('chat.providerError.accountAuth.description'),
        variant: 'error',
        duration: 8000,
        action: signInAction(),
        secondaryAction: BYOK_TOAST_ACTION,
      }
    case 'provider-access':
      if (engineFailureMarkOf(message)?.engine === 'antigravity' && geminiWarningCause(message.toLowerCase()) === 'verification_required') {
        return {
          title: translateNow('chat.providerError.geminiVerify.title'),
          description: translateNow('chat.providerError.geminiVerify.description'),
          variant: 'error',
          duration: 15000,
          action: {
            label: translateNow('chat.providerError.geminiVerify.action'),
            onClick: () => void openGeminiVerification(),
          },
          secondaryAction: chooseModelAction(),
        }
      }
      return {
        title: classification.detail
          ? translateNow('chat.providerError.couldntAnswer.title')
          : translateNow('chat.providerError.providerAccess.title'),
        description: classification.detail ?? translateNow('chat.providerError.providerAccess.description'),
        variant: 'error',
        duration: 9000,
        ...(classification.accessRefusedByGateway ? {} : { action: chooseModelAction() }),
        ...(classification.detail ? {} : { secondaryAction: BYOK_TOAST_ACTION }),
      }
    case 'model-restriction':
      if (onChatGptPlan) {
        return {
          title: translateNow('chat.providerError.chatGptModelRestriction.title'),
          description: translateNow('chat.providerError.chatGptModelRestriction.description'),
          variant: 'error',
          duration: 10000,
          action: chooseModelAction(),
        }
      }
      return {
        title: translateNow('chat.providerError.modelUnavailable.title'),
        description: classification.detail ?? translateNow('chat.providerError.modelUnavailable.description'),
        variant: 'error',
        duration: 8000,
        action: chooseModelAction(),
        secondaryAction: BYOK_TOAST_ACTION,
      }
    case 'context-limit':
      return {
        title: translateNow('chat.providerError.contextLimit.title'),
        description: translateNow('chat.providerError.contextLimit.description'),
        variant: 'error',
        duration: 9000,
      }
    case 'content-blocked':
      return {
        title: translateNow('chat.providerError.contentBlocked.title'),
        description: translateNow('chat.providerError.contentBlocked.description'),
        variant: 'error',
        duration: 9000,
        action: chooseModelAction(),
      }
    case 'local-model-unreachable':
      return {
        title: translateNow('chat.providerError.localModelUnreachable.title'),
        description: stripEngineMark(message),
        variant: 'error',
        duration: 15000,
        action: chooseLocalModelAction(),
      }
    case 'local-model-missing':
      return {
        title: translateNow('chat.providerError.localModelMissing.title'),
        description: stripEngineMark(message),
        variant: 'error',
        duration: 15000,
        action: chooseLocalModelAction(),
      }
    case 'timeout':
      return {
        title: translateNow('chat.providerError.timeout.title'),
        description: translateNow('chat.providerError.timeout.description'),
        variant: 'error',
        duration: 8000,
      }
    case 'network':
      return {
        title: translateNow('chat.providerError.network.title'),
        description: translateNow('chat.providerError.network.description'),
        variant: 'error',
        duration: 8000,
      }
    case 'model-unavailable':
      if (modelUnavailableNamesModel(classification.detail)) {
        return {
          title: translateNow('chat.providerError.modelUnavailableNow.title'),
          description: modelUnavailableDetailText(classification.detail!),
          variant: 'error',
          duration: 10000,
          action: chooseModelAction(),
        }
      }
      // A sentence a retry can't change: said as it is, with nothing to try again.
      if (modelUnavailableIsFinal(classification.message)) {
        return {
          title: classification.detail ?? classification.message,
          variant: 'error',
          duration: 10000,
        }
      }
      return {
        title: translateNow('chat.providerError.couldntAnswer.title'),
        variant: 'error',
        duration: 10000,
        action: tryAgainAction(),
      }
    case 'service-unavailable':
      return {
        title: translateNow('chat.providerError.serviceUnavailable.title'),
        description: translateNow('chat.providerError.serviceUnavailable.description'),
        variant: 'error',
        duration: 7000,
        action: tryAgainAction(),
      }
    case 'malformed-request':
      if (onChatGptPlan) {
        return {
          title: translateNow('chat.providerError.chatGptMalformed.title'),
          description: translateNow('chat.providerError.chatGptMalformed.description'),
          variant: 'error',
          duration: 10000,
          action: chooseModelAction(),
        }
      }
      return {
        title: translateNow('chat.providerError.malformed.title'),
        description: translateNow('chat.providerError.malformed.description'),
        variant: 'error',
        duration: 7000,
      }
    case 'unknown':
      return {
        title: translateNow('chat.providerError.unknown.title'),
        description:
          classification.detail ??
          translateNow('chat.providerError.unknown.description'),
        variant: 'error',
        duration: 10000,
      }
  }
}

const COMPOSER_NOTICE_KIND_BY_ERROR: Partial<
  Record<StellaProviderErrorKind, ComposerNoticeKind>
> = {
  'sign-in-required': 'sign-in',
  'account-auth': 'sign-in',
  'claude-code-login': 'sign-in',
  'claude-code-not-installed': 'sign-in',
  'claude-code-usage-limit': 'limit',
  billing: 'upgrade',
  'free-allowance-exhausted': 'upgrade',
  'capability-required': 'upgrade',
  'model-restriction': 'provider',
  'rate-limit': 'limit',
  'model-unavailable': 'limit',
  'provider-usage-limit': 'limit',
  'chatgpt-usage-limit': 'limit',
  'gemini-usage-limit': 'limit',
  'chatgpt-auth': 'provider',
  'chatgpt-plan-unavailable': 'provider',
  'gemini-login': 'provider',
  'provider-access': 'provider',
}

export const resolveStellaProviderErrorNoticeKind = (
  reason: string | null | undefined,
): ComposerNoticeKind | null => {
  const classification = classifyStellaProviderError(reason)
  const routeFailureKind = detectLlmRouteFailureKind(classification.message)
  if (routeFailureKind === 'no-stella-route') return 'sign-in'
  if (
    routeFailureKind === 'missing-credential' ||
    routeFailureKind === 'unknown-model' ||
    routeFailureKind === 'unsupported-provider'
  ) {
    return 'provider'
  }
  return COMPOSER_NOTICE_KIND_BY_ERROR[classification.kind] ?? null
}

export const presentStellaProviderError = (
  reason: string | null | undefined,
  options: StellaProviderErrorToastOptions & {
    conversationId?: string | null
    noticeId?: string
  } = {},
): void => {
  const toast = resolveStellaProviderErrorToast(reason, options)
  const kind = resolveStellaProviderErrorNoticeKind(reason)
  const classification = classifyStellaProviderError(reason)
  if (!kind) {
    showToast(toast)
    return
  }
  presentComposerNotice(
    {
      ...(options.noticeId ? { id: options.noticeId } : {}),
      conversationId: options.conversationId ?? null,
      kind,
      title: toast.title ?? '',
      description: toast.description,
      action: toast.action,
      secondaryAction: toast.secondaryAction,
      ...(classification.kind === 'claude-code-login'
        ? { claudeSignIn: { email: claudeLoginEmailOf(classification.message) } }
        : classification.kind === 'claude-code-not-installed'
          ? { claudeSignIn: {} }
          : {}),
    },
    toast,
  )
}
