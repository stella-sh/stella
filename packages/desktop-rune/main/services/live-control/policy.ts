import type { Action, Control, Frame } from './types.js';

// AX titles can be arbitrary document or page content, not just captions. Only
// pass vocabulary or names the person already supplied to the planner. Never
// pass the window title, AX identifiers, values, digests, or static text.
const vocabulary = new Set((
  'next previous back forward first last page tab left right up down scroll zoom in out ' +
  'today tomorrow week month year day calendar time date show hide more less details info ' +
  'menu sidebar panel home library settings preferences history search filter sort view ' +
  'all starred favorites inbox archive drafts mail messages files photos videos music ' +
  'list grid table map chart preview results new open edit close cancel done apply save ' +
  'copy paste rename move share delete add remove send post publish submit continue ' +
  'play pause stop rewind skip shuffle repeat mute volume fullscreen help options tools ' +
  'name title subject description notes address location city from to text field ' +
  'light dark appearance system language general account profile notifications ' +
  'red orange yellow green blue purple pink gray black white color'
).split(' '));

const hiddenCharacters = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const credentials = /\b(?:pass(?:word|code|key)s?|pin|security code|sign[ -]?in|log[ -]?in|otp|2fa|mfa|cvv|cvc|ssn|one[- ]time|verification code|recovery (?:key|phrase|code)|seed phrase|private key|api[ -]?key|secret|bearer|token|credit card|debit card|card number|bank account)\b|密码|验证码|パスワード|contraseña|mot de passe|passwort|senha|парол/iu;
const privateData = /[\w.+-]+@\S+|(?:https?|file):\/\/|(?:\d[ .()-]?){6,}|[\w-]{24,}|\b(?:sk-|gh[pousr]_|xox[baprs]-)/iu;
const dangerousField = /\b(?:terminal|shell|console|command|script|code editor|address bar|url|location bar|web address|omnibox|search or enter|search or type)\b/iu;
const normal = (s: string) => s.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

export const hasCredentialHint = (text: string) => credentials.test(normal(text));

export const unsafeDirection = (s: string) =>
  s.length > 800 || hiddenCharacters.test(s) || credentials.test(normal(s)) || privateData.test(normal(s));

export function plannerControls(frame: Frame, direction: string): Control[] {
  return frame.controls.filter(c => c.pressable || c.editable || c.scrollable || c.focused).map(c => {
    const name = normal(c.label);
    const words = name.split(' ');
    const disclosed = name.length <= 60 && !unsafeDirection(name) && (
      normal(direction).includes(name) || (words.length <= 4 && words.every(word => vocabulary.has(word)))
    );
    const { id, focused, editable, pressable, scrollable, selected } = c;
    return { id, role: /^AX[A-Za-z]+$/.test(c.role) ? c.role : 'control',
      label: disclosed ? name : '', focused, editable, pressable, scrollable, selected };
  });
}

// The fast path is deliberately literal. It never fuzzy-clicks a similar
// name, splits text to type into commands, or infers a future element id.
type DirectStep =
  | { kind: 'click'; label: string }
  | { kind: 'fill'; label: string; text: string }
  | { kind: 'scroll'; direction: 'up' | 'down' }
  | { kind: 'key'; key: Extract<Action, {kind: 'key'}>['key'] };
const keys = ['Up', 'Down', 'Left', 'Right', 'Escape', 'Return', 'Tab', 'Space'] as const;
const unquote = (s: string) => s.trim().replace(/^(?:"(.*)"|“(.*)”|'(.*)')$/, (_, a, b, c) => a ?? b ?? c);
function parseStep(raw: string): DirectStep | undefined {
  const s = raw.trim().replace(/^please\s+/i, '');
  const fill = /^(?:type|enter|put)\s+(.+?)(?:\s+in(?:to)?\s+(?:the\s+)?(.+?)(?:\s+field)?)?$/i.exec(s);
  if (fill) return { kind: 'fill', label: unquote(fill[2] ?? ''), text: unquote(fill[1]) };
  const spoken = s.replace(/[.!?]+$/, '');
  const scroll = /^scroll (up|down)$/i.exec(spoken);
  if (scroll) return { kind: 'scroll', direction: normal(scroll[1]) === 'up' ? 'up' : 'down' };
  const keyName = normal(spoken).replace(/^press (?:the )?/, '').replace(/ key$/, '').replace(/^enter$/, 'return');
  const key = keys.find(k => normal(k) === keyName);
  if (key && /^press /i.test(spoken)) return { kind: 'key', key };
  const click = /^(?:click(?: on)?|tap|select|press|choose)\s+(?:the\s+)?(.+?)(?:\s+button)?$/i.exec(spoken);
  if (click) return { kind: 'click', label: unquote(click[1]) };
  return undefined;
}

export function directSteps(direction: string): DirectStep[] | undefined {
  // A quoted or unquoted fill is one literal, never executable syntax. Let
  // the planner disambiguate instructions combining writing and other actions.
  const parts = direction.split(/,?\s+(?:and\s+)?then\s+/i);
  if (parts.length > 12 || (parts.length > 1 && /\b(?:type|enter|put)\s/i.test(direction))) return;
  const steps: DirectStep[] = [];
  for (const part of parts) {
    const step = parseStep(part);
    if (!step || (step.kind === 'fill' && !step.text)) return;
    steps.push(step);
  }
  return steps;
}

export function resolveDirect(step: DirectStep, frame: Frame): Action | 'ambiguous' | 'missing' {
  const matches = frame.controls.filter(c => {
    switch (step.kind) {
      case 'click': return c.pressable && !!step.label && normal(c.label) === normal(step.label);
      case 'fill': return c.editable && (step.label ? normal(c.label) === normal(step.label) : c.focused);
      case 'scroll': return c.scrollable;
      case 'key': return c.focused;
    }
  });
  if (!matches.length) return 'missing';
  if (matches.length > 1) return 'ambiguous';
  const { id } = matches[0];
  switch (step.kind) {
    case 'click': return { kind: 'click', id };
    case 'scroll': return { kind: 'scroll', id, direction: step.direction };
    case 'fill': return { kind: 'fill', id, text: step.text };
    case 'key': return { kind: 'key', id, key: step.key };
  }
}

// Approval is a property of a specific action, not of a direction or model
// answer. Unknown buttons, edits, activation keys, and inferred writes all
// default to an exact, one-use confirmation. Nothing can type a secret.
const navigation = /^(?:(?:next|previous)(?: page| tab)?|back|forward|zoom in|zoom out|show details|hide details|preview|expand|collapse|scroll up|scroll down|list view|grid view)$/i;
export function reviewAction(frame: Frame, action: Action, direction: string, literal: boolean) {
  const target = frame.controls.find(c => c.id === action.id);
  if (!target || unsafeDirection(target.label) || target.label.length > 80) return;
  const name = target.label.trim();
  const label = name ? `“${name}”` : 'the focused field';
  if ((action.kind === 'click' || action.kind === 'fill') && name &&
      frame.controls.some(c => c.id !== target.id && normal(c.label) === normal(name) &&
        (action.kind === 'click' ? c.pressable : c.editable))) return;
  switch (action.kind) {
    case 'click': {
      if (!target.pressable || !name) return;
      return { description: `Click ${label}`, confirm: !literal || !navigation.test(name), history: 'Click' };
    }
    case 'scroll': {
      if (!target.scrollable || !['up', 'down'].includes(action.direction)) return;
      const description = `Scroll ${action.direction}`;
      return { description, confirm: false, history: description };
    }
    case 'key': {
      if (!target.focused || !keys.includes(action.key) || dangerousField.test(name)) return;
      const description = `Press ${action.key}${name ? ` on ${label}` : ''}`;
      return { description, confirm: !literal || !['Up', 'Down', 'Left', 'Right', 'Tab'].includes(action.key), history: `Press ${action.key}` };
    }
    case 'fill': {
      if (!target.editable || (!name && !target.focused) || dangerousField.test(name) ||
        !action.text.trim() || !direction.includes(action.text) || action.text.length > 100 || unsafeDirection(action.text)) return;
      return { description: `Set ${label} to “${action.text}”`, confirm: !literal || !/^search$/i.test(name), history: 'Set field' };
    }
  }
}
