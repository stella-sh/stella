import type { KeyEvent } from "../../host/rune-jsx/props";

const mac = process.platform === "darwin";

const LETTERS = "abcdefghijklmnopqrstuvwxyz".split("");
const DIGITS = "0123456789".split("");
const PUNCTUATION = ["-", "=", "[", "]", "\\", ";", "'", ",", ".", "/", "`"];
const SHIFTED: Record<string, string> = {
  "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0",
  _: "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";", "\"": "'", "<": ",", ">": ".", "?": "/", "~": "`",
};
const OPTION: Record<string, string> = mac
  ? {
      å: "a", "∫": "b", ç: "c", "∂": "d", ƒ: "f", "©": "g", "˙": "h", "∆": "j", "˚": "k", "¬": "l", µ: "m",
      ø: "o", π: "p", œ: "q", "®": "r", ß: "s", "†": "t", "√": "v", "∑": "w", "≈": "x", "¥": "y", Ω: "z",
      "¡": "1", "™": "2", "£": "3", "¢": "4", "∞": "5", "§": "6", "¶": "7", "•": "8", ª: "9", º: "0",
      "–": "-", "≠": "=", "“": "[", "‘": "]", "«": "\\", "…": ";", æ: "'", "≤": ",", "≥": ".", "÷": "/",
      " ": "Space",
    }
  : {};
const NAMED: Record<string, string> = {
  " ": "Space", Enter: "Enter", Tab: "Tab", Backspace: "Backspace", Delete: "Delete", Insert: "Insert",
  Home: "Home", End: "End", PageUp: "PageUp", PageDown: "PageDown",
  ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right",
};
const FUNCTION_KEYS = Array.from({ length: 24 }, (_, i) => `F${i + 1}`);

const KEY_CHORDS = [
  ...LETTERS, ...DIGITS, ...PUNCTUATION, ...Object.keys(SHIFTED), ...Object.keys(OPTION),
  "space", "Enter", "Tab", "Backspace", "Delete", "Insert", "Home", "End", "PageUp", "PageDown",
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", ...FUNCTION_KEYS,
];

const MODIFIERS = mac ? ["mod", "ctrl", "alt", "shift"] : ["mod", "alt", "shift"];
const MODIFIER_SETS = Array.from({ length: 1 << MODIFIERS.length }, (_, bits) => MODIFIERS.filter((_, i) => bits & (1 << i)));

let recordable: string[] | undefined;
const recordableChords = () =>
  (recordable ??= ["Escape", ...MODIFIER_SETS.flatMap((mods) => KEY_CHORDS.map((key) => [...mods, key].join("+")))]);

function acceleratorKey(e: KeyEvent): string | null {
  const key = e.key;
  if (NAMED[key]) return NAMED[key];
  if (/^F\d{1,2}$/.test(key)) return key;
  if (key.length !== 1) return null;
  if (/^[a-z]$/i.test(key)) return key.toUpperCase();
  if (/^\d$/.test(key) || PUNCTUATION.includes(key)) return key;
  if (SHIFTED[key] && e.mods.shift) return SHIFTED[key];
  if (OPTION[key] && e.mods.alt) return OPTION[key].length === 1 ? OPTION[key].toUpperCase() : OPTION[key];
  return null;
}

export function keyEventToAccelerator(e: KeyEvent): string | null {
  const key = acceleratorKey(e);
  if (!key) return null;
  const { mods } = e;
  const control = mac ? mods.ctrl : mods.ctrl || mods.mod;
  const command = mac ? mods.mod || mods.meta : mods.meta;
  if (!control && !command && !mods.alt && !/^F\d/.test(key)) return null;
  const parts: string[] = [];
  if (control) parts.push("Control");
  if (mods.alt) parts.push("Alt");
  if (mods.shift) parts.push("Shift");
  if (command) parts.push("Command");
  parts.push(key);
  return parts.join("+");
}

export type ShortcutRecorderProps = {
  focusable: true;
  autoFocus: true;
  keys: string[];
  onKey: (e: KeyEvent) => void;
  onFocus: (focused: boolean) => void;
};

export function shortcutRecorderProps(
  onRecord: (accelerator: string) => void,
  onCancel: () => void,
  options: { modifierTap?: "Alt" } = {},
): ShortcutRecorderProps {
  const tap = options.modifierTap;
  return {
    focusable: true,
    autoFocus: true,
    keys: tap ? [...recordableChords(), tap] : recordableChords(),
    onKey: (e) => {
      if (e.key === "Escape" && !e.mods.mod && !e.mods.alt && !e.mods.shift && !e.mods.ctrl) {
        onCancel();
        return;
      }
      if (tap && e.chord === tap) {
        onRecord(tap);
        return;
      }
      const accelerator = keyEventToAccelerator(e);
      if (accelerator) onRecord(accelerator);
    },
    onFocus: (focused) => {
      if (!focused) onCancel();
    },
  };
}
