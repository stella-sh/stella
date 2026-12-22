import { readableInk, contrastOf } from "./readable";
import { mix } from "./color";
import { assistantBubbleSurface, camelToVar, derive, type Tokens } from "./tokens";

const SECONDARY = { dark: 8.5, light: 6.5, share: 0.66 };
const FAINT = { dark: 5.5, light: 4.5, share: 0.46 };

function firm(t: Tokens, ink: string, goal: typeof SECONDARY): string {
  const surface = assistantBubbleSurface(t);
  const text = mix(t.c.chatAssistantBubbleText, 100, surface);
  return readableInk(ink, surface, text, Math.min(t.dark ? goal.dark : goal.light, contrastOf(text, surface) * goal.share));
}

export const replyInk = (t: Tokens, ink: string): string => derive(t, `reply-ink:${ink}`, () => firm(t, ink, SECONDARY));

/** Tokens for a reply: its greys read on the bubble, not only on the page, and stay below the main text. */
export function replyTokens(t: Tokens): Tokens {
  return derive(t, "reply", (base) => {
    const c = base.c;
    const on = {
      textWeak: firm(base, c.textWeak, SECONDARY),
      textMuted: firm(base, c.textMuted, SECONDARY),
      mutedForeground: firm(base, c.mutedForeground, SECONDARY),
      textWeaker: firm(base, c.textWeaker, FAINT),
    };
    const vars = { ...base.vars };
    for (const k in on) vars[camelToVar(k)] = on[k as keyof typeof on];
    return { ...base, c: { ...c, ...on }, vars, reply: true };
  });
}