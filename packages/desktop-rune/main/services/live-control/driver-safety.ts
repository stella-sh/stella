import { isForbiddenMacBundle } from '@stella/node-shared/computer-use/mac-policy';
import { hasCredentialHint } from './policy.js';

const messages = {
  unavailable: 'Stella couldn’t read this window. Check Accessibility access and try again.',
  protected: 'This app or form may contain sensitive information. Take over here.',
  stale: 'The window or its controls changed. Select the window and try again.',
  unsupported: 'This control doesn’t offer a safe Accessibility action. Take over here.',
  failed: 'The app didn’t confirm the action. Check the window before trying again.',
};

export class LiveDriverError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = 'LiveDriverError';
  }
}

export function requireCurrent(condition: unknown): asserts condition {
  if (!condition) throw new LiveDriverError('stale');
}

export function protectedApp(bundle: string, app: string) {
  return isForbiddenMacBundle(bundle) || /^com\.stella\./i.test(bundle) ||
    /^(?:stella|terminal|iterm2|warp|kitty|ghostty|alacritty|script editor|automator|console|shortcuts|system settings)$/i.test(app) ||
    /password|passkey|keychain|securityagent|bitwarden|dashlane|lastpass|keepass|authenticator|localauthentication|loginwindow|wallet|proton.?pass|enpass|\bterminal\b|iterm2|ghostty|osascript|scripteditor|automator|shortcuts/i.test(`${bundle} ${app}`);
}

// Keep desktop_automation.swift's baseForbiddenUrlSubstrings check even
// though live actions don't enter its fallback-capable command handlers.
const forbiddenUrls = [
  'accounts.google.com/signin', 'appleid.apple.com', 'login.microsoftonline.com',
  'secure.bankofamerica.com', 'wellsfargo.com/online-banking', 'chase.com/digital',
  'paypal.com/signin', 'stripe.com/login', 'github.com/login', 'auth0.com/login', 'okta.com/login',
];
export function checkContext(text: string) {
  const value = text.normalize('NFKC').toLowerCase().replace(/\p{Cf}/gu, '');
  const extra = process.env.STELLA_COMPUTER_FORBIDDEN_URL_SUBSTRINGS?.split(',') ?? [];
  if (forbiddenUrls.some(part => value.includes(part)) ||
      extra.some(part => part.trim() && value.includes(part.trim().toLowerCase())) ||
      /securetextfield|passw(?:or)?d|passphrase|passcode|passkey|one.?time.?code|security.?code|credit.?card|verification.?code|\bpin\b/iu.test(value) ||
      hasCredentialHint(value.replace(/[_-]/g, ' '))) throw new LiveDriverError('protected');
}
