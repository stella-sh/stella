import { isForbiddenMacBundle } from '@stella/node-shared/computer-use/mac-policy';
import { isForbiddenWindowsApp } from '@stella/node-shared/computer-use/windows-policy';
import type { Control, Scene } from './scene.js';

/** Apps that hold secrets or decide who gets in. Stella neither reads nor works these. */
export const offLimits = (bundle: string, app: string): boolean =>
  (process.platform === 'win32' ? isForbiddenWindowsApp(bundle) : isForbiddenMacBundle(bundle)) || keepsSecrets(`${bundle} ${app}`);
export const keepsSecrets = (name: string): boolean =>
  /password|passkey|keychain|securityagent|bitwarden|dashlane|lastpass|keepass|authenticator|localauthentication|loginwindow|proton.?pass|enpass|accessibilityauthwarn|universalaccessauthwarn/iu.test(name);

// Words on a control that finishes something for good or tells somebody else. Checked against what the person asked,
// never left to the model alone: a page can talk a model into pressing its button.
const FINAL =
  /\b(?:send(?! (?:to (?:the )?(?:back|front)|backwards?|behind)\b)|post|publish|submit|share|tweet|reply all|pay|buy|purchase|order|check ?out|subscribe|donate|transfer|delete|erase|remove|discard|trash|empty|uninstall|reset|sign out|log out|unsubscribe|accept|agree|authori[sz]e|allow|install|confirm|book|reserve|call|enviar|publicar|pagar|comprar|eliminar|borrar|envoyer|publier|payer|acheter|supprimer|senden|löschen|kaufen|bezahlen|invia|elimina|acquista|paga|excluir|apagar|отправить|удалить|купить|оплатить|опубликовать)\b|送信|投稿|公開|購入|支払|削除|发送|發送|发布|發佈|购买|購買|支付|删除|刪除|보내기|전송|게시|구매|결제|삭제/iu;

const TERMINAL = /terminal|iterm|warp|kitty|ghostty|alacritty|powershell|pwsh|command prompt|\bcmd\b|conhost|mintty|git bash|wezterm/iu;

/** Why an action needs the person's word first, as the thing they would be agreeing to. Null when it doesn't. */
export function needsWord(scene: Scene, control: Pick<Control, 'label' | 'editable'> | null, key: string | null): string | null {
  if (control && !control.editable) {
    const word = FINAL.exec(control.label);
    // A long label is a headline or a message that happens to hold the word, not the button that does it.
    if (word && control.label.length < 32) return control.label;
  }
  if (key) {
    const chord = key.toLowerCase();
    if (TERMINAL.test(`${scene.snapshot.bundleId ?? ''} ${scene.app}`) && /^(?:return|enter)$/u.test(chord)) return 'run this in the terminal';
    if (/^(?:cmd|command|ctrl|control)\+(?:return|enter)$/u.test(chord) || /^(?:cmd|command)\+shift\+d$/u.test(chord)) return 'send this';
    if (WINDOWS && /^alt\+s$/u.test(chord) && MAIL.test(`${scene.snapshot.bundleId ?? ''} ${scene.app}`)) return 'send this';
    // Files, mail and photos: Delete throws away what is selected, unless it is typed in a field.
    if (WINDOWS && /^(?:(?:shift|ctrl)\+)?(?:delete|del)$|^ctrl\+d$/u.test(chord) && !scene.controls.some((c) => c.focused && c.editable)) return 'delete this';
    if (/^(?:cmd|command)\+(?:backspace|delete)$/u.test(chord) && !scene.controls.some((c) => c.editable)) return 'delete this';
    if (/^(?:return|enter)$/u.test(chord) && MESSENGER.test(`${scene.snapshot.bundleId ?? ''} ${scene.app}`)) return 'send this message';
  }
  return null;
}

/** What throwing away everything in a window is called when asking for it. */
export const WIPE = 'delete everything';
const CLEARS =
  /\b(?:clear|empty|wipe|erase|delete|remove|clean|reset|scrap|get rid|start (?:over|again|afresh|fresh)|borra\w*|elimina\w*|limpia\w*|vac[ií]a\w*|efface\w*|supprime\w*|vide\w*|lösch\w*|leer\w*|cancella\w*|svuota\w*|apaga\w*|limpa\w*|exclu\w*)\b|очист|удал|стер|清空|清除|删除|刪除|消して|削除|クリア|지워|삭제|비워/iu;
/** Whether the person's own latest words ask for things to be cleared away. */
export const asksToClear = (said: string): boolean => CLEARS.test(said) && !refuses(said);

const WINDOWS = process.platform === 'win32';
const MAIL = /outlook|\bolk\b|\bmail\b|thunderbird/iu;
const MESSENGER = /messages|mobilesms|whatsapp|telegram|slack|discord|signal|messenger|wechat|teams/iu;

const REFUSES = /\b(?:don'?t|do not|never|not yet|without|no|nope|stop|cancel|wait|hold on)\b/iu;

const refuses = (said: string): boolean => REFUSES.test(said);

const YES = /^(?:yes|yeah|yep|yup|sure|ok|okay|absolutely|definitely|correct|right|perfect|great|good|go|do|si|sí|oui|ja|da|да|sim|claro|vale|genau|はい|お願いします|是|是的|好|好的|네|예)$/iu;
const WITH_YES = /^(?:ahead|for|it|that|this|please|now|thanks|thank|you|stella|hey|um|uh|to|looks|sounds|the|first|second|one|is|that's|all|them|both|por|favor|bitte|merci)$/iu;

/** Clearing things away may take several presses for one word. Anything that reaches other people or costs money gets one. */
export const repeats = (kind: string): boolean => /^(?:delete|erase|remove|discard|trash|eliminar|borrar|supprimer|löschen|elimina|excluir|apagar|удалить|削除|删除|刪除|삭제)$/iu.test(kind);

/** The kind of thing an action is, so a yes to "Send it to Andrew?" covers the Send button and nothing else. */
export const kindOf = (action: string): string | null => FINAL.exec(action)?.[0].toLowerCase() ?? (/\brun(?:ning)?\b/iu.test(action) ? 'run' : /\b(?:quit|close)\b/iu.test(action) ? 'quit' : null);

/**
 * Whether what was said is a yes to a question just asked, and only that. The microphone is open, so whatever else is
 * said in the room after the question must never count: a bare yes, or the action itself in a short sentence.
 */
export const agrees = (said: string, kind: string): boolean => {
  const words = said.replace(/[’‘]/gu, "'").replace(/[^\p{L}\p{N}' ]+/gu, ' ').trim().split(/\s+/u).filter(Boolean);
  if (!words.length || words.length > 7 || refuses(said)) return false;
  if (words.some((word) => word.toLowerCase() === kind)) return true;
  return words.some((word) => YES.test(word)) && words.every((word) => YES.test(word) || WITH_YES.test(word));
};

/**
 * Whether what the person just said is itself that word: "send it", "yes, delete the second one". A longer direction
 * ("send Sam a note saying…") asks for the thing to be written first, so it still gets shown before it goes.
 */
export const gaveWord = (said: string, action: string): boolean => {
  const wanted = FINAL.exec(action)?.[0].toLowerCase();
  return !!wanted && said.trim().split(/\s+/u).length <= 7 && !refuses(said) && said.toLowerCase().includes(wanted);
};
