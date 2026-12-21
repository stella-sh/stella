const macForbiddenBundleIdentifiers = new Set([
  "com.stella.desktop",
  "com.stella.app",
  "com.stella.app.dev",
  "com.stella.runtime",
  "com.apple.systempreferences",
  "com.apple.systemsettings",
  "com.apple.keychainaccess",
  "com.apple.security.keychain-access",
  "com.apple.securityagent",
  "com.apple.localauthentication.uiagent",
  "com.1password.1password",
  "com.1password.1password7",
  "com.agilebits.onepassword7",
  "com.lastpass.lastpassmacdesktop",
  "com.bitwarden.desktop",
  "com.dashlane.dashlane",
]);

export const isForbiddenMacBundle = (bundleIdentifier: string) => {
  const canonical = bundleIdentifier.toLocaleLowerCase();
  return macForbiddenBundleIdentifiers.has(canonical) ||
    (process.env.STELLA_COMPUTER_FORBIDDEN_BUNDLES ?? "")
      .split(",")
      .some((value) => value.trim().toLocaleLowerCase() === canonical);
};
