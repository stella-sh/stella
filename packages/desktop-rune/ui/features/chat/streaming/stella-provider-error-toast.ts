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
import { i18nFallback } from '@/shared/i18n/I18nProvider'
import { translateNow } from '@/shared/i18n/active-translator'
import { showToast, type ToastOptions } from "@/kit";
import { modelUnavailableNamesModel } from '@stella/contracts/gateway/model-unavailable'
import { STELLA_SEND_MESSAGE_EVENT, type StellaSendMessageDetail } from '@/shared/lib/stella-send-message'
import { planUsageDialog } from '@/global/billing/plan-usage-dialog-store'
import {
  detectLlmRouteFailure,
  detectLlmRouteFailureKind,
} from "@stella/contracts/llm-route-failure"
import { getProviderDisplayName } from "@stella/contracts/provider-display"
import {
  STELLA_USAGE_LIMIT_DESCRIPTIONS,
  STELLA_USAGE_LIMIT_TITLES,
} from '@stella/contracts/stella-usage-limit'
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
  classifyStellaProviderError,
  isChatGptPlanError,
  isStellaLimitOrAuthClassification,
  type StellaProviderErrorKind,
} from './stella-provider-error-classifier'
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

// A toast shows plain text, so a command in the message loses its code marks.
const stripEngineMark = (message: string) =>
  message.replace(/^\s*\[[a-z-]+\/[a-z-]+\]\s*/i, '').replace(/`/g, '').trim()

const claudeLoginEmailOf = (message: string): string | undefined =>
  /(?:login for|sign-in for|signed in to|Sign in to)\s+([^\s@]+@[^\s@]+?)(?=[.,;)]?(?:\s|$))/i.exec(
    message,
  )?.[1]

const openBilling = () => planUsageDialog.openPlans()
const openSignInDialog = () => openSignInDialogFrom('error_toast')
// The held send's own notice: the signed-out trial ran out.
const openHeldSendSignIn = () => openSignInDialogFrom('trial_used')

const openModelPicker = () => {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new Event(OPEN_MODEL_PICKER_EVENT))
}

const openAiSettings = () => {
  void import('@/shell/settings-dialog-store').then(({ settingsDialog }) =>
    settingsDialog.openAt('ai'),
  )
}

const CHATGPT_PROVIDER = 'chatgpt'

const chooseModelAction = {
  label: 'Choose model',
  onClick: openModelPicker,
}

const STELLA_COULDNT_ANSWER_TITLE = "Stella couldn't answer just now"

// Asks again in the open conversation, as the cut-off notice's Continue does.
const tryAgainAction = {
  label: 'Try again',
  onClick: () => {
    window.dispatchEvent(
      new CustomEvent<StellaSendMessageDetail>(STELLA_SEND_MESSAGE_EVENT, { detail: { text: 'Try again' } }),
    )
  },
}

const chooseLocalModelAction = {
  label: 'Choose model',
  onClick: () => openModelPickerAt('local'),
}

// Only for the kinds a Stella mark alone produces ('billing',
// 'free-allowance-exhausted', 'capability-required'): see the rule in
// stella-provider-error-classifier.ts.
const upgradeAction = {
  label: 'Upgrade',
  onClick: openBilling,
}

const signInAction = {
  label: 'Sign in',
  onClick: openSignInDialog,
}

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
  const t = options.t ?? ((key, params) => i18nFallback.t(key, params))
  const classification = classifyStellaProviderError(reason)
  const message = classification.message
  const onChatGptPlan = isChatGptPlanError(message)

  const routeFailure = detectLlmRouteFailure(message)
  const routeFailureKind = routeFailure?.kind ?? null
  if (routeFailureKind === 'missing-credential') {
    const provider = routeFailure?.provider
    if (provider === CHATGPT_PROVIDER) {
      return {
        title: 'Sign in to ChatGPT on this computer',
        description:
          'Your selected ChatGPT model needs ChatGPT signed in here. Sign in under Settings › AI plans, or pick another model.',
        variant: 'error',
        duration: 10000,
        action: { label: 'Open AI plans', onClick: openAiSettings },
        secondaryAction: chooseModelAction,
      }
    }
    const name = provider ? getProviderDisplayName(provider) : null
    return {
      title: 'Provider key needed',
      description: name
        ? `Stella could not use your selected model because its ${name} API key is missing or unreadable. Add or re-check it in Models, or pick another model.`
        : 'Stella could not use your selected model because its API key is missing or unreadable. Add or re-check it in Models, or pick another model.',
      variant: 'error',
      duration: 8000,
      action: name
        ? { label: `Add ${name} key`, onClick: () => openModelPickerAt(provider) }
        : chooseModelAction,
      secondaryAction: name ? chooseModelAction : BYOK_TOAST_ACTION,
    }
  }
  if (
    routeFailureKind === 'unknown-model' ||
    routeFailureKind === 'unsupported-provider'
  ) {
    return {
      title: 'Model unavailable',
      description:
        'Stella could not use your selected model. Choose a different model to continue.',
      variant: 'error',
      duration: 8000,
      action: chooseModelAction,
    }
  }
  if (routeFailureKind === 'no-stella-route') {
    return {
      title: 'No model available',
      description:
        'Sign in to use Stella, or add your own provider key to keep going.',
      variant: 'error',
      duration: 8000,
      action: signInAction,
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
        title: "Claude Code can't start",
        description: stripClaudeCodeMark(message),
        variant: 'error',
        duration: 15000,
      }
    case 'claude-code-usage-limit':
      return {
        title: 'Claude usage limit reached',
        description:
          stripClaudeCodeMark(message) ||
          'Your Claude plan reached its usage limit. Try again after it resets.',
        variant: 'error',
        duration: 10000,
        action: chooseModelAction,
        secondaryAction: { label: 'Open AI plans', onClick: openAiSettings },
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
        title: 'Reconnect ChatGPT',
        description:
          'Your ChatGPT sign-in has expired. Reconnect it from the model picker, or choose another model.',
        variant: 'error',
        duration: 10000,
        action: chooseModelAction,
        secondaryAction: BYOK_TOAST_ACTION,
      }
    case 'chatgpt-plan-unavailable':
      return {
        title: "ChatGPT won't run Stella on this account",
        description:
          "ChatGPT says this account or workspace can't use its plan in other apps. Connect a ChatGPT account whose plan includes Codex, or choose another model.",
        variant: 'error',
        duration: 12000,
        action: chooseModelAction,
        secondaryAction: { label: 'Open AI plans', onClick: openAiSettings },
      }
    case 'chatgpt-usage-limit':
      return {
        title: 'ChatGPT usage limit reached',
        description:
          "Your ChatGPT plan's usage limit has been reached. Choose another model now, or try again after it resets.",
        variant: 'error',
        duration: 10000,
        action: chooseModelAction,
        secondaryAction: BYOK_TOAST_ACTION,
      }
    case 'gemini-usage-limit':
      return {
        title: 'Gemini usage limit reached',
        description:
          "Your Google account's Gemini quota or AI credits ran out. Choose another model now, or try again after Google resets it.",
        variant: 'error',
        duration: 10000,
        action: chooseModelAction,
        secondaryAction: BYOK_TOAST_ACTION,
      }
    case 'gemini-login':
      return {
        title: 'Gemini is signed out on this computer',
        description:
          'Sign in with Google under Settings › AI plans, or choose another model.',
        variant: 'error',
        duration: 10000,
        action: { label: 'Open AI plans', onClick: openAiSettings },
        secondaryAction: chooseModelAction,
      }
    case 'capability-required': {
      const precise = resolveCapabilityToast(classification.capability, options)
      if (precise) return precise
      return {
        title: t('billing.capabilityRestriction.genericTitle'),
        description: t('billing.capabilityRestriction.genericDescription'),
        variant: 'error',
        duration: 8000,
        action: upgradeAction,
      }
    }
    case 'free-allowance-exhausted':
      if (connectPlanOfferEnabled()) {
        const copy = connectPlanCopy('allowance')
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
        title: STELLA_USAGE_LIMIT_TITLES.free_allowance,
        description: STELLA_USAGE_LIMIT_DESCRIPTIONS.free_allowance,
        variant: 'default',
        duration: 10000,
        action: upgradeAction,
        secondaryAction: BYOK_TOAST_ACTION,
      }
    case 'billing':
      return {
        title: STELLA_USAGE_LIMIT_TITLES.plan_limit,
        description: STELLA_USAGE_LIMIT_DESCRIPTIONS.plan_limit,
        variant: 'default',
        duration: 8000,
        action: upgradeAction,
        secondaryAction: BYOK_TOAST_ACTION,
      }
    case 'provider-usage-limit':
      return {
        title: "Your model provider's limit was reached",
        description:
          "The selected model's provider says your plan, quota or credits ran out. Choose another model, or check that account.",
        variant: 'error',
        duration: 10000,
        action: chooseModelAction,
        secondaryAction: { label: 'Open AI plans', onClick: openAiSettings },
      }
    case 'rate-limit':
      return {
        title: classification.detail
          ? 'Too many requests at once'
          : 'Model usage limit reached',
        description:
          classification.detail ??
          'This model has reached a temporary usage limit. Choose another model or try again shortly.',
        variant: 'error',
        duration: 8000,
        action: chooseModelAction,
        secondaryAction: BYOK_TOAST_ACTION,
      }
    case 'account-auth':
      return {
        title: 'Please sign in again',
        description:
          'Stella needs you to reconnect your account before continuing.',
        variant: 'error',
        duration: 8000,
        action: signInAction,
        secondaryAction: BYOK_TOAST_ACTION,
      }
    case 'provider-access':
      return {
        title: 'Provider access needed',
        description:
          'Reconnect the selected provider or choose another model to continue.',
        variant: 'error',
        duration: 9000,
        action: chooseModelAction,
        secondaryAction: BYOK_TOAST_ACTION,
      }
    case 'model-restriction':
      if (onChatGptPlan) {
        return {
          title: "This model isn't on your ChatGPT plan",
          description:
            "ChatGPT doesn't offer the selected model to this account. Choose one of your plan's models.",
          variant: 'error',
          duration: 10000,
          action: chooseModelAction,
        }
      }
      // Any provider's "model not found": never a Stella plan's doing.
      return {
        title: 'Model unavailable',
        description:
          "Stella couldn't use the selected model with its provider. Choose another model to continue.",
        variant: 'error',
        duration: 8000,
        action: chooseModelAction,
        secondaryAction: BYOK_TOAST_ACTION,
      }
    case 'context-limit':
      return {
        title: 'This chat is too long',
        description:
          'Start a new chat or remove some attachments, then try again.',
        variant: 'error',
        duration: 9000,
      }
    case 'content-blocked':
      return {
        title: 'The model could not answer that',
        description:
          'The model blocked this request. Try rewording it or choose another model.',
        variant: 'error',
        duration: 9000,
        action: chooseModelAction,
      }
    case 'local-model-unreachable':
      return {
        title: "Your local model isn't running",
        description: stripEngineMark(message),
        variant: 'error',
        duration: 15000,
        action: chooseLocalModelAction,
      }
    case 'local-model-missing':
      return {
        title: "That local model isn't installed",
        description: stripEngineMark(message),
        variant: 'error',
        duration: 15000,
        action: chooseLocalModelAction,
      }
    case 'timeout':
      return {
        title: 'The response timed out',
        description: 'The model took too long to respond. Please try again.',
        variant: 'error',
        duration: 8000,
      }
    case 'network':
      return {
        title: 'Stella could not connect',
        description: 'Check your internet connection and try again.',
        variant: 'error',
        duration: 8000,
      }
    case 'model-unavailable':
      // A model the user chose is named, with another to choose; Stella's own model never is.
      if (modelUnavailableNamesModel(classification.detail)) {
        return {
          title: 'This model is unavailable right now',
          description: classification.detail,
          variant: 'error',
          duration: 10000,
          action: chooseModelAction,
        }
      }
      return {
        title: STELLA_COULDNT_ANSWER_TITLE,
        variant: 'error',
        duration: 10000,
        action: tryAgainAction,
      }
    case 'service-unavailable':
      return {
        title: 'Stella is having trouble connecting',
        description:
          'The model service is temporarily unavailable. Please try again in a moment.',
        variant: 'error',
        duration: 7000,
      }
    case 'malformed-request':
      if (onChatGptPlan) {
        return {
          title: "ChatGPT didn't accept that request",
          description:
            'ChatGPT refused this request on your plan. Try again, or choose another model.',
          variant: 'error',
          duration: 10000,
          action: chooseModelAction,
        }
      }
      return {
        title: 'Stella could not send that request',
        description:
          'Something about the request format was not accepted. Please try again.',
        variant: 'error',
        duration: 7000,
      }
    case 'unknown':
      return {
        title: 'Stella could not finish',
        description:
          classification.detail ??
          'Stella could not finish this response. Please try again.',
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
    /** A stable id, so the caller can take the notice down again. */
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
