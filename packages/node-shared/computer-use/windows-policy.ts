/** Programs, by file name, that hold secrets or decide who gets in. The counterpart of mac-policy.ts. */
const windowsForbiddenApps = new Set([
  "stella",
  "stella-engine",
  "systemsettings",
  "control",
  "regedit",
  "sechealthui",
  "securityhealthsystray",
  "credentialuibroker",
  "consent",
  "lockapp",
  "logonui",
  "credwiz",
  "certmgr",
  "1password",
  "bitwarden",
  "dashlane",
  "lastpass",
  "keepass",
  "keepassxc",
  "enpass",
  "protonpass",
  "nordpass",
  "roboform",
]);

export const isForbiddenWindowsApp = (app: string) => {
  const canonical = app.toLowerCase().replace(/\.exe$/, "");
  return windowsForbiddenApps.has(canonical) ||
    (process.env.STELLA_COMPUTER_FORBIDDEN_BUNDLES ?? "")
      .split(",")
      .some((value) => value.trim().toLowerCase().replace(/\.exe$/, "") === canonical);
};
