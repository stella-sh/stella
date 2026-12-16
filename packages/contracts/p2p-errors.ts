type Params = Record<string, string | number>;
export type P2pErrorI18n = {
  t: (key: string, params?: Params) => string;
  tPlural: (key: string, count: number, params?: Params) => string;
};

type Known = {
  english: string | RegExp;
  key: string;
};

const KNOWN: readonly Known[] = [
  { english: /^Couldn't reach (?:the relay|Stella's pairing service)\./, key: "devices.errors.connection" },
  { english: /^Stella's pairing service (?:refused the code|is busy)/, key: "devices.errors.connection" },
  { english: "That isn't a Stella pairing code.", key: "devices.errors.notACode" },
  { english: "That pairing code is incomplete. Copy it again.", key: "devices.errors.codeIncomplete" },
  { english: "That pairing code is damaged. Copy it again.", key: "devices.errors.codeDamaged" },
  { english: "That pairing code is from a newer Stella. Update Stella on this device.", key: "devices.errors.codeNewer" },
  { english: "That pairing code names no computer.", key: "devices.errors.codeNoComputer" },
  { english: /^can't save paired devices: /, key: "devices.errors.saveFailed" },
  { english: /^can't read paired devices /, key: "devices.errors.readFailed" },
  { english: "That's this device's own pairing code. Open it on the other device.", key: "devices.errors.ownCode" },
  { english: "Couldn't reach that computer. Check that Stella is open on it and try again.", key: "devices.errors.unreachable" },
  { english: /^Couldn't reach that computer: /, key: "devices.errors.unreachable" },
  { english: "The computer didn't answer. Check that Stella is open on it.", key: "devices.errors.noAnswerOpen" },
  { english: "The computer didn't answer.", key: "devices.errors.noAnswer" },
  { english: "The computer closed the connection.", key: "devices.errors.closed" },
  { english: "That pairing code has expired or was already used. Show a new one on the computer.", key: "devices.errors.codeUsed" },
  { english: "This device isn't paired to that computer.", key: "devices.errors.notPaired" },
  { english: /^Too many codes from this network/, key: "devices.errors.tooManyTries" },
  { english: /^Wrong tries used up the short codes/, key: "devices.errors.shortUsedUp" },
  { english: "That code should be 9 letters and numbers, like K7M-Q2X-49P.", key: "devices.errors.shortFormat" },
  { english: "That code has expired or doesn't exist. Check it, or show a new one on the computer.", key: "devices.errors.shortGone" },
  { english: "Too many tries from this network just now. Wait a minute and try again.", key: "devices.errors.tooManyTries" },
  { english: "That code was already used. Show a new one on the computer.", key: "devices.errors.shortUsed" },
  {
    english: "That code doesn't match. Check it and try again, with a new code from the computer.",
    key: "devices.errors.shortMismatchNew",
  },
  { english: "That code doesn't match. Check it and try again.", key: "devices.errors.shortMismatch" },
  { english: "The device link isn't running.", key: "devices.errors.linkNotRunning" },
  { english: "Pairing didn't finish.", key: "devices.errors.pairingUnfinished" },
];

const sentence = (failure: unknown): string => {
  const raw = failure instanceof Error ? failure.message : typeof failure === "string" ? failure : String(failure);
  return raw.replace(/^(?:\w*Error: )+/, "").trim();
};

export function localizeP2pError(failure: unknown, { t }: P2pErrorI18n): string {
  const text = sentence(failure);
  for (const known of KNOWN) {
    if (typeof known.english === "string") {
      if (text === known.english) return t(known.key);
      continue;
    }
    if (known.english.test(text)) return t(known.key);
  }
  return t("devices.errors.pairingUnfinished");
}
