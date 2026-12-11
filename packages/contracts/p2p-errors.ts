// The device link's errors in the user's language. The Rust core (packages/desktop-rune/p2p/src)
// and the host's link service say what went wrong in English; that sentence is the contract, so a
// computer or phone already out there keeps working with a newer screen. Each one is named here by
// a catalog key (devices.errors.*), and a sentence this table doesn't know is shown as it came.

type Params = Record<string, string | number>;
/** The screen's translators: `t` for a sentence, `tPlural` for one whose form follows `{count}`. */
export type P2pErrorI18n = {
  t: (key: string, params?: Params) => string;
  tPlural: (key: string, count: number, params?: Params) => string;
};

type Known = {
  /** The whole sentence, or a pattern whose groups are the key's parameters. */
  english: string | RegExp;
  key: string;
  /** Names for the pattern's groups, in order; a number-looking group is passed as a number. */
  params?: readonly string[];
  /** The key has plural forms, chosen by its `count` group. */
  plural?: true;
};

const KNOWN: readonly Known[] = [
  // Pairing codes (pairing.rs)
  { english: "That isn't a Stella pairing code.", key: "devices.errors.notACode" },
  { english: "That pairing code is incomplete. Copy it again.", key: "devices.errors.codeIncomplete" },
  { english: "That pairing code is damaged. Copy it again.", key: "devices.errors.codeDamaged" },
  { english: "That pairing code is from a newer Stella. Update Stella on this device.", key: "devices.errors.codeNewer" },
  { english: "That pairing code names no computer.", key: "devices.errors.codeNoComputer" },
  // Who this device trusts, on disk (store.rs)
  { english: /^can't save paired devices: /, key: "devices.errors.saveFailed" },
  { english: /^can't read paired devices /, key: "devices.errors.readFailed" },
  // Reaching the computer (client.rs)
  { english: "That's this device's own pairing code. Open it on the other device.", key: "devices.errors.ownCode" },
  { english: "Couldn't reach that computer. Check that Stella is open on it and try again.", key: "devices.errors.unreachable" },
  { english: /^Couldn't reach that computer: /, key: "devices.errors.unreachable" },
  { english: "The computer didn't answer. Check that Stella is open on it.", key: "devices.errors.noAnswerOpen" },
  { english: "The computer didn't answer.", key: "devices.errors.noAnswer" },
  { english: "The computer closed the connection.", key: "devices.errors.closed" },
  { english: "That pairing code has expired or was already used. Show a new one on the computer.", key: "devices.errors.codeUsed" },
  { english: "This device isn't paired to that computer.", key: "devices.errors.notPaired" },
  // Pairing on the same network (nearby.rs, local.rs)
  { english: /^Local network discovery isn't available here/, key: "devices.errors.nearbyUnavailable" },
  { english: "Finding computers on this network is off. Turn it on in Settings.", key: "devices.errors.nearbyOff" },
  { english: "That computer is answering another device. Try again in a moment.", key: "devices.errors.nearbyBusy" },
  { english: "That computer doesn't take nearby devices.", key: "devices.errors.nearbyRefused" },
  {
    english: "That computer only pairs nearby devices on its own network. Use its QR code or short code instead.",
    key: "devices.errors.nearbyNotLocal",
  },
  {
    english: /^That computer paused nearby pairing after too many tries\. Try again in (\d+) minutes?, or use its QR code\.$/,
    key: "devices.errors.nearbyPaused",
    params: ["count"],
    plural: true,
  },
  { english: "That computer didn't accept the request.", key: "devices.errors.nearbyDeclined" },
  { english: "That computer didn't allow it.", key: "devices.errors.nearbyDenied" },
  { english: "Enter the six digits shown on the computer.", key: "devices.errors.digitsNeeded" },
  { english: "Ask the computer again: that request ended.", key: "devices.errors.requestEnded" },
  { english: /^Those digits don't match\. (\d+) tr(?:y|ies) left\.$/, key: "devices.errors.digitsWrong", params: ["count"], plural: true },
  { english: "Those digits didn't match. Ask the computer again.", key: "devices.errors.digitsUsedUp" },
  { english: "The computer ended the request. Ask it again.", key: "devices.errors.requestEndedByComputer" },
  // Short codes (short.rs)
  {
    english: "Couldn't reach Stella's pairing service. Check the internet connection, or use the offline code.",
    key: "devices.errors.serviceUnreachable",
  },
  { english: "Short codes are off on this device. Use the offline code.", key: "devices.errors.shortOff" },
  {
    english: "Wrong tries used up the short codes for this pairing. Use the QR code, or start pairing again.",
    key: "devices.errors.shortUsedUp",
  },
  { english: "Too many codes from this network just now. Wait a minute, or use the offline code.", key: "devices.errors.tooManyCodes" },
  { english: /^Stella's pairing service refused the code \((.+)\)\. Use the offline code\.$/, key: "devices.errors.serviceRefused", params: ["status"] },
  { english: "Stella's pairing service is busy. Try again, or use the offline code.", key: "devices.errors.serviceBusy" },
  { english: "That code should be 9 letters and numbers, like K7M-Q2X-49P.", key: "devices.errors.shortFormat" },
  { english: "That code has expired or doesn't exist. Check it, or show a new one on the computer.", key: "devices.errors.shortGone" },
  { english: "Too many tries from this network just now. Wait a minute and try again.", key: "devices.errors.tooManyTries" },
  { english: "That code was already used. Show a new one on the computer.", key: "devices.errors.shortUsed" },
  {
    english: "That code doesn't match. Check it and try again, with a new code from the computer.",
    key: "devices.errors.shortMismatchNew",
  },
  { english: "That code doesn't match. Check it and try again.", key: "devices.errors.shortMismatch" },
  // The host's link service (desktop-rune/host/services/p2p)
  { english: "The device link isn't running.", key: "devices.errors.linkNotRunning" },
  { english: "Pairing didn't finish.", key: "devices.errors.pairingUnfinished" },
];

/** What a failure says, as a sentence (an Error's message, or the value itself). */
const sentence = (failure: unknown): string => {
  const raw = failure instanceof Error ? failure.message : typeof failure === "string" ? failure : String(failure);
  // An error that crossed a bridge can come prefixed ("Error: …").
  return raw.replace(/^(?:\w*Error: )+/, "").trim();
};

/** A device-link failure in the user's language; one this table doesn't know, as it came. */
export function localizeP2pError(failure: unknown, { t, tPlural }: P2pErrorI18n): string {
  const text = sentence(failure);
  for (const known of KNOWN) {
    if (typeof known.english === "string") {
      if (text === known.english) return t(known.key);
      continue;
    }
    const match = known.english.exec(text);
    if (!match) continue;
    const params: Params = {};
    (known.params ?? []).forEach((name, index) => {
      const value = match[index + 1] ?? "";
      params[name] = /^\d+$/.test(value) ? Number(value) : value;
    });
    return known.plural && typeof params.count === "number" ? tPlural(known.key, params.count, params) : t(known.key, params);
  }
  return text;
}
